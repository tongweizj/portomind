// #262：操作建议 · 检查记录纯函数（快照计算、缺项、阈值边界、大类未分类归现金类、复查固定读数）。
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildCheckSnapshot,
  reviewPlaceholder,
} = require('@portomind/shared/services/portfolio/checkRecords');
const { formatPortfolioStrategy } = require('@portomind/shared/services/portfolio/strategy');

const portfolioCad = { name: '测试组合', currency: 'CAD' };

function classStrategy({ targets, rules } = {}) {
  return formatPortfolioStrategy({
    targets: targets ?? [
      { symbol: 'equity', targetRatio: 70, level: 'asset_class' },
      { symbol: 'bond', targetRatio: 20, level: 'asset_class' },
      { symbol: 'cash', targetRatio: 10, level: 'asset_class' }
    ],
    strategy: {
      activeLevel: 'asset_class',
      assetClassTargets: targets ?? [
        { symbol: 'equity', targetRatio: 70 }, { symbol: 'bond', targetRatio: 20 }, { symbol: 'cash', targetRatio: 10 }
      ],
      assetTargets: []
    },
    rebalanceSettings: {
      absoluteDeviation: rules?.absolute?.value ?? 5,
      absoluteDeviationEnabled: rules?.absolute?.enabled ?? true,
      relativeDeviation: rules?.relative?.value ?? 10,
      relativeDeviationEnabled: rules?.relative?.enabled ?? false,
      timeInterval: rules?.interval?.value ?? 60,
      timeIntervalEnabled: rules?.interval?.enabled ?? true
    }
  });
}

const assetMeta = {
  VTI: { symbol: 'VTI', name: 'Vanguard Total Stock Market ETF', market: 'US', assetClass: 'equity', currency: 'USD' },
  BND: { symbol: 'BND', name: 'Bond ETF', market: 'CA', assetClass: 'bond', currency: 'CAD' },
  GLD: { symbol: 'GLD', name: 'Gold ETF', market: 'US', assetClass: 'gold', currency: 'USD' },
  MYSTERY: { symbol: 'MYSTERY', name: '未分类资产', market: 'US', assetClass: null, currency: 'USD' },
};

const fx = {
  USD: { currency: 'USD', rateToCny: 7 },
  CAD: { currency: 'CAD', rateToCny: 5 },
};

test('大类模式：按组合默认币种折算持仓与现金，未分类持仓与现金一并进入现金类', () => {
  const snapshot = buildCheckSnapshot({
    portfolio: portfolioCad,
    strategy: classStrategy(),
    holdings: [
      { symbol: 'VTI', currency: 'USD', marketValue: 1000 },   // 7000 CNY → 1400 CAD
      { symbol: 'BND', currency: 'CAD', marketValue: 600 },    // 600 CAD
      { symbol: 'MYSTERY', currency: 'USD', marketValue: 500 } // 3500 CNY → 700 CAD，归现金类
    ],
    cash: [{ currency: 'CAD', balance: 100 }],
    fxQuotes: fx,
    assetMeta,
    timeZone: 'America/Toronto',
    checkedAt: new Date('2026-12-27T19:35:00Z')
  });
  // 总计 1400 + 600 + 700 + 100 = 2800 CAD；equity 50%，bond 21.4286%，cash 28.5714%
  assert.equal(snapshot.currency, 'CAD');
  assert.equal(snapshot.level, 'asset_class');
  assert.equal(snapshot.total, 2800);
  assert.equal(snapshot.missing.length, 0);
  assert.deepEqual(snapshot.rows.map(row => [row.symbol, row.name, row.target, row.actual]), [
    ['equity', '股票类', 70, 50],
    ['bond', '债券类', 20, 21.4286],
    ['cash', '现金', 10, 28.5714]
  ]);
  assert.equal(snapshot.rows[0].delta, -20);
  assert.equal(snapshot.rows[2].delta, 18.5714);
  assert.equal(snapshot.rows[0].relative, 28.5714);
  assert.deepEqual(snapshot.rows.map(row => row.hits), [['absolute'], [], ['absolute']]);
  assert.equal(snapshot.triggers.length, 2);
  assert.equal(snapshot.triggers[0].cause, '股票类 低配 20.0 个百分点，超过 5 个百分点');
  assert.equal(snapshot.verdict, '存在超阈项目');
  assert.equal(snapshot.checkedAt, '2026-12-27T19:35:00.000Z');
  assert.equal(snapshot.timeZone, 'America/Toronto');
  assert.deepEqual(snapshot.review, { label: '每 60 天', note: '定期复查已开启' });
});

