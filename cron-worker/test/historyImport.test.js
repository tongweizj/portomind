"use strict";
// #143 新增 / 首次启用 / 上市日期补齐后的自动导入：经资产服务与 Worker 领取入口对一次性 mongod 验证。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');

const { startMongod, available } = require('./helpers/disposableMongod');
const Asset = require('@portomind/shared/models/asset');
const HistoryRefetchJob = require('@portomind/shared/models/historyRefetchJob');
const assetService = require('@portomind/shared/services/asset.service');
const refetch = require('@portomind/shared/services/historyRefetch.service');
const imports = require('@portomind/shared/services/historyImport.service');
const { runNextHistoryRefetch } = require('@portomind/shared/tasks/assetHistoryRefetch');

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

const input = (extra = {}) => ({ symbol: 'TEST', name: 'Test', market: 'US', currency: 'USD', type: 'stock', ...extra });
const jobs = () => HistoryRefetchJob.find().sort({ createdAt: 1, _id: 1 }).lean();

/** 行情源替身：`since` 起每个周一一条价格，记录请求过的区间。 */
function fakeSource({ since = '2000-01-01' } = {}) {
  const calls = [];
  const fetchHistory = async (asset, from, to) => {
    calls.push([from.toISOString().slice(0, 10), to.toISOString().slice(0, 10)]);
    const records = [];
    const start = Math.max(Date.parse(from.toISOString().slice(0, 10)), Date.parse(since));
    for (let t = start + 12 * 3600000; t <= to.getTime(); t += 86400000) {
      if (new Date(t).getUTCDay() === 1) {
        records.push({ symbol: asset.symbol, market: asset.market, price: 10, timestamp: new Date(t) });
      }
    }
    return records;
  };
  return { calls, fetchHistory };
}
/** 行情源替身：`since` 起每个工作日一条价格。 */
function dailySource({ since = '2000-01-01' } = {}) {
  const calls = [];
  const fetchHistory = async (asset, from, to) => {
    calls.push([from.toISOString().slice(0, 10), to.toISOString().slice(0, 10)]);
    const records = [];
    const start = Math.max(Date.parse(from.toISOString().slice(0, 10)), Date.parse(since));
    for (let t = start + 12 * 3600000; t <= to.getTime(); t += 86400000) {
      if (new Date(t).getUTCDay() % 6 !== 0) {
        records.push({ symbol: asset.symbol, market: asset.market, price: 10, timestamp: new Date(t) });
      }
    }
    return records;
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

test('新增启用资产立即保存并登记一次首次导入', { skip }, async () => {
  const asset = await assetService.createAsset(input({ launchDate: '2019-03-01' }));
  const [job, ...rest] = await jobs();
  assert.equal(rest.length, 0);
  assert.deepEqual([job.assetId, job.origin, job.from, job.startVerified], [String(asset._id), 'AUTO', '2019-03-01', true]);
  assert.deepEqual(asset.historyTask, undefined);
  assert.deepEqual(asset.toJSON().historyTask, { state: 'QUEUED', jobId: String(job._id) });
  await imports.settlePendingHistoryImports();
  assert.equal((await jobs()).length, 1);
});

test('新增停用资产没有任务；首次启用登记且仅登记一次', { skip }, async () => {
  const { _id } = await assetService.createAsset(input({ active: false }));
  await imports.settlePendingHistoryImports();
  assert.equal((await jobs()).length, 0);
  await assetService.updateAsset(_id, { active: true });
  assert.equal((await jobs()).length, 1);
  await assetService.updateAsset(_id, { active: true });
  await work(fakeSource());
  await assetService.updateAsset(_id, { active: false });
  await assetService.updateAsset(_id, { active: true });
  await imports.settlePendingHistoryImports();
  assert.equal((await jobs()).length, 1);
});

test('存量资产不自动导入：启用、补齐上市日期都不登记任务', { skip }, async () => {
  const { _id } = await Asset.create(input({ symbol: 'OLD.US', active: false }));
  await assetService.updateAsset(_id, { active: true });
  await assetService.updateAsset(_id, { launchDate: '2019-03-01' });
  await imports.settlePendingHistoryImports();
  assert.equal((await jobs()).length, 0);
});

test('保存与排队之间中断：资产保留，Worker 补登记一次并继续执行', { skip }, async (t) => {
  const broken = t.mock.method(HistoryRefetchJob, 'create', async () => { throw new Error('connection lost'); });
  const asset = await assetService.createAsset(input());
  assert.deepEqual(asset.toJSON().historyTask, { state: 'PENDING' });
  assert.equal(await Asset.countDocuments(), 1);
  assert.equal((await jobs()).length, 0);
  broken.mock.restore();

  await Promise.all([imports.settlePendingHistoryImports(), imports.settlePendingHistoryImports()]);
  assert.equal((await jobs()).length, 1);
  const done = await work(fakeSource());
  assert.equal(done.status, 'SUCCEEDED');
  assert.equal(done.startVerified, false);
});

test('任务已登记但意图未清除即中断：任务结束后补登记不重复', { skip }, async (t) => {
  const broken = t.mock.method(Asset, 'updateOne', async () => { throw new Error('connection lost'); });
  await assetService.createAsset(input());
  assert.equal((await jobs()).length, 1);
  broken.mock.restore();
  await work(fakeSource());
  await imports.settlePendingHistoryImports();
  assert.equal((await jobs()).length, 1);
});

test('补齐上市日期后重新评估，只补采首个有价日之前新发现的缺口', { skip }, async () => {
  const { _id } = await assetService.createAsset(input());
  await work(dailySource({ since: '2021-01-04' }));

  const saved = await assetService.updateAsset(_id, { launchDate: '2019-03-01' });
  assert.equal(saved.toJSON().historyTask.state, 'QUEUED');
  const source = dailySource();
  const done = await work(source);
  assert.deepEqual(source.calls, [['2019-03-01', '2020-12-31']]); // 元旦与周末不抓
  assert.deepEqual([done.origin, done.status, done.from, done.startVerified], ['AUTO', 'SUCCEEDED', '2019-03-01', true]);
  assert.equal(done.coverage.startVerified, true);
  assert.equal(done.coverage.actualFrom, '2019-03-01');

  await assetService.updateAsset(_id, { launchDate: '2019-03-01' });
  await imports.settlePendingHistoryImports();
  assert.equal((await jobs()).length, 2);
});

test('上市日期晚于已有首价：不抓取，仅重算覆盖结果', { skip }, async () => {
  const { _id } = await assetService.createAsset(input());
  await work(dailySource({ since: '2021-01-04' }));
  await assetService.updateAsset(_id, { launchDate: '2021-01-04' });
  const source = dailySource();
  const done = await work(source);
  assert.deepEqual(source.calls, []);
  assert.deepEqual([done.status, done.progress.total, done.coverage.startVerified], ['SUCCEEDED', 0, true]);
});

test('首次导入仍在执行时补齐日期：结束后再重新评估', { skip }, async () => {
  const { _id } = await assetService.createAsset(input());
  await assetService.updateAsset(_id, { launchDate: '2019-03-01' });
  await imports.settlePendingHistoryImports();
  assert.equal((await jobs()).length, 1);
  await work(fakeSource({ since: '2021-01-04' }));
  await imports.settlePendingHistoryImports();
  assert.equal((await jobs()).length, 2);
});

test('上市日期抓取 CLI 写入的日期同样触发重新评估', { skip }, async () => {
  await assetService.createAsset(input());
  await work(fakeSource({ since: '2021-01-04' }));
  const { backfillLaunchDates } = require('@portomind/shared/tasks/launchDateFetch');
  await backfillLaunchDates({
    apply: true,
    dependencies: { fetchDate: async () => ({ launchDate: new Date('2019-03-01T12:00:00Z') }) }
  });
  await imports.settlePendingHistoryImports();
  assert.deepEqual((await jobs()).map(job => job.from), ['1970-01-01', '2019-03-01']);
});

test('领取调度先补登记再执行', { skip }, async (t) => {
  const broken = t.mock.method(HistoryRefetchJob, 'create', async () => { throw new Error('down'); });
  await assetService.createAsset(input({ launchDate: '2024-01-02' }));
  broken.mock.restore();
  const cron = require('node-cron');
  let tick;
  t.mock.method(cron, 'schedule', (expression, callback) => { tick = callback; return { stop() {} }; });
  const axios = require('axios');
  t.mock.method(axios, 'get', async () => ({ data: { chart: { result: [{ meta: {}, indicators: { quote: [{}] } }] } } }));
  require('../src/schedulers/historyRefetchScheduler').startHistoryRefetchScheduler();
  await tick();
  const [job] = await jobs();
  assert.equal(job.status, 'SUCCEEDED');
});

for (const running of [false, true]) {
  test(`${running ? '执行中' : '排队中'}的零分段自动任务不顶替手工全历史重抓`, { skip }, async () => {
    const { _id } = await assetService.createAsset(input());
    await work(dailySource({ since: '2021-01-04' }));
    await assetService.updateAsset(_id, { launchDate: '2021-01-04' });
    await imports.settlePendingHistoryImports();
    const [, auto] = await jobs();
    assert.equal(auto.segments.length, 0);
    if (running) {
      // 已被领取（租约过期后由下一次领取继续）。
      await HistoryRefetchJob.updateOne({ _id: auto._id },
        { $set: { status: 'RUNNING', leaseOwner: 'gone', leaseExpiresAt: new Date(0) } });
    }

    const submitted = await refetch.enqueueHistoryRefetch({ assetId: String(_id) });
    assert.equal(submitted.job.jobId, String(auto._id));
    const source = dailySource({ since: '2021-01-04' });
    const done = await work(source);
    assert.equal(source.calls[0][0], '2021-01-04');
    assert.equal(done.status, 'SUCCEEDED');
    assert.ok(done.counts.unchanged > 100);
    assert.equal((await jobs()).length, 2);
  });
}

test('重试中的任务只有失败分段：此时提交全历史重抓仍重抓全部区间', { skip }, async () => {
  const { _id } = await assetService.createAsset(input({ launchDate: '2019-03-01' }));
  const source = fakeSource();
  const failing = {
    fetchHistory: async (asset, from, to) => {
      if (from.getUTCFullYear() >= 2024) throw Object.assign(new Error('bad'), { category: 'UPSTREAM' });
      return source.fetchHistory(asset, from, to);
    }
  };
  const partial = await work(failing);
  assert.equal(partial.status, 'PARTIAL');
  await refetch.retryFailedHistoryRefetch(partial.jobId);
  const submitted = await refetch.enqueueHistoryRefetch({ assetId: String(_id) });
  assert.equal(submitted.job.jobId, partial.jobId);
  const again = fakeSource();
  await work(again);
  assert.equal(again.calls[0][0], '2019-03-01');
});

test('补齐上市日期后，首个有价日之后经日历确认的缺口也补采', { skip }, async () => {
  const { _id } = await assetService.createAsset(input());
  // 首次导入缺 2024-03 整月。
  const full = dailySource();
  await work({
    fetchHistory: async (...args) => (await full.fetchHistory(...args))
      .filter(record => !record.timestamp.toISOString().startsWith('2024-03'))
      .filter(record => record.timestamp >= new Date('2021-01-04'))
  });
  await assetService.updateAsset(_id, { launchDate: '2019-03-01' });
  const source = dailySource();
  await work(source);
  assert.deepEqual(source.calls, [['2019-03-01', '2020-12-31'], ['2024-03-01', '2024-03-28']]);
});
