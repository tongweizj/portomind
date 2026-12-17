// cron-worker/src/fetchers/yahooFetcher.js
// 通过 Yahoo Finance 公开 chart API 抓取美股/加股/港股（如 VOO、XEQT.TO、0700.HK）的最新价格与历史 K 线。
// 使用 axios 直连 REST API（不依赖 yahoo-finance2 SDK），query1 被限流时回退 query2。
// 超时按「单次请求」粒度由 withMarketDataTimeout 施加，host 回退在超时场景下依然生效。

const axios = require('axios');
const { MARKET_DATA_ERROR, MarketDataError } = require('./errors');
const { MARKET_DATA_TIMEOUT_MS, withMarketDataTimeout } = require('./timeout');
const { marketDate } = require('../utils/marketTime');

const PROVIDER = 'YAHOO';
const HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];

function marketForSymbol(symbol) {
  if (/\.TO$/i.test(symbol)) return 'CA';
  if (/\.HK$/i.test(symbol)) return 'HK';
  return 'US';
}

// 单次 host 请求：每个请求独立受 MARKET_DATA_TIMEOUT_MS 约束，失败抛规范化错误。
// http 可注入（测试用），默认为 axios。
async function fetchChartFromHost(host, symbol, query, http = axios) {
  return withMarketDataTimeout(PROVIDER, async () => {
    const response = await http.get(`${host}/v8/finance/chart/${encodeURIComponent(symbol)}`, {
      params: { includePrePost: 'false', ...query },
      timeout: MARKET_DATA_TIMEOUT_MS
    });
    if (response.data && response.data.chart) return response.data.chart;
    throw new MarketDataError(
      MARKET_DATA_ERROR.INVALID_RESPONSE,
      PROVIDER,
      `Yahoo returned an invalid chart response for ${symbol}`,
      { retryable: false }
    );
  });
}

// 依次尝试各 host，全部失败时抛出最后一个错误。
async function getChart(symbol, query, http = axios) {
  let lastError;
  for (const host of HOSTS) {
    try {
      return await fetchChartFromHost(host, symbol, query, http);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function fetchLatest(symbol, http = axios) {
  const chart = await getChart(symbol, { range: '1d', interval: '1d' }, http);
  if (chart.error || !chart.result || chart.result.length === 0) {
    throw new MarketDataError(
      MARKET_DATA_ERROR.NOT_FOUND,
      PROVIDER,
      `Yahoo symbol not found: ${symbol}`,
      { retryable: false }
    );
  }
  const meta = chart.result[0].meta || {};
  if (!Number.isFinite(meta.regularMarketPrice)) {
    throw new MarketDataError(
      MARKET_DATA_ERROR.INVALID_RESPONSE,
      PROVIDER,
      `Yahoo returned an invalid quote for ${symbol}`,
      { retryable: false }
    );
  }
  return {
    symbol: meta.symbol || symbol,
    name: meta.shortName || meta.longName || symbol,
    price: meta.regularMarketPrice,
    currency: meta.currency,
    market: marketForSymbol(symbol),
    timestamp: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000) : new Date()
  };
}

// Yahoo 的 close 会按其后的拆股追溯调整；还原为交易当日实际收盘价需要拆股事件。
function splitFactors(events, timeZone, symbol) {
  return Object.values(events?.splits || {}).map(split => {
    const factor = Number(split.numerator) / Number(split.denominator);
    if (!split.date || !Number.isFinite(factor) || factor <= 0) {
      throw new MarketDataError(
        MARKET_DATA_ERROR.INVALID_RESPONSE,
        PROVIDER,
        `Yahoo returned an unusable split event for ${symbol}; actual close cannot be verified`,
        { retryable: false }
      );
    }
    return { day: marketDate(new Date(split.date * 1000), timeZone), factor };
  });
}

async function fetchHistory(symbol, from, to, http = axios) {
  const period1 = Math.floor(new Date(from).getTime() / 1000);
  const end = Math.floor(new Date(to).getTime() / 1000);
  // 区间之后的拆股同样影响返回值，因此查询延伸到当前，结果再裁回请求区间。
  const chart = await getChart(symbol, {
    period1,
    period2: Math.max(end, Math.floor(Date.now() / 1000)),
    interval: '1d',
    events: 'split'
  }, http);
  if (chart.error || !chart.result || chart.result.length === 0) {
    throw new MarketDataError(
      MARKET_DATA_ERROR.NOT_FOUND,
      PROVIDER,
      `Yahoo symbol not found: ${symbol}`,
      { retryable: false }
    );
  }
  const { meta = {}, events, timestamp: timestamps, indicators } = chart.result[0];
  const closes = indicators && indicators.quote && indicators.quote[0]
    ? indicators.quote[0].close
    : null;
  // 区间内没有任何行情（上市前、长期停牌）：Yahoo 省略 timestamp 且 quote 为空对象。
  if (timestamps === undefined && closes === undefined && chart.result[0].meta &&
      indicators?.quote?.[0] && Object.keys(indicators.quote[0]).length === 0) return [];
  if (!Array.isArray(timestamps) || !Array.isArray(closes)) {
    throw new MarketDataError(
      MARKET_DATA_ERROR.INVALID_RESPONSE,
      PROVIDER,
      `Yahoo returned invalid history for ${symbol}`,
      { retryable: false }
    );
  }
  const timeZone = meta.exchangeTimezoneName || 'UTC';
  const splits = splitFactors(events, timeZone, symbol);
  // priceHint 是交易所报价精度，取整用于消除浮点噪声。
  const decimals = Math.min(Math.max(meta.priceHint ?? 4, 2), 4);
  return timestamps
    .map((ts, index) => ({ ts, close: closes[index] }))
    .filter(item => Number.isFinite(item.close) && item.ts && item.ts <= end)
    .map(item => {
      const day = marketDate(new Date(item.ts * 1000), timeZone);
      const factor = splits.reduce((total, split) => (split.day > day ? total * split.factor : total), 1);
      return {
        symbol,
        price: Number((item.close * factor).toFixed(decimals)),
        currency: meta.currency,
        // 中午 UTC 保留交易所当地日期，存储层再规范为业务日桶。
        timestamp: new Date(`${day}T12:00:00.000Z`)
      };
    });
}

module.exports = { fetchLatest, fetchHistory };
