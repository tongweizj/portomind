"use strict";
const { test } = require('node:test');
const assert = require('node:assert');
const { parseArgs, formatReport } = require('../src/tasks/marketDayBackfill');
const { backfillMarketDays } = require('@portomind/shared/services/marketCalendarBackfill.service');
const { createMemoryStore } = require('./helpers/memoryMarketDayStore');

test('parseArgs：市场、区间、批粒度、中断批数、dry-run', () => {
  assert.deepEqual(parseArgs(['--markets', 'CN-SH,US', '--from', '1990-12-01', '--to', '1990-12-31', '--batch', 'year', '--max-batches', '2', '--dry-run']), {
    markets: ['CN-SH', 'US'], from: '1990-12-01', to: '1990-12-31', batch: 'year', maxBatches: 2, dryRun: true, useIndex: true
  });
  assert.deepEqual(parseArgs([]), { markets: undefined, from: undefined, to: undefined, batch: 'month', maxBatches: undefined, dryRun: false, useIndex: true });
  assert.equal(parseArgs(['--no-index']).useIndex, false);
});

test('parseArgs：非法日期、市场或批粒度报错', () => {
  assert.throws(() => parseArgs(['--from', '1990-13-01']), /Invalid --from/);
  assert.throws(() => parseArgs(['--markets', 'JP']), /Unsupported market/);
  assert.throws(() => parseArgs(['--batch', 'week']), /Invalid --batch/);
});

test('formatReport 区分已有/新增/缺少来源/早于市场启用/失败及日期区间', async () => {
  const report = await backfillMarketDays({
    store: createMemoryStore(), now: new Date('2026-12-15T17:00:00Z'), markets: ['CN-SH'], from: '1990-12-17', to: '1990-12-20'
  });
  const text = formatReport(report);
  assert.match(text, /早于市场启用 2 .*1990-12-17~1990-12-18/);
  assert.match(text, /缺少来源 2 .*1990-12-19~1990-12-20/);
  assert.match(text, /已有 0/);
  assert.match(text, /失败 0/);
});