test('阈值边界：等于阈值不命中，严格超过才命中；目标 0% 跳过相对偏离', () => {
  const strategy = formatPortfolioStrategy({
    targets: [{ symbol: 'VTI', targetRatio: 50, level: 'asset' }, { symbol: 'BND', targetRatio: 50, level: 'asset' }],
    strategy: { activeLevel: 'asset', assetClassTargets: [], assetTargets: [{ symbol: 'VTI', targetRatio: 50 }, { symbol: 'BND', targetRatio: 50 }] },
    rebalanceSettings: {
      absoluteDeviation: 5, absoluteDeviationEnabled: true,
      relativeDeviation: 10, relativeDeviationEnabled: false,
      timeInterval: 60, timeIntervalEnabled: true
    }
  });
  const equal = buildCheckSnapshot({
    portfolio: portfolioCad, strategy,
    holdings: [
      { symbol: 'VTI', currency: 'CAD', marketValue: 450 },
      { symbol: 'BND', currency: 'CAD', marketValue: 550 }
    ],
    assetMeta: { VTI: assetMeta.VTI, BND: assetMeta.BND }, fxQuotes: {}
  });
  assert.equal(equal.rows[0].delta, -5);
  assert.deepEqual(equal.rows[0].hits, []);
  assert.equal(equal.verdict, '未超阈');

  const over = buildCheckSnapshot({
    portfolio: portfolioCad, strategy,
    holdings: [
      { symbol: 'VTI', currency: 'CAD', marketValue: 449.9 },
      { symbol: 'BND', currency: 'CAD', marketValue: 550.1 }
    ],
    assetMeta: { VTI: assetMeta.VTI, BND: assetMeta.BND }, fxQuotes: {}
  });
  assert.deepEqual(over.rows[0].hits, ['absolute']);

  const zeroTarget = formatPortfolioStrategy({
    targets: [{ symbol: 'VTI', targetRatio: 100, level: 'asset' }],
    strategy: { activeLevel: 'asset', assetClassTargets: [], assetTargets: [{ symbol: 'VTI', targetRatio: 100 }] },
    rebalanceSettings: {
      absoluteDeviation: 5, absoluteDeviationEnabled: true,
      relativeDeviation: 10, relativeDeviationEnabled: true,
      timeInterval: 60, timeIntervalEnabled: true
    }
  });
  const heldZero = buildCheckSnapshot({
    portfolio: portfolioCad, strategy: zeroTarget,
    holdings: [
      { symbol: 'VTI', currency: 'CAD', marketValue: 80 },
      { symbol: 'BND', currency: 'CAD', marketValue: 20 }
    ],
    assetMeta: { VTI: assetMeta.VTI, BND: assetMeta.BND }, fxQuotes: {}
  });
  const bnd = heldZero.rows.find(row => row.symbol === 'BND');
  assert.equal(bnd.target, 0);
  assert.equal(bnd.actual, 20);
  assert.equal(bnd.relative, null);
  assert.deepEqual(bnd.hits, ['absolute']);
  assert.ok(!heldZero.triggers.some(trigger => trigger.name === 'Bond ETF' && trigger.label === '相对偏离'));
  assert.ok(heldZero.triggers.some(trigger => trigger.name === 'Vanguard Total Stock Market ETF' && trigger.label === '相对偏离'));
});

test('禁用规则不命中；两侧都禁用时判定为未启用偏离阈值', () => {
  const strategy = classStrategy({
    rules: {
      absolute: { enabled: false, value: 5 },
      relative: { enabled: false, value: 10 },
      interval: { enabled: true, value: 60 }
    }
  });
  const snapshot = buildCheckSnapshot({
    portfolio: portfolioCad, strategy,
    holdings: [{ symbol: 'VTI', currency: 'CAD', marketValue: 1000 }],
    assetMeta, fxQuotes: {}
  });
  assert.ok(snapshot.rows.every(row => row.hits.length === 0));
  assert.equal(snapshot.triggers.length, 0);
  assert.equal(snapshot.verdict, '未启用偏离阈值');
});

