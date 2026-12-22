// 标的问题分组（#110，Spec #109）：把预览中因标的缺失 / 无法识别而未通过的行按报表标的归组，
// 页面按组添加标的（missing）或选择已有标的（match），一次处理影响整组流水。只读，不改行的处置。
//
// 分组键 = symbolMap 键（input.symbolMapKeyOf）：报表代码 + 报表给出的市场（有才带）+ 证券交易币种。
// 只有报表信息相同的行才合组；市场未知的行与已知市场的行键不同，天然分开。
// 候选（match 组）= 同一代码在各市场已有的资产 ∪ 当前账户已持有、币种一致的资产；候选之外的标的由页面搜索资产库。

const Asset = require('../../models/asset');
const Transaction = require('../../models/transaction');
const { visibleQuery } = require('../transaction/visibility');
const { ASSET_MARKETS } = require('../../constants/asset.constants');
const { toStorageSymbol, marketFromSuffix, normalizeSymbol, baseSymbol } = require('../../utils/symbol');
const { symbolMapKeyOf } = require('./input');
const { tradingCurrencyOf } = require('./common');

// 报表标的本身的问题；ASSET_INACTIVE / CURRENCY_MISMATCH 只在用户选择的标的不符时归组（请用户改选）。
// 例外：报表给出市场、按报表代码派生的标的已存在但币种不符（多为保存时币种填错），按待添加组提示核对。
const INSTRUMENT_CODES = new Set(['ASSET_NOT_FOUND', 'MARKET_REQUIRED', 'MARKET_AMBIGUOUS', 'SYMBOL_UNMAPPED']);
const SELECTION_CODES = new Set(['ASSET_NOT_FOUND', 'ASSET_INACTIVE', 'CURRENCY_MISMATCH']);
const CANDIDATE_LIMIT = 20;

function isInstrumentIssue(row) {
  if (!['error', 'review'].includes(row.disposition) || !row.candidate) return false;
  // #195：已核实映射给出多个候选 / 与报表币种冲突的行：交给用户在页面选定标的（待匹配组）
  if (row.verifiedMappingIssue) return Boolean(row.symbolMapKey);
  if (row.candidate.mappedFrom) return SELECTION_CODES.has(row.code);
  if (!row.candidate.rawSymbol) return false;
  return INSTRUMENT_CODES.has(row.code) || (row.code === 'CURRENCY_MISMATCH' && Boolean(row.candidate.market));
}

function groupOf(row) {
  const c = row.candidate;
  const mapped = Boolean(c.mappedFrom);
  const rawSymbol = normalizeSymbol(mapped ? c.mappedFrom : c.rawSymbol);
  const market = (mapped ? c.reportMarket : c.market) || marketFromSuffix(rawSymbol) || null;
  const currency = tradingCurrencyOf(c);
  const kind = !mapped && !row.verifiedMappingIssue && ['ASSET_NOT_FOUND', 'CURRENCY_MISMATCH'].includes(row.code) ? 'missing' : 'match';
  return {
    key: row.symbolMapKey || symbolMapKeyOf(c),
    kind,
    rawSymbol,
    market,
    currency,
    code: row.code,
    reason: mapped ? `已选择 ${c.rawSymbol}，但${row.reason}：请核对代码、市场和币种` : row.reason,
    selectedSymbol: mapped ? c.rawSymbol : null,
    createDraft: kind === 'missing' && row.code === 'ASSET_NOT_FOUND' ? { symbol: baseSymbol(rawSymbol), market, currency } : null,
    rowKeys: [],
    rowNumbers: [],
    rowCount: 0,
    candidates: [],
    // 已核实映射的各候选资产排在最前，便于对照依据后选择
    sameCodeOptions: [...(c.verifiedMappingOptions || []), ...(c.symbolOptionsFound || ASSET_MARKETS.map(item => toStorageSymbol(baseSymbol(rawSymbol), item)))]
  };
}

async function heldSymbolsOf(accountId) {
  const held = await Transaction.find(visibleQuery({ sourceAccountId: accountId })).select('symbol').lean();
  return [...new Set(held.map(tx => tx.symbol).filter(Boolean))];
}

