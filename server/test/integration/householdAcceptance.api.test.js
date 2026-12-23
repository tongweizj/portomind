// server/test/integration/householdAcceptance.api.test.js
// TASK-181（Spec #176）：用同一组固定数据验收「家庭总览 → 券商账户详情」，并把实际取价、取汇率、金额逐条记入证据。
// 起真实 Express + 认证闸门；账本走 importWorld 内存替身，行情与汇率走真实取值（内存 Price / FxRate），时钟固定。全部为合成数据。
// 设 ACCEPTANCE_EVIDENCE=<文件> 时，把每条核对写成 JSON，供填写验收记录；不设则只断言。
process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-household-acceptance-logs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const { useFxStore } = require('../helpers/fxStore');
const Asset = require('@portomind/shared/models/asset');
const Price = require('@portomind/shared/models/price');
const MarketDayStatus = require('@portomind/shared/models/marketDayStatus');
const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');

const CA_LONG = '64b000000000000000000c01';
const US_FUND = '64b000000000000000000c02';
const TFSA = '64b000000000000000000d01';
const RRSP = '64b000000000000000000d02';
const US_IN_PORTFOLIO = '64b000000000000000000d03';
const UNASSIGNED_USD = '64b000000000000000000d04';

const evidence = [];
const record = (entry) => { evidence.push(entry); return entry; };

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
  if (process.env.ACCEPTANCE_EVIDENCE) fs.writeFileSync(process.env.ACCEPTANCE_EVIDENCE, JSON.stringify(evidence, null, 2));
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
const summary = () => ok('GET', '/api/family/summary');
const detail = id => ok('GET', `/api/source-accounts/${id}/valuation`);
const positions = id => ok('GET', `/api/source-accounts/${id}/positions`);
const calendar = () => ok('GET', '/api/trading-calendar');
const rowOf = (family, accountId) => family.portfolioContributions.flatMap(group => group.accounts).find(row => row.accountId === accountId);
const groupOf = (family, portfolioId) => family.portfolioContributions.find(group => group.portfolioId === portfolioId);
const fxKey = quote => (quote ? { rateToCny: quote.rateToCny, date: quote.date, source: quote.source } : null);

const day = value => new Date(`${value}T00:00:00.000Z`);
const quote = (currency, date, source, rateToCny, extra = {}) => ({ currency, date: day(date), source, rateToCny, dateBasis: 'quote', ...extra });
const stamp = date => new Date(`${date}T05:00:00Z`); // 当地 0 点

/** 价格内存库：rows = [{ symbol, date | timestamp, price }]；按查询时点截断由真实 marketData 代码完成。 */
function usePrices(t, rows) {
  const store = rows.map(row => ({ symbol: row.symbol, price: row.price, timestamp: row.timestamp || stamp(row.date), source: 'yahoo' }));
  const upTo = (symbol, bound) => store.filter(row => row.symbol === symbol && (!bound || row.timestamp <= bound)).sort((a, b) => b.timestamp - a.timestamp);
  t.mock.method(Asset, 'aggregate', async () => [{ symbol: 'XIU.TO', market: 'CA' }, { symbol: 'AAPL.US', market: 'US' }, { symbol: 'VTI.US', market: 'US' }]);
  t.mock.method(Price, 'findOne', filter => ({ sort: () => ({ lean: async () => upTo(filter.symbol, filter.timestamp?.$lte)[0] ?? null }) }));
  return store;
}

/** 日历只需要「无休市资料」的空库，汇率列走真实 FxRate 取值。 */
function useEmptyMarketDays(t) {
  t.mock.method(MarketDayStatus, 'find', () => { const chain = { sort: () => chain, lean: async () => [] }; return chain; });
}

