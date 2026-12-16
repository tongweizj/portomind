// #142 单资产全历史重抓的待办与分段检查点。Cron Worker 领取执行；每次执行另记一条 TaskRun。
const mongoose = require('mongoose');
const { JOB_STATUS, SEGMENT_STATUS } = require('../constants/historyRefetch.constants');

const SegmentSchema = new mongoose.Schema({
  from: { type: String, required: true },
  to: { type: String, required: true },
  status: { type: String, enum: Object.values(SEGMENT_STATUS), default: SEGMENT_STATUS.PENDING },
  attempts: { type: Number, default: 0 },
  returned: Number,
  inserted: Number,
  updated: Number,
  unchanged: Number,
  retained: Number,
  reasons: mongoose.Schema.Types.Mixed,
  error: mongoose.Schema.Types.Mixed
}, { _id: false, minimize: false });

const HistoryRefetchJobSchema = new mongoose.Schema({
  assetId: { type: String, required: true },
  symbol: { type: String, required: true }, // 存储代码
  market: { type: String, required: true },
  origin: { type: String, enum: ['MANUAL', 'AUTO', 'BATCH'], default: 'MANUAL' },
  requestedBy: { type: { id: String, username: String }, _id: false },
  status: { type: String, enum: Object.values(JOB_STATUS), default: JOB_STATUS.QUEUED },
  // 仅 QUEUED / RUNNING 时等于 assetId：同一资产至多一个活动任务。
  activeKey: String,
  // 自动导入的意图标识（#143），保证一个意图只建一个任务。
  intentKey: String,
  from: { type: String, required: true },
  to: { type: String, required: true },
  startVerified: { type: Boolean, required: true },
  segments: [SegmentSchema],
  // 分段没有覆盖全部历史（按缺口收窄，或只重做失败分段）：全历史请求不能直接沿用。
  partial: Boolean,
  // 执行中收到全历史请求时暂存的计划，本轮结束后按它重新排队。
  pendingFull: mongoose.Schema.Types.Mixed,
  nextAttemptAt: { type: Date, required: true },
  leaseOwner: String,
  leaseExpiresAt: Date,
  claimCount: { type: Number, default: 0 },
  interruptions: { type: Number, default: 0 }, // 上一个检查点之后租约过期的次数
  runId: String, // 最近一次执行的 TaskRun
  coverage: mongoose.Schema.Types.Mixed,
  error: mongoose.Schema.Types.Mixed,
  finishedAt: Date
}, { versionKey: false, timestamps: true });

HistoryRefetchJobSchema.index(
  { activeKey: 1 },
  { unique: true, partialFilterExpression: { activeKey: { $type: 'string' } } }
);
HistoryRefetchJobSchema.index(
  { intentKey: 1 },
  { unique: true, partialFilterExpression: { intentKey: { $type: 'string' } } }
);
HistoryRefetchJobSchema.index({ assetId: 1, createdAt: -1 });
HistoryRefetchJobSchema.index({ status: 1, nextAttemptAt: 1 });

module.exports = mongoose.model('HistoryRefetchJob', HistoryRefetchJobSchema);
