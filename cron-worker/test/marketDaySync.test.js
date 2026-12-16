"use strict";
// #129：日常市场日状态任务。按各市场当地日期写入已确认状态，与价格采集是否执行无关。
const { test } = require('node:test');
const assert = require('node:assert');
const { syncMarketDays } = require('@portomind/shared/tasks/marketDaySync');
const marketDaySync = require('@portomind/shared/tasks/marketDaySync');
const TaskRun = require('@portomind/shared/models/taskRun');
const { createMemoryStore } = require('./helpers/memoryMarketDayStore');

const ALL = ['CN-SH', 'CN-SZ', 'HK', 'US', 'CA'];
const REVIEWED = ALL.filter(m => m !== 'CA'); // CA 规则待复核，不入库

test('全市场休市且无价格采集：仍写入五个市场的休市记录；跨午夜时各用当地日期', async () => {
  const store = createMemoryStore();
  // 2025-03-01 18:00Z：多伦多/纽约 周六 13:00；上海/香港已是周日 03-02 02:00
  const report = await syncMarketDays({ store, now: new Date('2025-03-01T18:00:00Z') });
  const key = (m, d) => store.rows.get(`${m}|${d}`);
  assert.equal(key('US', '2025-03-01').status, 'CLOSED');
  assert.equal(key('US', '2025-03-02'), undefined);
  // 加拿大规则待复核：不入库
  assert.equal(key('CA', '2025-03-01'), undefined);
  assert.equal(report.markets.CA.counts.missingSource, 1);
  for (const market of ['CN-SH', 'CN-SZ', 'HK']) {
    assert.equal(key(market, '2025-03-02').status, 'CLOSED');
    assert.equal(key(market, '2025-03-02').reason, 'WEEKEND');
    assert.equal(key(market, '2025-03-01'), undefined);
  }
  assert.equal(store.rows.size, 4);
  assert.equal(report.totals.inserted, 4);
  assert.equal([...store.rows.values()].every(r => r.recordedBy === 'DAILY_TASK'), true);
});

test('周一首次运行补查交接期间（周六、周日、周一）；重跑不重复', async () => {
  const store = createMemoryStore();
  for (const market of ALL) {
    store.seed({ market, date: '2025-02-28', status: 'OPEN', reason: 'REGULAR', source: 'RULE' }); // 回填到周五
  }
  const now = new Date('2025-03-03T15:00:00Z'); // 周一：多伦多 10:00，上海 23:00
  const first = await syncMarketDays({ store, now });
  assert.equal(first.markets.US.counts.inserted, 3);
  const dates = d => REVIEWED.map(m => store.rows.get(`${m}|${d}`)?.status);
  assert.deepEqual(dates('2025-03-01'), Array(4).fill('CLOSED'));
  assert.deepEqual(dates('2025-03-02'), Array(4).fill('CLOSED'));
  assert.deepEqual(dates('2025-03-03'), Array(4).fill('OPEN'));
  const sizeAfterFirst = store.rows.size;
  const second = await syncMarketDays({ store, now });
  assert.equal(second.totals.inserted, 0);
  assert.equal(store.rows.size, sizeAfterFirst);
});

test('沪深状态不同时各自独立保存（公告只覆盖沪市）', async () => {
  const store = createMemoryStore();
  const announcements = [{ market: 'CN-SH', date: '2025-03-04', status: 'CLOSED', reason: 'ANNOUNCED_CLOSURE', sourceRef: 'fixture' }];
  await syncMarketDays({ store, now: new Date('2025-03-04T15:00:00Z'), announcements, markets: ['CN-SH', 'CN-SZ'] });
  assert.equal(store.rows.get('CN-SH|2025-03-04').source, 'EXCHANGE_NOTICE');
  assert.equal(store.rows.get('CN-SZ|2025-03-04').status, 'OPEN');
});

test('待核对日期（2026 待复核的 A 股）不入库，并在报告中列为缺少来源', async () => {
  const store = createMemoryStore();
  const report = await syncMarketDays({ store, now: new Date('2026-12-15T15:00:00Z') });
  assert.equal(store.rows.has('CN-SH|2026-12-15'), false);
  assert.equal(report.markets['CN-SH'].counts.missingSource, 1);
  assert.equal(store.rows.get('US|2026-12-15').status, 'OPEN');
});

