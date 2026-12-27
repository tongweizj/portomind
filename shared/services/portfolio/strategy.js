// shared/services/portfolio/strategy.js
//
// 组合策略设置（#260）：
// - 资产大类 / 单项资产两组配置各自保留草稿，最多一组生效（activeLevel）；
// - 生效组非空时由 validateTargets 校验合计必须 100%，全 0% / 空配置视为未设置（targets = []）；
// - 目标与触发条件一次写入，失败不改动原策略（单次 findByIdAndUpdate）。
// 生效目标仍写入顶层 targets，既有估值 / 巡检 / 汇总服务无需改变读取字段。

const Portfolio = require('../../models/portfolio');
const { ASSET_CLASSES } = require('../../constants/asset.constants');
const { validateTargets, normalizeTargets } = require('./validateTargets');

const ACTIVE_LEVELS = new Set(['asset_class', 'asset']);
const ASSET_CLASS_SET = new Set(ASSET_CLASSES);

const RULE_FIELDS = Object.freeze({
  absolute: Object.freeze({ valueField: 'absoluteDeviation', enabledField: 'absoluteDeviationEnabled' }),
  relative: Object.freeze({ valueField: 'relativeDeviation', enabledField: 'relativeDeviationEnabled' }),
  interval: Object.freeze({ valueField: 'timeInterval', enabledField: 'timeIntervalEnabled' })
});

const DEFAULT_RULES = Object.freeze({
  absolute: Object.freeze({ enabled: true, value: 5 }),
  relative: Object.freeze({ enabled: false, value: 10 }),
  interval: Object.freeze({ enabled: true, value: 60 })
});

const THRESHOLD_FIELDS = Object.freeze([
  RULE_FIELDS.absolute.valueField,
  RULE_FIELDS.relative.valueField,
  RULE_FIELDS.interval.valueField
]);

function hasOwn(value, key) {
  return value != null && Object.prototype.hasOwnProperty.call(value, key);
}

function strategyError(message, code = 'INVALID_PORTFOLIO_STRATEGY') {
  const error = new Error(message);
  error.status = 400;
  error.code = code;
  return error;
}

function notFoundError() {
  const error = new Error('组合不存在');
  error.status = 404;
  error.code = 'PORTFOLIO_NOT_FOUND';
  return error;
}

/**
 * 规则启用判定（兼容存量文档）：
 * - 显式布尔字段优先（新写入的数据）；
 * - 存量文档没有 enabled 字段时，沿用旧口径「字段非 null 即启用」；
 * - 完全没有阈值字段时使用新组合默认值（相对偏离关闭）。
 */
function isRuleEnabled(settings, key) {
  const { valueField, enabledField } = RULE_FIELDS[key];
  if (!settings || typeof settings !== 'object') return DEFAULT_RULES[key].enabled;
  if (hasOwn(settings, enabledField) && settings[enabledField] != null) {
    return settings[enabledField] === true;
  }
  const hasLegacyThresholds = THRESHOLD_FIELDS.some(field => hasOwn(settings, field));
  if (hasLegacyThresholds) return settings[valueField] != null;
  return DEFAULT_RULES[key].enabled;
}

/** 从 rebalanceSettings（可能是存量文档）读取三项规则。 */
function readRules(settings = {}) {
  const safe = settings && typeof settings === 'object' ? settings : {};
  return {
    absolute: {
      enabled: isRuleEnabled(safe, 'absolute'),
      value: safe.absoluteDeviation == null ? DEFAULT_RULES.absolute.value : Number(safe.absoluteDeviation)
    },
    relative: {
      enabled: isRuleEnabled(safe, 'relative'),
      value: safe.relativeDeviation == null ? DEFAULT_RULES.relative.value : Number(safe.relativeDeviation)
    },
    interval: {
      enabled: isRuleEnabled(safe, 'interval'),
      value: safe.timeInterval == null ? DEFAULT_RULES.interval.value : Number(safe.timeInterval)
    }
  };
}

