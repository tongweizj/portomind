const mongoose = require('mongoose');

// 账本写入锁的租约记录（TASK-118）。持有期间存在，正常释放即删除；行为见 services/transaction/ledgerLease.js。
// - _id 就是锁键（account:<账户 id> / import-batch:<批次 id>），互斥由内建 _id 唯一索引保证，无需另建索引；
// - 不设 TTL 索引：过期记录上的 importBatchId 是「该导入尚未回收」的证据，必须由接管者处理后再清除。
const LedgerLockSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  owner: { type: String, required: true },
  kind: { type: String, required: true },
  // 以导入批次名义持有：占用者崩溃后，接管者先回滚或补完该批次，再使用账户账本
  importBatchId: { type: mongoose.Schema.Types.ObjectId, ref: 'ImportBatch', default: undefined },
  expiresAt: { type: Date, required: true }
}, { timestamps: true, versionKey: false });

module.exports = mongoose.model('LedgerLock', LedgerLockSchema);
