// shared/services/marketCalendarBackfill.service.js
// 市场开休市状态回填（历史回填脚本与日常任务共用的唯一实现）。
//
// 对 [from, to] 逐批（默认按月）读取已有键，只为「有可信依据」的缺失日期写入：
//   existing       已有记录（含人工修正），一律不触碰
//   inserted       本次新增的已确认记录
//   preLaunch      本次新增的「早于市场启用」休市记录（保留原因，不标交易日）
//   missingSource  待核对：规则覆盖不到或来源待复核，不入库
//   failed         所在批写入失败（可重跑）
// 并发/重复由唯一键 (market, date) + $setOnInsert 保证；任意时刻中断后同参重跑即可续补。

const { marketDate } = require('../utils/marketTime');
const { CALENDAR_MARKETS, CALENDAR_MARKET_KEYS, DEFAULT_BACKFILL_FROM, MARKET_ANNOUNCEMENTS } = require('../config/marketCalendar');
const { resolveMarketDay } = require('./marketCalendarRules');

const RECENT_WINDOW_DAYS = 100;

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function endOfBatch(dateStr, batch) {
  const [y, m] = dateStr.split('-').map(Number);
  const end = batch === 'year' ? new Date(Date.UTC(y, 12, 0)) : new Date(Date.UTC(y, m, 0));
  return end.toISOString().slice(0, 10);
}

function toRanges(dates) {
  const ranges = [];
  for (const date of dates) {
    const last = ranges[ranges.length - 1];
    if (last && addDays(last[1], 1) === date) last[1] = date;
    else ranges.push([date, date]);
  }
  return ranges;
}

function newMarketReport(market, from, to) {
  return {
    market, exchange: CALENDAR_MARKETS[market].exchange, from, to,
    counts: { existing: 0, inserted: 0, preLaunch: 0, missingSource: 0, failed: 0 },
    ranges: {}, failures: [],
    recent100: null
  };
}

function toRecord(market, date, resolved, recordedBy) {
  const record = {
    market, exchange: CALENDAR_MARKETS[market].exchange, date,
    status: resolved.status, reason: resolved.reason, source: resolved.source, recordedBy
  };
  if (resolved.sourceRef) record.sourceRef = resolved.sourceRef;
  if (resolved.coverage) record.sourceCoverage = resolved.coverage;
  return record;
}

async function backfillMarket(market, { store, from, to, today, batch, announcements, indexData, dryRun, recordedBy, budget }) {
  const report = newMarketReport(market, from, to);
  const buckets = { existing: [], inserted: [], preLaunch: [], missingSource: [], failed: [] };
  const windowFrom = addDays(today, -(RECENT_WINDOW_DAYS - 1));
  const recent = { window: { from: windowFrom, to: today }, backfilled: [], unverifiable: [] };
  report.recent100 = recent;
  if (from > to) return finalize(report, buckets);

  let cursor = from;
  while (cursor <= to) {
    if (budget.remaining === 0) { budget.interrupted = true; break; }
    const batchEnd = endOfBatch(cursor, batch) < to ? endOfBatch(cursor, batch) : to;
    const existing = await store.findExistingDates(market, cursor, batchEnd);
    const toWrite = [];
    for (let date = cursor; date <= batchEnd; date = addDays(date, 1)) {
      if (existing.has(date)) { buckets.existing.push(date); continue; }
      const resolved = resolveMarketDay(market, date, { announcements, indexData });
      if (resolved.kind === 'PENDING') {
        buckets.missingSource.push(date);
        if (date >= windowFrom && date <= today) recent.unverifiable.push({ date, reason: resolved.reason });
        continue;
      }
      toWrite.push({ date, kind: resolved.kind, record: toRecord(market, date, resolved, recordedBy) });
    }
    if (toWrite.length) {
      try {
        if (!dryRun) await store.insertMissing(market, toWrite.map(item => item.record));
        for (const item of toWrite) {
          buckets[item.kind === 'PRE_LAUNCH' ? 'preLaunch' : 'inserted'].push(item.date);
          if (item.kind === 'CONFIRMED' && item.date >= windowFrom && item.date <= today) recent.backfilled.push(item.date);
        }
      } catch (error) {
        for (const item of toWrite) buckets.failed.push(item.date);
        report.failures.push({ from: toWrite[0].date, to: toWrite[toWrite.length - 1].date, message: error.message });
      }
    }
    if (budget.remaining !== null) budget.remaining -= 1;
    cursor = addDays(batchEnd, 1);
  }
  return finalize(report, buckets);
}

function finalize(report, buckets) {
  for (const [name, dates] of Object.entries(buckets)) {
    report.counts[name] = dates.length;
    report.ranges[name] = toRanges(dates);
  }
  return report;
}

/**
 * @param {object} options
 * @param {object} options.store        存储接口（默认 Mongo 存储）
 * @param {string[]} [options.markets]  默认全部 5 个市场
 * @param {string} [options.from]       默认 1980-01-01
 * @param {string} [options.to]         默认各市场当地今天；晚于当地今天会被截断
 * @param {Date} [options.now]
 * @param {'month'|'year'} [options.batch]
 * @param {number} [options.maxBatches] 用于分阶段运行/模拟中断
 * @param {boolean} [options.dryRun]
 */
async function backfillMarketDays(options = {}) {
  const store = options.store || require('./marketDayStatus.service').mongoStore;
  const markets = options.markets && options.markets.length ? options.markets : CALENDAR_MARKET_KEYS;
  for (const market of markets) {
    if (!CALENDAR_MARKETS[market]) throw new Error(`Unsupported market: ${market}`);
  }
  const batch = options.batch === 'year' ? 'year' : 'month';
  const now = options.now || new Date();
  const budget = { remaining: Number.isInteger(options.maxBatches) ? options.maxBatches : null, interrupted: false };
  const result = {
    options: { from: options.from || DEFAULT_BACKFILL_FROM, to: options.to || null, batch, dryRun: Boolean(options.dryRun) },
    markets: {}, totals: { existing: 0, inserted: 0, preLaunch: 0, missingSource: 0, failed: 0 }, interrupted: false
  };
  for (const market of markets) {
    const today = marketDate(now, CALENDAR_MARKETS[market].timezone);
    const from = options.from || DEFAULT_BACKFILL_FROM;
    const to = options.to && options.to < today ? options.to : today;
    const report = await backfillMarket(market, {
      store, from, to, today, batch,
      announcements: options.announcements || MARKET_ANNOUNCEMENTS,
      indexData: options.indexData && options.indexData[market],
      dryRun: Boolean(options.dryRun),
      recordedBy: options.recordedBy || 'BACKFILL',
      budget
    });
    result.markets[market] = report;
    for (const key of Object.keys(result.totals)) result.totals[key] += report.counts[key];
  }
  result.interrupted = budget.interrupted;
  return result;
}

module.exports = { backfillMarketDays, RECENT_WINDOW_DAYS };
