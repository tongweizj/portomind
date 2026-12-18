"use strict";
// #142 全历史重抓：经公开接口（提交 / 领取执行 / 查询）对一次性 mongod 验证，行情源为替身。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const mongoose = require('mongoose');

const { startMongod, available } = require('./helpers/disposableMongod');
const Asset = require('@portomind/shared/models/asset');
const Price = require('@portomind/shared/models/price');
const TaskRun = require('@portomind/shared/models/taskRun');
const service = require('@portomind/shared/services/historyRefetch.service');
const { runNextHistoryRefetch } = require('@portomind/shared/tasks/assetHistoryRefetch');
const { configureProviderGate, resetProviderGate } = require('@portomind/shared/fetchers/providerGate');

const skip = available ? false : 'mongod 不可用';
const NOW = new Date('2026-08-25T22:00:00.000Z'); // 周二 18:00 ET，美股当日已收盘
const ADMIN = { id: 'u1', username: 'admin' };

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
  // 限速与熔断另有用例；这里不等待，也不让前一用例的故障带到下一个。
  resetProviderGate();
  configureProviderGate({ minIntervalMs: { EASTMONEY: 0, TIANTIAN: 0, YAHOO: 0 }, threshold: Infinity });
  if (!mongod) return;
  await mongoose.connection.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map(model => model.syncIndexes()));
});

const createAsset = (extra = {}) => Asset.create({
  symbol: 'TEST.US', name: 'Test', market: 'US', currency: 'USD', type: 'stock',
  launchDate: new Date('2019-03-01T12:00:00.000Z'), ...extra
});

/** 行情源替身：每个自然周一返回一条价格，记录请求过的区间。 */
function fakeSource({ price = 10, fail } = {}) {
  const calls = [];
  const fetchHistory = async (asset, from, to) => {
    const range = [from.toISOString().slice(0, 10), to.toISOString().slice(0, 10)];
    calls.push(range);
    if (fail) await fail(range, calls.length);
    const records = [];
    for (let t = Date.parse(`${range[0]}T12:00:00Z`); t <= Date.parse(`${range[1]}T12:00:00Z`); t += 86400000) {
      if (new Date(t).getUTCDay() === 1) {
        records.push({ symbol: asset.symbol, market: asset.market, currency: asset.currency, price, timestamp: new Date(t) });
      }
    }
    return records;
  };
  return { calls, fetchHistory };
}

const run = (source, { now = NOW } = {}) => runNextHistoryRefetch({
  fetchHistory: source.fetchHistory, now: () => now, sleep: async () => {}
});

test('提交立即返回任务；同资产重复提交打开同一个活动任务', { skip }, async () => {
  const asset = await createAsset();
  const first = await service.enqueueHistoryRefetch({ assetId: String(asset._id), operator: ADMIN, now: NOW });
  const second = await service.enqueueHistoryRefetch({ assetId: String(asset._id), operator: ADMIN, now: NOW });
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.job.jobId, first.job.jobId);
  assert.equal(first.job.status, 'QUEUED');
  assert.deepEqual([first.job.from, first.job.to, first.job.startVerified], ['2019-03-01', '2026-08-25', true]);
  const found = await service.findHistoryRefetchJobByAsset(String(asset._id));
  assert.equal(found.jobId, first.job.jobId);
});

test('Worker 按宽分段抓取多年历史，从成立日起覆盖到已收盘日，结果含区间与增改数量', { skip }, async () => {
  const asset = await createAsset();
  const { job } = await service.enqueueHistoryRefetch({ assetId: String(asset._id), now: NOW });
  const source = fakeSource();
  await run(source);

  assert.deepEqual(source.calls, [['2019-03-01', '2023-12-31'], ['2024-01-01', '2026-08-25']]);
  const done = await service.getHistoryRefetchJob(job.jobId);
  assert.equal(done.status, 'SUCCEEDED');
  assert.equal(done.counts.inserted, await Price.countDocuments());
  assert.ok(done.counts.inserted > 350);
  assert.deepEqual([done.coverage.actualFrom, done.coverage.actualTo], ['2019-03-04', '2026-08-24']);
  assert.equal(done.coverage.startVerified, true);
  const runDoc = await TaskRun.findOne({ taskName: 'asset-history-refetch' }).lean();
  assert.equal(runDoc.status, 'SUCCEEDED');
  assert.equal(runDoc.lockKey, undefined);
  assert.equal(runDoc.result.assetId, String(asset._id));
  assert.equal(await run(source), null); // 队列已空

  // 再次全量重抓包含已有记录：全部 unchanged，不产生重复。
  await service.enqueueHistoryRefetch({ assetId: String(asset._id), now: NOW });
  const again = await run(fakeSource());
  assert.equal(again.counts.inserted, 0);
  assert.equal(again.counts.unchanged, done.counts.inserted);
  assert.equal(await Price.countDocuments(), done.counts.inserted);
});

