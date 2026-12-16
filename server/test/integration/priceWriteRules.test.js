// #140：价格写入口径、业务日唯一与来源优先级。
process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-price-rules-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const storage = require('@portomind/shared/services/priceStorage.service');
const { dateBounds } = require('@portomind/shared/utils/marketTime');
const { stubPriceStore } = require('../helpers/priceStore');

const NOW = new Date('2026-12-16T12:00:00Z');
const bucket = day => dateBounds(day).start;
const voo = (price, day = '2026-08-24', over = {}) => ({
  symbol: 'VOO', market: 'US', currency: 'USD', price, timestamp: new Date(`${day}T12:00:00Z`), ...over
});
const history = (price, over, context = {}) =>
  storage.writePrice(voo(price, '2026-08-24', over), { source: 'HISTORY', now: NOW, ...context });
const daily = (price, over, context = {}) =>
  storage.writePrice(voo(price, '2026-08-24', over), { source: 'DAILY', now: NOW, ...context });
const manual = (price, over, context = {}) =>
  storage.writePrice(voo(price, '2026-08-24', over), { source: 'MANUAL', now: NOW, ...context });
const seedRow = (store, over = {}) => store.seed({
  symbol: 'VOO.US', market: 'US', currency: 'USD', price: 100, timestamp: bucket('2026-08-24'), ...over
});

test.beforeEach(() => { delete process.env.PRICE_OVERWRITE_ENABLED; });

test('同一业务日只有一条：按资产市场当地日期归桶，重复同步更新同一条', async (t) => {
  const store = stubPriceStore(t);
  // 上海 2026-08-24 10:00 盘中 = 多伦多 08-23 22:00，业务日仍是 08-24
  const first = await storage.writePrice(
    { symbol: '600519', market: 'CN-SH', currency: 'CNY', price: 1400, timestamp: new Date('2026-08-24T02:00:00Z') },
    { source: 'DAILY', now: NOW });
  const second = await storage.writePrice(
    { symbol: '600519', market: 'CN-SH', currency: 'CNY', price: 1410, timestamp: new Date('2026-08-24T07:00:00Z') },
    { source: 'DAILY', now: NOW });
  assert.deepEqual([first.outcome, first.businessDay, second.outcome], ['inserted', '2026-08-24', 'updated']);
  assert.equal(store.prices.length, 1);
  assert.deepEqual([store.prices[0].price, store.prices[0].source, store.prices[0].timestamp],
    [1410, 'DAILY', bucket('2026-08-24')]);
});

test('历史价修正日常价须启用覆盖开关；关闭时保留旧值并记录差异', async (t) => {
  const store = stubPriceStore(t);
  await daily(100);
  const blocked = await history(101);
  assert.deepEqual([blocked.outcome, blocked.reason], ['retained', 'OVERWRITE_DISABLED']);
  assert.equal(store.prices[0].price, 100);
  assert.deepEqual(
    store.differences.map(d => [d.symbol, d.businessDay, d.existingPrice, d.incomingPrice, d.incomingSource, d.status]),
    [['VOO.US', '2026-08-24', 100, 101, 'HISTORY', 'PENDING']]);

  process.env.PRICE_OVERWRITE_ENABLED = 'true';
  assert.equal((await history(101)).outcome, 'updated');
  assert.deepEqual([store.prices[0].price, store.prices[0].source], [101, 'HISTORY']);
  assert.equal((await history(101.5)).outcome, 'updated');

  const later = await daily(102);
  assert.deepEqual([later.outcome, later.reason, store.prices[0].price], ['retained', 'HISTORY_PROTECTED', 101.5]);
});

test('历史同值确认日常价后，日常同步不再改写', async (t) => {
  const store = stubPriceStore(t);
  await daily(100);
  assert.equal((await history(100)).outcome, 'unchanged');
  assert.equal(store.prices[0].source, 'HISTORY');
  assert.equal((await daily(105)).outcome, 'retained');
});

test('当日尚未收盘的历史行情按日常价对待', async (t) => {
  const store = stubPriceStore(t);
  await storage.writePrice(voo(100, '2026-12-16'), { source: 'HISTORY', now: NOW });
  assert.equal(store.prices[0].source, 'DAILY');
});

test('手工价与锁定价不受自动写入影响，管理员手工写入可覆盖', async (t) => {
  process.env.PRICE_OVERWRITE_ENABLED = 'true';
  const store = stubPriceStore(t);
  const operator = { id: 'u1', username: 'admin' };
  await manual(100, undefined, { operator });
  assert.deepEqual([(await history(90)).reason, (await daily(91)).reason], ['MANUAL_PROTECTED', 'MANUAL_PROTECTED']);
  assert.deepEqual([store.prices[0].price, store.prices[0].updatedBy], [100, operator]);
  assert.equal(store.differences.length, 0);
  assert.equal((await manual(99, { locked: true })).outcome, 'updated');
  assert.equal(store.prices[0].locked, true);

  store.prices.length = 0;
  seedRow(store, { source: 'DAILY', locked: true });
  assert.equal((await history(90)).reason, 'LOCKED');
});

