// 券商账户账本的读取与重放（TASK-118 / Spec #115 R2）。
// 移动平均成本与可售份额以账户为界：组合 / 家庭汇总应对每个账户分别重放，再按（标的, 币种）相加，
// 不要把多个账户的流水混在一起重放（实现见 accountAggregate.js）。纯函数与读库函数分开，汇总方可批量读取后自行组合。

const mongoose = require('mongoose');
const SourceAccount = require('../../models/sourceAccount');
const Transaction = require('../../models/transaction');
const marketData = require('../marketData.service');
const { calculatePositions, replayLedger, OPENING_CASH_ACTION } = require('./positionCalculator');
const { withOpening } = require('./accountOpening');
const { visibleQuery, pendingQuery } = require('./visibility');
const { isCashAction } = require('../../constants/transaction.constants');
const { cashCurrencyOf, cashDateOf, deriveCashAmount, hasCashAmount, hasCashEffect, roundMoney } = require('./cashFlow');
const { todayString } = require('../../utils/marketTime');
const { businessError } = require('../transactionImport/common');

// 随现金结果返回，界面原样展示
const CASH_RULES = Object.freeze([
  '余额为已入账流水的现金累计，不含未录入流水的期初现金（可在本账户新增「现金划入」补记）。',
  '未记现金金额的买入、卖出、现金分红按 份额 × 价格 与费用推算。',
  '已结算部分只计入结算日（现金类流水无结算日时按活动日）不晚于今天的流水。'
]);

const CASH_MISSING_REASONS = Object.freeze({
  CASH_AMOUNT_MISSING: '有流水缺少现金金额，无法给出余额',
  SETTLEMENT_UNKNOWN: '有成交结算日未知，未计入已结算部分',
  OPENING_CASH_MISSING: '账户期初（结单）缺少该币种的现金金额，无法给出余额',
  IMPORT_PENDING: '有未完成提交的导入流水（不可见）'
});

// ── 读库 ──

/** 账户原始文档；id 非法 400、不存在 404。 */
async function requireAccount(accountId) {
  if (!mongoose.Types.ObjectId.isValid(accountId)) {
    throw businessError(400, 'INVALID_SOURCE_ACCOUNT_ID', '券商账户 id 无效');
  }
  const account = await SourceAccount.findById(accountId).lean();
  if (!account) throw businessError(404, 'SOURCE_ACCOUNT_NOT_FOUND', '券商账户不存在');
  return account;
}

/**
 * 一次读取多个账户（传账户文档的 _id）的账本 → Map<账户 id, 流水[]>（没有流水的账户为空数组；顺序由重放函数决定）。
 * 账户有生效的结单期初（#185）时，列表里并入合成期初条目（opening / opening_cash，不是真实流水），
 * 已含在期初现金里的流水带 openingCashCovered 标记；持仓重放与现金汇总据此只计期初之后的影响。
 */
async function readAccountLedgers(accountIds, { symbol } = {}) {
  const ids = [...new Set(accountIds.map(String))];
  const ledgers = new Map(ids.map(id => [id, []]));
  if (!ids.length) return ledgers;
  const query = { sourceAccountId: { $in: ids } };
  if (symbol) query.symbol = String(symbol).trim().toUpperCase();
  const [transactions, accounts] = await Promise.all([
    Transaction.find(visibleQuery(query)).lean(),
    SourceAccount.find({ _id: { $in: ids }, opening: { $exists: true } }).lean()
  ]);
  for (const tx of transactions) ledgers.get(String(tx.sourceAccountId)).push(tx);
  for (const account of accounts) {
    const id = String(account._id);
    ledgers.set(id, withOpening(account, ledgers.get(id), { symbol: query.symbol }));
  }
  return ledgers;
}

/** 账本涉及的标的（取最新价用） */
function symbolsOf(transactions) {
  return [...new Set(transactions.map(tx => tx.symbol).filter(Boolean))];
}

// ── 持仓（纯函数） ──

