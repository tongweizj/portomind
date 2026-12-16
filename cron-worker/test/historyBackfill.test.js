const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveMarketDay } = require('@portomind/shared/services/marketCalendarRules');
const { fetchIndexDays } = require('@portomind/shared/fetchers/indexHistoryFetcher');
const { parseFredCsv, fetchFredSeries } = require('@portomind/shared/fetchers/fredFetcher');
const { backfillFxHistory } = require('@portomind/shared/services/fxRateBackfill.service');
const { backfillMarketDays } = require('@portomind/shared/services/marketCalendarBackfill.service');

const index = (dates, ref = 'TEST') => ({ first: dates[0], last: dates[dates.length - 1], dates: new Set(dates), ref });
const epoch = d => Date.parse(`${d}T14:30:00Z`) / 1000;

test('指数行情：有行情为交易日，覆盖区间内无行情为休市', () => {
  const data = index(['1987-01-02', '1987-01-05']);
  const at = d => resolveMarketDay('HK', d, { indexData: data });
  assert.deepEqual([at('1987-01-02').status, at('1987-01-02').source], ['OPEN', 'INDEX_QUOTE']);
  assert.deepEqual([at('1987-01-03').status, at('1987-01-03').reason], ['CLOSED', 'WEEKEND']);
  assert.equal(at('1986-12-30').kind, 'PENDING');
  assert.equal(at('1987-01-06').kind, 'PENDING');
});

test('指数行情：超过 21 天的断档视为资料缺口，不推断休市', () => {
  const r = resolveMarketDay('US', '1990-03-10', { indexData: index(['1990-03-01', '1990-04-02']) });
  assert.equal(r.kind, 'PENDING');
  assert.equal(r.reason, 'INDEX_GAP');
});

test('指数行情优先于常规规则，公告优先于指数', () => {
  const data = index(['2025-01-08', '2025-01-10']);
  assert.equal(resolveMarketDay('US', '2025-01-09', { indexData: data }).status, 'CLOSED');
  const notice = [{ market: 'US', date: '2025-01-09', status: 'OPEN', sourceRef: 'x' }];
  assert.equal(resolveMarketDay('US', '2025-01-09', { indexData: data, announcements: notice }).source, 'EXCHANGE_NOTICE');
});

test('回填服务按市场使用指数数据', async () => {
  const written = [];
  const store = { findExistingDates: async () => new Set(), insertMissing: async (m, r) => written.push(...r) };
  await backfillMarketDays({ store, markets: ['CA'], from: '1980-01-02', to: '1980-01-05', now: new Date('2026-12-16T12:00:00Z'),
    indexData: { CA: index(['1980-01-02', '1980-01-03', '1980-01-07']) } });
  assert.deepEqual(written.map(r => r.status), ['OPEN', 'OPEN', 'CLOSED', 'CLOSED']);
});

test('指数抓取按市场时区偏移取当地日期', async () => {
  const http = { get: async () => ({ data: { chart: { result: [{ meta: { gmtoffset: 28800 }, timestamp: [epoch('1987-01-02') + 36000], indicators: { quote: [{ close: [1] }] } }] } } }) };
  const data = await fetchIndexDays('HK', { from: '1987-01-01', to: '1987-01-10', http });
  assert.deepEqual([...data.dates], ['1987-01-03']);
});

test('指数抓取忽略无收盘价的假日占位行', async () => {
  const http = { get: async () => ({ data: { chart: { result: [{ meta: { gmtoffset: 28800 },
    timestamp: [epoch('1997-06-30'), epoch('1997-07-01'), epoch('1997-07-03')], indicators: { quote: [{ close: [1, null, 2] }] } }] } } }) };
  const data = await fetchIndexDays('HK', { from: '1997-06-01', to: '1997-07-10', http });
  assert.deepEqual([...data.dates], ['1997-06-30', '1997-07-03']);
});

test('指数抓取：沪市用上证指数 secid', async () => {
  let params;
  const http = { get: async (url, o) => { params = o.params; return { data: { data: { klines: ['1990-12-19,99.98'] } } }; } };
  const data = await fetchIndexDays('CN-SH', { from: '1980-01-01', to: '1990-12-31', http });
  assert.equal(params.secid, '1.000001');
  assert.equal(data.first, '1990-12-19');
});

test('FRED CSV 跳过缺值', async () => {
  assert.deepEqual([...parseFredCsv('observation_date,DEXCHUS\n1981-01-02,1.5341\n1981-01-05,\n1981-01-06,.\n')], [['1981-01-02', 1.5341]]);
  await assert.rejects(fetchFredSeries('DEXCHUS', { http: { get: async () => ({ data: '<html>' }) }, retry: { maxRetries: 0 } }));
});

function memoryFxStore(seed = []) {
  const rows = [...seed];
  const key = r => `${r.date}|${r.currency}|${r.source}`;
  return {
    rows,
    existingKeys: async () => rows.map(key),
    insertMissing: async list => {
      const have = new Set(rows.map(key));
      rows.push(...list.filter(r => !have.has(key(r))));
    }
  };
}
const pick = (rows, d, c) => rows.filter(r => r.date === d && r.currency === c);

