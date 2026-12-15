// cron-worker/src/schedulers/marketDayScheduler.js
// 市场开休市状态日常入库 cron（TASK-129）：默认每日 01:30（MARKET_DAY_SYNC_CRON，多伦多时区），
// 早于价格同步。业务与 taskName/runKey（market-day-sync / daily:<日期>）由共享任务持有。
// 与价格采集解耦：所有市场休市、没有价格采集时同样写入各市场当地日期的状态。

const { createCronScheduler } = require('./cronScheduler');

const DEFAULT_MARKET_DAY_SYNC_CRON = '30 1 * * *';

const startMarketDayScheduler = createCronScheduler({
  envKey: 'MARKET_DAY_SYNC_CRON',
  defaultCron: DEFAULT_MARKET_DAY_SYNC_CRON,
  taskName: 'market-day-sync',
  run: () => require('@portomind/shared/tasks/marketDaySync')({ trigger: 'SCHEDULED' })
});

module.exports = { DEFAULT_MARKET_DAY_SYNC_CRON, startMarketDayScheduler };
