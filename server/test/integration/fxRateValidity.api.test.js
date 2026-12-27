// server/test/integration/fxRateValidity.api.test.js
// #254（Spec #253 AC-01~03）：隔离 MongoDB 固定报价，经真实 API 核对查询时点（家庭总览 / 券商账户详情）
// 与家庭日终（资产日历）两条输入的有效性、采用日期、来源、缺项与仅供参考报价。
process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-fx-validity-api-logs');
process.env.SCHEDULER_TIMEZONE = 'America/Toronto';
process.env.MARKET_TIMEZONE = 'America/Toronto';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const app = require('../../app');
const { startMongod, available } = require('../../../cron-worker/test/helpers/disposableMongod');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const FxRate = require('@portomind/shared/models/fxRate');
const Portfolio = require('@portomind/shared/models/portfolio');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');

const IDS = Object.freeze({
  portfolio: '64b000000000000000000c01',
  cad: '64b000000000000000000d01',
  usd: '64b000000000000000000d02'
});
const SAMPLE_DATE = '2026-12-24';

let server;
let base;
let mongod;

const quote = (currency, date, source, rateToCny, extra = {}) => ({
  currency, date: new Date(`${date}T00:00:00.000Z`), source, rateToCny, dateBasis: 'quote', ...extra
});
const syncQuote = (currency, date, source, rateToCny) => ({
  currency, date: new Date(`${date}T00:00:00.000Z`), source, rateToCny, dateBasis: 'sync'
});

before(async () => {
  assert.ok(available, '本用例需要本机 mongod（或 MONGOD_BIN）');
  installAdminSession();
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  mongod = await startMongod();
  await mongoose.connect(mongod.uri);
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
});
after(async () => {
  uninstallSessionStub();
  server.close();
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map(collection => collection.deleteMany({})));
  await Portfolio.create({ _id: IDS.portfolio, name: '长钱', currency: 'CAD' });
  await SourceAccount.create([
    { _id: IDS.cad, alias: '加元户', portfolioId: IDS.portfolio },
    { _id: IDS.usd, alias: '美元户', portfolioId: null }
  ]);
  const day = '2026-01-02';
  await Transaction.insertMany([
    { sourceAccountId: IDS.cad, action: 'cash_in', currency: 'CAD', cashCurrency: 'CAD', cashAmount: 4000, date: new Date(`${day}T00:00:00.000Z`), dateKind: 'date', sequence: 0 },
    { sourceAccountId: IDS.usd, action: 'cash_in', currency: 'USD', cashCurrency: 'USD', cashAmount: 1000, date: new Date(`${day}T00:00:00.000Z`), dateKind: 'date', sequence: 1 }
  ]);
});

const clock = (t, iso) => t.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });

async function get(path) {
  const response = await fetch(`${base}${path}`, { headers: authHeaders() });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.data;
}
const summary = () => get('/api/family/summary');
const detail = id => get(`/api/source-accounts/${id}/valuation`);
const day = date => get(`/api/family/day?date=${date}`);
const accountOf = (data, id) => data.valuation.accounts.find(item => item.accountId === id);
const rowOf = (data, id, currency) => accountOf(data, id).byCurrency.find(item => item.currency === currency);
const missingOf = summary => summary.missing.find(item => item.currency === 'CAD');

const fxKey = quote => quote && ({
  date: quote.date, rateToCny: quote.rateToCny, source: quote.source, isBackup: quote.isBackup,
  dateBasis: quote.dateBasis, rateStatus: quote.rateStatus, requiredDate: quote.requiredDate, rateDirection: quote.rateDirection,
  referenceQuote: quote.referenceQuote
    ? { date: quote.referenceQuote.date, rateToCny: quote.referenceQuote.rateToCny, source: quote.referenceQuote.source, dateBasis: quote.referenceQuote.dateBasis }
    : null
});

// ─────────────── AC-01 计划停发（2026-12-25 圣诞） ───────────────

