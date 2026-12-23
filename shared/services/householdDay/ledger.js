// 某一家庭日的逐户账本读数（#233）：一次读库，之后是纯函数。
// 先按所选日限定可用流水与结单期初，再沿用账户账本的重放、期初覆盖与现金口径；缺依据的数量 / 金额为 null，绝不记 0。
// gaps 为账本缺项 { accountId, symbol?, currency?, code, message }；估值缺项另带影响与核对入口（gaps.js）。

const SourceAccount = require('../../models/sourceAccount');
const Transaction = require('../../models/transaction');
const { visibleQuery } = require('../transaction/visibility');
const { replayAccount, summarizeCash } = require('../transaction/accountLedger');
const { compareTransactions, localTradeDay } = require('../transaction/positionCalculator');
const { isActive, withOpening } = require('../transaction/accountOpening');
const { historyContinuity } = require('../accountOpening.service');
const {
  SETTLED_TRADE_ACTIONS, cashCurrencyOf, cashDateOf, deriveCashAmount, hasCashAmount, hasCashEffect
} = require('../transaction/cashFlow');
const { shiftDate } = require('../../utils/marketTime');
const { familyDayOf, isWithinReading } = require('./day');

/** 全部账户与各自的已入账流水（不截日期）。 */
async function readHouseholdLedgers() {
  const [accounts, transactions] = await Promise.all([
    SourceAccount.find({}).sort({ _id: 1 }).lean(),
    Transaction.find(visibleQuery({ sourceAccountId: { $ne: null } })).lean()
  ]);
  const byAccount = new Map(accounts.map(account => [String(account._id), []]));
  for (const tx of transactions) byAccount.get(String(tx.sourceAccountId))?.push(tx);
  return accounts.map(account => ({ account, transactions: byAccount.get(String(account._id)) }));
}

/** 当日流水的展示行：现金金额取流水记录值，缺失时按账本口径推算；无现金效果的动作为 null。 */
function transactionView(tx) {
  const cashEffect = hasCashEffect(tx);
  return {
    id: String(tx._id),
    action: tx.action,
    symbol: tx.symbol ?? null,
    currency: tx.currency,
    quantity: tx.quantity ?? null,
    price: tx.price ?? null,
    fee: tx.fee ?? null,
    date: tx.date,
    dateKind: tx.dateKind ?? 'date',
    timeZone: tx.timeZone ?? null,
    cashAmount: cashEffect ? (hasCashAmount(tx) ? tx.cashAmount : deriveCashAmount(tx)) : null,
    cashCurrency: cashEffect ? cashCurrencyOf(tx) : null,
    settlementDate: tx.settlementDate ?? null,
    settlementStatus: tx.settlementStatus ?? null,
    notes: tx.notes ?? null,
    source: tx.source ? { fileName: tx.source.fileName ?? null, rowNumber: tx.source.rowNumber ?? null } : null
  };
}

/** 交易日口径现金 = 已结算余额 + 未结算应收 − 未结算应付；结算日未知时只给交易日口径金额。 */
function cashRows(ledger, { date, timeZone }) {
  // 现金类流水的活动日与当日流水一样按家庭时区归日
  return summarizeCash(ledger, { today: date, activityDayOf: tx => familyDayOf(tx, timeZone) }).map(({ currency, balance, settledBalance, receivable, payable, missing }) => ({
    currency, balance, settledBalance: receivable === null ? null : settledBalance, receivable, payable, missing
  }));
}

/** 有持仓而账本没有现金记录的币种：结单列全了现金才是有依据的零，否则未知。 */
function uncashedRow(currency, evidencedZero) {
  const amount = evidencedZero ? 0 : null;
  return {
    currency, balance: amount, settledBalance: amount, receivable: amount, payable: amount,
    missing: evidencedZero ? [] : [{ code: 'CASH_EVIDENCE_MISSING', count: 1, reason: '账本和结单都没有该币种现金的依据' }]
  };
}

const positionRow = fields => ({
  symbol: fields.symbol,
  currency: fields.currency ?? null,
  assetType: fields.assetType ?? null,
  market: fields.market ?? null,
  quantity: fields.quantity ?? null,
  remainingCost: fields.remainingCost ?? null,
  avgCost: fields.avgCost ?? null,
  status: fields.quantity == null ? 'unverified' : 'ok'
});

// 结单日前这么多个自然日内、结算日未知的成交，可能在结单日之后才结算（常规交收 T+1 / T+2，留出节假日余量）
const UNCONFIRMED_SETTLEMENT_DAYS = 7;

/** 结单期初自其覆盖日的日终起适用（覆盖日当天须已结束）。 */
function openingAt(account, day) {
  const { opening } = account;
  if (!isActive(opening)) return { applies: null, later: null };
  const covered = opening.statementDate < day.date || (opening.statementDate === day.date && day.finished);
  return covered ? { applies: opening, later: null } : { applies: null, later: opening };
}

