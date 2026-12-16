"use strict";
// #144 重抓全部启用资产：经公开接口（预览 / 确认 / 队列执行 / 采集记录）对一次性 mongod 验证，行情源为替身。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');

const { startMongod, available } = require('./helpers/disposableMongod');
const Asset = require('@portomind/shared/models/asset');
const Price = require('@portomind/shared/models/price');
const PriceDifference = require('@portomind/shared/models/priceDifference');
const TaskRun = require('@portomind/shared/models/taskRun');
const batches = require('@portomind/shared/services/historyRefetchBatch.service');
const jobs = require('@portomind/shared/services/historyRefetch.service');
const records = require('@portomind/shared/services/taskRecords.service');
const { drainHistoryRefetchQueue } = require('@portomind/shared/tasks/assetHistoryRefetchBatch');

const skip = available ? false : 'mongod 不可用';
const NOW = new Date('2026-08-25T22:00:00.000Z');
const later = minutes => new Date(NOW.getTime() + minutes * 60000);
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
  if (!mongod) return;
  await mongoose.connection.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map(model => model.syncIndexes()));
});

const assetDoc = (symbol, extra = {}) => ({
  symbol, name: symbol, market: 'US', currency: 'USD', type: 'stock',
  launchDate: new Date('2026-08-03T12:00:00.000Z'), ...extra
});
const createAssets = (...symbols) => Asset.insertMany(symbols.map(symbol => assetDoc(symbol)));

/** 行情源替身：区间内每个周一一条价格；记录请求过的 (symbol, from)。 */
function fakeSource(fail = () => null) {
  const calls = [];
  const fetchHistory = async (asset, from, to) => {
    calls.push([asset.symbol, from.toISOString().slice(0, 10)]);
    const fault = fail(asset, from);
    if (fault) throw fault;
    const result = [];
    for (let t = Date.parse(`${from.toISOString().slice(0, 10)}T12:00:00Z`); t <= to.getTime(); t += 86400000) {
      if (new Date(t).getUTCDay() === 1) {
        result.push({ symbol: asset.symbol, market: asset.market, currency: asset.currency, price: 10, timestamp: new Date(t) });
      }
    }
    return result;
  };
  return { calls, fetchHistory };
}
const drain = (source, { now = NOW, ...options } = {}) => drainHistoryRefetchQueue({
  fetchHistory: source.fetchHistory, now: () => now, sleep: async () => {}, ...options
});
const submit = () => batches.submitHistoryRefetchBatch({ operator: ADMIN, now: NOW });
const runOf = runId => TaskRun.findById(runId).lean();
const rowsOf = async runId => records.buildAssetResults(await runOf(runId));
const summary = async runId => (await rowsOf(runId)).map(row => [row.symbol, row.status, row.reason]);

test('预览只给启用资产数量；确认固定名单，超过 500 只仍完整分批执行', { skip }, async () => {
  const symbols = Array.from({ length: 510 }, (_, i) => `S${String(i).padStart(3, '0')}.US`);
  await createAssets(...symbols);
  await Asset.create(assetDoc('OFF.US', { active: false }));
  assert.deepEqual(await batches.previewHistoryRefetchBatch(), { assetCount: 510, activeRunId: null });
  assert.equal(await TaskRun.countDocuments(), 0);

  const submitted = await submit();
  assert.deepEqual([submitted.created, submitted.assetCount], [true, 510]);
  await Asset.create(assetDoc('NEW.US')); // 确认之后新增的资产不进本批
  await drain(fakeSource());

  const run = await runOf(submitted.runId);
  assert.deepEqual([run.status, run.totalCount, run.successCount, run.failureCount, run.lockKey],
    ['SUCCEEDED', 510, 510, 0, undefined]);
  assert.deepEqual((await rowsOf(submitted.runId)).map(row => row.symbol), symbols);
});

test('提交后停用或删除的资产跳过并注明原因；已有全历史任务复用', { skip }, async () => {
  const [a, b, c] = await createAssets('A.US', 'B.US', 'C.US');
  const manual = await jobs.enqueueHistoryRefetch({ assetId: String(c._id), now: NOW });
  const { runId } = await submit();
  await Asset.updateOne({ _id: a._id }, { active: false });
  await Asset.deleteOne({ _id: b._id });
  const source = fakeSource();
  await drain(source);

  assert.deepEqual(await summary(runId), [
    ['A.US', 'skipped', 'ASSET_INACTIVE'], ['B.US', 'skipped', 'ASSET_DELETED'], ['C.US', 'succeeded', null]
  ]);
  assert.equal((await runOf(runId)).status, 'PARTIAL');
  assert.deepEqual(source.calls, [['C.US', '2026-08-03']]);
  assert.equal((await rowsOf(runId))[2].childRunId, (await jobs.getHistoryRefetchJob(manual.job.jobId)).runId);
});

