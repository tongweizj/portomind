// #256（Spec #253 AC-01~03）：家庭资产日历与年度比较统一参考汇率有效性。
// 隔离 MongoDB + 真实 Express + 认证闸门；固定样本为单一现金账户 4,000 CAD / 1,000 CNY / 100 USD / 100 HKD
// （2025-12-31 入账，2025 年末报价齐全）。期望值手工复算，只调整 CAD 报价。
process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-fx-validity-day-logs');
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
  cash: '64b000000000000000000d01'
});
const START_DATE = '2025-12-31';

// 固定报价：1 外币 = X CNY。
//   2025-12-31：CAD 5.25 / USD 7.1 / HKD 0.91 → 4,000×5.25 + 1,000 + 100×7.1 + 100×0.91 = 22,801.00
const BASE_QUOTES = [
  ['CAD', START_DATE, 'valet', 5.25],
  ['USD', START_DATE, 'valet', 7.1],
  ['HKD', START_DATE, 'valet', 0.91]
];
// 12-23 / 12-24 的 USD、HKD 报价用于把「其他数据齐全」与 CAD 缺项隔离开。
const OTHER_CURRENCY_QUOTES = [
  ['USD', '2026-12-18', 'valet', 7.1],
  ['HKD', '2026-12-18', 'valet', 0.91],
  ['USD', '2026-12-23', 'valet', 7.1],
  ['HKD', '2026-12-23', 'valet', 0.91],
  ['USD', '2026-12-24', 'valet', 7.1],
  ['HKD', '2026-12-24', 'valet', 0.91]
];

let server;
let base;
let mongod;

const quote = ([currency, date, source, rateToCny]) => ({
  currency, date: new Date(`${date}T00:00:00.000Z`), source, rateToCny, dateBasis: 'quote'
});
const seedQuotes = rows => FxRate.insertMany(rows.map(quote));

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
  await SourceAccount.create({ _id: IDS.cash, alias: '样本现金户', portfolioId: IDS.portfolio });
  const day = new Date(`${START_DATE}T00:00:00.000Z`);
  let sequence = 0;
  const cashIn = (currency, cashAmount) => ({
    sourceAccountId: IDS.cash, action: 'cash_in', currency, cashCurrency: currency,
    cashAmount, date: new Date(day), dateKind: 'date', sequence: sequence++
  });
  await Transaction.insertMany([
    cashIn('CAD', 4000), cashIn('CNY', 1000), cashIn('USD', 100), cashIn('HKD', 100)
  ]);
  await seedQuotes(BASE_QUOTES);
});

const clock = (t, iso) => t.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });

async function get(path) {
  const response = await fetch(`${base}${path}`, { headers: authHeaders() });
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  return payload.data;
}
const day = date => get(`/api/family/day?date=${date}`);
const annual = year => get(`/api/family/annual-comparison?year=${year}`);

const accountOf = (data, id = IDS.cash) => data.valuation.accounts.find(item => item.accountId === id);
const rowOf = (data, currency, id = IDS.cash) => accountOf(data, id).byCurrency.find(item => item.currency === currency);
const rateBasisOf = row => ({
  rate: row.rate, rateDate: row.rateDate, rateSource: row.rateSource, rateBasis: row.rateBasis,
  rateStatus: row.rateStatus, requiredDate: row.requiredDate, rateDirection: row.rateDirection
});
const referenceOf = row => row.referenceQuote && ({
  date: row.referenceQuote.date, rateToCny: row.referenceQuote.rateToCny, source: row.referenceQuote.source,
  sourceLabel: row.referenceQuote.sourceLabel, dateBasis: row.referenceQuote.dateBasis,
  rateDirection: row.referenceQuote.rateDirection
});
const fxGapsOf = data => data.valuation.gaps.filter(gap => gap.code.startsWith('FX_'));
const annualRowOf = (data, id = IDS.cash) => data.accounts.find(item => item.accountId === id);

// ─────────────── AC-01 · 计划停发（12-25 圣诞） ───────────────

