// server/models/rebalanceRecord.js

const mongoose = require('mongoose');
const { ledgerWriteGuard } = require('./ledgerWriteGuard');
const { Schema, model, Types } = mongoose;

/**
 * RebalanceRecord Schema
 * 再平衡建议与其状态。PENDING 待确认；EXECUTED 已调仓（TASK-120 起只由「标记为已调仓」写入，不产生流水）；
 * REVOKED 与 executedTransactionIds / reversalTransactionIds / revokedAt 只存在于停用系统执行之前的历史记录
 */
const RebalanceRecordSchema = new Schema({
  // 关联的组合ID
  portfolioId: {
    type: Types.ObjectId,
    ref: 'Portfolio',
    required: true
  },

  // 操作时间戳
  timestamp: {
    type: Date,
    default: Date.now
  },

  // 模式：自动或手动触发
  mode: {
    type: String,
    enum: ['AUTO', 'MANUAL'],
    required: true
  },

  // 建议数组，元素格式由 SuggestionGenerator 输出
  suggestions: {
    type: [Schema.Types.Mixed],
    required: true
  },

  // 当前记录状态
  status: {
    type: String,
    enum: ['PENDING', 'EXECUTED', 'REVOKED'],
    default: 'PENDING'
  },
  triggeredThresholds: { type: [String], default: [] },
  thresholdDetails: { type: [Schema.Types.Mixed], default: [] },
  warnings: { type: [String], default: [] },
  feeModel: { type: Schema.Types.Mixed, default: () => ({}) },
  cashBudget: { type: Number, default: 0, min: 0 },
  funding: { type: Schema.Types.Mixed, default: () => ({}) },
  // CM-08：大类目标模式标记（建议由大类目标摊分生成）
  classMode: { type: Boolean, default: false },
  executedTransactionIds: [{ type: Types.ObjectId, ref: 'Transaction' }],
  reversalTransactionIds: [{ type: Types.ObjectId, ref: 'Transaction' }],
  sourceRecordId: { type: Types.ObjectId, ref: 'RebalanceRecord', default: null },
  executedAt: { type: Date, default: null },
  revokedAt: { type: Date, default: null }
}, { timestamps: true, versionKey: false });

RebalanceRecordSchema.plugin(ledgerWriteGuard);

module.exports = model('RebalanceRecord', RebalanceRecordSchema);
