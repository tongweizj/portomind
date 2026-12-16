// shared/tasks/marketDaySync.js
// 日常市场开休市状态入库（TASK-129）：与价格采集是否执行无关。
// 对每个市场，从「已入库最晚日期的次日」补查到该市场**当地今天**（首次无记录时仅当天）：
//  - 历史回填到周五后，周一首次运行自动补查周六、周日、周一（周末休市有来源即入库）
//  - 同一时刻跨当地午夜的市场各用自己的当地日期
//  - 只写有可信依据的状态；待核对的日期留在报告里，不入库
//  - 因待核对日期不入库、游标不前进，补查起点有回看窗口上限（MARKET_DAY_SYNC_LOOKBACK_DAYS），
//    报告 markets[m].from 记录实际起点；窗口外的缺口用历史回填入口
//  - 指数行情模式（定时任务默认）：每次扫描整个回看窗口（假日要等下一交易日行情出现才能确认，
//    不能用「最晚已入库日」做游标）；取数失败的市场本轮跳过并记失败，下次运行补上
// 本模块不加载 .env、不建立连接；调度见 cron-worker/src/schedulers/marketDayScheduler.js。

const { taskLogger } = require('../config/logger');
const { OPS_TASK_CONFIG } = require('../config/opsTasks');
const { CALENDAR_MARKET_KEYS, CALENDAR_MARKETS, MARKET_DAY_SYNC_LOOKBACK_DAYS } = require('../config/marketCalendar');
const { marketDate } = require('../utils/marketTime');
const { runTrackedTask } = require('../services/taskRunner');
const { backfillMarketDays } = require('../services/marketCalendarBackfill.service');
const indexHistory = require('../fetchers/indexHistoryFetcher');

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function syncMarketDays(options = {}) {
  const store = options.store || require('../services/marketDayStatus.service').mongoStore;
  const now = options.now || new Date();
  const lookbackDays = Number.isInteger(options.lookbackDays) && options.lookbackDays >= 0
    ? options.lookbackDays : MARKET_DAY_SYNC_LOOKBACK_DAYS;
  const markets = options.markets && options.markets.length ? options.markets : CALENDAR_MARKET_KEYS;
  const report = {
    markets: {}, totals: { existing: 0, inserted: 0, preLaunch: 0, missingSource: 0, failed: 0 }
  };
  for (const market of markets) {
    const today = marketDate(now, CALENDAR_MARKETS[market].timezone);
    const windowFloor = addDays(today, -lookbackDays);
    let from = windowFloor;
    let indexData;
    if (options.fetchIndexDays) {
      try {
        const data = await options.fetchIndexDays(market, { from: addDays(windowFloor, -31), to: today, allowFallback: true });
        indexData = { [market]: { ...data, indexOnly: true } };
      } catch (error) {
        report.markets[market] = {
          market, from, to: today, fetchError: error.message, fetchCategory: error.category,
          counts: { existing: 0, inserted: 0, preLaunch: 0, missingSource: 0, failed: 0 }, failures: []
        };
        continue;
      }
    } else {
      // 规则模式：待核对日期不入库、游标不前进，补查起点不早于「当地今天 − 回看窗口」。
      const latest = await store.latestDate(market, today);
      const cursorFrom = latest && latest < today ? addDays(latest, 1) : today;
      from = cursorFrom < windowFloor ? windowFloor : cursorFrom;
    }
    const part = await backfillMarketDays({
      store, now, markets: [market], from, to: today, indexData,
      announcements: options.announcements, recordedBy: 'DAILY_TASK'
    });
    report.markets[market] = part.markets[market];
    for (const key of Object.keys(report.totals)) report.totals[key] += part.totals[key];
  }
  return report;
}

async function marketDaySync(options = {}) {
  const trigger = options.trigger || 'SCHEDULED';
  const now = options.now || new Date();
  // runKey 为多伦多（调度时区）当日：daily:<YYYY-MM-DD>；手动触发独立 key。
  const runKey = options.runKey || (trigger === 'SCHEDULED' ? `daily:${marketDate(now)}` : `manual:${now.toISOString()}`);
  const config = OPS_TASK_CONFIG.marketDaySync;
  return runTrackedTask({
    taskName: config.taskName,
    runKey,
    trigger,
    lockKey: config.lockKey,
    staleAfterMs: config.staleAfterMs,
    execute: async () => {
      // 显式传 null 才退回纯规则模式。
      const fetchIndexDays = options.fetchIndexDays === undefined ? indexHistory.fetchIndexDays : options.fetchIndexDays;
      const report = await syncMarketDays({ ...options, fetchIndexDays, now });
      const failures = [];
      for (const [market, part] of Object.entries(report.markets)) {
        if (part.fetchError) {
          failures.push({ item: market, category: part.fetchCategory || 'INTERNAL', message: part.fetchError });
        } else if (part.counts.failed > 0) {
          failures.push({ item: market, category: 'INTERNAL', message: part.failures.map(f => f.message).join('; ') });
        }
      }
      taskLogger.info('MARKET_DAY_SYNC_DONE', { runKey, totals: report.totals });
      const marketCount = Object.keys(report.markets).length;
      return {
        totalCount: marketCount,
        successCount: marketCount - failures.length,
        failureCount: failures.length,
        failures,
        result: report
      };
    }
  });
}

module.exports = marketDaySync;
module.exports.syncMarketDays = syncMarketDays;
