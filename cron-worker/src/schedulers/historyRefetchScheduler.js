// 全历史重抓待办领取（#142）：周期性把队列执行到空。待办、分段检查点与
// taskName/runKey（asset-history-refetch / full:<jobId>:<次数>）由共享层持有。

const { createCronScheduler } = require('./cronScheduler');

const DEFAULT_HISTORY_REFETCH_CRON = '*/20 * * * * *';

let draining = false;

async function drainQueue() {
  if (process.env.HISTORY_REFETCH_ENABLED === 'false' || draining) return;
  draining = true;
  try {
    const { runNextHistoryRefetch } = require('@portomind/shared/tasks/assetHistoryRefetch');
    // 先把中断或由 CLI 写入的导入意图换成待办（#143）。
    await require('@portomind/shared/services/historyImport.service').settlePendingHistoryImports();
    // 每轮重新检查开关，停用后不再领取下一个。
    while (process.env.HISTORY_REFETCH_ENABLED !== 'false' && await runNextHistoryRefetch()) { /* 继续领取 */ }
  } finally {
    draining = false;
  }
}

const startHistoryRefetchScheduler = createCronScheduler({
  envKey: 'HISTORY_REFETCH_CRON',
  defaultCron: DEFAULT_HISTORY_REFETCH_CRON,
  taskName: 'history-refetch',
  run: drainQueue
});

module.exports = { DEFAULT_HISTORY_REFETCH_CRON, startHistoryRefetchScheduler };