function normalizeDraftList(list, level) {
  if (!Array.isArray(list)) {
    throw strategyError(level === 'asset_class' ? '资产大类目标必须是数组' : '单项资产目标必须是数组');
  }
  const seen = new Set();
  return list.map(item => {
    if (!item || typeof item !== 'object') {
      throw strategyError('目标配置项格式无效');
    }
    const rawSymbol = String(item.symbol ?? '').trim();
    if (!rawSymbol) throw strategyError('每个目标都必须填写资产或大类代码');
    const symbol = level === 'asset_class' ? rawSymbol.toLowerCase() : rawSymbol.toUpperCase();
    if (level === 'asset_class' && !ASSET_CLASS_SET.has(symbol)) {
      throw strategyError(`目标 ${symbol} 不是有效大类（${ASSET_CLASSES.join(', ')}）`);
    }
    if (seen.has(symbol)) {
      throw strategyError(`目标 ${symbol} 不能重复`, 'INVALID_PORTFOLIO_TARGETS');
    }
    seen.add(symbol);
    const ratio = Number(item.targetRatio);
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 100) {
      throw strategyError(`目标 ${symbol} 的比例必须在 0 到 100 之间`, 'INVALID_PORTFOLIO_TARGETS');
    }
    return { symbol, targetRatio: ratio };
  });
}

/** 由生效组的草稿生成顶层 targets（只保留 > 0 的配置项；全 0 / 无配置为空）。 */
function buildEffectiveTargets(activeLevel, assetClassTargets, assetTargets) {
  if (activeLevel === 'asset_class') {
    return assetClassTargets
      .filter(target => target.targetRatio > 0)
      .map(target => ({ symbol: target.symbol, targetRatio: target.targetRatio, level: 'asset_class' }));
  }
  if (activeLevel === 'asset') {
    return assetTargets
      .filter(target => target.targetRatio > 0)
      .map(target => ({ symbol: target.symbol, targetRatio: target.targetRatio, level: 'asset' }));
  }
  return [];
}

function readRuleInput(input, existingRules) {
  if (input === undefined) return existingRules;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw strategyError('触发条件格式无效');
  }
  const rules = {};
  for (const key of Object.keys(RULE_FIELDS)) {
    const source = input[key] === undefined ? existingRules[key] : input[key];
    if (!source || typeof source !== 'object' || typeof source.enabled !== 'boolean') {
      throw strategyError('每个触发条件都必须包含启用状态');
    }
    const value = Number(source.value);
    if (!Number.isFinite(value)) {
      throw strategyError('触发条件阈值必须是数字');
    }
    if (key === 'interval') {
      if (!Number.isInteger(value) || value < 1) {
        throw strategyError('定期复查天数必须是不小于 1 的整数');
      }
    } else if (value < 0 || value > 100) {
      throw strategyError('偏离阈值必须在 0 到 100 之间');
    }
    rules[key] = { enabled: source.enabled, value };
  }
  return rules;
}

/**
 * 组合文档 → 策略视图。
 * 旧组合没有 strategy 子文档时，从既有 targets 推导生效组与草稿；
 * 没有目标时默认展示资产大类组（四项 0%），与页面默认一致。
 */
