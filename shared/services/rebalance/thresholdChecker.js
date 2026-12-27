const Portfolio = require('../../models/portfolio');
const { getLastExecutedAt } = require('./recorder');
const { isRuleEnabled } = require('../portfolio/strategy');
// 不经 ../portfolio 入口：它依赖本文件（summary），循环加载时会拿到 undefined
const { aggregate: aggregatePositions } = require('../portfolio/positionTracker');
const {
  getAssetClassMap,
  buildClassPositions,
  hasClassTargets
} = require('../portfolio/assetClassAggregator');

function businessError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

/**
 * 持仓无法给出占比的原因；可以给出时为 null。目标按标的代码配置，因此任一持仓缺价、
 * 或同一标的有两个币种的持仓（不跨币种合计）时，整个组合的偏离都算不出来。
 */
function valuationGap(positions) {
  if (positions.some(position => !Number.isFinite(position.marketValue))) return 'MISSING_MARKET_PRICE';
  if (new Set(positions.map(position => position.symbol)).size < positions.length) return 'SYMBOL_CURRENCY_CONFLICT';
  return null;
}

// gap：positions 是大类伪持仓时，由调用方按原始持仓给出
function evaluateThresholds({
  targets = [], positions = [], settings = {}, lastExecutedAt = null, now = new Date(), gap = valuationGap(positions)
}) {
  const positionBySymbol = new Map(positions.map(position => [position.symbol, position]));
  const targetBySymbol = new Map(targets.map(target => [target.symbol, target]));
  const symbols = [...new Set([...positionBySymbol.keys(), ...targetBySymbol.keys()])].sort();
  const totalValue = gap ? null : positions.reduce((sum, position) => sum + position.marketValue, 0);
  const triggered = new Set();
  const reasons = [];

  const details = symbols.map(symbol => {
    const currentValue = positionBySymbol.get(symbol)?.marketValue || 0;
    const targetRatio = Number(targetBySymbol.get(symbol)?.targetRatio || 0);
    const currentRatio = gap ? null : totalValue > 0 ? currentValue / totalValue * 100 : 0;
    const absoluteDeviation = totalValue > 0 ? Math.abs(currentRatio - targetRatio) : null;
    const relativeDeviation = totalValue > 0 && targetRatio > 0
      ? absoluteDeviation / targetRatio * 100
      : null;
    const symbolTriggers = [];
    if (absoluteDeviation != null && settings.absoluteDeviation != null &&
        isRuleEnabled(settings, 'absolute') &&
        absoluteDeviation > Number(settings.absoluteDeviation)) {
      triggered.add('absoluteDeviation');
      symbolTriggers.push('absoluteDeviation');
    }
    if (relativeDeviation != null && settings.relativeDeviation != null &&
        isRuleEnabled(settings, 'relative') &&
        relativeDeviation > Number(settings.relativeDeviation)) {
      triggered.add('relativeDeviation');
      symbolTriggers.push('relativeDeviation');
    }
    return {
      symbol,
      targetRatio,
      currentRatio,
      absoluteDeviation,
      relativeDeviation,
      triggeredThresholds: symbolTriggers
    };
  });

  if (gap) reasons.push(gap);
  else if (totalValue <= 0) reasons.push('TOTAL_VALUE_ZERO');

  if (settings.timeInterval != null && isRuleEnabled(settings, 'interval')) {
    const elapsedDays = lastExecutedAt
      ? (new Date(now) - new Date(lastExecutedAt)) / 86400000
      : null;
    if (lastExecutedAt == null || elapsedDays >= Number(settings.timeInterval)) {
      triggered.add('timeInterval');
      reasons.push(lastExecutedAt == null ? 'NEVER_EXECUTED' : 'TIME_INTERVAL_EXCEEDED');
    }
  }

  return {
    needsRebalance: triggered.size > 0,
    triggeredThresholds: [...triggered],
    totalValue,
    details,
    reasons
  };
}

async function checkThresholds(portfolioId) {
  const [portfolio, positions, lastExecutedAt] = await Promise.all([
    Portfolio.findById(portfolioId).lean(),
    aggregatePositions(portfolioId),
    getLastExecutedAt(portfolioId)
  ]);
  if (!portfolio) throw businessError(404, 'PORTFOLIO_NOT_FOUND', 'Portfolio not found');
  // 成员账户的账本推算不出持仓时，占比无从计算；不当作零持仓继续（建议生成也经过此处）
  const unknown = positions.find(position => position.quantity == null);
  if (unknown) {
    throw businessError(409, 'ACCOUNT_LEDGER_INVALID', `成员账户中 ${unknown.symbol} 的流水无法推算出持仓，请先到账户中修正`);
  }

  // CM-08 大类目标模式：把持仓按大类聚合为伪持仓后复用 evaluateThresholds
  const classMode = hasClassTargets(portfolio.targets);
  const targets = portfolio.targets;
  let classPositions = positions;
  if (classMode) {
    const symbols = positions.map(position => position.symbol);
    const assetClassBySymbol = await getAssetClassMap(symbols);
    classPositions = buildClassPositions(positions, assetClassBySymbol);
  }

  return evaluateThresholds({
    targets,
    positions: classPositions,
    settings: portfolio.rebalanceSettings,
    lastExecutedAt,
    gap: valuationGap(positions)
  });
}

module.exports = { checkThresholds, evaluateThresholds, valuationGap };