test('重复确认返回进行中的批次；已有区间补缺时等待；Worker 重启后继续', { skip }, async () => {
  const assets = await createAssets('A.US', 'B.US');
  const holder = await TaskRun.create({ taskName: 'asset-history-backfill', runKey: 'manual:x', status: 'RUNNING',
    startedAt: new Date(), lockKey: `ops:asset-backfill:${assets[0]._id}` });
  const { runId } = await submit();
  const again = await submit();
  assert.deepEqual([again.created, again.runId], [false, runId]);
  assert.equal((await batches.previewHistoryRefetchBatch()).activeRunId, runId);

  await drain(fakeSource());
  assert.deepEqual(await summary(runId), [['A.US', 'running', null], ['B.US', 'succeeded', null]]);
  const waiting = await runOf(runId);
  assert.deepEqual([waiting.status, waiting.progress.completed, waiting.progress.total], ['RUNNING', 1, 2]);

  await TaskRun.updateOne({ _id: holder._id }, { $set: { status: 'SUCCEEDED' }, $unset: { lockKey: 1 } });
  await drain(fakeSource(), { now: later(2) }); // 新的一轮只依赖库内状态
  assert.equal((await runOf(runId)).status, 'SUCCEEDED');
});

test('已入队、尚在等待的资产被停用：执行时跳过', { skip }, async () => {
  const [a] = await createAssets('A.US');
  const holder = await TaskRun.create({ taskName: 'asset-history-backfill', runKey: 'manual:x', status: 'RUNNING',
    startedAt: new Date(), lockKey: `ops:asset-backfill:${a._id}` });
  const { runId } = await submit();
  const source = fakeSource();
  await drain(source);
  await Asset.updateOne({ _id: a._id }, { active: false });
  await TaskRun.updateOne({ _id: holder._id }, { $set: { status: 'SUCCEEDED' }, $unset: { lockKey: 1 } });
  await drain(source, { now: later(2) });
  assert.deepEqual(await summary(runId), [['A.US', 'skipped', 'ASSET_INACTIVE']]);
  assert.equal(source.calls.length, 0);
});

test('个别资产失败不阻塞其余；重试只处理失败资产的失败区间，不产生重复也不覆盖手工价', { skip }, async () => {
  await createAssets('A.US', 'B.US');
  await Price.create({ symbol: 'A.US', market: 'US', price: 999, source: 'MANUAL',
    timestamp: new Date('2026-08-10T04:00:00.000Z') });
  const { runId } = await submit();
  const bad = Object.assign(new Error('bad payload'), { category: 'INVALID_RESPONSE', retryable: false });
  await drain(fakeSource(asset => (asset.symbol === 'A.US' ? bad : null)));
  assert.deepEqual(await summary(runId), [['A.US', 'failed', 'INVALID_RESPONSE'], ['B.US', 'succeeded', null]]);
  const first = await runOf(runId);
  assert.deepEqual([first.status, first.failures.map(f => f.item)], ['PARTIAL', ['A.US']]);
  const written = await Price.countDocuments();

  const retried = await batches.retryHistoryRefetchBatch(runId, { operator: ADMIN, now: NOW });
  assert.equal(retried.assetCount, 1);
  const source = fakeSource();
  await drain(source);
  assert.deepEqual(source.calls, [['A.US', '2026-08-03']]);
  assert.deepEqual(await summary(retried.runId), [['A.US', 'succeeded', null]]);
  assert.equal((await runOf(retried.runId)).result.retryOf, runId);
  assert.equal(await Price.countDocuments(), written + 3);
  assert.equal((await Price.findOne({ price: 999 }).lean()).source, 'MANUAL');
  await assert.rejects(batches.retryHistoryRefetchBatch(retried.runId, {}), { code: 'NOTHING_TO_RETRY' });
});

test('分段之外持续抛错的任务达到上限后记失败，批次照常结束且可重试', { skip }, async (t) => {
  await createAssets('A.US', 'B.US');
  const { runId } = await submit();
  const find = PriceDifference.find;
  t.mock.method(PriceDifference, 'find', function (filter, ...rest) {
    if (filter.symbol === 'A.US') throw new Error('corrupt row'); // 覆盖评估阶段抛错
    return find.call(this, filter, ...rest);
  });
  const source = fakeSource();
  let minutes = 0;
  for (let tick = 0; tick < 8 && (await runOf(runId)).status === 'RUNNING'; tick += 1) {
    await drain(source, { now: later(minutes += 3) }).catch(() => {});
  }
  assert.deepEqual(await summary(runId), [['A.US', 'failed', 'ATTEMPTS_EXHAUSTED'], ['B.US', 'succeeded', null]]);
  t.mock.restoreAll();
  const retried = await batches.retryHistoryRefetchBatch(runId, { now: later(minutes) });
  await drain(fakeSource(), { now: later(minutes) });
  assert.deepEqual(await summary(retried.runId), [['A.US', 'succeeded', null]]);
});

test('没有启用资产时拒绝提交；采集记录按批次与资产可回查', { skip }, async () => {
  await assert.rejects(submit(), { code: 'NO_ACTIVE_ASSETS' });
  const [a] = await createAssets('A.US');
  const { runId } = await submit();
  await drain(fakeSource());
  const { data } = await records.listTaskRecords({ taskName: 'asset-history-refetch-batch', assetId: String(a._id) });
  assert.deepEqual(data.map(row => [row.runId, row.status, row.scope.assetCount]), [[runId, 'SUCCEEDED', 1]]);
});