/**
 * 重放单个账户的账本。逐标的重放：某标的账本不成立（如超卖）时列入 issues，不影响其他标的。
 * @returns {{ positions: object[], closed: object[], issues: object[] }}
 *   positions：在持仓（字段同 calculatePositions）；closed：已清仓标的（含 realizedPnl）；
 *   issues：{ symbol, currency, code, message }。
 */
function replayAccount(transactions, latestPrices = {}) {
  const bySymbol = new Map();
  for (const tx of transactions) {
    if (!tx.symbol) continue;
    if (!bySymbol.has(tx.symbol)) bySymbol.set(tx.symbol, []);
    bySymbol.get(tx.symbol).push(tx);
  }
  const positions = [];
  const closed = [];
  const issues = [];
  for (const symbol of [...bySymbol.keys()].sort()) {
    const list = bySymbol.get(symbol);
    // 一个标的只应有一个原币种；混入另一个时数量与成本都不能合并，两个币种都按缺失处理
    const currencies = [...new Set(list.filter(tx => !isCashAction(tx.action) && tx.currency).map(tx => tx.currency))].sort();
    if (currencies.length > 1) {
      const message = `${symbol} 的流水出现了多个币种（${currencies.join('、')}），无法推算持仓`;
      issues.push(...currencies.map(currency => ({ symbol, currency, code: 'MIXED_CURRENCY', message })));
      continue;
    }
    try {
      const open = calculatePositions(list, latestPrices);
      if (open.length) positions.push(...open);
      else closed.push(...replayLedger(list).values());
    } catch (error) {
      if (error.status !== 400) throw error;
      issues.push({ symbol, currency: list.find(tx => tx.currency)?.currency || null, code: error.code, message: error.message });
    }
  }
  return { positions, closed, issues };
}

/** 按币种合计（不跨币种）。有账本不成立的标的时该币种整行为 null；缺价时只有市值与未实现盈亏为 null。 */
function positionTotals({ positions, closed, issues }) {
  const sum = (list, field) => (list.some(item => item[field] == null)
    ? null
    : roundMoney(list.reduce((total, item) => total + item[field], 0)));
  const currencies = [...new Set([...positions, ...closed, ...issues].map(item => item.currency))].sort();
  return currencies.map(currency => {
    const own = list => list.filter(item => item.currency === currency);
    if (own(issues).length) {
      return { currency, remainingCost: null, marketValue: null, unrealizedPnl: null, unrealizedPct: null, realizedPnl: null };
    }
    const remainingCost = sum(own(positions), 'remainingCost');
    const unrealizedPnl = sum(own(positions), 'unrealizedPnl');
    return {
      currency,
      remainingCost,
      marketValue: sum(own(positions), 'marketValue'),
      unrealizedPnl,
      unrealizedPct: unrealizedPnl === null || !remainingCost ? null : roundMoney(unrealizedPnl / remainingCost * 100),
      realizedPnl: sum([...own(positions), ...own(closed)], 'realizedPnl')
    };
  });
}

// ── 现金（纯函数） ──

/**
 * 单个账户按原币种的现金余额。缺金额的流水不按 0 计：该币种余额为 null 并列出缺项。
 * @param {object[]} transactions 已入账流水
 * @param {object} [options] { pending: 未完成提交的流水, today: 'YYYY-MM-DD', activityDayOf: 现金类流水的归日规则（见 cashDateOf） }
 */
