// 家庭资产日历的按日查询（#233，Spec #232）：一次返回所选家庭日的日界、当前组合分组与逐户账本读数。
// 只读；估值（#234）与账本读数同一次生成，估值缺项带影响范围与核对入口（#235，见 gaps.js）。

const Portfolio = require('../../models/portfolio');
const { displayName } = require('../brokerageAccount.service');
const { groupAccounts } = require('../familySummary.service');
const { resolveHouseholdDay } = require('./day');
const { readHouseholdLedgers, readAccountDay } = require('./ledger');
const { loadPriceQuotes, loadRateQuotes } = require('./quotes');
const { valueDay } = require('./valuation');

async function getHouseholdDay(date, { now = new Date() } = {}) {
  const day = resolveHouseholdDay(date, { now });
  const [portfolios, ledgers] = await Promise.all([
    Portfolio.find({}).sort({ createdAt: -1 }).lean(),
    readHouseholdLedgers()
  ]);
  const accounts = ledgers.map(({ account, transactions }) => ({
    ...readAccountDay(account, transactions, day),
    accountName: displayName(account),
    broker: account.broker ?? null,
    portfolioId: account.portfolioId ? String(account.portfolioId) : null
  }));
  const groups = groupAccounts(portfolios, accounts);
  const holdings = accounts.flatMap(account => account.positions);
  const currencies = [...holdings, ...accounts.flatMap(account => account.cash)].map(row => row.currency || 'UNKNOWN');
  const [priceQuotes, rateQuotes] = await Promise.all([
    loadPriceQuotes(holdings, day, { now }),
    loadRateQuotes(currencies, day)
  ]);
  return {
    ...day,
    portfolios: groups,
    accounts,
    ledgerGaps: accounts.flatMap(account => account.gaps),
    valuation: { asOf: now, ...valueDay({ day, accounts, portfolios: groups, priceQuotes, rateQuotes }) }
  };
}

module.exports = { getHouseholdDay };
