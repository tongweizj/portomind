// server/test/integration/fxRateValidity.test.js
// #254（Spec #253 AC-01~03）：统一参考汇率有效性判断。
// 查询时点（getLatestRateQuotes / getLatestRates）与家庭日终（loadRateQuotes）共用同一判断：
//   current  同日有效报价（仅 dateBasis='quote'，按现有来源优先级）
//   carried  计划停发日或无有效同日报价时，最近一笔仍有效的报价（保留实际报价日与来源）
//   overdue  应发未到 / 最近报价已被错过的发布截止日作废（不采用，仅 referenceQuote 供核对）
//   missing  没有可信报价（同步日期的旧记录只作 referenceQuote，dateBasis='sync'）
// 固定报价与 America/Toronto；内存版 FxRate（只替换持久层）。
process.env.LOG_DIR = '/tmp/portomind-fx-validity-test-logs';
process.env.SCHEDULER_TIMEZONE = 'America/Toronto';
process.env.MARKET_TIMEZONE = 'America/Toronto';

const test = require('node:test');
const assert = require('node:assert/strict');

const fxRateService = require('@portomind/shared/services/fxRate.service');
const { loadRateQuotes } = require('@portomind/shared/services/householdDay/quotes');
const { resolveHouseholdDay } = require('@portomind/shared/services/householdDay/day');
const { useFxStore } = require('../helpers/fxStore');

const day = value => new Date(`${value}T00:00:00.000Z`);
const quote = (currency, date, source, rateToCny, extra = {}) => ({
  currency, date: day(date), source, rateToCny, dateBasis: 'quote', ...extra
});
const syncQuote = (currency, date, source, rateToCny) => ({
  currency, date: day(date), source, rateToCny, dateBasis: 'sync'
});
const at = iso => new Date(iso);

// 样本时点：多伦多 2026-12-24 / 12-25 当地 18:45（EST = UTC-5）
const AC_QUERY_1224 = at('2026-12-24T23:45:00.000Z');
const AC_QUERY_1225 = at('2026-12-25T23:45:00.000Z');
// 截止前后：多伦多 15:00 / 16:31
const BEFORE_DEADLINE_1224 = at('2026-12-24T20:00:00.000Z');
const AFTER_DEADLINE_1224 = at('2026-12-24T21:31:00.000Z');

const compact = ({ date, rateToCny, source, sourceLabel, isBackup, dateBasis, rateStatus, requiredDate, rateDirection, referenceQuote }) => ({
  date, rateToCny, source, sourceLabel, isBackup, dateBasis, rateStatus, requiredDate, rateDirection,
  referenceQuote: referenceQuote
    ? { date: referenceQuote.date, rateToCny: referenceQuote.rateToCny, source: referenceQuote.source, dateBasis: referenceQuote.dateBasis }
    : null
});

const settledDay = date => resolveHouseholdDay(date, { now: at('2027-01-10T15:00:00.000Z'), timeZone: 'America/Toronto' });

// ─────────────── 查询时点：getLatestRateQuotes / getLatestRates ───────────────

test('AC-01 查询时点（12-25 计划停发）：先采用同日 er-api，移除后沿用 12-24 Valet 并保留原报价日', async (t) => {
  const store = useFxStore(t, [
    quote('CAD', '2026-12-24', 'valet', 5.25),
    quote('CAD', '2026-12-25', 'er-api', 5.2),
    quote('USD', '2026-12-25', 'valet', 7.1)
  ]);

  const current = await fxRateService.getLatestRateQuotes(AC_QUERY_1225);
  assert.deepEqual(compact(current.CAD), {
    date: '2026-12-25', rateToCny: 5.2, source: 'er-api', sourceLabel: 'er-api（备份）', isBackup: true,
    dateBasis: 'quote', rateStatus: 'current', requiredDate: '2026-12-25', rateDirection: 'toCny', referenceQuote: null
  });
  assert.equal(current.CAD.referenceQuote, null);
  assert.equal((await fxRateService.getLatestRates(AC_QUERY_1225)).CAD, 5.2);

  // 仅移除同日 er-api 备份 → 有效沿用 12-24 Valet
  const backup = store.find(doc => doc.currency === 'CAD' && doc.source === 'er-api');
  store.splice(store.indexOf(backup), 1);
  const carried = await fxRateService.getLatestRateQuotes(AC_QUERY_1225);
  assert.deepEqual(compact(carried.CAD), {
    date: '2026-12-24', rateToCny: 5.25, source: 'valet', sourceLabel: 'Valet', isBackup: false,
    dateBasis: 'quote', rateStatus: 'carried', requiredDate: '2026-12-25', rateDirection: 'toCny', referenceQuote: null
  });
  assert.equal((await fxRateService.getLatestRates(AC_QUERY_1225)).CAD, 5.25);
});

