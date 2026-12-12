// 流水读取与券商账户账本的手工写入（TASK-118 / Spec #115 R2）。
// 写入目标只由调用方给出的账户决定；每次写入都在账户锁（transaction/accountLock.js）内
// 「重读 → 按账户重放校验 → 写入」。旧的按组合写入已停用。

const mongoose = require('mongoose');
const Transaction = require('../models/transaction');
const Asset = require('../models/asset');
const ImportBatch = require('../models/importBatch');
const { localTradeDay } = require('./transaction/positionCalculator');
const { visibleQuery, isVisible } = require('./transaction/visibility');
const { requireAccount, assertAccountLedger } = require('./transaction/accountLedger');
const { withAccountLock } = require('./transaction/accountLock');
const { deriveCashAmount } = require('./transaction/cashFlow');
const { memberAccountIds } = require('./portfolio/members');
const { withBatch } = require('./transactionImport/commit');
const { finishDeletion, recoverImportBatch } = require('./transactionImport/recovery');
const { businessError } = require('./transactionImport/common');
// 手动录入只开放四类动作；税款 / 利息 / 划转 / 独立费用目前仅经导入写入（TASK-097）。
const { MANUAL_ACTIONS: ACTIONS, PAIRED_ACTIONS, TRANSFER_ACTIONS } = require('../constants/transaction.constants');

const WRITABLE_FIELDS = ['symbol', 'action', 'quantity', 'price', 'fee', 'date', 'notes'];
const TRANSACTION_SORT = { date: -1, _id: -1 };

function normalizeInput(input, existing = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw businessError(400, 'INVALID_BODY', 'request body must be an object');
  }
  const data = {};
  for (const field of WRITABLE_FIELDS) {
    if (existing[field] !== undefined) data[field] = existing[field];
  }
  for (const field of WRITABLE_FIELDS) {
    if (input[field] !== undefined) data[field] = input[field];
  }
  data.symbol = String(data.symbol || '').trim().toUpperCase();
  data.action = String(data.action || '').trim().toLowerCase();
  data.quantity = Number(data.quantity);
  data.price = Number(data.price);
  data.fee = data.fee === undefined ? 0 : Number(data.fee);
  data.date = data.date ? new Date(data.date) : new Date();

  if (!data.symbol) throw businessError(400, 'INVALID_SYMBOL', 'symbol is required');
  if (!ACTIONS.includes(data.action)) {
    throw businessError(400, 'INVALID_ACTION', `action must be one of: ${ACTIONS.join(', ')}`);
  }
  if (!Number.isFinite(data.quantity) || data.quantity <= 0) {
    throw businessError(400, 'INVALID_QUANTITY', 'quantity must be greater than zero');
  }
  if (!Number.isFinite(data.price) || data.price <= 0) {
    throw businessError(400, 'INVALID_PRICE', 'price must be greater than zero');
  }
  if (!Number.isFinite(data.fee) || data.fee < 0) {
    throw businessError(400, 'INVALID_FEE', 'fee must be a non-negative number');
  }
  if (Number.isNaN(data.date.getTime())) {
    throw businessError(400, 'INVALID_DATE', 'date must be a valid date');
  }
  if (data.notes !== undefined && typeof data.notes !== 'string') {
    throw businessError(400, 'INVALID_NOTES', 'notes must be a string');
  }
  return data;
}

/** 标的须存在且启用；返回写入流水的资产快照。 */
async function assetSnapshot(symbol) {
  const asset = await Asset.findOne({ symbol });
  if (!asset) throw businessError(404, 'ASSET_NOT_FOUND', `Asset ${symbol} not found`);
  if (!asset.active) throw businessError(400, 'ASSET_INACTIVE', `Asset ${symbol} is inactive`);
  return { assetType: asset.type, market: asset.market, currency: asset.currency };
}

/**
 * 已入账流水，倒序分页；各筛选条件取交集。
 * portfolioId 按当前归属筛选（成员账户的全部流水），不看流水上的历史组合字段。
 */
