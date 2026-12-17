// server/test/integration/familyCash.api.test.js
//
// Spec #115「现金计入总资产」：家庭总资产 = 持仓市值 + 交易日口径现金余额；手工入金 / 出金。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 内存替身。全部为合成数据。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-family-cash-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld, matches } = require('../helpers/importWorld');
const Portfolio = require('@portomind/shared/models/portfolio');
const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');
const fxRateService = require('@portomind/shared/services/fxRate.service');
const marketData = require('@portomind/shared/services/marketData.service');

const A = '64b000000000000000000c01';
const B = '64b000000000000000000c02';
const ONE = '64b000000000000000000d01';
const TWO = '64b000000000000000000d02';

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

async function call(method, pathname, body) {
  const headers = { cookie: authHeaders().cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${pathname}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

async function ok(method, pathname, body) {
  const response = await call(method, pathname, body);
  assert.ok(response.status < 300, `${method} ${pathname} → ${response.status} ${JSON.stringify(response.body)}`);
  return response.body.data;
}

const ledger = (id, txId) => `/api/source-accounts/${id}/transactions${txId ? `/${txId}` : ''}`;
const summary = () => ok('GET', '/api/family/summary');
const DEPOSIT = { action: 'cash_in', currency: 'USD', amount: 1000, date: '2026-01-02' };
const BUY = { symbol: 'VTI.US', action: 'buy', quantity: 5, price: 100, date: '2026-01-05' };

let serial = 0;
/** 导入写入形态的现金 / 成交流水 */
const imported = (sourceAccountId, fields) => {
  serial += 1;
  return {
    _id: `64c1000000000000000${String(serial).padStart(5, '0')}`,
    sourceAccountId, date: new Date('2026-01-05T00:00:00Z'), dateKind: 'date', currency: 'USD', cashCurrency: 'USD',
    source: { kind: 'import', format: 'standard', rowNumber: serial }, ...fields
  };
};
const VTI = { symbol: 'VTI.US', assetType: 'etf', market: 'US', fee: 0 };

function freshWorld(t, { transactions = [], rates = { USD: 7, CAD: 5 } } = {}) {
  const world = installImportWorld(t, {
    portfolios: [{ _id: A, name: '合成组合 A', currency: 'USD' }, { _id: B, name: '合成组合 B', currency: 'CAD' }],
    assets: [{ _id: '64b000000000000000000e31', symbol: 'VTI.US', type: 'etf', market: 'US', currency: 'USD', active: true }],
    sourceAccounts: [
      { _id: ONE, broker: 'questrade', accountKeyHash: 'hash-1', alias: '合成账户 一', portfolioId: A },
      { _id: TWO, broker: 'wealthsimple', accountKeyHash: 'hash-2', alias: '合成账户 二', portfolioId: null }
    ],
    transactions
  });
  t.mock.method(Portfolio, 'findByIdAndDelete', async id => {
    const index = world.portfolios.findIndex(doc => matches(doc, { _id: id }));
    return index < 0 ? null : world.portfolios.splice(index, 1)[0];
  });
  t.mock.method(RebalanceRecord, 'deleteMany', async () => ({ deletedCount: 0 }));
  t.mock.method(RebalanceRecord, 'find', () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }));
  t.mock.method(fxRateService, 'getLatestRates', async () => rates);
  t.mock.method(marketData, 'getLatestPrices', async symbols =>
    Object.fromEntries(symbols.map(symbol => [symbol, symbol === 'VTI.US' ? 120 : null])));
  t.mock.method(marketData, 'getLatestPriceDetails', async symbols =>
    Object.fromEntries(symbols.map(symbol => [symbol, symbol === 'VTI.US' ? { price: 120, stale: false } : null])));
  return world;
}

