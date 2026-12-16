// 历史参考汇率回填（#131）：美联储 H.10 为主，缺项在 Valet 覆盖范围内只补缺失的 (日期, 币种)。
// 一律仅缺失时插入：重跑不重复，不改动任何已有来源。
const FxRate = require('../models/fxRate');
const { fetchFredSeries } = require('../fetchers/fredFetcher');
const valetFetcher = require('../fetchers/valetFetcher');
const { convertValetDay } = require('./fxRate.service');
const { FX_SOURCES, FX_CURRENCIES, FX_DATE_BASIS } = require('../constants/fx.constants');

const DEFAULT_FX_BACKFILL_FROM = '1981-01-01';
// Valet 现行日均价系列起点（#131）。
const VALET_FROM = '2017-03-01';
const H10_SERIES = ['DEXCHUS', 'DEXCAUS', 'DEXHKUS'];

const toDate = date => new Date(`${date}T00:00:00.000Z`);

const keyOf = (date, currency, source) => `${date}|${currency}|${source}`;

const mongoStore = {
  /** 区间内已有可信报价的 "日期|币种|来源" 键（仅同步日期的存量记录不算）。 */
  async existingKeys(from, to) {
    const docs = await FxRate.find({ date: { $gte: toDate(from), $lte: toDate(to) }, dateBasis: { $ne: FX_DATE_BASIS.SYNC } })
      .select('date currency source').lean();
    return docs.map(doc => keyOf(doc.date.toISOString().slice(0, 10), doc.currency, doc.source || FX_SOURCES.ER_API));
  },
  async insertMissing(rows) {
    await FxRate.init();
    for (let i = 0; i < rows.length; i += 1000) {
      await FxRate.bulkWrite(rows.slice(i, i + 1000).map(row => ({
        updateOne: {
          filter: { currency: row.currency, date: toDate(row.date), source: row.source },
          update: { $setOnInsert: { ...row, date: toDate(row.date) } },
          upsert: true
        }
      })), { ordered: false });
    }
  }
};

function h10Rows(chus, caus, hkus, from, to, now) {
  const rows = [];
  for (const [date, cny] of chus) {
    if (date < from || date > to) continue;
    const add = (currency, rateToCny, inputs) => rows.push({
      currency, date, source: FX_SOURCES.H10, rateToCny, inputs, syncedAt: now,
      dateBasis: FX_DATE_BASIS.QUOTE, note: `H.10 ${Object.keys(inputs).join('÷')}`
    });
    add('USD', cny, { DEXCHUS: cny });
    if (caus.has(date)) add('CAD', cny / caus.get(date), { DEXCHUS: cny, DEXCAUS: caus.get(date) });
    if (hkus.has(date)) add('HKD', cny / hkus.get(date), { DEXCHUS: cny, DEXHKUS: hkus.get(date) });
  }
  return rows;
}

function weekdays(from, to) {
  const dates = [];
  for (let d = toDate(from); d <= toDate(to); d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) dates.push(d.toISOString().slice(0, 10));
  }
  return dates;
}

/** 缺失日期按相邻工作日合并成段，只向 Valet 查询仍缺的区段。 */
function segments(dates) {
  const result = [];
  for (const date of dates) {
    const last = result[result.length - 1];
    if (last && weekdays(last.to, date).length <= 2) last.to = date;
    else result.push({ from: date, to: date });
  }
  return result;
}

async function loadH10(fetchSeries, failures) {
  const settled = await Promise.allSettled(H10_SERIES.map(id => fetchSeries(id)));
  return settled.map((result, i) => {
    if (result.status === 'fulfilled') return { series: result.value, ok: true };
    failures.push({ source: FX_SOURCES.H10, series: H10_SERIES[i], message: result.reason.message });
    return { series: new Map(), ok: false };
  });
}

