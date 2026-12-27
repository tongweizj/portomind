// server/test/integration/fxRateValidity.api.test.js
// #254（Spec #253 AC-01~03）：隔离 MongoDB 固定报价，经真实 API 核对查询时点（家庭总览 / 券商账户详情）
// 与家庭日终（资产日历）两条输入的有效性、采用日期、来源、缺项与仅供参考报价；
// 并覆盖 missing.requiredDate 统一规则（无记录 vs 仅同步记录、查询时点 vs 日终、三个入口一致）。
process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-fx-validity-api-logs');
process.env.SCHEDULER_TIMEZONE = 'America/Toronto';
process.env.MARKET_TIMEZONE = 'America/Toronto';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  quoteDoc, syncQuoteDoc, seedCashLedger, useMongodApi, clock
} = require('../helpers/fxApiHarness');
const FxRate = require('@portomind/shared/models/fxRate');
const fxRateService = require('@portomind/shared/services/fxRate.service');

const IDS = Object.freeze({
  portfolio: '64b000000000000000000c01',
  cad: '64b000000000000000000d01',
  usd: '64b000000000000000000d02'
});
const SAMPLE_DATE = '2026-12-24';

const api = useMongodApi({ before, after });

beforeEach(async () => {
  await api.clear();
  await seedCashLedger({
    portfolioId: IDS.portfolio,
    day: '2026-01-02',
    accounts: [
      { id: IDS.cad, alias: '加元户', cash: [['CAD', 4000]] },
      { id: IDS.usd, alias: '美元户', portfolioId: null, cash: [['USD', 1000]] }
    ]
  });
});

const quote = quoteDoc;
const syncQuote = syncQuoteDoc;

async function get(path) {
  return api.get(path);
}
const summary = () => get('/api/family/summary');
const detail = id => get(`/api/source-accounts/${id}/valuation`);
const day = date => get(`/api/family/day?date=${date}`);
const accountOf = (data, id) => data.valuation.accounts.find(item => item.accountId === id);
const rowOf = (data, id, currency) => accountOf(data, id).byCurrency.find(item => item.currency === currency);
const missingOf = data => data.missing.find(item => item.currency === 'CAD');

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

// ─────────────── 来源优先级、未来报价与截止点（真实持久层） ───────────────

test('同日优先级 Valet > er-api > H.10 > 人工（查询与账户详情同一笔）', async (t) => {
  clock(t, '2026-12-24T23:45:00.000Z');
  const sources = ['valet', 'er-api', 'h10', 'manual'];
  const rates = { valet: 5.3, 'er-api': 5.2, h10: 5.1, manual: 5.0 };
  await FxRate.insertMany(sources.map(source => quote('CAD', '2026-12-24', source, rates[source])));
  let expected = sources;

  for (const source of expected) {
    const result = await summary();
    assert.deepEqual([result.fxRateQuotes.CAD.rateStatus, result.fxRateQuotes.CAD.source, result.fxRateQuotes.CAD.rateToCny],
      ['current', source, rates[source]]);
    const view = await detail(IDS.cad);
    const row = view.byCurrency.find(item => item.currency === 'CAD');
    assert.deepEqual([row.rate, row.rateSource, row.rateStatus], [rates[source], source, 'current']);
    await FxRate.deleteOne({ currency: 'CAD', source });
    expected = expected.slice(1);
  }
});

test('估值日之后的报价不参与（查询与日终均不采用也不作参考）', async (t) => {
  clock(t, '2026-12-24T23:45:00.000Z');
  await FxRate.insertMany([
    quote('CAD', '2026-12-23', 'valet', 5.25),
    quote('CAD', '2026-12-25', 'valet', 9.99),
    quote('USD', '2026-12-24', 'valet', 7.1)
  ]);
  const result = await summary();
  assert.deepEqual([result.fxRateQuotes.CAD.rateStatus, result.fxRateQuotes.CAD.requiredDate, result.fxRateQuotes.CAD.referenceQuote.date],
    ['overdue', SAMPLE_DATE, '2026-12-23']);
  assert.equal(result.fxRateQuotes.CAD.rateToCny, null);
  assert.equal(result.buckets.CAD.cnyValue, null);

  const data = await day(SAMPLE_DATE);
  const cad = rowOf(data, IDS.cad, 'CAD');
  assert.deepEqual([cad.rate, cad.rateStatus, cad.requiredDate, cad.referenceQuote.date],
    [null, 'overdue', SAMPLE_DATE, '2026-12-23']);
  assert.equal(data.valuation.gaps.find(item => item.currency === 'CAD').fix.date, SAMPLE_DATE);
});

