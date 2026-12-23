// 多账户汇总的唯一实现（TASK-120 / Spec #115）：每个账户分别重放，再按（标的, 币种）相加。
// 组合与家庭共用；纯函数，不访问数据库，也不跨币种合计。

const { calculatePositionHistory, valuePosition, EPSILON } = require('./positionCalculator');
const { replayAccount } = require('./accountLedger');

const addKnown = (left, right) => (left === null || right === null ? null : left + right);

const keyOf = item => `${item.symbol}|${item.currency || ''}`;

const UNKNOWN_VALUES = Object.freeze({
  quantity: null, remainingCost: null, realizedPnl: null, avgCost: null, totalCost: null,
  latestPrice: null, price: null, marketValue: null, unrealizedPnl: null, pnl: null, pnlPct: null
});

/**
 * @param {Map<string, object[]>} ledgers 账户 id → 流水（readAccountLedgers 的结果）
 * @param {object} [latestPrices]
 * @returns {{ positions: object[], closed: object[], issues: object[] }} 形状同 replayAccount，可直接交给 positionTotals。
 *   - positions 的 realizedPnl 含其他账户已清仓同一标的的部分；
 *   - 任一账户的某标的账本不成立时，该标的在 positions 中各数值为 null（不按其余账户少报），
 *     并在 issues 中列出 { accountId, symbol, currency, code, message }。
 */
function aggregateAccounts(ledgers, latestPrices = {}) {
  const merged = new Map();
  const unknown = new Map();
  const issues = [];
  for (const [accountId, transactions] of ledgers) {
    const replayed = replayAccount(transactions);
    for (const item of [...replayed.positions, ...replayed.closed]) {
      const held = merged.get(keyOf(item));
      const { symbol, assetType, market, currency, quantity, remainingCost, realizedPnl } = item;
      merged.set(keyOf(item), held
        ? {
          ...held,
          quantity: held.quantity + quantity,
          remainingCost: addKnown(held.remainingCost, remainingCost),
          realizedPnl: addKnown(held.realizedPnl, realizedPnl)
        }
        : { symbol, assetType, market, currency, quantity, remainingCost, realizedPnl });
    }
    for (const issue of replayed.issues) {
      issues.push({ accountId: String(accountId), ...issue });
      const { assetType, market } = transactions.find(tx => tx.symbol === issue.symbol);
      unknown.set(keyOf(issue), { symbol: issue.symbol, assetType, market, currency: issue.currency, ...UNKNOWN_VALUES });
    }
  }

  const positions = [...unknown.values()];
  const closed = [];
  for (const [key, item] of merged) {
    if (unknown.has(key)) continue;
    if (item.quantity > EPSILON) positions.push(valuePosition(item, latestPrices));
    else closed.push(item);
  }
  const bySymbol = (left, right) => left.symbol.localeCompare(right.symbol) || keyOf(left).localeCompare(keyOf(right));
  return { positions: positions.sort(bySymbol), closed: closed.sort(bySymbol), issues };
}

/** 历史：每个时点都按账户分别重放后相加；输出形状同 calculatePositionHistory。 */
function aggregateHistory(ledgers, prices, interval) {
  const accountOf = new Map([...ledgers].flatMap(([accountId, transactions]) => transactions.map(tx => [tx, accountId])));
  return calculatePositionHistory([...accountOf.keys()], prices, interval, (transactions, latestPrices) => {
    const soFar = new Map();
    for (const tx of transactions) {
      const accountId = accountOf.get(tx);
      if (!soFar.has(accountId)) soFar.set(accountId, []);
      soFar.get(accountId).push(tx);
    }
    return aggregateAccounts(soFar, latestPrices).positions;
  });
}

module.exports = { aggregateAccounts, aggregateHistory };
