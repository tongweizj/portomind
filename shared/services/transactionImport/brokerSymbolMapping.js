// 已核实券商代码映射的复用（#184 / Spec #182）：预览时对未显式映射、需要映射的行查找同券商同格式的已核实记录。
// 规则：显式 symbolMap 优先；唯一候选才采用并附依据；多候选 / 币种冲突列出差异，留待核对；绝不猜。

const BrokerSymbolMapping = require('../../models/brokerSymbolMapping');
const Asset = require('../../models/asset');
const { IMPORT_FORMATS } = require('../../constants/import.constants');
const { businessError, markReview } = require('./common');
const { symbolMapKeyOf } = require('./input');
const { invalidateApprovalsForBroker } = require('./approvalInvalidation');

const EVIDENCE_SOURCES = ['report_description', 'statement', 'instrument', 'manual'];

const publicMapping = doc => ({
  id: String(doc._id), format: doc.format, key: doc.key, assetSymbol: doc.assetSymbol,
  evidence: { source: doc.evidence?.source, reference: doc.evidence?.reference || '', note: doc.evidence?.note || '' },
  crossCurrency: Boolean(doc.crossCurrency),
  verifiedAt: doc.verifiedAt
});

function normalizeKey(value) {
  const key = String(value || '').trim().toUpperCase();
  if (!key || key.length > 64) throw businessError(400, 'INVALID_SYMBOL_MAPPING', 'key is required (e.g. CODE@CAD)');
  return key;
}

async function listVerifiedMappings(account, { format } = {}) {
  const filter = { broker: account.broker };
  if (format) filter.format = format;
  const docs = await BrokerSymbolMapping.find(filter).sort({ key: 1 }).lean();
  return docs.map(publicMapping);
}

async function saveVerifiedMapping(account, input = {}) {
  const format = String(input.format || '');
  if (!IMPORT_FORMATS.includes(format)) throw businessError(400, 'INVALID_SYMBOL_MAPPING', 'format is not a supported import format');
  const key = normalizeKey(input.key);
  const assetSymbol = String(input.assetSymbol || '').trim().toUpperCase();
  const asset = assetSymbol ? await Asset.findOne({ symbol: assetSymbol }).lean() : null;
  if (!asset) throw businessError(404, 'ASSET_NOT_FOUND', `资产 ${assetSymbol || ''} 不存在：已核实映射必须指向资产库中的标的`);
  const evidence = input.evidence || {};
  if (!EVIDENCE_SOURCES.includes(evidence.source) || !String(evidence.reference || '').trim()) {
    throw businessError(400, 'EVIDENCE_REQUIRED', `已核实映射需要核实依据：evidence.source（${EVIDENCE_SOURCES.join(' / ')}）与 evidence.reference（如 2021-11 月结单）`);
  }
  const crossCurrency = input.crossCurrency ?? false;
  if (typeof crossCurrency !== 'boolean') throw businessError(400, 'INVALID_SYMBOL_MAPPING', 'crossCurrency 须为布尔值');
  const keyCurrency = key.includes('@') ? key.split('@').at(-1) : null;
  if (crossCurrency && (!keyCurrency || keyCurrency === asset.currency)) {
    throw businessError(400, 'INVALID_SYMBOL_MAPPING', `跨币种声明只用于键币种（代码@币种）与资产币种 ${asset.currency} 不同的映射`);
  }
  const doc = {
    broker: account.broker, format, key, assetSymbol, crossCurrency,
    evidence: { source: evidence.source, reference: String(evidence.reference).trim().slice(0, 200), note: String(evidence.note || '').slice(0, 500) },
    verifiedAt: new Date()
  };
  await BrokerSymbolMapping.updateOne({ broker: doc.broker, format, key, assetSymbol }, { $set: doc }, { upsert: true });
  await invalidateApprovalsForBroker(account.broker, 'symbol-mapping-saved');
  return publicMapping(doc);
}

async function removeVerifiedMapping(account, id) {
  const result = await BrokerSymbolMapping.deleteOne({ _id: id, broker: account.broker });
  if (!result.deletedCount) throw businessError(404, 'SYMBOL_MAPPING_NOT_FOUND', '映射不存在');
  await invalidateApprovalsForBroker(account.broker, 'symbol-mapping-removed');
  return { deleted: true };
}

/**
 * #224：本批显式 symbolMap 优先于已核实映射；两者指向同一标的时，映射上的跨币种声明仍然有效
 * （页面先在本批选择标的、再保存映射，选择会一直随批次提交）。
 */
async function inheritDeclarations(rows, { broker, format }) {
  const explicit = rows.filter(row => row.candidate?.mappedFrom && row.symbolMapKey);
  if (!explicit.length) return;
  const declared = await BrokerSymbolMapping.find({ broker, format, crossCurrency: true }).lean();
  for (const row of explicit) {
    const keys = [row.symbolMapKey, row.symbolMapKey.split('@')[0]];
    if (declared.some(item => keys.includes(item.key) && item.assetSymbol === row.candidate.rawSymbol)) {
      row.candidate.crossCurrency = true;
    }
  }
}