test('发布截止 16:30：此前沿用 12-23 有效，截止后未到价按应到未到（查询与日终一致）', async (t) => {
  await FxRate.insertMany([quote('CAD', '2026-12-23', 'valet', 5.25), quote('USD', '2026-12-23', 'valet', 7.1)]);

  clock(t, '2026-12-24T20:00:00.000Z'); // 多伦多 15:00，截止前
  const beforeSummary = await summary();
  assert.deepEqual(
    [beforeSummary.fxRateQuotes.CAD.rateStatus, beforeSummary.fxRateQuotes.CAD.date, beforeSummary.fxRateQuotes.CAD.requiredDate],
    ['carried', '2026-12-23', '2026-12-24']
  );
  assert.equal(beforeSummary.buckets.CAD.cnyValue, 21000);
  const beforeDay = await day(SAMPLE_DATE);
  const cadBefore = rowOf(beforeDay, IDS.cad, 'CAD');
  assert.deepEqual([cadBefore.rate, cadBefore.rateDate, cadBefore.rateStatus, cadBefore.requiredDate],
    [5.25, '2026-12-23', 'carried', '2026-12-24']);
  const beforeView = await detail(IDS.cad);
  const cadRowBefore = beforeView.byCurrency.find(row => row.currency === 'CAD');
  assert.deepEqual([cadRowBefore.rateStatus, cadRowBefore.rateDate, cadRowBefore.requiredDate],
    ['carried', '2026-12-23', '2026-12-24']);

  t.mock.timers.setTime(new Date('2026-12-24T23:45:00.000Z').getTime()); // 当日 18:45
  const afterSummary = await summary();
  assert.deepEqual(
    [afterSummary.fxRateQuotes.CAD.rateStatus, afterSummary.fxRateQuotes.CAD.rateToCny, afterSummary.fxRateQuotes.CAD.requiredDate],
    ['overdue', null, '2026-12-24']
  );
  const afterDay = await day(SAMPLE_DATE);
  const cadAfter = rowOf(afterDay, IDS.cad, 'CAD');
  assert.deepEqual([cadAfter.rate, cadAfter.rateStatus, cadAfter.requiredDate], [null, 'overdue', '2026-12-24']);
  const afterView = await detail(IDS.cad);
  const cadRowAfter = afterView.byCurrency.find(row => row.currency === 'CAD');
  assert.deepEqual([cadRowAfter.rate, cadRowAfter.rateStatus, cadRowAfter.requiredDate], [null, 'overdue', '2026-12-24']);
});

// ─────────────── S1：missing.requiredDate 统一规则在三个入口、查询时点与日终一致 ───────────────

test('S1 工作日 16:30 前：无记录与仅同步记录币种 missing.requiredDate 一致（家庭总览 / 账户详情 / 家庭日终）', async (t) => {
  clock(t, '2026-12-24T20:00:00.000Z'); // 多伦多 15:00，16:30 截止前
  await FxRate.insertMany([syncQuote('CAD', '2026-12-24', 'er-api', 5.2)]); // USD 完全没有记录

  const assertAgreement = async (expectedDate, label) => {
    const family = await summary();
    assert.deepEqual([family.fxRateQuotes.CAD.rateStatus, family.fxRateQuotes.CAD.requiredDate], ['missing', expectedDate], `summary CAD ${label}`);
    assert.deepEqual([family.fxRateQuotes.USD.rateStatus, family.fxRateQuotes.USD.requiredDate], ['missing', expectedDate], `summary USD ${label}`);
    assert.equal(family.fxRateQuotes.USD.referenceQuote, null);
    assert.equal(family.fxRateQuotes.CAD.referenceQuote.dateBasis, 'sync');
    const missing = Object.fromEntries(family.missing.map(item => [item.currency, item]));
    assert.deepEqual([missing.CAD.requiredDate, missing.USD.requiredDate, missing.CAD.rateStatus, missing.USD.rateStatus],
      [expectedDate, expectedDate, 'missing', 'missing'], `summary missing ${label}`);

    const cadView = await detail(IDS.cad);
    assert.deepEqual([cadView.fxRateQuotes.CAD.requiredDate, cadView.byCurrency[0].requiredDate], [expectedDate, expectedDate], `detail CAD ${label}`);
    const usdView = await detail(IDS.usd);
    assert.deepEqual([usdView.fxRateQuotes.USD.requiredDate, usdView.byCurrency[0].requiredDate], [expectedDate, expectedDate], `detail USD ${label}`);

    const data = await day('2026-12-24');
    assert.deepEqual([rowOf(data, IDS.cad, 'CAD').requiredDate, rowOf(data, IDS.usd, 'USD').requiredDate],
      [expectedDate, expectedDate], `day ${label}`);
    return data;
  };

  const beforeDay = await assertAgreement('2026-12-23', '未结束当天按查询截止点');
  assert.equal(beforeDay.finished, false);
  assert.equal(beforeDay.valuation.gaps.find(gap => gap.currency === 'CAD' && gap.code === 'FX_RATE_MISSING').fix.date, '2026-12-23');

  // 查询时点推到 12-25 10:00：当前时点与 12-24 已结束日终均以 12-24 为最近发布日
  t.mock.timers.setTime(new Date('2026-12-25T15:00:00.000Z').getTime());
  const afterDay = await assertAgreement('2026-12-24', '已结束日终与查询时点');
  assert.equal(afterDay.finished, true);
});

