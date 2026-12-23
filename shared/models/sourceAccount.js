const mongoose = require('mongoose');
const { ledgerWriteGuard } = require('./ledgerWriteGuard');
const { SOURCE_BROKERS } = require('../constants/import.constants');
const { ASSET_TYPES, ASSET_MARKETS, ASSET_CURRENCIES } = require('../constants/asset.constants');

// 结单期初（#185）：账户在结单日终的持仓与分币种现金，账本从结单日次日起重放。不是流水：没有交易、已实现盈亏与家庭外部出入金。
// 缺失的份额 / 成本 / 现金存 null（永不按 0 补齐），覆盖范围由 positionsComplete / cashComplete 与各项缺失推导（services/transaction/accountOpening.service.js）。
const OpeningPositionSchema = new mongoose.Schema({
  symbol: { type: String, required: true },
  assetType: { type: String, enum: ASSET_TYPES },
  market: { type: String, enum: ASSET_MARKETS },
  currency: { type: String, enum: ASSET_CURRENCIES },
  quantity: { type: Number, default: null, min: 0 },
  // 剩余成本及其币种：结单只给了某一币种的折算账面成本时按原口径保留（currency 可与资产币种不同，此时份额并入重放、成本记为未换算，#224）
  cost: {
    type: new mongoose.Schema({
      amount: { type: Number, default: null, min: 0 },
      currency: { type: String, enum: ASSET_CURRENCIES, default: null }
    }, { _id: false }),
    default: () => ({ amount: null, currency: null })
  }
}, { _id: false });
const OpeningCashSchema = new mongoose.Schema({
  currency: { type: String, enum: ASSET_CURRENCIES, required: true },
  amount: { type: Number, default: null }
}, { _id: false });
const OpeningSnapshotSchema = new mongoose.Schema({
  revision: Number,
  statementDate: String,
  contentHash: String,
  evidence: mongoose.Schema.Types.Mixed,
  positions: [OpeningPositionSchema],
  positionsComplete: Boolean,
  cash: [OpeningCashSchema],
  cashComplete: Boolean,
  replacedAt: Date,
  reason: String
}, { _id: false });
const OpeningSchema = new mongoose.Schema({
  state: { type: String, enum: ['active', 'superseded'], default: 'active' },
  revision: { type: Number, default: 1 },
  contentHash: String,
  statementDate: { type: String, required: true },
  // 证据：结单对应的实际券商账户（只存末 4 位与是否与本账户标识核对一致）、结单标识、备注；录入时间
  evidence: {
    type: new mongoose.Schema({
      accountLast4: { type: String, default: null },
      accountVerified: { type: Boolean, default: false },
      documentLabel: { type: String, default: null },
      note: { type: String, default: null }
    }, { _id: false }),
    default: () => ({})
  },
  positions: [OpeningPositionSchema],
  positionsComplete: { type: Boolean, default: false },
  cash: [OpeningCashSchema],
  cashComplete: { type: Boolean, default: false },
  recordedAt: Date,
  // 更正前的各版本（回查依据用，不参与重放）
  corrections: [OpeningSnapshotSchema],
  // 补齐早期流水并与期初核对一致后，期初的影响被流水取代（state=superseded，不再并入重放）
  supersededAt: Date,
  reconciliation: mongoose.Schema.Types.Mixed
}, { _id: false });

// 券商账户（TASK-094 建立的来源账户，TASK-117 起作为账本的账户身份）。
// - 身份是 _id；alias 仅为用户标签，可改，不参与识别。
// - 不存完整账号（Human 决定）：只存 sha256(broker + 账号) 与末 4 位用于展示。
// - 归属的唯一事实是 portfolioId（可空 = 未分配，单值）；portfolioIds 是旧导入留下的历史信息，只读，不参与汇总。
// - 迁移产生的账户可缺 broker / accountKeyHash / alias：「资料待补」由这些字段是否齐备推导，不单独存状态
//   （见 services/brokerageAccount.service.js）。temporaryName 只在 alias 未经用户确认时用于显示。
const SourceAccountSchema = new mongoose.Schema({
  broker: { type: String, enum: SOURCE_BROKERS, default: undefined },
  accountKeyHash: { type: String, trim: true, default: undefined },
  accountKeyLast4: { type: String, trim: true, maxlength: 4, default: undefined },
  alias: { type: String, trim: true, maxlength: 60, default: undefined },
  temporaryName: { type: String, trim: true, maxlength: 60, default: undefined },
  accountType: { type: String, trim: true, maxlength: 60 },
  portfolioId: { type: mongoose.Schema.Types.ObjectId, ref: 'Portfolio', default: null },
  portfolioIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Portfolio' }],
  // 「清空全部流水」（#190）写入的纪元：计入导入预览的账本指纹，清空前生成的预览一律作废。由请求键派生，重试幂等
  ledgerEpoch: { type: String, default: undefined },
  opening: { type: OpeningSchema, default: undefined }
}, { timestamps: true, versionKey: false });

SourceAccountSchema.index(
  { broker: 1, accountKeyHash: 1 },
  {
    unique: true,
    name: 'source_account_identity_unique',
    partialFilterExpression: { accountKeyHash: { $type: 'string' } }
  }
);
SourceAccountSchema.index({ portfolioId: 1 });

SourceAccountSchema.plugin(ledgerWriteGuard);

module.exports = mongoose.model('SourceAccount', SourceAccountSchema);
