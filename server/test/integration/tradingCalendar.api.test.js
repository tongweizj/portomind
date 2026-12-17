// server/test/integration/tradingCalendar.api.test.js
// TASK-128：交易日历查询与接口。HTTP 级，模型 stub（MarketDayStatus / FxRate），固定「家庭时区今天」。
// 覆盖 US-011 AC-01~06、10~19、25、34~38 的查询侧（页面呈现由 client 负责）。
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.LOG_DIR = '/tmp/portomind-tradingcalendar-test-logs';

const MarketDayStatus = require('@portomind/shared/models/marketDayStatus');
const fxRateService = require('@portomind/shared/services/fxRate.service');
const calendarService = require('@portomind/shared/services/marketCalendar.service');
const { useFxStore } = require('../helpers/fxStore');
const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');

let server;
let baseUrl;

test.before(async () => {
  installAdminSession();
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  uninstallSessionStub();
  if (server) await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
});

const TODAY = '2026-12-13';

/** 固定「现在」= 2026-12-13（多伦多）。只固定 Date，定时器照常。 */
function freezeToday(t, iso = '2026-12-13T17:00:00Z') {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });
}

/** rows: [{ market, date, status }]；其余必填字段补默认。 */
function useMarketStore(t, rows = []) {
  const store = rows.map(row => ({ exchange: 'X', reason: 'REGULAR', source: 'RULE', ...row }));
  t.mock.method(MarketDayStatus, 'find', (filter) => {
    const markets = filter.market && filter.market.$in;
    const out = store.filter(row => row.date >= filter.date.$gte && row.date <= filter.date.$lte
      && (!markets || markets.includes(row.market)));
    const chain = { sort: () => chain, lean: async () => out.map(row => ({ ...row })) };
    return chain;
  });
  return store;
}

const ALL = ['CN-SH', 'CN-SZ', 'HK', 'US', 'CA'];
const mk = (date, status, markets = ALL) => markets.map(market => ({ market, date, status }));
const fx = (currency, date, source, rateToCny, extra = {}) => ({
  currency, date: new Date(`${date}T00:00:00.000Z`), source, rateToCny, dateBasis: 'quote', ...extra
});

async function getCalendar(query = '') {
  const response = await fetch(`${baseUrl}/api/trading-calendar${query}`, { headers: { cookie: authHeaders().cookie } });
  return { status: response.status, body: await response.json() };
}

const rowOf = (body, date) => body.data.rows.find(row => row.date === date);

// ─────────────── AC-01 默认视图 ───────────────

test('默认：含家庭时区今天的最近 100 个自然日，倒序，保留周末，今天在首行', async (t) => {
  freezeToday(t);
  useMarketStore(t);
  useFxStore(t);
  const { status, body } = await getCalendar();
  assert.equal(status, 200);
  assert.equal(body.success, true);
  const rows = body.data.rows;
  assert.equal(rows.length, 100);
  assert.equal(rows[0].date, TODAY);
  assert.equal(rows[99].date, '2026-09-05');
  for (let i = 1; i < rows.length; i += 1) assert.ok(rows[i - 1].date > rows[i].date, '严格倒序');
  assert.ok(rows.some(row => row.date === '2026-12-12'), '周六保留');
  assert.ok(rows.some(row => row.date === '2026-12-13'), '周日（今天）保留');
  assert.equal(body.data.today, TODAY);
  assert.equal(body.data.mode, 'recent');
});

test('今天按家庭时区而非 UTC 取：UTC 已跨日、多伦多仍是前一天', async (t) => {
  freezeToday(t, '2026-12-14T03:00:00Z'); // 多伦多 12-13 22:00
  useMarketStore(t);
  useFxStore(t);
  const { body } = await getCalendar();
  assert.equal(body.data.today, '2026-12-13');
  assert.equal(body.data.rows[0].date, '2026-12-13');
});

// ─────────────── AC-02：四市场与时区 ───────────────

