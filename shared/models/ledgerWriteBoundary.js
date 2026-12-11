const mongoose = require('mongoose');

// 账本写入边界（TASK-123 / Spec #115 M2）：单文档 _id='ledger'，不存在即开放。
// 只由迁移工具（services/ledgerMigration/boundary.js）改写；server 与 cron-worker 在每次写入前读取（ledgerWriteGuard.js），
// 因此进程重启、换机都不会解除冻结。
// - open：正常；draining：不再放行新的写入，等待持锁的写入结束；frozen：全部拒绝。
// - fences：冻结时在各集合上设置数据库级校验器之前的原有选项，放行时恢复。
const BOUNDARY_ID = 'ledger';

const LedgerWriteBoundarySchema = new mongoose.Schema({
  _id: { type: String, default: BOUNDARY_ID },
  state: { type: String, enum: ['open', 'draining', 'frozen'], required: true },
  backup: String,
  frozenAt: Date,
  openedAt: Date,
  fences: [mongoose.Schema.Types.Mixed]
}, { versionKey: false });

module.exports = mongoose.model('LedgerWriteBoundary', LedgerWriteBoundarySchema);
module.exports.BOUNDARY_ID = BOUNDARY_ID;