test('AC-02 查询时点（12-24 应发未到且无有效备份）：不采用 12-23，暴露缺项日与仅供参考的报价', async (t) => {
  useFxStore(t, [
    quote('CAD', '2026-12-23', 'valet', 5.25),
    quote('USD', '2026-12-24', 'valet', 7.1)
  ]);
  const quotes = await fxRateService.getLatestRateQuotes(AC_QUERY_1224);
  assert.deepEqual(compact(quotes.CAD), {
    date: null, rateToCny: null, source: null, sourceLabel: null, isBackup: false, dateBasis: null,
    rateStatus: 'overdue', requiredDate: '2026-12-24', rateDirection: 'toCny',
    referenceQuote: { date: '2026-12-23', rateToCny: 5.25, source: 'valet', dateBasis: 'quote' }
  });
  assert.equal(quotes.CAD.referenceQuote.sourceLabel, 'Valet');
  assert.equal(quotes.CAD.referenceQuote.currency, 'CAD');
  // 美元同日正常报价照常采用
  assert.equal(quotes.USD.rateStatus, 'current');
  assert.equal(quotes.USD.rateToCny, 7.1);
  assert.deepEqual(await fxRateService.getLatestRates(AC_QUERY_1224), { USD: 7.1 });
});

test('AC-03 查询时点（12-24 只有 12-18 过期报价）：旧报价仅供核对，折排除', async (t) => {
  useFxStore(t, [
    quote('CAD', '2026-12-18', 'valet', 5.2),
    quote('USD', '2026-12-24', 'valet', 7.1)
  ]);
  const quotes = await fxRateService.getLatestRateQuotes(AC_QUERY_1224);
  assert.deepEqual(compact(quotes.CAD), {
    date: null, rateToCny: null, source: null, sourceLabel: null, isBackup: false, dateBasis: null,
    rateStatus: 'overdue', requiredDate: '2026-12-24', rateDirection: 'toCny',
    referenceQuote: { date: '2026-12-18', rateToCny: 5.2, source: 'valet', dateBasis: 'quote' }
  });
  assert.deepEqual(await fxRateService.getLatestRates(AC_QUERY_1224), { USD: 7.1 });
});

test('正常发布日：同日 Valet > er-api > H.10 > 人工，均可用时维持现有优先级', async (t) => {
  const store = useFxStore(t, [
    quote('CAD', '2026-12-24', 'valet', 5.3),
    quote('CAD', '2026-12-24', 'er-api', 5.2),
    quote('CAD', '2026-12-24', 'h10', 5.1),
    quote('CAD', '2026-12-24', 'manual', 5.0)
  ]);
  let cad = (await fxRateService.getLatestRateQuotes(AC_QUERY_1224)).CAD;
  assert.deepEqual([cad.rateStatus, cad.source, cad.rateToCny, cad.date], ['current', 'valet', 5.3, '2026-12-24']);

  const remove = source => {
    const doc = store.find(row => row.source === source);
    store.splice(store.indexOf(doc), 1);
  };
  remove('valet');
  cad = (await fxRateService.getLatestRateQuotes(AC_QUERY_1224)).CAD;
  assert.deepEqual([cad.rateStatus, cad.source, cad.rateToCny], ['current', 'er-api', 5.2]);
  remove('er-api');
  cad = (await fxRateService.getLatestRateQuotes(AC_QUERY_1224)).CAD;
  assert.deepEqual([cad.rateStatus, cad.source, cad.rateToCny], ['current', 'h10', 5.1]);
  remove('h10');
  cad = (await fxRateService.getLatestRateQuotes(AC_QUERY_1224)).CAD;
  assert.deepEqual([cad.rateStatus, cad.source, cad.rateToCny], ['current', 'manual', 5.0]);
});

test('发布截止 16:30 多伦多：此前沿用 12-23 有效，此后未到价按应到未到排除', async (t) => {
  useFxStore(t, [quote('CAD', '2026-12-23', 'valet', 5.25)]);
  const before = (await fxRateService.getLatestRateQuotes(BEFORE_DEADLINE_1224)).CAD;
  assert.deepEqual([before.rateStatus, before.date, before.rateToCny, before.source], ['carried', '2026-12-23', 5.25, 'valet']);
  assert.equal(before.referenceQuote, null);

  const after = (await fxRateService.getLatestRateQuotes(AFTER_DEADLINE_1224)).CAD;
  assert.deepEqual([after.rateStatus, after.rateToCny, after.requiredDate], ['overdue', null, '2026-12-24']);
  assert.equal(after.referenceQuote.date, '2026-12-23');
  assert.equal((await fxRateService.getLatestRates(BEFORE_DEADLINE_1224)).CAD, 5.25);
  assert.equal((await fxRateService.getLatestRates(AFTER_DEADLINE_1224)).CAD, undefined);
});

