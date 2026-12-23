// server/test/integration/priceAsOf.test.js
// TASK-178：账户、组合、家庭估值共用「截至查询时点」的取价口径。
// 固定查询时点 = 2026-12-14（周一）10:00 多伦多；价格库内存替身，标的按挂牌市场归桶。
// 覆盖 US-007/AC-04、AC-14~16 与 US-008/AC-06~10 的取价部分（页面展示见 client 测试）。
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.LOG_DIR = '/tmp/portomind-price-asof-test-logs';

const Asset = require('@portomind/shared/models/asset');
const Price = require('@portomind/shared/models/price');
const Portfolio = require('@portomind/shared/models/portfolio');
const Transaction = require('@portomind/shared/models/transaction');
const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const marketData = require('@portomind/shared/services/marketData.service');
const { computeFamilySummary } = require('@portomind/shared/services/familySummary.service');
const { stubLatestRates } = require('../helpers/fxQuotes');

const QUERY_AT = new Date('2026-12-14T15:00:00Z'); // 周一 10:00 多伦多
const stamp = date => new Date(`${date}T05:00:00Z`); // 当地 0 点（UTC-5）

/** prices: [{ symbol(存储键), date, price }]；assets: { 'AAPL.US': 'US', 'XIU.TO': 'CA' } */
function usePriceStore(t, prices, assets = { 'AAPL.US': 'US', 'XIU.TO': 'CA' }) {
  const rows = prices.map(row => ({ symbol: row.symbol, price: row.price, timestamp: stamp(row.date), source: 'yahoo' }));
  const upTo = (symbol, bound) => rows
    .filter(row => row.symbol === symbol && (!bound || row.timestamp <= bound))
    .sort((a, b) => b.timestamp - a.timestamp);
  t.mock.method(Asset, 'aggregate', async () => Object.entries(assets).map(([symbol, market]) => ({ symbol, market })));
  t.mock.method(Price, 'findOne', filter => ({
    sort: () => ({ lean: async () => upTo(filter.symbol, filter.timestamp?.$lte)[0] ?? null })
  }));
  t.mock.method(Price, 'aggregate', async ([{ $match }]) => $match.symbol.$in
    .map(symbol => upTo(symbol, $match.timestamp?.$lte)[0])
    .filter(Boolean)
    .map(row => ({ _id: row.symbol, price: row.price, timestamp: row.timestamp, source: row.source })));
  return rows;
}

const lookup = async (symbols, options = {}) => marketData.getLatestPriceDetails(symbols, { now: QUERY_AT, ...options });
const MARKETS = new Map([['AAPL.US', 'US'], ['XIU.TO', 'CA']]);