test('来源不明的旧值保留并记录差异；重放不重复记录', async (t) => {
  process.env.PRICE_OVERWRITE_ENABLED = 'true';
  const store = stubPriceStore(t);
  seedRow(store);
  assert.equal((await history(90)).reason, 'UNKNOWN_SOURCE');
  assert.equal((await history(90)).reason, 'UNKNOWN_SOURCE');
  assert.equal((await daily(91)).reason, 'UNKNOWN_SOURCE');
  assert.equal((await history(100)).outcome, 'unchanged');
  assert.equal(store.prices[0].source, undefined);
  assert.equal(store.prices[0].price, 100);
  assert.deepEqual(store.differences.map(d => d.incomingPrice), [91]);
});

test('旧日期桶：非规范时间戳的同日记录被就地识别，不新增第二条', async (t) => {
  const store = stubPriceStore(t);
  seedRow(store, { source: 'DAILY', timestamp: '2026-08-24T19:12:34Z' });
  assert.equal((await daily(101)).outcome, 'updated');
  assert.equal(store.prices.length, 1);
});

test('旧数据同日多条：自动写入冻结并记录差异，手工写入落在读者所见的最新一条', async (t) => {
  process.env.PRICE_OVERWRITE_ENABLED = 'true';
  const store = stubPriceStore(t);
  seedRow(store, { source: 'DAILY', price: 98, timestamp: '2026-08-24T12:00:00Z' });
  seedRow(store, { source: 'DAILY', price: 99, timestamp: '2026-08-24T19:00:00Z' });
  const auto = await history(101);
  assert.deepEqual([auto.outcome, auto.reason], ['retained', 'SAME_DAY_CONFLICT']);
  assert.equal(store.differences[0].existingPrice, 99);
  await manual(102);
  assert.deepEqual(store.prices.map(row => row.price), [98, 102]);
});

test('币种与资产原币种不符时不写入，空白日期也不新增', async (t) => {
  const store = stubPriceStore(t);
  const result = await history(100, { currency: 'CAD' }, { assetCurrency: 'USD' });
  assert.deepEqual([result.outcome, result.reason], ['retained', 'CURRENCY_MISMATCH']);
  assert.equal(store.prices.length, 0);
  assert.equal(store.differences[0].existingPrice, null);
});

test('并发：自动写入按最新记录复核，不覆盖期间提交的手工价', async (t) => {
  const store = stubPriceStore(t);
  await daily(100);
  const Price = require('@portomind/shared/models/price');
  const update = Price.findOneAndUpdate;
  let raced = false;
  t.mock.method(Price, 'findOneAndUpdate', async (...args) => {
    if (!raced) {
      raced = true;
      Object.assign(store.prices[0], { price: 200, source: 'MANUAL' });
    }
    return update(...args);
  });
  const result = await daily(101);
  assert.deepEqual([result.outcome, result.reason, store.prices[0].price], ['retained', 'MANUAL_PROTECTED', 200]);
});

test('并发插入同一业务日：唯一键冲突后重读，仍只有一条', async (t) => {
  const store = stubPriceStore(t);
  await Promise.all([daily(100), daily(101), manual(102)]);
  assert.equal(store.prices.length, 1);
  assert.deepEqual([store.prices[0].price, store.prices[0].source], [102, 'MANUAL']);
});

test('expected 前置条件：所见价格已变化时拒绝（差异确认用）', async (t) => {
  const store = stubPriceStore(t);
  await daily(100);
  await assert.rejects(manual(120, undefined, { expected: { price: 99 } }),
    error => error.status === 409 && error.code === 'PRICE_CHANGED');
  await assert.rejects(manual(120, undefined, { expected: { price: null } }), { code: 'PRICE_CHANGED' });
  assert.equal(store.prices[0].price, 100);
  assert.equal((await manual(120, undefined, { expected: { price: 100 } })).outcome, 'updated');
});

test('saveHistory 汇总各结果与保留原因，不删除行情源未返回的日期', async (t) => {
  const store = stubPriceStore(t);
  seedRow(store);
  seedRow(store, { timestamp: bucket('2026-08-20'), price: 80 });
  const summary = await storage.saveHistory([voo(90), voo(91, '2026-08-25')], { now: NOW });
  assert.deepEqual(summary, { inserted: 1, updated: 0, unchanged: 0, retained: 1, reasons: { UNKNOWN_SOURCE: 1 } });
  assert.deepEqual(store.prices.map(row => row.price), [100, 80, 91]);
});
