// 导入批次的回滚与崩溃回收（TASK-094 / TASK-099；TASK-118 自 commit.js 拆出）。
// 入口只有 recoverImportBatch：导入自身失败、下一次导入回收超时批次、以及接管过期账户锁（accountLock.js）的写入者，
// 都可能回收同一批次。回滚会把旧流水恢复为预写日志中的原值，重复执行会覆盖之后的写入，
// 因此用批次回收锁保证只执行一次，并在锁内重读批次状态。

const Transaction = require('../../models/transaction');
const ImportBatch = require('../../models/importBatch');
const TransferLeg = require('../../models/transferLeg');
const { LedgerLease } = require('../transaction/ledgerLease');

async function finishLegs(batchId) {
  await TransferLeg.updateMany({ stagedBatchId: batchId, status: 'pending' }, { $set: { status: 'staged' } });
  await TransferLeg.updateMany({ consumedBatchId: batchId, status: 'consuming' }, { $set: { status: 'committed' } });
}

async function releaseCompanions(batchId, status) {
  await ImportBatch.updateMany(
    { parentBatchId: batchId, status: 'committing' },
    { $set: { status }, $unset: { lockKey: '' } }
  );
}


/** 回滚（未翻转）或向前补完（已翻转）一个批次。只由 recoverImportBatch 在批次回收锁内调用。 */
async function rollbackBatch(batchId, updates = [], reason = 'rolled back', phase) {
  if (phase === 'flipped') {
    // 翻转已完成：账本已整批可见，只补完暂存一端状态（向前恢复）
    await finishLegs(batchId);
    await releaseCompanions(batchId, 'committed');
    await ImportBatch.updateOne(
      { _id: batchId },
      { $set: { status: 'committed', phase: 'flipped', error: `recovered forward: ${String(reason).slice(0, 400)}` }, $unset: { lockKey: '' } }
    );
    return;
  }
  await TransferLeg.deleteMany({ stagedBatchId: batchId, status: 'pending' });
  // 被占用的暂存对端：若其账本流水已翻转可见（翻转与 phase 落盘之间中断），补完为 committed，否则恢复 staged
  const consuming = await TransferLeg.find({ consumedBatchId: batchId, status: 'consuming' }).lean();
  for (const leg of consuming) {
    const visible = await Transaction.countDocuments({ 'transfer.stagedLegId': leg._id, status: 'committed' });
    await TransferLeg.updateOne(
      { _id: leg._id, status: 'consuming' },
      visible ? { $set: { status: 'committed' } } : { $set: { status: 'staged' }, $unset: { consumedBatchId: '' } }
    );
  }
  await releaseCompanions(batchId, 'rolled_back');
  await Transaction.deleteMany({ 'source.importBatchId': batchId, status: 'pending' });
  for (const { transactionId, before, unset } of updates || []) {
    const restore = {};
    if (before && Object.keys(before).length) restore.$set = before;
    if (unset && unset.length) restore.$unset = Object.fromEntries(unset.map(key => [key, '']));
    if (Object.keys(restore).length) await Transaction.updateOne({ _id: transactionId }, restore);
  }
  await ImportBatch.updateOne(
    { _id: batchId },
    { $set: { status: 'rolled_back', error: String(reason).slice(0, 500) }, $unset: { lockKey: '' } }
  );
}

/**
 * 回收一个未结束的导入批次（幂等；批次已结束则不改写账本）。
 * 以库内的预写日志与阶段为准，不依赖调用者内存中的状态。
 */
async function recoverImportBatch(batchId, reason = 'stale batch recovered') {
  const lease = new LedgerLease({ kind: 'recovery' });
  try {
    await lease.add([`import-batch:${batchId}`]);
    const [batch] = await ImportBatch.find({ _id: batchId }).lean();
    if (batch?.status === 'committing') {
      await lease.confirm();
      await rollbackBatch(batch._id, batch.updates, reason, batch.phase);
    } else if (batch?.status === 'rolled_back') {
      // 已被其他写入者回滚，但本批次可能在失去锁之后又写出 pending 行
      await Transaction.deleteMany({ 'source.importBatchId': batch._id, status: 'pending' });
    }
  } finally {
    await lease.release();
  }
}

module.exports = { finishLegs, releaseCompanions, recoverImportBatch };