/** Yahoo chart 响应替身：经真实的 priceFetch / yahooFetcher / 超时与重试链路。 */
function mockYahoo(t, behave) {
  const axios = require('axios');
  const requests = [];
  t.mock.method(axios, 'get', async (url, { params }) => {
    const request = { from: new Date(params.period1 * 1000).toISOString().slice(0, 10), n: requests.length + 1 };
    requests.push(request);
    const fault = behave(request);
    if (fault) throw fault;
    const timestamp = [];
    for (let s = params.period1; s <= params.period2; s += 86400) {
      if (new Date(s * 1000).getUTCDay() === 1) timestamp.push(s + 15 * 3600);
    }
    return { data: { chart: { result: [{
      meta: { currency: 'USD', exchangeTimezoneName: 'America/New_York' },
      timestamp, indicators: { quote: [{ close: timestamp.map(() => 10) }] }
    }] } } };
  });
  return requests;
}
const rateLimited = () => Object.assign(new Error('Too Many Requests'), { response: { status: 429 } });
const timedOut = () => Object.assign(new Error('timeout'), { code: 'ECONNABORTED' });
const realRun = () => runNextHistoryRefetch({ now: () => NOW, sleep: async () => {} });

async function submit(assetExtra) {
  const asset = await createAsset(assetExtra);
  const { job } = await service.enqueueHistoryRefetch({ assetId: String(asset._id), now: NOW });
  return { asset, job };
}

test('临时限流与超时由行情层重试消化，任务完整成功', { skip }, async (t) => {
  await submit();
  const requests = mockYahoo(t, ({ n }) => (n === 1 ? rateLimited() : n === 3 ? timedOut() : null));
  const done = await realRun();
  assert.equal(done.status, 'SUCCEEDED');
  assert.ok(requests.length > 2);
  assert.deepEqual(done.failedRanges, []);
});

test('超过重试上限的分段记为失败区间；重试只抓失败区间', { skip }, async (t) => {
  const { job } = await submit();
  let broken = true;
  const requests = mockYahoo(t, ({ from }) => (broken && from >= '2024-01-01' ? rateLimited() : null));
  const partial = await realRun();
  assert.equal(partial.status, 'PARTIAL');
  assert.deepEqual(partial.failedRanges.map(r => [r.from, r.to, r.category]),
    [['2024-01-01', '2026-08-25', 'RATE_LIMIT']]);
  assert.ok(partial.coverage.gaps.FETCH_FAILED.count > 0);
  const runDoc = await TaskRun.findOne({ taskName: 'asset-history-refetch' }).lean();
  assert.equal(runDoc.status, 'PARTIAL');
  const written = await Price.countDocuments();

  broken = false;
  requests.length = 0;
  const retried = await service.retryFailedHistoryRefetch(job.jobId, { now: NOW });
  assert.equal(retried.job.jobId, job.jobId);
  const done = await realRun();
  assert.equal(done.status, 'SUCCEEDED');
  assert.deepEqual([...new Set(requests.map(r => r.from))], ['2024-01-01']);
  assert.equal(done.counts.inserted, await Price.countDocuments());
  assert.ok(done.counts.inserted > written);
  assert.equal(await TaskRun.countDocuments({ taskName: 'asset-history-refetch' }), 2);
});

test('Worker 在写入后、登记检查点前被杀：重启后只续做待办分段，不重复写入也不覆盖手工价', { skip }, async () => {
  const { job } = await submit();
  // 手工价落在将被抓取的日期上。
  await Price.create({ symbol: 'TEST.US', market: 'US', price: 999, source: 'MANUAL',
    timestamp: new Date('2024-01-08T05:00:00.000Z') });
  const child = spawnSync(process.execPath, [path.join(__dirname, 'helpers/crashingRefetchWorker.js')], {
    env: { ...process.env, CRASH_MONGO_URI: mongod.uri, CRASH_NOW: NOW.toISOString(), CRASH_ON_WRITE: '2' },
    encoding: 'utf8'
  });
  assert.equal(child.signal, 'SIGKILL', child.stderr);

  const stuck = await service.getHistoryRefetchJob(job.jobId);
  assert.deepEqual([stuck.status, stuck.progress.completed, stuck.progress.total], ['RUNNING', 1, 2]);
  const written = await Price.countDocuments();
  const source = fakeSource();
  assert.equal(await run(source), null, '租约未过期不可重复领取');

  const later = new Date(NOW.getTime() + 3 * 60 * 1000);
  const done = await run(source, { now: later });
  assert.equal(done.status, 'SUCCEEDED');
  assert.deepEqual(source.calls, [['2024-01-01', '2026-08-25']]);
  assert.equal(await Price.countDocuments(), written);
  assert.equal((await Price.findOne({ price: 999 }).lean()).source, 'MANUAL');
  assert.equal(done.counts.retained, 1);
  const runs = await TaskRun.find({ taskName: 'asset-history-refetch' }).sort({ startedAt: 1 }).lean();
  assert.deepEqual(runs.map(r => [r.status, r.lockKey]), [['FAILED', undefined], ['SUCCEEDED', undefined]]);
});

