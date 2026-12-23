const test = require('node:test');
const assert = require('node:assert/strict');

process.env.LOG_DIR = '/tmp/portomind-family-summary-test-logs';

const familySummary = require('@portomind/shared/services/familySummary.service');

const { buildCurrencyBuckets } = familySummary;
/** 每个组合恰好一个成员账户的简写 */
const buildFamilySummary = ({ portfolioValues, rates }) => familySummary.buildFamilySummary({
  portfolios: portfolioValues.map(({ portfolioId, name, currency }) => ({ portfolioId, name, currency })),
  accounts: portfolioValues.map(({ portfolioId, buckets }) => ({ accountId: `${portfolioId}-account`, portfolioId, buckets })),
  rates
});

// ───────────────────────── #243：现金缺依据时与日历同口径（未知不计入） ─────────────────────────

const buy = { _id: 'b1', action: 'transfer_in', symbol: 'VOO.US', currency: 'USD', market: 'US', assetType: 'etf', quantity: 2, price: 100, carryCost: 200, fee: 0, date: new Date('2026-01-05T00:00:00Z'), sequence: 1 };
const priced = { 'VOO.US': { price: 110, date: '2026-12-01' } };

test('valueLedger：有持仓、账本无该币种现金记录且结单没列全现金 → 该币种桶为 null，不按 0 计', () => {
  const { buckets, cash } = familySummary.valueLedger('a1', [buy], priced, { account: {} });
  assert.equal(buckets.USD, null);
  assert.deepEqual(cash.map(({ currency, balance }) => ({ currency, balance })), [{ currency: 'USD', balance: null }]);
});

test('valueLedger：结单已列全现金时，未列出的币种是有依据的 0', () => {
  const account = { opening: { state: 'active', cashComplete: true } };
  const { buckets } = familySummary.valueLedger('a1', [buy], priced, { account });
  assert.equal(buckets.USD, 220);
});

test('valueLedger：账本有该币种现金记录时照常计入', () => {
  const deposit = { _id: 'c1', action: 'cash_in', currency: 'USD', cashCurrency: 'USD', cashAmount: 500, date: new Date('2026-01-01T00:00:00Z'), sequence: 0 };
  const { buckets } = familySummary.valueLedger('a1', [deposit, buy], priced, { account: {} });
  assert.equal(buckets.USD, 720);
});

// ───────────────────────── 纯函数：buildCurrencyBuckets ─────────────────────────

test('buildCurrencyBuckets：多币种聚合，缺价桶为 null', () => {
  const buckets = buildCurrencyBuckets([
    { symbol: 'VOO', currency: 'USD', marketValue: 10000 },
    { symbol: 'XEQT', currency: 'CAD', marketValue: 5000.005 },
    { symbol: '0700.HK', currency: 'HKD', marketValue: null } // 缺价
  ]);
  assert.equal(buckets.USD, 10000);
  assert.equal(buckets.CAD, 5000.005); // 舍入在家庭合计后进行
  assert.equal(buckets.HKD, null);
});

test('buildCurrencyBuckets：空持仓返回空对象', () => {
  assert.deepEqual(buildCurrencyBuckets([]), {});
});

// ───────────────────────── 纯函数：buildFamilySummary ─────────────────────────

test('多币种组合折算 RMB：总资产与分桶正确', () => {
  const summary = buildFamilySummary({
    portfolioValues: [
      { portfolioId: 'p1', name: 'CA-TFSA', currency: 'CAD', buckets: { CAD: 5000, USD: 3000 } },
      { portfolioId: 'p2', name: 'CN-天天', currency: 'CNY', buckets: { CNY: 12000 } },
      { portfolioId: 'p3', name: 'HK-雪球', currency: 'HKD', buckets: { HKD: 8000 } }
    ],
    rates: { USD: 7.2, CAD: 5.3, HKD: 0.92 }
  });

  assert.equal(summary.totalCny, 5000 * 5.3 + 3000 * 7.2 + 12000 + 8000 * 0.92);
  assert.equal(summary.buckets.USD.amount, 3000);
  assert.equal(summary.buckets.USD.cnyValue, 3000 * 7.2);
  assert.equal(summary.buckets.HKD.cnyValue, 8000 * 0.92);
  assert.equal(summary.buckets.CNY.rate, 1);

  const p1 = summary.portfolioContributions.find(item => item.portfolioId === 'p1');
  assert.equal(p1.cnyValue, 5000 * 5.3 + 3000 * 7.2);
  assert.ok(p1.ratio > 0);
  // 占比合计 ≈ 100%
  const ratioSum = summary.portfolioContributions.reduce((sum, item) => sum + item.ratio, 0);
  assert.ok(Math.abs(ratioSum - 100) < 0.01, `占比合计应约 100%，实际 ${ratioSum}`);
});

test('缺汇率币种：该组合折算标 null 且不计入家庭总额', () => {
  const summary = buildFamilySummary({
    portfolioValues: [
      { portfolioId: 'p1', name: '无汇率组合', currency: 'USD', buckets: { USD: 1000 } },
      { portfolioId: 'p2', name: '正常组合', currency: 'CNY', buckets: { CNY: 5000 } }
    ],
    rates: { /* USD 汇率缺失 */ CNY: 1 }
  });
  assert.equal(summary.totalCny, 5000);
  assert.deepEqual(summary.buckets.USD, { amount: 1000, cnyValue: null, rate: null }, '缺汇率不显示为 ¥0');
  const p1 = summary.portfolioContributions.find(item => item.portfolioId === 'p1');
  assert.equal(p1.cnyValue, null);
  assert.equal(p1.ratio, null);
});