test('AC-01 查询时点：同日 er-api 优先采用；移除后有效沿用 12-24 Valet（家庭总览 + 账户详情）', async (t) => {
  clock(t, '2026-12-25T23:45:00.000Z'); // 多伦多 18:45
  await FxRate.insertMany([
    quote('CAD', '2026-12-24', 'valet', 5.25),
    quote('CAD', '2026-12-25', 'er-api', 5.2),
    quote('USD', '2026-12-24', 'valet', 7.1)
  ]);

  const withBackup = await summary();
  assert.deepEqual([withBackup.totalCny, withBackup.missing], [27900, []]);
  assert.equal(withBackup.buckets.CAD.cnyValue, 20800);
  assert.deepEqual(fxKey(withBackup.fxRateQuotes.CAD), {
    date: '2026-12-25', rateToCny: 5.2, source: 'er-api', isBackup: true, dateBasis: 'quote',
    rateStatus: 'current', requiredDate: '2026-12-25', rateDirection: 'toCny', referenceQuote: null
  });
  const cadView = await detail(IDS.cad);
  assert.deepEqual([cadView.cnyValue, cadView.incomplete], [20800, false]);
  assert.deepEqual(fxKey(cadView.fxRateQuotes.CAD), fxKey(withBackup.fxRateQuotes.CAD));
  const cadRow = cadView.byCurrency.find(row => row.currency === 'CAD');
  assert.deepEqual([cadRow.rate, cadRow.rateDate, cadRow.rateSource], [5.2, '2026-12-25', 'er-api']);

  await FxRate.deleteOne({ currency: 'CAD', source: 'er-api' });
  const carried = await summary();
  assert.deepEqual([carried.totalCny, carried.missing], [28100, []]);
  assert.deepEqual(fxKey(carried.fxRateQuotes.CAD), {
    date: '2026-12-24', rateToCny: 5.25, source: 'valet', isBackup: false, dateBasis: 'quote',
    rateStatus: 'carried', requiredDate: '2026-12-25', rateDirection: 'toCny', referenceQuote: null
  });
  const carriedView = await detail(IDS.cad);
  assert.equal(carriedView.cnyValue, 21000);
  assert.deepEqual(fxKey(carriedView.fxRateQuotes.CAD), fxKey(carried.fxRateQuotes.CAD));
});

test('AC-01 家庭日终（12-25）：同日 er-api 当前；移除后沿用 12-24 Valet 且标明沿用与原报价日', async (t) => {
  clock(t, '2026-12-26T15:00:00.000Z'); // 12-26 多伦多 10:00，12-25 已结束
  await FxRate.insertMany([
    quote('CAD', '2026-12-24', 'valet', 5.25),
    quote('CAD', '2026-12-25', 'er-api', 5.2),
    quote('USD', '2026-12-24', 'valet', 7.1)
  ]);
  const withBackup = await day('2026-12-25');
  assert.deepEqual([withBackup.date, withBackup.finished, withBackup.valuation.totalCny, withBackup.valuation.incomplete],
    ['2026-12-25', true, 27900, false]);
  const cadNow = rowOf(withBackup, IDS.cad, 'CAD');
  assert.deepEqual([cadNow.rate, cadNow.rateDate, cadNow.rateSource, cadNow.rateStatus, cadNow.cnyValue],
    [5.2, '2026-12-25', 'er-api', 'current', 20800]);

  await FxRate.deleteOne({ currency: 'CAD', source: 'er-api' });
  const carried = await day('2026-12-25');
  assert.deepEqual([carried.valuation.totalCny, carried.valuation.incomplete], [28100, false]);
  const cad = rowOf(carried, IDS.cad, 'CAD');
  assert.deepEqual([cad.rate, cad.rateDate, cad.rateSource, cad.rateBasis, cad.rateStatus, cad.requiredDate, cad.rateDirection],
    [5.25, '2026-12-24', 'valet', 'quote', 'carried', '2026-12-25', 'toCny']);
  assert.equal(cad.referenceQuote, null);
  assert.equal(cad.cnyValue, 21000);
  assert.equal(carried.valuation.gaps.some(gap => gap.code.startsWith('FX_')), false, '停发沿用不再标作待核实');
});

// ─────────────── AC-02 / AC-03 应发未到、只有过期报价 ───────────────

const MISSING_SCENARIOS = [
  ['AC-02 12-24 应发未到（最近 12-23 Valet 仅供参考）', '2026-12-23', 5.25],
  ['AC-03 12-24 只有 12-18 过期报价', '2026-12-18', 5.2]
];