test('列出 A 股/港股/美股/加拿大股市及各自当地时区', async (t) => {
  freezeToday(t);
  useMarketStore(t);
  useFxStore(t);
  const { body } = await getCalendar();
  assert.deepEqual(body.data.markets.map(m => [m.key, m.label, m.timezone]), [
    ['CN', 'A 股', 'Asia/Shanghai'],
    ['HK', '港股', 'Asia/Hong_Kong'],
    ['US', '美股', 'America/New_York'],
    ['CA', '加拿大股市', 'America/Toronto']
  ]);
});

test('美股交易、加股休市的同一行分别显示对应状态；其余无资料为待核对且汇率仍可查', async (t) => {
  freezeToday(t);
  useMarketStore(t, [
    ...mk('2026-12-10', 'OPEN', ['US']), ...mk('2026-12-10', 'CLOSED', ['CA']),
    ...mk('2026-12-10', 'OPEN', ['HK'])
  ]);
  useFxStore(t, [fx('USD', '2026-12-10', 'valet', 7.1)]);
  const row = rowOf((await getCalendar()).body, '2026-12-10');
  assert.equal(row.markets.US.status, 'OPEN');
  assert.equal(row.markets.CA.status, 'CLOSED');
  assert.equal(row.markets.HK.status, 'OPEN');
  assert.equal(row.markets.CN.status, 'PENDING', '沪深都无记录 → 待核对');
  assert.equal(row.markets.CN.split, false);
  assert.equal(row.rates.USD.rateToCny, 7.1, '其他市场待核对不影响汇率');
});

// ─────────────── AC-10：三条沪深样例 ───────────────

test('A 股一列：沪深都休市 / 沪休深交易 / 沪交易深待核对', async (t) => {
  freezeToday(t);
  useMarketStore(t, [
    ...mk('2026-12-08', 'CLOSED', ['CN-SH', 'CN-SZ']),
    { market: 'CN-SH', date: '2026-12-09', status: 'CLOSED' }, { market: 'CN-SZ', date: '2026-12-09', status: 'OPEN' },
    { market: 'CN-SH', date: '2026-12-10', status: 'OPEN' } // 深市无记录
  ]);
  useFxStore(t);
  const { body } = await getCalendar();
  assert.deepEqual(rowOf(body, '2026-12-08').markets.CN, { status: 'CLOSED', split: false, sh: 'CLOSED', sz: 'CLOSED' });
  assert.deepEqual(rowOf(body, '2026-12-09').markets.CN, { status: null, split: true, sh: 'CLOSED', sz: 'OPEN' });
  assert.deepEqual(rowOf(body, '2026-12-10').markets.CN, { status: null, split: true, sh: 'OPEN', sz: 'PENDING' });
});

// ─────────────── AC-11：年月筛选边界 ───────────────

test('固定今天 2026-12-13：2026-11 为 30 行，2026-12 为 13 行（截至今天），2027-01 拒绝', async (t) => {
  freezeToday(t);
  useMarketStore(t);
  useFxStore(t);
  const nov = (await getCalendar('?year=2026&month=11')).body;
  assert.equal(nov.data.rows.length, 30);
  assert.equal(nov.data.rows[0].date, '2026-11-30');
  assert.equal(nov.data.rows[29].date, '2026-11-01');
  assert.equal(nov.data.mode, 'month');
  const dec = (await getCalendar('?year=2026&month=12')).body;
  assert.equal(dec.data.rows.length, 13);
  assert.equal(dec.data.rows[0].date, TODAY);
  assert.equal(dec.data.rows[12].date, '2026-12-01');
  const future = await getCalendar('?year=2027&month=1');
  assert.equal(future.status, 400);
  assert.equal(future.body.success, false);
  assert.equal((await getCalendar('?year=2026&month=13')).status, 400);
});

test('筛选参数校验：最早 1980；年月须成对；非整数拒绝', async (t) => {
  freezeToday(t);
  useMarketStore(t);
  useFxStore(t);
  assert.equal((await getCalendar('?year=1979&month=12')).status, 400);
  assert.equal((await getCalendar('?year=2026')).status, 400);
  assert.equal((await getCalendar('?month=3')).status, 400);
  assert.equal((await getCalendar('?year=abc&month=3')).status, 400);
  assert.equal((await getCalendar('?year=1980&month=1')).status, 200);
  const empty = await getCalendar('?year=&month=');
  assert.equal(empty.status, 200);
  assert.equal(empty.body.data.mode, 'recent', '清除筛选恢复默认');
});