test('S1 圣诞假日：无记录与仅同步记录币种 missing.requiredDate 一致（查询时点与日终）', async (t) => {
  clock(t, '2026-12-25T23:45:00.000Z'); // 多伦多 18:45，圣诞停发
  await FxRate.insertMany([syncQuote('CAD', '2026-12-25', 'er-api', 5.2)]); // USD 完全没有记录

  const assertAgreement = async (expectedDate, label) => {
    const family = await summary();
    assert.deepEqual([family.fxRateQuotes.CAD.rateStatus, family.fxRateQuotes.CAD.requiredDate], ['missing', expectedDate], `summary CAD ${label}`);
    assert.deepEqual([family.fxRateQuotes.USD.rateStatus, family.fxRateQuotes.USD.requiredDate], ['missing', expectedDate], `summary USD ${label}`);
    const cadView = await detail(IDS.cad);
    assert.deepEqual([cadView.fxRateQuotes.CAD.requiredDate, cadView.byCurrency[0].requiredDate], [expectedDate, expectedDate], `detail CAD ${label}`);
    const usdView = await detail(IDS.usd);
    assert.deepEqual([usdView.fxRateQuotes.USD.requiredDate, usdView.byCurrency[0].requiredDate], [expectedDate, expectedDate], `detail USD ${label}`);
    const data = await day('2026-12-25');
    assert.deepEqual([rowOf(data, IDS.cad, 'CAD').requiredDate, rowOf(data, IDS.usd, 'USD').requiredDate],
      [expectedDate, expectedDate], `day ${label}`);
    return data;
  };

  await assertAgreement('2026-12-24', '当日未结束/查询时点');
  t.mock.timers.setTime(new Date('2026-12-26T15:00:00.000Z').getTime()); // 12-25 已结束，12-26 多伦多 10:00
  const pastDay = await assertAgreement('2026-12-24', '日终/次日查询时点');
  assert.equal(pastDay.finished, true);
});

// ─────────────── 完全没有记录的币种：经三个入口均出现 ───────────────

test('无记录币种合成 missing 与有记录但仅同步日期币种口径一致', async (t) => {
  clock(t, '2026-12-25T23:45:00.000Z');
  await FxRate.insertMany([syncQuote('CAD', '2026-12-25', 'er-api', 5.2)]);
  const family = await summary();
  assert.deepEqual(fxKey(family.fxRateQuotes.CAD), {
    date: null, rateToCny: null, source: null, isBackup: false, dateBasis: null,
    rateStatus: 'missing', requiredDate: '2026-12-24', rateDirection: 'toCny',
    referenceQuote: { date: '2026-12-25', rateToCny: 5.2, source: 'er-api', dateBasis: 'sync' }
  });
  assert.deepEqual(fxKey(family.fxRateQuotes.USD), {
    date: null, rateToCny: null, source: null, isBackup: false, dateBasis: null,
    rateStatus: 'missing', requiredDate: '2026-12-24', rateDirection: 'toCny', referenceQuote: null
  });
  assert.equal(family.fxRateQuotes.USD.requiredDate, family.fxRateQuotes.CAD.requiredDate);
});

test('getLatestRateQuotes 省略无记录币种与 CNY，getLatestRates 只给出有效数值（真实持久层）', async (t) => {
  clock(t, '2026-12-24T23:45:00.000Z');
  await FxRate.insertMany([quote('CAD', '2026-12-24', 'valet', 5.25)]);
  const quotes = await fxRateService.getLatestRateQuotes(new Date());
  assert.deepEqual(Object.keys(quotes), ['CAD']);
  assert.equal(quotes.USD, undefined);
  assert.equal(quotes.CNY, undefined);
  assert.equal(quotes.CAD.rateStatus, 'current');
  assert.deepEqual(await fxRateService.getLatestRates(new Date()), { CAD: 5.25 });
});
