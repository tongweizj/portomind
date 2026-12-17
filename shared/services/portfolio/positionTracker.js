// 组合读数的数据库适配层（TASK-120）：取当前成员账户的账本，计算由纯函数完成。
const Price = require('../../models/price');
const Transaction = require('../../models/transaction');
const marketData = require('../marketData.service');
const { todayString } = require('../../utils/marketTime');
const { CASH_RULES, readAccountLedgers, positionTotals, summarizeCash, symbolsOf } = require('../transaction/accountLedger');
const { aggregateAccounts, aggregateHistory } = require('../transaction/accountAggregate');
const { pendingQuery } = require('../transaction/visibility');
const { stalePricesOf } = require('../transaction/positionCalculator');
const { getLastExecutedAt } = require('../rebalance/recorder');
const { memberAccountIds, requirePortfolio } = require('./members');

const ledgersOf = async (portfolioId, options) => readAccountLedgers(await memberAccountIds(portfolioId), options);
const allTransactions = ledgers => [...ledgers.values()].flat();

/** 取最新价并汇总多个账户的账本 → { positions, closed, issues }。 */
async function valueLedgers(ledgers) {
  const symbols = symbolsOf(allTransactions(ledgers));
  return aggregateAccounts(ledgers, symbols.length ? await marketData.getLatestPriceDetails(symbols) : {});
}

/** 组合当前成员的汇总持仓。账本不成立的标的数值为 null，原因见 getOverview 的 issues。 */
async function aggregate(portfolioId, symbolFilter) {
  return (await valueLedgers(await ledgersOf(portfolioId, { symbol: symbolFilter }))).positions;
}

// 保留旧导出，调用者获得的持仓已经包含完整盈亏字段。
function calculatePnL(positions) {
  return positions;
}

/**
 * 按当前成员账户的流水与历史价格构建历史快照，归属调整后整段重算。
 * 多币种按 currency 分行返回，不做跨币种加总。
 */
async function getHistory(portfolioId, symbol, interval) {
  const ledgers = await ledgersOf(portfolioId, { symbol });
  const symbols = symbolsOf(allTransactions(ledgers));
  if (symbols.length === 0) return [];
  const prices = await Price
    .find({ symbol: { $in: symbols } })
    .sort({ timestamp: 1, _id: 1 })
    .lean();
  return aggregateHistory(ledgers, prices, interval);
}

/** 组合概览：成员数、按币种的持仓合计与现金、账本不成立的标的、价格过期的标的、最近一次调仓时间。 */
async function getOverview(portfolioId) {
  await requirePortfolio(portfolioId);
  const ledgers = await ledgersOf(portfolioId);
  const [holdings, pending, lastExecutedAt] = await Promise.all([
    valueLedgers(ledgers),
    ledgers.size ? Transaction.find(pendingQuery({ sourceAccountId: { $in: [...ledgers.keys()] } })).lean() : [],
    getLastExecutedAt(portfolioId)
  ]);
  const asOf = todayString();
  return {
    accountCount: ledgers.size,
    positionCount: holdings.positions.length,
    lastExecutedAt,
    totals: positionTotals(holdings),
    issues: holdings.issues,
    stalePrices: stalePricesOf(holdings.positions),
    // 现金是流水的线性累计，合并成员流水与逐户相加等价
    cash: { asOf, currencies: summarizeCash(allTransactions(ledgers), { pending, today: asOf }), rules: CASH_RULES }
  };
}

module.exports = { aggregate, calculatePnL, getHistory, getOverview };