function world(t, { now, fxRows = [], prices = [], accounts } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });
  const fxStore = useFxStore(t, fxRows);
  const priceStore = usePrices(t, prices);
  useEmptyMarketDays(t);
  installImportWorld(t, {
    portfolios: [{ _id: CA_LONG, name: '加拿大长钱', currency: 'CAD' }, { _id: US_FUND, name: '美元投资', currency: 'USD' }],
    assets: [
      { _id: '64b000000000000000000e31', symbol: 'XIU.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true },
      { _id: '64b000000000000000000e33', symbol: 'AAPL.US', type: 'stock', market: 'US', currency: 'USD', active: true }
    ],
    sourceAccounts: accounts || [
      { _id: TFSA, broker: 'wealthsimple', accountKeyHash: 'h1', alias: 'TFSA', portfolioId: CA_LONG },
      { _id: RRSP, broker: 'questrade', accountKeyHash: 'h2', alias: 'RRSP', portfolioId: CA_LONG },
      { _id: US_IN_PORTFOLIO, broker: 'questrade', accountKeyHash: 'h3', alias: '美元账户', portfolioId: US_FUND },
      { _id: UNASSIGNED_USD, broker: 'wealthsimple', accountKeyHash: 'h4', alias: '美元未分配', portfolioId: null }
    ]
  });
  t.mock.method(RebalanceRecord, 'find', () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }));
  return { fxStore, priceStore };
}

const cashIn = (currency, amount) => ({ action: 'cash_in', currency, amount, date: '2026-01-02' });
const buyXiu = quantity => ({ symbol: 'XIU.TO', action: 'buy', quantity, price: 35, date: '2026-01-05' });
const holdAapl = quantity => ({ symbol: 'AAPL.US', action: 'div_reinvest', quantity, price: 90, currency: 'USD', date: '2026-01-05' });

// ───────────────────────── 验收 1：¥35,920 主链路与归属 ─────────────────────────

test('A1 ¥35,920 家庭：概要行与详情同值（¥20,800 / ¥15,120），持仓、原币现金、流水归属各自独立', async (t) => {
  const now = '2026-12-14T15:00:00Z';
  world(t, { now, fxRows: [quote('CAD', '2026-12-14', 'er-api', 5.2), quote('USD', '2026-12-14', 'valet', 7.56)], prices: [{ symbol: 'XIU.TO', date: '2026-12-14', price: 35 }] });
  await ok('POST', ledger(TFSA), cashIn('CAD', 4000));
  await ok('POST', ledger(TFSA), buyXiu(100));
  await ok('POST', ledger(RRSP), cashIn('CAD', 1));      // 另一个账户的流水不得混入 TFSA
  await ok('POST', ledger(UNASSIGNED_USD), cashIn('USD', 2000));

  const family = await summary();
  const cad = await detail(TFSA);
  const usd = await detail(UNASSIGNED_USD);
  assert.deepEqual([rowOf(family, TFSA).cnyValue, cad.cnyValue], [20800, 20800]);
  assert.deepEqual([rowOf(family, UNASSIGNED_USD).cnyValue, usd.cnyValue], [15120, 15120]);
  assert.equal(rowOf(family, RRSP).cnyValue, 5.2, '另一户只有 CAD 1');
  assert.equal(family.totalCny, 35925.2);
  assert.equal(family.portfolioContributions.flatMap(group => group.accounts).length, 4, '每户只计一次');

  const held = (await positions(TFSA)).positions;
  assert.deepEqual([held.length, held[0].symbol, held[0].quantity, held[0].latestPrice], [1, 'XIU.TO', 100, 35]);
  assert.equal((await positions(UNASSIGNED_USD)).positions.length, 0);
  const cash = await ok('GET', `/api/source-accounts/${TFSA}/cash`);
  assert.deepEqual(cash.currencies.map(row => [row.currency, row.balance]), [['CAD', 500]]);
  const txs = await call('GET', `${ledger(TFSA)}?page=1&pageSize=50`);
  assert.equal(txs.body.pagination.total, 2);
  assert.ok(txs.body.data.every(tx => tx.sourceAccountId === TFSA), '流水只含本账户');

  record({ id: 'A1', scenario: '主链路与归属', queryAt: now, sample: 'TFSA：CAD 4,000 入金、买 XIU×100@35、现金 CAD 500；未分配美元账户：USD 2,000；另一加元账户 CAD 1',
    expected: { tfsa: 20800, unassignedUsd: 15120, familyTotalWithOtherAccount: 35925.2 },
    actual: { tfsaRow: rowOf(family, TFSA).cnyValue, tfsaDetail: cad.cnyValue, usdRow: rowOf(family, UNASSIGNED_USD).cnyValue, usdDetail: usd.cnyValue, total: family.totalCny },
    positions: held.map(({ symbol, quantity, latestPrice, priceDate }) => ({ symbol, quantity, latestPrice, priceDate })), cashCAD: 500, txTotal: txs.body.pagination.total,
    fx: { CAD: fxKey(cad.fxRateQuotes.CAD), USD: fxKey(usd.fxRateQuotes.USD) }, detailAsOf: cad.asOf, familyAsOf: family.asOf });
});

