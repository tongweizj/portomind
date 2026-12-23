// server/test/integration/householdAccounts.api.test.js
// TASK-179 / TASK-180（Spec #176）：家庭总览的逐户概要与券商账户详情的最新人民币市值。
// 起真实 Express + 认证闸门；模型层用 importWorld 内存替身，汇率走真实取值（内存 FxRate），时钟固定。全部为合成数据。
process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-household-accounts-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const { useFxStore } = require('../helpers/fxStore');
const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');
const marketData = require('@portomind/shared/services/marketData.service');
const { buildFamilySummary } = require('@portomind/shared/services/familySummary.service');

const CA_LONG = '64b000000000000000000c01';
const US_FUND = '64b000000000000000000c02';
const ARCHIVED_WITH_MEMBER = '64b000000000000000000c03';
const ARCHIVED_EMPTY = '64b000000000000000000c04';
const TFSA = '64b000000000000000000d01';
const RRSP = '64b000000000000000000d02';
const US_ACCOUNT = '64b000000000000000000d03';
const UNASSIGNED_USD = '64b000000000000000000d04';
const OLD_ACCOUNT = '64b000000000000000000d05';

const NOW = '2026-12-14T17:00:00Z';
const fx = (currency, date, source, rateToCny) => ({ currency, date: new Date(`${date}T00:00:00.000Z`), source, rateToCny, dateBasis: 'quote' });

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
  const response = await fetch(`${baseUrl}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
async function ok(method, pathname, body) {
  const response = await call(method, pathname, body);
  assert.ok(response.status < 300, `${method} ${pathname} → ${response.status} ${JSON.stringify(response.body)}`);
  return response.body.data;
}
const ledger = id => `/api/source-accounts/${id}/transactions`;
const valuation = id => ok('GET', `/api/source-accounts/${id}/valuation`);
const summary = () => ok('GET', '/api/family/summary');
const rowOf = (data, accountId) => data.portfolioContributions.flatMap(group => group.accounts).find(row => row.accountId === accountId);

const PRICES = { 'XIU.TO': 35, 'VTI.US': 10 };

function freshWorld(t, { fxRows = [], transactions = [], accounts, portfolios } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW) });
  useFxStore(t, fxRows);
  const world = installImportWorld(t, {
    portfolios: portfolios || [{ _id: CA_LONG, name: '加拿大长钱', currency: 'CAD' }, { _id: US_FUND, name: '美元投资', currency: 'USD' }],
    assets: [
      { _id: '64b000000000000000000e31', symbol: 'XIU.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true },
      { _id: '64b000000000000000000e32', symbol: 'VTI.US', type: 'etf', market: 'US', currency: 'USD', active: true },
      { _id: '64b000000000000000000e33', symbol: 'AAPL.US', type: 'stock', market: 'US', currency: 'USD', active: true }
    ],
    sourceAccounts: accounts || [
      { _id: TFSA, broker: 'wealthsimple', accountKeyHash: 'h1', alias: 'TFSA', portfolioId: CA_LONG },
      { _id: RRSP, broker: 'questrade', accountKeyHash: 'h2', alias: 'RRSP', portfolioId: CA_LONG },
      { _id: US_ACCOUNT, broker: 'questrade', accountKeyHash: 'h3', alias: '美元账户', portfolioId: US_FUND },
      { _id: UNASSIGNED_USD, broker: 'wealthsimple', accountKeyHash: 'h4', alias: '美元未分配', portfolioId: null }
    ],
    transactions
  });
  t.mock.method(RebalanceRecord, 'find', () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }));
  t.mock.method(marketData, 'getLatestPriceDetails', async symbols =>
    Object.fromEntries(symbols.map(symbol => [symbol, PRICES[symbol] ? { price: PRICES[symbol], stale: false } : null])));
  return world;
}

const cashIn = (currency, amount, date = '2026-01-02') => ({ action: 'cash_in', currency, amount, date });
const buyXiu = (quantity = 100) => ({ symbol: 'XIU.TO', action: 'buy', quantity, price: 35, date: '2026-01-05' });

// ───────────────────────── #180 账户最新人民币市值 ─────────────────────────

test('100 份 XIU × 35 + 现金 CAD 500：日历同日 Valet 5.25 时详情 ¥21,000，买入资金只计一次', async (t) => {
  freshWorld(t, { fxRows: [fx('CAD', '2026-12-14', 'valet', 5.25), fx('CAD', '2026-12-14', 'h10', 5.2)] });
  await ok('POST', ledger(TFSA), cashIn('CAD', 4000));
  await ok('POST', ledger(TFSA), buyXiu());
  const result = await valuation(TFSA);
  assert.equal(result.cnyValue, 21000);
  assert.equal(result.incomplete, false);
  assert.deepEqual(result.byCurrency.map(({ currency, amount, rate, cnyValue, rateDate, rateSource }) => [currency, amount, rate, cnyValue, rateDate, rateSource]),
    [['CAD', 4000, 5.25, 21000, '2026-12-14', 'valet']]);
  assert.equal(result.fxRateQuotes.CAD.source, 'valet');
  assert.equal(new Date(result.asOf).toISOString(), new Date(NOW).toISOString());
});

test('同日只有 H.10 5.20 与人工 5.30：¥20,800；再入账 CAD 100 转入后 ¥21,320', async (t) => {
  freshWorld(t, { fxRows: [fx('CAD', '2026-12-14', 'h10', 5.2), fx('CAD', '2026-12-14', 'manual', 5.3)] });
  await ok('POST', ledger(TFSA), cashIn('CAD', 4000));
  await ok('POST', ledger(TFSA), buyXiu());
  assert.equal((await valuation(TFSA)).cnyValue, 20800);
  await ok('POST', ledger(TFSA), cashIn('CAD', 100, '2026-01-06'));
  const after = await valuation(TFSA);
  assert.equal(after.cnyValue, 21320);
  assert.equal(after.fxRateQuotes.CAD.source, 'h10');
});

test('未分配美元账户同一规则折算为 ¥15,120；与家庭总览中该账户行金额一致', async (t) => {
  freshWorld(t, { fxRows: [fx('USD', '2026-12-14', 'valet', 7.56)] });
  await ok('POST', ledger(UNASSIGNED_USD), cashIn('USD', 2000));
  const result = await valuation(UNASSIGNED_USD);
  assert.equal(result.cnyValue, 15120);
  const family = await summary();
  assert.equal(rowOf(family, UNASSIGNED_USD).cnyValue, result.cnyValue, '同组流水、行情、汇率下两处一致');
  assert.equal(family.totalCny, 15120);
});

test('负现金按原币照实计入：现金 CAD 1,000、买入 3,500 → 现金 −2,500 + 市值 3,500 = 1,000', async (t) => {
  freshWorld(t, { fxRows: [fx('CAD', '2026-12-14', 'valet', 5)] });
  await ok('POST', ledger(TFSA), cashIn('CAD', 1000));
  await ok('POST', ledger(TFSA), buyXiu());
  const result = await valuation(TFSA);
  assert.deepEqual([result.byCurrency[0].amount, result.cnyValue], [1000, 5000]);
  const cash = await ok('GET', `/api/source-accounts/${TFSA}/cash`);
  assert.equal(cash.currencies[0].balance, -2500);
});

test('美元标的完全缺价：账户估值不完整，cnyValue 为 null，可估值的加元部分 ¥5,200 保留，原币明细仍在', async (t) => {
  freshWorld(t, { fxRows: [fx('CAD', '2026-12-14', 'valet', 5.2), fx('USD', '2026-12-14', 'valet', 7.1)] });
  await ok('POST', ledger(TFSA), cashIn('CAD', 1000));
  await ok('POST', ledger(TFSA), cashIn('USD', 100)); // 美元现金有依据，缺项只剩缺价
  await ok('POST', ledger(TFSA), { symbol: 'AAPL.US', action: 'div_reinvest', quantity: 10, price: 90, currency: 'USD', date: '2026-01-05' });
  const result = await valuation(TFSA);
  assert.equal(result.incomplete, true);
  assert.equal(result.cnyValue, null);
  assert.equal(result.valuedCnyValue, 5200);
  const cad = result.byCurrency.find(row => row.currency === 'CAD');
  const usd = result.byCurrency.find(row => row.currency === 'USD');
  assert.deepEqual([cad.amount, cad.cnyValue], [1000, 5200]);
  assert.equal(usd.amount, null);
  assert.deepEqual(result.missing, [{ currency: 'USD', code: 'VALUE_MISSING', symbols: [{ symbol: 'AAPL.US', reason: 'PRICE_MISSING' }], cashMissing: false }]);
  const family = await summary();
  assert.equal(family.totalCny, 5200, '家庭总额保留可估值部分');
  const row = rowOf(family, TFSA);
  assert.deepEqual([row.cnyValue, row.valuedCnyValue, row.incomplete], [null, 5200, true]);
});

test('#243 有持仓但账本没有该币种现金记录：现金未知，该币种整体不计入，不按 0 补（与家庭资产日历同口径）', async (t) => {
  freshWorld(t, { fxRows: [fx('CAD', '2026-12-14', 'valet', 5.2), fx('USD', '2026-12-14', 'valet', 7.1)] });
  await ok('POST', ledger(TFSA), cashIn('CAD', 1000));
  await ok('POST', ledger(TFSA), { symbol: 'AAPL.US', action: 'div_reinvest', quantity: 10, price: 90, currency: 'USD', date: '2026-01-05' });
  const result = await valuation(TFSA);
  assert.equal(result.incomplete, true);
  assert.equal(result.byCurrency.find(row => row.currency === 'USD').amount, null);
  assert.equal(result.missing[0].cashMissing, true);
  assert.equal((await summary()).totalCny, 5200);
});

test('账户 id 无效 400，不存在 404；空账户估值为 0 且完整', async (t) => {
  freshWorld(t, { fxRows: [fx('CAD', '2026-12-14', 'valet', 5)] });
  assert.equal((await call('GET', '/api/source-accounts/not-an-id/valuation')).status, 400);
  assert.equal((await call('GET', '/api/source-accounts/64b0000000000000000000ff/valuation')).status, 404);
  const empty = await valuation(RRSP);
  assert.deepEqual([empty.cnyValue, empty.incomplete, empty.byCurrency], [0, false, []]);
});

// ───────────────────────── #179 家庭总览逐户概要 ─────────────────────────

test('分组：加拿大长钱 TFSA ¥12,800 + RRSP ¥8,000 = ¥20,800；美元投资 1 户 ¥10,000；未分配 ¥5,120；家庭总额 ¥35,920，每户只计一次', async (t) => {
  freshWorld(t, { fxRows: [fx('CAD', '2026-12-14', 'valet', 5), fx('USD', '2026-12-14', 'valet', 10)] });
  await ok('POST', ledger(TFSA), cashIn('CAD', 2560));
  await ok('POST', ledger(RRSP), cashIn('CAD', 1600));
  await ok('POST', ledger(US_ACCOUNT), cashIn('USD', 1000));
  await ok('POST', ledger(UNASSIGNED_USD), cashIn('CAD', 1024));
  const family = await summary();
  const group = id => family.portfolioContributions.find(item => item.portfolioId === id);
  assert.deepEqual(group(CA_LONG).accounts.map(row => [row.accountName, row.broker, row.cnyValue]), [['TFSA', 'wealthsimple', 12800], ['RRSP', 'questrade', 8000]]);
  assert.deepEqual([group(CA_LONG).accountCount, group(CA_LONG).cnyValue], [2, 20800]);
  assert.deepEqual([group(US_FUND).accountCount, group(US_FUND).cnyValue], [1, 10000]);
  const unassigned = family.portfolioContributions.find(item => item.portfolioId === null);
  assert.deepEqual([unassigned.name, unassigned.accountCount, unassigned.cnyValue], ['未分配账户', 1, 5120]);
  assert.equal(family.totalCny, 35920);
  const all = family.portfolioContributions.flatMap(item => item.accounts);
  assert.equal(all.length, 4);
  assert.equal(new Set(all.map(row => row.accountId)).size, 4, '各账户只出现一次');
  assert.equal(all.reduce((sum, row) => sum + row.cnyValue, 0), 35920);
  assert.equal(family.portfolioContributions.filter(item => item.portfolioId).length, 2, '组合数仍为 2，未分配不计');
});

test('全部账户都已分配时没有「未分配」分组', async (t) => {
  freshWorld(t, { fxRows: [fx('CAD', '2026-12-14', 'valet', 5)], accounts: [{ _id: TFSA, broker: 'wealthsimple', accountKeyHash: 'h1', alias: 'TFSA', portfolioId: CA_LONG }] });
  await ok('POST', ledger(TFSA), cashIn('CAD', 100));
  const family = await summary();
  assert.equal(family.portfolioContributions.some(item => item.portfolioId === null), false);
});

test('组合数：2 个未归档 + 1 个有成员的归档（标已归档、可展开、金额只计一次）；空归档组合不列出', async (t) => {
  freshWorld(t, {
    fxRows: [fx('CAD', '2026-12-14', 'valet', 5)],
    portfolios: [
      { _id: CA_LONG, name: '加拿大长钱', currency: 'CAD' }, { _id: US_FUND, name: '美元投资', currency: 'USD' },
      { _id: ARCHIVED_WITH_MEMBER, name: '旧组合', currency: 'CAD', archived: true },
      { _id: ARCHIVED_EMPTY, name: '空归档', currency: 'CAD', archived: true }
    ],
    accounts: [
      { _id: TFSA, broker: 'wealthsimple', accountKeyHash: 'h1', alias: 'TFSA', portfolioId: CA_LONG },
      { _id: OLD_ACCOUNT, broker: 'questrade', accountKeyHash: 'h5', alias: '旧账户', portfolioId: ARCHIVED_WITH_MEMBER }
    ]
  });
  await ok('POST', ledger(TFSA), cashIn('CAD', 100));
  await ok('POST', ledger(OLD_ACCOUNT), cashIn('CAD', 200));
  const family = await summary();
  const listed = family.portfolioContributions.filter(item => item.portfolioId);
  assert.deepEqual(listed.map(item => item.name).sort(), ['加拿大长钱', '旧组合', '美元投资']);
  assert.equal(listed.length, 3);
  const old = listed.find(item => item.portfolioId === ARCHIVED_WITH_MEMBER);
  assert.deepEqual([old.archived, old.accountCount, old.cnyValue, old.accounts[0].accountName], [true, 1, 1000, '旧账户']);
  assert.equal(listed.find(item => item.portfolioId === US_FUND).accountCount, 0, '无成员的未归档组合仍列出，0 户');
  assert.equal(family.totalCny, 1500);
  assert.equal(family.portfolioContributions.some(item => item.portfolioId === ARCHIVED_EMPTY), false);
});

test('舍入：两户原始金额各 ¥100.004，账户行各 ¥100.00，组合小计与家庭总额均 ¥200.01', () => {
  const summaryOf = buildFamilySummary({
    accounts: [{ accountId: 'a', portfolioId: 'p', buckets: { CNY: 100.004 } }, { accountId: 'b', portfolioId: 'p', buckets: { CNY: 100.004 } }],
    portfolios: [{ portfolioId: 'p', name: '组合', currency: 'CNY' }]
  });
  const [group] = summaryOf.portfolioContributions;
  assert.deepEqual(group.accounts.map(row => row.cnyValue), [100, 100]);
  assert.equal(group.cnyValue, 200.01);
  assert.equal(summaryOf.totalCny, 200.01);
});

test('舍入：账户行不被组合小计回推（0.005 档），未完成账户行为 null 而总额保留可估值部分', () => {
  const result = buildFamilySummary({
    accounts: [{ accountId: 'a', portfolioId: 'p', buckets: { CAD: 1000, USD: null } }],
    portfolios: [{ portfolioId: 'p', name: '组合', currency: 'CAD' }],
    rates: { CAD: 5.2, USD: 7.1 }
  });
  const [group] = result.portfolioContributions;
  assert.deepEqual(group.accounts, [{ accountId: 'a', cnyValue: null, valuedCnyValue: 5200, incomplete: true }]);
  assert.equal(group.cnyValue, null, '组合小计缺项沿用既有语义');
  assert.equal(result.totalCny, 5200);
});