test('既有人工修正不被日常任务覆盖', async () => {
  const store = createMemoryStore();
  store.seed({ market: 'US', date: '2025-03-03', status: 'CLOSED', reason: 'MANUAL', source: 'MANUAL', manualOverride: true });
  store.seed({ market: 'US', date: '2025-03-02', status: 'CLOSED', reason: 'WEEKEND', source: 'RULE' });
  await syncMarketDays({ store, now: new Date('2025-03-03T15:00:00Z'), markets: ['US'] });
  assert.equal(store.rows.get('US|2025-03-03').manualOverride, true);
  assert.equal(store.rows.get('US|2025-03-03').status, 'CLOSED');
});

test('定时任务经 runTrackedTask：taskName 与 runKey 为 market-day-sync / daily:<多伦多日期>', async (t) => {
  const runs = [];
  t.mock.method(TaskRun, 'init', async () => TaskRun);
  t.mock.method(TaskRun, 'create', async row => { runs.push(row); return { _id: 'r1' }; });
  const update = t.mock.method(TaskRun, 'updateOne', async () => ({ modifiedCount: 1 }));
  const store = createMemoryStore();
  const summary = await marketDaySync({ now: new Date('2025-03-03T15:00:00Z'), store, fetchIndexDays: null });
  assert.deepEqual([runs[0].taskName, runs[0].runKey], ['market-day-sync', 'daily:2025-03-03']);
  assert.equal(summary.status, 'SUCCEEDED');
  assert.equal(summary.result.totals.inserted, 4);
  assert.ok(update.mock.callCount() >= 1);
});

test('某市场写入失败：任务终态 PARTIAL 并带失败项', async (t) => {
  t.mock.method(TaskRun, 'init', async () => TaskRun);
  t.mock.method(TaskRun, 'create', async () => ({ _id: 'r2' }));
  t.mock.method(TaskRun, 'updateOne', async () => ({ modifiedCount: 1 }));
  const store = createMemoryStore({ failOnInsertCall: 1 });
  const summary = await marketDaySync({ now: new Date('2025-03-03T15:00:00Z'), store, fetchIndexDays: null });
  assert.equal(summary.status, 'PARTIAL');
  assert.equal(summary.failureCount, 1);
  assert.equal(summary.failures[0].item, 'CN-SH');
});

test('晚于当地今天的既有记录不影响补查起点', async () => {
  const store = createMemoryStore();
  store.seed({ market: 'US', date: '2025-02-28', status: 'OPEN', reason: 'REGULAR', source: 'RULE' });
  store.seed({ market: 'US', date: '2026-01-05', status: 'OPEN', reason: 'REGULAR', source: 'RULE' });
  await syncMarketDays({ store, now: new Date('2025-03-03T15:00:00Z'), markets: ['US'] });
  assert.deepEqual(['2025-03-01', '2025-03-02', '2025-03-03'].map(d => store.rows.has(`US|${d}`)), [true, true, true]);
});

test('游标不前进（待核对日期不入库）时补查回看窗口有上限，并在报告中记录实际起点', async () => {
  const store = createMemoryStore();
  store.seed({ market: 'CN-SH', date: '2025-01-01', status: 'OPEN', reason: 'REGULAR', source: 'STATIC_TABLE' });
  const now = new Date('2025-03-03T15:00:00Z');
  const report = await syncMarketDays({ store, now, markets: ['CN-SH'], lookbackDays: 5 });
  assert.equal(report.markets['CN-SH'].from, '2025-02-26'); // 当地今天 03-03 往前 5 天
  assert.equal(store.rows.has('CN-SH|2025-01-02'), false);
  assert.equal(store.rows.has('CN-SH|2025-03-03'), true);
});

test('默认回看窗口为常量 MARKET_DAY_SYNC_LOOKBACK_DAYS（31 天）', async () => {
  const { MARKET_DAY_SYNC_LOOKBACK_DAYS } = require('@portomind/shared/config/marketCalendar');
  assert.equal(MARKET_DAY_SYNC_LOOKBACK_DAYS, 31);
  const store = createMemoryStore();
  store.seed({ market: 'US', date: '2020-01-01', status: 'OPEN', reason: 'REGULAR', source: 'RULE' });
  const report = await syncMarketDays({ store, now: new Date('2025-03-03T15:00:00Z'), markets: ['US'] });
  assert.equal(report.markets.US.from, '2025-01-31');
});