// ─────────────── AC-06 / AC-25：2 月 29 行 ───────────────

for (const [year, label] of [[2024, 'AC-06'], [1980, 'AC-25']]) {
  test(`${label}：${year} 年 2 月 29 行倒序；缺资料的格子待核对/无当日报价`, async (t) => {
    freezeToday(t);
    useMarketStore(t, [...mk(`${year}-02-29`, 'OPEN', ['US'])]);
    useFxStore(t, [fx('USD', `${year}-02-29`, 'h10', 1.9)]);
    const { body } = await getCalendar(`?year=${year}&month=2`);
    assert.equal(body.data.rows.length, 29);
    assert.equal(body.data.rows[0].date, `${year}-02-29`);
    assert.equal(body.data.rows[28].date, `${year}-02-01`);
    const last = body.data.rows[0];
    assert.equal(last.markets.US.status, 'OPEN');
    assert.equal(last.markets.CA.status, 'PENDING');
    assert.equal(last.rates.USD.source, 'h10');
    assert.equal(last.rates.CAD, null);
    assert.equal(body.data.rows[1].rates.USD, null);
  });
}

// ─────────────── 汇率合并 ───────────────

test('AC-04：仅美元加元有同日报价，港币只有前一日 → 港币无当日报价；字段含日期/来源', async (t) => {
  freezeToday(t);
  useMarketStore(t);
  useFxStore(t, [
    fx('USD', '2026-12-11', 'valet', 7.1), fx('CAD', '2026-12-11', 'valet', 5.2),
    fx('HKD', '2026-12-10', 'valet', 0.91)
  ]);
  const row = rowOf((await getCalendar()).body, '2026-12-11');
  assert.deepEqual(
    { rate: row.rates.USD.rateToCny, date: row.rates.USD.date, source: row.rates.USD.source, label: row.rates.USD.sourceLabel, backup: row.rates.USD.isBackup },
    { rate: 7.1, date: '2026-12-11', source: 'valet', label: 'Valet', backup: false }
  );
  assert.equal(row.rates.CAD.rateToCny, 5.2);
  assert.equal(row.rates.HKD, null);
  assert.equal(rowOf((await getCalendar()).body, '2026-12-10').rates.HKD.rateToCny, 0.91);
});

test('AC-05：休市日有汇率仍展示', async (t) => {
  freezeToday(t);
  useMarketStore(t, mk('2026-12-12', 'CLOSED'));
  useFxStore(t, [fx('USD', '2026-12-12', 'er-api', 7.05)]);
  const row = rowOf((await getCalendar()).body, '2026-12-12');
  assert.equal(row.markets.US.status, 'CLOSED');
  assert.equal(row.rates.USD.rateToCny, 7.05);
  assert.equal(row.rates.USD.sourceLabel, 'er-api（备份）');
  assert.equal(row.rates.USD.isBackup, true);
});

test('AC-35：同日 er-api 5.20 备份 → Valet 5.25 入库后切换，er-api 原记录保留', async (t) => {
  freezeToday(t);
  useMarketStore(t);
  const store = useFxStore(t, [fx('CAD', TODAY, 'er-api', 5.2)]);
  let row = rowOf((await getCalendar()).body, TODAY);
  assert.equal(row.rates.CAD.rateToCny, 5.2);
  assert.equal(row.rates.CAD.sourceLabel, 'er-api（备份）');
  await fxRateService.upsertQuote({ currency: 'CAD', date: TODAY, source: 'valet', rateToCny: 5.25 });
  row = rowOf((await getCalendar()).body, TODAY);
  assert.equal(row.rates.CAD.rateToCny, 5.25);
  assert.equal(row.rates.CAD.sourceLabel, 'Valet');
  assert.equal(store.filter(doc => doc.source === 'er-api').length, 1, '备份保留');
});

