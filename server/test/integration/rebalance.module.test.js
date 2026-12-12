const test = require('node:test');
const assert = require('node:assert/strict');

const { evaluateThresholds } = require('@portomind/shared/services/rebalance/thresholdChecker');
const { buildSuggestions } = require('@portomind/shared/services/rebalance/suggestionGenerator');
const { estimateCost } = require('@portomind/shared/services/rebalance/costEstimator');

test('交易成本估算传播缺价 null，并保留有价记录的原计算', () => {
  const prices = [undefined, null, '', ' ', 'unknown', NaN, 0, '10'];
  const results = estimateCost(prices.map(price => ({ action: 'SELL', quantity: 2, price })), {
    fixedFee: 1, ratioFee: 0.01, taxRate: 0.02
  });
  const amounts = results.map(({ grossValue, estimatedFee, estimatedTax, estimatedCost }) =>
    [grossValue, estimatedFee, estimatedTax, estimatedCost]
  );
  assert.deepEqual(amounts.slice(0, 6), Array(6).fill([null, null, null, null]));
  assert.deepEqual(amounts[6], [0, 0, 0, 0]);
  assert.deepEqual(amounts[7].slice(0, 3), [20, 1.2, 0.4]);
  assert.equal(amounts[7][3], 1.6);
});

test('阈值检查包含零持仓目标并返回可解释偏离明细', () => {
  const result = evaluateThresholds({
    targets: [{ symbol: 'VTI', targetRatio: 80 }, { symbol: 'BND', targetRatio: 20 }],
    positions: [{ symbol: 'VTI', marketValue: 1000 }],
    settings: { absoluteDeviation: 5, relativeDeviation: 10 }
  });
  assert.equal(result.needsRebalance, true);
  assert.deepEqual(result.triggeredThresholds.sort(), ['absoluteDeviation', 'relativeDeviation']);
  assert.deepEqual(result.details.map(item => ({
    symbol: item.symbol,
    targetRatio: item.targetRatio,
    currentRatio: item.currentRatio,
    absoluteDeviation: item.absoluteDeviation
  })), [
    { symbol: 'BND', targetRatio: 20, currentRatio: 0, absoluteDeviation: 20 },
    { symbol: 'VTI', targetRatio: 80, currentRatio: 100, absoluteDeviation: 20 }
  ]);
});

test('总市值为零和时间阈值均有明确原因', () => {
  const zero = evaluateThresholds({
    targets: [{ symbol: 'VTI', targetRatio: 100 }],
    positions: [],
    settings: { absoluteDeviation: 5 }
  });
  assert.equal(zero.needsRebalance, false);
  assert.deepEqual(zero.reasons, ['TOTAL_VALUE_ZERO']);

  const timed = evaluateThresholds({
    targets: [], positions: [], settings: { timeInterval: 30 }, lastExecutedAt: null
  });
  assert.equal(timed.needsRebalance, true);
  assert.ok(timed.triggeredThresholds.includes('timeInterval'));
  assert.ok(timed.reasons.includes('NEVER_EXECUTED'));
});

test('建议覆盖零持仓目标并按先卖后买接近目标比例', () => {
  const result = buildSuggestions({
    targets: [{ symbol: 'VTI', targetRatio: 50 }, { symbol: 'BND', targetRatio: 50 }],
    positions: [{ symbol: 'VTI', quantity: 10, latestPrice: 80, marketValue: 800 }],
    latestPrices: { BND: 20 }
  });
  assert.equal(result.suggestions.length, 2);
  assert.deepEqual(result.suggestions.map(item => item.action), ['sell', 'buy']);
  assert.deepEqual(result.suggestions.map(item => item.symbol), ['VTI', 'BND']);
  assert.equal(result.suggestions[0].quantity, 5);
  assert.equal(result.suggestions[1].quantity, 20);
  assert.ok(result.suggestions.every(item => Math.abs(item.postRebalanceRatio - 50) < 1e-9));
});

test('手续费和卖出税费会降低可买数量且不会透支资金', () => {
  const result = buildSuggestions({
    targets: [{ symbol: 'VTI', targetRatio: 50 }, { symbol: 'BND', targetRatio: 50 }],
    positions: [{ symbol: 'VTI', quantity: 10, latestPrice: 80, marketValue: 800 }],
    latestPrices: { BND: 20 },
    feeModel: { fixedFee: 1, ratioFee: 0.01, taxRate: 0.02 }
  });
  const [sell, buy] = result.suggestions;
  assert.equal(sell.estimatedFee, 5);
  assert.equal(sell.estimatedTax, 8);
  assert.ok(buy.quantity < 20);
  assert.ok(result.funding.buySpend <= result.funding.availableForBuys + 1e-9);
  assert.ok(result.warnings.includes('BUYS_LIMITED_BY_AVAILABLE_CASH'));
});

test('零市值只有显式现金预算时才产生买入建议', () => {
  const noCash = buildSuggestions({
    targets: [{ symbol: 'BND', targetRatio: 100 }], positions: [], latestPrices: { BND: 20 }
  });
  assert.deepEqual(noCash.suggestions, []);
  assert.ok(noCash.warnings.includes('TOTAL_VALUE_ZERO'));

  const funded = buildSuggestions({
    targets: [{ symbol: 'BND', targetRatio: 100 }], positions: [], latestPrices: { BND: 20 }, cashBudget: 100
  });
  assert.equal(funded.suggestions[0].action, 'buy');
  assert.equal(funded.suggestions[0].quantity, 5);
});

test('任一持仓缺价时不给出偏离与建议依据，只保留时间间隔阈值', () => {
  const result = evaluateThresholds({
    targets: [{ symbol: 'VTI', targetRatio: 50 }, { symbol: 'BND', targetRatio: 50 }],
    positions: [{ symbol: 'VTI', marketValue: 1000 }, { symbol: 'BND', marketValue: null }],
    settings: { absoluteDeviation: 5, relativeDeviation: 10, timeInterval: 30 }
  });
  assert.deepEqual(result.triggeredThresholds, ['timeInterval']);
  assert.equal(result.totalValue, null);
  assert.deepEqual(result.reasons, ['MISSING_MARKET_PRICE', 'NEVER_EXECUTED']);
  for (const detail of result.details) {
    assert.deepEqual(
      [detail.currentRatio, detail.absoluteDeviation, detail.relativeDeviation, detail.triggeredThresholds],
      [null, null, null, []], detail.symbol
    );
  }
});

test('同一标的有两个币种的持仓时不相互覆盖：偏离缺失、建议拒绝生成', () => {
  const positions = [
    { symbol: 'VTI', currency: 'USD', quantity: 10, latestPrice: 80, marketValue: 800 },
    { symbol: 'VTI', currency: 'CAD', quantity: 1, latestPrice: 80, marketValue: 80 }
  ];
  const result = evaluateThresholds({
    targets: [{ symbol: 'VTI', targetRatio: 100 }], positions, settings: { absoluteDeviation: 5 }
  });
  assert.equal(result.needsRebalance, false);
  assert.deepEqual(result.reasons, ['SYMBOL_CURRENCY_CONFLICT']);
  assert.equal(result.details[0].currentRatio, null);
  assert.throws(
    () => buildSuggestions({ targets: [{ symbol: 'VTI', targetRatio: 100 }], positions, latestPrices: {} }),
    { code: 'SYMBOL_CURRENCY_CONFLICT' }
  );
});
