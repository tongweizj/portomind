const mongoose = require('mongoose');
const { ledgerWriteGuard } = require('./ledgerWriteGuard');
const { SOURCE_BROKERS } = require('../constants/import.constants');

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
  ledgerEpoch: { type: String, default: undefined }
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