test('AC-01 12-25 有同日 er-api：日终采用当前报价，年度比较取 12-25 为期末，下钻读数一致', async (t) => {
  clock(t, '2026-12-26T15:00:00.000Z'); // 多伦多 12-26 10:00；12-25 已结束，YTD 锚点为 12-25
  await seedQuotes([
    ...OTHER_CURRENCY_QUOTES,
    ['CAD', '2026-12-24', 'valet', 5.3],
    ['CAD', '2026-12-25', 'er-api', 5.2]
  ]);

  const reading = await day('2026-12-25');
  // 4,000×5.2 + 1,000 + 100×7.1 + 100×0.91 = 22,601.00
  assert.deepEqual([reading.date, reading.finished, reading.valuation.totalCny, reading.valuation.incomplete],
    ['2026-12-25', true, 22601, false]);
  assert.deepEqual(fxGapsOf(reading), []);
  const cad = rowOf(reading, 'CAD');
  assert.deepEqual(rateBasisOf(cad), {
    rate: 5.2, rateDate: '2026-12-25', rateSource: 'er-api', rateBasis: 'quote',
    rateStatus: 'current', requiredDate: '2026-12-25', rateDirection: 'toCny'
  });
  assert.equal(cad.referenceQuote, null);
  assert.deepEqual([cad.amount, cad.cash, cad.cnyValue], [4000, 4000, 20800]);
  // USD / HKD 在 12-25 停发日有效沿用 12-24 Valet
  for (const [currency, rate, cny] of [['USD', 7.1, 710], ['HKD', 0.91, 91]]) {
    const row = rowOf(reading, currency);
    assert.deepEqual(rateBasisOf(row), {
      rate, rateDate: '2026-12-24', rateSource: 'valet', rateBasis: 'quote',
      rateStatus: 'carried', requiredDate: '2026-12-25', rateDirection: 'toCny'
    });
    assert.equal(row.referenceQuote, null);
    assert.equal(row.cnyValue, cny);
  }
  assert.deepEqual([rowOf(reading, 'CNY').rate, rowOf(reading, 'CNY').cnyValue], [1, 1000]);

  const comparison = await annual(2026);
  assert.deepEqual([comparison.comparable, comparison.reason, comparison.isYtd], [true, null, true]);
  assert.deepEqual([comparison.startDate, comparison.endDate], [START_DATE, '2026-12-25']);
  assert.deepEqual([comparison.startTotalCny, comparison.endTotalCny, comparison.deltaCny], [22801, 22601, -200]);
  assert.deepEqual(annualRowOf(comparison), {
    accountId: IDS.cash, accountName: '样本现金户', broker: null, portfolioId: IDS.portfolio,
    startCny: 22801, endCny: 22601, deltaCny: -200
  });

  // 从比较结果的实际期末日期下钻：金额与报价依据同源一致
  const drill = await day(comparison.endDate);
  assert.deepEqual([drill.valuation.totalCny, accountOf(drill).cnyValue], [comparison.endTotalCny, annualRowOf(comparison).endCny]);
  assert.deepEqual(rateBasisOf(rowOf(drill, 'CAD')), {
    rate: 5.2, rateDate: '2026-12-25', rateSource: 'er-api', rateBasis: 'quote',
    rateStatus: 'current', requiredDate: '2026-12-25', rateDirection: 'toCny'
  });
});

test('AC-01 移除同日 er-api 后有效沿用 12-24 Valet：日终标明沿用与原报价日，年度比较仍取 12-25', async (t) => {
  clock(t, '2026-12-26T15:00:00.000Z');
  await seedQuotes([
    ...OTHER_CURRENCY_QUOTES,
    ['CAD', '2026-12-24', 'valet', 5.3],
    ['CAD', '2026-12-25', 'er-api', 5.2]
  ]);
  await FxRate.deleteOne({ currency: 'CAD', source: 'er-api' });

  const reading = await day('2026-12-25');
  // 4,000×5.3 + 1,000 + 710 + 91 = 23,001.00
  assert.deepEqual([reading.valuation.totalCny, reading.valuation.incomplete], [23001, false]);
  assert.deepEqual(fxGapsOf(reading), [], '计划停发日的有效沿用是确定读数，不再标作待核实');
  const cad = rowOf(reading, 'CAD');
  assert.deepEqual(rateBasisOf(cad), {
    rate: 5.3, rateDate: '2026-12-24', rateSource: 'valet', rateBasis: 'quote',
    rateStatus: 'carried', requiredDate: '2026-12-25', rateDirection: 'toCny'
  });
  assert.equal(cad.referenceQuote, null);
  assert.deepEqual([cad.amount, cad.cnyValue], [4000, 21200]);

  const comparison = await annual(2026);
  assert.deepEqual([comparison.comparable, comparison.reason], [true, null]);
  assert.deepEqual([comparison.startDate, comparison.endDate], [START_DATE, '2026-12-25']);
  assert.deepEqual([comparison.startTotalCny, comparison.endTotalCny, comparison.deltaCny], [22801, 23001, 200]);

  const drill = await day(comparison.endDate);
  assert.deepEqual([drill.valuation.totalCny, accountOf(drill).cnyValue], [comparison.endTotalCny, annualRowOf(comparison).endCny]);
  assert.deepEqual(rateBasisOf(rowOf(drill, 'CAD')), {
    rate: 5.3, rateDate: '2026-12-24', rateSource: 'valet', rateBasis: 'quote',
    rateStatus: 'carried', requiredDate: '2026-12-25', rateDirection: 'toCny'
  });
});

