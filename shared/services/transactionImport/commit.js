// 应用层整批提交（TASK-094，Human 决定：不引入副本集事务）。导入确认与账户划转（TASK-121）共用 runAtomicCommit；
// 成对删除只用其中的 withBatch（锁 + 预写日志 + 失败回收）。
//
// 1. 以批次名义持有本账户与划转对端账户的账户锁（transaction/accountLock.js），这是唯一的互斥：
//    同账户并发确认只有一个成功，其余 409 IMPORT_IN_PROGRESS；也与手工写入、删除账户互斥。
//    锁内先回收这些账户遗留的 committing 批次。
// 2. 锁内重算预览并核对 token / 账本指纹（prepare），确保写入与确认一致；通过后才登记 ImportBatch{status:'committing'}。
// 每一步写入都带 DURABLE（j:true，见 common.js）：后一步依赖前一步已落盘，mongod 崩溃重启也不会出现前一步丢失、后一步生效。
// 3. 新行以 status='pending' 写入（对所有读取方不可见，见 transaction/visibility.js）。
//    更新（#95）：先把目标旧流水的原值写入 ImportBatch.updates（预写日志），再改写旧流水。
//    取舍：更新在翻转前即可见（窗口极短）；失败时按原值恢复。
// 4. 单语句 updateMany 把本批 pending 翻转为 committed：成对流水同时可见。
// 5. 任一步失败：删除本批 pending 行、恢复更新前原值、标记 rolled_back 并释放锁。
//    进程崩溃遗留的 committing 批次由下一个取得该账户锁的写入者回收；回收逻辑与单次执行保证见 recovery.js。
//
// TASK-099 证券划转：
// - 对端账户（暂存一端所在账户）与本账户一并加锁（按 id 顺序），任一失败 → 409；
// - 暂存对端以条件更新 staged → consuming 占用（consumedBatchId），未命中 → 409 PREVIEW_STALE；
// - 先到的一端以 TransferLeg{status:'pending', stagedBatchId} 写入；
// - 翻转顺序：Transaction pending→committed → ImportBatch.phase='flipped' → TransferLeg pending→staged、consuming→committed；
// - 回滚：尚未翻转 → 删除本批 pending 流水与暂存一端，consuming 恢复为 staged；
//   已翻转（phase=flipped，或 phase 未落盘但本批已有 committed 流水）→ 只向前补完，不回滚账本。两端流水同属一次 updateMany 翻转，因此不会出现单边可见。

const mongoose = require('mongoose');
const Transaction = require('../../models/transaction');
const ImportBatch = require('../../models/importBatch');
const TransferLeg = require('../../models/transferLeg');
const { logger } = require('../../config/logger');
const { acquireAccountLock } = require('../transaction/accountLock');
const { finishLegs, recoverImportBatch } = require('./recovery');
const { DURABLE, businessError } = require('./common');

/**
 * 回收这些账户遗留的 committing 批次。须持有账户锁：持锁即说明这些批次的进程已退出或已失去写入权。
 * 通常接管过期锁时已回收；这里覆盖锁记录不在、或账户锁引入之前遗留的批次。
 */
async function recoverLeftoverBatches(accountIds) {
  const leftover = await ImportBatch.find({ sourceAccountId: { $in: accountIds }, status: 'committing' }).lean();
  for (const batch of leftover) await recoverImportBatch(batch._id);
}

/**
 * 在 accountIds 的账户锁内执行 work({ batchId, lock, open })。多文档写入之前须先 await open(fields) 登记批次日志；
 * 此后任何失败都先按日志回滚或补完再释放锁，回收不成则留下锁给接管者继续。
 */
async function withBatch(accountIds, kind, work) {
  const batchId = new mongoose.Types.ObjectId();
  const lock = await acquireAccountLock(accountIds, { kind, importBatchId: batchId });
  let settled = true;
  const open = async (fields) => {
    await lock.confirm();
    // 先标记再写：登记请求本身超时也可能已落库
    settled = false;
    await ImportBatch.create([{ ...fields, _id: batchId, kind, accountIds, status: 'committing' }], DURABLE);
  };
  try {
    await recoverLeftoverBatches(accountIds);
    const result = await work({ batchId, lock, open });
    settled = true;
    return result;
  } catch (error) {
    if (!settled) {
      // 已翻转的批次向前补完，未翻转的回滚；两种情况都抛出原错误，由调用方重新预览核对
      try {
        await recoverImportBatch(batchId, error.code || error.message);
        settled = true;
      } catch (recoveryError) {
        logger.error('IMPORT_BATCH_RECOVERY_FAILED', { importBatchId: String(batchId), error: recoveryError.message });
      }
    }
    throw error;
  } finally {
    // 批次未能回收时保留账户锁直到过期，由接管者继续回收，避免他人在半成品账本上写入
    if (settled) await lock.release();
    else lock.abandon();
  }
}