// 指数行情模式（日常任务默认）
const quotes = dates => async () => ({ first: dates[0], last: dates[dates.length - 1], dates: new Set(dates), ref: 'fixture' });

test('指数模式：当天尚无行情的工作日不按规则提前写入；之后的周末照常记休市', async () => {
  const store = createMemoryStore();
  // 周三 01:30 多伦多：美股当天未开盘，最后一笔行情是周二
  await syncMarketDays({ store, markets: ['US'], lookbackDays: 3, now: new Date('2025-03-05T06:30:00Z'),
    fetchIndexDays: quotes(['2025-02-28', '2025-03-03', '2025-03-04']) });
  assert.equal(store.rows.get('US|2025-03-04').source, 'INDEX_QUOTE');
  assert.equal(store.rows.has('US|2025-03-05'), false);
  // 周六运行，周五行情尚缺：周五待定，周六记周末
  await syncMarketDays({ store, markets: ['US'], lookbackDays: 3, now: new Date('2025-03-08T18:00:00Z'),
    fetchIndexDays: quotes(['2025-03-04', '2025-03-05', '2025-03-06']) });
  assert.equal(store.rows.has('US|2025-03-07'), false);
  assert.deepEqual([store.rows.get('US|2025-03-08').status, store.rows.get('US|2025-03-08').source], ['CLOSED', 'RULE']);
});

test('指数模式：假日待下一交易日行情出现后补记休市，即使更晚的周末已入库', async () => {
  const store = createMemoryStore();
  store.seed({ market: 'US', date: '2025-07-06', status: 'CLOSED', reason: 'WEEKEND', source: 'RULE' });
  await syncMarketDays({ store, markets: ['US'], lookbackDays: 5, now: new Date('2025-07-08T06:30:00Z'),
    fetchIndexDays: quotes(['2025-07-03', '2025-07-07']) });
  assert.deepEqual([store.rows.get('US|2025-07-04').status, store.rows.get('US|2025-07-04').reason], ['CLOSED', 'HOLIDAY']);
});

test('指数模式：CA 与 2026 A 股按行情写入；取数失败的市场跳过并计为失败', async (t) => {
  t.mock.method(TaskRun, 'init', async () => TaskRun);
  t.mock.method(TaskRun, 'create', async () => ({ _id: 'r3' }));
  t.mock.method(TaskRun, 'updateOne', async () => ({ modifiedCount: 1 }));
  const store = createMemoryStore();
  const ok = quotes(['2026-12-14', '2026-12-15']);
  const summary = await marketDaySync({ store, markets: ['CN-SH', 'CA', 'US'], lookbackDays: 1, now: new Date('2026-12-15T23:00:00Z'),
    fetchIndexDays: async (market, range) => { if (market === 'US') throw new Error('boom'); return ok(market, range); } });
  assert.equal(store.rows.get('CA|2026-12-15').status, 'OPEN');
  assert.equal(store.rows.get('CN-SH|2026-12-15').status, 'OPEN');
  assert.equal(store.rows.has('US|2026-12-15'), false);
  assert.deepEqual([summary.status, summary.failures[0].item], ['PARTIAL', 'US']);
});

test('AC4：全市场休市且无价格采集，日常任务（指数模式）写入五个市场并按当地日期可读', async () => {
  const store = createMemoryStore();
  // 2026-12-12 18:00Z：多伦多/纽约周六 13:00；上海/香港已是周日 12-13 02:00
  await syncMarketDays({ store, lookbackDays: 1, now: new Date('2026-12-12T18:00:00Z'), fetchIndexDays: quotes(['2026-12-10', '2026-12-11']) });
  const local = { 'CN-SH': ['2026-12-12', '2026-12-13'], 'CN-SZ': ['2026-12-12', '2026-12-13'], HK: ['2026-12-12', '2026-12-13'], US: ['2026-12-12'], CA: ['2026-12-12'] };
  for (const [market, days] of Object.entries(local)) {
    for (const date of days) {
      const row = store.rows.get(`${market}|${date}`);
      assert.deepEqual([row.status, row.reason, row.recordedBy], ['CLOSED', 'WEEKEND', 'DAILY_TASK'], `${market} ${date}`);
    }
  }
  assert.equal(store.rows.has('US|2026-12-13'), false);
  assert.equal(store.rows.has('CA|2026-12-13'), false);
});