test('估值日之后的报价不参与：12-24 查询看不到 12-25 报价', async (t) => {
  useFxStore(t, [
    quote('CAD', '2026-12-23', 'valet', 5.25),
    quote('CAD', '2026-12-25', 'valet', 9.99)
  ]);
  const quotes = await fxRateService.getLatestRateQuotes(AC_QUERY_1224);
  assert.equal(quotes.CAD.rateStatus, 'overdue');
  assert.equal(quotes.CAD.rateToCny, null);
  assert.equal(quotes.CAD.referenceQuote.date, '2026-12-23');
  assert.equal(quotes.CAD.referenceQuote.rateToCny, 5.25);
});

test('仅有同步日期旧记录不能充当同日或沿用报价，只作 referenceQuote 且明确 dateBasis=sync', async (t) => {
  useFxStore(t, [syncQuote('CAD', '2026-12-24', 'er-api', 5.2)]);
  const quotes = await fxRateService.getLatestRateQuotes(AC_QUERY_1224);
  assert.deepEqual(compact(quotes.CAD), {
    date: null, rateToCny: null, source: null, sourceLabel: null, isBackup: false, dateBasis: null,
    rateStatus: 'missing', requiredDate: '2026-12-24', rateDirection: 'toCny',
    referenceQuote: { date: '2026-12-24', rateToCny: 5.2, source: 'er-api', dateBasis: 'sync' }
  });
  assert.equal(quotes.CAD.referenceQuote.sourceLabel, 'er-api（备份）');
  assert.equal((await fxRateService.getLatestRates(AC_QUERY_1224)).CAD, undefined);
});

test('计划停发日不能让已因错过发布日而失效的报价复活', async (t) => {
  useFxStore(t, [quote('CAD', '2026-12-23', 'valet', 5.25)]);
  // 12-25 为非发布日，但 12-24 是已过截止日的发布日且缺报价 → 12-23 已过期
  const quotes = await fxRateService.getLatestRateQuotes(AC_QUERY_1225);
  assert.equal(quotes.CAD.rateStatus, 'overdue');
  assert.equal(quotes.CAD.requiredDate, '2026-12-24');
  assert.equal(quotes.CAD.referenceQuote.date, '2026-12-23');
  assert.equal((await fxRateService.getLatestRates(AC_QUERY_1225)).CAD, undefined);
});

test('无任何记录的币种不返回（沿用既有省略约定），人民币不查汇率', async (t) => {
  useFxStore(t, [quote('CAD', '2026-12-24', 'valet', 5.25)]);
  const quotes = await fxRateService.getLatestRateQuotes(AC_QUERY_1224);
  assert.deepEqual(Object.keys(quotes), ['CAD']);
  assert.equal(quotes.USD, undefined);
  assert.equal(quotes.CNY, undefined);
});

// ─────────────── 家庭日终：loadRateQuotes ───────────────

test('AC-01 日终（12-25 计划停发）：同日 er-api 当前，移除后沿用 12-24 Valet 并标明沿用', async (t) => {
  const store = useFxStore(t, [
    quote('CAD', '2026-12-24', 'valet', 5.25),
    quote('CAD', '2026-12-25', 'er-api', 5.2)
  ]);
  const current = await loadRateQuotes(['CAD', 'CNY'], settledDay('2026-12-25'));
  const cadNow = current.get('CAD');
  assert.deepEqual(
    [cadNow.rate, cadNow.rateDate, cadNow.rateSource, cadNow.rateStatus, cadNow.requiredDate, cadNow.rateDirection],
    [5.2, '2026-12-25', 'er-api', 'current', '2026-12-25', 'toCny']
  );
  assert.deepEqual([current.get('CNY').rate, current.get('CNY').rateStatus], [1, 'current']);

  const backup = store.find(doc => doc.currency === 'CAD' && doc.source === 'er-api');
  store.splice(store.indexOf(backup), 1);
  const carriedMap = await loadRateQuotes(['CAD'], settledDay('2026-12-25'));
  const cad = carriedMap.get('CAD');
  assert.deepEqual(
    [cad.rate, cad.rateDate, cad.rateSource, cad.rateStatus, cad.requiredDate, cad.referenceQuote],
    [5.25, '2026-12-24', 'valet', 'carried', '2026-12-25', null]
  );
});

