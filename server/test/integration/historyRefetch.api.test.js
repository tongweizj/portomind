"use strict";
// #142 全历史重抓与价格差异端点：权限用例无需 MongoDB，数据用例用一次性 mongod。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');

const app = require('../../app');
const { startMongod, available } = require('../../../cron-worker/test/helpers/disposableMongod');
const { installAdminSession, setSessionUser, authHeaders, MEMBER_USER, ADMIN_USER } = require('../helpers/auth');
const Asset = require('@portomind/shared/models/asset');
const Price = require('@portomind/shared/models/price');
const PriceDifference = require('@portomind/shared/models/priceDifference');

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

test('提交、重试与处理差异仅管理员', async () => {
  setSessionUser(MEMBER_USER);
  for (const path of ['/api/history-refetch', '/api/history-refetch/64b000000000000000000001/retry',
    '/api/price-differences/64b000000000000000000001/resolve']) {
    const response = await call('POST', path, {});
    assert.deepEqual([path, response.status, response.body.code], [path, 403, 'FORBIDDEN']);
  }
});

test('提交返回任务标识；按代码或任务号可回查，重复提交返回同一任务', { skip }, async () => {
  const asset = await Asset.create({ symbol: 'TEST.US', name: 'T', market: 'US', currency: 'USD', type: 'stock', active: false });
  const before = await call('GET', '/api/history-refetch?symbol=TEST.US');
  assert.deepEqual(before.body.data, { assetId: String(asset._id), symbol: 'TEST.US', job: null });

  const created = await call('POST', '/api/history-refetch', { assetId: String(asset._id) });
  assert.equal(created.status, 202);
  const { jobId } = created.body.data.job;
  const again = await call('POST', '/api/history-refetch', { assetId: String(asset._id) });
  assert.deepEqual([again.status, again.body.data.created, again.body.data.job.jobId], [202, false, jobId]);
  assert.equal((await call('GET', `/api/history-refetch/${jobId}`)).body.data.status, 'QUEUED');
  assert.equal((await call('GET', `/api/history-refetch?assetId=${asset._id}`)).body.data.job.jobId, jobId);
  assert.equal((await call('GET', '/api/history-refetch?symbol=NOPE.US')).status, 404);
  assert.equal((await call('POST', '/api/history-refetch', { assetId: 'x' })).status, 404);
});

async function seedDifference(day, reason = 'UNKNOWN_SOURCE', incomingCurrency = 'USD') {
  const price = await Price.create({ symbol: 'TEST.US', market: 'US', price: 7, timestamp: new Date(`${day}T04:00:00Z`) });
  return PriceDifference.create({
    symbol: 'TEST.US', businessDay: day, market: 'US', priceId: String(price._id), existingPrice: 7,
    incomingPrice: 10, incomingCurrency, incomingSource: 'HISTORY', reason
  });
}
const history = value => require('@portomind/shared/services/priceStorage.service').saveHistory(
  [{ symbol: 'TEST.US', market: 'US', currency: 'USD', price: value, timestamp: '2026-08-10' }],
  { now: new Date('2026-08-25T22:00:00Z') });
const stored = () => Price.findOne({ symbol: 'TEST.US' }).lean();

test('差异列出日期、旧值与新值；采用抓取价后按自动价参与后续同步', { skip }, async () => {
  const difference = await seedDifference('2026-08-10');
  const list = await call('GET', '/api/price-differences?symbol=TEST.US');
  assert.deepEqual(list.body.data.map(d => [d.id, d.businessDay, d.currentPrice, d.incomingPrice]),
    [[String(difference._id), '2026-08-10', 7, 10]]);

  const stale = await call('POST', `/api/price-differences/${difference._id}/resolve`, { action: 'ADOPT', expectedPrice: 6 });
  assert.deepEqual([stale.status, stale.body.code], [409, 'PRICE_CHANGED']);

  const resolved = await call('POST', `/api/price-differences/${difference._id}/resolve`, { action: 'ADOPT', expectedPrice: 7 });
  assert.equal(resolved.status, 200);
  const price = await stored();
  assert.deepEqual([price.price, price.source, price.locked, price.updatedBy.username], [10, 'HISTORY', false, 'admin']);
  assert.deepEqual(price.corrections.map(c => [c.previousPrice, c.by.username]), [[7, 'admin']]);
  assert.equal((await PriceDifference.findById(difference._id).lean()).status, 'ACCEPTED');
  assert.equal((await call('GET', '/api/price-differences?symbol=TEST.US')).body.data.length, 0);
  assert.equal((await history(10)).unchanged, 1);
  const twice = await call('POST', `/api/price-differences/${difference._id}/resolve`, { action: 'ADOPT', expectedPrice: 10 });
  assert.equal(twice.status, 409);
});

test('保留并锁定旧价后，同步不再改写也不再产生差异', { skip }, async () => {
  const difference = await seedDifference('2026-08-10');
  const resolved = await call('POST', `/api/price-differences/${difference._id}/resolve`,
    { action: 'KEEP_AND_LOCK', expectedPrice: 7 });
  assert.equal(resolved.status, 200);
  assert.deepEqual([(await stored()).price, (await stored()).locked], [7, true]);
  assert.deepEqual((await history(10)).reasons, { LOCKED: 1 });
  assert.equal(await PriceDifference.countDocuments({ status: 'PENDING' }), 0);
});

test('币种不符的来价不可采用；非法动作 400', { skip }, async () => {
  const difference = await seedDifference('2026-08-10', 'CURRENCY_MISMATCH', 'CAD');
  const adopt = await call('POST', `/api/price-differences/${difference._id}/resolve`, { action: 'ADOPT', expectedPrice: 7 });
  assert.deepEqual([adopt.status, adopt.body.code], [409, 'CURRENCY_MISMATCH']);
  const bad = await call('POST', `/api/price-differences/${difference._id}/resolve`, { action: 'X', expectedPrice: 7 });
  assert.equal(bad.status, 400);
});

test('新增启用资产返回排队任务号，停用资产不返回；响应可据此提示任务入口（#143）', { skip }, async () => {
  const body = { symbol: 'NEW', name: 'N', market: 'US', currency: 'USD', type: 'stock' };
  const created = await call('POST', '/api/assets', body);
  assert.equal(created.status, 201);
  assert.equal(created.body.data.historyTask.state, 'QUEUED');
  const located = await call('GET', `/api/history-refetch?assetId=${created.body.data._id}`);
  assert.equal(located.body.data.job.jobId, created.body.data.historyTask.jobId);
  assert.equal(located.body.data.job.origin, 'AUTO');

  const inactive = await call('POST', '/api/assets', { ...body, symbol: 'OFF', active: false });
  assert.equal(inactive.body.data.historyTask, undefined);
});
