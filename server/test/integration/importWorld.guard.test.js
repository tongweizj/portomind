// #205：importWorld 对「会访问数据库却未被接管」的模型方法立即失败，而不是等 Mongoose 缓冲 10 秒后被吞掉。
const test = require('node:test');
const assert = require('node:assert/strict');
const Asset = require('@portomind/shared/models/asset');
const Portfolio = require('@portomind/shared/models/portfolio');
const Price = require('@portomind/shared/models/price');
const { installImportWorld } = require('../helpers/importWorld');

test('未接管的数据库方法：毫秒级抛错并指出模型与方法', async (t) => {
  const world = installImportWorld(t, {});
  const started = Date.now();
  await assert.rejects(async () => Portfolio.distinct('name'), /importWorld: Portfolio\.distinct 未接管/);
  assert.throws(() => Price.aggregate([]), /importWorld: Price\.aggregate 未接管/);
  assert.ok(Date.now() - started < 500, '不得等待 Mongoose 缓冲超时');
  assert.equal(world.unmockedCalls.length, 2);
  world.unmockedCalls.length = 0; // 本用例就是要触发它；清空以免 t.after 把本用例判为失败
});

test('已接管的方法照常工作，不被兜底覆盖', async (t) => {
  installImportWorld(t, { assets: [{ _id: 'a1', symbol: 'AAA.US', market: 'US', currency: 'USD', active: true }] });
  const found = await Asset.find({ symbol: 'AAA.US' }).lean();
  assert.equal(found.length, 1);
});

test('用例自行 mock 的方法不被兜底覆盖', async (t) => {
  t.mock.method(Portfolio, 'distinct', async () => ['custom']);
  const world = installImportWorld(t, {});
  assert.deepEqual(await Portfolio.distinct('name'), ['custom']);
  assert.equal(world.unmockedCalls.length, 0);
});
