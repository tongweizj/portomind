// 账户账本的唯一互斥入口（TASK-118 / Spec #115）。
// 账户流水的一切写入（手工增删改、导入确认、划转、删除账户、迁移）都须在此锁内「读账本 → 校验 → 写入」：
//
//   await withAccountLock([accountId, counterpartId], async lock => {
//     ...读取并校验...
//     await lock.confirm();   // 紧挨每次写库之前
//     ...写入...
//   });
//
// 多账户按 id 排序取锁，等待有上限（默认 3 秒），占用时抛 409 ACCOUNT_LEDGER_BUSY（导入占用为 IMPORT_IN_PROGRESS）。
// 锁不可重入：锁内不要再调用会自行取锁的服务函数。

const mongoose = require('mongoose');
const { LedgerLease } = require('./ledgerLease');
const { assertLedgerOpen } = require('../../models/ledgerWriteGuard');
const { recoverImportBatch } = require('../transactionImport/recovery');
const { businessError } = require('../transactionImport/common');

// 同一账户的不同写法（如大小写）必须落到同一个锁键
const accountKey = accountId => `account:${new mongoose.Types.ObjectId(String(accountId))}`;
const sortedKeys = ids => [...new Set(ids.map(accountKey))].sort();

function accountLockError(error) {
  if (error.code === 'LEASE_BUSY') {
    return error.holderKind === 'import'
      ? businessError(409, 'IMPORT_IN_PROGRESS', '该账户有导入正在确认，请稍后再试')
      : businessError(409, 'ACCOUNT_LEDGER_BUSY', '该账户正在被其他操作修改，请稍后再试');
  }
  if (error.code === 'LEASE_LOST') {
    return businessError(409, 'ACCOUNT_LEDGER_BUSY', '本次操作耗时过长已失去账户写入权，没有继续写入，请刷新后重试');
  }
  return error;
}

async function mapped(run) {
  try {
    return await run();
  } catch (error) {
    throw accountLockError(error);
  }
}

/**
 * 取得账户锁，返回 { confirm(), add(ids), release(), abandon() }。一般用 withAccountLock；
 * 只有需要自行决定「释放还是留给接管者回收」的流程（导入整批提交）才直接使用。
 * @param {Array} accountIds
 * @param {object} [options] { kind='manual', importBatchId, waitMs }
 *   importBatchId：以导入批次名义持有，崩溃后接管者先回收该批次。
 */
async function acquireAccountLock(accountIds, { kind = 'manual', importBatchId, waitMs } = {}) {
  const lease = new LedgerLease({ kind, importBatchId, waitMs, onTakeover: recoverImportBatch });
  try {
    await mapped(() => lease.add(sortedKeys(accountIds)));
    // 先占锁再核对边界：冻结方先关边界再等锁清空（ledgerMigration/boundary.js），两者必有一方看到对方
    await assertLedgerOpen();
  } catch (error) {
    await lease.release();
    throw error;
  }
  return {
    confirm: () => mapped(() => lease.confirm()),
    add: ids => mapped(() => lease.add(sortedKeys(ids))),
    release: () => lease.release(),
    abandon: () => lease.abandon()
  };
}

/** 在账户锁内执行 work(lock)，结束后（含抛错）释放。 */
async function withAccountLock(accountIds, work, options) {
  const lock = await acquireAccountLock(accountIds, options);
  try {
    return await work(lock);
  } finally {
    await lock.release();
  }
}

module.exports = { acquireAccountLock, withAccountLock };