test('AC-02 日终（12-24 应发未到）：不采用 12-23，requiredDate 与 referenceQuote 分开，保留 lastRate', async (t) => {
  useFxStore(t, [
    quote('CAD', '2026-12-23', 'valet', 5.25),
    quote('USD', '2026-12-24', 'valet', 7.1)
  ]);
  const rates = await loadRateQuotes(['CAD', 'USD'], settledDay('2026-12-24'));
  const cad = rates.get('CAD');
  assert.deepEqual([cad.rate, cad.rateDate, cad.rateSource, cad.rateStatus, cad.requiredDate], [null, null, null, 'overdue', '2026-12-24']);
  assert.deepEqual(cad.lastRate, { rate: 5.25, date: '2026-12-23', source: 'valet' });
  assert.deepEqual(
    [cad.referenceQuote.date, cad.referenceQuote.rateToCny, cad.referenceQuote.source, cad.referenceQuote.dateBasis],
    ['2026-12-23', 5.25, 'valet', 'quote']
  );
  const usd = rates.get('USD');
  assert.deepEqual([usd.rate, usd.rateDate, usd.rateStatus], [7.1, '2026-12-24', 'current']);
});

test('AC-03 日终（12-24 只有 12-18 过期报价）：排除折算，保留报价日与来源供核对', async (t) => {
  useFxStore(t, [quote('CAD', '2026-12-18', 'valet', 5.2)]);
  const cad = (await loadRateQuotes(['CAD'], settledDay('2026-12-24'))).get('CAD');
  assert.deepEqual([cad.rate, cad.rateStatus, cad.requiredDate], [null, 'overdue', '2026-12-24']);
  assert.deepEqual(cad.lastRate, { rate: 5.2, date: '2026-12-18', source: 'valet' });
  assert.equal(cad.referenceQuote.date, '2026-12-18');
});

test('日终计划停发不让已失效报价复活；12-25 沿用 12-24、若 12-24 缺报则 12-23 过期', async (t) => {
  const store = useFxStore(t, [
    quote('CAD', '2026-12-23', 'valet', 5.25),
    quote('CAD', '2026-12-24', 'valet', 5.3)
  ]);
  const carried = (await loadRateQuotes(['CAD'], settledDay('2026-12-25'))).get('CAD');
  assert.deepEqual([carried.rate, carried.rateDate, carried.rateSource, carried.rateStatus], [5.3, '2026-12-24', 'valet', 'carried']);

  const missingDay = store.find(doc => doc.date.toISOString().startsWith('2026-12-24'));
  store.splice(store.indexOf(missingDay), 1);
  const overdue = (await loadRateQuotes(['CAD'], settledDay('2026-12-25'))).get('CAD');
  assert.deepEqual([overdue.rate, overdue.rateStatus, overdue.requiredDate], [null, 'overdue', '2026-12-24']);
  assert.equal(overdue.referenceQuote.date, '2026-12-23');
});

test('日终：同步日期旧记录不参与估值，只作为 referenceQuote 标明 sync', async (t) => {
  useFxStore(t, [syncQuote('CAD', '2026-12-24', 'er-api', 5.2)]);
  const cad = (await loadRateQuotes(['CAD'], settledDay('2026-12-24'))).get('CAD');
  assert.deepEqual([cad.rate, cad.rateDate, cad.rateSource, cad.rateStatus, cad.requiredDate], [null, null, null, 'missing', '2026-12-24']);
  assert.deepEqual(
    [cad.referenceQuote.date, cad.referenceQuote.rateToCny, cad.referenceQuote.dateBasis],
    ['2026-12-24', 5.2, 'sync']
  );
});

test('日终系列模式：候选日之后才出现的报价不参与（含作为参考）', async (t) => {
  useFxStore(t, [
    quote('CAD', '2026-12-24', 'valet', 5.25),
    quote('CAD', '2026-12-26', 'valet', 9.99)
  ]);
  const rates = await loadRateQuotes(['CAD'], settledDay('2026-12-25'), { cache: new Map(), historyEnd: '2026-12-31' });
  const cad = rates.get('CAD');
  assert.deepEqual([cad.rate, cad.rateDate, cad.rateStatus], [5.25, '2026-12-24', 'carried']);
  assert.equal(cad.referenceQuote, null);
});

test('日终未结束的当天按查询时点判断：16:30 前沿用，之后未到价按应到未到', async (t) => {
  useFxStore(t, [quote('CAD', '2026-12-23', 'valet', 5.25)]);
  const beforeDay = resolveHouseholdDay('2026-12-24', { now: BEFORE_DEADLINE_1224, timeZone: 'America/Toronto' });
  const before = (await loadRateQuotes(['CAD'], beforeDay)).get('CAD');
  assert.deepEqual([before.rate, before.rateDate, before.rateStatus], [5.25, '2026-12-23', 'carried']);

  const afterDay = resolveHouseholdDay('2026-12-24', { now: AFTER_DEADLINE_1224, timeZone: 'America/Toronto' });
  const after = (await loadRateQuotes(['CAD'], afterDay)).get('CAD');
  assert.deepEqual([after.rate, after.rateStatus, after.requiredDate], [null, 'overdue', '2026-12-24']);
});
