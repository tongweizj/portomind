// #133 汇率采集与入库：Valet 日期范围折算、er-api 备份、多来源独立入库、优先级取值、存量迁移。
// 外部请求全部用 http 替身；存储用内存版（见 helpers/fxStore）。
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.LOG_DIR = '/tmp/portomind-fxcollection-test-logs';

const FxRate = require('@portomind/shared/models/fxRate');
const fx = require('@portomind/shared/services/fxRate.service');
const migration = require('@portomind/shared/services/fxRateMigration.service');
const { useFxStore } = require('../helpers/fxStore');

const NO_RETRY = { maxRetries: 0 };
const day = (s) => new Date(`${s}T00:00:00.000Z`);
const near = (actual, expected, msg) => assert.ok(Math.abs(actual - expected) < 1e-4, `${msg || ''} 期望 ${expected} 实际 ${actual}`);

function valetHttp(observations, calls = []) {
  return { get: async (url, config) => { calls.push({ url, config }); return { data: { observations } }; } };
}
const obs = (d, cny, hkd, usd) => ({
  d,
  ...(cny != null && { FXCNYCAD: { v: String(cny) } }),
  ...(hkd != null && { FXHKDCAD: { v: String(hkd) } }),
  ...(usd != null && { FXUSDCAD: { v: String(usd) } })
});
function erApiHttp(updatedUtc, rates = { USD: 0.2, CAD: 0.15, HKD: 1.25 }) {
  return { get: async () => ({ data: { result: 'success', time_last_update_utc: updatedUtc, rates } }) };
}

// ── Valet 折算与按日期范围采集 ──

test('Valet 2026-12-11 样例：同日加元报价折算 USD/CAD/HKD 兑人民币并以报价日 d 归档', async (t) => {
  const store = useFxStore(t);
  const calls = [];
  const result = await fx.collectValetRange({
    from: '2026-12-11', to: '2026-12-11', http: valetHttp([obs('2026-12-11', 0.2151, 0.1835, 1.4371)], calls),
    now: new Date('2026-12-11T20:00:00Z'), retry: NO_RETRY
  });
  const byCur = Object.fromEntries(store.map(d => [d.currency, d]));
  near(byCur.USD.rateToCny, 6.681079); near(byCur.CAD.rateToCny, 4.649000); near(byCur.HKD.rateToCny, 0.853091);
  for (const d of store) {
    assert.equal(d.source, 'valet');
    assert.equal(d.date.toISOString(), '2026-12-11T00:00:00.000Z');
    assert.equal(d.dateBasis, 'quote');
    assert.equal(d.syncedAt.toISOString(), '2026-12-11T20:00:00.000Z');
  }
  assert.deepEqual(byCur.USD.inputs, { FXUSDCAD: 1.4371, FXCNYCAD: 0.2151 });
  assert.deepEqual(byCur.CAD.inputs, { FXCNYCAD: 0.2151 });
  assert.deepEqual(result.days, [{ date: '2026-12-11', saved: ['USD', 'CAD', 'HKD'], missing: [] }]);
  assert.match(calls[0].url, /valet\/observations/);
  assert.equal(calls[0].config.params.start_date, '2026-12-11');
  assert.equal(calls[0].config.params.end_date, '2026-12-11');
});

test('Valet 缺港币：仅港币缺项，美元与加元仍入库', async (t) => {
  const store = useFxStore(t);
  const result = await fx.collectValetRange({
    from: '2026-12-11', to: '2026-12-11', http: valetHttp([obs('2026-12-11', 0.2151, null, 1.4371)]), retry: NO_RETRY
  });
  assert.deepEqual(result.days[0].saved, ['USD', 'CAD']);
  assert.deepEqual(result.days[0].missing, ['HKD']);
  assert.deepEqual(store.map(d => d.currency).sort(), ['CAD', 'USD']);
});

test('Valet 人民币缺值：三个币种全部缺项；无效值（空串/0/非数）不入库', async (t) => {
  const store = useFxStore(t);
  const rows = [{ d: '2026-12-10', FXCNYCAD: { v: '' }, FXUSDCAD: { v: '1.4' }, FXHKDCAD: { v: '0.18' } },
    { d: '2026-12-11', FXCNYCAD: { v: '0.2' }, FXUSDCAD: { v: '0' }, FXHKDCAD: { v: 'abc' } }];
  const result = await fx.collectValetRange({ from: '2026-12-10', to: '2026-12-11', http: valetHttp(rows), retry: NO_RETRY });
  assert.deepEqual(result.days[0], { date: '2026-12-10', saved: [], missing: ['USD', 'CAD', 'HKD'] });
  assert.deepEqual(result.days[1], { date: '2026-12-11', saved: ['CAD'], missing: ['USD', 'HKD'] });
  assert.equal(store.length, 1);
});

