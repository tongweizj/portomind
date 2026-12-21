// 券商账户「清空全部流水」与「删除券商账户」（#190，修订 Spec #115 R1 与 #117 的删除条件）。
// 两步式：预览给出确认范围（目标账户、删除条数、对端流水、暂存划转）与 scopeToken；确认时在账户锁内重算范围，
// 与令牌不符即 409，绝不扩大范围。成对删除两端（沿用 transaction.service 的 pairedLegsOf），
// 删除跨账户对端前重放对手账户，超卖或无法核实则整笔停止。
// 写入走 ImportBatch{kind:'deletion'} 预写日志（transactionImport/commit.js 的 withBatch）：中断后由下一个持锁者向前补完，
// 同一 scopeToken 的重复提交返回首次结果。流水删除后，导入防重（按账本内流水的来源键）与旧预览指纹自然失效。

const mongoose = require('mongoose');
const SourceAccount = require('../models/sourceAccount');
const Transaction = require('../models/transaction');
const TransferLeg = require('../models/transferLeg');
const ImportBatch = require('../models/importBatch');
const { isVisible } = require('./transaction/visibility');
const { requireAccount, assertAccountLedger } = require('./transaction/accountLedger');
const { pairedLegsOf } = require('./transaction.service');
const { describeAccounts } = require('./brokerageAccount.service');
const { withBatch } = require('./transactionImport/commit');
const { finishDeletion, recoverImportBatch } = require('./transactionImport/recovery');
const { DURABLE, businessError, sha256 } = require('./transactionImport/common');

const MODES = Object.freeze(['clear', 'delete']);
const LIVE_LEG_STATUSES = ['pending', 'staged', 'consuming'];
const stamp = doc => `${doc._id}:${doc.status || ''}:${doc.updatedAt ? new Date(doc.updatedAt).getTime() : ''}`;
const accountView = async doc => (await describeAccounts([doc]))[0];

const blockerOf = (view, symbol, ids, code, reason) => ({
  accountId: view.id, accountAlias: view.alias, symbol: symbol || null, transactionIds: ids, code, reason
});

/** 计算确认范围（只读，预览与确认共用）。 */
async function buildPlan(mode, accountId) {
  const account = await requireAccount(accountId);
  const id = String(account._id);
  const own = await Transaction.find({ sourceAccountId: account._id }).lean();
  const ownIds = new Set(own.map(tx => String(tx._id)));
  const visible = own.filter(isVisible);

  // 对端：成对流水（换汇 / 证券划转）在其他账户的另一端
  const counterLegs = new Map();
  const orphanLegs = [];
  for (const tx of visible) {
    for (const leg of await pairedLegsOf(tx)) {
      const legId = String(leg._id);
      if (ownIds.has(legId) || counterLegs.has(legId)) continue;
      if (leg.sourceAccountId) counterLegs.set(legId, leg); else orphanLegs.push(leg);
    }
  }
  const byAccount = new Map();
  for (const leg of counterLegs.values()) {
    const key = String(leg.sourceAccountId);
    byAccount.set(key, [...(byAccount.get(key) || []), leg]);
  }
  const counterparts = [];
  const blockers = [];
  for (const [counterId, legs] of [...byAccount].sort(([a], [b]) => a.localeCompare(b))) {
    const doc = await SourceAccount.findById(counterId).lean();
    const view = doc ? await accountView(doc) : { id: counterId, alias: null };
    const items = legs.map(leg => ({
      id: String(leg._id), action: leg.action, symbol: leg.symbol || null, quantity: leg.quantity ?? null,
      currency: leg.currency || null, date: leg.date
    }));
    counterparts.push({ account: view, transactions: items });
    if (!doc) {
      blockers.push(blockerOf(view, null, items.map(item => item.id), 'COUNTERPART_UNVERIFIABLE', '对端所在账户不存在，无法核实删除后的账本'));
      continue;
    }
    const removed = legs.map(leg => String(leg._id));
    for (const symbol of new Set(legs.map(leg => leg.symbol).filter(Boolean))) {
      try {
        await assertAccountLedger(counterId, { symbol, without: removed });
      } catch (error) {
        if (error.status !== 400) throw error;
        const involved = legs.filter(leg => leg.symbol === symbol).map(leg => String(leg._id));
        blockers.push(blockerOf(view, symbol, involved, error.code || 'LEDGER_REPLAY_FAILED',
          `删除后账户「${view.alias}」的 ${symbol} 账本不成立：${error.message}`));
      }
    }
  }
  for (const leg of orphanLegs) {
    blockers.push({
      accountId: null, accountAlias: null, symbol: leg.symbol || null, transactionIds: [String(leg._id)],
      code: 'COUNTERPART_UNVERIFIABLE', reason: '对端流水尚未归入任何券商账户，无法核实，请先完成迁移'
    });
  }

  const legs = await TransferLeg.find({ sourceAccountId: account._id, status: { $in: LIVE_LEG_STATUSES } }).lean();
  const counterAccountIds = counterparts.map(item => item.account.id);
  const scopeToken = sha256({
    mode, accountId: id,
    own: own.map(stamp).sort(),
    counter: [...counterLegs.values()].map(stamp).sort(),
    staged: legs.map(stamp).sort(),
    orphans: orphanLegs.map(stamp).sort()
  });
  return {
    mode, account, id, ownIds: [...ownIds], visibleCount: visible.length, counterLegs: [...counterLegs.values()],
    counterparts, blockers, stagedLegIds: legs.map(leg => String(leg._id)),
    lockIds: [id, ...counterAccountIds], scopeToken
  };
}

