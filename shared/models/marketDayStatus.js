// shared/models/marketDayStatus.js
//
// TASK-129：逐日市场开休市状态（集合 marketdaystatuses）。
// 唯一键 (market, date)：market 为项目市场标识（CN-SH / CN-SZ / HK / US / CA，沪深分别保存），
// date 为该市场当地日期（YYYY-MM-DD 字符串，不做时区换算）。
// 写入一律「仅缺失时插入」（$setOnInsert）：已有记录与人工修正永不被回填或日常任务覆盖。
// 「待核对」日期没有可信依据，不入库。

const mongoose = require('mongoose');
const { CALENDAR_MARKET_KEYS } = require('../config/marketCalendar');

const MarketDayStatusSchema = new mongoose.Schema({
  market: { type: String, required: true, enum: CALENDAR_MARKET_KEYS },
  exchange: { type: String, required: true },
  date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  status: { type: String, required: true, enum: ['OPEN', 'CLOSED'] },
  // REGULAR 常规开市 / WEEKEND / HOLIDAY / ANNOUNCED_CLOSURE / PRE_LAUNCH（早于市场启用）/ MANUAL
  reason: { type: String, required: true, trim: true },
  source: {
    type: String,
    required: true,
    enum: ['EXCHANGE_NOTICE', 'STATIC_TABLE', 'RULE', 'MARKET_LAUNCH', 'INDEX_QUOTE', 'MANUAL']
  },
  sourceRef: { type: String, trim: true },
  // 来源能证明的日期覆盖范围，用于区分「已核实休市」与「资料缺口」。
  sourceCoverage: {
    from: { type: String },
    to: { type: String }
  },
  manualOverride: { type: Boolean, default: false },
  recordedBy: { type: String, enum: ['BACKFILL', 'DAILY_TASK', 'MANUAL'], default: 'BACKFILL' },
  // 不用 mongoose timestamps：bulkWrite 会对已存在记录也 $set updatedAt，破坏「已有记录不被触碰」。
  createdAt: { type: Date }
}, { versionKey: false });

MarketDayStatusSchema.index({ market: 1, date: 1 }, { unique: true });

module.exports = mongoose.model('MarketDayStatus', MarketDayStatusSchema);
