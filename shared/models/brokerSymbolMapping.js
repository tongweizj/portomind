const mongoose = require('mongoose');

// 已核实的券商代码映射（#184 / Spec #182）：同券商、同报表格式的报表代码 → 资产库代码，跨批次复用。
// 与导入请求里的一次性 symbolMap 不同：这里的记录带核实依据（报表描述 / 月结单 / 资产资料），可回查；
// 同一键允许存在多个候选（不同 assetSymbol），导入时多候选不猜，列出差异留待核对。不属于账本，不受写入边界约束。
const BrokerSymbolMappingSchema = new mongoose.Schema({
  broker: { type: String, required: true },
  format: { type: String, required: true },
  // 与导入预览的 symbolMapKey 同形：代码@币种 / 代码@市场@币种（大写）
  key: { type: String, required: true },
  assetSymbol: { type: String, required: true },
  evidence: {
    // report_description 报表描述 / statement 月结单 / instrument 证券资料 / manual 人工核实
    source: { type: String, enum: ['report_description', 'statement', 'instrument', 'manual'], required: true },
    reference: { type: String, default: '' },
    note: { type: String, default: '' }
  },
  // #224：跨币种声明——报表按另一币种记账持有该资产（如 CAD 记账的 RESP 持有 USD ETF）。只对带币种的键生效
  crossCurrency: { type: Boolean, default: false },
  verifiedAt: { type: Date, default: Date.now }
}, { timestamps: true, versionKey: false });

BrokerSymbolMappingSchema.index({ broker: 1, format: 1, key: 1, assetSymbol: 1 }, { unique: true, name: 'broker_symbol_mapping_unique' });

module.exports = mongoose.model('BrokerSymbolMapping', BrokerSymbolMappingSchema);
