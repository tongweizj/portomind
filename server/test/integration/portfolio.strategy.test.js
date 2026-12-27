// #260：组合资料与策略设置。
// 纯函数 + HTTP 协议层（stub Portfolio 持久层）验证默认值、校验、原子保存与编辑基础资料不覆盖策略。
// 真实 MongoDB 持久化回读见 portfolioStrategy.realdb.test.js。

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.LOG_DIR = '/tmp/portomind-portfolio-strategy-test-logs';

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const Portfolio = require('@portomind/shared/models/portfolio');
const {
  formatPortfolioStrategy,
  readRules,
  updateStrategy: serviceUpdateStrategy
} = require('@portomind/shared/services/portfolio/strategy');
const { evaluateThresholds } = require('@portomind/shared/services/rebalance/thresholdChecker');

// ───────────────────────── 模型默认值与纯函数 ─────────────────────────

test('新组合默认：绝对偏离 5pp 开启、相对偏离 10% 关闭、定期复查 60 天开启', () => {
  const doc = new Portfolio({ name: '默认策略组合' });
  assert.deepEqual({
    absolute: [doc.rebalanceSettings.absoluteDeviationEnabled, doc.rebalanceSettings.absoluteDeviation],
    relative: [doc.rebalanceSettings.relativeDeviationEnabled, doc.rebalanceSettings.relativeDeviation],
    interval: [doc.rebalanceSettings.timeIntervalEnabled, doc.rebalanceSettings.timeInterval]
  }, {
    absolute: [true, 5],
    relative: [false, 10],
    interval: [true, 60]
  });
});

test('formatPortfolioStrategy：空目标默认展示大类组；旧目标推导生效组；已保存策略保留两组草稿', () => {
  const empty = formatPortfolioStrategy({ targets: [], rebalanceSettings: {} });
  assert.equal(empty.activeLevel, 'asset_class');
  assert.deepEqual(empty.targets, []);
  assert.deepEqual(empty.rules, {
    absolute: { enabled: true, value: 5 },
    relative: { enabled: false, value: 10 },
    interval: { enabled: true, value: 60 }
  });

  const legacy = formatPortfolioStrategy({
    targets: [{ symbol: 'vti', targetRatio: 60, level: 'asset' }, { symbol: 'bnd.to', targetRatio: 40, level: 'asset' }],
    rebalanceSettings: { absoluteDeviation: 5, relativeDeviation: 10, timeInterval: 60 }
  });
  assert.equal(legacy.activeLevel, 'asset');
  assert.deepEqual(legacy.assetTargets, [
    { symbol: 'VTI', targetRatio: 60 }, { symbol: 'BND.TO', targetRatio: 40 }
  ]);
  // 存量文档没有 enabled 字段时沿用旧口径
  assert.equal(legacy.rules.relative.enabled, true);

  const saved = formatPortfolioStrategy({
    targets: [{ symbol: 'equity', targetRatio: 70, level: 'asset_class' }, { symbol: 'bond', targetRatio: 30, level: 'asset_class' }],
    strategy: {
      activeLevel: 'asset_class',
      assetClassTargets: [
        { symbol: 'equity', targetRatio: 70 }, { symbol: 'bond', targetRatio: 30 },
        { symbol: 'gold', targetRatio: 0 }, { symbol: 'cash', targetRatio: 0 }
      ],
      assetTargets: [{ symbol: 'VTI', targetRatio: 50 }, { symbol: 'BND', targetRatio: 50 }]
    },
    rebalanceSettings: {
      absoluteDeviation: 5, absoluteDeviationEnabled: true,
      relativeDeviation: 10, relativeDeviationEnabled: false,
      timeInterval: 60, timeIntervalEnabled: true
    }
  });
  assert.equal(saved.activeLevel, 'asset_class');
  assert.equal(saved.assetClassTargets.length, 4);
  assert.deepEqual(saved.assetTargets, [{ symbol: 'VTI', targetRatio: 50 }, { symbol: 'BND', targetRatio: 50 }]);
  assert.deepEqual(saved.targets, [
    { symbol: 'equity', targetRatio: 70, level: 'asset_class' },
    { symbol: 'bond', targetRatio: 30, level: 'asset_class' }
  ]);
  assert.equal(saved.rules.relative.enabled, false);
});