test('Valet 范围内没有观测行的日期（停发日）列入 unpublishedDates，不当作缺项写库', async (t) => {
  useFxStore(t);
  const result = await fx.collectValetRange({
    from: '2026-12-11', to: '2026-12-14', http: valetHttp([obs('2026-12-11', 0.2151, 0.1835, 1.4371), obs('2026-12-14', 0.21, 0.18, 1.4)]), retry: NO_RETRY
  });
  assert.deepEqual(result.unpublishedDates, ['2026-12-12', '2026-12-13']);
});

test('Valet 同源重跑无重复，修订只更新 Valet 记录并保留 H.10 与人工原报价', async (t) => {
  const store = useFxStore(t, [
    { currency: 'USD', date: day('2026-12-11'), source: 'h10', rateToCny: 6.9, dateBasis: 'quote' },
    { currency: 'USD', date: day('2026-12-11'), source: 'manual', rateToCny: 7.0, dateBasis: 'quote' }
  ]);
  const run = (cny) => fx.collectValetRange({ from: '2026-12-11', to: '2026-12-11', http: valetHttp([obs('2026-12-11', cny, 0.1835, 1.4371)]), retry: NO_RETRY });
  await run(0.2151); await run(0.2151);
  assert.equal(store.filter(d => d.source === 'valet' && d.currency === 'USD').length, 1);
  await run(0.2);
  const valetUsd = store.find(d => d.source === 'valet' && d.currency === 'USD');
  near(valetUsd.rateToCny, 1.4371 / 0.2);
  assert.equal(store.find(d => d.source === 'h10').rateToCny, 6.9);
  assert.equal(store.find(d => d.source === 'manual').rateToCny, 7.0);
  assert.equal(store.length, 5);
});

test('Valet 请求失败抛出带 category/provider 的 MarketDataError', async (t) => {
  useFxStore(t);
  const http = { get: async () => { const e = new Error('boom'); e.response = { status: 500 }; throw e; } };
  await assert.rejects(
    () => fx.collectValetRange({ from: '2026-12-11', to: '2026-12-11', http, retry: NO_RETRY }),
    (err) => err.name === 'MarketDataError' && err.provider === 'VALET' && err.category === 'UPSTREAM'
  );
});

// ── er-api 备份 ──

test('toBatchDate：time_last_update_utc 按多伦多日期归档（跨日、夏令时）', () => {
  assert.equal(fx.toBatchDate('Sat, 12 Dec 2026 00:02:31 +0000'), '2026-12-11'); // 冬令时 UTC-5：周五 19:02
  assert.equal(fx.toBatchDate('Fri, 12 Jun 2026 03:59:00 +0000'), '2026-06-11'); // 夏令时 UTC-4：23:59
  assert.equal(fx.toBatchDate('Fri, 12 Jun 2026 04:00:00 +0000'), '2026-06-12');
  assert.throws(() => fx.toBatchDate('garbage'), /time_last_update_utc/);
});

test('er-api 备份：周一拉取周五旧批次只归入周五，保存原始更新时间、同步时间与真实来源', async (t) => {
  const store = useFxStore(t);
  const result = await fx.collectErApiBackup({
    currencies: ['HKD'], http: erApiHttp('Sat, 12 Dec 2026 00:02:31 +0000'),
    now: new Date('2026-12-14T15:00:00Z'), retry: NO_RETRY
  });
  assert.equal(result.batchDate, '2026-12-11');
  assert.equal(store.length, 1);
  const [doc] = store;
  assert.equal(doc.source, 'er-api');
  assert.equal(doc.currency, 'HKD');
  assert.equal(doc.date.toISOString(), '2026-12-11T00:00:00.000Z');
  near(doc.rateToCny, 0.8);
  assert.equal(doc.providerUpdatedAt.toISOString(), '2026-12-12T00:02:31.000Z');
  assert.equal(doc.syncedAt.toISOString(), '2026-12-14T15:00:00.000Z');
  assert.equal(doc.dateBasis, 'quote');
});

test('er-api 同批次重跑无重复', async (t) => {
  const store = useFxStore(t);
  const args = { currencies: ['USD', 'HKD'], http: erApiHttp('Sat, 12 Dec 2026 00:02:31 +0000'), retry: NO_RETRY };
  await fx.collectErApiBackup(args); await fx.collectErApiBackup(args);
  assert.equal(store.length, 2);
});

