"use strict";
// #129：历史回填。幂等、可中断重跑、只补有依据的缺项、报告分类。
const { test } = require('node:test');
const assert = require('node:assert');
const { backfillMarketDays } = require('@portomind/shared/services/marketCalendarBackfill.service');
const { createMemoryStore } = require('./helpers/memoryMarketDayStore');

const NOW = new Date('2026-12-15T17:00:00Z'); // 多伦多 12:00；上海已是 2026-12-16 01:00

test('1990-12 沪市：开业前保留原因入库，开业日起无覆盖资料为缺少来源；不标交易日', async () => {
  const store = createMemoryStore();
  const report = await backfillMarketDays({
    store, now: NOW, markets: ['CN-SH'], from: '1990-12-01', to: '1990-12-31'
  });
  const sh = report.markets['CN-SH'];
  assert.equal(sh.counts.preLaunch, 18);                // 12-01..12-18
  assert.deepEqual(sh.ranges.preLaunch, [['1990-12-01', '1990-12-18']]);
  assert.equal(sh.counts.missingSource, 13);            // 12-19..12-31
  assert.deepEqual(sh.ranges.missingSource, [['1990-12-19', '1990-12-31']]);
  assert.equal(sh.counts.inserted, 0);
  assert.equal(store.rows.size, 18);
  for (const row of store.rows.values()) {
    assert.equal(row.status, 'CLOSED');
    assert.equal(row.reason, 'PRE_LAUNCH');
  }
});

test('重跑同一区间无重复；已有记录与人工修正保留', async () => {
  const store = createMemoryStore();
  store.seed({ market: 'US', date: '2025-03-03', status: 'CLOSED', reason: 'MANUAL', source: 'MANUAL', manualOverride: true });
  const args = { store, now: NOW, markets: ['US'], from: '2025-03-01', to: '2025-03-07' };
  const first = await backfillMarketDays(args);
  assert.equal(first.markets.US.counts.existing, 1);
  assert.equal(first.markets.US.counts.inserted, 6);
  const second = await backfillMarketDays(args);
  assert.equal(second.markets.US.counts.existing, 7);
  assert.equal(second.markets.US.counts.inserted, 0);
  assert.equal(store.rows.size, 7);
  const manual = store.rows.get('US|2025-03-03');
  assert.deepEqual([manual.status, manual.manualOverride], ['CLOSED', true]);
});

test('A 股沪深分别保存，状态可不同（公告只覆盖沪市）', async () => {
  const store = createMemoryStore();
  const announcements = [{ market: 'CN-SH', date: '2025-03-04', status: 'CLOSED', reason: 'ANNOUNCED_CLOSURE', sourceRef: 'fixture' }];
  await backfillMarketDays({ store, now: NOW, markets: ['CN-SH', 'CN-SZ'], from: '2025-03-04', to: '2025-03-04', announcements });
  assert.equal(store.rows.get('CN-SH|2025-03-04').status, 'CLOSED');
  assert.equal(store.rows.get('CN-SZ|2025-03-04').status, 'OPEN');
});

test('按月批写入；某批写入失败后其余批继续，重跑补齐失败区间', async () => {
  const store = createMemoryStore({ failOnInsertCall: 2 });
  const args = { store, now: NOW, markets: ['US'], from: '2025-01-01', to: '2025-03-31' };
  const first = await backfillMarketDays(args);
  const us = first.markets.US;
  assert.equal(us.counts.failed, 28);                    // 2025-02 整月
  assert.deepEqual(us.ranges.failed, [['2025-02-01', '2025-02-28']]);
  assert.equal(us.failures[0].message, 'simulated write failure');
  assert.equal(us.counts.inserted, 31 + 31);
  assert.equal(store.insertCalls, 3);
  const second = await backfillMarketDays(args);
  assert.equal(second.markets.US.counts.failed, 0);
  assert.equal(second.markets.US.counts.inserted, 28);
  assert.equal(store.rows.size, 90);
});

test('maxBatches 中断后可从剩余区间继续', async () => {
  const store = createMemoryStore();
  const args = { store, now: NOW, markets: ['US'], from: '2025-01-01', to: '2025-03-31' };
  const first = await backfillMarketDays({ ...args, maxBatches: 1 });
  assert.equal(first.interrupted, true);
  assert.equal(store.rows.size, 31);
  const second = await backfillMarketDays(args);
  assert.equal(second.markets.US.counts.existing, 31);
  assert.equal(store.rows.size, 90);
});

test('默认起点 1980-01-01，结束为各市场当地今天（跨午夜：沪 12-16，美 12-15）', async () => {
  const store = createMemoryStore();
  const report = await backfillMarketDays({ store, now: NOW, markets: ['CN-SH', 'US'], dryRun: true });
  assert.equal(report.markets['CN-SH'].from, '1980-01-01');
  assert.equal(report.markets['CN-SH'].to, '2026-12-16');
  assert.equal(report.markets.US.to, '2026-12-15');
  assert.equal(store.rows.size, 0);
});

test('结束日期晚于当地今天时被截断；起点晚于终点返回空区间', async () => {
  const store = createMemoryStore();
  const r = await backfillMarketDays({ store, now: NOW, markets: ['US'], from: '2025-03-03', to: '2030-01-01', dryRun: true });
  assert.equal(r.markets.US.to, '2026-12-15');
  const e = await backfillMarketDays({ store, now: NOW, markets: ['US'], from: '2027-01-01', dryRun: true });
  assert.equal(e.markets.US.counts.inserted, 0);
});

test('最近 100 天：漏入库但有资料（补齐）与无法核实（待核对）可区分', async () => {
  const store = createMemoryStore();
  // 美股 2026 年内有规则覆盖：整段漏入库；沪市 2026 待复核：无法核实
  const report = await backfillMarketDays({ store, now: NOW, markets: ['US', 'CN-SH'], from: '2026-09-01', to: '2026-12-31' });
  const us = report.markets.US.recent100;
  assert.deepEqual(us.window, { from: '2026-09-07', to: '2026-12-15' });
  assert.equal(us.backfilled.length, 100);
  assert.equal(us.unverifiable.length, 0);
  const sh = report.markets['CN-SH'].recent100;
  assert.equal(sh.backfilled.length, 0);
  assert.equal(sh.unverifiable.length, 100);
  assert.deepEqual(sh.unverifiable[0], { date: '2026-09-08', reason: 'UNREVIEWED_SOURCE' });
  // 补齐后可按日期范围查到正确状态
  const rows = await store.listRange({ markets: ['US'], from: '2026-12-10', to: '2026-12-15' });
  assert.deepEqual(rows.map(r => [r.date, r.status]), [
    ['2026-12-10', 'OPEN'], ['2026-12-11', 'OPEN'], ['2026-12-12', 'CLOSED'],
    ['2026-12-13', 'CLOSED'], ['2026-12-14', 'OPEN'], ['2026-12-15', 'OPEN']
  ]);
});
