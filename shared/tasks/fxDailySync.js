// shared/tasks/fxDailySync.js
// 日常参考汇率采集（#130）：多伦多每日三次。
// - Valet：请求范围 = 最早到最晚的待补发布日（含漏跑、失败、缺币种）；停发日不请求；
// - er-api：当日任一币种没有 Valet（含停发日）时采备份，按供应商批次日期归档；
// - 待补区间随 TaskRun.result.valetPendingFrom 带到下一轮，长时间中断也不丢。
// 来源失败只记入 failures，不抛错：另一来源照常入库，任务终态 PARTIAL。
// 本模块不加载 .env、不建立连接；调度见 cron-worker/src/schedulers/fxScheduler.js。

const { taskLogger } = require('../config/logger');
const { OPS_TASK_CONFIG } = require('../config/opsTasks');
const { FX_CURRENCIES, FX_SOURCES, FX_BATCH_TIMEZONE } = require('../constants/fx.constants');
const FxRate = require('../models/fxRate');
const TaskRun = require('../models/taskRun');
const fxRateService = require('../services/fxRate.service');
const { valetPublishes } = require('../services/valetCalendar');
const { runTrackedTask } = require('../services/taskRunner');

const SLOTS = Object.freeze(['04:11', '12:12', '20:13']);
// 加拿大央行约 16:30（多伦多）发布当日均价；此前缺当日报价不算漏采。
const VALET_EXPECTED_BY = '16:30';
const LOOKBACK_DAYS = 45;
// 请求成功但仍无报价的日期，超过该天数后不再跨轮携带（视为 Valet 确无该日数据）。
const CARRY_RECENT_DAYS = 7;

const toDate = date => new Date(`${date}T00:00:00.000Z`);
const addDays = (date, days) => new Date(toDate(date).getTime() + days * 86400000).toISOString().slice(0, 10);

function torontoParts(now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: FX_BATCH_TIMEZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  }).formatToParts(now).map(part => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

async function findStart(today) {
  const windowStart = addDays(today, -LOOKBACK_DAYS);
  const recent = await FxRate.find({ source: FX_SOURCES.VALET, date: { $lte: toDate(today) } }).lean();
  const lastValet = recent.reduce((max, doc) => Math.max(max, doc.date.getTime()), 0);
  const previous = await TaskRun.findOne({ taskName: OPS_TASK_CONFIG.fxSync.taskName, 'result.valetPendingFrom': { $exists: true } })
    .sort({ startedAt: -1 }).lean();
  const candidates = [windowStart, previous && previous.result.valetPendingFrom,
    lastValet ? addDays(new Date(lastValet).toISOString().slice(0, 10), 1) : null];
  return candidates.filter(Boolean).sort()[0];
}

/** [start, today] 内 Valet 应发布而尚缺任一币种的日期。 */
async function pendingDates(start, today) {
  const docs = await FxRate.find({ source: FX_SOURCES.VALET, date: { $gte: toDate(start), $lte: toDate(today) } }).lean();
  const have = new Set(docs.map(doc => `${doc.date.toISOString().slice(0, 10)}|${doc.currency}`));
  const result = [];
  for (let date = start; date <= today; date = addDays(date, 1)) {
    if (!valetPublishes(date)) continue;
    const currencies = FX_CURRENCIES.filter(currency => !have.has(`${date}|${currency}`));
    if (currencies.length) result.push({ date, currencies });
  }
  return result;
}

const failureOf = (item, error) => ({
  item, category: error.category || 'INTERNAL', provider: error.provider, retryable: error.retryable, message: error.message
});

async function syncFxRates({ now = new Date(), valetHttp, erApiHttp, retry } = {}) {
  const { date: today, time } = torontoParts(now);
  const failures = [];
  const start = await findStart(today);
  const before = await pendingDates(start, today);

  let valetRange = null;
  const written = new Set();
  if (before.length) {
    valetRange = { from: before[0].date, to: before[before.length - 1].date };
    try {
      const valet = await fxRateService.collectValetRange({ ...valetRange, http: valetHttp, now, retry });
      for (const day of valet.days) for (const currency of day.saved) written.add(currency);
    } catch (error) {
      failures.push(failureOf(FX_SOURCES.VALET, error));
    }
  }
  const pending = await pendingDates(start, today);

  // 当日缺 Valet 的币种（停发日为全部）采备份。
  const todayQuotes = await FxRate.find({ source: FX_SOURCES.VALET, date: { $gte: toDate(today), $lte: toDate(today) } }).lean();
  const lacking = FX_CURRENCIES.filter(currency => !todayQuotes.some(doc => doc.currency === currency));
  let erApi = null;
  if (lacking.length) {
    try {
      const result = await fxRateService.collectErApiBackup({ currencies: lacking, http: erApiHttp, now, retry, fallbackDate: today });
      for (const currency of result.saved) written.add(currency);
      erApi = { batchDate: result.batchDate, providerUpdatedAt: result.providerUpdatedAt, saved: result.saved };
    } catch (error) {
      failures.push(failureOf(FX_SOURCES.ER_API, error));
    }
  }

  const missed = pending.filter(item => item.date < today || time >= VALET_EXPECTED_BY);
  const valetFailed = failures.some(item => item.item === FX_SOURCES.VALET);
  const recentFrom = addDays(today, -CARRY_RECENT_DAYS);
  const carried = pending.find(item => valetFailed || item.date >= recentFrom);

  const latest = await fxRateService.getLatestRates(now);
  const currencies = Object.fromEntries(FX_CURRENCIES.map(currency => [currency,
    written.has(currency) && latest[currency] ? { ok: true, rateToCny: latest[currency] } : { ok: false }]));

  return {
    date: today, requested: { valet: valetRange, erApi: lacking }, erApi, pending, missed, failures,
    valetPendingFrom: carried ? carried.date : null,
    currencies, fxCount: written.size
  };
}

/** runKey 为 daily:<多伦多日期>:<时段>；一天三轮各记一条。 */
function runKeyFor(now) {
  const { date, time } = torontoParts(now);
  const slot = [...SLOTS].reverse().find(value => value <= time) || SLOTS[0];
  return `daily:${date}:${slot}`;
}

async function fxDailySync(options = {}) {
  const trigger = options.trigger || 'SCHEDULED';
  const now = options.now || new Date();
  const config = OPS_TASK_CONFIG.fxSync;
  return runTrackedTask({
    taskName: config.taskName,
    runKey: options.runKey || (trigger === 'SCHEDULED' ? runKeyFor(now) : `manual:${now.toISOString()}`),
    trigger,
    lockKey: config.lockKey,
    staleAfterMs: config.staleAfterMs,
    // 本轮没有任何来源成功 → FAILED（result 仍保存，待补区间可带到下一轮）。
    resolveStatus: result => (result.failureCount > 0 && result.successCount === 0 ? 'FAILED' : null),
    execute: async () => {
      const report = await syncFxRates({ ...options, now });
      const { failures, ...result } = report;
      taskLogger.info('FX_SYNC_DONE', { date: report.date, pending: report.pending.length, failures: failures.length });
      const attempted = [report.requested.valet, report.requested.erApi.length || null].filter(Boolean).length;
      return { totalCount: attempted, successCount: attempted - failures.length, failureCount: failures.length, failures, result };
    }
  });
}

module.exports = fxDailySync;
module.exports.syncFxRates = syncFxRates;
module.exports.runKeyFor = runKeyFor;
