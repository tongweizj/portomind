// #130：每日三次参考汇率采集、Valet 缺项备份与漏采补采。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const cron = require('node-cron');
const FxRate = require('@portomind/shared/models/fxRate');
const TaskRun = require('@portomind/shared/models/taskRun');
const { isValetHoliday, valetPublishes } = require('@portomind/shared/services/valetCalendar');
const fxDailySync = require('@portomind/shared/tasks/fxDailySync');
const { startFxScheduler, DEFAULT_FX_SYNC_CRONS } = require('../src/schedulers/fxScheduler');

const day = d => new Date(`${d}T00:00:00.000Z`);
const iso = d => new Date(d).toISOString().slice(0, 10);

function match(doc, filter) {
  return Object.entries(filter).every(([key, cond]) => {
    const value = doc[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if (cond.$in) return cond.$in.includes(value);
      return (cond.$gte === undefined || value >= cond.$gte) && (cond.$lte === undefined || value <= cond.$lte)
        && (cond.$ne === undefined || value !== cond.$ne);
    }
    return cond instanceof Date ? +value === +cond : value === cond;
  });
}

// 内存版 FxRate / TaskRun：采集、入库、取值走真实代码路径。
function world(t, seed = []) {
  const rates = seed.map(r => ({ dateBasis: 'quote', ...r, date: day(r.date) }));
  const runs = [];
  t.mock.method(FxRate, 'findOneAndUpdate', async (filter, update) => {
    let doc = rates.find(r => match(r, filter));
    if (!doc) rates.push(doc = { ...filter });
    Object.assign(doc, update.$set);
    return doc;
  });
  t.mock.method(FxRate, 'find', (filter = {}) => ({ lean: async () => rates.filter(r => match(r, filter)) }));
  t.mock.method(TaskRun, 'init', async () => TaskRun);
  t.mock.method(TaskRun, 'create', async row => { const doc = { ...row, _id: `r${runs.length}` }; runs.push(doc); return doc; });
  t.mock.method(TaskRun, 'updateOne', async (filter, update) => {
    Object.assign(runs.find(r => r._id === filter._id), update.$set);
    return { modifiedCount: 1 };
  });
  t.mock.method(TaskRun, 'findOne', () => ({ sort: () => ({ lean: async () => [...runs].reverse().find(r => r.result && 'valetPendingFrom' in r.result) || null }) }));
  return { rates, runs, pick: (d, c, s) => rates.filter(r => iso(r.date) === d && r.currency === c && (!s || r.source === s)) };
}

const obs = (d, { usd = 1.4, cny = 0.2, hkd = 0.18 } = {}) => ({ d, FXUSDCAD: { v: String(usd) }, FXCNYCAD: { v: String(cny) }, ...(hkd ? { FXHKDCAD: { v: String(hkd) } } : {}) });

function valet(rows) {
  const calls = [];
  return { calls, get: async (url, { params }) => {
    calls.push([params.start_date, params.end_date]);
    if (rows === 'down') throw Object.assign(new Error('down'), { response: { status: 400 } });
    return { data: { observations: rows.filter(r => r.d >= params.start_date && r.d <= params.end_date) } };
  } };
}
function erApi(updatedAt) {
  const calls = [];
  return { calls, get: async () => { calls.push(1); return { data: { rates: { USD: 0.14, CAD: 0.2, HKD: 1.1 }, time_last_update_utc: updatedAt } }; } };
}
const complete = dates => dates.flatMap(d => ['USD', 'CAD', 'HKD'].map(currency => ({ currency, date: d, source: 'valet', rateToCny: 5 })));
const weekdays = (from, to) => {
  const out = [];
  for (let d = day(from); d <= day(to); d.setUTCDate(d.getUTCDate() + 1)) if (valetPublishes(iso(d))) out.push(iso(d));
  return out;
};
const run = (now, extra) => fxDailySync({ now: new Date(now), retry: { maxRetries: 0 }, ...extra });