async function getTransactions({ page = 1, pageSize = 20, portfolioId, sourceAccountId, symbol } = {}) {
  const query = visibleQuery();
  if (sourceAccountId) query.sourceAccountId = sourceAccountId;
  if (portfolioId) {
    const members = await memberAccountIds(portfolioId);
    query.sourceAccountId = { $in: sourceAccountId ? members.filter(id => id === String(sourceAccountId)) : members };
  }
  if (symbol) query.symbol = symbol.trim().toUpperCase();
  const [total, data] = await Promise.all([
    Transaction.countDocuments(query),
    Transaction.find(query)
      .sort(TRANSACTION_SORT)
      .skip((page - 1) * pageSize)
      .limit(pageSize)
  ]);
  return { total, data };
}

function getTransactionsByPortfolio(portfolioId, options = {}) {
  return getTransactions({ ...options, portfolioId });
}

async function getTransactionById(id) {
  const transaction = await Transaction.findById(id);
  return isVisible(transaction) ? transaction : null;
}

// ── 券商账户账本 ──

/** 请求体中的归属字段只允许与当前账户 / 原流水一致，其余一律拒绝，不静默忽略。 */
function assertOwnership(input, accountId, existing) {
  if (input?.sourceAccountId !== undefined && String(input.sourceAccountId) !== String(accountId)) {
    throw businessError(400, 'SOURCE_ACCOUNT_MISMATCH', '提交的账户与当前券商账户不一致，没有写入；请回到对应账户操作');
  }
  if (input?.portfolioId !== undefined && String(input.portfolioId) !== String(existing?.portfolioId)) {
    throw businessError(400, 'PORTFOLIO_ID_IMMUTABLE', '流水归属由券商账户决定，不能指定或修改所属组合');
  }
}

function transactionNotFound() {
  return businessError(404, 'TRANSACTION_NOT_FOUND', '该券商账户下没有这笔流水');
}

/** 账户内的一笔已入账流水；不属于该账户即 404。 */
async function requireAccountTransaction(accountId, id) {
  if (!mongoose.Types.ObjectId.isValid(id)) throw businessError(400, 'INVALID_TRANSACTION_ID', '流水 id 无效');
  const transaction = await Transaction.findById(id).lean();
  if (!isVisible(transaction) || String(transaction.sourceAccountId) !== String(accountId)) throw transactionNotFound();
  return transaction;
}

async function getAccountTransactions(accountId, { page, pageSize, symbol } = {}) {
  const account = await requireAccount(accountId);
  return getTransactions({ page, pageSize, symbol, sourceAccountId: account._id });
}

async function getAccountTransaction(accountId, id) {
  const account = await requireAccount(accountId);
  return requireAccountTransaction(account._id, id);
}

async function createAccountTransaction(accountId, input) {
  const account = await requireAccount(accountId);
  assertOwnership(input, account._id);
  const data = normalizeInput(input);
  const transaction = { ...data, ...await assetSnapshot(data.symbol), sourceAccountId: account._id };
  return withAccountLock([account._id], async (lock) => {
    // 锁内复核：等待期间账户可能已被删除
    await requireAccount(account._id);
    await assertAccountLedger(account._id, { symbol: transaction.symbol, candidate: transaction });
    await lock.confirm();
    return (await Transaction.create(transaction)).toObject();
  });
}

const CASH_INPUT_FIELDS = ['symbol', 'action', 'quantity', 'price', 'fee'];

/**
 * 编辑后须一并改变的派生字段 → { set, unset }：
 * - 带时刻的流水只填了日期：同一当地交易日视为未改，否则降为仅日期精度；
 * - 当地交易日改变：原交易日上确认的 orderRank 与报表结算日作废；
 * - 影响现金的字段改变：报表现金额按新值推算，推算不出则清空（显示为缺项，不沿用旧值）。
 */
