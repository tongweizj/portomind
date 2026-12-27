// models/Portfolio.js
const mongoose = require('mongoose');
const { ledgerWriteGuard } = require('./ledgerWriteGuard');

// 目标草稿（策略设置页两组配置各自保留已填值，即使当前未生效）
const DraftTargetSchema = new mongoose.Schema({
  symbol: { type: String, required: true, trim: true },
  targetRatio: { type: Number, required: true, min: 0, max: 100 }
}, { _id: false });

// 策略设置：资产大类 / 单项资产最多一组生效，另一组保留已填值。
// 生效目标仍写入顶层 targets，供既有的估值、巡检与汇总服务复用。
const StrategySchema = new mongoose.Schema({
  activeLevel: {
    type: String,
    enum: ['asset_class', 'asset', null],
    default: null
  },
  assetClassTargets: { type: [DraftTargetSchema], default: [] },
  assetTargets: { type: [DraftTargetSchema], default: [] }
}, { _id: false });

// —— 新增：再平衡阈值子文档 —— //
const RebalanceSettingsSchema = new mongoose.Schema({
  absoluteDeviation: {   // 绝对偏离阈值（%）
    type: Number,
    default: 5
  },
  absoluteDeviationEnabled: { // 绝对偏离条件是否启用
    type: Boolean,
    default: true
  },
  relativeDeviation: {   // 相对偏离阈值（%）
    type: Number,
    default: 10
  },
  relativeDeviationEnabled: { // 相对偏离条件是否启用（新组合默认关闭）
    type: Boolean,
    default: false
  },
  timeInterval: {        // 时间间隔阈值（天）
    type: Number,
    default: 60
  },
  timeIntervalEnabled: { // 定期复查条件是否启用
    type: Boolean,
    default: true
  },
  rebalanceSchedule: {
    type: String,
    enum: ['daily', 'weekly', 'monthly'],
    default: 'daily',   // 默认每天检查一次
    required: true
  },
}, { _id: false });

const PortfolioSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true
  },
  description: String,

  // ✅ 新增：类型（活钱、稳健、长期）
  type: {
    type: String,
    enum: ['活钱', '稳健', '长期'],
    default: '稳健'
  },

  // ✅ 新增：币种（人民币，加币，美金）
  currency: {
    type: String,
    enum: ['CNY', 'CAD', 'USD'],
    default: 'CAD'
  },

  // ✅ 新增：账户类型（账户载体）。与 type（风险定位：活钱/稳健/长期）正交：
  // tiantian 天天基金 / xueqiu 雪球 / tfsa / rrsp / resp / taxable 应税 / other。
  // 存量组合未写入该字段时，业务侧按 'other' 处理（前端展示时兜底）。
  // 组合表单不再维护该字段；账户载体在券商账户维护，本字段仅作存量数据保留。
  accountType: {
    type: String,
    enum: ['tiantian', 'xueqiu', 'tfsa', 'rrsp', 'resp', 'taxable', 'other'],
    default: 'other'
  },
  // ✅ 新增：归档标记（CM-20）。归档 ≠ 删除：数据完整保留，
  // 默认列表与再平衡 AUTO 调度排除已归档组合；业务侧未写入时按 false 处理。
  archived: {
    type: Boolean,
    default: false
  },
  targets: [{
    // level='asset'：symbol 为资产代码（业务层统一大写）；
    // level='asset_class'（CM-08）：symbol 为大类代码（equity/bond/gold/cash，统一小写，
    // 见 constants/asset.constants ASSET_CLASSES）。故此处不做 uppercase，由
    // validateTargets.normalizeTargets 按 level 规范化大小写。
    // 混合模式禁止：存在任一 asset_class 目标则全部必须为 asset_class（二选一）。
    symbol: { type: String, required: true, trim: true },
    targetRatio: { type: Number, required: true, min: 0, max: 100 },
    level: { type: String, enum: ['asset', 'asset_class'], default: 'asset' }
  }],
  strategy: {
    type: StrategySchema,
    default: undefined
  },
  rebalanceSettings: {
    type: RebalanceSettingsSchema,
    default: () => ({})
  },

  createdAt: {
    type: Date,
    default: Date.now
  }
});

PortfolioSchema.plugin(ledgerWriteGuard);

module.exports = mongoose.model('Portfolio', PortfolioSchema);