async function viewOf(plan) {
  return {
    mode: plan.mode,
    account: await accountView(plan.account),
    transactionCount: plan.visibleCount,
    stagedTransferCount: plan.stagedLegIds.length,
    counterparts: plan.counterparts,
    counterpartTransactionCount: plan.counterLegs.length,
    blockers: plan.blockers,
    canConfirm: plan.blockers.length === 0,
    scopeToken: plan.scopeToken
  };
}

async function previewScope(mode, accountId) {
  return viewOf(await buildPlan(mode, accountId));
}

const requestKeyOf = (mode, accountId, token) => `clear:${mode}:${accountId}:${token}`;
const isEmpty = plan => !plan.ownIds.length && !plan.counterLegs.length && !plan.stagedLegIds.length;

function scopeChanged(detail) {
  return businessError(409, 'CLEAR_SCOPE_CHANGED', `账户的流水已与确认时不同（${detail}），没有删除任何内容；请重新核对后再确认`);
}

/** 流水之外的收尾（均可重复执行）：作废暂存划转；删除账户时移除账户文档（组合成员关系随之消失）。 */
async function finishAccount(mode, accountId, lock, requestKey) {
  await lock.confirm();
  if (mode === 'delete') {
    await TransferLeg.deleteMany({ sourceAccountId: accountId }, DURABLE);
    await SourceAccount.deleteOne({ _id: accountId });
  } else {
    // 纪元计入导入预览的账本指纹：清空之前生成的预览（含不依赖已删流水的新增行）也须重新预览
    if (requestKey) await SourceAccount.updateOne({ _id: accountId }, { $set: { ledgerEpoch: sha256(requestKey).slice(0, 24) } }, DURABLE);
    await TransferLeg.updateMany(
      { sourceAccountId: accountId, status: { $in: LIVE_LEG_STATUSES } }, { $set: { status: 'discarded' } }, DURABLE
    );
  }
}

const resultOf = (mode, accountId, counts, replayed) => ({
  mode, id: String(accountId),
  deletedCount: counts.own + counts.counterpart,
  ownDeletedCount: counts.own,
  counterpartDeletedCount: counts.counterpart,
  counterpartAccountIds: counts.counterpartAccountIds,
  discardedTransferCount: counts.staged,
  accountDeleted: mode === 'delete',
  replayed
});

async function confirmScope(mode, accountId, input) {
  if (!mongoose.Types.ObjectId.isValid(accountId)) throw businessError(400, 'INVALID_SOURCE_ACCOUNT_ID', '券商账户 id 无效');
  const token = typeof input?.scopeToken === 'string' ? input.scopeToken : '';
  const requestKey = requestKeyOf(mode, accountId, token);
  const [earlier] = token ? await ImportBatch.find({ requestKey }).lean() : [];
  let lockIds;
  if (earlier) lockIds = earlier.accountIds.map(String);
  else {
    const draft = await buildPlan(mode, accountId);
    // 空账户删除不需要确认范围；其余必须先预览
    if (!token && !(mode === 'delete' && isEmpty(draft))) {
      throw businessError(400, 'CLEAR_SCOPE_REQUIRED', '请先预览并确认删除范围');
    }
    lockIds = draft.lockIds;
  }

  return withBatch(lockIds, 'deletion', async ({ batchId, lock, open }) => {
    // 锁内：本请求此前已开始或完成（含上一次中断、已被补完）→ 只做收尾并返回首次结果
    const [journal] = token ? await ImportBatch.find({ requestKey }).lean() : [];
    if (journal) {
      if (journal.status === 'committing') await recoverImportBatch(journal._id);
      await finishAccount(mode, accountId, lock, requestKey);
      return resultOf(mode, accountId, journal.counts || { own: 0, counterpart: 0, staged: 0, counterpartAccountIds: [] }, true);
    }

    const plan = await buildPlan(mode, accountId);
    if (token && plan.scopeToken !== token) throw scopeChanged('确认后有新的写入或删除');
    if (!token && !isEmpty(plan)) throw scopeChanged('账户在确认前已有新流水');
    if (plan.lockIds.some(item => !lockIds.includes(item))) {
      throw businessError(409, 'ACCOUNT_LEDGER_BUSY', '涉及的账户刚被其他操作修改，请重新预览后再确认');
    }
    if (plan.blockers.length) {
      throw businessError(409, 'CLEAR_COUNTERPART_BLOCKED',
        `无法${mode === 'delete' ? '删除账户' : '清空流水'}：${plan.blockers[0].reason}`, { blockers: plan.blockers });
    }

    const deletes = [...plan.ownIds, ...plan.counterLegs.map(leg => String(leg._id))];
    const counts = {
      own: plan.visibleCount, counterpart: plan.counterLegs.length, staged: plan.stagedLegIds.length,
      counterpartAccountIds: plan.counterparts.map(item => item.account.id)
    };
    if (deletes.length) {
      await open({ sourceAccountId: plan.account._id, deletes, requestKey, counts });
      await lock.confirm();
      await finishDeletion({ _id: batchId, deletes });
    }
    await finishAccount(mode, accountId, lock, requestKey);
    return resultOf(mode, accountId, counts, false);
  });
}

module.exports = {
  previewClearLedger: accountId => previewScope('clear', accountId),
  clearLedger: (accountId, input) => confirmScope('clear', accountId, input),
  previewDeleteAccount: accountId => previewScope('delete', accountId),
  deleteAccount: (accountId, input) => confirmScope('delete', accountId, input),
  MODES
};