test('collectDailyRates：Valet 缺项币种自动用 er-api 备份；Valet 无观测日全部走备份', async (t) => {
  const store = useFxStore(t);
  const result = await fx.collectDailyRates({
    from: '2026-12-11', to: '2026-12-11',
    valetHttp: valetHttp([obs('2026-12-11', 0.2151, null, 1.4371)]),
    erApiHttp: erApiHttp('Sat, 12 Dec 2026 00:02:31 +0000'), retry: NO_RETRY
  });
  assert.deepEqual(result.backup.saved, ['HKD']);
  assert.deepEqual(store.map(d => `${d.currency}:${d.source}`).sort(), ['CAD:valet', 'HKD:er-api', 'USD:valet']);

  const store2 = useFxStore(t);
  const stopped = await fx.collectDailyRates({
    from: '2026-12-12', to: '2026-12-12', valetHttp: valetHttp([]),
    erApiHttp: erApiHttp('Sat, 12 Dec 2026 12:00:00 +0000'), retry: NO_RETRY
  });
  assert.deepEqual(stopped.valet.unpublishedDates, ['2026-12-12']);
  assert.deepEqual(stopped.backup.saved.sort(), ['CAD', 'HKD', 'USD']);
  assert.equal(store2.length, 3);
});

// ── 多来源并存与取值 ──

test('先有 er-api 5.20，后到同日 Valet 5.25：两笔各自留库，取值切到 Valet；4000 加元估值 20800 -> 21000', async (t) => {
  const store = useFxStore(t);
  await fx.upsertQuote({ currency: 'CAD', date: '2026-12-11', source: 'er-api', rateToCny: 5.2, providerUpdatedAt: new Date('2026-12-12T00:02:31Z') });
  let picked = await fx.getRateForDate('CAD', '2026-12-11');
  assert.equal(picked.source, 'er-api'); assert.equal(picked.isBackup, true);
  assert.equal(4000 * picked.rateToCny, 20800);
  await fx.upsertQuote({ currency: 'CAD', date: '2026-12-11', source: 'valet', rateToCny: 5.25 });
  picked = await fx.getRateForDate('CAD', '2026-12-11');
  assert.equal(picked.source, 'valet'); assert.equal(picked.isBackup, false);
  assert.equal(4000 * picked.rateToCny, 21000);
  assert.equal(store.length, 2);
  const all = await fx.getRatesForDate('CAD', '2026-12-11');
  assert.deepEqual(all.map(r => [r.source, r.rateToCny]), [['valet', 5.25], ['er-api', 5.2]]);
});

test('同日优先级 Valet > er-api > H.10 > 人工', async (t) => {
  const sources = ['manual', 'h10', 'er-api', 'valet'];
  useFxStore(t);
  for (const [i, source] of sources.entries()) {
    await fx.upsertQuote({ currency: 'USD', date: '2026-12-11', source, rateToCny: 6 + i });
    assert.equal((await fx.getRateForDate('USD', '2026-12-11')).source, source);
  }
});

test('没有 Valet 时 H.10 优先于人工；只有人工时返回人工并带标签', async (t) => {
  useFxStore(t);
  await fx.upsertQuote({ currency: 'HKD', date: '2026-12-11', source: 'manual', rateToCny: 0.85 });
  const only = await fx.getRateForDate('HKD', '2026-12-11');
  assert.equal(only.source, 'manual'); assert.equal(only.sourceLabel, '人工录入');
  await fx.upsertQuote({ currency: 'HKD', date: '2026-12-11', source: 'h10', rateToCny: 0.86 });
  assert.equal((await fx.getRateForDate('HKD', '2026-12-11')).source, 'h10');
});

test('取值只看实际报价日期：仅同步日期的旧记录不参与同日取值，无报价返回 null', async (t) => {
  useFxStore(t, [{ currency: 'USD', date: day('2026-12-11'), source: 'er-api', rateToCny: 7.1 }]); // 旧记录无 dateBasis
  assert.equal(await fx.getRateForDate('USD', '2026-12-11'), null);
  assert.equal(await fx.getRateForDate('EUR', '2026-12-11'), null);
});

test('getRateAsOf：截至时点取最近有效报价日，同日按来源优先级；晚于时点的不取', async (t) => {
  useFxStore(t, [
    { currency: 'USD', date: day('2026-12-10'), source: 'valet', rateToCny: 6.7, dateBasis: 'quote' },
    { currency: 'USD', date: day('2026-12-11'), source: 'er-api', rateToCny: 6.8, dateBasis: 'quote' },
    { currency: 'USD', date: day('2026-12-11'), source: 'manual', rateToCny: 6.9, dateBasis: 'quote' },
    { currency: 'USD', date: day('2026-12-12'), source: 'valet', rateToCny: 7.0, dateBasis: 'quote' }
  ]);
  const picked = await fx.getRateAsOf('USD', new Date('2026-12-11T23:00:00Z'));
  assert.equal(picked.date, '2026-12-11'); assert.equal(picked.source, 'er-api'); assert.equal(picked.rateToCny, 6.8);
  assert.equal(await fx.getRateAsOf('USD', new Date('2026-12-01T00:00:00Z')), null);
});