for (const [label, quoteDate, cadRate] of MISSING_SCENARIOS) {
  test(`${label} · 查询时点（家庭总览 + 账户详情）`, async (t) => {
    clock(t, '2026-12-24T23:45:00.000Z'); // 多伦多 18:45，已过 16:30
    await FxRate.insertMany([
      quote('CAD', quoteDate, 'valet', cadRate),
      quote('USD', '2026-12-24', 'valet', 7.1)
    ]);

    const result = await summary();
    assert.deepEqual([result.totalCny, result.missing.length], [7100, 1]);
    assert.deepEqual(result.buckets.CAD, { amount: 4000, cnyValue: null, rate: null });
    assert.deepEqual(result.buckets.USD, { amount: 1000, cnyValue: 7100, rate: 7.1 });
    assert.equal(missingOf(result).accountId, IDS.cad);
    assert.equal(missingOf(result).code, 'FX_RATE_MISSING');
    assert.deepEqual(fxKey(result.fxRateQuotes.CAD), {
      date: null, rateToCny: null, source: null, isBackup: false, dateBasis: null,
      rateStatus: 'overdue', requiredDate: SAMPLE_DATE, rateDirection: 'toCny',
      referenceQuote: { date: quoteDate, rateToCny: cadRate, source: 'valet', dateBasis: 'quote' }
    });
    assert.equal(result.fxRateQuotes.USD.rateStatus, 'current');

    const cadView = await detail(IDS.cad);
    assert.deepEqual([cadView.cnyValue, cadView.incomplete], [null, true]);
    assert.deepEqual(fxKey(cadView.fxRateQuotes.CAD), fxKey(result.fxRateQuotes.CAD));
    const cadRow = cadView.byCurrency.find(row => row.currency === 'CAD');
    assert.deepEqual([cadRow.amount, cadRow.rate, cadRow.cnyValue, cadRow.rateDate, cadRow.rateSource],
      [4000, null, null, null, null]);
  });

  test(`${label} · 家庭日终（12-24）`, async (t) => {
    clock(t, '2026-12-25T15:00:00.000Z');
    await FxRate.insertMany([
      quote('CAD', quoteDate, 'valet', cadRate),
      quote('USD', '2026-12-24', 'valet', 7.1)
    ]);

    const data = await day(SAMPLE_DATE);
    assert.deepEqual([data.valuation.totalCny, data.valuation.incomplete], [7100, true]);
    assert.equal(accountOf(data, IDS.cad).cnyValue, null);
    assert.equal(accountOf(data, IDS.usd).cnyValue, 7100);
    const cad = rowOf(data, IDS.cad, 'CAD');
    assert.deepEqual([cad.rate, cad.rateDate, cad.rateSource, cad.rateBasis, cad.rateStatus, cad.requiredDate, cad.cnyValue],
      [null, null, null, null, 'overdue', SAMPLE_DATE, null]);
    assert.deepEqual(cad.lastRate, { rate: cadRate, date: quoteDate, source: 'valet' });
    assert.equal(cad.referenceQuote.date, quoteDate);
    assert.equal(cad.referenceQuote.rateToCny, cadRate);
    assert.equal(cad.referenceQuote.source, 'valet');
    const gap = data.valuation.gaps.find(item => item.code === 'FX_RATE_OVERDUE' && item.accountId === IDS.cad);
    assert.ok(gap, JSON.stringify(data.valuation.gaps));
    assert.equal(gap.currency, 'CAD');
    assert.equal(gap.impact, 'unit');
    assert.deepEqual(gap.fix, { kind: 'fx', currency: 'CAD', date: SAMPLE_DATE });
    assert.ok(gap.message.includes(SAMPLE_DATE) && gap.message.includes(quoteDate), gap.message);
  });
}

test('同步日期的旧记录不能充当有效估值：查询与日终均排除折算，仅 referenceQuote 标明 sync', async (t) => {
  await FxRate.insertMany([
    syncQuote('CAD', SAMPLE_DATE, 'er-api', 5.2),
    quote('USD', '2026-12-24', 'valet', 7.1)
  ]);

  clock(t, '2026-12-24T23:45:00.000Z');
  const result = await summary();
  assert.deepEqual([result.totalCny, result.missing.length], [7100, 1]);
  assert.equal(result.fxRateQuotes.CAD.rateStatus, 'missing');
  assert.equal(result.fxRateQuotes.CAD.rateToCny, null);
  assert.deepEqual(
    [result.fxRateQuotes.CAD.referenceQuote.date, result.fxRateQuotes.CAD.referenceQuote.rateToCny, result.fxRateQuotes.CAD.referenceQuote.dateBasis],
    [SAMPLE_DATE, 5.2, 'sync']
  );

  t.mock.timers.setTime(new Date('2026-12-25T15:00:00.000Z').getTime());
  const data = await day(SAMPLE_DATE);
  assert.deepEqual([data.valuation.totalCny, data.valuation.incomplete], [7100, true]);
  const cad = rowOf(data, IDS.cad, 'CAD');
  assert.deepEqual([cad.rate, cad.rateStatus], [null, 'missing']);
  assert.equal(cad.referenceQuote.dateBasis, 'sync');
});