// #112：待添加组若目录里已有同一代码、但市场或币种与报表不符的标的（如刚保存的 NOVA.US，而报表为加拿大市场；
// 或 NOVA.TO 填成 USD，而报表为 CAD），说明保存时填错：原因中列出已有标的，提示核对。不改处置，整组仍待处理。
// 报表代码对应的存储代码已被占用时不再给添加草稿（再添加只会重复），应修正已保存的标的。
async function explainMisfiled(missingGroups) {
  const wanted = new Set(missingGroups.flatMap(group => group.sameCodeOptions));
  const assets = await Asset.find({ symbol: { $in: [...wanted] } }).lean();
  const bySymbol = new Map(assets.map(asset => [asset.symbol, asset]));
  for (const group of missingGroups) {
    const expected = group.market ? toStorageSymbol(baseSymbol(group.rawSymbol), group.market) : null;
    const conflicts = group.sameCodeOptions.filter(symbol => {
      const asset = bySymbol.get(symbol);
      if (!asset) return false;
      if (symbol !== expected) return true;
      return asset.market !== group.market || (Boolean(group.currency) && asset.currency !== group.currency);
    });
    if (expected && bySymbol.has(expected)) group.createDraft = null;
    if (!conflicts.length) continue;
    const listed = conflicts.map(symbol => `${symbol}（${bySymbol.get(symbol).market} · ${bySymbol.get(symbol).currency}）`).join('、');
    group.reason = `${group.reason}；标的目录已有 ${listed}，与报表的市场 ${group.market || '未知'} / 币种 ${group.currency || '未知'} 不符：请核对代码、市场和币种`;
  }
}

/**
 * 生成 instrumentIssues 并在每个相关行上标注 instrumentKey。
 * 返回 [{ key, kind:'missing'|'match', rawSymbol, market, currency, code, reason, rowKeys, rowNumbers, rowCount,
 *         candidates:[{symbol,name,market,currency}], selectedSymbol, createDraft }]，按最小报表行号排序。
 */
async function buildInstrumentIssues(rows, { accountId }) {
  const groups = new Map();
  for (const row of rows) {
    if (!isInstrumentIssue(row)) continue;
    const group = groupOf(row);
    if (!groups.has(group.key)) groups.set(group.key, group);
    const target = groups.get(group.key);
    target.rowKeys.push(row.rowKey);
    target.rowNumbers.push(row.rowNumber);
    target.rowCount += 1;
    row.instrumentKey = group.key;
  }
  const issues = [...groups.values()];
  const matchGroups = issues.filter(group => group.kind === 'match');
  const missingGroups = issues.filter(group => group.kind === 'missing');
  if (missingGroups.length) await explainMisfiled(missingGroups);
  if (matchGroups.length) {
    const held = await heldSymbolsOf(accountId);
    const wanted = new Set([...held, ...matchGroups.flatMap(group => group.sameCodeOptions)]);
    const assets = await Asset.find({ symbol: { $in: [...wanted] }, active: true }).lean();
    const bySymbol = new Map(assets.map(asset => [asset.symbol, asset]));
    const heldSet = new Set(held);
    for (const group of matchGroups) {
      const sameCode = group.sameCodeOptions.filter(symbol => bySymbol.has(symbol));
      const heldSameCurrency = [...heldSet]
        .filter(symbol => bySymbol.has(symbol) && !sameCode.includes(symbol) &&
          (!group.currency || bySymbol.get(symbol).currency === group.currency))
        .sort();
      group.candidates = [...sameCode, ...heldSameCurrency].slice(0, CANDIDATE_LIMIT).map(symbol => {
        const asset = bySymbol.get(symbol);
        return { symbol: asset.symbol, name: asset.name || null, market: asset.market, currency: asset.currency };
      });
    }
  }
  for (const group of issues) {
    group.rowNumbers.sort((left, right) => left - right);
    delete group.sameCodeOptions;
  }
  return issues.sort((left, right) => left.rowNumbers[0] - right.rowNumbers[0]);
}

module.exports = { buildInstrumentIssues };
