// 行情数据源限速与熔断（#147）。状态只在本进程内，server 与 cron-worker 各自计数。
// 由 withMarketDataTimeout 调用，因此每一次实际 HTTP 请求（翻页、备用域名、重试）都经过这里。

const { MARKET_DATA_ERROR, MarketDataError } = require('./errors');
const { taskLogger } = require('../config/logger');

const DEFAULT_MIN_INTERVAL_MS = Object.freeze({ EASTMONEY: 500, TIANTIAN: 500, YAHOO: 300 });
const DEFAULT_THRESHOLD = 5;
const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;
// 抖动上限：间隔的一半。
const JITTER_RATIO = 0.5;
// 数据源整体不可用的信号；无此证券、数据无效说明对方仍在应答。
const OUTAGE_CATEGORIES = new Set([MARKET_DATA_ERROR.TIMEOUT, MARKET_DATA_ERROR.RATE_LIMIT, MARKET_DATA_ERROR.UPSTREAM]);

let overrides = {};
const states = new Map();

const envNumber = (name, fallback, min) => {
  const raw = process.env[name];
  const value = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(value) && value >= min ? value : fallback;
};

const settings = () => ({
  now: overrides.now || Date.now,
  sleep: overrides.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms))),
  random: overrides.random || Math.random,
  threshold: overrides.threshold ?? envNumber('MARKET_DATA_BREAKER_THRESHOLD', DEFAULT_THRESHOLD, 1),
  cooldownMs: overrides.cooldownMs ?? envNumber('MARKET_DATA_BREAKER_COOLDOWN_MS', DEFAULT_COOLDOWN_MS, 0),
  minIntervalMs: provider => overrides.minIntervalMs?.[provider]
    ?? envNumber(`MARKET_DATA_MIN_INTERVAL_MS_${provider}`, DEFAULT_MIN_INTERVAL_MS[provider], 0)
});

const isGated = provider => Object.hasOwn(DEFAULT_MIN_INTERVAL_MS, provider);

function stateOf(provider) {
  if (!states.has(provider)) states.set(provider, { nextAt: 0, failures: 0, openUntil: 0, probing: false, lastCategory: null });
  return states.get(provider);
}

/** 熔断剩余毫秒数；0 表示可以请求（含冷却结束、等待试探）。 */
function circuitRemainingMs(provider) {
  const state = states.get(provider);
  if (!state?.openUntil) return 0;
  return Math.max(state.openUntil - settings().now(), 0);
}

function circuitOpenError(provider, state) {
  return new MarketDataError(
    MARKET_DATA_ERROR.CIRCUIT_OPEN,
    provider,
    `${provider} circuit open after consecutive failures (last: ${state.lastCategory}); request not sent`,
    { retryable: false }
  );
}

const blocked = (state, now) => state.openUntil > 0 && (now < state.openUntil || state.probing);

/**
 * 取得一次请求许可：按最小间隔排队，熔断期间抛 CIRCUIT_OPEN。
 * 返回 settle(error?)，请求结束后必须调用一次。
 */
async function acquireProvider(provider) {
  if (!isGated(provider)) return () => {};
  const { now, sleep, random, minIntervalMs } = settings();
  const state = stateOf(provider);
  if (blocked(state, now())) throw circuitOpenError(provider, state);

  const at = now();
  const slot = Math.max(at, state.nextAt);
  const interval = minIntervalMs(provider);
  state.nextAt = slot + interval + Math.round(random() * interval * JITTER_RATIO);
  if (slot > at) await sleep(slot - at);

  // 排队期间熔断可能已开启。
  if (blocked(state, now())) throw circuitOpenError(provider, state);
  const probe = state.openUntil > 0;
  if (probe) state.probing = true;
  return error => settle(provider, state, probe, error);
}

function settle(provider, state, probe, error) {
  const { now, threshold, cooldownMs } = settings();
  if (probe) state.probing = false;
  if (!error || !OUTAGE_CATEGORIES.has(error.category)) {
    if (state.openUntil) taskLogger.info('MARKET_DATA_CIRCUIT_CLOSED', { provider });
    Object.assign(state, { failures: 0, openUntil: 0 });
    return;
  }
  state.failures += 1;
  state.lastCategory = error.category;
  // 熔断前已发出的请求晚到失败，不顺延冷却。
  if (probe || (!state.openUntil && state.failures >= threshold)) {
    state.openUntil = now() + cooldownMs;
    taskLogger.warn('MARKET_DATA_CIRCUIT_OPENED', {
      provider, category: error.category, failures: state.failures, cooldownMs
    });
  }
}

/** 仅供测试：替换时钟与阈值。 */
function configureProviderGate(options) {
  overrides = { ...overrides, ...options };
}

function resetProviderGate() {
  overrides = {};
  states.clear();
}

module.exports = { acquireProvider, circuitRemainingMs, configureProviderGate, resetProviderGate };
