// 待管理员处理的价格差异（#140）：自动写入未能覆盖已存价格时记录。
// 同一资产同一业务日至多一条 PENDING，重放时就地更新为最新的来值。
const mongoose = require('mongoose');

const PriceDifferenceSchema = new mongoose.Schema({
  symbol: { type: String, required: true, uppercase: true, trim: true },
  businessDay: { type: String, required: true },
  market: String,
  priceId: String,
  existingPrice: Number, // null：该日尚无价格（例如币种不符而未写入）
  existingSource: String,
  incomingPrice: { type: Number, required: true },
  incomingCurrency: String,
  incomingSource: { type: String, required: true },
  reason: { type: String, required: true },
  // ACCEPTED=采用抓取价；DISMISSED=保留并锁定旧价（#142）；SUPERSEDED=当日已手工写入。
  status: { type: String, enum: ['PENDING', 'ACCEPTED', 'DISMISSED', 'SUPERSEDED'], default: 'PENDING' },
  resolvedBy: { type: { id: String, username: String }, _id: false },
  resolvedAt: Date
}, { versionKey: false, timestamps: true });

PriceDifferenceSchema.index(
  { symbol: 1, businessDay: 1 },
  { unique: true, partialFilterExpression: { status: 'PENDING' } }
);

module.exports = mongoose.model('PriceDifference', PriceDifferenceSchema);