test('汇率回填：H.10 交叉折算可追溯', async () => {
  const series = { DEXCHUS: new Map([['1981-01-02', 1.5341]]), DEXCAUS: new Map([['1981-01-02', 1.19]]), DEXHKUS: new Map([['1981-01-02', 5.1]]) };
  const store = memoryFxStore();
  await backfillFxHistory({ from: '1981-01-02', to: '1981-01-02', store, fetchSeries: async id => series[id], fetchValet: async () => [] });
  assert.equal(pick(store.rows, '1981-01-02', 'USD')[0].rateToCny, 1.5341);
  assert.equal(pick(store.rows, '1981-01-02', 'CAD')[0].rateToCny, 1.5341 / 1.19);
  assert.deepEqual(pick(store.rows, '1981-01-02', 'HKD')[0].inputs, { DEXCHUS: 1.5341, DEXHKUS: 5.1 });
});

// 2026-01-05 周一缺港币；01-06 H.10 与 Valet 都没有；01-07 已有人工美元。
const sample = () => ({
  from: '2026-01-05', to: '2026-01-07',
  fetchSeries: async id => new Map(id === 'DEXHKUS' ? [['2026-01-07', 7.8]] : [['2026-01-05', id === 'DEXCHUS' ? 7 : 1.4], ['2026-01-07', id === 'DEXCHUS' ? 7 : 1.4]]),
  fetchValet: async () => [{ d: '2026-01-05', series: { FXUSDCAD: 1.4, FXCNYCAD: 0.2, FXHKDCAD: 0.18 } }]
});

test('汇率回填：Valet 只补缺失币种，连续两次不重复且保留人工报价', async () => {
  const manual = { date: '2026-01-07', currency: 'USD', source: 'manual', rateToCny: 7.5 };
  const store = memoryFxStore([manual]);
  const first = await backfillFxHistory({ ...sample(), store });
  const size = store.rows.length;
  const second = await backfillFxHistory({ ...sample(), store });
  assert.equal(store.rows.length, size);
  assert.deepEqual(pick(store.rows, '2026-01-05', 'HKD').map(r => r.source), ['valet']);
  assert.deepEqual(pick(store.rows, '2026-01-05', 'USD').map(r => r.source), ['h10']);
  assert.equal(pick(store.rows, '2026-01-07', 'USD').find(r => r.source === 'manual').rateToCny, 7.5);
  assert.deepEqual(first.currencies.HKD.inserted, { h10: 1, valet: 1 });
  assert.equal(first.currencies.USD.existing, 1);
  assert.deepEqual(second.currencies.HKD.inserted, { h10: 0, valet: 0 });
  assert.equal(second.currencies.HKD.existing, 2);
});

test('汇率缺口报告：按币种给出区间、首末报价日、缺失日期及核对结果', async () => {
  const report = await backfillFxHistory({ ...sample(), store: memoryFxStore() });
  const hkd = report.currencies.HKD;
  assert.deepEqual([hkd.firstQuoteDate, hkd.lastQuoteDate], ['2026-01-05', '2026-01-07']);
  assert.deepEqual(hkd.missing, { count: 1, NO_QUOTE: ['2026-01-06'] });
  assert.deepEqual(report.range, { from: '2026-01-05', to: '2026-01-07' });
  assert.deepEqual(report.valetQueries, [{ from: '2026-01-05', to: '2026-01-06', ok: true }]);
});

test('汇率缺口报告：Valet 起点 2017-03-01，之前记为无来源，查询失败单独区分', async () => {
  const asked = [];
  const report = await backfillFxHistory({
    from: '2017-02-28', to: '2017-03-01', store: memoryFxStore(), fetchSeries: async () => new Map(),
    fetchValet: async (from, to) => { asked.push([from, to]); throw new Error('boom'); }
  });
  assert.deepEqual(asked, [['2017-03-01', '2017-03-01']]);
  assert.deepEqual(report.currencies.USD.missing, { count: 2, NO_SOURCE: ['2017-02-28'], SOURCE_FAILED: ['2017-03-01'] });
  assert.equal(report.currencies.USD.firstQuoteDate, null);
  assert.equal(report.failures[0].source, 'valet');
});

test('汇率回填：H.10 取数失败记为失败，不当作无来源', async () => {
  const report = await backfillFxHistory({
    from: '1981-01-02', to: '1981-01-02', store: memoryFxStore(),
    fetchSeries: async () => { throw new Error('down'); }, fetchValet: async () => []
  });
  assert.deepEqual(report.currencies.USD.missing, { count: 1, SOURCE_FAILED: ['1981-01-02'] });
  assert.equal(report.failures[0].source, 'h10');
});

test('指数抓取：仅在允许时，沪市东方财富失败改用 Yahoo', async () => {
  const http = { get: async (url) => {
    if (url.includes('eastmoney')) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    return { data: { chart: { result: [{ meta: { gmtoffset: 28800 }, timestamp: [epoch('2026-12-15')], indicators: { quote: [{ close: [1] }] } }] } } };
  } };
  const args = { from: '2026-12-01', to: '2026-12-16', http, retry: { maxRetries: 0 } };
  await assert.rejects(fetchIndexDays('CN-SH', args));
  const data = await fetchIndexDays('CN-SH', { ...args, allowFallback: true });
  assert.match(data.ref, /YAHOO 000001\.SS/);
});