test('缺价持仓桶：组合折算标 null 不误报，分桶保留该币种并标 null', () => {
  const summary = buildFamilySummary({
    portfolioValues: [
      { portfolioId: 'p1', name: '缺价组合', currency: 'CAD', buckets: { CAD: null } }
    ],
    rates: { CAD: 5.3 }
  });
  assert.equal(summary.totalCny, null, '没有任何可计入的金额时不给出 0');
  assert.equal(summary.portfolioContributions[0].cnyValue, null);
  assert.deepEqual(summary.buckets, { CAD: { amount: null, cnyValue: null, rate: 5.3 } });
});

test('无组合与无持仓：总额 0，占比为空', () => {
  const empty = buildFamilySummary({ portfolioValues: [], rates: { USD: 7.2 } });
  assert.equal(empty.totalCny, 0);
  assert.deepEqual(empty.portfolioContributions, []);
  assert.deepEqual(empty.buckets, {});
});

// ───────────────────────── HTTP 契约 ─────────────────────────

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const familySummaryService = require('@portomind/shared/services/familySummary.service');
const fxRateService = require('@portomind/shared/services/fxRate.service');
let server;
let baseUrl;

test.before(async () => {
  installAdminSession();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  uninstallSessionStub();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

async function request(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers: { 'Content-Type': 'application/json', cookie: authHeaders().cookie },
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  return { status: response.status, body: await response.json() };
}

test('GET /api/family/summary 返回家庭汇总结构', async (t) => {
  const summary = {
    totalCny: 88000,
    buckets: { CAD: { amount: 5000, cnyValue: 26500, rate: 5.3 } },
    fxRates: { CAD: 5.3 },
    portfolioContributions: [{ portfolioId: 'p1', name: 'CA-TFSA', ratio: 30.11 }],
    recentTransactions: [],
    recentRebalanceRecords: []
  };
  t.mock.method(familySummaryService, 'computeFamilySummary', async () => summary);

  const result = await request('/api/family/summary');
  assert.equal(result.status, 200);
  assert.equal(result.body.success, true);
  assert.equal(result.body.data.totalCny, 88000);
  assert.equal(result.body.data.portfolioContributions.length, 1);
});

test('GET /api/family/fx/rates 返回最新汇率列表', async (t) => {
  t.mock.method(fxRateService, 'getLatestRateDocs', async () => [
    { currency: 'USD', rateToCny: 7.2, date: new Date('2026-08-31'), source: 'er-api' }
  ]);
  const result = await request('/api/family/fx/rates');
  assert.equal(result.status, 200);
  assert.equal(result.body.data[0].currency, 'USD');
});

test('PUT /api/family/fx/rates/:currency 非法币种返回 400', async () => {
  const result = await request('/api/family/fx/rates/EUR', {
    method: 'PUT', body: { rateToCny: 7.8 }
  });
  assert.equal(result.status, 400);
});

test('PUT /api/family/fx/rates/:currency 成功录入（手动）', async (t) => {
  t.mock.method(fxRateService, 'upsertRate', async (input) => ({
    currency: input.currency, rateToCny: input.rateToCny, date: input.date, source: 'manual'
  }));
  t.mock.method(fxRateService, 'getShadowingSources', async () => []);
  const result = await request('/api/family/fx/rates/USD', {
    method: 'PUT', body: { rateToCny: 7.25 }
  });
  assert.equal(result.status, 201);
  assert.equal(result.body.data.rateToCny, 7.25);
  assert.equal(result.body.data.source, 'manual');
  assert.deepEqual(result.body.data.shadowedBy, []);
});

test('PUT /api/family/fx/rates/:currency 同日已有更高优先级来源：保留手工报价并用 shadowedBy 提示不被采用', async (t) => {
  t.mock.method(fxRateService, 'upsertRate', async (input) => ({
    currency: input.currency, rateToCny: input.rateToCny, date: input.date, source: 'manual'
  }));
  const shadow = t.mock.method(fxRateService, 'getShadowingSources', async () => ['valet']);
  const result = await request('/api/family/fx/rates/USD', {
    method: 'PUT', body: { rateToCny: 7.25, date: '2026-12-14' }
  });
  assert.equal(result.status, 201);
  assert.deepEqual(result.body.data.shadowedBy, ['valet']);
  assert.deepEqual(shadow.mock.calls[0].arguments.slice(0, 1), ['USD']);
});

test('POST /api/family/fx/sync 成功返回采集记录数', async (t) => {
  t.mock.method(fxRateService, 'syncLatestRates', async () => [
    { currency: 'USD', rateToCny: 7.2 }, { currency: 'CAD', rateToCny: 5.3 }, { currency: 'HKD', rateToCny: 0.92 }
  ]);
  const result = await request('/api/family/fx/sync', { method: 'POST' });
  assert.equal(result.status, 200);
  assert.equal(result.body.data.count, 3);
});

test('POST /api/family/fx/sync 采集失败返回 502', async (t) => {
  t.mock.method(fxRateService, 'syncLatestRates', async () => { throw new Error('provider down'); });
  const result = await request('/api/family/fx/sync', { method: 'POST' });
  assert.equal(result.status, 502);
  assert.equal(result.body.success, false);
});