// ─────────────── AC-02 · 应发未到且无有效备份（12-24） ───────────────

test('AC-02 12-24 已过发布截止且无 CAD 报价：原币与已知金额保留，旧报价仅供参考；年度比较跳过缺项日取 12-23', async (t) => {
  clock(t, '2026-12-26T15:00:00.000Z');
  await seedQuotes([
    ...OTHER_CURRENCY_QUOTES,
    ['CAD', '2026-12-23', 'valet', 5.2]
  ]);

  const reading = await day('2026-12-24');
  // CAD 折算待补齐；已知 RMB = 1,000 + 100×7.1 + 100×0.91 = 1,801.00
  assert.deepEqual([reading.valuation.totalCny, reading.valuation.incomplete], [1801, true]);
  const account = accountOf(reading);
  assert.deepEqual([account.cnyValue, account.valuedCnyValue, account.incomplete], [null, 1801, true]);
  const cad = rowOf(reading, 'CAD');
  assert.deepEqual(rateBasisOf(cad), {
    rate: null, rateDate: null, rateSource: null, rateBasis: null,
    rateStatus: 'overdue', requiredDate: '2026-12-24', rateDirection: 'toCny'
  });
  assert.deepEqual([cad.amount, cad.cash, cad.cnyValue], [4000, 4000, null]);
  assert.deepEqual(referenceOf(cad), {
    date: '2026-12-23', rateToCny: 5.2, source: 'valet', sourceLabel: 'Valet',
    dateBasis: 'quote', rateDirection: 'toCny'
  });
  assert.deepEqual(cad.lastRate, { rate: 5.2, date: '2026-12-23', source: 'valet' });
  // 其他币种同日正常报价照常折算
  assert.deepEqual(rateBasisOf(rowOf(reading, 'USD')), {
    rate: 7.1, rateDate: '2026-12-24', rateSource: 'valet', rateBasis: 'quote',
    rateStatus: 'current', requiredDate: '2026-12-24', rateDirection: 'toCny'
  });
  assert.deepEqual([rowOf(reading, 'USD').cnyValue, rowOf(reading, 'HKD').cnyValue, rowOf(reading, 'CNY').cnyValue], [710, 91, 1000]);

  const gaps = fxGapsOf(reading);
  assert.equal(gaps.length, 1);
  assert.deepEqual([gaps[0].code, gaps[0].accountId, gaps[0].currency, gaps[0].impact, gaps[0].fix],
    ['FX_RATE_OVERDUE', IDS.cash, 'CAD', 'unit', { kind: 'fx', currency: 'CAD', date: '2026-12-24' }]);
  for (const part of ['2026-12-24', '2026-12-23', 'Valet', '仅供参考', '未采用']) {
    assert.ok(gaps[0].message.includes(part), `${part} 应出现在缺项说明：${gaps[0].message}`);
  }

  // 计划停发日（12-25）不会让错过发布截止的 12-23 报价复活
  const christmas = await day('2026-12-25');
  assert.deepEqual([christmas.valuation.incomplete, rowOf(christmas, 'CAD').rateStatus, rowOf(christmas, 'CAD').requiredDate],
    [true, 'overdue', '2026-12-24']);

  // 年度比较：跳过 12-25 / 12-24，取 CAD 当日报价齐全的 12-23
  const comparison = await annual(2026);
  assert.deepEqual([comparison.comparable, comparison.reason, comparison.isYtd], [true, null, true]);
  assert.deepEqual([comparison.startDate, comparison.endDate], [START_DATE, '2026-12-23']);
  // 4,000×5.2 + 1,000 + 710 + 91 = 22,601.00
  assert.deepEqual([comparison.startTotalCny, comparison.endTotalCny, comparison.deltaCny], [22801, 22601, -200]);
  assert.equal(annualRowOf(comparison).endCny, 22601);

  const drill = await day(comparison.endDate);
  assert.deepEqual([drill.valuation.totalCny, drill.valuation.incomplete, accountOf(drill).cnyValue], [comparison.endTotalCny, false, 22601]);
  assert.deepEqual(rateBasisOf(rowOf(drill, 'CAD')), {
    rate: 5.2, rateDate: '2026-12-23', rateSource: 'valet', rateBasis: 'quote',
    rateStatus: 'current', requiredDate: '2026-12-23', rateDirection: 'toCny'
  });
});

