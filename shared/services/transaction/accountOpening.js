// 账户期初（#185）的纯函数部分：把结单期初并入账本重放，不访问数据库。
// 期初落在 SourceAccount.opening（见 models/sourceAccount.js），录入与更正见 accountOpening.service.js。
//
// 口径：
// - 期初日 = 结单日（日终）。成交日不晚于期初日的份额 / 成本影响已含在期初持仓里；
//   现金按现金日期（成交为结算日，其余为活动日）：不晚于期初日的已含在期初现金里。
//   因此跨截止日的成交（成交在前、结算在后）份额算期初、现金算期初之后，各只计一次。
// - 持仓以合成 opening 条目（份额 + 剩余成本）并入重放（positionCalculator.replayLedger 自带「已含在期初」的跳过规则，
//   预览探针行也走同一规则）；现金以合成 opening_cash 条目并入汇总，已含在期初的流水打 openingCashCovered 标记。
// - 缺项永不按 0 补齐：份额 / 成本缺失的持仓不构成期初（该标的仍按全部流水重放）；
//   成本币种与资产币种不同（#224，如 CAD 记账的 USD ETF）时份额照常并入，成本为 null（未换算）；
//   缺金额的币种现金为 null 条目，现金余额随之为 null 并列出缺项。
// - 合成条目不是流水：不进流水列表、没有已实现盈亏、不是家庭外部出入金。

const { localTradeDay, OPENING_ACTION, OPENING_CASH_ACTION } = require('./positionCalculator');
const { cashCurrencyOf, cashDateOf, hasCashEffect } = require('./cashFlow');

const OPENING_ORDER_RANK = -1e9;

const isActive = opening => Boolean(opening && opening.state === 'active');
const dayStart = day => new Date(`${day}T00:00:00.000Z`);
const idOf = (account, suffix) => `opening:${account._id}:${suffix}`;

/** 结单给出了带币种的剩余成本，但不是资产币种：保留原口径，不换算。 */
const isUnconvertedCost = position => typeof position.cost?.amount === 'number' &&
  Boolean(position.cost.currency) && position.cost.currency !== position.currency;

/** 可并入重放的持仓：份额已核实且结单给出了带币种的剩余成本（份额为 0 表示结单已无持仓，不需要成本）。 */
function isReplayablePosition(position) {
  if (typeof position.quantity !== 'number') return false;
  if (position.quantity === 0) return true;
  return typeof position.cost?.amount === 'number' && Boolean(position.cost.currency);
}

/** 期初覆盖的现金币种：结单列全了币种（cashComplete）时，本账户出现过的其他币种按「结单上没有」为 0 覆盖。 */
function cashEntriesOf(account, transactions) {
  const { opening } = account;
  const listed = new Map(opening.cash.map(item => [item.currency, item]));
  const currencies = new Set([...listed.keys(), ...transactions.filter(hasCashEffect).map(cashCurrencyOf)]);
  return [...currencies].sort().map((currency) => {
    const item = listed.get(currency);
    let amount = null;
    if (item && typeof item.amount === 'number') amount = item.amount;
    else if (!item && opening.cashComplete) amount = 0;
    return {
      _id: idOf(account, `cash:${currency}`), openingEntry: true, sourceAccountId: account._id,
      action: OPENING_CASH_ACTION, currency, cashCurrency: currency, cashAmount: amount,
      date: dayStart(opening.statementDate), coverDay: opening.statementDate
    };
  });
}

function positionEntriesOf(account, transactions, symbol, { keepUnknownCost = false } = {}) {
  const { opening } = account;
  const listed = new Map(opening.positions.map(item => [item.symbol, item]));
  const symbols = new Set([...listed.keys(), ...transactions.map(tx => tx.symbol).filter(Boolean)]);
  const entries = [];
  for (const name of [...symbols].sort()) {
    if (symbol && name !== symbol) continue;
    const item = listed.get(name);
    let source = item;
    const costUnknown = Boolean(item) && !isReplayablePosition(item);
    if (costUnknown && !(keepUnknownCost && typeof item.quantity === 'number')) continue;
    if (!item) {
      if (!opening.positionsComplete) continue;
      // 结单列全了持仓而没有该标的：期初日终无持仓
      const sample = transactions.find(tx => tx.symbol === name);
      source = { symbol: name, assetType: sample.assetType, market: sample.market, currency: sample.currency, quantity: 0 };
    }
    entries.push({
      _id: idOf(account, `position:${name}`), openingEntry: true, sourceAccountId: account._id,
      action: OPENING_ACTION, symbol: name, assetType: source.assetType, market: source.market, currency: source.currency,
      quantity: source.quantity,
      carryCost: source.quantity === 0 ? 0 : (costUnknown || isUnconvertedCost(source) ? null : source.cost.amount),
      date: dayStart(opening.statementDate), orderRank: OPENING_ORDER_RANK, coverDay: opening.statementDate
    });
  }
  return entries;
}

/** 现金日期不晚于期初日的流水已含在期初现金里；成交结算日未知时按成交日判断（计入缺项由现金汇总列出）。 */
function coveredByOpeningCash(tx, coverDay) {
  const { day } = cashDateOf(tx);
  return (day ?? localTradeDay(tx) ?? '9999') <= coverDay;
}

/**
 * 只给持仓重放用的条目（预览校验等）：账户有生效期初时返回合成 opening 条目，否则空数组。
 * @param {object} account SourceAccount 文档（含 opening）
 * @param {object[]} transactions 该账户已有流水（决定「结单未列出的标的」有哪些）
 * @param {string} [symbol] 只取该标的
 */
function openingPositionEntries(account, transactions, symbol) {
  return isActive(account?.opening) ? positionEntriesOf(account, transactions, symbol) : [];
}

/**
 * 账户的有效账本：已入账流水（现金已含在期初的打标记）+ 合成期初条目。账户没有生效期初时原样返回。
 * @param {object} [options] { symbol: 只取该标的（不含现金条目）; keepUnknownCost: 结单只给了份额的持仓也按期初并入，成本为 null（#233 按日查账） }
 */
function withOpening(account, transactions, { symbol, keepUnknownCost } = {}) {
  if (!isActive(account?.opening)) return transactions;
  const { opening } = account;
  const entries = positionEntriesOf(account, transactions, symbol, { keepUnknownCost });
  if (symbol) return [...transactions, ...entries];
  const cashEntries = cashEntriesOf(account, transactions);
  const covered = new Set(cashEntries.filter(entry => entry.cashAmount !== null).map(entry => entry.currency));
  const tagged = transactions.map(tx => (hasCashEffect(tx) && covered.has(cashCurrencyOf(tx)) && coveredByOpeningCash(tx, opening.statementDate)
    ? { ...tx, openingCashCovered: true }
    : tx));
  return [...tagged, ...entries, ...cashEntries];
}

/** 计入导入预览账本指纹的期初印记：录入、更正、被历史取代都会改变它，旧预览随之作废。 */
function openingStampOf(account) {
  const opening = account?.opening;
  return opening ? `${opening.revision}:${opening.state}:${opening.contentHash}` : null;
}

module.exports = {
  isActive, isReplayablePosition, isUnconvertedCost, openingPositionEntries, withOpening, openingStampOf, coveredByOpeningCash, OPENING_ORDER_RANK
};
