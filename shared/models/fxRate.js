// 汇率模型：记录各外币对 CNY 的汇率（1 外币 = rateToCny 人民币）。
// 家庭视图折算专用：组合内记账保持原币种，折算只发生在家庭层汇总时。
// #133：按 (币种, 实际报价日期, 来源) 独立入库，来源 valet / er-api / h10 / manual 同日并存；
// 同日取值优先级见 shared/constants/fx.constants.js（Valet → er-api → H.10 → 人工）。
// 方向：库内恒为「1 外币 = rateToCny CNY」（TASK-051），采集端负责折算/取倒数。
const mongoose = require('mongoose');
const { FX_CURRENCIES, FX_SOURCES, FX_DATE_BASIS } = require('../constants/fx.constants');

const FxRateSchema = new mongoose.Schema({
  currency: { type: String, enum: FX_CURRENCIES, required: true },
  // 1 外币折合人民币
  rateToCny: { type: Number, required: true, min: 0.000001, max: 100000 },
  // 实际报价日期（UTC 零点表示的日历日；Valet 取 d，er-api 取 time_last_update_utc 换算的多伦多批次日）
  date: { type: Date, required: true },
  source: { type: String, enum: Object.values(FX_SOURCES), default: FX_SOURCES.ER_API },
  // quote：date 为实际报价日；sync：仅知同步日期（存量 er-api），保留供核对，不参与同日取值。
  dateBasis: { type: String, enum: Object.values(FX_DATE_BASIS), default: FX_DATE_BASIS.QUOTE },
  // 供应商原始更新时间（er-api time_last_update_utc）与本系统同步时间
  providerUpdatedAt: { type: Date },
  syncedAt: { type: Date },
  // 参与折算的原始序列值，如 { FXUSDCAD: 1.4371, FXCNYCAD: 0.2151 }；H.10 为序列编号
  inputs: { type: mongoose.Schema.Types.Mixed },
  note: { type: String, trim: true, maxlength: 200, default: '' }
}, {
  versionKey: false,
  timestamps: true
});

FxRateSchema.index({ currency: 1, date: -1, source: 1 }, { unique: true });

module.exports = mongoose.model('FxRate', FxRateSchema);