function formatPortfolioStrategy(portfolio) {
  const rules = readRules(portfolio?.rebalanceSettings);
  const saved = portfolio?.strategy;
  const savedLevel = saved && typeof saved === 'object' && hasOwn(saved, 'activeLevel')
    ? (saved.activeLevel ?? null)
    : undefined;

  let activeLevel;
  let assetClassTargets;
  let assetTargets;
  let targets;

  if (savedLevel !== undefined) {
    activeLevel = savedLevel;
    assetClassTargets = Array.isArray(saved.assetClassTargets)
      ? saved.assetClassTargets.map(target => ({
        symbol: String(target.symbol).toLowerCase(),
        targetRatio: Number(target.targetRatio)
      }))
      : [];
    assetTargets = Array.isArray(saved.assetTargets)
      ? saved.assetTargets.map(target => ({
        symbol: String(target.symbol).toUpperCase(),
        targetRatio: Number(target.targetRatio)
      }))
      : [];
    targets = normalizeTargets(buildEffectiveTargets(activeLevel, assetClassTargets, assetTargets));
  } else {
    const legacyTargets = Array.isArray(portfolio?.targets) ? normalizeTargets(portfolio.targets) : [];
    if (legacyTargets.length > 0) {
      const classMode = legacyTargets.some(target => target.level === 'asset_class');
      activeLevel = classMode ? 'asset_class' : 'asset';
      assetClassTargets = classMode
        ? legacyTargets.map(target => ({ symbol: target.symbol, targetRatio: target.targetRatio }))
        : [];
      assetTargets = classMode
        ? []
        : legacyTargets.map(target => ({ symbol: target.symbol, targetRatio: target.targetRatio }));
      targets = legacyTargets;
    } else {
      activeLevel = 'asset_class';
      assetClassTargets = [];
      assetTargets = [];
      targets = [];
    }
  }

  return { activeLevel, assetClassTargets, assetTargets, targets, rules };
}

async function getStrategy(portfolioId) {
  const portfolio = await Portfolio.findById(portfolioId).lean();
  if (!portfolio) throw notFoundError();
  return formatPortfolioStrategy(portfolio);
}

/**
 * 保存策略：目标配置与触发条件同一次写入。
 * @param {string} portfolioId
 * @param {{ activeLevel?: 'asset_class'|'asset'|null, assetClassTargets?: Array,
 *           assetTargets?: Array, rules?: Object }} input
 */
async function updateStrategy(portfolioId, input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw strategyError('策略内容格式无效');
  }
  const portfolio = await Portfolio.findById(portfolioId).lean();
  if (!portfolio) throw notFoundError();
  const current = formatPortfolioStrategy(portfolio);

  let activeLevel = current.activeLevel;
  if (hasOwn(input, 'activeLevel')) {
    if (input.activeLevel !== null && !ACTIVE_LEVELS.has(input.activeLevel)) {
      throw strategyError("activeLevel 必须是 'asset_class'、'asset' 或 null");
    }
    activeLevel = input.activeLevel;
  }

  const assetClassTargets = normalizeDraftList(
    hasOwn(input, 'assetClassTargets') ? input.assetClassTargets : current.assetClassTargets,
    'asset_class'
  );
  const assetTargets = normalizeDraftList(
    hasOwn(input, 'assetTargets') ? input.assetTargets : current.assetTargets,
    'asset'
  );

  const targets = normalizeTargets(buildEffectiveTargets(activeLevel, assetClassTargets, assetTargets));
  validateTargets(targets);

  const rules = readRuleInput(input.rules, current.rules);
  const rebalanceSettings = {
    absoluteDeviation: rules.absolute.value,
    absoluteDeviationEnabled: rules.absolute.enabled,
    relativeDeviation: rules.relative.value,
    relativeDeviationEnabled: rules.relative.enabled,
    timeInterval: rules.interval.value,
    timeIntervalEnabled: rules.interval.enabled,
    rebalanceSchedule: portfolio.rebalanceSettings?.rebalanceSchedule || 'daily'
  };

  const updated = await Portfolio.findByIdAndUpdate(
    portfolioId,
    {
      $set: {
        targets,
        strategy: { activeLevel, assetClassTargets, assetTargets },
        rebalanceSettings
      }
    },
    { returnDocument: 'after', runValidators: true }
  ).lean();
  if (!updated) throw notFoundError();
  return formatPortfolioStrategy(updated);
}

module.exports = {
  DEFAULT_RULES,
  readRules,
  isRuleEnabled,
  formatPortfolioStrategy,
  getStrategy,
  updateStrategy
};