for (const [label, options] of [['按资产库解析市场', {}], ['调用方已知市场', { markets: MARKETS }]]) {
  test(`查询时点截断（${label}）：晚于查询时点才入库的周一/周二报价不参与，取周五 100`, async (t) => {
    usePriceStore(t, [
      { symbol: 'AAPL.US', date: '2026-12-11', price: 100 },
      { symbol: 'AAPL.US', date: '2026-12-14', price: 105 }, // 周一 0 点戳，查询时点 10:00 已可见
      { symbol: 'AAPL.US', date: '2026-12-15', price: 110 }  // 周二，查询时点之后
    ]);
    const detail = (await lookup(['AAPL.US'], options))['AAPL.US'];
    assert.equal(detail.price, 105, '周一当天已有报价则直接使用');
    assert.equal(detail.basis, 'current');
    assert.equal(detail.timestamp.toISOString(), '2026-12-14T05:00:00.000Z');
  });

  test(`美元标的周一缺价（${label}）：取挂牌市场上一交易日周五的报价 100，保留实际报价日期`, async (t) => {
    usePriceStore(t, [
      { symbol: 'AAPL.US', date: '2026-12-11', price: 100 },
      { symbol: 'AAPL.US', date: '2026-12-10', price: 98 },
      { symbol: 'AAPL.US', date: '2026-12-15', price: 110 } // 查询时点之后，不得被采用
    ]);
    const detail = (await lookup(['AAPL.US'], options))['AAPL.US'];
    assert.equal(detail.price, 100);
    assert.equal(detail.basis, 'previous-trading-day');
    assert.equal(detail.timestamp.toISOString(), '2026-12-11T05:00:00.000Z');
  });

  test(`周五也缺价（${label}）：取截至查询时点最近一笔可用的周四报价 98，标记为更早报价`, async (t) => {
    usePriceStore(t, [{ symbol: 'AAPL.US', date: '2026-12-10', price: 98 }]);
    const detail = (await lookup(['AAPL.US'], options))['AAPL.US'];
    assert.equal(detail.price, 98);
    assert.equal(detail.basis, 'earlier');
    assert.equal(detail.timestamp.toISOString(), '2026-12-10T05:00:00.000Z');
  });

  test(`完全缺价（${label}）：该标的为 null，其余标的照常取价`, async (t) => {
    usePriceStore(t, [{ symbol: 'XIU.TO', date: '2026-12-14', price: 35 }]);
    const result = await lookup(['AAPL.US', 'XIU.TO'], options);
    assert.equal(result['AAPL.US'], null);
    assert.equal(result['XIU.TO'].price, 35);
  });
}

test('getLatestPrices 同口径：同样按查询时点截断', async (t) => {
  usePriceStore(t, [{ symbol: 'AAPL.US', date: '2026-12-11', price: 100 }, { symbol: 'AAPL.US', date: '2026-12-15', price: 110 }]);
  assert.deepEqual(await marketData.getLatestPrices(['AAPL.US'], { now: QUERY_AT }), { 'AAPL.US': 100 });
});

// ── 家庭估值：缺价标记账户估值不完整，并保留可估值部分 ──

function useAccount(t, transactions) {
  const accountId = '64b0000000000000000000d3';
  const query = rows => ({ sort: () => query(rows), limit: () => query(rows), lean: async () => rows });
  t.mock.method(Portfolio, 'find', () => query([]));
  t.mock.method(SourceAccount, 'find', () => query([{ _id: accountId, alias: '合成账户', portfolioId: null }]));
  t.mock.method(Transaction, 'find', filter => query(filter.sourceAccountId
    ? transactions.map(row => ({ sourceAccountId: accountId, date: new Date('2026-01-05'), action: 'div_reinvest', cashAmount: 0, cashCurrency: row.currency, ...row }))
    : []));
  t.mock.method(RebalanceRecord, 'find', () => query([]));
  return accountId;
}

const XIU = { symbol: 'XIU.TO', currency: 'CAD', quantity: 100, price: 10 };
const AAPL = { symbol: 'AAPL.US', currency: 'USD', quantity: 10, price: 90 };

test('家庭估值：美元标的完全缺价 → 该户估值不完整，加元部分 ¥5,200（1,000 × 5.2）仍计入，缺项指向该标的', async (t) => {
  usePriceStore(t, [{ symbol: 'XIU.TO', date: '2026-12-14', price: 10 }]);
  stubLatestRates(t, { CAD: 5.2, USD: 7.1 });
  useAccount(t, [XIU, AAPL]);
  const summary = await computeFamilySummary({ now: QUERY_AT });
  assert.equal(summary.totalCny, 5200);
  assert.deepEqual(summary.buckets.CAD, { amount: 1000, cnyValue: 5200, rate: 5.2 });
  assert.equal(summary.buckets.USD.amount, null);
  assert.equal(summary.missing.length, 1);
  assert.deepEqual([summary.missing[0].currency, summary.missing[0].code], ['USD', 'VALUE_MISSING']);
  assert.deepEqual(summary.missing[0].symbols, [{ symbol: 'AAPL.US', reason: 'PRICE_MISSING' }]);
});

