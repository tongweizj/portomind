// open.er-api.com 备份源（CNY base）：返回「1 CNY = X 外币」与供应商批次更新时间。
const axios = require('axios');
const { MARKET_DATA_ERROR, MarketDataError } = require('./errors');
const { MARKET_DATA_TIMEOUT_MS, withMarketDataTimeout } = require('./timeout');
const { fetchWithRetry } = require('../utils/retry');

const PROVIDER = 'ER_API';
const ER_API_URL = 'https://open.er-api.com/v6/latest/CNY';

/** @returns {Promise<{rates:Object, timeLastUpdateUtc:string|null}>} */
async function fetchLatest({ http = axios, retry } = {}) {
  return fetchWithRetry(() => withMarketDataTimeout(PROVIDER, async () => {
    const response = await http.get(ER_API_URL, { timeout: MARKET_DATA_TIMEOUT_MS });
    const rates = response.data && response.data.rates;
    if (!rates) {
      throw new MarketDataError(MARKET_DATA_ERROR.INVALID_RESPONSE, PROVIDER, 'FxRate provider returned invalid payload for CNY base', { retryable: false });
    }
    return { rates, timeLastUpdateUtc: response.data.time_last_update_utc || null };
  }), retry);
}

module.exports = { PROVIDER, ER_API_URL, fetchLatest };
