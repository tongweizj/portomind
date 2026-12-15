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
