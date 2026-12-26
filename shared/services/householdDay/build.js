// 家庭日的构建内核：一次读库（组合 + 全部账户与流水），之后按所选日生成逐户读数与估值。
// getHouseholdDay（按日查账）与年度比较（annualComparison.js，多个候选日共用同一份账本）都在这里编排，
// 保证两条链路用的是同一套 readAccountDay / 取价 / 取汇率 / valueDay 估值内核。
//
// options.cache（Map）：同一次请求内复用查询；再传 historyStart / historyEnd 时行情、日历与汇率按扫描范围各预载一次，
// 候选日只在内存中取值（年度比较）。单日查询不传，行为与原来完全一致。

const Portfolio = require('../../models/portfolio');
const { displayName } = require('../brokerageAccount.service');
const { groupAccounts } = require('../familySummary.service');
const { readHouseholdLedgers, readAccountDay } = require('./ledger');
const { loadPriceQuotes, loadRateQuotes } = require('./quotes');
const { valueDay } = require('./valuation');

/** 全部组合与各账户的已入账流水（年度比较的多个候选日只读这一次库）。 */
async function loadHouseholdWorld() {
  const [portfolios, ledgers] = await Promise.all([
    Portfolio.find({}).sort({ createdAt: -1 }).lean(),
    readHouseholdLedgers()
  ]);
  return { portfolios, ledgers };
}

/** 各账户在所选日的读数（加展示字段）。 */
function accountReadings(ledgers, day) {
  return ledgers.map(({ account, transactions }) => ({
    ...readAccountDay(account, transactions, day),
    accountName: displayName(account),
    broker: account.broker ?? null,
    portfolioId: account.portfolioId ? String(account.portfolioId) : null
  }));
}

/** 生成某个家庭日的完整响应（读数 + 估值）。day 为 resolveHouseholdDay 的结果。 */
async function buildHouseholdDay(day, { portfolios, ledgers, now = new Date(), cache, historyStart, historyEnd } = {}) {
  const accounts = accountReadings(ledgers, day);
  const groups = groupAccounts(portfolios, accounts);
  const holdings = accounts.flatMap(account => account.positions);
  const currencies = [...holdings, ...accounts.flatMap(account => account.cash)].map(row => row.currency || 'UNKNOWN');
  const [priceQuotes, rateQuotes] = await Promise.all([
    loadPriceQuotes(holdings, day, { now, cache, historyStart, historyEnd }),
    loadRateQuotes(currencies, day, { cache, historyEnd })
  ]);
  return {
    ...day,
    portfolios: groups,
    accounts,
    ledgerGaps: accounts.flatMap(account => account.gaps),
    valuation: { asOf: now, ...valueDay({ day, accounts, portfolios: groups, priceQuotes, rateQuotes }) }
  };
}

module.exports = { loadHouseholdWorld, buildHouseholdDay };
