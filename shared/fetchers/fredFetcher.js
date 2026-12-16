// 美联储 H.10 日序列（经 FRED CSV，无需密钥）。
const axios = require('axios');
const { MARKET_DATA_ERROR, MarketDataError } = require('./errors');
const { withMarketDataTimeout } = require('./timeout');
const { fetchWithRetry } = require('../utils/retry');

const PROVIDER = 'FRED';
const HISTORY_TIMEOUT_MS = 60000;

/** @returns {Map<'YYYY-MM-DD', number>} 缺值行（空串或 "."）不出现。 */
function parseFredCsv(text) {
  const result = new Map();
  for (const line of String(text).split(/\r?\n/).slice(1)) {
    const [date, raw] = line.split(',');
    const value = Number(raw);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(value) && value > 0) result.set(date, value);
  }
  return result;
}

async function fetchFredSeries(id, { http = axios, retry } = {}) {
  return fetchWithRetry(() => withMarketDataTimeout(PROVIDER, async () => {
    const response = await http.get('https://fred.stlouisfed.org/graph/fredgraph.csv', {
      params: { id }, responseType: 'text', timeout: HISTORY_TIMEOUT_MS
    });
    const series = parseFredCsv(response.data);
    if (!series.size) {
      throw new MarketDataError(MARKET_DATA_ERROR.INVALID_RESPONSE, PROVIDER, `FRED returned no data for ${id}`, { retryable: false });
    }
    return series;
  }, HISTORY_TIMEOUT_MS), retry);
}

module.exports = { parseFredCsv, fetchFredSeries };