test('AC-16/19：仅 H.10 与人工并存用 H.10；Valet 在则用 Valet；人工只在无其他时采用', async (t) => {
  freezeToday(t);
  useMarketStore(t);
  useFxStore(t, [
    fx('CAD', '2026-12-10', 'h10', 5.2), fx('CAD', '2026-12-10', 'manual', 5.3),
    fx('CAD', '2026-12-09', 'valet', 5.25), fx('CAD', '2026-12-09', 'h10', 5.2), fx('CAD', '2026-12-09', 'manual', 5.3),
    fx('HKD', '2026-12-08', 'manual', 0.88)
  ]);
  const { body } = await getCalendar();
  assert.equal(rowOf(body, '2026-12-10').rates.CAD.source, 'h10');
  assert.equal(rowOf(body, '2026-12-10').rates.CAD.rateToCny, 5.2);
  assert.equal(rowOf(body, '2026-12-09').rates.CAD.source, 'valet');
  const manual = rowOf(body, '2026-12-08').rates.HKD;
  assert.deepEqual([manual.rateToCny, manual.date, manual.sourceLabel], [0.88, '2026-12-08', '人工录入']);
});

test('AC-12：周一同步的周五报价只归周五；周一有独立报价则单独展示', async (t) => {
  freezeToday(t, '2026-12-14T17:00:00Z'); // 周一
  useMarketStore(t);
  useFxStore(t, [
    fx('USD', '2026-12-11', 'er-api', 7.1, { syncedAt: new Date('2026-12-14T08:00:00Z') }),
    fx('USD', '2026-12-14', 'valet', 7.2)
  ]);
  const { body } = await getCalendar();
  assert.equal(rowOf(body, '2026-12-11').rates.USD.rateToCny, 7.1);
  assert.equal(rowOf(body, '2026-12-12').rates.USD, null);
  assert.equal(rowOf(body, '2026-12-13').rates.USD, null);
  assert.equal(rowOf(body, '2026-12-14').rates.USD.rateToCny, 7.2);
});

test('AC-18/37：只有同步日期的旧记录不提供当日报价，记录仍留库', async (t) => {
  freezeToday(t);
  useMarketStore(t);
  const store = useFxStore(t, [
    { currency: 'HKD', date: new Date(`${TODAY}T00:00:00.000Z`), source: 'er-api', rateToCny: 5.2 }, // 存量：无 dateBasis → 同步日期
    fx('HKD', '2026-12-12', 'valet', 0.9)
  ]);
  const { body } = await getCalendar();
  assert.equal(rowOf(body, TODAY).rates.HKD, null);
  assert.equal(rowOf(body, '2026-12-12').rates.HKD.rateToCny, 0.9);
  assert.equal(store.length, 2);
});

// ─────────────── 估值与页面同一笔报价（AC-19/34~38） ───────────────

test('估值 getLatestRates 与日历同日同一笔：Valet 5.25 > er-api > H.10 5.20 > 人工 5.30', async (t) => {
  freezeToday(t);
  useMarketStore(t);
  useFxStore(t, [
    fx('CAD', TODAY, 'valet', 5.25), fx('CAD', TODAY, 'h10', 5.2), fx('CAD', TODAY, 'manual', 5.3),
    fx('USD', TODAY, 'h10', 5.2), fx('USD', TODAY, 'manual', 5.3),
    fx('HKD', TODAY, 'manual', 5.1)
  ]);
  const rows = (await getCalendar()).body.data.rows[0].rates;
  const latest = await fxRateService.getLatestRates(new Date());
  assert.equal(rows.CAD.rateToCny, 5.25); assert.equal(latest.CAD, 5.25);
  assert.equal(rows.USD.rateToCny, 5.2); assert.equal(latest.USD, 5.2);
  assert.equal(rows.HKD.rateToCny, 5.1); assert.equal(latest.HKD, 5.1);
});

test('AC-36：昨日 Valet/H.10 与今日只有人工 5.30 → 日历与估值都采用今日人工', async (t) => {
  freezeToday(t);
  useMarketStore(t);
  useFxStore(t, [
    fx('CAD', '2026-12-12', 'valet', 5.25), fx('CAD', '2026-12-12', 'h10', 5.2), fx('CAD', TODAY, 'manual', 5.3)
  ]);
  assert.equal((await getCalendar()).body.data.rows[0].rates.CAD.rateToCny, 5.3);
  assert.equal((await fxRateService.getLatestRates(new Date())).CAD, 5.3);
});

