// 策略设置页的纯状态 / 校验 / 提交载荷转换（#260）。
// 与后端 shared/services/portfolio/strategy.js 的校验口径保持一致；
// 页面交互（置灰、切换、合计）只依赖这些纯函数，便于 node --test 覆盖。
import { ASSET_CLASSES } from '../constants/enums.js';

export const STRATEGY_LEVEL = Object.freeze({
  ASSET_CLASS: 'asset_class',
  ASSET: 'asset',
});

export const STRATEGY_RULE_KEYS = Object.freeze(['absolute', 'relative', 'interval']);

export const STRATEGY_RULE_LABELS = Object.freeze({
  absolute: '绝对偏离',
  relative: '相对偏离',
  interval: '定期复查',
});

export const STRATEGY_RULE_UNITS = Object.freeze({
  absolute: '个百分点',
  relative: '%',
  interval: '天',
});

export const STRATEGY_CLASS_LABELS = Object.freeze(
  Object.fromEntries(ASSET_CLASSES.map(({ value, label }) => [value, value === 'cash' ? '现金' : label]))
);

export const CASH_TARGET_SYMBOL = 'CASH';
export const CASH_TARGET_LABEL = '现金';

export const DEFAULT_STRATEGY_RULES = Object.freeze({
  absolute: Object.freeze({ enabled: true, value: 5 }),
  relative: Object.freeze({ enabled: false, value: 10 }),
  interval: Object.freeze({ enabled: true, value: 60 }),
});

const RATIO_TOLERANCE = 1e-6;

function hasOwn(value, key) {
  return value != null && Object.prototype.hasOwnProperty.call(value, key);
}

function parseRatio(value) {
  if (value === '' || value == null) return NaN;
  return Number(value);
}

function displayRatio(value) {
  return value == null || value === '' ? '0' : String(value);
}

/** API 返回的 assetClassTargets → 固定四项的草稿行（缺省 0）。 */
export function buildClassRows(strategy) {
  const saved = new Map(
    (Array.isArray(strategy?.assetClassTargets) ? strategy.assetClassTargets : [])
      .map(target => [String(target.symbol || '').toLowerCase(), target.targetRatio])
  );
  return ASSET_CLASSES.map(({ value }) => ({
    symbol: value,
    label: STRATEGY_CLASS_LABELS[value] || value,
    targetRatio: saved.has(value) ? displayRatio(saved.get(value)) : '0',
  }));
}

/** API 返回的 assetTargets → 可编辑草稿行。 */
export function buildAssetRows(strategy) {
  return (Array.isArray(strategy?.assetTargets) ? strategy.assetTargets : []).map(target => ({
    symbol: String(target.symbol || '').toUpperCase(),
    targetRatio: displayRatio(target.targetRatio),
  }));
}

export function buildRulesState(rules) {
  const result = {};
  for (const key of STRATEGY_RULE_KEYS) {
    const source = rules?.[key];
    result[key] = {
      enabled: source?.enabled ?? DEFAULT_STRATEGY_RULES[key].enabled,
      value: displayRatio(source?.value ?? DEFAULT_STRATEGY_RULES[key].value),
    };
  }
  return result;
}

/** 服务端策略响应 → 页面草稿。未保存过策略时默认展示资产大类组（四项 0%）。 */
export function buildStrategyDraft(strategy) {
  const activeLevel = hasOwn(strategy, 'activeLevel') ? strategy.activeLevel : STRATEGY_LEVEL.ASSET_CLASS;
  return {
    activeLevel: activeLevel ?? null,
    classRows: buildClassRows(strategy),
    assetRows: buildAssetRows(strategy),
    rules: buildRulesState(strategy?.rules),
  };
}

export function rowsTotal(rows) {
  return (rows || []).reduce((sum, row) => {
    const value = parseRatio(row.targetRatio);
    return sum + (Number.isFinite(value) ? value : 0);
  }, 0);
}

export function formatTotal(rows) {
  return `${rowsTotal(rows).toFixed(2)}%`;
}