// ───────────────────────── 验收 2：美元报价回退与完全缺价 ─────────────────────────

for (const [label, prices, expectedValue, expectedDate, expectedBasis] of [
  ['周五有价 100', [{ symbol: 'AAPL.US', date: '2026-12-11', price: 100 }, { symbol: 'AAPL.US', date: '2026-12-10', price: 98 }], 7100, '2026-12-11', 'previous-trading-day'],
  ['周五缺价、周四 98', [{ symbol: 'AAPL.US', date: '2026-12-10', price: 98 }], 6958, '2026-12-10', 'earlier']
]) {
  test(`A2 美元标的周一缺价（${label}）：账户现价日期、账户行、组合小计、家庭总额同源`, async (t) => {
    const now = '2026-12-14T15:00:00Z';
    world(t, { now, fxRows: [quote('USD', '2026-12-14', 'valet', 7.1)], prices });
    // 美元现金有依据且净额为 0（入金再出金），缺项只剩缺价
    await ok('POST', ledger(US_IN_PORTFOLIO), cashIn('USD', 500));
    await ok('POST', ledger(US_IN_PORTFOLIO), { action: 'cash_out', currency: 'USD', amount: 500, date: '2026-01-03' });
    await ok('POST', ledger(US_IN_PORTFOLIO), holdAapl(10));
    const family = await summary();
    const row = rowOf(family, US_IN_PORTFOLIO);
    const held = (await positions(US_IN_PORTFOLIO)).positions[0];
    const view = await detail(US_IN_PORTFOLIO);
    assert.deepEqual([row.cnyValue, view.cnyValue, groupOf(family, US_FUND).cnyValue, family.totalCny], [expectedValue, expectedValue, expectedValue, expectedValue]);
    assert.deepEqual([held.priceDate, held.priceBasis, held.marketValue], [expectedDate, expectedBasis, expectedValue / 7.1]);
    // #201：估值依据取自同一响应，逐标的价格与实际报价日和持仓页一致
    assert.deepEqual(view.holdings.map(({ symbol, currency, quantity, price, priceDate, priceBasis, priceSource }) => ({ symbol, currency, quantity, price, priceDate, priceBasis, priceSource })),
      [{ symbol: 'AAPL.US', currency: 'USD', quantity: 10, price: held.latestPrice, priceDate: expectedDate, priceBasis: expectedBasis, priceSource: 'yahoo' }]);
    record({ id: `A2-${label}`, scenario: '美元报价回退', queryAt: now, sample: 'AAPL.US×10（USD），挂牌市场 US，USD 汇率 7.10',
      expected: { price: expectedValue / 7.1 / 10, priceDate: expectedDate, value: expectedValue },
      actual: { price: held.latestPrice, priceDate: held.priceDate, basis: held.priceBasis, row: row.cnyValue, detail: view.cnyValue, group: groupOf(family, US_FUND).cnyValue, total: family.totalCny }, fx: { USD: fxKey(view.fxRateQuotes.USD) } });
  });
}

