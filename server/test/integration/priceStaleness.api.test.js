// #46：过期价格要可见。起真实 Express + 认证闸门；只替换模型层，过期判断走真实实现。全部为合成数据。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-price-staleness-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const Asset = require('@portomind/shared/models/asset');
const Portfolio = require('@portomind/shared/models/portfolio');
const Price = require('@portomind/shared/models/price');
const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');
const fxRateService = require('@portomind/shared/services/fxRate.service');
const { todayString } = require('@portomind/shared/utils/marketTime');

const PORTFOLIO = '64b000000000000000000a01';
const ACCOUNT = '64b000000000000000000b01';

let server;
let baseUrl;

test.before(async () => {
  installAdminSession();
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  uninstallSessionStub();
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
});

async function ok(method, pathname, body) {
  const headers = { cookie: authHeaders().cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${pathname}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  });
  const payload = await response.json();
  assert.ok(response.status < 300, `${method} ${pathname} → ${response.status} ${JSON.stringify(payload)}`);
  return payload.data;
}

const daysAgo = days => new Date(Date.now() - days * 86_400_000);
const FRESH = daysAgo(0);
const OLD = daysAgo(30);

const buy = (serial, symbol, market, currency) => ({
  _id: `64c00000000000000000000${serial}`, sourceAccountId: ACCOUNT, action: 'buy', assetType: 'etf',
  symbol, market, currency, quantity: 10, price: 100, fee: 0, date: new Date('2026-01-05T00:00:00Z')
});

/** 组合含一个账户、持有 VTI.US 与 XIC.TO；prices 给出各标的最新价记录（缺省即缺价）。 */
function freshWorld(t, prices) {
  installImportWorld(t, {
    portfolios: [{
      _id: PORTFOLIO, name: '合成组合', currency: 'USD',
      targets: [{ symbol: 'VTI.US', targetRatio: 70, level: 'asset' }, { symbol: 'XIC.TO', targetRatio: 30, level: 'asset' }],
      rebalanceSettings: { absoluteDeviation: 5, relativeDeviation: 10, timeInterval: null }
    }],
    sourceAccounts: [{ _id: ACCOUNT, broker: 'questrade', accountKeyHash: 'hash-1', alias: '合成账户', portfolioId: PORTFOLIO }],
    transactions: [buy(1, 'VTI.US', 'US', 'USD'), buy(2, 'XIC.TO', 'CA', 'CAD')]
  });
  const assets = [{ symbol: 'VTI.US', market: 'US' }, { symbol: 'XIC.TO', market: 'CA' }];
  t.mock.method(Asset, 'aggregate', async () => assets);
  t.mock.method(Asset, 'find', () => ({ select: () => ({ lean: async () => assets }), lean: async () => assets }));
  t.mock.method(Price, 'findOne', ({ symbol }) => ({ sort: () => ({ lean: async () => prices[symbol] ?? null }) }));
  t.mock.method(Price, 'aggregate', async () => Object.entries(prices).map(([symbol, row]) => ({ _id: symbol, ...row })));
  t.mock.method(RebalanceRecord, 'aggregate', async () => []);
  t.mock.method(RebalanceRecord, 'find', () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }));
  t.mock.method(RebalanceRecord, 'findOne', () => ({ sort: () => ({ lean: async () => null }) }));
  t.mock.method(RebalanceRecord.prototype, 'save', async function save() { return this; });
  t.mock.method(Portfolio, 'findByIdAndUpdate', async () => null);
  t.mock.method(fxRateService, 'getLatestRates', async () => ({ USD: 7, CAD: 5 }));
}

const freshAndOld = () => ({
  'VTI.US': { price: 120, timestamp: FRESH, source: 'DAILY' },
  'XIC.TO': { price: 30, timestamp: OLD, source: 'MANUAL' }
});
const STALE_XIC = { symbol: 'XIC.TO', priceDate: todayString(OLD), priceStale: true };

test('组合与账户持仓带价格日期、过期标记与来源', async (t) => {
  freshWorld(t, freshAndOld());
  for (const rows of [
    await ok('GET', `/api/portfolios/${PORTFOLIO}/stats/positions`),
    (await ok('GET', `/api/source-accounts/${ACCOUNT}/positions`)).positions
  ]) {
    const bySymbol = Object.fromEntries(rows.map(row => [row.symbol, row]));
    assert.equal(bySymbol['VTI.US'].priceStale, false);
    assert.equal(bySymbol['VTI.US'].priceSource, 'DAILY');
    assert.equal(bySymbol['XIC.TO'].priceStale, true);
    assert.equal(bySymbol['XIC.TO'].priceDate, todayString(OLD));
  }
});

test('组合概览与家庭总览列出过期价格；价格时间缺失不当作正常', async (t) => {
  freshWorld(t, freshAndOld());
  assert.deepEqual((await ok('GET', `/api/portfolios/${PORTFOLIO}/overview`)).stalePrices, [STALE_XIC]);
  const family = await ok('GET', '/api/family/summary');
  assert.deepEqual(family.stalePrices, [{ accountId: ACCOUNT, accountName: '合成账户', ...STALE_XIC }]);

  freshWorld(t, { 'VTI.US': { price: 120, timestamp: FRESH }, 'XIC.TO': { price: 30 } });
  assert.deepEqual((await ok('GET', `/api/portfolios/${PORTFOLIO}/overview`)).stalePrices,
    [{ symbol: 'XIC.TO', priceDate: null, priceStale: null }]);
});

test('再平衡建议遇到过期价格时给出警告，但照常生成', async (t) => {
  freshWorld(t, freshAndOld());
  const result = await ok('POST', `/api/portfolios/${PORTFOLIO}/rebalance/suggestions`, {});
  assert.ok(result.suggestions.length > 0);
  assert.ok(result.warnings.includes('STALE_PRICE:XIC.TO'), result.warnings.join());
  assert.ok(!result.warnings.some(warning => warning.endsWith(':VTI.US')), result.warnings.join());
});

test('最新价接口给出全部标的的市场日期、过期标记与来源', async (t) => {
  freshWorld(t, { 'VTI.US': { price: 120, timestamp: OLD, source: 'HISTORY' } });
  assert.deepEqual(await ok('GET', '/api/prices/latest'), [
    { symbol: 'VTI.US', price: 120, priceDate: todayString(OLD), stale: true, source: 'HISTORY' },
    { symbol: 'XIC.TO', price: null, priceDate: null, stale: null, source: null }
  ]);
});

test('未持有的目标标的价格过期时，建议响应给出其价格日期', async (t) => {
  freshWorld(t, { ...freshAndOld(), 'XIC.TO': { price: 30, timestamp: FRESH }, 'BND.US': { price: 70, timestamp: OLD } });
  t.mock.method(Portfolio, 'findById', () => ({ lean: async () => ({
    _id: PORTFOLIO, targets: [{ symbol: 'BND.US', targetRatio: 100, level: 'asset' }], rebalanceSettings: {}
  }) }));
  const result = await ok('POST', `/api/portfolios/${PORTFOLIO}/rebalance/suggestions`, {});
  assert.deepEqual(result.stalePrices, [{ symbol: 'BND.US', priceDate: todayString(OLD), priceStale: true }]);
});

test('最新价查询失败时接口报错，不把全部标的说成缺价', async (t) => {
  freshWorld(t, freshAndOld());
  t.mock.method(Price, 'aggregate', async () => { throw new Error('db down'); });
  const response = await fetch(`${baseUrl}/api/prices/latest`, { headers: { cookie: authHeaders().cookie } });
  assert.equal(response.status, 500);
});
