const mongoose = require('mongoose');
const { ledgerWriteGuard } = require('./ledgerWriteGuard');

// 账本批次（TASK-094）：应用层整批提交的预写日志（单机 MongoDB 无多文档事务）。
// TASK-121 起除导入外也记录账户划转与成对删除；三类共用同一套写入、翻转与崩溃恢复（transactionImport/commit.js、recovery.js）。
// 不是长期导入历史（Spec #93 Out of Scope）；仅用于故障回滚与「当次结果」。
// 并发互斥由账户锁（services/transaction/accountLock.js）承担；TASK-119 起新批次不再写 portfolioId、lockKey、parentBatchId，
// 这三个字段只存在于更早的批次（按组合加锁时期），保留供读取与回收。
const ImportBatchSchema = new mongoose.Schema({
  portfolioId: { type: mongoose.Schema.Types.ObjectId, ref: 'Portfolio' },
  sourceAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'SourceAccount' },
  // 缺省即导入（更早的批次没有该字段）
  kind: { type: String, enum: ['import', 'transfer', 'deletion'], default: 'import' },
  // 本批次写入前锁定的全部账户
  accountIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
  // transfer：`<发起账户>:<请求号>`，保证同一请求只入账一次；回滚时清除，允许原样重试
  requestKey: { type: String, default: undefined },
  // transfer：请求内容摘要，识别同一请求号被用于不同内容
  requestHash: String,
  // deletion：要一起删除的全部流水。日志落库即已决定删除，崩溃后只向前补完
  deletes: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
  format: { type: String, trim: true },
  fileName: { type: String, trim: true, maxlength: 255 },
  status: {
    type: String,
    enum: ['committing', 'committed', 'rolled_back'],
    default: 'committing'
  },
  lockKey: { type: String, trim: true, default: undefined },
  previewToken: String,
  ledgerFingerprint: String,
  counts: { type: mongoose.Schema.Types.Mixed },
  // 更新类处置（#95）写入前的原值，回滚时恢复。
  updates: [{ _id: false, transactionId: mongoose.Schema.Types.ObjectId, before: mongoose.Schema.Types.Mixed, unset: [String] }],
  // 历史：对端组合的伴随锁指向主批次
  parentBatchId: { type: mongoose.Schema.Types.ObjectId, ref: 'ImportBatch' },
  // flipped：pending→committed 翻转已完成；此后故障只向前补完（暂存一端状态），不回滚
  phase: { type: String, enum: ['writing', 'flipped'], default: undefined },
  error: String
}, { timestamps: true, versionKey: false });

ImportBatchSchema.index(
  { lockKey: 1 },
  {
    unique: true,
    name: 'import_batch_active_lock_unique',
    partialFilterExpression: { status: 'committing', lockKey: { $type: 'string' } }
  }
);
ImportBatchSchema.index(
  { requestKey: 1 },
  { unique: true, name: 'import_batch_request_key_unique', partialFilterExpression: { requestKey: { $type: 'string' } } }
);
ImportBatchSchema.index({ deletes: 1 }, { partialFilterExpression: { deletes: { $exists: true } } });
ImportBatchSchema.index({ portfolioId: 1, createdAt: -1 });
ImportBatchSchema.index({ sourceAccountId: 1, status: 1 });

ImportBatchSchema.plugin(ledgerWriteGuard, { duringDrain: true });

module.exports = mongoose.model('ImportBatch', ImportBatchSchema);