test('A2 完全缺价：概要行与详情均「估值不完整」，家庭总额仍计入可估值的 ¥5,200，并列出缺项提示', async (t) => {
  const now = '2026-12-14T15:00:00Z';
  world(t, { now, fxRows: [quote('CAD', '2026-12-14', 'valet', 5.2), quote('USD', '2026-12-14', 'valet', 7.1)] });
  await ok('POST', ledger(TFSA), cashIn('CAD', 1000));
  await ok('POST', ledger(TFSA), holdAapl(10));
  const family = await summary();
  const row = rowOf(family, TFSA);
  const view = await detail(TFSA);
  const held = (await positions(TFSA)).positions[0];
  assert.deepEqual([row.cnyValue, row.incomplete, view.cnyValue, view.incomplete], [null, true, null, true]);
  assert.equal(held.latestPrice, null);
  assert.deepEqual(view.holdings.map(({ symbol, price, priceDate }) => [symbol, price, priceDate]), [['AAPL.US', null, null]], '缺价标的在依据里 price 为 null');
  assert.deepEqual(view.missing[0].symbols, [{ symbol: 'AAPL.US', reason: 'PRICE_MISSING' }]);
  assert.equal(family.totalCny, 5200);
  assert.equal(groupOf(family, CA_LONG).cnyValue, null);
  assert.deepEqual(family.missing.map(({ accountName, currency, code, symbols }) => [accountName, currency, code, symbols[0].symbol]), [['TFSA', 'USD', 'VALUE_MISSING', 'AAPL.US']]);
  record({ id: 'A2-完全缺价', scenario: '完全缺价', queryAt: now, sample: 'TFSA：现金 CAD 1,000 + AAPL.US×10 无任何报价；CAD 5.20、USD 7.10',
    expected: { row: '估值不完整', detail: '估值不完整', familyTotal: 5200 },
    actual: { row: row.cnyValue, rowIncomplete: row.incomplete, detail: view.cnyValue, valued: view.valuedCnyValue, total: family.totalCny, missing: family.missing.length } });
});

// ───────────────────────── 验收 3：行情入库后两处各自时点、刷新后一致 ─────────────────────────

test('A3 10:00 家庭总览 ¥20,800；行情入库后 10:01 详情 ¥20,950 且有自己的时点；刷新家庭总览后同为 ¥20,950', async (t) => {
  const t1000 = new Date('2026-12-14T15:00:00Z');
  const { priceStore } = world(t, { now: t1000.toISOString(), fxRows: [quote('CAD', '2026-12-14', 'valet', 5)], prices: [{ symbol: 'XIU.TO', date: '2026-12-14', price: 36 }] });
  await ok('POST', ledger(TFSA), cashIn('CAD', 4060));
  await ok('POST', ledger(TFSA), buyXiu(100)); // 成交价 35：现金 4,060 − 3,500 = 560；10:00 现价 36 → 市值 3,600；合计 CAD 4,160
  const at1000 = await summary();
  const value1000 = rowOf(at1000, TFSA).cnyValue;
  assert.equal(value1000, 20800, '10:00 家庭总览账户行：CAD 4,160 × 5.00');

  // 10:00:30 行情入库（晚于 10:00 的查询时点）
  priceStore.push({ symbol: 'XIU.TO', price: 36.3, timestamp: new Date('2026-12-14T15:00:30Z'), source: 'yahoo' });
  assert.equal(rowOf(await summary(), TFSA).cnyValue, 20800, '同一时钟再读（仍为 10:00）：入库价晚于查询时点，不参与');

  t.mock.timers.setTime(new Date('2026-12-14T15:01:00Z').getTime());
  const detail1001 = await detail(TFSA);
  assert.equal(detail1001.cnyValue, 20950, '10:01 详情读到入库后的价格：CAD 4,190 × 5.00');
  assert.equal(new Date(detail1001.asOf).toISOString(), '2026-12-14T15:01:00.000Z');
  assert.equal(new Date(at1000.asOf).toISOString(), '2026-12-14T15:00:00.000Z', '家庭总览保留自己的 10:00 时点');
  assert.notEqual(detail1001.cnyValue, value1000, '两处暂时不同');

  const refreshed = await summary();
  assert.equal(rowOf(refreshed, TFSA).cnyValue, detail1001.cnyValue, '刷新后同输入同金额');
  assert.equal(new Date(refreshed.asOf).toISOString(), '2026-12-14T15:01:00.000Z');
  record({ id: 'A3', scenario: '行情刷新', queryAt: ['2026-12-14T15:00:00Z', '2026-12-14T15:01:00Z'], sample: 'TFSA：现金 CAD 560 + XIU×100；CAD 5.00；XIU 36.00，15:00:30Z 入库 36.30',
    expected: { at1000: 20800, detail1001: 20950, refreshed: 20950 },
    actual: { at1000: value1000, detail1001: detail1001.cnyValue, refreshed: rowOf(refreshed, TFSA).cnyValue }, asOf: { family1000: at1000.asOf, detail1001: detail1001.asOf, familyRefreshed: refreshed.asOf } });
});