/**
 * @returns 报告：range（请求区间）、valetQueries（实际查询区段）、failures、
 *   currencies[币种] = { firstQuoteDate, lastQuoteDate, existing（运行前已有条数）, inserted:{h10,valet},
 *   missing:{count, NO_SOURCE?|NO_QUOTE?|SOURCE_FAILED?: 日期[]} }。
 *   NO_SOURCE：Valet 起点之前且 H.10 无值；NO_QUOTE：两家都查过、无报价；SOURCE_FAILED：有来源取数失败，重跑再补。
 */
async function backfillFxHistory({
  from = DEFAULT_FX_BACKFILL_FROM, to = new Date().toISOString().slice(0, 10), now = new Date(), dryRun = false,
  store = mongoStore, fetchSeries = fetchFredSeries, fetchValet = valetFetcher.fetchObservations
} = {}) {
  const report = { range: { from, to }, dryRun, valetQueries: [], failures: [], currencies: {} };
  const existing = new Set(await store.existingKeys(from, to));
  const [chus, caus, hkus] = await loadH10(fetchSeries, report.failures);
  const h10Ok = { USD: chus.ok, CAD: chus.ok && caus.ok, HKD: chus.ok && hkus.ok };

  const all = new Set(existing);
  const have = new Set([...existing].map(key => key.slice(0, key.lastIndexOf('|'))));
  const added = [];
  async function insert(rows) {
    const fresh = rows.filter(row => !all.has(keyOf(row.date, row.currency, row.source)));
    if (!dryRun && fresh.length) await store.insertMissing(fresh);
    for (const row of fresh) {
      all.add(keyOf(row.date, row.currency, row.source));
      have.add(`${row.date}|${row.currency}`);
      added.push(row);
    }
  }
  await insert(h10Rows(chus.series, caus.series, hkus.series, from, to, now));

  const days = weekdays(from, to);
  const lacking = date => FX_CURRENCIES.filter(currency => !have.has(`${date}|${currency}`));
  const valetFailed = new Set();
  for (const segment of segments(days.filter(date => date >= VALET_FROM && lacking(date).length))) {
    try {
      const rows = [];
      for (const row of await fetchValet(segment.from, segment.to)) {
        const { rates, inputs } = convertValetDay(row.series);
        for (const [currency, rateToCny] of Object.entries(rates)) {
          if (row.d < segment.from || row.d > segment.to || have.has(`${row.d}|${currency}`)) continue;
          rows.push({ currency, date: row.d, source: FX_SOURCES.VALET, rateToCny, inputs: inputs[currency],
            syncedAt: now, dateBasis: FX_DATE_BASIS.QUOTE, note: `valet ${row.d}` });
        }
      }
      await insert(rows);
      report.valetQueries.push({ ...segment, ok: true });
    } catch (error) {
      for (const date of weekdays(segment.from, segment.to)) valetFailed.add(date);
      report.valetQueries.push({ ...segment, ok: false });
      report.failures.push({ source: FX_SOURCES.VALET, ...segment, message: error.message });
    }
  }

  for (const currency of FX_CURRENCIES) {
    const quoted = [...all].map(key => key.split('|')).filter(([, c]) => c === currency).map(([date]) => date).sort();
    const item = {
      firstQuoteDate: quoted[0] || null,
      lastQuoteDate: quoted[quoted.length - 1] || null,
      existing: [...existing].filter(key => key.split('|')[1] === currency).length,
      inserted: { h10: 0, valet: 0 },
      missing: { count: 0 }
    };
    for (const row of added) if (row.currency === currency) item.inserted[row.source] += 1;
    // 缺口按工作日统计（含节假日：两家来源当天本就不发布）。
    for (const date of days) {
      if (have.has(`${date}|${currency}`)) continue;
      const failed = !h10Ok[currency] || valetFailed.has(date);
      const result = failed ? 'SOURCE_FAILED' : (date < VALET_FROM ? 'NO_SOURCE' : 'NO_QUOTE');
      (item.missing[result] = item.missing[result] || []).push(date);
      item.missing.count += 1;
    }
    report.currencies[currency] = item;
  }
  return report;
}

module.exports = { backfillFxHistory, DEFAULT_FX_BACKFILL_FROM, mongoStore };
