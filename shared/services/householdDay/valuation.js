// 某一家庭日的人民币估值（#234，Spec #232）。纯函数：账本读数 + 当日适用的价格与汇率。
// 汇总口径沿用家庭总览（buildFamilySummary）：以（账户, 币种）为最小单位，缺价、缺汇率、缺现金的单位不计入，
// 已知金额照常保留；账本本身无法核对的账户整户标为估值不完整。绝不把未知按 0 计。

const { buildCurrencyBuckets, buildFamilySummary } = require('../familySummary.service');
const { priceGapLocation, rateGapLocation, ledgerGapLocation } = require('./gaps');

// 这些账本缺项意味着账户里还有看不见的资产
const LEDGER_INCOMPLETE_CODES = new Set([
  'NO_LEDGER_EVIDENCE', 'BEFORE_OPENING', 'OPENING_POSITIONS_INCOMPLETE', 'OPENING_CASH_INCOMPLETE'
]);

const money = value => (value === null ? null : Number(value.toFixed(2)));
const currencyOf = row => row.currency || 'UNKNOWN';

const PRICE_GAPS = {
  missing: ['PRICE_MISSING', symbol => `${symbol} 没有可用的收盘价`],
  overdue: ['PRICE_OVERDUE', (symbol, quote) => `${symbol} 应有 ${quote.expectedDate} 的收盘价，尚未取得`],
  unconfirmed: ['PRICE_CALENDAR_UNCONFIRMED', (symbol, quote) => `${symbol} 沿用 ${quote.priceDate} 报价，其后开休市状态待核对`]
};
const RATE_GAPS = {
  missing: ['FX_RATE_MISSING', currency => `缺少 ${currency} 对人民币参考汇率`],
  overdue: ['FX_RATE_OVERDUE', (currency, quote) => `${currency} 参考汇率停留在 ${quote.lastRate.date}，应有更新的报价`]
};

function holdingsOf(reading, priceQuotes) {
  return reading.positions.map((position) => {
    const quote = priceQuotes.get(position.symbol);
    const { symbol, market, quantity } = position;
    return {
      symbol, market, currency: currencyOf(position), quantity, ...quote,
      marketValue: quantity === null || quote.price === null ? null : quantity * quote.price
    };
  });
}

/** 一个账户的估值缺项。 */
function accountGaps(reading, holdings, rateQuotes, currencies, day) {
  const { accountId } = reading;
  const gaps = [];
  const gap = (code, message, extra = {}) => gaps.push({ accountId, code, message, ...extra });
  const ledger = reading.gaps.filter(item => LEDGER_INCOMPLETE_CODES.has(item.code));
  if (ledger.length) {
    gap('LEDGER_UNVERIFIED', ledger.map(item => item.message).join('；'), ledgerGapLocation('account'));
  }
  for (const holding of holdings) {
    const { symbol, currency } = holding;
    if (holding.quantity === null) gap('HOLDING_UNVERIFIED', `${symbol} 份额待核对`, { symbol, currency, ...ledgerGapLocation('unit') });
    const [code, message] = PRICE_GAPS[holding.priceStatus] || [];
    if (code) gap(code, message(symbol, holding), { symbol, currency, ...priceGapLocation(holding, day) });
  }
  for (const row of reading.cash) {
    if (row.balance === null && !ledger.length) gap('CASH_UNKNOWN', `${row.currency} 现金金额待核对`, { currency: row.currency, ...ledgerGapLocation('unit') });
  }
  for (const currency of currencies) {
    const [code, message] = RATE_GAPS[rateQuotes.get(currency).rateStatus] || [];
    if (code) gap(code, message(currency, rateQuotes.get(currency)), { currency, ...rateGapLocation(currency, day) });
  }
  return { gaps, ledgerIncomplete: ledger.length > 0 };
}