/**
 * 对仍未映射的行应用已核实映射。默认（unresolved=false）须在 applySymbolMap 之后、resolveAssets 之前调用，
 * 处理需要映射（内部代码 / 跨币种划转转入端）的行；unresolved=true（#215）须在 resolveAssets 之后调用，
 * 处理按报表代码解析不到资产（ASSET_NOT_FOUND）的行，且只接受键完全匹配（含币种）的映射——本来能解析的行不会被改写。
 * 返回被改回待处理、需要再解析资产的行（unresolved 模式下由调用方再跑一次 resolveAssets）。
 */
async function applyVerifiedMappings(rows, { broker, format, unresolved = false }) {
  const targets = unresolved
    ? rows.filter(row => row.disposition === 'error' && row.code === 'ASSET_NOT_FOUND' && row.candidate?.rawSymbol && !row.candidate.mappedFrom)
    : rows.filter(row => row.candidate?.rawSymbol && row.candidate.symbolMapRequired &&
      (row.disposition === 'pending' || row.code === 'SYMBOL_UNMAPPED'));
  const applied = [];
  if (broker && !unresolved) await inheritDeclarations(rows, { broker, format });
  if (!targets.length || !broker) return applied;
  const keys = [...new Set(targets.flatMap(row => {
    const key = symbolMapKeyOf(row.candidate);
    return [key, key.split('@')[0]];
  }))];
  const mappings = await BrokerSymbolMapping.find({ broker, format, key: { $in: keys } }).lean();
  if (!mappings.length) return applied;
  const assets = await Asset.find({ symbol: { $in: [...new Set(mappings.map(item => item.assetSymbol))] } }).lean();
  const currencyOf = new Map(assets.map(asset => [asset.symbol, asset.currency]));
  for (const row of targets) {
    const key = symbolMapKeyOf(row.candidate);
    // 精确键（含币种）优先于仅代码键
    const exact = mappings.filter(item => item.key === key);
    const found = exact.length || unresolved ? exact : mappings.filter(item => item.key === key.split('@')[0]);
    if (!found.length) continue;
    const describe = item => `${item.assetSymbol}（${currencyOf.get(item.assetSymbol) || '资产不存在'}；依据 ${item.evidence?.source} ${item.evidence?.reference}）`;
    const candidate = row.candidate;
    // 二次映射（unresolved）转为待核对时，清掉按原报表代码解析留下的候选，避免与已核实映射候选并存
    const dropStaleOptions = () => { if (unresolved) { candidate.symbolOptions = null; candidate.symbolOptionsFound = null; } };
    if (found.length > 1) {
      dropStaleOptions();
      candidate.verifiedMappingOptions = found.map(item => item.assetSymbol);
      row.verifiedMappingIssue = true;
      markReview(row, 'SYMBOL_AMBIGUOUS', `代码 ${key} 有多个已核实映射候选：${found.map(describe).join(' / ')}，无法自动选择：请在代码映射中选择其一或跳过`, ['symbolMap', 'skip']);
      row.symbolMapKey = key;
      continue;
    }
    const [mapping] = found;
    // 二次映射不采用指向已不存在资产的映射：保留原报表代码的 ASSET_NOT_FOUND 提示
    if (unresolved && !currencyOf.has(mapping.assetSymbol)) continue;
    const assetCurrency = currencyOf.get(mapping.assetSymbol);
    const listingCurrency = candidate.pricesInAssetCurrency ? null : candidate.listingCurrency;
    // #224：声明了跨币种时，现金行与划转行的报表币种是记账币种而不是证券币种，不做比较；成交行仍按原口径核对
    const declared = Boolean(mapping.crossCurrency) && (candidate.kind === 'cash' || Boolean(candidate.isTransfer));
    if (!declared && assetCurrency && listingCurrency && assetCurrency !== listingCurrency) {
      dropStaleOptions();
      candidate.verifiedMappingOptions = [mapping.assetSymbol];
      row.verifiedMappingIssue = true;
      markReview(row, 'CURRENCY_MISMATCH', `已核实映射 ${key} → ${describe(mapping)} 的资产币种与报表证券币种 ${listingCurrency} 不一致：请核对映射依据，或在代码映射中另选标的 / 跳过`, ['symbolMap', 'skip']);
      row.symbolMapKey = key;
      continue;
    }
    // applySymbolMap 已把未映射行标为 SYMBOL_UNMAPPED：采用已核实映射后恢复为待处理，由后续资产解析继续校验
    row.disposition = 'pending'; row.code = undefined; row.reason = undefined; row.options = undefined;
    candidate.mappedFrom = candidate.rawSymbol;
    candidate.crossCurrency = Boolean(mapping.crossCurrency);
    candidate.reportMarket = candidate.market || null;
    candidate.rawSymbol = mapping.assetSymbol;
    candidate.market = null;
    candidate.marketCandidates = null;
    candidate.symbolMapRequired = null;
    // 重新解析资产：清掉按原报表代码解析时留下的候选
    candidate.symbolOptions = null;
    candidate.symbolOptionsFound = null;
    applied.push(row);
    row.symbolMapKey = key;
    row.symbolMapSource = { type: 'verified', mappingId: String(mapping._id), assetSymbol: mapping.assetSymbol, evidence: publicMapping(mapping).evidence };
  }
  return applied;
}

module.exports = { listVerifiedMappings, saveVerifiedMapping, removeVerifiedMapping, applyVerifiedMappings };