/**
 * @param {object} plan
 * @param {'import'|'transfer'} plan.kind
 * @param {string} plan.accountId 写入的券商账户
 * @param {string[]} plan.lockAccountIds 本账户与划转对端账户
 * @param {() => Promise<object|null>} [plan.replay] 锁内、遗留批次回收之后先执行；返回非空即该请求此前已入账，直接返回
 * @param {object} [plan.batchFields] 写入批次日志的附加字段
 * @param {() => Promise<object>} plan.prepare 锁内重算预览；抛错即放弃（不写入）
 * @param {(preview, ctx) => Array<{rowKey, doc}>} plan.buildDocuments
 * @param {(preview, ctx) => Array<{rowKey, transactionId, set}>} plan.buildUpdates
 * @param {(preview) => Array} plan.claimLegs TASK-099：要占用的暂存对端 id
 * @param {(preview, ctx) => Array<{rowKey, doc}>} plan.buildStagedLegs TASK-099：要暂存的先到一端
 * @param {(preview, ctx) => object} plan.summarize 可返回 Promise
 * buildUpdates / claimLegs / buildStagedLegs 可省略（账户划转没有这些写入）。
 */
async function runAtomicCommit(plan) {
  return withBatch(plan.lockAccountIds, plan.kind, async ({ batchId, lock, open }) => {
    const earlier = await plan.replay?.();
    if (earlier) return earlier;
    const preview = await plan.prepare();
    await open({
      ...plan.batchFields,
      sourceAccountId: plan.accountId,
      format: preview.format,
      fileName: preview.file?.name,
      previewToken: preview.previewToken,
      ledgerFingerprint: preview.ledgerFingerprint
    });
    return writeBatch(plan, preview, batchId, lock);
  });
}

/** 持有全部锁、日志已登记之后整批写入。每次写库前都确认仍持有锁。 */
async function writeBatch(plan, preview, batchId, lock) {
  const ctx = { sourceAccountId: plan.accountId, importBatchId: batchId };
  const planned = plan.buildDocuments(preview, ctx);
  // TASK-099：先占用暂存对端（条件更新），失败即放弃（尚未写入任何流水）
  for (const legId of plan.claimLegs?.(preview) || []) {
    await lock.confirm();
    const outcome = await TransferLeg.updateOne(
      { _id: legId, status: 'staged' },
      { $set: { status: 'consuming', consumedBatchId: batchId } }, DURABLE
    );
    if (!outcome.matchedCount) {
      throw businessError(409, 'PREVIEW_STALE', '划转对端已被其他导入配对或放弃，请重新预览', { reason: 'LEDGER_CHANGED' });
    }
  }
  await lock.confirm();
  const created = planned.length ? await Transaction.insertMany(planned.map(item => item.doc), { ordered: true, ...DURABLE }) : [];
  const written = planned.map((item, index) => ({
    rowKey: item.rowKey, transactionId: created[index]._id, kind: 'add', counterpart: Boolean(item.counterpart)
  }));
  for (const [index, item] of planned.entries()) {
    const legId = item.doc.transfer?.stagedLegId;
    if (legId) {
      await TransferLeg.updateOne({ _id: legId, consumedBatchId: batchId }, { $set: { transactionId: created[index]._id } }, DURABLE);
    }
  }
  const stagedPlan = plan.buildStagedLegs?.(preview, ctx) || [];
  await lock.confirm();
  const stagedDocs = stagedPlan.length ? await TransferLeg.insertMany(stagedPlan.map(item => item.doc), { ordered: true, ...DURABLE }) : [];
  stagedPlan.forEach((item, index) => written.push({ rowKey: item.rowKey, transactionId: stagedDocs[index]._id, kind: 'stage' }));
  const journal = [];
  for (const update of plan.buildUpdates?.(preview, ctx) || []) {
    await lock.confirm();
    const current = await Transaction.findById(update.transactionId).lean();
    if (!current) throw businessError(409, 'PREVIEW_STALE', '待更新的旧流水已不存在，请重新预览', { reason: 'LEDGER_CHANGED' });
    const set = {};
    const unsetKeys = [];
    for (const [key, value] of Object.entries(update.set)) {
      if (value === undefined) unsetKeys.push(key); else set[key] = value;
    }
    const touched = [...Object.keys(set), ...unsetKeys];
    const before = {};
    const unset = [];
    for (const key of touched) {
      if (current[key] === undefined) unset.push(key); else before[key] = current[key];
    }
    journal.push({ transactionId: update.transactionId, before, unset });
    await ImportBatch.updateOne({ _id: batchId }, { $set: { updates: journal } }, DURABLE);
    const change = { $set: set };
    if (unsetKeys.length) change.$unset = Object.fromEntries(unsetKeys.map(key => [key, '']));
    await Transaction.updateOne({ _id: update.transactionId }, change, DURABLE);
    written.push({ rowKey: update.rowKey, transactionId: update.transactionId, kind: 'update' });
  }
  await lock.confirm();
  await Transaction.updateMany(
    { 'source.importBatchId': batchId, status: 'pending' },
    { $set: { status: 'committed' } }, DURABLE
  );
  const flipped = await ImportBatch.updateOne({ _id: batchId, status: 'committing' }, { $set: { phase: 'flipped' } }, DURABLE);
  if (!flipped.matchedCount) {
    throw businessError(409, 'IMPORT_IN_PROGRESS', '本次写入耗时过长，已由其他操作接手处理，请重新预览核对结果');
  }
  await finishLegs(batchId);
  const result = await plan.summarize(preview, { ...ctx, written });
  await ImportBatch.updateOne({ _id: batchId }, {
    $set: {
      status: 'committed',
      counts: { added: result.added, updated: result.updated, skipped: result.skipped, deferred: result.deferred }
    }
  }, DURABLE);
  return result;
}

module.exports = { runAtomicCommit, withBatch };