// ── 现有最新汇率读取方 ──

test('getLatestRates / getLatestRateDocs：多来源下取最新报价日内最高优先级；空库不抛错', async (t) => {
  useFxStore(t, [
    { currency: 'USD', date: day('2026-12-11'), source: 'er-api', rateToCny: 5.2, dateBasis: 'quote' },
    { currency: 'USD', date: day('2026-12-11'), source: 'valet', rateToCny: 5.25, dateBasis: 'quote' },
    { currency: 'USD', date: day('2026-12-11'), source: 'manual', rateToCny: 9, dateBasis: 'quote' },
    { currency: 'CAD', date: day('2026-12-10'), source: 'h10', rateToCny: 4.6, dateBasis: 'quote' }
  ]);
  // 12-11 12:00 多伦多（未到 16:30）：同日 USD 取 Valet；CAD 沿用前一发布日 12-10 H.10
  const rates = await fx.getLatestRates(new Date('2026-12-11T17:00:00Z'));
  assert.deepEqual(rates, { USD: 5.25, CAD: 4.6 });
  const latest = await fx.getLatestRateQuotes(new Date('2026-12-11T17:00:00Z'));
  assert.deepEqual([latest.USD.rateStatus, latest.CAD.rateStatus], ['current', 'carried']);
  assert.deepEqual([latest.CAD.date, latest.CAD.source], ['2026-12-10', 'h10']);
  const docs = await fx.getLatestRateDocs();
  assert.deepEqual(docs.map(d => [d.currency, d.source]), [['USD', 'valet'], ['CAD', 'h10']]);
});

test('最新汇率：存量仅同步日期记录不能充当有效估值（只作 referenceQuote）；有可用可信报价后才采用', async (t) => {
  useFxStore(t, [{ currency: 'USD', date: day('2026-12-11'), source: 'er-api', rateToCny: 7.1 }]);
  const now = new Date('2026-12-11T17:00:00Z'); // 多伦多 12-11 12:00，截止前
  assert.deepEqual(await fx.getLatestRates(now), {});
  const syncOnly = (await fx.getLatestRateQuotes(now)).USD;
  assert.deepEqual([syncOnly.rateStatus, syncOnly.rateToCny, syncOnly.referenceQuote.dateBasis], ['missing', null, 'sync']);
  await fx.upsertQuote({ currency: 'USD', date: '2026-12-10', source: 'valet', rateToCny: 6.9 });
  assert.deepEqual(await fx.getLatestRates(now), { USD: 6.9 });
  const carried = (await fx.getLatestRateQuotes(now)).USD;
  assert.deepEqual([carried.rateStatus, carried.date, carried.source], ['carried', '2026-12-10', 'valet']);
});

test('人工录入沿用校验与按 (币种, 日期, 来源) 幂等：不覆盖同日其他来源', async (t) => {
  const store = useFxStore(t);
  await fx.upsertQuote({ currency: 'USD', date: '2026-12-11', source: 'valet', rateToCny: 6.7 });
  await fx.upsertRate({ currency: 'USD', rateToCny: 7.0, date: new Date('2026-12-11T15:00:00Z') });
  await fx.upsertRate({ currency: 'USD', rateToCny: 7.1, date: new Date('2026-12-11T18:00:00Z') });
  assert.equal(store.length, 2);
  assert.equal(store.find(d => d.source === 'manual').rateToCny, 7.1);
  assert.equal(store.find(d => d.source === 'manual').dateBasis, 'quote');
  await assert.rejects(() => fx.upsertRate({ currency: 'USD', rateToCny: -1 }), /positive number/);
  await assert.rejects(() => fx.upsertQuote({ currency: 'USD', date: '2026-12-11', source: 'bogus', rateToCny: 1 }), /source/);
});