// ─────────────── AC-03 · 只有过期报价（最近 12-18 Valet） ───────────────

test('AC-03 12-24 只有 12-18 过期报价：排除折算并保留旧报价核对；年度比较跳过缺报日回退到 12-20；下钻一致', async (t) => {
  // 多伦多 12-25 10:00：12-24 已结束（YTD 候选期末从 12-24 起倒序），12-25 尚未结束
  clock(t, '2026-12-25T15:00:00.000Z');
  await seedQuotes([
    ...OTHER_CURRENCY_QUOTES,
    ['CAD', '2026-12-18', 'valet', 5.3]
  ]);

  const reading = await day('2026-12-24');
  assert.deepEqual([reading.date, reading.finished, reading.valuation.totalCny, reading.valuation.incomplete],
    ['2026-12-24', true, 1801, true]);
  const account = accountOf(reading);
  assert.deepEqual([account.cnyValue, account.valuedCnyValue, account.incomplete], [null, 1801, true]);
  const cad = rowOf(reading, 'CAD');
  assert.deepEqual(rateBasisOf(cad), {
    rate: null, rateDate: null, rateSource: null, rateBasis: null,
    rateStatus: 'overdue', requiredDate: '2026-12-24', rateDirection: 'toCny'
  });
  assert.deepEqual([cad.amount, cad.cash, cad.cnyValue], [4000, 4000, null]);
  assert.deepEqual(referenceOf(cad), {
    date: '2026-12-18', rateToCny: 5.3, source: 'valet', sourceLabel: 'Valet',
    dateBasis: 'quote', rateDirection: 'toCny'
  });
  assert.deepEqual(cad.lastRate, { rate: 5.3, date: '2026-12-18', source: 'valet' });
  // 其他币种 12-24 当日报价齐全，照常折算
  assert.deepEqual([rowOf(reading, 'USD').rateStatus, rowOf(reading, 'USD').cnyValue], ['current', 710]);
  assert.deepEqual([rowOf(reading, 'HKD').rateStatus, rowOf(reading, 'HKD').cnyValue], ['current', 91]);
  const gaps = fxGapsOf(reading);
  assert.equal(gaps.length, 1);
  assert.deepEqual([gaps[0].code, gaps[0].currency, gaps[0].impact, gaps[0].fix],
    ['FX_RATE_OVERDUE', 'CAD', 'unit', { kind: 'fx', currency: 'CAD', date: '2026-12-24' }]);
  for (const part of ['2026-12-24', '2026-12-18', 'Valet', '仅供参考', '未采用']) {
    assert.ok(gaps[0].message.includes(part), `${part} 应出现在缺项说明：${gaps[0].message}`);
  }

  // 受影响的候选日 12-22 同样是缺项（requiredDate 为当日，旧报价仅参考），不会进入比较
  const skipped = await day('2026-12-22');
  assert.deepEqual([skipped.valuation.incomplete, rowOf(skipped, 'CAD').rateStatus, rowOf(skipped, 'CAD').requiredDate],
    [true, 'overdue', '2026-12-22']);
  assert.equal(fxGapsOf(skipped)[0].fix.date, '2026-12-22');

  // 年度比较：12-24 / 12-23 / 12-22 / 12-21 均缺 CAD 有效报价，周末 12-20 有效沿用 12-18 Valet → 齐全
  const comparison = await annual(2026);
  assert.deepEqual([comparison.comparable, comparison.reason, comparison.isYtd], [true, null, true]);
  assert.deepEqual([comparison.startDate, comparison.endDate], [START_DATE, '2026-12-20']);
  // 4,000×5.3 + 1,000 + 710 + 91 = 23,001.00
  assert.deepEqual([comparison.startTotalCny, comparison.endTotalCny, comparison.deltaCny], [22801, 23001, 200]);
  assert.equal(annualRowOf(comparison).endCny, 23001);

  // 下钻到比较结果的期末日期：日终金额与报价依据一致（沿用 12-18 原报价日与来源）
  const drill = await day(comparison.endDate);
  assert.deepEqual([drill.valuation.totalCny, drill.valuation.incomplete, accountOf(drill).cnyValue],
    [comparison.endTotalCny, false, annualRowOf(comparison).endCny]);
  const drillCad = rowOf(drill, 'CAD');
  assert.deepEqual(rateBasisOf(drillCad), {
    rate: 5.3, rateDate: '2026-12-18', rateSource: 'valet', rateBasis: 'quote',
    rateStatus: 'carried', requiredDate: '2026-12-20', rateDirection: 'toCny'
  });
  assert.deepEqual([drillCad.amount, drillCad.cnyValue, drillCad.referenceQuote], [4000, 21200, null]);
  for (const [currency, cny] of [['USD', 710], ['HKD', 91]]) {
    assert.deepEqual([rowOf(drill, currency).rateStatus, rowOf(drill, currency).rateDate, rowOf(drill, currency).cnyValue],
      ['carried', '2026-12-18', cny]);
  }
});

