// 账本批次（导入、账户划转、成对删除）的回滚与崩溃回收（TASK-094 / TASK-099；TASK-118 自 commit.js 拆出）。
// 入口只有 recoverImportBatch：导入自身失败、下一次导入回收遗留批次、以及接管过期账户锁（accountLock.js）的写入者，
// 都可能回收同一批次。回滚会把旧流水恢复为预写日志中的原值，重复执行会覆盖之后的写入，
// 因此用批次回收锁保证只执行一次，并在锁内重读批次状态。

const Transaction = require('../../models/transaction');
const ImportBatch = require('../../models/importBatch');
const TransferLeg = require('../../models/transferLeg');
const { LedgerLease } = require('../transaction/ledgerLease');
const { DURABLE, businessError } = require('./common');

/** 成对删除：全部端一起删除（日志已落库，可重复执行）。 */
async function finishDeletion(batch) {
  await Transaction.deleteMany({ _id: { $in: batch.deletes } }, DURABLE);
  await ImportBatch.updateOne({ _id: batch._id }, { $set: { status: 'committed' } }, DURABLE);
}

async function finishLegs(batchId) {
  await TransferLeg.updateMany({ stagedBatchId: batchId, status: 'pending' }, { $set: { status: 'staged' } }, DURABLE);
  await TransferLeg.updateMany({ consumedBatchId: batchId, status: 'consuming' }, { $set: { status: 'committed' } }, DURABLE);
}

/** 释放 TASK-119 之前的批次留下的伴随锁记录（现行代码不再产生）。 */
async function releaseCompanions(batchId, status) {
  await ImportBatch.updateMany(
    { parentBatchId: batchId, status: 'committing' },
    { $set: { status }, $unset: { lockKey: '' } }, DURABLE
  );
}

/**
 * 翻转是否已经开始。phase 在翻转之后才落盘，两者之间中断时只能从账本判断：
 * 本批新写入的流水已有可见的，就不能再回滚（更新过的旧流水本来可见，不作依据）。
 */
async function hasFlipped(batch) {
  if (batch.phase === 'flipped') return true;
  const updatedIds = (batch.updates || []).map(update => update.transactionId);
  return Boolean(await Transaction.countDocuments({
    'source.importBatchId': batch._id, status: 'committed', _id: { $nin: updatedIds }
  }));
}

/** 回滚（未翻转）或向前补完（已翻转）一个批次。只由 recoverImportBatch 在批次回收锁内调用。 */
async function settleBatch(batch, reason) {
  const { _id: batchId, updates } = batch;
  if (batch.kind === 'deletion') {
    await finishDeletion(batch);
    return;
  }
  if (await hasFlipped(batch)) {
    // 账本已对外可见：补完可能中断在半途的翻转与暂存一端状态（向前恢复）
    await Transaction.updateMany({ 'source.importBatchId': batchId, status: 'pending' }, { $set: { status: 'committed' } }, DURABLE);
    await finishLegs(batchId);
    await releaseCompanions(batchId, 'committed');
    await ImportBatch.updateOne(
      { _id: batchId },
      { $set: { status: 'committed', phase: 'flipped', error: `recovered forward: ${String(reason).slice(0, 400)}` }, $unset: { lockKey: '' } }, DURABLE
    );
    return;
  }
  await TransferLeg.deleteMany({ stagedBatchId: batchId, status: 'pending' }, DURABLE);
  await TransferLeg.updateMany(
    { consumedBatchId: batchId, status: 'consuming' },
    { $set: { status: 'staged' }, $unset: { consumedBatchId: '', transactionId: '' } }, DURABLE
  );
  await releaseCompanions(batchId, 'rolled_back');
  await Transaction.deleteMany({ 'source.importBatchId': batchId, status: 'pending' }, DURABLE);
  for (const { transactionId, before, unset } of updates || []) {
    const restore = {};
    if (before && Object.keys(before).length) restore.$set = before;
    if (unset && unset.length) restore.$unset = Object.fromEntries(unset.map(key => [key, '']));
    if (Object.keys(restore).length) await Transaction.updateOne({ _id: transactionId }, restore, DURABLE);
  }
  await ImportBatch.updateOne(
    { _id: batchId },
    { $set: { status: 'rolled_back', error: String(reason).slice(0, 500) }, $unset: { lockKey: '', requestKey: '' } }, DURABLE
  );
}

/**
 * 回收一个未结束的导入批次（幂等；批次已结束则不改写账本）。
 * 以库内的预写日志与阶段为准，不依赖调用者内存中的状态。
 * 另一进程正在回收同一批次时抛 409 IMPORT_IN_PROGRESS。
 */
async function recoverImportBatch(batchId, reason = 'stale batch recovered') {
  const lease = new LedgerLease({ kind: 'recovery' });
  try {
    await lease.add([`import-batch:${batchId}`]);
    const [batch] = await ImportBatch.find({ _id: batchId }).lean();
    if (batch?.status === 'committing') {
      await lease.confirm();
      await settleBatch(batch, reason);
    } else if (batch?.status === 'rolled_back') {
      // 已被其他写入者回滚，但本批次可能在失去锁之后又写出 pending 行
      await Transaction.deleteMany({ 'source.importBatchId': batch._id, status: 'pending' }, DURABLE);
    }
  } catch (error) {
    if (!['LEASE_BUSY', 'LEASE_LOST'].includes(error.code)) throw error;
    throw businessError(409, 'IMPORT_IN_PROGRESS', '该账户有一次中断的写入正在恢复，请稍后再试');
  } finally {
    await lease.release();
  }
}

module.exports = { finishDeletion, finishLegs, recoverImportBatch };
