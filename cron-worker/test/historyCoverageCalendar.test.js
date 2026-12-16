"use strict";
// #145 覆盖判断接入历史开休市记录与沪深上市日期：经覆盖评估、任务查询与 Worker 入口对一次性 mongod 验证。
// 样例日期取自公开事实：沪深 2024-02-09（除夕）休市、02-08 开市；港股 2024-02-12 休市、02-14 开市、
// 2023-09-01 台风停市；贵州茅台 600519 于 2001-08-27、平安银行 000001 于 1991-04-03 上市。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');

const { startMongod, available } = require('./helpers/disposableMongod');
const Asset = require('@portomind/shared/models/asset');
const Price = require('@portomind/shared/models/price');
const MarketDayStatus = require('@portomind/shared/models/marketDayStatus');
const { evaluateHistoryCoverage } = require('@portomind/shared/services/historyCoverage.service');
const { backfillMarketDays } = require('@portomind/shared/services/marketCalendarBackfill.service');

const skip = available ? false : 'mongod 不可用';

let mongod;
before(async () => {
  mongod = await startMongod();
  if (!mongod) return;
  await mongoose.connect(mongod.uri);
});
after(async () => {
  if (!mongod) return;
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(async () => {
  if (!mongod) return;
  await mongoose.connection.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map(model => model.syncIndexes()));
});

const NOW = new Date('2026-08-25T22:00:00.000Z');
const createAsset = (symbol, market, currency = 'CNY') =>
  Asset.create({ symbol, name: symbol, market, currency, type: 'stock' });
const addPrices = (asset, days, extra = {}) => Price.create(days.map(day => ({
  symbol: asset.symbol, market: asset.market, currency: asset.currency, price: 10,
  timestamp: new Date(`${day}T16:00:00.000Z`), ...extra
})));
const evaluate = (asset, from, to, options = {}) =>
  evaluateHistoryCoverage({ asset, from, to, startVerified: true, now: NOW, ...options });
/** 用指数行情样例回填开休市记录。 */
const seedCalendar = (market, from, to, openDays) => backfillMarketDays({
  markets: [market], from, to, now: NOW,
  indexData: { [market]: { dates: new Set(openDays), first: openDays[0], last: openDays[openDays.length - 1], ref: 'sample' } }
});
const one = day => ({ from: day, to: day });

for (const [market, symbol] of [['CN-SH', '600519.SS'], ['CN-SZ', '000001.SZ']]) {
  test(`${market} 历史日期：接入前待核对，接入后开市缺口计入、休市显示原因`, { skip }, async () => {
    const asset = await createAsset(symbol, market);
    await addPrices(asset, ['2001-09-28']);
    // 国庆 10-01..10-07 休市，10-08 复市。
    const before = await evaluate(asset, '2001-09-28', '2001-10-09');
    assert.equal(before.gaps.CALENDAR_UNVERIFIED.count, 7);
    assert.equal(before.gaps.UPSTREAM_GAP.count, 0);

    await seedCalendar(market, '2001-09-28', '2001-10-09', ['2001-09-28', '2001-10-08', '2001-10-09']);
    const after = await evaluate(asset, '2001-09-28', '2001-10-09');
    assert.equal(after.gaps.CALENDAR_UNVERIFIED.count, 0);
    assert.deepEqual(after.gaps.UPSTREAM_GAP.ranges, [{ from: '2001-10-08', to: '2001-10-09' }]);
    assert.equal(after.closed.HOLIDAY.count, 5);
    assert.equal(after.closed.WEEKEND.count, 4);
    assert.equal(after.knownClosedDays, 9);
  });
}

test('沪深分别保存：一市的记录不影响另一市；复核范围内的除夕休市', { skip }, async () => {
  const sh = await createAsset('600519.SS', 'CN-SH');
  const sz = await createAsset('000001.SZ', 'CN-SZ');
  for (const asset of [sh, sz]) await addPrices(asset, ['2024-02-08']);
  await MarketDayStatus.create({ market: 'CN-SZ', exchange: 'SZSE', date: '2024-02-19', status: 'CLOSED',
    reason: 'ANNOUNCED_CLOSURE', source: 'MANUAL' });
  const [a, b] = [await evaluate(sh, '2024-02-08', '2024-02-19'), await evaluate(sz, '2024-02-08', '2024-02-19')];
  assert.deepEqual(a.gaps.UPSTREAM_GAP.ranges, [one('2024-02-19')]);
  assert.equal(b.gaps.UPSTREAM_GAP.count, 0);
  assert.deepEqual(b.closed.ANNOUNCED_CLOSURE.ranges, [one('2024-02-19')]);
  assert.deepEqual(a.closed.HOLIDAY.ranges, [{ from: '2024-02-09', to: '2024-02-16' }]);
});

test('港股历史日期：节假日与台风停市显示休市；资料不足仍待核对', { skip }, async () => {
  const asset = await createAsset('00005.HK', 'HK', 'HKD');
  await addPrices(asset, ['2024-02-09']);
  const reviewed = await evaluate(asset, '2024-02-09', '2024-02-14');
  assert.deepEqual(reviewed.gaps.UPSTREAM_GAP.ranges, [one('2024-02-14')]);
  assert.deepEqual(reviewed.closed.HOLIDAY.ranges, [{ from: '2024-02-12', to: '2024-02-13' }]);

  const old = () => evaluate(asset, '2023-08-31', '2023-09-04', { startVerified: true });
  assert.equal((await old()).gaps.CALENDAR_UNVERIFIED.count, 3);
  await seedCalendar('HK', '2023-08-31', '2023-09-04', ['2023-08-31', '2023-09-04']);
  const after = await old();
  assert.equal(after.gaps.CALENDAR_UNVERIFIED.count, 0);
  assert.deepEqual(after.closed.HOLIDAY.ranges, [one('2023-09-01')]);
  assert.deepEqual(after.gaps.UPSTREAM_GAP.ranges, [{ from: '2023-08-31', to: '2023-09-04' }]);
});

test('日历覆盖范围之外的日期继续待核对；行情源无数据的开市日是缺口而非休市', { skip }, async () => {
  const asset = await createAsset('600519.SS', 'CN-SH');
  await addPrices(asset, ['2001-09-28']);
  await seedCalendar('CN-SH', '2001-09-28', '2001-10-09', ['2001-09-28', '2001-10-08', '2001-10-09']);
  const result = await evaluate(asset, '2001-09-28', '2001-10-11');
  assert.deepEqual(result.gaps.UPSTREAM_GAP.ranges, [{ from: '2001-10-08', to: '2001-10-09' }]);
  assert.deepEqual(result.gaps.CALENDAR_UNVERIFIED.ranges, [{ from: '2001-10-10', to: '2001-10-11' }]);
});

test('日历读取失败时仍按规则给出覆盖结果', { skip }, async (t) => {
  const asset = await createAsset('600519.SS', 'CN-SH');
  await addPrices(asset, ['2024-02-08']);
  t.mock.method(MarketDayStatus, 'find', () => { throw new Error('down'); });
  const result = await evaluate(asset, '2024-02-08', '2024-02-19');
  assert.deepEqual(result.gaps.UPSTREAM_GAP.ranges, [one('2024-02-19')]);
});

test('覆盖评估不改写手工价、锁定价与估值快照', { skip }, async () => {
  const asset = await createAsset('600519.SS', 'CN-SH');
  await addPrices(asset, ['2001-09-28'], { source: 'MANUAL' });
  await addPrices(asset, ['2001-10-08'], { locked: true });
  await mongoose.connection.collection('valuationsnapshots').insertOne({ totalValue: 1 });
  const dump = async () => JSON.stringify([
    await Price.find().sort({ timestamp: 1 }).lean(),
    await mongoose.connection.collection('valuationsnapshots').find().toArray()
  ]);
  const before = await dump();
  await seedCalendar('CN-SH', '2001-09-28', '2001-10-09', ['2001-09-28', '2001-10-08', '2001-10-09']);
  await evaluate(asset, '2001-09-28', '2001-10-09');
  assert.equal(await dump(), before);
});

// ---- 已结束任务的重新评估、上市日期补齐后的复查 ----

const HistoryRefetchJob = require('@portomind/shared/models/historyRefetchJob');
const assetService = require('@portomind/shared/services/asset.service');
const refetch = require('@portomind/shared/services/historyRefetch.service');
const imports = require('@portomind/shared/services/historyImport.service');
const { backfillLaunchDates } = require('@portomind/shared/tasks/launchDateFetch');
const { fetchLaunchDate } = require('@portomind/shared/fetchers/launchDateFetcher');
const { runNextHistoryRefetch } = require('@portomind/shared/tasks/assetHistoryRefetch');

/** 行情源替身：给定日期各一条价格，记录请求过的区间。 */
function fakeSource(days) {
  const calls = [];
  const fetchHistory = async (asset, from, to) => {
    const range = [from.toISOString().slice(0, 10), to.toISOString().slice(0, 10)];
    calls.push(range);
    return days.filter(day => day >= range[0] && day <= range[1])
      .map(day => ({ symbol: asset.symbol, market: asset.market, price: 10, timestamp: new Date(`${day}T12:00:00Z`) }));
  };
  return { calls, fetchHistory };
}
const work = async (source) => {
  let last = null;
  for (;;) {
    const done = await runNextHistoryRefetch({ fetchHistory: source.fetchHistory, sleep: async () => {} });
    if (!done) return last;
    last = done;
  }
};

test('已结束的任务查询时按最新日历重新评估，任务内保留接入前的结果作对照', { skip }, async () => {
  const asset = await createAsset('600519.SS', 'CN-SH');
  await Asset.updateOne({ _id: asset._id }, { $set: { launchDate: new Date('2001-08-27T12:00:00Z') } });
  const { job } = await refetch.enqueueHistoryRefetch({ assetId: String(asset._id), now: NOW });
  await work(fakeSource(['2001-08-27']));
  await seedCalendar('CN-SH', '2001-08-27', '2001-09-03', ['2001-08-27', '2001-08-28', '2001-09-03']);

  for (const view of [await refetch.getHistoryRefetchJob(job.jobId), await refetch.findHistoryRefetchJobByAsset(asset._id)]) {
    assert.equal(view.coverage.closed.HOLIDAY.count > 0, true);
    assert.deepEqual(view.coverage.gaps.UPSTREAM_GAP.ranges[0], { from: '2001-09-03', to: '2001-09-03' });
  }
  const stored = await HistoryRefetchJob.findById(job.jobId).lean();
  assert.equal(stored.coverage.gaps.UPSTREAM_GAP.ranges[0].from, '2024-01-02');
  assert.equal(stored.coverage.closed.HOLIDAY.ranges.every(range => range.from >= '2024-01-01'), true);
});

for (const [market, symbol, code, listing] of [
  ['CN-SH', '600519.SS', '600519', '2001-08-27'],
  ['CN-SZ', '000001.SZ', '000001', '1991-04-03']
]) {
  test(`${market} 上市日期生效后复查，只补新确认的缺口`, { skip }, async () => {
    const { _id } = await assetService.createAsset({ symbol, name: code, market, currency: 'CNY', type: 'stock' });
    // 首次导入时行情源只给出 2024-02-08 起的价格：它不是上市日。
    await work(fakeSource(['2024-02-08']));
    const http = { get: async () => ({ data: { data: {
      f57: code, f107: market === 'CN-SH' ? 1 : 0, f189: Number(listing.replace(/-/g, ''))
    } } }) };
    await backfillLaunchDates({ apply: true, dependencies: { fetchDate: asset => fetchLaunchDate(asset, { http, now: NOW }) } });
    await imports.settlePendingHistoryImports({ now: NOW });
    const source = fakeSource([]);
    const done = await work(source);
    assert.equal(done.from, listing);
    assert.equal(done.coverage.startVerified, true);
    assert.equal(source.calls[0][0], listing);
    // 首价之前与之后经确认的缺口分开抓，已有价日不重抓。
    assert.equal(source.calls.some(([from, to]) => from <= '2024-02-08' && to >= '2024-02-08'), false);
    assert.equal((await Asset.findById(_id).lean()).historyImport?.launchKey, undefined);
  });
}

test('首个有价日之前只有已知休市日时不再抓取', { skip }, async () => {
  const { _id } = await assetService.createAsset({ symbol: '600519.SS', name: 'x', market: 'CN-SH', currency: 'CNY', type: 'stock' });
  await work(fakeSource(['2001-10-08']));
  await seedCalendar('CN-SH', '2001-10-01', '2001-10-09', ['2001-10-08', '2001-10-09']);
  // 回填区间从首个开市日起，之前的国庆休市单独写入。
  await MarketDayStatus.create(['2001-10-01', '2001-10-02', '2001-10-03', '2001-10-04', '2001-10-05'].map(date => ({
    market: 'CN-SH', exchange: 'SSE', date, status: 'CLOSED', reason: 'HOLIDAY', source: 'INDEX_QUOTE'
  })));
  await assetService.updateAsset(_id, { launchDate: '2001-10-01' });
  const source = fakeSource([]);
  const done = await work(source);
  assert.equal(source.calls.some(([from]) => from < '2001-10-08'), false);
  assert.equal(done.from, '2001-10-01');
});
