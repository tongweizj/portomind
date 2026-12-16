// 代表指数的历史交易日：供市场开休市回填用「有行情即交易日」推断（非交易所公告）。
const axios = require('axios');
const { MARKET_DATA_ERROR, MarketDataError } = require('./errors');
const { withMarketDataTimeout } = require('./timeout');
const { fetchWithRetry } = require('../utils/retry');

// 一次取数十年日线，单次超时需远大于实时报价。
const HISTORY_TIMEOUT_MS = 60000;

const INDEX_SOURCES = Object.freeze({
  'CN-SH': Object.freeze({ provider: 'EASTMONEY', symbol: '1.000001', fallback: Object.freeze({ provider: 'YAHOO', symbol: '000001.SS' }) }),
  'CN-SZ': Object.freeze({ provider: 'EASTMONEY', symbol: '0.399001', fallback: Object.freeze({ provider: 'YAHOO', symbol: '399001.SZ' }) }),
  HK: Object.freeze({ provider: 'YAHOO', symbol: '^HSI' }),
  US: Object.freeze({ provider: 'YAHOO', symbol: '^GSPC' }),
  CA: Object.freeze({ provider: 'YAHOO', symbol: '^GSPTSE' })
});

const epoch = date => Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000);
const invalid = (provider, symbol) => new MarketDataError(
  MARKET_DATA_ERROR.INVALID_RESPONSE, provider, `${provider} returned no history for ${symbol}`, { retryable: false }
);

async function fromYahoo(symbol, from, to, http) {
  const response = await http.get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`, {
    params: { period1: epoch(from), period2: epoch(to) + 2 * 86400, interval: '1d' },
    headers: { 'User-Agent': 'Mozilla/5.0' },
    timeout: HISTORY_TIMEOUT_MS
  });
  const result = response.data && response.data.chart && response.data.chart.result;
  const timestamps = result && result[0] && result[0].timestamp;
  if (!timestamps) throw invalid('YAHOO', symbol);
  const offset = (result[0].meta && result[0].meta.gmtoffset) || 0;
  // Yahoo 在部分假日返回价格全空的占位行，不算交易日。
  const closes = (result[0].indicators && result[0].indicators.quote && result[0].indicators.quote[0].close) || [];
  return timestamps
    .filter((ts, i) => Number.isFinite(closes[i]))
    .map(ts => new Date((ts + offset) * 1000).toISOString().slice(0, 10));
}

async function fromEastmoney(secid, from, to, http) {
  const response = await http.get('https://push2his.eastmoney.com/api/qt/stock/kline/get', {
    params: { secid, klt: 101, fqt: 0, beg: from.replace(/-/g, ''), end: to.replace(/-/g, ''), fields1: 'f1', fields2: 'f51,f53' },
    headers: { 'User-Agent': 'Portomind/1.0', Referer: 'https://quote.eastmoney.com/' },
    timeout: HISTORY_TIMEOUT_MS
  });
  const klines = response.data && response.data.data && response.data.data.klines;
  if (!Array.isArray(klines)) throw invalid('EASTMONEY', secid);
  return klines.map(line => String(line).slice(0, 10));
}

async function loadDays(source, from, to, http, retry) {
  const load = source.provider === 'YAHOO' ? fromYahoo : fromEastmoney;
  const raw = await fetchWithRetry(
    () => withMarketDataTimeout(source.provider, () => load(source.symbol, from, to, http), HISTORY_TIMEOUT_MS), retry
  );
  const dates = raw.filter(date => date >= from && date <= to).sort();
  if (!dates.length) throw invalid(source.provider, source.symbol);
  return { first: dates[0], last: dates[dates.length - 1], dates: new Set(dates), ref: `${source.provider} ${source.symbol} 日线` };
}

/**
 * [from,to] 内指数有行情的当地日期。
 * allowFallback：主源失败时改用备用源。备用源 2024 年起与主源逐日一致，但早年偶有缺日
 * （缺日会被推断为休市），因此只给日常任务的近期窗口用，全量回填不启用。
 * @returns {{first,last,dates:Set<string>,ref:string}}
 */
async function fetchIndexDays(market, { from, to, http = axios, retry, allowFallback = false } = {}) {
  const source = INDEX_SOURCES[market];
  if (!source) throw new Error(`Unsupported market: ${market}`);
  try {
    return await loadDays(source, from, to, http, retry);
  } catch (error) {
    if (!allowFallback || !source.fallback) throw error;
    return loadDays(source.fallback, from, to, http, retry);
  }
}

module.exports = { INDEX_SOURCES, fetchIndexDays };
