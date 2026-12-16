// #140：价格写入端点的管理员权限与手工写入语义（真实认证闸门，模型为内存替身）。
process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-price-api-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const Price = require('@portomind/shared/models/price');
const TaskRun = require('@portomind/shared/models/taskRun');
const storage = require('@portomind/shared/services/priceStorage.service');
const { dateBounds } = require('@portomind/shared/utils/marketTime');
const { installAdminSession, uninstallSessionStub, setSessionUser, authHeaders, ADMIN_USER, MEMBER_USER } = require('../helpers/auth');
const { stubPriceStore } = require('../helpers/priceStore');

let server;
let baseUrl;
test.before(async () => {
  installAdminSession();
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  uninstallSessionStub();
  await new Promise(resolve => server.close(resolve));
});
test.afterEach(() => setSessionUser(ADMIN_USER));

async function request(method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: authHeaders(body ? { 'content-type': 'application/json' } : {}),
    body: body && JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

test('非管理员直接调用任一价格写入端点均 403 且不落库，查询照常', async (t) => {
  const store = stubPriceStore(t);
  const created = t.mock.method(TaskRun, 'create', async () => assert.fail('task must not start'));
  t.mock.method(Price, 'findById', async () => ({ _id: 'p' }));
  setSessionUser(MEMBER_USER);
  const id = '64b0000000000000000000a1';
  for (const [method, path, body] of [
    ['POST', '/api/prices', { symbol: 'VOO', market: 'US', price: 1 }],
    ['PUT', `/api/prices/${id}`, { price: 1 }],
    ['DELETE', `/api/prices/${id}`],
    ['POST', '/api/ops-center/price-sync', {}],
    ['POST', `/api/ops-center/assets/${id}/price-backfill`, {}],
    ['POST', '/api/ops-center/price-backfill', { assetIds: [id] }]
  ]) {
    const response = await request(method, path, body);
    assert.deepEqual([response.status, response.body.code], [403, 'FORBIDDEN'], `${method} ${path}`);
  }
  assert.equal(store.prices.length, 0);
  assert.equal(created.mock.callCount(), 0);
  assert.equal((await request('GET', `/api/prices/${id}`)).status, 200);
});

test('管理员手工写入按业务日归并、记录操作人并受保护；服务端字段不可由请求体指定', async (t) => {
  const store = stubPriceStore(t);
  const body = { symbol: 'VOO', market: 'US', currency: 'USD', timestamp: '2026-08-24' };
  const first = await request('POST', '/api/prices', { ...body, price: 100, source: 'HISTORY', updatedBy: { id: 'x' } });
  assert.equal(first.status, 201);
  assert.deepEqual([first.body.data.source, first.body.data.updatedBy.username, first.body.data.timestamp],
    ['MANUAL', 'admin', dateBounds('2026-08-24').start.toISOString()]);
  const second = await request('POST', '/api/prices', { ...body, price: 101, locked: true });
  assert.equal(second.body.data._id, first.body.data._id);
  assert.deepEqual([store.prices.length, store.prices[0].price, store.prices[0].locked], [1, 101, true]);

  const auto = await storage.saveLatest({ symbol: 'VOO', market: 'US', price: 5, timestamp: new Date('2026-08-24T20:00:00Z') });
  assert.equal(auto.outcome, 'retained');

  const updated = await request('PUT', `/api/prices/${first.body.data._id}`, { price: 102, source: 'DAILY' });
  assert.deepEqual([updated.body.data.price, updated.body.data.source], [102, 'MANUAL']);
});

test('更正日期不得挤占已有价格的业务日', async (t) => {
  const store = stubPriceStore(t);
  const row = day => store.seed({ symbol: 'VOO.US', market: 'US', price: 1, timestamp: dateBounds(day).start });
  const source = row('2026-08-24');
  row('2026-08-25');
  const response = await request('PUT', `/api/prices/${source._id}`, { timestamp: '2026-08-25' });
  assert.deepEqual([response.status, response.body.code], [409, 'PRICE_DAY_OCCUPIED']);
  const moved = await request('PUT', `/api/prices/${source._id}`, { timestamp: '2026-08-26' });
  assert.equal(moved.body.data.timestamp, dateBounds('2026-08-26').start.toISOString());
});

test('手工写入校验价格与锁定字段', async (t) => {
  stubPriceStore(t);
  t.mock.method(require('@portomind/shared/models/asset'), 'distinct', async () => []);
  assert.equal((await request('POST', '/api/prices', { symbol: 'VOO', market: 'US' })).status, 400);
  assert.equal((await request('POST', '/api/prices', { symbol: 'VOO', price: -1 })).status, 400);
  assert.equal((await request('POST', '/api/prices', { symbol: 'VOO', price: 1, locked: 'yes' })).status, 400);
});