test('停发日规则与 Valet 2024、2026 实际缺失日一致', () => {
  const missing = {
    2024: '01-01 02-19 03-29 05-20 07-01 08-05 09-02 09-30 10-14 11-11 12-25 12-26',
    2026: '01-01 02-16 04-03 05-18 07-01 08-03 09-07 09-30 10-12 11-11'
  };
  for (const [year, list] of Object.entries(missing)) {
    const got = [];
    for (let d = day(`${year}-01-01`); iso(d) <= (year === '2026' ? '2026-12-15' : `${year}-12-31`); d.setUTCDate(d.getUTCDate() + 1)) {
      if (d.getUTCDay() % 6 && isValetHoliday(iso(d))) got.push(iso(d).slice(5));
    }
    assert.equal(got.join(' '), list, year);
  }
  assert.equal(isValetHoliday('2023-10-02'), true);
  assert.equal(isValetHoliday('2023-11-13'), true);
});

test('多伦多每日 04:11、12:12、20:13 触发：夏令时与标准时间', (t) => {
  const created = [];
  t.mock.method(cron, 'schedule', (expression, callback, options) => { created.push([expression, options.timezone]); return { stop() {} }; });
  startFxScheduler({ timezone: 'America/Toronto' }).stop();
  assert.deepEqual(created, DEFAULT_FX_SYNC_CRONS.map(e => [e, 'America/Toronto']));
  t.mock.restoreAll();
  for (const [now, expected] of [['2026-07-15T08:00:00Z', '2026-07-15T08:11:00.000Z'], ['2026-12-15T08:00:00Z', '2026-12-15T09:11:00.000Z']]) {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });
    const task = cron.createTask(DEFAULT_FX_SYNC_CRONS[0], () => {}, { timezone: 'America/Toronto' });
    task.start();
    assert.equal(task.getNextRun().toISOString(), expected);
    task.destroy();
    t.mock.timers.reset();
  }
});

test('周一失败与漏跑：周二一次请求覆盖周一、周二，按报价日入库；30 天前已采齐的不在范围内', async (t) => {
  const w = world(t, complete(weekdays('2026-10-01', '2026-12-04')));
  const failed = await run('2026-12-07T17:12:00Z', { valetHttp: valet('down'), erApiHttp: erApi('Mon, 07 Dec 2026 00:02:00 +0000') });
  assert.equal(failed.status, 'PARTIAL');
  assert.equal(failed.result.valetPendingFrom, '2026-12-07');
  assert.equal(failed.failures[0].provider, 'VALET');
  const source = valet([obs('2026-12-07'), obs('2026-12-08')]);
  const ok = await run('2026-12-09T01:13:00Z', { valetHttp: source, erApiHttp: erApi('Tue, 08 Dec 2026 00:02:00 +0000') });
  assert.deepEqual(source.calls, [['2026-12-07', '2026-12-08']]);
  assert.equal(w.pick('2026-12-07', 'USD', 'valet').length, 1);
  assert.equal(w.pick('2026-12-08', 'USD', 'valet').length, 1);
  assert.equal(ok.status, 'SUCCEEDED');
  assert.deepEqual(ok.result.pending, []);
  assert.deepEqual([w.runs[0].runKey, w.runs[1].runKey], ['daily:2026-12-07:12:12', 'daily:2026-12-08:20:13']);
});

test('超出回看窗口的失败区间仍保留到下次补采', async (t) => {
  const w = world(t, complete(weekdays('2026-07-20', '2026-09-04')));
  await run('2026-09-08T17:12:00Z', { valetHttp: valet('down'), erApiHttp: erApi('Tue, 08 Sep 2026 00:02:00 +0000') });
  // 之后另有较新的 Valet 记录：只靠「最后一笔 Valet 之后」找不回 09-08
  w.rates.push(...complete(['2026-10-01']).map(r => ({ ...r, dateBasis: 'quote', date: day(r.date) })));
  const source = valet([]);
  await run('2026-12-09T01:13:00Z', { valetHttp: source, erApiHttp: erApi('Tue, 08 Dec 2026 00:02:00 +0000') });
  assert.equal(source.calls[0][0], '2026-09-08');
});