test('readRules：显式关闭的禁用项不影响旧规则取值', () => {
  const rules = readRules({ absoluteDeviation: 5, absoluteDeviationEnabled: false, relativeDeviation: 10, relativeDeviationEnabled: true, timeInterval: 30, timeIntervalEnabled: false });
  assert.deepEqual(rules, {
    absolute: { enabled: false, value: 5 },
    relative: { enabled: true, value: 10 },
    interval: { enabled: false, value: 30 }
  });
});

test('禁用项不触发；全部关闭时也不产生阈值命中', () => {
  const positions = [
    { symbol: 'VTI', marketValue: 8000 },
    { symbol: 'BND', marketValue: 2000 }
  ];
  const targets = [{ symbol: 'VTI', targetRatio: 50 }, { symbol: 'BND', targetRatio: 50 }];
  const disabled = evaluateThresholds({
    targets, positions,
    settings: {
      absoluteDeviation: 5, absoluteDeviationEnabled: false,
      relativeDeviation: 10, relativeDeviationEnabled: false,
      timeInterval: 60, timeIntervalEnabled: false
    },
    lastExecutedAt: null
  });
  assert.equal(disabled.needsRebalance, false);
  assert.deepEqual(disabled.triggeredThresholds, []);

  const onlyRelative = evaluateThresholds({
    targets, positions,
    settings: {
      absoluteDeviation: 5, absoluteDeviationEnabled: false,
      relativeDeviation: 10, relativeDeviationEnabled: true,
      timeInterval: 60, timeIntervalEnabled: false
    },
    lastExecutedAt: null
  });
  assert.deepEqual(onlyRelative.triggeredThresholds, ['relativeDeviation']);
});

// ───────────────────────── HTTP 协议层（stub 持久层） ─────────────────────────

const store = new Map();
let server;
let baseUrl;

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function setPath(target, path, value) {
  const parts = path.split('.');
  let cursor = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!cursor[parts[i]] || typeof cursor[parts[i]] !== 'object') cursor[parts[i]] = {};
    cursor = cursor[parts[i]];
  }
  cursor[parts.at(-1)] = clone(value);
}

function dual(value) {
  return { then: (resolve, reject) => Promise.resolve(value).then(resolve, reject), lean: async () => value };
}

Portfolio.prototype.save = async function save() {
  const doc = this.toObject();
  store.set(String(doc._id), clone(doc));
  return doc;
};
Portfolio.findById = id => {
  const found = store.get(String(id)) || null;
  return dual(found);
};
Portfolio.findByIdAndUpdate = (id, update, options = {}) => {
  const current = store.get(String(id));
  if (!current) return dual(null);
  if (update && typeof update === 'object' && update.$set) {
    for (const [path, value] of Object.entries(update.$set)) setPath(current, path, value);
  } else if (update && typeof update === 'object') {
    Object.assign(current, clone(update));
  }
  store.set(String(id), current);
  return dual(options.returnDocument === 'after' ? current : current);
};

test.before(async () => {
  installAdminSession();
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  uninstallSessionStub();
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
});

