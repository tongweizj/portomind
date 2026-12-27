// 检查记录（#262）：操作建议页的手动检查与日终巡检记录。
// 与旧 RebalanceRecord（买卖建议记录）分离：新检查历史只读取本集合，旧建议/旧再平衡提醒不进入新流程。
// snapshot 保存检查当时的不可变读数（目标、估值、偏离、原因、缺项），后续行情/配置/成员变化不得回算旧记录。
const mongoose = require('mongoose');

const PortfolioCheckRecordSchema = new mongoose.Schema({
  portfolioId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Portfolio',
    required: true
  },
  source: {
    type: String,
    enum: ['MANUAL', 'DAILY'],
    required: true
  },
  checkedAt: {
    type: Date,
    required: true,
    default: Date.now
  },
  timeZone: {
    type: String,
    required: true
  },
  title: {
    type: String,
    required: true,
    trim: true,
    maxlength: 200
  },
  verdict: {
    type: String,
    default: ''
  },
  reviewedAt: {
    type: Date,
    default: null
  },
  snapshot: {
    type: mongoose.Schema.Types.Mixed,
    required: true
  }
}, {
  versionKey: false,
  timestamps: true
});

PortfolioCheckRecordSchema.index({ portfolioId: 1, checkedAt: -1, _id: -1 });

module.exports = mongoose.model('PortfolioCheckRecord', PortfolioCheckRecordSchema);