test('区间补采持有资产锁时任务保持排队，释放后执行', { skip }, async () => {
  const { asset, job } = await submit({ active: false });
  const holder = await TaskRun.create({ taskName: 'asset-history-backfill', runKey: 'manual:x', status: 'RUNNING',
    startedAt: new Date(), lockKey: `ops:asset-backfill:${asset._id}` });
  const source = fakeSource();
  assert.equal((await run(source)).status, 'QUEUED');
  assert.equal(source.calls.length, 0);
  await TaskRun.updateOne({ _id: holder._id }, { $set: { status: 'SUCCEEDED' }, $unset: { lockKey: 1 } });
  const done = await run(source, { now: new Date(NOW.getTime() + 61000) });
  assert.deepEqual([done.jobId, done.status], [job.jobId, 'SUCCEEDED']);
});

test('上市日期未知：从最早可取日抓起，显示起点未验证，缺口只从首个有价日起算', { skip }, async () => {
  const { job } = await submit({ launchDate: undefined });
  assert.deepEqual([job.from, job.startVerified], ['1970-01-01', false]);
  const source = fakeSource();
  const empty = { ...source, fetchHistory: async (asset, from, to) =>
    (to.getUTCFullYear() < 2023 ? [] : source.fetchHistory(asset, new Date(Math.max(from, Date.parse('2024-01-01'))), to)) };
  const done = await run(empty);
  assert.equal(done.status, 'SUCCEEDED');
  assert.equal(done.coverage.startVerified, false);
  assert.equal(done.coverage.actualFrom, '2024-01-01');
  // 周一有价 → 其余开市日是缺口；US 在已复核日历内 → 上游覆盖不足；起点之前不计。
  assert.equal(done.coverage.gaps.UPSTREAM_GAP.ranges[0].from, '2024-01-02');
  assert.ok(done.coverage.knownClosedDays > 200);
});

test('覆盖结果区分待核对与待发布', { skip }, async () => {
  const { asset, job } = await submit({ launchDate: new Date('2026-08-03T12:00:00Z') });
  await Price.create({ symbol: 'TEST.US', market: 'US', price: 7, currency: 'USD',
    timestamp: new Date('2026-08-10T04:00:00.000Z') });
  const done = await run(fakeSource());
  assert.equal(done.coverage.pendingDifferenceCount, 1);
  assert.equal(done.counts.retained, 1);
  assert.equal((await Price.findOne({ timestamp: new Date('2026-08-10T04:00:00.000Z') }).lean()).price, 7);

  // 两个交易日后重新评估同一区间：新收盘日尚未抓取 → 待发布。
  const { evaluateHistoryCoverage } = require('@portomind/shared/services/historyCoverage.service');
  const later = await evaluateHistoryCoverage({ asset, from: job.from, to: job.to, startVerified: true,
    now: new Date('2026-08-27T22:00:00Z') });
  assert.deepEqual(later.pendingPublication.ranges, [{ from: '2026-08-26', to: '2026-08-27' }]);
});

test('终点按市场当地收盘与净值发布时间确定', () => {
  const at = (market, iso) => service.latestPublishedDay(market, new Date(iso));
  assert.equal(at('US', '2026-08-25T19:00:00Z'), '2026-08-24'); // 周二 15:00 ET
  assert.equal(at('US', '2026-08-25T20:30:00Z'), '2026-08-25');
  assert.equal(at('CN-SH', '2026-08-25T07:00:00Z'), '2026-08-24'); // 上海 15:00
  assert.equal(at('CN-SH', '2026-08-25T07:30:00Z'), '2026-08-25');
  assert.equal(at('CN-FUND', '2026-08-25T13:00:00Z'), '2026-08-24'); // 上海 21:00
  assert.equal(at('CN-FUND', '2026-08-25T14:00:00Z'), '2026-08-25');
  assert.equal(at('HK', '2026-08-30T12:00:00Z'), '2026-08-28'); // 周日
});

