// server/test/integration/fxValidityLatest.api.test.js
// #255（Spec #253 AC-01~03）：家庭总览（GET /api/family/summary）与券商账户详情（GET /api/source-accounts/:id/valuation）
// 在同一查询时点使用同一套参考汇率有效性判断。真实 Express + 认证闸门 + 一次性 mongod；
// 固定样本账户持有现金 4,000 CAD / 1,000 CNY / 100 USD / 100 HKD，手工期望值独立于实现计算。
process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-fx-validity-latest-logs');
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
  account: '64b000000000000000000d01'
});

let server;
let base;
let mongod;

const quote = (currency, date, source, rateToCny, extra = {}) => ({
  currency, date: new Date(`${date}T00:00:00.000Z`), source, rateToCny, dateBasis: 'quote', ...extra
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
  await SourceAccount.create({ _id: IDS.account, alias: '样本账户', portfolioId: IDS.portfolio });
  const day = new Date('2026-01-02T00:00:00.000Z');
  const cashIn = (currency, amount, sequence) => ({
    sourceAccountId: IDS.account, action: 'cash_in', currency, cashCurrency: currency, cashAmount: amount,
    date: day, dateKind: 'date', sequence
  });
  await Transaction.insertMany([
    cashIn('CAD', 4000, 0),
    cashIn('CNY', 1000, 1),
    cashIn('USD', 100, 2),
    cashIn('HKD', 100, 3)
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
const detail = () => get(`/api/source-accounts/${IDS.account}/valuation`);
const accountRow = data => data.portfolioContributions.flatMap(group => group.accounts)
  .find(row => row.accountId === IDS.account);
const rowOf = (data, currency) => data.byCurrency.find(row => row.currency === currency);

const quoteCore = quote => (quote ? {
  date: quote.date,
  rateToCny: quote.rateToCny,
  source: quote.source,
  sourceLabel: quote.sourceLabel,
  isBackup: quote.isBackup,
  dateBasis: quote.dateBasis,
  rateStatus: quote.rateStatus,
  requiredDate: quote.requiredDate,
  rateDirection: quote.rateDirection,
  referenceQuote: quote.referenceQuote ? {
    date: quote.referenceQuote.date,
    rateToCny: quote.referenceQuote.rateToCny,
    source: quote.referenceQuote.source,
    dateBasis: quote.referenceQuote.dateBasis
  } : null
} : null);

/** 同一查询时点：家庭总览的该账户行、账户详情摘要与逐币种/逐报价字段必须一致。 */
function assertParity(family, view) {
  const row = accountRow(family);
  assert.ok(row, '家庭总览包含该账户行');
  assert.deepEqual(
    [row.cnyValue, row.incomplete, row.valuedCnyValue],
    [view.cnyValue, view.incomplete, view.valuedCnyValue],
    '家庭总览账户行与账户详情金额/完整状态一致'
  );
  for (const currency of ['CAD', 'USD', 'HKD']) {
    assert.deepEqual(family.fxRateQuotes[currency], view.fxRateQuotes[currency], `${currency} 两处同一笔报价与状态`);
  }
  assert.equal(family.fxRateQuotes.CNY, undefined, '人民币不列参考汇率');
  assert.equal(view.fxRateQuotes.CNY, undefined, '账户详情人民币不列参考汇率');
  for (const missing of view.missing.filter(item => item.code === 'FX_RATE_MISSING')) {
    const counterpart = family.missing.find(item => item.accountId === IDS.account && item.currency === missing.currency);
    assert.ok(counterpart, `家庭总览列出 ${missing.currency} 缺汇率`);
    assert.deepEqual(
      [counterpart.code, counterpart.rateStatus, counterpart.requiredDate, counterpart.referenceQuote, counterpart.rateDirection],
      [missing.code, missing.rateStatus, missing.requiredDate, missing.referenceQuote, missing.rateDirection]
    );
  }
  for (const rowOfCurrency of view.byCurrency.filter(item => item.currency !== 'CNY')) {
    const quote = view.fxRateQuotes[rowOfCurrency.currency];
    assert.deepEqual(
      [rowOfCurrency.rate, rowOfCurrency.rateDate, rowOfCurrency.rateSource, rowOfCurrency.rateStatus,
        rowOfCurrency.requiredDate, rowOfCurrency.referenceQuote, rowOfCurrency.rateDirection],
      [quote.rateToCny, quote.date, quote.source, quote.rateStatus, quote.requiredDate, quote.referenceQuote, quote.rateDirection],
      `${rowOfCurrency.currency} 逐币种折算依据与采用报价一致`
    );
  }
}

// ─────────────── AC-01 · 2026-12-25 圣诞节计划停发 ───────────────

test('AC-01 12-25 当地 18:45：有同日 er-api 采用它；移除备份后沿用 12-24 Valet 并计入 CAD 折算', async (t) => {
  clock(t, '2026-12-25T23:45:00.000Z'); // 多伦多 18:45
  await FxRate.insertMany([
    quote('CAD', '2026-12-24', 'valet', 5.25),
    quote('CAD', '2026-12-25', 'er-api', 5.2),
    quote('USD', '2026-12-24', 'valet', 7.1),
    quote('HKD', '2026-12-24', 'valet', 0.92)
  ]);
  // CAD 4,000 × 5.20 + CNY 1,000 + USD 100 × 7.10 + HKD 100 × 0.92 = 20,800 + 1,000 + 710 + 92
  const expectedWithBackup = 20800 + 1000 + 710 + 92;

  const withBackup = await summary();
  const detailWithBackup = await detail();
  assert.deepEqual([withBackup.totalCny, withBackup.missing], [expectedWithBackup, []]);
  assert.deepEqual([accountRow(withBackup).cnyValue, accountRow(withBackup).incomplete], [expectedWithBackup, false]);
  assert.deepEqual([detailWithBackup.cnyValue, detailWithBackup.incomplete], [expectedWithBackup, false]);
  assert.deepEqual(quoteCore(withBackup.fxRateQuotes.CAD), {
    date: '2026-12-25', rateToCny: 5.2, source: 'er-api', sourceLabel: 'er-api（备份）', isBackup: true,
    dateBasis: 'quote', rateStatus: 'current', requiredDate: '2026-12-25', rateDirection: 'toCny', referenceQuote: null
  });
  assert.deepEqual(quoteCore(detailWithBackup.fxRateQuotes.CAD), quoteCore(withBackup.fxRateQuotes.CAD));
  const cadWithBackup = rowOf(detailWithBackup, 'CAD');
  assert.deepEqual(
    [cadWithBackup.amount, cadWithBackup.rate, cadWithBackup.cnyValue, cadWithBackup.rateDate, cadWithBackup.rateSource, cadWithBackup.rateStatus],
    [4000, 5.2, 20800, '2026-12-25', 'er-api', 'current']
  );
  assertParity(withBackup, detailWithBackup);

  await FxRate.deleteOne({ currency: 'CAD', source: 'er-api' });
  // 移除备份：计划停发日沿用 12-24 Valet 5.25 → 4,000 × 5.25 + 1,000 + 710 + 92
  const expectedCarried = 21000 + 1000 + 710 + 92;
  const carried = await summary();
  const detailCarried = await detail();
  assert.deepEqual([carried.totalCny, carried.missing], [expectedCarried, []]);
  assert.deepEqual([accountRow(carried).cnyValue, accountRow(carried).incomplete], [expectedCarried, false]);
  assert.deepEqual([detailCarried.cnyValue, detailCarried.incomplete], [expectedCarried, false]);
  assert.deepEqual(quoteCore(carried.fxRateQuotes.CAD), {
    date: '2026-12-24', rateToCny: 5.25, source: 'valet', sourceLabel: 'Valet', isBackup: false,
    dateBasis: 'quote', rateStatus: 'carried', requiredDate: '2026-12-25', rateDirection: 'toCny', referenceQuote: null
  });
  assert.equal(carried.fxRateQuotes.CAD.referenceQuote, null);
  const cadCarried = rowOf(detailCarried, 'CAD');
  assert.deepEqual(
    [cadCarried.amount, cadCarried.rate, cadCarried.cnyValue, cadCarried.rateDate, cadCarried.rateSource, cadCarried.rateStatus, cadCarried.requiredDate],
    [4000, 5.25, 21000, '2026-12-24', 'valet', 'carried', '2026-12-25']
  );
  assertParity(carried, detailCarried);
});

// ─────────────── AC-02 / AC-03 · 12-24 当地 18:45 应发未到、只剩过期报价 ───────────────

const MISSING_SCENARIOS = [
  ['AC-02 应发未到（保留 12-23 Valet 仅供参考）', '2026-12-23', 5.25],
  ['AC-03 只有 12-18 过期报价（仅供参考）', '2026-12-18', 5.2]
];

for (const [label, quoteDate, cadRate] of MISSING_SCENARIOS) {
  test(`${label}：两处均排除 CAD 折算，保留 4,000 CAD 及其他已知 RMB，标明 requiredDate 与参考报价`, async (t) => {
    clock(t, '2026-12-24T23:45:00.000Z'); // 多伦多 18:45，已过 16:30 发布截止
    await FxRate.insertMany([
      quote('CAD', quoteDate, 'valet', cadRate),
      quote('USD', '2026-12-24', 'valet', 7.1),
      quote('HKD', '2026-12-24', 'valet', 0.92)
    ]);

    // CAD 折算不计入：已知部分 = CNY 1,000 + USD 100 × 7.10 + HKD 100 × 0.92 = 1,802
    const known = 1000 + 710 + 92;
    const family = await summary();
    const view = await detail();

    assert.equal(family.totalCny, known, '家庭总额保留其他已知人民币金额，不因 CAD 缺项归零');
    assert.deepEqual(family.buckets.CAD, { amount: 4000, cnyValue: null, rate: null });
    assert.deepEqual(family.buckets.CNY, { amount: 1000, cnyValue: 1000, rate: 1 });
    assert.deepEqual(family.buckets.USD, { amount: 100, cnyValue: 710, rate: 7.1 });
    assert.deepEqual(family.buckets.HKD, { amount: 100, cnyValue: 92, rate: 0.92 });

    assert.deepEqual([accountRow(family).cnyValue, accountRow(family).incomplete, accountRow(family).valuedCnyValue],
      [null, true, known]);
    assert.deepEqual([view.cnyValue, view.incomplete, view.valuedCnyValue], [null, true, known]);

    // 采用报价/状态/方向：缺项不采用旧报价，旧报价仅在 referenceQuote
    assert.deepEqual(quoteCore(family.fxRateQuotes.CAD), {
      date: null, rateToCny: null, source: null, sourceLabel: null, isBackup: false, dateBasis: null,
      rateStatus: 'overdue', requiredDate: '2026-12-24', rateDirection: 'toCny',
      referenceQuote: { date: quoteDate, rateToCny: cadRate, source: 'valet', dateBasis: 'quote' }
    });
    assert.equal(family.fxRateQuotes.USD.rateStatus, 'current');
    assert.equal(family.fxRateQuotes.HKD.rateStatus, 'current');

    const cadRow = rowOf(view, 'CAD');
    assert.deepEqual([cadRow.amount, cadRow.rate, cadRow.cnyValue], [4000, null, null], '保留原币金额，折算为空');
    assert.deepEqual(
      [cadRow.rateStatus, cadRow.requiredDate, cadRow.rateDirection],
      ['overdue', '2026-12-24', 'toCny']
    );
    assert.deepEqual(
      [cadRow.referenceQuote.date, cadRow.referenceQuote.rateToCny, cadRow.referenceQuote.source, cadRow.referenceQuote.dateBasis],
      [quoteDate, cadRate, 'valet', 'quote']
    );
    // 人民币恒为 1，不因缺项受影响
    const cnyRow = rowOf(view, 'CNY');
    assert.deepEqual([cnyRow.amount, cnyRow.rate, cnyRow.cnyValue, cnyRow.rateStatus, cnyRow.referenceQuote],
      [1000, 1, 1000, 'current', null]);

    const missingCad = family.missing.find(item => item.currency === 'CAD');
    assert.equal(missingCad.code, 'FX_RATE_MISSING');
    assert.deepEqual(
      [missingCad.rateStatus, missingCad.requiredDate, missingCad.rateDirection],
      ['overdue', '2026-12-24', 'toCny']
    );
    assert.deepEqual(
      [missingCad.referenceQuote.date, missingCad.referenceQuote.rateToCny, missingCad.referenceQuote.source],
      [quoteDate, cadRate, 'valet']
    );
    assertParity(family, view);
  });
}

// ─────────────── 完全没有记录的币种：按统一规则合成缺失说明 ───────────────

test('用到但没有任何 FxRate 记录的币种：两处均标 missing，保留原币与其他已知 RMB', async (t) => {
  clock(t, '2026-12-25T23:45:00.000Z'); // 圣诞计划停发日，最近应发日为 12-24
  await FxRate.insertMany([
    quote('CAD', '2026-12-24', 'valet', 5.25),
    quote('USD', '2026-12-24', 'valet', 7.1)
    // 无 HKD 记录：应合成 missing，requiredDate 取最近已到截止点的应发日 12-24
  ]);
  const known = 4000 * 5.25 + 1000 + 100 * 7.1; // 21,000 + 1,000 + 710 = 22,710
  const family = await summary();
  const view = await detail();

  assert.equal(family.totalCny, known);
  assert.deepEqual(family.buckets.HKD, { amount: 100, cnyValue: null, rate: null });
  assert.deepEqual([view.cnyValue, view.incomplete, view.valuedCnyValue], [null, true, known]);

  assert.deepEqual(quoteCore(family.fxRateQuotes.HKD), {
    date: null, rateToCny: null, source: null, sourceLabel: null, isBackup: false, dateBasis: null,
    rateStatus: 'missing', requiredDate: '2026-12-24', rateDirection: 'toCny', referenceQuote: null
  });
  const hkdRow = rowOf(view, 'HKD');
  assert.deepEqual(
    [hkdRow.amount, hkdRow.rate, hkdRow.cnyValue, hkdRow.rateStatus, hkdRow.requiredDate, hkdRow.referenceQuote, hkdRow.rateDirection],
    [100, null, null, 'missing', '2026-12-24', null, 'toCny']
  );
  const missingHkd = family.missing.find(item => item.currency === 'HKD');
  assert.deepEqual(
    [missingHkd.code, missingHkd.rateStatus, missingHkd.requiredDate, missingHkd.referenceQuote, missingHkd.rateDirection],
    ['FX_RATE_MISSING', 'missing', '2026-12-24', null, 'toCny']
  );
  assertParity(family, view);
});