test('AC-37：今日只有同步日期 er-api 5.20，昨日 Valet 5.25 → 日历今日无报价，估值沿用昨日 Valet', async (t) => {
  freezeToday(t);
  useMarketStore(t);
  useFxStore(t, [
    { currency: 'CAD', date: new Date(`${TODAY}T00:00:00.000Z`), source: 'er-api', rateToCny: 5.2 },
    fx('CAD', '2026-12-12', 'valet', 5.25)
  ]);
  const { body } = await getCalendar();
  assert.equal(body.data.rows[0].rates.CAD, null);
  assert.equal(body.data.rows[1].rates.CAD.rateToCny, 5.25);
  assert.equal((await fxRateService.getLatestRates(new Date())).CAD, 5.25);
});

test('AC-38：周末与周一无美元报价，最近为周五 Valet 7.10 → 周五显示 7.10，其余无当日报价，估值用周五', async (t) => {
  freezeToday(t, '2026-12-14T17:00:00Z');
  useMarketStore(t);
  useFxStore(t, [fx('USD', '2026-12-11', 'valet', 7.1)]);
  const { body } = await getCalendar();
  assert.equal(rowOf(body, '2026-12-11').rates.USD.rateToCny, 7.1);
  for (const date of ['2026-12-12', '2026-12-13', '2026-12-14']) assert.equal(rowOf(body, date).rates.USD, null);
  assert.equal((await fxRateService.getLatestRates(new Date())).USD, 7.1);
});

// ─────────────── 系统查询入口 ───────────────

test('系统入口：按市场+当地日期读状态（休市可区分待核对）、按币种读指定日/最近有效日', async (t) => {
  useMarketStore(t, [{ market: 'US', date: '2026-12-10', status: 'CLOSED' }]);
  useFxStore(t, [fx('USD', '2026-12-10', 'valet', 7.1)]);
  const closed = await calendarService.getMarketDay('US', '2026-12-10');
  assert.equal(closed.status, 'CLOSED');
  assert.equal(await calendarService.isMarketOpenForCollection('US', '2026-12-10', { announcements: [] }), false, '休市可跳过');
  const pending = await calendarService.getMarketDay('CA', '2026-12-10');
  assert.equal(pending.pending, true, '资料不足可区分');
  assert.equal((await fxRateService.getRateForDate('USD', '2026-12-10')).rateToCny, 7.1);
  assert.equal(await fxRateService.getRateForDate('USD', '2026-12-11'), null);
  assert.equal((await fxRateService.getRateAsOf('USD', new Date('2026-12-13T00:00:00Z'))).date, '2026-12-10');
});

test('认证闸门：未登录请求交易日历返回 401', async () => {
  const response = await fetch(`${baseUrl}/api/trading-calendar`);
  assert.equal(response.status, 401);
});

test('内部查询入口在调用时才解析底层实现：替换底层函数后经入口调用可见（#128 AC-1）', async (t) => {
  const entry = require('@portomind/shared/services/tradingCalendar.service');
  const seen = [];
  t.mock.method(calendarService, 'getMarketDay', async (...args) => { seen.push(['day', ...args]); return 'STUB-DAY'; });
  t.mock.method(calendarService, 'isMarketOpenForCollection', async (...args) => { seen.push(['open', ...args]); return 'STUB-OPEN'; });
  t.mock.method(fxRateService, 'getRateForDate', async (...args) => { seen.push(['rate', ...args]); return 'STUB-RATE'; });
  t.mock.method(fxRateService, 'getRateAsOf', async (...args) => { seen.push(['asof', ...args]); return 'STUB-ASOF'; });
  assert.equal(await entry.getMarketDay('US', '2026-12-01'), 'STUB-DAY');
  assert.equal(await entry.isMarketOpenForCollection('US', '2026-12-01'), 'STUB-OPEN');
  assert.equal(await entry.getRateForDate('USD', '2026-12-01'), 'STUB-RATE');
  assert.equal(await entry.getRateAsOf('USD', '2026-12-01'), 'STUB-ASOF');
  assert.deepEqual(seen.map(s => s[0]), ['day', 'open', 'rate', 'asof']);
  assert.deepEqual(seen[0].slice(1), ['US', '2026-12-01']);
});