test('纯手工账户入金后买入：总额 = 剩余现金 + 持仓市值，买股的钱不重复计', async (t) => {
  freshWorld(t);
  await ok('POST', ledger(ONE), DEPOSIT);
  await ok('POST', ledger(ONE), BUY);
  const result = await summary();
  // (1000 − 500) + 5 × 120 = 1100 USD
  assert.equal(result.totalCny, 7700);
  assert.deepEqual(result.buckets, { USD: { amount: 1100, cnyValue: 7700, rate: 7 } });
  assert.equal(result.portfolioContributions.find(item => item.portfolioId === A).cnyValue, 7700);
  assert.deepEqual([result.missing, result.negativeCash], [[], []]);
});

// ── 手工入金 / 出金 ──

test('手工入金 / 出金可录入、修改、删除；出金记负数，账户现金与流水随之变化', async (t) => {
  freshWorld(t);
  const cash = async () => (await ok('GET', `/api/source-accounts/${ONE}/cash`)).currencies.map(row => [row.currency, row.balance]);
  const deposit = await ok('POST', ledger(ONE), { ...DEPOSIT, notes: '期初' });
  assert.deepEqual(
    [deposit.action, deposit.currency, deposit.cashCurrency, deposit.cashAmount, deposit.notes, deposit.symbol],
    ['cash_in', 'USD', 'USD', 1000, '期初', undefined]
  );
  const withdrawal = await ok('POST', ledger(ONE), { action: 'cash_out', currency: 'USD', amount: 300, date: '2026-01-03' });
  assert.equal(withdrawal.cashAmount, -300);
  assert.deepEqual(await cash(), [['USD', 700]]);

  assert.equal((await ok('PUT', ledger(ONE, withdrawal._id), { amount: 100 })).cashAmount, -100);
  assert.equal((await ok('PUT', ledger(ONE, withdrawal._id), { action: 'cash_in' })).cashAmount, 100);
  assert.equal((await ok('PUT', ledger(ONE, deposit._id), { currency: 'CAD' })).cashCurrency, 'CAD');
  assert.deepEqual(await cash(), [['CAD', 1000], ['USD', 100]]);

  await ok('DELETE', ledger(ONE, deposit._id));
  assert.deepEqual(await cash(), [['USD', 100]]);
});

test('入金 / 出金校验：缺币种、金额不为正、带成交字段、与成交互改类型都拒绝，账本不变', async (t) => {
  const world = freshWorld(t);
  const deposit = await ok('POST', ledger(ONE), DEPOSIT);
  const bought = await ok('POST', ledger(ONE), BUY);
  const before = structuredClone(world.transactions);
  for (const [method, pathname, body, code] of [
    ['POST', ledger(ONE), { ...DEPOSIT, currency: undefined }, 'INVALID_CURRENCY'],
    ['POST', ledger(ONE), { ...DEPOSIT, currency: 'EUR' }, 'INVALID_CURRENCY'],
    ['POST', ledger(ONE), { ...DEPOSIT, amount: 0 }, 'INVALID_AMOUNT'],
    ['POST', ledger(ONE), { ...DEPOSIT, amount: -5 }, 'INVALID_AMOUNT'],
    ['POST', ledger(ONE), { ...DEPOSIT, date: 'x' }, 'INVALID_DATE'],
    ['POST', ledger(ONE), { ...DEPOSIT, symbol: 'VTI.US' }, 'INVALID_CASH_ENTRY'],
    ['PUT', ledger(ONE, deposit._id), { quantity: 1 }, 'INVALID_CASH_ENTRY'],
    ['PUT', ledger(ONE, deposit._id), { action: 'buy' }, 'TRANSACTION_KIND_IMMUTABLE'],
    ['PUT', ledger(ONE, bought._id), { action: 'cash_in' }, 'TRANSACTION_KIND_IMMUTABLE']
  ]) {
    const response = await call(method, pathname, body);
    assert.deepEqual([response.status, response.body.code], [400, code], `${method} ${JSON.stringify(body)}`);
  }
  assert.deepEqual(world.transactions, before);
});

