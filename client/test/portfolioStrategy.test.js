// #260：策略设置页纯函数（固定四类、合计、校验、载荷转换、可选项）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildClassRows,
  buildStrategyDraft,
  availableAssetOptions,
  rowsTotal,
  formatTotal,
  validateStrategyDraft,
  buildStrategyPayload,
  STRATEGY_LEVEL,
} from '../src/utils/portfolioStrategy.js';

const baseDraft = () => ({
  activeLevel: STRATEGY_LEVEL.ASSET_CLASS,
  classRows: buildClassRows({
    assetClassTargets: [
      { symbol: 'equity', targetRatio: 70 },
      { symbol: 'bond', targetRatio: 30 },
    ],
  }),
  assetRows: [],
  rules: {
    absolute: { enabled: true, value: '5' },
    relative: { enabled: false, value: '10' },
    interval: { enabled: true, value: '60' },
  },
});

test('大类固定四项，未配置项显示 0%', () => {
  const rows = buildClassRows({ assetClassTargets: [{ symbol: 'equity', targetRatio: 70 }] });
  assert.deepEqual(rows.map(row => [row.symbol, row.label, row.targetRatio]), [
    ['equity', '股票类', '70'],
    ['bond', '债券类', '0'],
    ['gold', '黄金类', '0'],
    ['cash', '现金', '0'],
  ]);
});

test('buildStrategyDraft：保留显式 null 与两组草稿；未保存过策略默认大类生效', () => {
  const off = buildStrategyDraft({
    activeLevel: null,
    assetClassTargets: [{ symbol: 'equity', targetRatio: 40 }],
    assetTargets: [{ symbol: 'vti', targetRatio: 100 }],
    rules: { absolute: { enabled: false, value: 6 }, relative: { enabled: true, value: 12 }, interval: { enabled: false, value: 45 } },
  });
  assert.equal(off.activeLevel, null);
  assert.equal(off.classRows[0].targetRatio, '40');
  assert.deepEqual(off.assetRows, [{ symbol: 'VTI', targetRatio: '100' }]);
  assert.deepEqual(off.rules, {
    absolute: { enabled: false, value: '6' },
    relative: { enabled: true, value: '12' },
    interval: { enabled: false, value: '45' },
  });

  const fresh = buildStrategyDraft({});
  assert.equal(fresh.activeLevel, 'asset_class');
  assert.equal(fresh.classRows.length, 4);
  assert.equal(rowsTotal(fresh.classRows), 0);
});

test('生效组非空合计必须 100%：100% 通过，99% 拒绝，全 0% 视为未设置', () => {
  const ok = baseDraft();
  assert.equal(validateStrategyDraft(ok), '');
  assert.equal(formatTotal(ok.classRows), '100.00%');

  const bad = baseDraft();
  bad.classRows[0].targetRatio = '69';
  assert.match(validateStrategyDraft(bad), /100%/);

  const allZero = baseDraft();
  for (const row of allZero.classRows) row.targetRatio = '0';
  assert.equal(validateStrategyDraft(allZero), '');
  assert.equal(formatTotal(allZero.classRows), '0.00%');
});

test('未生效组的合计不阻断保存；生效组按当前层级校验', () => {
  const draft = baseDraft();
  draft.assetRows = [{ symbol: 'VTI', targetRatio: '50' }, { symbol: 'BND', targetRatio: '20' }];
  assert.equal(validateStrategyDraft(draft), '');

  draft.activeLevel = STRATEGY_LEVEL.ASSET;
  assert.match(validateStrategyDraft(draft), /100%/);

  draft.assetRows[1].targetRatio = '50';
  assert.equal(validateStrategyDraft(draft), '');
  // 大类组保留原值，仍为 100%
  assert.equal(rowsTotal(draft.classRows), 100);
});

test('两类都关闭时允许保存，草稿值仍保留', () => {
  const draft = baseDraft();
  draft.activeLevel = null;
  draft.classRows[0].targetRatio = '30';
  assert.equal(validateStrategyDraft(draft), '');
  const payload = buildStrategyPayload(draft);
  assert.equal(payload.activeLevel, null);
  assert.equal(payload.assetClassTargets[0].targetRatio, 30);
});

test('规则校验：区间、天数整数与数值格式', () => {
  const draft = baseDraft();
  draft.rules.interval.value = '0';
  assert.match(validateStrategyDraft(draft), /不小于 1/);
  draft.rules.interval.value = '1.5';
  assert.match(validateStrategyDraft(draft), /整数/);
  draft.rules.interval.value = '60';
  draft.rules.relative.value = '101';
  assert.match(validateStrategyDraft(draft), /0～100/);
  draft.rules.relative.value = '';
  assert.match(validateStrategyDraft(draft), /数字/);
});

test('单项资产重复 / 非法比例被拒绝；可选项排除已添加项并包含现金', () => {
  const draft = baseDraft();
  draft.activeLevel = STRATEGY_LEVEL.ASSET;
  draft.assetRows = [
    { symbol: 'VTI', targetRatio: '50' },
    { symbol: 'vti', targetRatio: '50' },
  ];
  assert.match(validateStrategyDraft(draft), /不能重复/);

  draft.assetRows = [{ symbol: 'VTI', targetRatio: '150' }];
  assert.match(validateStrategyDraft(draft), /0 到 100/);

  const options = availableAssetOptions(
    [{ symbol: 'VTI', name: 'Vanguard Total Stock Market ETF' }, { symbol: 'BND', name: 'Bond ETF' }],
    [{ symbol: 'VTI', targetRatio: '50' }]
  );
  assert.deepEqual(options, [
    { value: 'BND', label: 'BND · Bond ETF' },
    { value: 'CASH', label: '现金' },
  ]);
});

test('buildStrategyPayload：规范化符号、数字与两组草稿', () => {
  const draft = baseDraft();
  draft.activeLevel = STRATEGY_LEVEL.ASSET;
  draft.assetRows = [{ symbol: ' vti ', targetRatio: '60' }, { symbol: 'CASH', targetRatio: '40' }];
  draft.rules.absolute = { enabled: false, value: '6' };
  const payload = buildStrategyPayload(draft);
  assert.deepEqual(payload, {
    activeLevel: 'asset',
    assetClassTargets: [
      { symbol: 'equity', targetRatio: 70 },
      { symbol: 'bond', targetRatio: 30 },
      { symbol: 'gold', targetRatio: 0 },
      { symbol: 'cash', targetRatio: 0 },
    ],
    assetTargets: [{ symbol: 'VTI', targetRatio: 60 }, { symbol: 'CASH', targetRatio: 40 }],
    rules: {
      absolute: { enabled: false, value: 6 },
      relative: { enabled: false, value: 10 },
      interval: { enabled: true, value: 60 },
    },
  });
});