test('缺价/缺汇率/缺现金：保留已知金额与缺项，实际占比与偏离为暂无法判断', () => {
  const strategy = classStrategy();
  const missingPrice = buildCheckSnapshot({
    portfolio: portfolioCad, strategy,
    holdings: [
      { symbol: 'VTI', currency: 'USD', marketValue: 1000 },
      { symbol: 'BND', currency: 'CAD', marketValue: null, knownValue: 300, missingReason: '缺少最新报价' }
    ],
    cash: [{ currency: 'CAD', balance: 100 }],
    fxQuotes: fx, assetMeta
  });
  assert.equal(missingPrice.total, 1800);
  assert.deepEqual(missingPrice.missing, ['BND（CAD）缺少最新报价']);
  assert.ok(missingPrice.rows.every(row => row.actual === null && row.delta === null && row.hits.length === 0));
  assert.equal(missingPrice.verdict, '暂无法判断');

  const missingFx = buildCheckSnapshot({
    portfolio: portfolioCad, strategy,
    holdings: [{ symbol: 'VTI', currency: 'USD', marketValue: 1000 }],
    cash: [{ currency: 'CAD', balance: 100 }],
    fxQuotes: { CAD: { rateToCny: 5 } }, assetMeta
  });
  assert.equal(missingFx.total, 100);
  assert.ok(missingFx.missing.includes('USD 缺少 USD → CAD 参考汇率'));
  assert.equal(missingFx.verdict, '暂无法判断');

  const missingCash = buildCheckSnapshot({
    portfolio: portfolioCad, strategy,
    holdings: [],
    cash: [{ currency: 'CAD', balance: null, knownBalance: 0 }],
    fxQuotes: {}, assetMeta
  });
  assert.deepEqual(missingCash.missing, ['CAD 现金余额无法确定']);
  assert.equal(missingCash.total, 0);
  assert.equal(missingCash.verdict, '暂无法判断');
});

test('单项资产模式：目标与持仓按代码合并，显示资产名与市场；无目标时不比较但保留实际分布', () => {
  const strategy = formatPortfolioStrategy({
    targets: [{ symbol: 'VTI', targetRatio: 60, level: 'asset' }, { symbol: 'CASH', targetRatio: 40, level: 'asset' }],
    strategy: { activeLevel: 'asset', assetClassTargets: [], assetTargets: [{ symbol: 'VTI', targetRatio: 60 }, { symbol: 'CASH', targetRatio: 40 }] },
    rebalanceSettings: {
      absoluteDeviation: 5, absoluteDeviationEnabled: true,
      relativeDeviation: 10, relativeDeviationEnabled: false,
      timeInterval: 60, timeIntervalEnabled: true
    }
  });
  const snapshot = buildCheckSnapshot({
    portfolio: portfolioCad, strategy,
    holdings: [{ symbol: 'VTI', currency: 'USD', marketValue: 500 }], // 700 CAD
    cash: [{ currency: 'CAD', balance: 300 }],
    fxQuotes: fx, assetMeta
  });
  assert.deepEqual(snapshot.rows.map(row => [row.symbol, row.name, row.market, row.target, row.actual]), [
    ['VTI', 'Vanguard Total Stock Market ETF', 'US', 60, 70],
    ['CASH', '现金', null, 40, 30]
  ]);
  assert.equal(snapshot.verdict, '存在超阈项目');

  const noTargets = buildCheckSnapshot({
    portfolio: portfolioCad,
    strategy: formatPortfolioStrategy({ targets: [], rebalanceSettings: {} }),
    holdings: [{ symbol: 'VTI', currency: 'CAD', marketValue: 100 }],
    cash: [{ currency: 'CAD', balance: 100 }],
    assetMeta, fxQuotes: {}
  });
  assert.equal(noTargets.hasTargets, false);
  assert.equal(noTargets.verdict, '未设置目标配置');
  assert.ok(noTargets.rows.every(row => row.target === null && row.delta === null));
  assert.equal(noTargets.rows.find(row => row.symbol === 'equity').actual, 50);
});

test('页首定期复查固定读数：未设置目标 / 复查关闭 / 按间隔', () => {
  assert.deepEqual(reviewPlaceholder({ targets: [], rules: { interval: { enabled: true, value: 60 } } }), { label: '尚未启用', note: '请先设置目标配置' });
  assert.deepEqual(reviewPlaceholder({ targets: [{ symbol: 'equity', targetRatio: 100 }], rules: { interval: { enabled: false, value: 60 } } }), { label: '未启用', note: '定期复查条件已关闭' });
  assert.deepEqual(reviewPlaceholder({ targets: [{ symbol: 'equity', targetRatio: 100 }], rules: { interval: { enabled: true, value: 45 } } }), { label: '每 45 天', note: '定期复查已开启' });
});
