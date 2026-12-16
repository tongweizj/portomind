// #141：资产绑定的手工补录 / 更正端点（真实认证闸门与写入规则，模型为内存替身）。
process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-manual-price-logs');
process.env.PRICE_OVERWRITE_ENABLED = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const Asset = require('@portomind/shared/models/asset');
const storage = require('@portomind/shared/services/priceStorage.service');
const { dateBounds, todayString } = require('@portomind/shared/utils/marketTime');
const { installAdminSession, uninstallSessionStub, setSessionUser, authHeaders, ADMIN_USER, MEMBER_USER } = require('../helpers/auth');
const { stubPriceStore } = require('../helpers/priceStore');

const ASSET_ID = '64b0000000000000000000c1';
const ASSET = { _id: ASSET_ID, symbol: 'VOO.US', name: 'Vanguard S&P 500', market: 'US', currency: 'USD' };
const DAY = '2026-08-24';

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

function setup(t) {
  const store = stubPriceStore(t);
  t.mock.method(Asset, 'findById', id => ({ lean: async () => (id === ASSET_ID ? ASSET : null) }));
  return store;
}

async function request(method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: authHeaders(body ? { 'content-type': 'application/json' } : {}),
    body: body && JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

const save = (body, id = ASSET_ID) => request('POST', `/api/assets/${id}/manual-prices`, body);
const historyOf = async () => (await request('GET', `/api/prices/symbol/VOO.US/history?from=${DAY}&to=${DAY}`)).body.data;

test('管理员补录：标识、市场、币种来自资产主数据，历史页可见手工来源', async (t) => {
  setup(t);
  const response = await save({ date: DAY, price: 512.34, expectedPrice: null, currency: 'CNY', symbol: 'X' });
  assert.equal(response.status, 201);
  const [row] = await historyOf();
  assert.deepEqual(
    [row.symbol, row.market, row.currency, row.price, row.source, row.updatedBy.username, row.timestamp],
    ['VOO.US', 'US', 'USD', 512.34, 'MANUAL', 'admin', dateBounds(DAY).start.toISOString()]
  );
});

test('拒绝未来日期、无效日期、无效价格与缺少所见价格；资产须存在', async (t) => {
  const store = setup(t);
  const tomorrow = new Date(Date.parse(`${todayString()}T00:00:00Z`) + 2 * 86400000).toISOString().slice(0, 10);
  const valid = { date: DAY, price: 1, expectedPrice: null };
  for (const patch of [
    { date: tomorrow }, { date: '2026-02-30' }, { date: '2026-8-24' }, { date: undefined },
    { price: 0 }, { price: -1 }, { price: '1' }, { price: null }, { price: undefined },
    { expectedPrice: undefined }, { expectedPrice: 'x' }
  ]) {
    const response = await save({ ...valid, ...patch });
    assert.equal(response.status, 400, JSON.stringify(patch));
  }
  assert.equal((await save(valid, '64b0000000000000000000c9')).status, 404);
  assert.equal((await save(valid, 'nope')).status, 400);
  assert.equal(store.prices.length, 0);
});

test('普通用户可看历史价格，补录与更正均 403', async (t) => {
  const store = setup(t);
  store.seed({ symbol: 'VOO.US', price: 7, source: 'MANUAL', timestamp: dateBounds(DAY).start });
  setSessionUser(MEMBER_USER);
  for (const expectedPrice of [null, 7]) {
    const response = await save({ date: DAY, price: 8, expectedPrice });
    assert.deepEqual([response.status, response.body.code], [403, 'FORBIDDEN']);
  }
  assert.equal((await historyOf())[0].price, 7);
});

test('更正手工价保留原价、时间与操作者', async (t) => {
  setup(t);
  await save({ date: DAY, price: 100, expectedPrice: null });
  const response = await save({ date: DAY, price: 101, expectedPrice: 100 });
  assert.equal(response.status, 200);
  await save({ date: DAY, price: 102, expectedPrice: 101 });
  const [row] = await historyOf();
  assert.equal(row.price, 102);
  assert.deepEqual(
    row.corrections.map(item => [item.previousPrice, item.previousSource, item.by.username]),
    [[100, 'MANUAL', 'admin'], [101, 'MANUAL', 'admin']]
  );
  assert.ok(row.corrections.every(item => !Number.isNaN(Date.parse(item.at))));
});

test('并发补录同一业务日只有一条有效价，落败方得到 PRICE_CHANGED', async (t) => {
  const store = setup(t);
  const responses = await Promise.all([1, 2, 3].map(price => save({ date: DAY, price, expectedPrice: null })));
  assert.deepEqual(responses.map(r => r.status).sort(), [201, 409, 409]);
  assert.equal(store.prices.length, 1);
});

test('后台先写入时提示当日已有价格，不覆盖', async (t) => {
  const store = setup(t);
  await storage.saveLatest({ ...ASSET, price: 500, timestamp: new Date(`${DAY}T20:00:00Z`) });
  const response = await save({ date: DAY, price: 1, expectedPrice: null });
  assert.deepEqual([response.status, response.body.code], [409, 'PRICE_CHANGED']);
  assert.equal(store.prices[0].price, 500);
});

test('手工先保存时，日常同步与历史补缺 / 重抓保留手工值', async (t) => {
  const store = setup(t);
  await save({ date: DAY, price: 100, expectedPrice: null });
  const incoming = { symbol: 'VOO', market: 'US', currency: 'USD', price: 90 };
  const daily = await storage.saveLatest({ ...incoming, timestamp: new Date(`${DAY}T20:00:00Z`) });
  const history = await storage.saveHistory([{ ...incoming, timestamp: new Date(`${DAY}T12:00:00Z`) }]);
  assert.deepEqual([daily.outcome, history.retained], ['retained', 1]);
  assert.deepEqual([store.prices.length, store.prices[0].price, store.prices[0].source], [1, 100, 'MANUAL']);
});

test('既有 PUT /api/prices/:id 改价同样记录原价', async (t) => {
  const store = setup(t);
  const seeded = store.seed({ symbol: 'VOO.US', market: 'US', price: 7, source: 'MANUAL', timestamp: dateBounds(DAY).start });
  const response = await request('PUT', `/api/prices/${seeded._id}`, { price: 8 });
  assert.equal(response.body.data.price, 8);
  assert.deepEqual(response.body.data.corrections.map(item => item.previousPrice), [7]);
});
