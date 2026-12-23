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
// 手动录入开放成交、分红与入金 / 出金；税款 / 利息 / 划转 / 独立费用目前仅经导入写入（TASK-097）。
const { MANUAL_ACTIONS: ACTIONS, CASH_MOVEMENT_ACTIONS, PAIRED_ACTIONS, TRANSFER_ACTIONS } = require('../constants/transaction.constants');
const { ASSET_CURRENCIES } = require('../constants/asset.constants');

const WRITABLE_FIELDS = ['symbol', 'action', 'quantity', 'price', 'fee', 'date', 'notes'];
// 入金 / 出金没有标的与成交字段
const TRADE_ONLY_FIELDS = ['symbol', 'quantity', 'price', 'fee'];
const TRANSACTION_SORT = { date: -1, _id: -1 };

const isCashMovement = action => CASH_MOVEMENT_ACTIONS.includes(action);

function assertBody(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw businessError(400, 'INVALID_BODY', '请求内容格式无效');
  }
}

/** 本次写入的动作（提交值优先于原值） */
function actionOf(input, existing = {}) {
  return String((input.action !== undefined ? input.action : existing.action) || '').trim().toLowerCase();
}

/** 日期与备注：成交与入金 / 出金同一口径 */
function normalizeDateAndNotes(data) {
  data.date = data.date ? new Date(data.date) : new Date();
  if (Number.isNaN(data.date.getTime())) {
    throw businessError(400, 'INVALID_DATE', '日期无效');
  }
  if (data.notes !== undefined && typeof data.notes !== 'string') {
    throw businessError(400, 'INVALID_NOTES', '备注须为文本');
  }
}

/** 入金 / 出金：金额填正数，方向由动作决定，落库为带符号的现金金额。 */
function normalizeCashInput(input, existing = {}) {
  if (TRADE_ONLY_FIELDS.some(field => input[field] !== undefined && input[field] !== '')) {
    throw businessError(400, 'INVALID_CASH_ENTRY', '入金 / 出金只填币种、金额、日期与备注，没有标的、份额、价格与费用');
  }
  const action = actionOf(input, existing);
  const currency = String(input.currency ?? existing.currency ?? '').trim().toUpperCase();
  const amount = Number(input.amount ?? (existing.cashAmount === undefined ? undefined : Math.abs(existing.cashAmount)));
  if (!ASSET_CURRENCIES.includes(currency)) {
    throw businessError(400, 'INVALID_CURRENCY', `币种须为以下之一：${ASSET_CURRENCIES.join('、')}`);
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    throw businessError(400, 'INVALID_AMOUNT', '金额必须大于 0');
  }
  const data = {
    action, currency, cashCurrency: currency, cashAmount: action === 'cash_out' ? -amount : amount,
    date: input.date ?? existing.date
  };
  const notes = input.notes ?? existing.notes;
  if (notes !== undefined) data.notes = notes;
  normalizeDateAndNotes(data);
  return data;
}

function normalizeInput(input, existing = {}) {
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

  if (!data.symbol) throw businessError(400, 'INVALID_SYMBOL', '请填写标的代码');
  if (!ACTIONS.includes(data.action)) {
    throw businessError(400, 'INVALID_ACTION', `流水类型须为以下之一：${ACTIONS.join('、')}`);
  }
  if (!Number.isFinite(data.quantity) || data.quantity <= 0) {
    throw businessError(400, 'INVALID_QUANTITY', '数量必须大于 0');
  }
  if (!Number.isFinite(data.price) || data.price <= 0) {
    throw businessError(400, 'INVALID_PRICE', '单价必须大于 0');
  }
  if (!Number.isFinite(data.fee) || data.fee < 0) {
    throw businessError(400, 'INVALID_FEE', '手续费不能为负数');
  }
  normalizeDateAndNotes(data);
  return data;
}

/** 标的须存在且启用；返回写入流水的资产快照。 */
async function assetSnapshot(symbol) {
  const asset = await Asset.findOne({ symbol });
  if (!asset) throw businessError(404, 'ASSET_NOT_FOUND', `标的 ${symbol} 不存在`);
  if (!asset.active) throw businessError(400, 'ASSET_INACTIVE', `标的 ${symbol} 已停用`);
  return { assetType: asset.type, market: asset.market, currency: asset.currency };
}

