// #260：策略保存的真实 MongoDB 持久化回读（库名必须以 _test 结尾）。
// 验证 Mongoose 更新路径、默认值落库、一次性 $set 写入与编辑基础资料不触碰策略。

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.LOG_DIR = '/tmp/portomind-portfolio-strategy-realdb-logs';

const { resolveTestDbUri } = require('../helpers/realDbConfig.cjs');
const Portfolio = require('@portomind/shared/models/portfolio');
const { getStrategy, updateStrategy } = require('@portomind/shared/services/portfolio/strategy');

const createdIds = [];

async function createDoc(overrides = {}) {
  const doc = await new Portfolio({ name: '策略持久化组合', type: '稳健', currency: 'CAD', ...overrides }).save();
  createdIds.push(doc._id);
  return doc;
}

test.before(async () => {
  await mongoose.connect(resolveTestDbUri(), { serverSelectionTimeoutMS: 8000 });
});

test.after(async () => {
  if (createdIds.length > 0) await Portfolio.deleteMany({ _id: { $in: createdIds } });
  await mongoose.disconnect();
});

test('真实库：新组合默认触发条件落库并按规则读回', async () => {
  const doc = await createDoc();
  const raw = await Portfolio.findById(doc._id).lean();
  assert.equal(raw.rebalanceSettings.absoluteDeviation, 5);
  assert.equal(raw.rebalanceSettings.absoluteDeviationEnabled, true);
  assert.equal(raw.rebalanceSettings.relativeDeviation, 10);
  assert.equal(raw.rebalanceSettings.relativeDeviationEnabled, false);
  assert.equal(raw.rebalanceSettings.timeInterval, 60);
  assert.equal(raw.rebalanceSettings.timeIntervalEnabled, true);

  const strategy = await getStrategy(String(doc._id));
  assert.equal(strategy.activeLevel, 'asset_class');
  assert.deepEqual(strategy.targets, []);
  assert.deepEqual(strategy.rules, {
    absolute: { enabled: true, value: 5 },
    relative: { enabled: false, value: 10 },
    interval: { enabled: true, value: 60 }
  });
});

test('真实库：策略保存回读、切换生效组保留草稿、全 0% 大类落为空目标', async () => {
  const doc = await createDoc();
  const id = String(doc._id);

  const saved = await updateStrategy(id, {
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
  assert.equal(saved.activeLevel, 'asset_class');
  assert.deepEqual(saved.targets, [
    { symbol: 'equity', targetRatio: 70, level: 'asset_class' },
    { symbol: 'bond', targetRatio: 20, level: 'asset_class' },
    { symbol: 'gold', targetRatio: 10, level: 'asset_class' }
  ]);

  const raw = await Portfolio.findById(id).lean();
  assert.deepEqual(raw.targets.map(({ symbol, targetRatio, level }) => ({ symbol, targetRatio, level })), [
    { symbol: 'equity', targetRatio: 70, level: 'asset_class' },
    { symbol: 'bond', targetRatio: 20, level: 'asset_class' },
    { symbol: 'gold', targetRatio: 10, level: 'asset_class' }
  ]);
  assert.equal(raw.strategy.activeLevel, 'asset_class');
  assert.deepEqual(raw.strategy.assetTargets.map(({ symbol, targetRatio }) => ({ symbol, targetRatio })), [
    { symbol: 'VTI', targetRatio: 60 }, { symbol: 'BND', targetRatio: 40 }
  ]);
  assert.equal(raw.rebalanceSettings.absoluteDeviationEnabled, false);
  assert.equal(raw.rebalanceSettings.absoluteDeviation, 7);
  assert.equal(raw.rebalanceSettings.relativeDeviationEnabled, true);
  assert.equal(raw.rebalanceSettings.relativeDeviation, 15);
  assert.equal(raw.rebalanceSettings.timeInterval, 45);

  // 直接修改基础资料：策略、目标、触发条件保持
  await Portfolio.findByIdAndUpdate(id, { name: '改名后的组合', description: '说明' }, { runValidators: true });
  const afterEdit = await getStrategy(id);
  assert.equal(afterEdit.activeLevel, 'asset_class');
  assert.deepEqual(afterEdit.targets, saved.targets);
  assert.deepEqual(afterEdit.rules, saved.rules);
  assert.deepEqual(afterEdit.assetTargets, [{ symbol: 'VTI', targetRatio: 60 }, { symbol: 'BND', targetRatio: 40 }]);

  // 99% 被拒绝：数据库内容不变
  await assert.rejects(
    () => updateStrategy(id, {
      activeLevel: 'asset_class',
      assetClassTargets: [{ symbol: 'equity', targetRatio: 99 }],
      assetTargets: [],
      rules: saved.rules
    }),
    error => error.status === 400 && error.code === 'INVALID_PORTFOLIO_TARGETS'
  );
  const afterReject = await getStrategy(id);
  assert.deepEqual(afterReject.targets, saved.targets);
  assert.deepEqual(afterReject.assetClassTargets, saved.assetClassTargets);

  // 大类全 0% 按未设置保存，草稿仍保留
  const zero = await updateStrategy(id, {
    activeLevel: 'asset_class',
    assetClassTargets: [
      { symbol: 'equity', targetRatio: 0 }, { symbol: 'bond', targetRatio: 0 },
      { symbol: 'gold', targetRatio: 0 }, { symbol: 'cash', targetRatio: 0 }
    ],
    assetTargets: saved.assetTargets,
    rules: saved.rules
  });
  assert.deepEqual(zero.targets, []);
  assert.equal(zero.activeLevel, 'asset_class');
  assert.equal(zero.assetClassTargets.length, 4);
  assert.deepEqual(zero.assetTargets, saved.assetTargets);
  const rawZero = await Portfolio.findById(id).lean();
  assert.deepEqual(rawZero.targets, []);

  // 两组都关闭（activeLevel=null）能落库并回读
  const off = await updateStrategy(id, {
    activeLevel: null,
    assetClassTargets: zero.assetClassTargets,
    assetTargets: zero.assetTargets,
    rules: zero.rules
  });
  assert.equal(off.activeLevel, null);
  assert.deepEqual(off.targets, []);
});