function summarizeCash(transactions, { pending = [], today = todayString(), activityDayOf } = {}) {
  const buckets = new Map();
  const bucketOf = (tx) => {
    const currency = cashCurrencyOf(tx);
    if (!buckets.has(currency)) {
      buckets.set(currency, {
        balance: 0, settled: 0, receivable: 0, payable: 0, derivedCount: 0,
        counts: { CASH_AMOUNT_MISSING: 0, SETTLEMENT_UNKNOWN: 0, IMPORT_PENDING: 0, OPENING_CASH_MISSING: 0 }
      });
    }
    return buckets.get(currency);
  };
  for (const tx of transactions.filter(item => item.action === OPENING_CASH_ACTION)) {
    const bucket = bucketOf(tx);
    if (tx.cashAmount === null) {
      bucket.counts.OPENING_CASH_MISSING += 1;
      continue;
    }
    bucket.balance += tx.cashAmount;
    bucket.settled += tx.cashAmount;
  }
  for (const tx of transactions.filter(item => hasCashEffect(item) && !item.openingCashCovered)) {
    const bucket = bucketOf(tx);
    const amount = hasCashAmount(tx) ? tx.cashAmount : deriveCashAmount(tx);
    const { day } = cashDateOf(tx, activityDayOf);
    if (!day) bucket.counts.SETTLEMENT_UNKNOWN += 1;
    if (amount === null) {
      bucket.counts.CASH_AMOUNT_MISSING += 1;
      continue;
    }
    if (!hasCashAmount(tx)) bucket.derivedCount += 1;
    bucket.balance += amount;
    if (day && day <= today) bucket.settled += amount;
    else if (amount > 0) bucket.receivable += amount;
    else bucket.payable -= amount;
  }
  for (const tx of pending.filter(hasCashEffect)) bucketOf(tx).counts.IMPORT_PENDING += 1;

  return [...buckets.keys()].sort().map(currency => {
    const { balance, settled, receivable, payable, derivedCount, counts } = buckets.get(currency);
    const incomplete = counts.CASH_AMOUNT_MISSING > 0 || counts.OPENING_CASH_MISSING > 0;
    // 结算日未知的成交无法分辨是否已结算：应收应付不给数
    const unsplit = incomplete || counts.SETTLEMENT_UNKNOWN > 0;
    return {
      currency,
      balance: incomplete ? null : roundMoney(balance),
      settledBalance: incomplete ? null : roundMoney(settled),
      receivable: unsplit ? null : roundMoney(receivable),
      payable: unsplit ? null : roundMoney(payable),
      derivedCount,
      missing: Object.keys(counts).filter(code => counts[code])
        .map(code => ({ code, count: counts[code], reason: CASH_MISSING_REASONS[code] }))
    };
  });
}

// ── 账户详情 ──

async function getAccountPositions(accountId) {
  const account = await requireAccount(accountId);
  const transactions = (await readAccountLedgers([account._id])).get(String(account._id));
  const symbols = symbolsOf(transactions);
  const replayed = replayAccount(transactions, symbols.length ? await marketData.getLatestPriceDetails(symbols) : {});
  return { positions: replayed.positions, issues: replayed.issues, totals: positionTotals(replayed) };
}

async function getAccountCash(accountId) {
  const account = await requireAccount(accountId);
  const [ledgers, pending] = await Promise.all([
    readAccountLedgers([account._id]),
    Transaction.find(pendingQuery({ sourceAccountId: account._id })).lean()
  ]);
  const asOf = todayString();
  return { asOf, currencies: summarizeCash(ledgers.get(String(account._id)), { pending, today: asOf }), rules: CASH_RULES };
}

// ── 写入前校验（须在账户锁内调用） ──

/**
 * 校验账户内某标的在「去掉 without、加上 candidate」之后账本仍成立；不成立时抛 400（如 INSUFFICIENT_POSITION）。
 * @param {object} change { symbol, without?: 流水 id[], candidate?: 流水 }
 */
async function assertAccountLedger(accountId, { symbol, without = [], candidate }) {
  const removed = new Set(without.map(String));
  const current = (await readAccountLedgers([accountId], { symbol })).get(String(accountId));
  const next = current.filter(tx => !removed.has(String(tx._id)));
  replayLedger(candidate ? [...next, candidate] : next);
}

module.exports = {
  CASH_RULES,
  requireAccount,
  readAccountLedgers,
  symbolsOf,
  replayAccount,
  positionTotals,
  summarizeCash,
  getAccountPositions,
  getAccountCash,
  assertAccountLedger
};