/** 结单没有给出依据、无法可靠接续的标的：结单列了但没有份额，或结单未列全而该标的没有列出。 */
function unsupportedSymbols(opening, usable) {
  const listed = new Map(opening.positions.map(item => [item.symbol, item]));
  const symbols = new Map(usable.filter(tx => tx.symbol).map(tx => [tx.symbol, tx]));
  for (const item of opening.positions) symbols.set(item.symbol, item);
  return [...symbols.values()].filter(({ symbol }) => (listed.has(symbol)
    ? typeof listed.get(symbol).quantity !== 'number'
    : !opening.positionsComplete));
}

function openingGaps(opening, usable, gap) {
  if (!opening.positionsComplete) gap('OPENING_POSITIONS_INCOMPLETE', '结单期初未列全持仓，未列出的标的待核对');
  if (!opening.cashComplete) gap('OPENING_CASH_INCOMPLETE', '结单期初未列全币种现金，未列出的币种待核对');
  const from = shiftDate(opening.statementDate, -UNCONFIRMED_SETTLEMENT_DAYS);
  const unconfirmed = usable.filter((tx) => {
    if (!SETTLED_TRADE_ACTIONS.includes(tx.action) || !hasCashEffect(tx) || cashDateOf(tx).day) return false;
    const traded = localTradeDay(tx);
    return traded > from && traded <= opening.statementDate;
  });
  for (const currency of new Set(unconfirmed.map(cashCurrencyOf))) {
    gap('OPENING_SETTLEMENT_UNCONFIRMED', '结单日前的成交结算日未知，结单现金是否已含该笔待核对', { currency });
  }
}

/** 单个账户在所选日的读数。 */
function readAccountDay(account, transactions, day) {
  const accountId = String(account._id);
  const usable = transactions.filter(tx => isWithinReading(tx, day));
  const gaps = [];
  const gap = (code, message, extra = {}) => gaps.push({ accountId, code, message, ...extra });

  const { applies, later } = openingAt(account, day);
  const ledger = applies ? withOpening(account, usable, { keepUnknownCost: true }) : usable;
  // 覆盖日之前：账本历史与结单对得上的部分照常读数，接不上的标为待核对
  const history = later ? historyContinuity(account, transactions) : null;
  if (later && !(usable.length && history.complete)) {
    gap('BEFORE_OPENING', `早于结单期初日 ${later.statementDate}，账本历史与期初未能全部核对一致，未核对的读数待核对`);
  } else if (!applies && !usable.length) {
    gap('NO_LEDGER_EVIDENCE', '所选日及之前没有账本流水或适用的结单期初');
  }

  const { positions, issues } = replayAccount(ledger);
  const rows = new Map(positions.map(item => [`${item.symbol}:${item.currency}`, positionRow(item)]));
  for (const { symbol, currency, code, message } of issues) {
    rows.set(`${symbol}:${currency}`, positionRow({ symbol, currency }));
    gap(code, message, { symbol, currency });
  }
  // 待核对的持仓：数量为 null；按已入账流水推算出的份额只作参考（ledgerQuantity）
  const unverify = (key, item) => {
    const { quantity } = rows.get(key) || {};
    rows.set(key, { ...positionRow({ ...item, quantity: null, remainingCost: null, avgCost: null }), ledgerQuantity: quantity ?? null });
  };
  if (later) for (const [key, row] of rows) if (!history.symbolMatches(row.symbol)) unverify(key, row);
  if (applies) {
    openingGaps(applies, usable, gap);
    for (const item of unsupportedSymbols(applies, usable)) unverify(`${item.symbol}:${item.currency}`, item);
  }
  for (const row of rows.values()) {
    if (row.quantity !== null && row.remainingCost === null) {
      gap('COST_UNKNOWN', `${row.symbol} 缺原币成本，成本待核对`, { symbol: row.symbol, currency: row.currency });
    }
  }

  let cash = cashRows(ledger, day);
  const cashed = new Set(cash.map(row => row.currency));
  for (const currency of new Set([...rows.values()].map(row => row.currency))) {
    if (!currency || cashed.has(currency)) continue;
    cash.push(uncashedRow(currency, later ? history.cashMatches(currency) : Boolean(applies?.cashComplete)));
  }
  cash.sort((a, b) => a.currency.localeCompare(b.currency));
  for (const row of cash) {
    for (const item of row.missing) gap(item.code, item.reason, { currency: row.currency });
  }
  if (later) {
    cash = cash.map(row => (history.cashMatches(row.currency) ? row : {
      ...row, balance: null, settledBalance: null, receivable: null, payable: null, ledgerBalance: row.balance
    }));
  }

  return {
    accountId,
    status: gaps.length ? 'unverified' : 'ok',
    transactions: usable.filter(tx => familyDayOf(tx, day.timeZone) === day.date).sort(compareTransactions).map(transactionView),
    positions: [...rows.values()].sort((a, b) => a.symbol.localeCompare(b.symbol)),
    cash,
    gaps
  };
}

module.exports = { readHouseholdLedgers, readAccountDay };
