// #142 全历史重抓的运行参数。
const MINUTE_MS = 60 * 1000;

module.exports = Object.freeze({
  // Worker 领取后的租约；执行中按其三分之一周期续租，进程中断后最多等这么久被重新领取。
  LEASE_MS: 2 * MINUTE_MS,
  // 同一分段的可重试错误在行情层重试耗尽后，最多再整段尝试的次数（含首次）。
  MAX_SEGMENT_ATTEMPTS: 3,
  SEGMENT_BACKOFF_MS: Object.freeze([30 * 1000, 2 * MINUTE_MS]),
  // 资产锁被区间补采占用时的重新领取间隔。
  LOCK_DEFER_MS: MINUTE_MS,
  // 执行进程连续中断（未正常结束且没有新检查点）达到此次数即记失败，不再领取。
  MAX_INTERRUPTIONS: 3,
  // 批量重抓同时在队列中的资产数：分批入队，手工提交的单资产任务不必排在整批之后。
  BATCH_WINDOW: 5,
  // 分段年数：天天基金每页 20 条、整段一起重试，分段要小。
  SEGMENT_YEARS: Object.freeze({ TIANTIAN: 1, EASTMONEY: 5, YAHOO: 5 }),
  // 起点未知时的最早抓取日。
  EARLIEST_DAY: Object.freeze({ 'CN-SH': '1990-01-01', 'CN-SZ': '1990-01-01', 'CN-FUND': '1998-01-01', DEFAULT: '1970-01-01' }),
  // 当日价格可取的市场当地时间（分钟）：股票收盘后半小时；基金净值当晚发布。
  PUBLISH_MINUTE: Object.freeze({
    US: 16 * 60 + 30, CA: 16 * 60 + 30, HK: 16 * 60 + 30,
    'CN-SH': 15 * 60 + 30, 'CN-SZ': 15 * 60 + 30, 'CN-FUND': 22 * 60
  })
});