/** 可选单项资产：启用中的资产 + 现金；排除已在列表中的代码。 */
export function availableAssetOptions(assets, assetRows = []) {
  const selected = new Set(assetRows.map(row => String(row.symbol || '').toUpperCase()));
  const options = [];
  const seen = new Set();
  for (const asset of assets || []) {
    const symbol = String(asset?.symbol || '').toUpperCase();
    if (!symbol || seen.has(symbol) || selected.has(symbol)) continue;
    seen.add(symbol);
    options.push({ value: symbol, label: `${symbol} · ${asset.name || symbol}` });
  }
  if (!selected.has(CASH_TARGET_SYMBOL) && !seen.has(CASH_TARGET_SYMBOL)) {
    options.push({ value: CASH_TARGET_SYMBOL, label: CASH_TARGET_LABEL });
  }
  return options;
}

export function assetRowLabel(symbol, assets) {
  const normalized = String(symbol || '').toUpperCase();
  if (normalized === CASH_TARGET_SYMBOL) return CASH_TARGET_LABEL;
  const asset = (assets || []).find(item => String(item.symbol || '').toUpperCase() === normalized);
  return asset?.name || normalized;
}

function validateDraftRows(rows, { level, checkSymbol }) {
  const seen = new Set();
  for (const row of rows || []) {
    const symbol = String(row.symbol || '').trim().toUpperCase();
    if (checkSymbol && !checkSymbol(symbol)) return '目标配置包含无效的配置项';
    if (!symbol) return '每个目标都必须填写资产或大类代码';
    if (seen.has(symbol)) return `目标 ${symbol} 不能重复`;
    seen.add(symbol);
    const ratio = parseRatio(row.targetRatio);
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 100) {
      return `${symbol} 的目标比例必须在 0 到 100 之间`;
    }
    if (level && ratio < 0) return '目标比例不能为负数';
  }
  return '';
}

/**
 * 校验策略草稿；返回错误信息，空串表示合法。
 * 生效组非空（任一比例 > 0）时必须合计 100%；全 0% / 无配置按未设置保存。
 */
export function validateStrategyDraft(draft) {
  const activeLevel = draft?.activeLevel ?? null;
  if (activeLevel !== null && activeLevel !== STRATEGY_LEVEL.ASSET_CLASS && activeLevel !== STRATEGY_LEVEL.ASSET) {
    return '目标配置层级无效';
  }
  const classRows = draft?.classRows || [];
  const assetRows = draft?.assetRows || [];

  const classError = validateDraftRows(classRows, {
    level: STRATEGY_LEVEL.ASSET_CLASS,
    checkSymbol: symbol => Object.prototype.hasOwnProperty.call(STRATEGY_CLASS_LABELS, symbol.toLowerCase()),
  });
  if (classError) return classError;

  const assetError = validateDraftRows(assetRows, { level: STRATEGY_LEVEL.ASSET, checkSymbol: null });
  if (assetError) return assetError;

  const activeRows = activeLevel === STRATEGY_LEVEL.ASSET_CLASS
    ? classRows
    : activeLevel === STRATEGY_LEVEL.ASSET
      ? assetRows
      : [];
  const hasPositive = activeRows.some(row => parseRatio(row.targetRatio) > 0);
  if (hasPositive && Math.abs(rowsTotal(activeRows) - 100) > RATIO_TOLERANCE) {
    return '生效的目标配置合计须为 100%。';
  }

  for (const key of STRATEGY_RULE_KEYS) {
    const rule = draft?.rules?.[key];
    if (!rule) return '触发条件不完整';
    const value = parseRatio(rule.value);
    if (!Number.isFinite(value)) return `${STRATEGY_RULE_LABELS[key]}阈值必须是数字`;
    if (key === 'interval') {
      if (!Number.isInteger(value) || value < 1) return '定期复查天数须为不小于 1 的整数';
    } else if (value < 0 || value > 100) {
      return `${STRATEGY_RULE_LABELS[key]}阈值需在 0～100 之间`;
    }
  }
  return '';
}

/** 页面草稿 → PUT /portfolios/:id/strategy 载荷。 */
export function buildStrategyPayload(draft) {
  const rules = {};
  for (const key of STRATEGY_RULE_KEYS) {
    rules[key] = {
      enabled: Boolean(draft.rules[key].enabled),
      value: Number(draft.rules[key].value),
    };
  }
  return {
    activeLevel: draft.activeLevel ?? null,
    assetClassTargets: draft.classRows.map(row => ({
      symbol: String(row.symbol).toLowerCase(),
      targetRatio: Number(row.targetRatio),
    })),
    assetTargets: draft.assetRows.map(row => ({
      symbol: String(row.symbol).trim().toUpperCase(),
      targetRatio: Number(row.targetRatio),
    })),
    rules,
  };
}