test('发布时间前缺当日 Valet 不记漏采；20:13 仍缺才记', async (t) => {
  world(t, complete(weekdays('2026-10-01', '2026-12-08')));
  const early = await run('2026-12-09T09:11:00Z', { valetHttp: valet([]), erApiHttp: erApi('Wed, 09 Dec 2026 00:02:00 +0000') });
  assert.deepEqual(early.result.missed, []);
  assert.deepEqual(early.result.pending, [{ date: '2026-12-09', currencies: ['USD', 'CAD', 'HKD'] }]);
  assert.equal(early.result.erApi.batchDate, '2026-12-08');
  const late = await run('2026-12-10T01:13:00Z', { valetHttp: valet([]), erApiHttp: erApi('Thu, 10 Dec 2026 00:02:00 +0000') });
  assert.equal(late.result.missed[0].date, '2026-12-09');
});

test('缺港币：美元加元先入库，港币走 er-api 备份并保留待补；下一轮补齐且备份保留', async (t) => {
  const w = world(t, complete(weekdays('2026-10-01', '2026-12-08')));
  const er = erApi('Thu, 10 Dec 2026 00:02:00 +0000'); // 多伦多批次日 12-09
  const first = await run('2026-12-10T01:13:00Z', { valetHttp: valet([obs('2026-12-09', { hkd: null })]), erApiHttp: er });
  assert.deepEqual(first.result.pending, [{ date: '2026-12-09', currencies: ['HKD'] }]);
  assert.deepEqual(first.result.erApi.saved, ['HKD']);
  assert.equal(first.result.currencies.HKD.ok, true);
  assert.equal(first.result.fxCount, 3);
  assert.equal(w.pick('2026-12-09', 'USD', 'valet').length, 1);
  assert.equal(w.pick('2026-12-09', 'HKD', 'er-api').length, 1);
  await run('2026-12-10T09:11:00Z', { valetHttp: valet([obs('2026-12-09', { usd: 1.41 })]), erApiHttp: er });
  assert.equal(w.pick('2026-12-09', 'HKD').length, 2);
  assert.equal(w.pick('2026-12-09', 'USD', 'valet').length, 1);
  assert.equal(w.pick('2026-12-09', 'USD', 'valet')[0].rateToCny, 1.41 / 0.2);
});

test('停发日不请求当日 Valet、仍采备份、无待补记录', async (t) => {
  world(t, complete(weekdays('2026-10-01', '2026-12-11')));
  const source = valet([]);
  const er = erApi('Sat, 12 Dec 2026 00:02:00 +0000');
  const report = await run('2026-12-12T17:12:00Z', { valetHttp: source, erApiHttp: er });
  assert.deepEqual(source.calls, []);
  assert.equal(er.calls.length, 1);
  assert.deepEqual([report.result.pending, report.result.valetPendingFrom], [[], null]);
});

test('首次运行：回填之后的日期一次补查；两个来源都失败记 PARTIAL 并保留区间', async (t) => {
  world(t, complete(['2026-09-04']));
  const source = valet('down');
  const report = await run('2026-12-10T01:13:00Z', { valetHttp: source, erApiHttp: { get: async () => { throw Object.assign(new Error('x'), { response: { status: 400 } }); } } });
  assert.equal(source.calls[0][0], '2026-09-08');
  assert.equal(report.status, 'FAILED');
  assert.deepEqual(report.result.currencies, { USD: { ok: false }, CAD: { ok: false }, HKD: { ok: false } });
  assert.deepEqual(report.failures.map(f => f.item), ['valet', 'er-api']);
  assert.equal(report.result.valetPendingFrom, '2026-09-08');
});