test('导入写入的现金流水仍只读，可删除', async (t) => {
  const row = imported(ONE, { action: 'cash_in', cashAmount: 50 });
  const world = freshWorld(t, { transactions: [row] });
  const response = await call('PUT', ledger(ONE, row._id), { amount: 60 });
  assert.deepEqual([response.status, response.body.code], [400, 'TRANSACTION_NOT_EDITABLE']);
  assert.equal(world.transactions[0].cashAmount, 50);
  await ok('DELETE', ledger(ONE, row._id));
  assert.equal(world.transactions.length, 0);
});

// ── 家庭口径 ──

test('导入账户含已结算与未结算成交：总额按交易日口径，不按已结算余额', async (t) => {
  const trade = (quantity, settlement) => imported(TWO, {
    ...VTI, action: 'buy', quantity, price: 100, cashAmount: -quantity * 100, cashAmountSource: 'broker', ...settlement
  });
  freshWorld(t, {
    transactions: [
      imported(TWO, { action: 'cash_in', cashAmount: 1000 }),
      trade(2, { settlementDate: new Date('2026-01-07T00:00:00Z'), settlementStatus: 'known' }),
      trade(3, { settlementStatus: 'unknown' })
    ]
  });
  const [usd] = (await ok('GET', `/api/source-accounts/${TWO}/cash`)).currencies;
  assert.deepEqual([usd.balance, usd.settledBalance], [500, 800]);
  // 500 现金 + 5 × 120
  assert.equal((await summary()).totalCny, 1100 * 7);
});

test('缺现金金额：该（账户, 币种）整个列为缺项，不按 0 计', async (t) => {
  freshWorld(t, {
    transactions: [
      imported(ONE, { action: 'cash_in', cashAmount: 1000 }),
      imported(ONE, { action: 'interest' }),
      imported(TWO, { action: 'cash_in', cashAmount: 100, currency: 'CAD', cashCurrency: 'CAD' })
    ]
  });
  const result = await summary();
  assert.equal(result.totalCny, 500);
  assert.deepEqual(result.buckets.USD, { amount: null, cnyValue: null, rate: 7 });
  assert.deepEqual(result.missing, [{
    accountId: ONE, portfolioId: A, currency: 'USD', code: 'VALUE_MISSING', accountName: '合成账户 一', symbols: [], cashMissing: true
  }]);
  assert.equal(result.portfolioContributions.find(item => item.portfolioId === A).cnyValue, null);
});

test('只有现金且缺汇率：列入缺项，总额为空值而不是 0', async (t) => {
  freshWorld(t, { rates: {} });
  await ok('POST', ledger(ONE), DEPOSIT);
  const result = await summary();
  assert.equal(result.totalCny, null);
  assert.deepEqual(result.buckets.USD, { amount: 1000, cnyValue: null, rate: null });
  assert.deepEqual(result.missing.map(item => [item.currency, item.code]), [['USD', 'FX_RATE_MISSING']]);
});

test('现金为负照实计入总额并标明账户与币种', async (t) => {
  freshWorld(t);
  await ok('POST', ledger(TWO), BUY);
  await ok('POST', ledger(ONE), DEPOSIT);
  const result = await summary();
  // 账户二：−500 现金 + 600 市值 = 100；账户一：1000
  assert.equal(result.totalCny, 1100 * 7);
  assert.deepEqual(result.negativeCash, [{ accountId: TWO, accountName: '合成账户 二', currency: 'USD', amount: -500 }]);
});

test('账户转组合与删除组合不改变含现金的家庭总额', async (t) => {
  freshWorld(t);
  await ok('POST', ledger(ONE), DEPOSIT);
  await ok('POST', ledger(TWO), BUY);
  const before = await summary();
  await ok('PUT', `/api/portfolios/${B}/accounts/${TWO}`, { fromPortfolioId: null });
  const moved = await summary();
  await ok('DELETE', `/api/portfolios/${A}`);
  const deleted = await summary();
  for (const after of [moved, deleted]) {
    assert.equal(after.totalCny, before.totalCny);
    assert.deepEqual(after.buckets, before.buckets);
  }
  assert.equal(before.totalCny, 7700);
});
