// 加拿大央行 Valet 日均汇率（FXUSDCAD / FXCNYCAD / FXHKDCAD，单位：1 外币 = X 加元）。
// 按明确日期范围读取，返回原始观测；折算与入库在 fxRate.service。
const axios = require('axios');
const { MARKET_DATA_ERROR, MarketDataError } = require('./errors');
const { MARKET_DATA_TIMEOUT_MS, withMarketDataTimeout } = require('./timeout');
const { fetchWithRetry } = require('../utils/retry');

const PROVIDER = 'VALET';
const VALET_URL = 'https://www.bankofcanada.ca/valet/observations/FXUSDCAD,FXCNYCAD,FXHKDCAD/json';

/**
 * @returns {Promise<Array<{d:string, series:Object<string, number|null>}>>}
 *   series 中无效值（缺失、空串、非正数、非数）为 null。
 */
async function fetchObservations(from, to, { http = axios, retry } = {}) {
  return fetchWithRetry(() => withMarketDataTimeout(PROVIDER, async () => {
    const response = await http.get(VALET_URL, {
      params: { start_date: from, end_date: to },
      timeout: MARKET_DATA_TIMEOUT_MS
    });
    const rows = response.data && response.data.observations;
    if (!Array.isArray(rows)) {
      throw new MarketDataError(MARKET_DATA_ERROR.INVALID_RESPONSE, PROVIDER, 'Valet returned invalid observations', { retryable: false });
    }
    return rows
      .filter(row => row && /^\d{4}-\d{2}-\d{2}$/.test(row.d))
      .map(row => {
        const series = {};
        for (const name of ['FXUSDCAD', 'FXCNYCAD', 'FXHKDCAD']) {
          const value = Number(row[name] && row[name].v);
          series[name] = row[name] && row[name].v !== '' && Number.isFinite(value) && value > 0 ? value : null;
        }
        return { d: row.d, series };
      });
  }), retry);
}

module.exports = { PROVIDER, VALET_URL, fetchObservations };
