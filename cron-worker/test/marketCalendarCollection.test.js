"use strict";
// #129 复核：采集侧开休市查询在一次运行内按 (market,date) 缓存，PENDING 回退只记一次 warn。
const { test } = require('node:test');
const assert = require('node:assert');
const { taskLogger } = require('@portomind/shared/config/logger');
const { isMarketOpenForCollection } = require('@portomind/shared/services/marketCalendar.service');
const { createMemoryStore } = require('./helpers/memoryMarketDayStore');

function countingStore() {
  const store = createMemoryStore();
  let calls = 0;
  const listRange = store.listRange.bind(store);
  store.listRange = async (args) => { calls += 1; return listRange(args); };
  return { store, calls: () => calls };
}

test('同一运行缓存：同 (market,date) 只查一次状态，PENDING 回退只 warn 一次（CN 与 CN-FUND 共用沪市键）', async (t) => {
  const warn = t.mock.method(taskLogger, 'warn', () => {});
  const { store, calls } = countingStore();
  const cache = new Map();
  // 2026-12-15 A 股规则待复核 → PENDING 回退既有规则
  const results = [];
  for (const market of ['CN', 'CN', 'CN-FUND', 'CN']) {
    results.push(await isMarketOpenForCollection(market, '2026-12-15', { store, cache }));
  }
  assert.equal(new Set(results).size, 1);
  assert.equal(calls(), 1);
  assert.equal(warn.mock.callCount(), 1);
});

test('不同日期或市场各自查询；未传 cache 时行为不变', async (t) => {
  const warn = t.mock.method(taskLogger, 'warn', () => {});
  const { store, calls } = countingStore();
  const cache = new Map();
  await isMarketOpenForCollection('CN', '2026-12-15', { store, cache });
  await isMarketOpenForCollection('CN', '2026-12-16', { store, cache });
  await isMarketOpenForCollection('HK', '2026-12-15', { store, cache });
  assert.equal(calls(), 3);
  assert.equal(warn.mock.callCount(), 3);
  await isMarketOpenForCollection('CN', '2026-12-15', { store });
  assert.equal(calls(), 4);
});

test('人工修正：覆盖规则判定的状态，之后日常任务与采集查询都以人工状态为准', async () => {
  const { setManualMarketDay, getMarketDay } = require('@portomind/shared/services/marketCalendar.service');
  const { syncMarketDays } = require('@portomind/shared/tasks/marketDaySync');
  const store = createMemoryStore();
  // 未公告的临时休市：规则判定 OPEN，已入库
  store.seed({ market: 'US', date: '2025-03-03', status: 'OPEN', reason: 'REGULAR', source: 'RULE' });
  const record = await setManualMarketDay({ market: 'US', date: '2025-03-03', status: 'CLOSED', note: '临时休市' }, { store });
  assert.deepEqual([record.source, record.manualOverride, record.recordedBy], ['MANUAL', true, 'MANUAL']);
  await syncMarketDays({ store, now: new Date('2025-03-03T15:00:00Z'), markets: ['US'] });
  assert.equal(store.rows.get('US|2025-03-03').status, 'CLOSED');
  assert.equal(await isMarketOpenForCollection('US', '2025-03-03', { store }), false);
  assert.equal((await getMarketDay('US', '2025-03-03', { store })).persisted, true);
});

test('人工修正：非法市场 / 日期 / 状态抛错', async () => {
  const { setManualMarketDay } = require('@portomind/shared/services/marketCalendar.service');
  const store = createMemoryStore();
  await assert.rejects(setManualMarketDay({ market: 'JP', date: '2025-03-03', status: 'OPEN' }, { store }), /Unsupported market/);
  await assert.rejects(setManualMarketDay({ market: 'US', date: '2025-02-30', status: 'OPEN' }, { store }), /Invalid date/);
  await assert.rejects(setManualMarketDay({ market: 'US', date: '2025-03-03', status: 'HALF' }, { store }), /status/);
});