test('valueAccounts：逐户结果带 incomplete、缺项标的与各币种可估值金额；补上报价后恢复完整', async (t) => {
  const prices = usePriceStore(t, [{ symbol: 'XIU.TO', date: '2026-12-14', price: 10 }]);
  const id = useAccount(t, [XIU, AAPL]);
  const { valueAccounts } = require('@portomind/shared/services/familySummary.service');
  const [partial] = await valueAccounts([{ _id: id, portfolioId: null }], QUERY_AT);
  assert.equal(partial.incomplete, true);
  assert.deepEqual(partial.buckets, { CAD: 1000, USD: null });
  assert.deepEqual(partial.unvalued, [{ symbol: 'AAPL.US', currency: 'USD', reason: 'PRICE_MISSING' }]);

  prices.push({ symbol: 'AAPL.US', price: 100, timestamp: stamp('2026-12-11'), source: 'yahoo' });
  const [full] = await valueAccounts([{ _id: id, portfolioId: null }], QUERY_AT);
  assert.equal(full.incomplete, false);
  assert.deepEqual(full.buckets, { CAD: 1000, USD: 1000 });
  assert.deepEqual(full.unvalued, []);
});

test('XIU 与 AAPL 各用各自实际日期的报价：XIU 周一 35，AAPL 回退周五 100；持仓行带实际报价日期与回退标记', async (t) => {
  usePriceStore(t, [
    { symbol: 'XIU.TO', date: '2026-12-14', price: 35 },
    { symbol: 'AAPL.US', date: '2026-12-11', price: 100 }
  ]);
  const { calculatePositions } = require('@portomind/shared/services/transaction/positionCalculator');
  const details = await lookup(['XIU.TO', 'AAPL.US']);
  const rows = calculatePositions([
    { symbol: 'XIU.TO', currency: 'CAD', action: 'buy', quantity: 100, price: 20, fee: 0, date: new Date('2026-01-05') },
    { symbol: 'AAPL.US', currency: 'USD', action: 'buy', quantity: 10, price: 90, fee: 0, date: new Date('2026-01-05') }
  ], details);
  const by = Object.fromEntries(rows.map(row => [row.symbol, row]));
  assert.deepEqual([by['XIU.TO'].latestPrice, by['XIU.TO'].priceDate, by['XIU.TO'].priceBasis], [35, '2026-12-14', 'current']);
  assert.deepEqual([by['AAPL.US'].latestPrice, by['AAPL.US'].priceDate, by['AAPL.US'].priceBasis], [100, '2026-12-11', 'previous-trading-day']);
  assert.equal(by['XIU.TO'].marketValue + by['AAPL.US'].marketValue, 3500 + 1000, '原币逐标的合计');
});

test('收益口径：剩余成本 2,000、市值 2,120 → 持有收益 +120、+6%；卖出 160、费用 5、对应成本 55 → 累计收益 +100', async () => {
  const { calculatePositions, replayLedger } = require('@portomind/shared/services/transaction/positionCalculator');
  const held = calculatePositions([
    { symbol: 'XIU.TO', currency: 'CAD', action: 'buy', quantity: 100, price: 20, fee: 0, date: new Date('2026-01-05') }
  ], { 'XIU.TO': { price: 21.2 } })[0];
  assert.deepEqual([held.remainingCost, held.marketValue, held.unrealizedPnl], [2000, 2120, 120]);
  assert.ok(Math.abs(held.pnlPct - 6) < 1e-9);

  const realized = replayLedger([
    { symbol: 'ABC.TO', currency: 'CAD', action: 'buy', quantity: 1, price: 55, fee: 0, date: new Date('2026-01-05') },
    { symbol: 'ABC.TO', currency: 'CAD', action: 'sell', quantity: 1, price: 160, fee: 5, date: new Date('2026-01-06') }
  ]);
  assert.equal([...realized.values()].find(row => row.symbol === 'ABC.TO').realizedPnl, 100);
});
