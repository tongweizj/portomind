// 估值取汇率的 stub：按 { USD: 7, CAD: 5 } 形式给出各币种汇率，返回与 getLatestRateQuotes 同形的报价。
const fxRateService = require('@portomind/shared/services/fxRate.service');

const quotesOf = (rates, date = '2026-01-01') => Object.fromEntries(Object.entries(rates).map(([currency, rateToCny]) => [
  currency,
  {
    currency, date, rateToCny, source: 'valet', sourceLabel: 'Valet', isBackup: false, dateBasis: 'quote',
    providerUpdatedAt: null, syncedAt: null, inputs: null, note: '',
    rateStatus: 'current', requiredDate: date, referenceQuote: null, rateDirection: 'toCny'
  }
]));

/** 返回 mock，可用 .mock.mockImplementation(async () => quotesOf({...})) 中途改汇率。 */
function stubLatestRates(t, rates) {
  return t.mock.method(fxRateService, 'getLatestRateQuotes', async () => quotesOf(typeof rates === 'function' ? rates() : rates));
}

module.exports = { stubLatestRates, quotesOf };