function dependentChanges(existing, next, input) {
  const set = {};
  const unset = [];
  if (existing.dateKind === 'datetime' && /^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
    if (input.date === localTradeDay(existing)) set.date = existing.date;
    else {
      set.dateKind = 'date';
      unset.push('timeZone', 'timeZoneSource');
    }
  }
  if (localTradeDay(existing) !== localTradeDay({ ...existing, ...next, ...set })) {
    if (existing.orderRank !== undefined) unset.push('orderRank');
    if (existing.settlementDate) {
      unset.push('settlementDate');
      set.settlementStatus = 'unknown';
    }
  }
  if (CASH_INPUT_FIELDS.some(field => (existing[field] ?? 0) !== next[field])) {
    if (existing.grossAmount !== undefined) set.grossAmount = next.quantity * next.price;
    if (existing.feeSource !== undefined && (existing.fee ?? 0) !== next.fee) set.feeSource = 'user';
    if (existing.cashAmount !== undefined) {
      // 换成其他币种的标的后，原现金币种与报表汇率不再适用
      const sameCurrency = existing.currency === next.currency;
      if (!sameCurrency) {
        set.cashCurrency = next.currency;
        unset.push('cashFxRate');
      }
      const cashAmount = deriveCashAmount(sameCurrency
        ? { ...next, cashCurrency: existing.cashCurrency, cashFxRate: existing.cashFxRate }
        : next);
      if (cashAmount === null) unset.push('cashAmount', 'cashAmountSource');
      else Object.assign(set, { cashAmount, cashAmountSource: 'derived' });
    }
  }
  return { set, unset };
}

async function updateAccountTransaction(accountId, id, input) {
  const account = await requireAccount(accountId);
  return withAccountLock([account._id], async (lock) => {
    const existing = await requireAccountTransaction(account._id, id);
    assertOwnership(input, account._id, existing);
    // 导入专有与成对流水不可编辑（Human 决定 10）：只改一端会使两个账本对不上，应删除后重新录入
    if (!ACTIONS.includes(existing.action)) {
      throw businessError(400, 'TRANSACTION_NOT_EDITABLE', '该类流水由导入或划转写入，不能编辑；可删除后重新录入');
    }
    const data = normalizeInput(input, existing);
    const next = { ...data, ...await assetSnapshot(data.symbol) };
    const { set, unset } = dependentChanges(existing, next, input);
    // TASK-096：校验沿用已确认的重放顺序（orderRank / sequence / 导入批次），与编辑后的重放一致
    const candidate = { ...existing, ...next, ...set };
    for (const field of unset) delete candidate[field];
    for (const symbol of new Set([existing.symbol, next.symbol])) {
      await assertAccountLedger(account._id, {
        symbol, without: [id], candidate: symbol === next.symbol ? candidate : undefined
      });
    }
    await lock.confirm();
    const update = { $set: { ...next, ...set } };
    if (unset.length) update.$unset = Object.fromEntries(unset.map(field => [field, '']));
    const updated = await Transaction.findOneAndUpdate(
      { _id: id, sourceAccountId: account._id }, update, { new: true, runValidators: true, context: 'query' }
    ).lean();
    if (!updated) throw transactionNotFound();
    return updated;
  });
}

// 必须两端共同存在的成对流水（Human 决定 10）：换汇两端、证券划转两端
const PAIRED_LEG_ACTIONS = Object.freeze([...PAIRED_ACTIONS, ...TRANSFER_ACTIONS]);

/** 成对流水的全部端（含自身）：同一次导入确认（importBatchId）写入的同组号同类流水。 */
async function pairedLegsOf(transaction) {
  if (!PAIRED_LEG_ACTIONS.includes(transaction.action) || !transaction.pairGroupId) return [transaction];
  const family = TRANSFER_ACTIONS.includes(transaction.action) ? TRANSFER_ACTIONS : PAIRED_ACTIONS;
  const legs = await Transaction.find(visibleQuery({
    pairGroupId: transaction.pairGroupId,
    'source.importBatchId': transaction.source?.importBatchId,
    action: { $in: [...family] }
  })).lean();
  return legs.some(leg => String(leg._id) === String(transaction._id)) ? legs : [transaction, ...legs];
}