test('没有数据齐全日（2025 年末无可信 CAD 报价）：年度比较返回原因且金额为 null，不把缺汇率按 0 计算', async (t) => {
  clock(t, '2026-12-26T15:00:00.000Z');
  // 2025-12-31 只有仅同步日期的旧 CAD 记录，不能充当有效报价 → 期初 2025 年扫描不到齐全日
  await FxRate.deleteMany({});
  await FxRate.create({
    currency: 'CAD', date: new Date(`${START_DATE}T00:00:00.000Z`), source: 'er-api', rateToCny: 5.25, dateBasis: 'sync'
  });
  await seedQuotes([['USD', START_DATE, 'valet', 7.1], ['HKD', START_DATE, 'valet', 0.91]]);

  const comparison = await annual(2026);
  assert.deepEqual([comparison.comparable, comparison.reason, comparison.isYtd], [false, 'NO_START_VALUATION', true]);
  assert.deepEqual([comparison.startDate, comparison.endDate], [null, null]);
  assert.deepEqual([comparison.startTotalCny, comparison.endTotalCny, comparison.deltaCny], [null, null, null]);
  assert.deepEqual([comparison.accounts, comparison.addedAccounts, comparison.removedAccounts], [[], [], []]);

  // 日终同样不猜：仅有同步日期的 CAD 记录只作 referenceQuote，保留原币与其他已知金额
  const reading = await day(START_DATE);
  assert.deepEqual([reading.valuation.incomplete, accountOf(reading).cnyValue, accountOf(reading).valuedCnyValue], [true, null, 1801]);
  const cad = rowOf(reading, 'CAD');
  assert.deepEqual(rateBasisOf(cad), {
    rate: null, rateDate: null, rateSource: null, rateBasis: null,
    rateStatus: 'missing', requiredDate: START_DATE, rateDirection: 'toCny'
  });
  assert.deepEqual([cad.amount, cad.cash, cad.cnyValue], [4000, 4000, null]);
  assert.deepEqual(referenceOf(cad), {
    date: START_DATE, rateToCny: 5.25, source: 'er-api', sourceLabel: 'er-api（备份）',
    dateBasis: 'sync', rateDirection: 'toCny'
  });
  assert.deepEqual(rateBasisOf(rowOf(reading, 'USD')), {
    rate: 7.1, rateDate: START_DATE, rateSource: 'valet', rateBasis: 'quote',
    rateStatus: 'current', requiredDate: START_DATE, rateDirection: 'toCny'
  });
  const gaps = fxGapsOf(reading);
  assert.equal(gaps.length, 1);
  assert.deepEqual([gaps[0].code, gaps[0].currency, gaps[0].impact, gaps[0].fix],
    ['FX_RATE_MISSING', 'CAD', 'unit', { kind: 'fx', currency: 'CAD', date: START_DATE }]);
  for (const part of [START_DATE, 'er-api', '仅同步日期', '仅供参考', '未采用']) {
    assert.ok(gaps[0].message.includes(part), `${part} 应出现在缺项说明：${gaps[0].message}`);
  }
});
