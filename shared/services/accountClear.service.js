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
const { requireAccount, assertAccountLedger, readAccountLedgers, summarizeCash } = require('./transaction/accountLedger');
const { cashCurrencyOf } = require('./transaction/cashFlow');
const { pairedLegsOfMany } = require('./transaction.service');
const { describeAccounts } = require('./brokerageAccount.service');
const { withBatch } = require('./transactionImport/commit');
const { finishDeletion, recoverImportBatch } = require('./transactionImport/recovery');
const { DURABLE, businessError, sha256 } = require('./transactionImport/common');

const LIVE_LEG_STATUSES = ['pending', 'staged', 'consuming'];
const scopeStamp = doc => `${doc._id}:${doc.status || ''}:${doc.updatedAt ? new Date(doc.updatedAt).getTime() : ''}`;
const describeOne = async doc => (await describeAccounts([doc]))[0];

const blockerOf = (view, symbol, ids, code, reason) => ({
  accountId: view.id, accountAlias: view.alias, symbol: symbol || null, transactionIds: ids, code, reason
});

/** 无标的的现金腿（换汇等）：删除后对端账户该币种现金不得为负，否则等同超卖。 */
async function cashBlockers(counterId, view, legs, removed) {
  const cashLegs = legs.filter(leg => !leg.symbol);
  if (!cashLegs.length) return [];
  const gone = new Set(removed);
  const remaining = (await readAccountLedgers([counterId])).get(String(counterId)).filter(tx => !gone.has(String(tx._id)));
  const balances = new Map(summarizeCash(remaining).map(item => [item.currency, item.balance]));
  const found = [];
  for (const currency of new Set(cashLegs.map(cashCurrencyOf))) {
    if (!(balances.get(currency) < 0)) continue;
    const involved = cashLegs.filter(leg => cashCurrencyOf(leg) === currency).map(leg => String(leg._id));
    found.push(blockerOf(view, null, involved, 'INSUFFICIENT_CASH',
      `删除后账户「${view.alias}」的 ${currency} 现金余额为 ${balances.get(currency)}，不能为负`));
  }
  return found;
}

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
  const pairedByTx = await pairedLegsOfMany(visible);
  for (const tx of visible) {
    for (const leg of pairedByTx.get(String(tx._id))) {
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
    const view = doc ? await describeOne(doc) : { id: counterId, alias: null };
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
    blockers.push(...await cashBlockers(counterId, view, legs, removed));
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
    own: own.map(scopeStamp).sort(),
    counter: [...counterLegs.values()].map(scopeStamp).sort(),
    staged: legs.map(scopeStamp).sort(),
    orphans: orphanLegs.map(scopeStamp).sort()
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
    account: await describeOne(plan.account),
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
const hasNothingToDelete = plan => !plan.ownIds.length && !plan.counterLegs.length && !plan.stagedLegIds.length;

function scopeChanged(detail) {
  return businessError(409, 'CLEAR_SCOPE_CHANGED', `账户的流水已与确认时不同（${detail}），没有删除任何内容；请重新核对后再确认`);
}

/** 纪元计入导入预览的账本指纹：清空之前生成的预览（含不依赖已删流水的新增行）也须重新预览。同一请求的值恒定。 */
async function stampLedgerEpoch(accountId, requestKey) {
  await SourceAccount.updateOne({ _id: accountId }, { $set: { ledgerEpoch: sha256(requestKey).slice(0, 24) } }, DURABLE);
}

/**
 * 流水之外的收尾（均可重复执行），范围只取自本次确认（stagedLegIds / deletes 来自确认范围与日志），重放时不会扩大：
 * - 作废确认范围内的暂存划转（其他账户的暂存不动）；
 * - 已入账的暂存记录若指向被删流水（含对手账户一侧），改为 discarded 并摘掉 transactionId，不留悬空引用；
 * - 清空的账本纪元见 stampLedgerEpoch（在流水删除之前写入，日志已提交的重放不再写，避免作废之后的新预览）；
 * - 删除：移除本账户全部暂存记录与账户文档（组合成员关系随之消失）。
 */
async function finishAccount(mode, accountId, lock, scope) {
  await lock.confirm();
  if (scope.deletes.length) {
    await TransferLeg.updateMany(
      { transactionId: { $in: scope.deletes } }, { $set: { status: 'discarded' }, $unset: { transactionId: 1 } }, DURABLE
    );
  }
  if (mode === 'delete') {
    await TransferLeg.deleteMany({ sourceAccountId: accountId }, DURABLE);
    await SourceAccount.deleteOne({ _id: accountId });
    return;
  }
  if (scope.stagedLegIds.length) {
    await TransferLeg.updateMany(
      { _id: { $in: scope.stagedLegIds }, status: { $in: LIVE_LEG_STATUSES } }, { $set: { status: 'discarded' } }, DURABLE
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
  const [earlierJournal] = token ? await ImportBatch.find({ requestKey }).lean() : [];
  let lockIds;
  if (earlierJournal) lockIds = earlierJournal.accountIds.map(String);
  else {
    const draft = await buildPlan(mode, accountId);
    // 空账户删除不需要确认范围；其余必须先预览
    if (!token && !(mode === 'delete' && hasNothingToDelete(draft))) {
      throw businessError(400, 'CLEAR_SCOPE_REQUIRED', '请先预览并确认删除范围');
    }
    lockIds = draft.lockIds;
  }

  return withBatch(lockIds, 'deletion', async ({ batchId, lock, open }) => {
    // 锁内：本请求此前已开始或完成（含上一次中断、已被补完）→ 只做收尾并返回首次结果
    const [journal] = token ? await ImportBatch.find({ requestKey }).lean() : [];
    if (journal) {
      // 只补完日志本身：范围取自日志，不再重算，之后新产生的暂存划转与流水都不受影响
      const interrupted = journal.status === 'committing';
      if (interrupted) await recoverImportBatch(journal._id);
      const counts = journal.counts || { own: 0, counterpart: 0, staged: 0, counterpartAccountIds: [], stagedLegIds: [] };
      if (interrupted && mode === 'clear') await stampLedgerEpoch(accountId, requestKey);
      await finishAccount(mode, accountId, lock, {
        deletes: (journal.deletes || []).map(String), stagedLegIds: counts.stagedLegIds || []
      });
      return resultOf(mode, accountId, counts, true);
    }

    const plan = await buildPlan(mode, accountId);
    if (token && plan.scopeToken !== token) throw scopeChanged('确认后有新的写入或删除');
    if (!token && !hasNothingToDelete(plan)) throw scopeChanged('账户在确认前已有新流水');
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
      counterpartAccountIds: plan.counterparts.map(item => item.account.id), stagedLegIds: plan.stagedLegIds
    };
    if (deletes.length) {
      await open({ sourceAccountId: plan.account._id, deletes, requestKey, counts });
      await lock.confirm();
      if (mode === 'clear') await stampLedgerEpoch(accountId, requestKey);
      await finishDeletion({ _id: batchId, deletes });
    } else if (mode === 'clear') {
      await lock.confirm();
      await stampLedgerEpoch(accountId, requestKey);
    }
    await finishAccount(mode, accountId, lock, { deletes, stagedLegIds: plan.stagedLegIds });
    return resultOf(mode, accountId, counts, false);
  });
}

module.exports = {
  previewClearLedger: accountId => previewScope('clear', accountId),
  clearLedger: (accountId, input) => confirmScope('clear', accountId, input),
  previewDeleteAccount: accountId => previewScope('delete', accountId),
  deleteAccount: (accountId, input) => confirmScope('delete', accountId, input)
};