/**
 * @param {Object} options
 * @param {Object} options.day resolveHouseholdDay 结果
 * @param {Array} options.accounts 账本读数（readAccountDay 结果加 portfolioId）
 * @param {Array} options.portfolios 当前组合分组（groupAccounts 结果）
 * @param {Map} options.priceQuotes loadPriceQuotes 结果
 * @param {Map} options.rateQuotes loadRateQuotes 结果（含账本出现的全部币种）
 */
function valueDay({ day, accounts, portfolios, priceQuotes, rateQuotes }) {
  const prepared = accounts.map((reading) => {
    const holdings = holdingsOf(reading, priceQuotes);
    const buckets = buildCurrencyBuckets(holdings, reading.cash);
    const currencies = Object.keys(buckets);
    return {
      reading, holdings, buckets, currencies,
      accountId: reading.accountId, portfolioId: reading.portfolioId,
      ...accountGaps(reading, holdings, rateQuotes, currencies, day)
    };
  });
  const rates = Object.fromEntries([...rateQuotes].filter(([, quote]) => quote.rate !== null)
    .map(([currency, quote]) => [currency, quote.rate]));
  const summary = buildFamilySummary({
    accounts: prepared,
    portfolios: portfolios.filter(group => group.portfolioId),
    rates
  });
  const totals = new Map(summary.portfolioContributions.flatMap(group => group.accounts).map(row => [row.accountId, row]));

  const valued = prepared.map(({ reading, holdings, buckets, currencies, accountId, ledgerIncomplete }) => {
    const total = totals.get(accountId);
    const byCurrency = currencies.map((currency) => {
      const quote = rateQuotes.get(currency);
      const amount = buckets[currency];
      const held = holdings.filter(item => item.currency === currency);
      const cash = reading.cash.find(row => row.currency === currency);
      return {
        currency,
        holdingsValue: held.some(item => item.marketValue === null)
          ? null : money(held.reduce((sum, item) => sum + item.marketValue, 0)),
        cash: cash ? cash.balance : 0,
        amount: money(amount),
        ...quote,
        cnyValue: amount === null || quote.rate === null ? null : money(amount * quote.rate)
      };
    });
    const incomplete = total.incomplete || ledgerIncomplete;
    const hasKnown = byCurrency.some(row => row.cnyValue !== null);
    return {
      accountId,
      incomplete,
      cnyValue: incomplete ? null : total.cnyValue,
      valuedCnyValue: incomplete && !hasKnown ? null : total.valuedCnyValue,
      byCurrency,
      holdings,
      missing: summary.missing.filter(item => item.accountId === accountId).map(({ currency, code }) => ({
        currency, code,
        symbols: holdings.filter(item => item.currency === currency && item.marketValue === null)
          .map(({ symbol, quantity }) => ({ symbol, reason: quantity === null ? 'LEDGER_INVALID' : 'PRICE_MISSING' })),
        cashMissing: reading.cash.some(row => row.currency === currency && row.balance === null)
      }))
    };
  });

  const byAccount = new Map(valued.map(row => [row.accountId, row]));
  const incomplete = valued.some(row => row.incomplete);
  const anyKnown = valued.some(row => row.byCurrency.some(item => item.cnyValue !== null));
  return {
    totalCny: incomplete && !anyKnown ? null : summary.totalCny,
    incomplete,
    portfolios: portfolios.map((group) => {
      const partial = group.accountIds.some(id => byAccount.get(id).incomplete);
      const contribution = summary.portfolioContributions.find(item => item.portfolioId === group.portfolioId);
      const known = group.accountIds.map(id => byAccount.get(id).valuedCnyValue).filter(value => value !== null);
      return {
        portfolioId: group.portfolioId,
        name: group.name,
        cnyValue: partial ? null : contribution?.cnyValue ?? 0,
        // 不完整时可核对的部分（按账户行两位小数相加）
        valuedCnyValue: partial && !known.length ? null : money(known.reduce((sum, value) => sum + value, 0)),
        incomplete: partial
      };
    }),
    accounts: valued,
    gaps: prepared.flatMap(item => item.gaps)
  };
}

module.exports = { valueDay };
