const mongoose = require('mongoose');

// 可续办的导入批次（TASK-183 / Spec #182）：持久保存原文件、用户决议、逐行状态与确认进度。
// 与 ImportBatch（账本批次的预写日志，只服务单次写入的回滚与恢复）不同：这里是用户视角的「同一份原报表」，
// 关闭页面、超过单次确认上限或写入中断后，都能从它接续。账本事实仍以 Transaction 为准，进度由重算预览得出。
const ImportSessionSchema = new mongoose.Schema({
  sourceAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'SourceAccount', required: true, index: true },
  format: { type: String, required: true, trim: true },
  fileName: { type: String, trim: true, maxlength: 255 },
  fileHash: String,
  // 原文件只上传一次：text 为原文，base64 为二进制（如 Questrade XLSX）
  file: { _id: false, encoding: { type: String, enum: ['text', 'base64'], default: 'text' }, content: String },
  // 用户决议与映射：{ resolutions, symbolMap, timeZone, partial, mapping, corrections }
  input: { type: mongoose.Schema.Types.Mixed, default: {} },
  status: { type: String, enum: ['open', 'completed', 'closed'], default: 'open' },
  // 疑似重复等「待核对」行的身份（rawHash#序号）→ 原因。缺乏新证据时不因账本变化自动改判为可新增
  held: { type: mongoose.Schema.Types.Mixed, default: {} },
  // 用户确认的预览：{ previewToken, approvedAt, confirmedAccountId, total, rows: [{ key, symbol, currency, assetId, disposition }] }
  approval: { type: mongoose.Schema.Types.Mixed, default: null },
  // 期初 / 映射变化使确认失效的原因：{ reason, at }。须在 schema 中声明，否则严格模式会丢弃，页面看不到失效提示（#194）
  approvalInvalidated: { type: mongoose.Schema.Types.Mixed, default: null },
  // 最近一次预览得出的逐行状态快照，供回查（含已写入流水号）
  rows: { type: mongoose.Schema.Types.Mixed, default: [] },
  lastError: { type: mongoose.Schema.Types.Mixed, default: null },
  // 同一续办批次的写入租约：并发确认只有一个进行，持有者崩溃后租约过期可接管
  leaseToken: { type: String, default: null },
  leaseUntil: { type: Date, default: null }
}, { timestamps: true, versionKey: false });

ImportSessionSchema.index({ sourceAccountId: 1, status: 1, updatedAt: -1 });

module.exports = mongoose.model('ImportSession', ImportSessionSchema);