test('syncLatestRates（现有手动入口）改按 er-api 供应商批次日期入库；无更新时间时退回传入日期并标为同步日期', async (t) => {
  const store = useFxStore(t);
  await fx.syncLatestRates({ http: erApiHttp('Sat, 12 Dec 2026 00:02:31 +0000'), date: new Date('2026-12-14T09:30:00Z') });
  assert.deepEqual(store.map(d => d.date.toISOString().slice(0, 10)), ['2026-12-11', '2026-12-11', '2026-12-11']);
  const store2 = useFxStore(t);
  await fx.syncLatestRates({ http: { get: async () => ({ data: { rates: { USD: 0.2, CAD: 0.15, HKD: 1.25 } } }) }, date: new Date('2026-12-14T09:30:00Z') });
  assert.ok(store2.every(d => d.dateBasis === 'sync' && d.date.toISOString().startsWith('2026-12-14')));
});

// ── Schema 与迁移 ──

test('FxRate 唯一索引为 (currency, date, source) 且支持四种来源', () => {
  const unique = FxRate.schema.indexes().filter(([, opts]) => opts.unique);
  assert.equal(unique.length, 1);
  assert.deepEqual(unique[0][0], { currency: 1, date: -1, source: 1 });
  assert.deepEqual(FxRate.schema.path('source').enumValues.sort(), ['er-api', 'h10', 'manual', 'valet']);
});

function fakeModel(initialDocs, initialIndexes) {
  const docs = initialDocs.map((d, i) => ({ _id: `d${i}`, ...d }));
  let indexes = initialIndexes.slice();
  return {
    docs, get indexes() { return indexes; },
    listIndexes: async () => indexes.map(i => ({ ...i })),
    syncIndexes: async () => { indexes = [{ name: '_id_', key: { _id: 1 } }, { name: 'currency_1_date_-1_source_1', key: { currency: 1, date: -1, source: 1 }, unique: true }]; },
    find: () => ({ lean: async () => docs.map(d => ({ ...d })) }),
    updateOne: async (filter, update) => { Object.assign(docs.find(d => d._id === filter._id), update.$set); },
    create: async (doc) => { docs.push({ _id: `n${docs.length}`, ...doc }); },
    countDocuments: async () => docs.length
  };
}
const LEGACY_INDEXES = [{ name: '_id_', key: { _id: 1 } }, { name: 'currency_1_date_-1', key: { currency: 1, date: -1 }, unique: true }];

test('迁移：换索引、保留存量与人工记录、同步日期标注、重跑幂等', async () => {
  const model = fakeModel([
    { currency: 'USD', date: day('2026-12-10'), source: 'er-api', rateToCny: 7.1, note: 'auto-sync 2026-12-10', updatedAt: new Date('2026-12-10T09:30:00Z') },
    { currency: 'USD', date: day('2026-12-09'), source: 'manual', rateToCny: 7.0, note: 'manual entry' },
    { currency: 'HKD', date: day('2026-12-09'), rateToCny: 0.9 } // 缺 source 的更旧记录
  ], LEGACY_INDEXES);
  const first = await migration.migrateFxRates({ model });
  assert.equal(first.before.indexes.map(i => i.name).includes('currency_1_date_-1'), true);
  assert.equal(first.after.indexes.map(i => i.name).includes('currency_1_date_-1'), false);
  assert.equal(first.before.count, 3); assert.equal(first.after.count, 3);
  const [erApi, manual, noSource] = model.docs;
  assert.equal(erApi.dateBasis, 'sync'); assert.equal(erApi.rateToCny, 7.1);
  assert.equal(erApi.syncedAt.toISOString(), '2026-12-10T09:30:00.000Z');
  assert.equal(manual.dateBasis, 'quote'); assert.equal(manual.rateToCny, 7.0);
  assert.equal(noSource.source, 'er-api'); assert.equal(noSource.dateBasis, 'sync');
  const snapshot = JSON.stringify(model.docs);
  const second = await migration.migrateFxRates({ model });
  assert.equal(JSON.stringify(model.docs), snapshot);
  assert.equal(second.updated, 0); assert.equal(second.created, 0);
});

test('迁移：有可信供应商时间且日期错位的记录保留原记录并补出报价日期记录', async () => {
  const model = fakeModel([
    { currency: 'USD', date: day('2026-12-14'), source: 'er-api', rateToCny: 7.1, providerUpdatedAt: new Date('2026-12-12T00:02:31Z') }
  ], LEGACY_INDEXES);
  const report = await migration.migrateFxRates({ model });
  assert.equal(report.created, 1);
  assert.equal(model.docs.length, 2);
  assert.equal(model.docs[0].dateBasis, 'sync'); assert.equal(model.docs[0].date.toISOString().slice(0, 10), '2026-12-14');
  const corrected = model.docs[1];
  assert.equal(corrected.date.toISOString().slice(0, 10), '2026-12-11'); assert.equal(corrected.dateBasis, 'quote');
  await migration.migrateFxRates({ model });
  assert.equal(model.docs.length, 2);
});