/**
 * 已入账流水，倒序分页；各筛选条件取交集。
 * portfolioId 按当前归属筛选（成员账户的全部流水），不看流水上的历史组合字段。
 */
async function getTransactions({ page = 1, pageSize = 20, portfolioId, sourceAccountId, symbol, fundingReason } = {}) {
  const query = visibleQuery();
  if (fundingReason !== undefined) {
    if (fundingReason !== 'unconfirmed') {
      throw businessError(400, 'INVALID_FUNDING_REASON_FILTER', 'fundingReason 只支持 unconfirmed');
    }
    query.fundingReasonStatus = fundingReason;
  }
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

async function getAccountTransactions(accountId, { page, pageSize, symbol, fundingReason } = {}) {
  const account = await requireAccount(accountId);
  return getTransactions({ page, pageSize, symbol, fundingReason, sourceAccountId: account._id });
}

const FUNDING_REASON_LIMIT = 200;
const FUNDING_REASON_BATCH_LIMIT = 200;

/**
 * #175：给一批流水补录资金原因（自由文本）。只接受待补充或已补录过的流水；任一笔不符整批不写。
 * 只改原因字段：现金金额、币种与持仓不变。
 */
async function recordFundingReason(accountId, input, { operator } = {}) {
  const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
  if (!reason || reason.length > FUNDING_REASON_LIMIT) {
    throw businessError(400, 'INVALID_FUNDING_REASON', `资金原因须为 1～${FUNDING_REASON_LIMIT} 字`);
  }
  const ids = Array.isArray(input?.transactionIds) ? [...new Set(input.transactionIds)] : [];
  if (!ids.length || ids.length > FUNDING_REASON_BATCH_LIMIT || !ids.every(id => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id))) {
    throw businessError(400, 'INVALID_TRANSACTION_ID', `须选择 1～${FUNDING_REASON_BATCH_LIMIT} 笔有效的流水`);
  }
  const account = await requireAccount(accountId);
  return withAccountLock([account._id], async (lock) => {
    const found = (await Transaction.find(visibleQuery({ sourceAccountId: account._id, _id: { $in: ids } })).lean());
    if (found.length !== ids.length) throw transactionNotFound();
    if (!found.every(tx => tx.fundingReasonStatus === 'unconfirmed' || tx.fundingReason)) {
      throw businessError(400, 'FUNDING_REASON_NOT_APPLICABLE', '所选流水中有不需要补充资金原因的记录，没有写入');
    }
    await lock.confirm();
    const outcome = await Transaction.updateMany(
      { _id: { $in: ids }, sourceAccountId: account._id },
      {
        $set: { fundingReason: reason, fundingReasonRecordedAt: new Date(), fundingReasonRecordedBy: operator },
        $unset: { fundingReasonStatus: '' }
      },
      { runValidators: true }
    );
    return { updated: outcome.matchedCount };
  });
}

async function getAccountTransaction(accountId, id) {
  const account = await requireAccount(accountId);
  return requireAccountTransaction(account._id, id);
}

async function createAccountTransaction(accountId, input) {
  const account = await requireAccount(accountId);
  assertOwnership(input, account._id);
  assertBody(input);
  const cash = isCashMovement(actionOf(input));
  const data = cash ? normalizeCashInput(input) : normalizeInput(input);
  const snapshot = cash ? {} : await assetSnapshot(data.symbol);
  const transaction = { ...data, ...snapshot, sourceAccountId: account._id };
  return withAccountLock([account._id], async (lock) => {
    // 锁内复核：等待期间账户可能已被删除
    await requireAccount(account._id);
    // 入金 / 出金不改变持仓，没有账本可校验
    if (!cash) await assertAccountLedger(account._id, { symbol: transaction.symbol, candidate: transaction });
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
    // 导入专有与成对流水不可编辑（Human 决定 10）：只改一端会使两个账本对不上，应删除后重新录入。
    // 导入写入的现金划入 / 划出是报表事实，同样只读。
    const cash = isCashMovement(existing.action);
    if (!ACTIONS.includes(existing.action) || (cash && existing.source?.kind === 'import')) {
      throw businessError(400, 'TRANSACTION_NOT_EDITABLE', '该类流水由导入或划转写入，不能编辑；可删除后重新录入');
    }
    assertBody(input);
    const action = actionOf(input, existing);
    if (ACTIONS.includes(action) && isCashMovement(action) !== cash) {
      throw businessError(400, 'TRANSACTION_KIND_IMMUTABLE', '不能在成交与入金 / 出金之间改类型；请删除后重新录入');
    }
    if (cash) {
      const next = normalizeCashInput(input, existing);
      await lock.confirm();
      const updated = await Transaction.findOneAndUpdate(
        { _id: id, sourceAccountId: account._id }, { $set: next }, { returnDocument: 'after', runValidators: true, context: 'query' }
      ).lean();
      if (!updated) throw transactionNotFound();
      return updated;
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
      { _id: id, sourceAccountId: account._id }, update, { returnDocument: 'after', runValidators: true, context: 'query' }
    ).lean();
    if (!updated) throw transactionNotFound();
    return updated;
  });
}