/** 账户内该流水及其全部对端；对端尚未归入任何账户时无法加锁与校验，拒绝处理。 */
async function requirePairedLegs(accountId, id) {
  const legs = await pairedLegsOf(await requireAccountTransaction(accountId, id));
  if (legs.some(leg => !leg.sourceAccountId)) {
    throw businessError(409, 'COUNTERPART_NOT_IN_ACCOUNT', '这笔成对流水的另一端尚未归入券商账户，请先完成迁移再删除');
  }
  return legs;
}

const accountIdsOf = legs => [...new Set(legs.map(leg => String(leg.sourceAccountId)))];

/** 该流水此前已被成对删除（可能中途崩溃、尚未删完）的日志；只对参与过的账户可见。 */
async function earlierDeletion(accountId, id) {
  const [journal] = await ImportBatch.find({ kind: 'deletion', deletes: String(id) }).lean();
  return journal?.accountIds.some(item => String(item) === String(accountId)) ? journal : null;
}

/**
 * 删除流水。成对流水（换汇 / 证券划转）删除一端即两端一起删除（决定 10，界面先确认），不留单边；
 * 两端所在账户同时持锁，各自重放校验，任一超卖即拒绝且不删除。
 * 多端删除先登记日志再删除：中途崩溃由下一个写入者（含重试本请求）按日志补完（transactionImport/recovery.js）。
 * 重复删除同一对返回同样的 deletedIds。返回被删除的流水，另附 deletedIds（全部被删除的 id）与 accountIds（受影响的账户）。
 */
async function deleteAccountTransaction(accountId, id, input) {
  const account = await requireAccount(accountId);
  assertOwnership(input, account._id);
  const started = await earlierDeletion(account._id, id);
  const lockedIds = started ? started.accountIds.map(String) : accountIdsOf(await requirePairedLegs(account._id, id));
  return withBatch(lockedIds, 'deletion', async ({ batchId, lock, open }) => {
    const earlier = await earlierDeletion(account._id, id);
    if (earlier) {
      await recoverImportBatch(earlier._id);
      return { _id: String(id), deletedIds: earlier.deletes.map(String), accountIds: earlier.accountIds.map(String) };
    }
    const legs = await requirePairedLegs(account._id, id);
    if (accountIdsOf(legs).some(item => !lockedIds.includes(item))) {
      throw businessError(409, 'ACCOUNT_LEDGER_BUSY', '该流水刚被其他操作修改，请刷新后重试');
    }
    const legIds = legs.map(leg => String(leg._id));
    for (const leg of legs.filter(item => item.symbol)) {
      await assertAccountLedger(leg.sourceAccountId, { symbol: leg.symbol, without: legIds });
    }
    if (legIds.length > 1) {
      await open({ sourceAccountId: account._id, deletes: legIds });
      await lock.confirm();
      await finishDeletion({ _id: batchId, deletes: legIds });
    } else {
      await lock.confirm();
      await Transaction.deleteMany({ _id: { $in: legIds } });
    }
    return { ...legs.find(leg => String(leg._id) === String(id)), deletedIds: legIds, accountIds: lockedIds };
  });
}

// ───────────────────────── TR-08：A股整手软警告 ─────────────────────────

const CN_LOT_MARKETS = ['CN-SH', 'CN-SZ'];
const CN_LOT_SIZE = 100;

/**
 * A股整手警告（不阻断）：CN 市场买入非 100 股整数倍时返回警告。
 * @returns {Array<string>} 警告数组（无警告为空）
 */
function detectLotWarnings({ asset, action, quantity }) {
  if (action !== 'buy' || !asset || !CN_LOT_MARKETS.includes(asset.market)) return [];
  const qty = Number(quantity);
  if (!Number.isFinite(qty) || qty <= 0) return [];
  if (qty % CN_LOT_SIZE !== 0) {
    return [`CN_LOT_SIZE:${asset.symbol}`];
  }
  return [];
}

module.exports = {
  TRANSACTION_SORT,
  assetSnapshot,
  getTransactions,
  getTransactionsByPortfolio,
  getTransactionById,
  getAccountTransactions,
  getAccountTransaction,
  createAccountTransaction,
  updateAccountTransaction,
  deleteAccountTransaction,
  detectLotWarnings
};
