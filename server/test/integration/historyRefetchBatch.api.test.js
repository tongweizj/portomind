"use strict";
// #144 重抓全部启用资产端点：权限用例无需 MongoDB，数据用例用一次性 mongod。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');

const app = require('../../app');
const { startMongod, available } = require('../../../cron-worker/test/helpers/disposableMongod');
const { installAdminSession, setSessionUser, authHeaders, MEMBER_USER, ADMIN_USER } = require('../helpers/auth');
const Asset = require('@portomind/shared/models/asset');

const skip = available ? false : 'mongod 不可用';
let server;
let base;
let mongod;

before(async () => {
  installAdminSession();
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  mongod = await startMongod();
  if (mongod) await mongoose.connect(mongod.uri);
});
after(async () => {
  server.close();
  if (!mongod) return;
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(async () => {
  setSessionUser(ADMIN_USER);
  if (!mongod) return;
  await mongoose.connection.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map(model => model.syncIndexes()));
});

async function call(method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, body: await response.json() };
}

test('预览、确认与重试仅管理员', async () => {
  setSessionUser(MEMBER_USER);
  for (const [method, path] of [
    ['GET', '/api/history-refetch-batches/preview'],
    ['POST', '/api/history-refetch-batches'],
    ['POST', '/api/history-refetch-batches/64b000000000000000000001/retry']
  ]) {
    const response = await call(method, path, method === 'POST' ? {} : undefined);
    assert.deepEqual([path, response.status, response.body.code], [path, 403, 'FORBIDDEN']);
  }
});

test('预览数量、确认返回运行号（忽略客户端名单），刷新后从采集记录回查', { skip }, async () => {
  const empty = await call('POST', '/api/history-refetch-batches', {});
  assert.deepEqual([empty.status, empty.body.code], [400, 'NO_ACTIVE_ASSETS']);
  await Asset.create([
    { symbol: 'A.US', name: 'A', market: 'US', currency: 'USD', type: 'stock' },
    { symbol: 'B.US', name: 'B', market: 'US', currency: 'USD', type: 'stock' }
  ]);
  const preview = await call('GET', '/api/history-refetch-batches/preview');
  assert.deepEqual(preview.body.data, { assetCount: 2, activeRunId: null });

  const created = await call('POST', '/api/history-refetch-batches', { assetIds: [] });
  assert.deepEqual([created.status, created.body.data.created, created.body.data.assetCount], [202, true, 2]);
  const { runId } = created.body.data;

  const list = await call('GET', '/api/ops-center/task-runs?taskName=asset-history-refetch-batch');
  assert.deepEqual(list.body.data.map(row => [row.runId, row.status]), [[runId, 'RUNNING']]);
  const detail = await call('GET', `/api/ops-center/task-runs/${runId}`);
  assert.deepEqual(detail.body.data.assetResults.map(row => [row.symbol, row.status]),
    [['A.US', 'pending'], ['B.US', 'pending']]);
  const retry = await call('POST', `/api/history-refetch-batches/${runId}/retry`, {});
  assert.deepEqual([retry.status, retry.body.code], [409, 'BATCH_RUNNING']);
  assert.equal((await call('POST', '/api/history-refetch-batches/x/retry', {})).status, 404);
});