async function call(method, pathname, body) {
  const headers = { cookie: authHeaders().cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${pathname}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

async function createPortfolio(overrides = {}) {
  const response = await call('POST', '/api/portfolios', {
    name: '策略测试组合', type: '稳健', currency: 'CAD', description: '', ...overrides
  });
  assert.equal(response.status, 201);
  return String(response.body.data._id);
}

test('仅填基础资料可创建组合；策略读取返回默认值与未设置目标', async () => {
  const id = await createPortfolio({ name: '新组合' });
  const strategy = await call('GET', `/api/portfolios/${id}/strategy`);
  assert.equal(strategy.status, 200);
  assert.equal(strategy.body.data.activeLevel, 'asset_class');
  assert.deepEqual(strategy.body.data.targets, []);
  assert.deepEqual(strategy.body.data.rules, {
    absolute: { enabled: true, value: 5 },
    relative: { enabled: false, value: 10 },
    interval: { enabled: true, value: 60 }
  });
});

test('策略保存：大类 70/20/10 生效保存并可回读；两组草稿互不覆盖；编辑基础资料后策略保留', async () => {
  const id = await createPortfolio();
  const saved = await call('PUT', `/api/portfolios/${id}/strategy`, {
    activeLevel: 'asset_class',
    assetClassTargets: [
      { symbol: 'equity', targetRatio: 70 }, { symbol: 'bond', targetRatio: 20 },
      { symbol: 'gold', targetRatio: 10 }, { symbol: 'cash', targetRatio: 0 }
    ],
    assetTargets: [{ symbol: 'VTI', targetRatio: 60 }, { symbol: 'BND', targetRatio: 40 }],
    rules: {
      absolute: { enabled: false, value: 7 },
      relative: { enabled: true, value: 15 },
      interval: { enabled: true, value: 45 }
    }
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.data.activeLevel, 'asset_class');
  assert.deepEqual(saved.body.data.targets, [
    { symbol: 'equity', targetRatio: 70, level: 'asset_class' },
    { symbol: 'bond', targetRatio: 20, level: 'asset_class' },
    { symbol: 'gold', targetRatio: 10, level: 'asset_class' }
  ]);
  assert.deepEqual(saved.body.data.assetTargets, [
    { symbol: 'VTI', targetRatio: 60 }, { symbol: 'BND', targetRatio: 40 }
  ]);
  assert.deepEqual(saved.body.data.rules, {
    absolute: { enabled: false, value: 7 },
    relative: { enabled: true, value: 15 },
    interval: { enabled: true, value: 45 }
  });

  // 切换到单项资产生效：大类草稿保留，生效目标改按单项资产
  const switched = await call('PUT', `/api/portfolios/${id}/strategy`, {
    activeLevel: 'asset',
    assetClassTargets: saved.body.data.assetClassTargets,
    assetTargets: saved.body.data.assetTargets,
    rules: saved.body.data.rules
  });
  assert.equal(switched.status, 200);
  assert.equal(switched.body.data.activeLevel, 'asset');
  assert.equal(switched.body.data.assetClassTargets[0].targetRatio, 70);
  assert.deepEqual(switched.body.data.targets, [
    { symbol: 'VTI', targetRatio: 60, level: 'asset' },
    { symbol: 'BND', targetRatio: 40, level: 'asset' }
  ]);

  // 编辑基础资料（即使夹带 targets / strategy 也忽略）
  const edited = await call('PUT', `/api/portfolios/${id}`, {
    name: '改名后的组合', description: '新描述', type: '长期', currency: 'USD', archived: true,
    targets: [], strategy: { activeLevel: null }
  });
  assert.equal(edited.status, 200);
  const afterEdit = await call('GET', `/api/portfolios/${id}/strategy`);
  assert.equal(afterEdit.body.data.activeLevel, 'asset');
  assert.deepEqual(afterEdit.body.data.targets, [
    { symbol: 'VTI', targetRatio: 60, level: 'asset' },
    { symbol: 'BND', targetRatio: 40, level: 'asset' }
  ]);
  const portfolio = await call('GET', `/api/portfolios/${id}`);
  assert.equal(portfolio.body.data.name, '改名后的组合');
  assert.equal(portfolio.body.data.type, '长期');
  assert.equal(portfolio.body.data.currency, 'USD');
  assert.equal(portfolio.body.data.archived, true);
  assert.deepEqual(portfolio.body.data.targets, [
    { symbol: 'VTI', targetRatio: 60, level: 'asset' },
    { symbol: 'BND', targetRatio: 40, level: 'asset' }
  ]);
  assert.equal(portfolio.body.data.rebalanceSettings.absoluteDeviationEnabled, false);
});

test('生效目标非空合计 99% 被拒绝，保存前原策略不变', async () => {
  const id = await createPortfolio();
  const initial = await call('PUT', `/api/portfolios/${id}/strategy`, {
    activeLevel: 'asset_class',
    assetClassTargets: [
      { symbol: 'equity', targetRatio: 70 }, { symbol: 'bond', targetRatio: 30 },
      { symbol: 'gold', targetRatio: 0 }, { symbol: 'cash', targetRatio: 0 }
    ],
    assetTargets: [],
    rules: { absolute: { enabled: true, value: 5 }, relative: { enabled: false, value: 10 }, interval: { enabled: true, value: 60 } }
  });
  assert.equal(initial.status, 200);

  const rejected = await call('PUT', `/api/portfolios/${id}/strategy`, {
    activeLevel: 'asset_class',
    assetClassTargets: [
      { symbol: 'equity', targetRatio: 99 }, { symbol: 'bond', targetRatio: 0 },
      { symbol: 'gold', targetRatio: 0 }, { symbol: 'cash', targetRatio: 0 }
    ],
    assetTargets: [],
    rules: { absolute: { enabled: true, value: 1 }, relative: { enabled: false, value: 10 }, interval: { enabled: true, value: 60 } }
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.success, false);
  assert.match(rejected.body.message, /100/);

  const current = await call('GET', `/api/portfolios/${id}/strategy`);
  assert.deepEqual(current.body.data.targets, [
    { symbol: 'equity', targetRatio: 70, level: 'asset_class' },
    { symbol: 'bond', targetRatio: 30, level: 'asset_class' }
  ]);
  assert.equal(current.body.data.rules.absolute.value, 5, '失败保存不应改动触发条件');
});

test('大类全 0% 按未设置保存；关闭后草稿仍保留；规则可独立开关', async () => {
  const id = await createPortfolio();
  const zeroed = await call('PUT', `/api/portfolios/${id}/strategy`, {
    activeLevel: 'asset_class',
    assetClassTargets: [
      { symbol: 'equity', targetRatio: 0 }, { symbol: 'bond', targetRatio: 0 },
      { symbol: 'gold', targetRatio: 0 }, { symbol: 'cash', targetRatio: 0 }
    ],
    assetTargets: [{ symbol: 'VTI', targetRatio: 50 }, { symbol: 'BND', targetRatio: 50 }],
    rules: {
      absolute: { enabled: false, value: 5 },
      relative: { enabled: false, value: 10 },
      interval: { enabled: false, value: 60 }
    }
  });
  assert.equal(zeroed.status, 200);
  assert.deepEqual(zeroed.body.data.targets, []);
  assert.equal(zeroed.body.data.activeLevel, 'asset_class');
  assert.equal(zeroed.body.data.assetClassTargets.length, 4);
  assert.deepEqual(zeroed.body.data.assetTargets, [{ symbol: 'VTI', targetRatio: 50 }, { symbol: 'BND', targetRatio: 50 }]);
  assert.deepEqual(zeroed.body.data.rules, {
    absolute: { enabled: false, value: 5 },
    relative: { enabled: false, value: 10 },
    interval: { enabled: false, value: 60 }
  });

  const bothOff = await call('PUT', `/api/portfolios/${id}/strategy`, {
    activeLevel: null,
    assetClassTargets: zeroed.body.data.assetClassTargets,
    assetTargets: zeroed.body.data.assetTargets,
    rules: zeroed.body.data.rules
  });
  assert.equal(bothOff.status, 200);
  assert.equal(bothOff.body.data.activeLevel, null);
  assert.deepEqual(bothOff.body.data.targets, []);
  assert.equal(bothOff.body.data.assetTargets[0].targetRatio, 50);
});

test('策略 API：非法大类 / 混合层级 / 重复单项资产返回 400', async () => {
  const id = await createPortfolio();
  const badClass = await call('PUT', `/api/portfolios/${id}/strategy`, {
    activeLevel: 'asset_class',
    assetClassTargets: [{ symbol: 'realestate', targetRatio: 100 }],
    assetTargets: [],
    rules: { absolute: { enabled: true, value: 5 }, relative: { enabled: false, value: 10 }, interval: { enabled: true, value: 60 } }
  });
  assert.equal(badClass.status, 400);

  const duplicate = await call('PUT', `/api/portfolios/${id}/strategy`, {
    activeLevel: 'asset',
    assetClassTargets: [],
    assetTargets: [{ symbol: 'VTI', targetRatio: 50 }, { symbol: 'vti', targetRatio: 50 }],
    rules: { absolute: { enabled: true, value: 5 }, relative: { enabled: false, value: 10 }, interval: { enabled: true, value: 60 } }
  });
  assert.equal(duplicate.status, 400);

  const badInterval = await call('PUT', `/api/portfolios/${id}/strategy`, {
    activeLevel: 'asset',
    assetClassTargets: [],
    assetTargets: [{ symbol: 'VTI', targetRatio: 100 }],
    rules: { absolute: { enabled: true, value: 5 }, relative: { enabled: false, value: 10 }, interval: { enabled: true, value: 0 } }
  });
  assert.equal(badInterval.status, 400);
});

test('服务层 updateStrategy：不存在的组合返回 404，缺失组合由协议层归一', async () => {
  const missingId = '64b0000000000000000009ff';
  const result = await call('GET', `/api/portfolios/${missingId}/strategy`);
  assert.equal(result.status, 404);
  const update = await call('PUT', `/api/portfolios/${missingId}/strategy`, {
    activeLevel: null, assetClassTargets: [], assetTargets: [],
    rules: { absolute: { enabled: true, value: 5 }, relative: { enabled: false, value: 10 }, interval: { enabled: true, value: 60 } }
  });
  assert.equal(update.status, 404);
  await assert.rejects(
    () => serviceUpdateStrategy(missingId, { activeLevel: null }),
    error => error.status === 404 && error.code === 'PORTFOLIO_NOT_FOUND'
  );
});
