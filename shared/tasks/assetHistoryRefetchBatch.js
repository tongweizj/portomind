// #144 批量重抓编排：按固定名单分批入队单资产任务，并把任务结果汇总回批量 TaskRun。
// 只由 cron-worker 触发，全部状态在库内，重启后从原处继续。
const HistoryRefetchJob = require('../models/historyRefetchJob');
const TaskRun = require('../models/taskRun');
const config = require('../config/historyRefetch');
const { OPS_TASK_CONFIG } = require('../config/opsTasks');
const { taskLogger } = require('../config/logger');
const { getAssetById } = require('../services/asset.service');
const {
  enqueueHistoryRefetch, retryFailedHistoryRefetch, sumCounts
} = require('../services/historyRefetch.service');
const { runNextHistoryRefetch } = require('./assetHistoryRefetch');
const { resolveFetcher } = require('../services/priceFetch.service');
const { circuitRemainingMs } = require('../fetchers/providerGate');
const { JOB_STATUS, SEGMENT_STATUS, BATCH_ITEM_STATUS: ITEM } = require('../constants/historyRefetch.constants');

const TASK = OPS_TASK_CONFIG.assetRefetchBatch;
const OPEN = new Set([ITEM.PENDING, ITEM.RUNNING]);
const SKIP_CATEGORIES = Object.freeze({ ASSET_NOT_FOUND: 'ASSET_DELETED', ASSET_INACTIVE: 'ASSET_INACTIVE' });

const skipped = (item, reason, message) => ({ ...item, status: ITEM.SKIPPED, reason, message });

/** 已结束任务 → 批次逐资产结果；任务仍活动时返回 null。 */
function outcomeOf(item, job) {
  if (!job) return { ...item, status: ITEM.FAILED, reason: 'JOB_NOT_FOUND', message: '单资产任务记录不存在' };
  if (job.status === JOB_STATUS.QUEUED || job.status === JOB_STATUS.RUNNING) return null;
  const range = { runId: job.runId, from: job.from, to: job.to };
  const category = job.error?.category;
  if (SKIP_CATEGORIES[category]) return skipped({ ...item, ...range }, SKIP_CATEGORIES[category], job.error.message);
  const failed = job.segments.find(segment => segment.status === SEGMENT_STATUS.FAILED);
  const counts = sumCounts(job.segments);
  const written = `新增 ${counts.inserted}，修改 ${counts.updated}，未变 ${counts.unchanged}，保留旧价 ${counts.retained}`;
  if (job.status === JOB_STATUS.SUCCEEDED) return { ...item, ...range, status: ITEM.SUCCEEDED, message: written };
  return {
    ...item,
    ...range,
    status: job.status === JOB_STATUS.PARTIAL ? ITEM.PARTIAL : ITEM.FAILED,
    reason: category || failed?.error?.category || 'INTERNAL',
    message: job.error?.message || `${failed?.from}..${failed?.to}: ${failed?.error?.message}`
  };
}

/** 重试项只重做原任务的失败区间；原任务没有可重做的区间时另提交一次。 */
async function submitItem(item, operator, now) {
  if (item.previousJobId) {
    try {
      return await retryFailedHistoryRefetch(item.previousJobId, { now });
    } catch (error) {
      if (!['NOTHING_TO_RETRY', 'JOB_NOT_FOUND'].includes(error.code)) throw error;
    }
  }
  return enqueueHistoryRefetch({ assetId: item.assetId, origin: 'BATCH', operator, now });
}

async function startItem(item, operator, now) {
  try {
    const asset = await getAssetById(item.assetId);
    if (!asset) return skipped(item, 'ASSET_DELETED', '资产已删除');
    if (asset.active === false) return skipped(item, 'ASSET_INACTIVE', '资产已停用');
    const { job } = await submitItem(item, operator, now);
    return { ...item, status: ITEM.RUNNING, jobId: job.jobId };
  } catch (error) {
    taskLogger.warn('HISTORY_REFETCH_BATCH_ITEM_FAILED', { symbol: item.symbol, message: error.message });
    return { ...item, status: ITEM.FAILED, reason: error.code || 'INTERNAL', message: error.message };
  }
}

const isBlocked = item => circuitRemainingMs(resolveFetcher(item).provider) > 0;

async function advanceRun(run, now) {
  const items = [...run.result.assets];
  const save = index => TaskRun.updateOne(
    { _id: run._id, status: 'RUNNING' },
    { $set: { [`result.assets.${index}`]: items[index] } }
  );

  const jobIds = items.filter(item => item.status === ITEM.RUNNING).map(item => item.jobId);
  const jobs = new Map((await HistoryRefetchJob.find({ _id: { $in: jobIds } }).lean())
    .map(job => [String(job._id), job]));
  let inFlight = 0;
  for (const [index, item] of items.entries()) {
    if (item.status !== ITEM.RUNNING) continue;
    const outcome = outcomeOf(item, jobs.get(item.jobId));
    if (!outcome) {
      // 等待熔断数据源的任务不占名额，其他数据源的资产照常入队。
      if (!isBlocked(item)) inFlight += 1;
      continue;
    }
    items[index] = outcome;
    await save(index);
  }

  for (const [index, item] of items.entries()) {
    if (inFlight >= config.BATCH_WINDOW) break;
    if (item.status !== ITEM.PENDING || isBlocked(item)) continue;
    items[index] = await startItem(item, run.result.requestedBy, now);
    // 逐项落库：中断后重做同一项会复用仍在活动的任务。
    await save(index);
    if (items[index].status === ITEM.RUNNING) inFlight += 1;
  }

  const done = items.filter(item => !OPEN.has(item.status));
  const successCount = done.filter(item => item.status === ITEM.SUCCEEDED).length;
  const set = {
    successCount,
    failureCount: done.length - successCount,
    progress: { completed: done.length, total: items.length, updatedAt: now }
  };
  const update = { $set: set };
  if (done.length === items.length) {
    let status = 'PARTIAL';
    if (successCount === items.length) status = 'SUCCEEDED';
    else if (items.every(item => item.status === ITEM.FAILED)) status = 'FAILED';
    Object.assign(set, {
      status,
      endedAt: now,
      durationMs: Math.max(now.getTime() - run.startedAt.getTime(), 0),
      failures: items.filter(item => item.status === ITEM.FAILED || item.status === ITEM.PARTIAL)
        .map(item => ({ item: item.symbol, category: item.reason, message: item.message }))
    });
    update.$unset = { lockKey: 1 };
  }
  await TaskRun.updateOne({ _id: run._id, status: 'RUNNING' }, update);
}

async function advanceHistoryRefetchBatches({ now = new Date() } = {}) {
  const runs = await TaskRun.find({ taskName: TASK.taskName, status: 'RUNNING' }).lean();
  for (const run of runs) {
    try {
      await advanceRun(run, now);
    } catch (error) {
      // 批次汇总出错不阻塞单资产任务的执行。
      taskLogger.error('HISTORY_REFETCH_BATCH_ADVANCE_FAILED', { runId: String(run._id), message: error.message });
    }
  }
}

/**
 * 推进批次并领取执行单资产任务，直到没有可领取的任务。
 * options 除 shouldContinue 外同 runNextHistoryRefetch。
 */
async function drainHistoryRefetchQueue({ shouldContinue = () => true, ...options } = {}) {
  const now = options.now || (() => new Date());
  while (shouldContinue()) {
    await advanceHistoryRefetchBatches({ now: now() });
    if (!await runNextHistoryRefetch(options)) break;
  }
}

module.exports = { advanceHistoryRefetchBatches, drainHistoryRefetchQueue };