// ───────────────────────── 验收 4/5/6：汇率切换、旧 er-api、周末回退（日历 + 估值 + 详情同一笔） ─────────────────────────

const rateViews = async (accountId) => {
  const family = await summary();
  const view = await detail(accountId);
  const rows = (await calendar()).rows;
  return { family, view, calendarToday: rows[0].rates, calendarRows: rows };
};

test('A4 4,000 加元：日历 er-api 5.20 → ¥20,800；同日 Valet 5.25 入库 → ¥21,000；H.10 与人工并存 → ¥20,800；仅人工 5.10 → ¥20,400；今天人工 5.30 优先于昨天 → ¥21,200', async (t) => {
  const now = '2026-12-14T15:00:00Z';
  const { fxStore } = world(t, { now, fxRows: [quote('CAD', '2026-12-14', 'er-api', 5.2)] });
  await ok('POST', ledger(TFSA), cashIn('CAD', 4000));
  const steps = [];
  const step = async (name, expected, source) => {
    const { family, view, calendarToday } = await rateViews(TFSA);
    assert.deepEqual([rowOf(family, TFSA).cnyValue, view.cnyValue], [expected, expected], name);
    assert.equal(view.fxRateQuotes.CAD.source, source, name);
    assert.deepEqual(fxKey(view.fxRateQuotes.CAD), fxKey(family.fxRateQuotes.CAD), `${name}：两处同一笔`);
    assert.equal(calendarToday.CAD.rateToCny, view.fxRateQuotes.CAD.rateToCny, `${name}：与日历同一笔`);
    assert.equal(calendarToday.CAD.source, source);
    steps.push({ step: name, expected, row: rowOf(family, TFSA).cnyValue, detail: view.cnyValue, fx: fxKey(view.fxRateQuotes.CAD), calendar: { rateToCny: calendarToday.CAD.rateToCny, source: calendarToday.CAD.source, date: calendarToday.CAD.date } });
  };
  await step('仅 er-api 备份 5.20', 20800, 'er-api');
  fxStore.push(quote('CAD', '2026-12-14', 'valet', 5.25));
  await step('同日 Valet 5.25 入库', 21000, 'valet');
  fxStore.length = 0; fxStore.push(quote('CAD', '2026-12-14', 'h10', 5.2), quote('CAD', '2026-12-14', 'manual', 5.3));
  await step('H.10 5.20 与人工 5.30 并存', 20800, 'h10');
  fxStore.length = 0; fxStore.push(quote('CAD', '2026-12-14', 'manual', 5.1));
  await step('仅人工 5.10', 20400, 'manual');
  fxStore.length = 0; fxStore.push(quote('CAD', '2026-12-13', 'valet', 5.25), quote('CAD', '2026-12-13', 'h10', 5.2), quote('CAD', '2026-12-14', 'manual', 5.3));
  await step('今天人工 5.30 vs 昨天自动报价', 21200, 'manual');
  record({ id: 'A4', scenario: '汇率切换', queryAt: now, sample: 'TFSA 现金 CAD 4,000', steps });
});