// 必须两端共同存在的成对流水（Human 决定 10）：换汇两端、证券划转两端
const PAIRED_LEG_ACTIONS = Object.freeze([...PAIRED_ACTIONS, ...TRANSFER_ACTIONS]);

// 跨账户现金划转（#186）：带 transfer 对端标记的入金 / 出金两端，同证券划转一样成对删除
const CASH_TRANSFER_FAMILY = Object.freeze(['cash_in', 'cash_out']);
const isCashTransferLeg = tx => CASH_TRANSFER_FAMILY.includes(tx.action) && Boolean(tx.transfer && tx.pairGroupId);
const familyOf = tx => (isCashTransferLeg(tx) ? CASH_TRANSFER_FAMILY : TRANSFER_ACTIONS.includes(tx.action) ? TRANSFER_ACTIONS : PAIRED_ACTIONS);

/** 成对流水的全部端（含自身）：同一次导入确认（importBatchId）写入的同组号同类流水。 */
async function pairedLegsOf(transaction) {
  if (!(PAIRED_LEG_ACTIONS.includes(transaction.action) || isCashTransferLeg(transaction)) || !transaction.pairGroupId) return [transaction];
  const family = familyOf(transaction);
  const legs = await Transaction.find(visibleQuery({
    pairGroupId: transaction.pairGroupId,
    'source.importBatchId': transaction.source?.importBatchId,
    action: { $in: [...family] },
    ...(isCashTransferLeg(transaction) ? { transfer: { $exists: true } } : {})
  })).lean();
  return legs.some(leg => String(leg._id) === String(transaction._id)) ? legs : [transaction, ...legs];
}

/**
 * pairedLegsOf 的批量版：按成对组号一次（分块）查库，返回 Map<流水 id, 全部端>。
 * 大账户（数百至上千笔）清空 / 删除时避免逐笔查库。
 */
async function pairedLegsOfMany(transactions) {
  const result = new Map();
  const isPaired = tx => (PAIRED_LEG_ACTIONS.includes(tx.action) || isCashTransferLeg(tx)) && tx.pairGroupId;
  const paired = transactions.filter(isPaired);
  for (const tx of transactions) if (!isPaired(tx)) result.set(String(tx._id), [tx]);
  const groups = [...new Set(paired.map(tx => tx.pairGroupId))];
  const found = [];
  for (let i = 0; i < groups.length; i += 500) {
    found.push(...await Transaction.find(visibleQuery({
      pairGroupId: { $in: groups.slice(i, i + 500) }, action: { $in: [...PAIRED_LEG_ACTIONS, ...CASH_TRANSFER_FAMILY] }
    })).lean());
  }
  const byGroup = new Map();
  for (const leg of found) byGroup.set(leg.pairGroupId, [...(byGroup.get(leg.pairGroupId) || []), leg]);
  const batchOf = leg => String(leg.source?.importBatchId ?? '');
  for (const tx of paired) {
    const family = familyOf(tx);
    const cashTransfer = isCashTransferLeg(tx);
    const legs = (byGroup.get(tx.pairGroupId) || [])
      .filter(leg => batchOf(leg) === batchOf(tx) && family.includes(leg.action) && (!cashTransfer || isCashTransferLeg(leg)));
    result.set(String(tx._id), legs.some(leg => String(leg._id) === String(tx._id)) ? legs : [tx, ...legs]);
  }
  return result;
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
  recordFundingReason,
  createAccountTransaction,
  updateAccountTransaction,
  deleteAccountTransaction,
  pairedLegsOf,
  pairedLegsOfMany,
  detectLotWarnings
};
