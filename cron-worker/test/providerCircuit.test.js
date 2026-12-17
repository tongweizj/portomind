// #147 熔断期间的任务行为：经真实的行情链路（HTTP 为替身）与一次性 mongod 观察。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
const axios = require('axios');

const { startMongod, available } = require('./helpers/disposableMongod');
const Asset = require('@portomind/shared/models/asset');
const TaskRun = require('@portomind/shared/models/taskRun');
const service = require('@portomind/shared/services/historyRefetch.service');
const batches = require('@portomind/shared/services/historyRefetchBatch.service');
const { drainHistoryRefetchQueue } = require('@portomind/shared/tasks/assetHistoryRefetchBatch');
const { syncActiveAssetPrices } = require('@portomind/shared/tasks/dailySync');
const { configureProviderGate, resetProviderGate } = require('@portomind/shared/fetchers/providerGate');

const skip = available ? false : 'mongod 不可用';
const NOW = new Date('2026-08-25T22:00:00.000Z');
const COOLDOWN = 5 * 60 * 1000;
let elapsed = 0;

let mongod;
before(async () => {
  mongod = await startMongod();
  if (mongod) await mongoose.connect(mongod.uri);
});
after(async () => {
  if (!mongod) return;
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(async () => {
  elapsed = 0;
  resetProviderGate();
  configureProviderGate({
    now: () => elapsed, minIntervalMs: { EASTMONEY: 0, TIANTIAN: 0, YAHOO: 0 }, threshold: 3, cooldownMs: COOLDOWN
  });
  if (!mongod) return;
  await mongoose.connection.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map(model => model.syncIndexes()));
});

const usAsset = (symbol, extra = {}) => ({
  symbol, name: symbol, market: 'US', currency: 'USD', type: 'stock',
  launchDate: new Date('2019-03-01T12:00:00.000Z'), ...extra
});
const fund = { symbol: '000001.CN', name: 'F', market: 'CN-FUND', currency: 'CNY', type: 'fund',
  launchDate: new Date('2026-08-03T12:00:00.000Z') };

/** 天天基金恒可用；Yahoo 按 state.yahooDown 返回 429，且 2024 年以前的分段始终可用。 */
function mockProviders(t, state) {
  const requests = [];
  t.mock.method(axios, 'get', async (url, { params }) => {
    if (url.includes('lsjz')) {
      requests.push({ provider: 'TIANTIAN' });
      if (state.tiantianDown) throw Object.assign(new Error('bad gateway'), { response: { status: 502 } });
      return { data: { TotalCount: 1, Data: { LSJZList: [{ FSRQ: '2026-08-24', DWJZ: '1.5' }] } } };
    }
    const from = new Date(params.period1 * 1000).toISOString().slice(0, 10);
    requests.push({ provider: 'YAHOO', from });
    if (state.yahooDown && from >= state.yahooDown) {
      throw Object.assign(new Error('Too Many Requests'), { response: { status: 429 } });
    }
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

const enqueue = async (doc) => {
  const asset = await Asset.create(doc);
  return (await service.enqueueHistoryRefetch({ assetId: String(asset._id), now: NOW })).job.jobId;
};
const drain = () => drainHistoryRefetchQueue({ now: () => new Date(NOW.getTime() + elapsed), sleep: async () => {} });
const jobOf = id => service.getHistoryRefetchJob(id);

test('熔断期间全历史任务保留未完成分段且不记失败，其他数据源照常，恢复后只续做', { skip }, async (t) => {
  const state = { yahooDown: '2024-01-01' };
  const requests = mockProviders(t, state);
  const first = await enqueue(usAsset('AAA.US'));
  const second = await enqueue(usAsset('BBB.US'));
  const other = await enqueue(fund);
  await drain();

  const stalled = await jobOf(first);
  assert.deepEqual([stalled.status, stalled.progress, stalled.failedRanges], ['QUEUED', { completed: 1, total: 2 }, []]);
  assert.equal(stalled.error.category, 'CIRCUIT_OPEN');
  const waiting = await jobOf(second);
  assert.deepEqual([waiting.status, waiting.progress.completed, waiting.error.category], ['QUEUED', 0, 'CIRCUIT_OPEN']);
  assert.equal((await jobOf(other)).status, 'SUCCEEDED');
  // 熔断开启后不再向 Yahoo 发请求；排队中的同源任务不产生运行记录。
  assert.equal(requests.filter(r => r.provider === 'YAHOO').length, 1 + 3);
  const runs = await TaskRun.find({ 'result.symbol': 'AAA.US' }).lean();
  assert.deepEqual(runs.map(r => [r.status, r.failures[0].category]), [['PARTIAL', 'CIRCUIT_OPEN']]);
  assert.equal(await TaskRun.countDocuments({ 'result.symbol': 'BBB.US' }), 0);

  // 冷却后试探仍失败：继续等待，不消耗分段尝试与中断次数。
  elapsed += 2 * COOLDOWN;
  await drain();
  const raw = await mongoose.connection.collection('historyrefetchjobs').findOne({ symbol: 'AAA.US' });
  assert.deepEqual([raw.status, raw.segments[1].status, raw.segments[1].attempts, raw.interruptions],
    ['QUEUED', 'PENDING', 0, 0]);

  state.yahooDown = null;
  elapsed += 3 * COOLDOWN;
  requests.length = 0;
  await drain();
  const done = await jobOf(first);
  assert.deepEqual([done.status, done.error], ['SUCCEEDED', null]);
  assert.equal((await jobOf(second)).status, 'SUCCEEDED');
  assert.deepEqual([...new Set(requests.map(r => r.from))], ['2024-01-01']); // 只续做未完成分段
});

test('批量重抓中被熔断数据源的资产不占住队列名额', { skip }, async (t) => {
  const state = { yahooDown: '1970-01-01' };
  mockProviders(t, state);
  await Asset.insertMany(['A', 'B', 'C', 'D', 'E', 'F'].map(name => usAsset(`${name}.US`)));
  await Asset.create(fund);
  const { runId } = await batches.submitHistoryRefetchBatch({ operator: { id: 'u1', username: 'admin' }, now: NOW });
  await drain();
  const statusOf = async () => (await TaskRun.findById(runId).lean()).result.assets.map(a => [a.symbol, a.status]);
  assert.equal(new Map(await statusOf()).get('000001.CN'), 'succeeded');

  state.yahooDown = null;
  elapsed += 3 * COOLDOWN;
  await drain();
  assert.equal((await TaskRun.findById(runId).lean()).status, 'SUCCEEDED');
});

test('日常同步：熔断后不再请求该数据源，结果给出原因', async (t) => {
  const requests = mockProviders(t, { tiantianDown: true });
  const assets = ['000001', '000002', '000003'].map(code => ({ ...fund, symbol: `${code}.CN` }));
  const summary = await syncActiveAssetPrices({
    getActiveAssets: async () => assets, isMarketOpenOn: async () => true, saveLatest: async () => ({})
  });
  assert.equal(requests.length, 3);
  assert.deepEqual(summary.circuitOpened, ['TIANTIAN']);
  assert.deepEqual(summary.assets.map(a => a.reason), ['CIRCUIT_OPEN', 'CIRCUIT_OPEN', 'CIRCUIT_OPEN']);
});
