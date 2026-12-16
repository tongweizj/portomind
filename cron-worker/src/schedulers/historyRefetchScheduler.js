// 全历史重抓待办领取（#142）：周期性把队列执行到空。待办、分段检查点与
// taskName/runKey（asset-history-refetch / full:<jobId>:<次数>）由共享层持有。
// #144 批量重抓的分批入队与结果汇总也在同一轮完成。

const { createCronScheduler } = require('./cronScheduler');

const DEFAULT_HISTORY_REFETCH_CRON = '*/20 * * * * *';

let draining = false;

async function drainQueue() {
  if (process.env.HISTORY_REFETCH_ENABLED === 'false' || draining) return;
  draining = true;
  try {
    const { drainHistoryRefetchQueue } = require('@portomind/shared/tasks/assetHistoryRefetchBatch');
    // 先把中断或由 CLI 写入的导入意图换成待办（#143）。
    await require('@portomind/shared/services/historyImport.service').settlePendingHistoryImports();
    // 每轮重新检查开关，停用后不再入队或领取下一个。
    await drainHistoryRefetchQueue({ shouldContinue: () => process.env.HISTORY_REFETCH_ENABLED !== 'false' });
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