test('Yahoo 区间内无任何行情时返回空列表，而非错误', async () => {
  const yahoo = require('@portomind/shared/fetchers/yahooFetcher');
  const http = { get: async () => ({ data: { chart: { result: [{ meta: { symbol: 'X' }, indicators: { quote: [{}] } }] } } }) };
  assert.deepEqual(await yahoo.fetchHistory('X', new Date('1970-01-01'), new Date('1974-12-31'), http), []);
});

test('采集记录列出全历史重抓并给出逐资产明细', { skip }, async () => {
  const { asset } = await submit();
  await run(fakeSource());
  const records = require('@portomind/shared/services/taskRecords.service');
  const { data } = await records.listTaskRecords({ assetId: String(asset._id) });
  assert.deepEqual(data.map(r => [r.taskName, r.status, r.scope.from, r.scope.to]),
    [['asset-history-refetch', 'SUCCEEDED', '2019-03-01', '2026-08-25']]);
  const [row] = records.buildAssetResults(await TaskRun.findOne().lean());
  assert.deepEqual([row.symbol, row.status], ['TEST.US', 'succeeded']);
});

test('领取调度：默认开启；HISTORY_REFETCH_ENABLED=false 停止领取，待办保留', { skip }, async (t) => {
  const { job } = await submit();
  const cron = require('node-cron');
  const jobs = [];
  t.mock.method(cron, 'schedule', (expression, callback) => { jobs.push({ expression, callback }); return { stop() {} }; });
  const axiosRequests = mockYahoo(t, () => null);
  require('../src/schedulers/historyRefetchScheduler').startHistoryRefetchScheduler();
  assert.equal(jobs[0].expression, '*/20 * * * * *');
  t.after(() => { delete process.env.HISTORY_REFETCH_ENABLED; });

  process.env.HISTORY_REFETCH_ENABLED = 'false';
  await jobs[0].callback();
  assert.equal(axiosRequests.length, 0);
  assert.equal((await service.getHistoryRefetchJob(job.jobId)).status, 'QUEUED');

  process.env.HISTORY_REFETCH_ENABLED = 'true';
  // 提交时刻是固定的 NOW，可能晚于测试机真实时钟：置为已到期。
  await mongoose.connection.collection('historyrefetchjobs').updateMany({}, { $set: { nextAttemptAt: new Date(0) } });
  await jobs[0].callback();
  assert.equal((await service.getHistoryRefetchJob(job.jobId)).status, 'SUCCEEDED');
});

test('分段全部完成但收尾持续失败：任务记失败后仍可重试并完成', { skip }, async (t) => {
  const { job } = await submit();
  const broken = t.mock.method(require('@portomind/shared/models/priceDifference'), 'find', () => { throw new Error('down'); });
  const source = fakeSource();
  let last;
  for (let i = 0; i < 4; i += 1) {
    last = await run(source, { now: new Date(NOW.getTime() + i * 3 * 60 * 1000) }).catch(() => last);
  }
  assert.deepEqual([last.status, last.failedRanges, last.retryable], ['FAILED', [], true]);
  broken.mock.restore();

  const fetched = source.calls.length;
  await service.retryFailedHistoryRefetch(job.jobId, { now: NOW });
  const done = await run(source);
  assert.deepEqual([done.status, done.retryable, source.calls.length], ['SUCCEEDED', false, fetched]);
  assert.ok(done.coverage);
});

test('写库时的瞬时数据库错误按可重试处理，分段不立即失败', { skip }, async () => {
  await submit();
  const { saveHistory } = require('@portomind/shared/services/priceStorage.service');
  let writes = 0;
  const done = await runNextHistoryRefetch({
    fetchHistory: fakeSource().fetchHistory,
    saveHistory: (...args) => {
      writes += 1;
      if (writes === 1) throw new mongoose.mongo.MongoNetworkError('connection reset');
      return saveHistory(...args);
    },
    now: () => NOW,
    sleep: async () => {}
  });
  assert.deepEqual([done.status, done.failedRanges], ['SUCCEEDED', []]);
});

// 驱动 7 在连接池里的套接字已被对端关闭时，写入抛出未包装的套接字错误（没有 Mongo* 名称）
for (const code of ['EPIPE', 'ECONNRESET']) {
  test(`写库时驱动抛出裸 ${code} 按可重试处理`, { skip }, async () => {
    await submit();
    const { saveHistory } = require('@portomind/shared/services/priceStorage.service');
    let writes = 0;
    const done = await runNextHistoryRefetch({
      fetchHistory: fakeSource().fetchHistory,
      saveHistory: (...args) => {
        writes += 1;
        if (writes === 1) throw Object.assign(new Error('This socket has been ended by the other party'), { code });
        return saveHistory(...args);
      },
      now: () => NOW,
      sleep: async () => {}
    });
    assert.deepEqual([done.status, done.failedRanges], ['SUCCEEDED', []]);
  });
}
