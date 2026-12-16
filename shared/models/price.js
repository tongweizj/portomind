const mongoose = require('mongoose');
const { PRICE_SOURCES } = require('../constants/price.constants');

// 手工更正审计（#141）：每次手工改写已有记录时追加改写前的价与来源。
const CorrectionSchema = new mongoose.Schema({
  previousPrice: { type: Number, required: true },
  previousSource: { type: String },
  at: { type: Date, required: true },
  by: { type: { id: String, username: String }, _id: false }
}, { _id: false });

const PriceSchema = new mongoose.Schema({
  symbol: {
    type: String,
    required: [true, 'symbol is required'],
    trim: true,
    uppercase: true,
    maxlength: 32
  },
  name: { type: String, trim: true },
  price: {
    type: Number,
    required: [true, 'price is required'],
    min: [0, 'price cannot be negative']
  },
  currency: { type: String, trim: true, uppercase: true },
  market: { type: String, trim: true, uppercase: true },
  // UTC Date；业务日期边界统一由 MARKET_TIMEZONE 解释。
  timestamp: { type: Date, required: true, default: Date.now },
  // 来源与保护（#140）。缺省表示来源不明的旧记录；写入一律经 priceStorage.service。
  source: { type: String, enum: Object.values(PRICE_SOURCES) },
  locked: { type: Boolean },
  updatedAt: { type: Date },
  updatedBy: { type: { id: String, username: String }, _id: false },
  corrections: { type: [CorrectionSchema], default: undefined }
}, { versionKey: false });

PriceSchema.index({ symbol: 1, timestamp: 1 }, { unique: true });
PriceSchema.index({ timestamp: -1, symbol: 1 });

module.exports = mongoose.model('Price', PriceSchema);
