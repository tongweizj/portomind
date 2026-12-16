// cron-worker/src/schedulers/fxScheduler.js
// 参考汇率采集 cron（#130）：默认多伦多每日 04:11、12:12、20:13（FX_SYNC_CRONS，分号分隔）。
// 业务与 taskName/runKey（fx-rate-sync / daily:<日期>:<时段>）由共享任务持有。
// 旧变量 FX_SYNC_CRON（单次）不再读取，避免沿用旧 .env 时只跑一次。

const { createCronScheduler } = require('./cronScheduler');

const DEFAULT_FX_SYNC_CRONS = Object.freeze(['11 4 * * *', '12 12 * * *', '13 20 * * *']);
// 时点按多伦多当地定义，不随 SCHEDULER_TIMEZONE 变化。
const FX_SYNC_TIMEZONE = 'America/Toronto';

const startOne = createCronScheduler({
  envKey: 'FX_SYNC_CRONS',
  defaultCron: DEFAULT_FX_SYNC_CRONS[0],
  taskName: 'fx-rate-sync',
  run: () => require('@portomind/shared/tasks/fxDailySync')({ trigger: 'SCHEDULED' })
});

function startFxScheduler(options = {}) {
  const configured = options.cronExpression || process.env.FX_SYNC_CRONS;
  const expressions = configured ? configured.split(';').map(item => item.trim()).filter(Boolean) : DEFAULT_FX_SYNC_CRONS;
  const jobs = expressions.map(cronExpression => startOne({ ...options, cronExpression, timezone: FX_SYNC_TIMEZONE }));
  return { stop() { for (const job of jobs) job.stop(); } };
}

module.exports = { DEFAULT_FX_SYNC_CRONS, startFxScheduler };