test('A5 旧 er-api 5.20 只有同步日期：日历今天「无当日报价」，家庭总额、概要行、详情均用昨天 Valet 5.25 得 ¥21,000，旧记录仍在库', async (t) => {
  const now = '2026-12-14T15:00:00Z';
  const { fxStore } = world(t, { now, fxRows: [{ currency: 'CAD', date: day('2026-12-14'), source: 'er-api', rateToCny: 5.2 }, quote('CAD', '2026-12-13', 'valet', 5.25)] });
  await ok('POST', ledger(TFSA), cashIn('CAD', 4000));
  const { family, view, calendarToday, calendarRows } = await rateViews(TFSA);
  assert.equal(calendarToday.CAD, null, '日历今天无当日报价');
  assert.equal(calendarRows[1].rates.CAD.rateToCny, 5.25);
  assert.deepEqual([family.totalCny, rowOf(family, TFSA).cnyValue, view.cnyValue], [21000, 21000, 21000]);
  assert.deepEqual(fxKey(view.fxRateQuotes.CAD), { rateToCny: 5.25, date: '2026-12-13', source: 'valet' });
  assert.ok(fxStore.some(doc => doc.source === 'er-api' && doc.rateToCny === 5.2), '旧记录仍在库');
  record({ id: 'A5', scenario: '旧 er-api 仅同步日期', queryAt: now, sample: 'CAD 4,000；今天 er-api 5.20（仅同步日期）、昨天 Valet 5.25',
    expected: { calendarToday: '无当日报价', value: 21000 }, actual: { calendarToday: calendarToday.CAD, total: family.totalCny, row: rowOf(family, TFSA).cnyValue, detail: view.cnyValue }, fx: { CAD: fxKey(view.fxRateQuotes.CAD) }, storeKeepsOldRecord: true });
});

test('A6 周六、周日、周一都没有美元报价，用周五 Valet 7.10 把 1,000 美元折成 ¥7,100，两处一致，汇率日期为周五', async (t) => {
  const samples = [];
  for (const [label, now] of [['周六', '2026-12-12T17:00:00Z'], ['周日', '2026-12-13T17:00:00Z'], ['周一', '2026-12-14T17:00:00Z']]) {
    await t.test(label, async (sub) => {
      world(sub, { now, fxRows: [quote('USD', '2026-12-11', 'valet', 7.1)] });
      await ok('POST', ledger(UNASSIGNED_USD), cashIn('USD', 1000));
      const { family, view, calendarRows } = await rateViews(UNASSIGNED_USD);
      assert.deepEqual([family.totalCny, view.cnyValue], [7100, 7100]);
      assert.deepEqual(fxKey(view.fxRateQuotes.USD), { rateToCny: 7.1, date: '2026-12-11', source: 'valet' });
      assert.equal(calendarRows.find(row => row.date === '2026-12-11').rates.USD.rateToCny, 7.1);
      samples.push({ day: label, queryAt: now, expected: 7100, row: rowOf(family, UNASSIGNED_USD).cnyValue, detail: view.cnyValue, fx: fxKey(view.fxRateQuotes.USD) });
    });
  }
  record({ id: 'A6', scenario: '周末回退', sample: 'USD 1,000；仅周五 Valet 7.10', samples });
});
