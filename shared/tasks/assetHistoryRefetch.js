// #142 全历史重抓执行器：领取待办 → 按分段抓取并按共享规则写入 → 逐段登记检查点。
// 只由 cron-worker 触发。重放安全：已写入的价格再次写入结果为 unchanged。

const os = require('node:os');
const HistoryRefetchJob = require('../models/historyRefetchJob');
const TaskRun = require('../models/taskRun');
const config = require('../config/historyRefetch');
const { OPS_TASK_CONFIG } = require('../config/opsTasks');
const { taskLogger } = require('../config/logger');
const { getAssetById } = require('../services/asset.service');
const { fetchHistory, resolveFetcher } = require('../services/priceFetch.service');
const { circuitRemainingMs } = require('../fetchers/providerGate');
const { MARKET_DATA_ERROR } = require('../fetchers/errors');
const { saveHistory } = require('../services/priceStorage.service');
const { startTrackedTask, findActiveRunByLockKey, isStaleRun } = require('../services/taskRunner');
const { sumCounts, serializeJob } = require('../services/historyRefetch.service');
const { evaluateHistoryCoverage } = require('../services/historyCoverage.service');
const { toStorageSymbol } = require('../utils/symbol');
const { JOB_STATUS, SEGMENT_STATUS } = require('../constants/historyRefetch.constants');

const TASK = OPS_TASK_CONFIG.assetRefetch;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

const TRANSIENT_DB_ERRORS = new Set([
  'MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoServerSelectionError',
  'MongooseServerSelectionError', 'MongoNotConnectedError', 'MongoPoolClearedError'
]);
// 驱动 7：写入已被对端关闭的连接时抛出未包装的套接字错误；行情源错误带 category，不在此列。
const DROPPED_SOCKET_CODES = new Set(['EPIPE', 'ECONNRESET']);
const isDroppedSocket = error => !error.category && DROPPED_SOCKET_CODES.has(error.code);
const isTransientDbError = error => TRANSIENT_DB_ERRORS.has(error.name) || isDroppedSocket(error) ||
  Boolean(error.hasErrorLabel?.('RetryableWriteError')) || /buffering timed out/.test(error.message);

// 先领排队任务，再领租约过期的任务：反复中断的任务不会一直排在其他资产之前。
async function claimNext({ owner, at, leaseMs }) {
  const claim = (filter, inc) => HistoryRefetchJob.findOneAndUpdate(
    filter,
    {
      $set: { status: 'RUNNING', leaseOwner: owner, leaseExpiresAt: new Date(at.getTime() + leaseMs) },
      $inc: { claimCount: 1, ...inc },
      $unset: { error: 1 }
    },
    { returnDocument: 'after', sort: { nextAttemptAt: 1, _id: 1 } }
  ).lean();
  return await claim({ status: 'QUEUED', nextAttemptAt: { $lte: at } })
    || claim({ status: 'RUNNING', leaseExpiresAt: { $lt: at } }, { interruptions: 1 });
}

// 检查点与终态只允许当前租约持有者写入。
async function updateOwned(job, owner, update) {
  const result = await HistoryRefetchJob.updateOne({ _id: job._id, leaseOwner: owner, status: 'RUNNING' }, update);
  if (result.matchedCount !== 1) throw Object.assign(new Error('History refetch lease lost'), { code: 'LEASE_LOST' });
}

const releaseUpdate = set => ({
  $set: set,
  $unset: { leaseOwner: 1, leaseExpiresAt: 1, ...(set.status === JOB_STATUS.QUEUED ? { pendingFull: 1 } : { activeKey: 1 }) }
});
const release = (job, owner, set) => updateOwned(job, owner, releaseUpdate(set));

// 执行完毕：期间收到过全历史请求则按其计划重新排队，否则记终态。
async function finish(job, owner, set, at) {
  const owned = { _id: job._id, leaseOwner: owner, status: JOB_STATUS.RUNNING };
  const done = await HistoryRefetchJob.updateOne({ ...owned, pendingFull: null }, releaseUpdate(set));
  if (done.matchedCount === 1) return;
  const { pendingFull } = await HistoryRefetchJob.findOne(owned).lean() || {};
  await release(job, owner, pendingFull
    ? { ...pendingFull, status: JOB_STATUS.QUEUED, partial: false, nextAttemptAt: set.nextAttemptAt || at }
    : set);
}

// 租约过期即上一执行者已中断：结束它遗留的 TaskRun，释放资产锁。
async function closeInterruptedRuns(job, lockKey, endedAt) {
  await TaskRun.updateMany(
    { taskName: TASK.taskName, lockKey, status: 'RUNNING' },
    {
      $set: {
        status: 'FAILED', endedAt, failureCount: 1,
        failures: [{ item: job.symbol, category: 'INTERRUPTED', message: 'Worker 中断，任务由后续执行继续' }]
      },
      $unset: { lockKey: 1 }
    }
  );
}

const circuitError = provider => ({
  category: MARKET_DATA_ERROR.CIRCUIT_OPEN, provider, retryable: true,
  message: `${provider} 熔断中，未完成分段稍后继续`
});

// 返回熔断中的数据源名（该分段保持待办，不计尝试次数）；否则返回 undefined。
async function processSegment(job, index, asset, context) {
  const segment = job.segments[index];
  const path = `segments.${index}`;
  let { attempts } = segment;
  for (;;) {
    try {
      // 起止取两端时刻，记录再按来源日期裁回本分段，避免时区造成的边界偏移。
      const records = (await context.fetchHistory(
        asset,
        new Date(`${segment.from}T00:00:00.000Z`),
        new Date(`${segment.to}T23:59:59.000Z`)
      )).filter((record) => {
        const day = record.timestamp.toISOString().slice(0, 10);
        return day >= segment.from && day <= segment.to;
      }).map(record => ({ ...record, name: asset.name }));
      const write = await context.saveHistory(records, {
        assetCurrency: asset.currency, trigger: 'HISTORY_REFETCH', runKey: context.runKey, now: context.now()
      });
      Object.assign(segment, {
        status: records.length ? 'DONE' : 'NO_DATA', attempts: attempts + 1, returned: records.length, ...write
      });
      segment.error = undefined;
      break;
    } catch (error) {
      // 熔断（含正是这次失败触发的熔断）说明数据源整体不可用，与本分段无关。
      if (error.category === MARKET_DATA_ERROR.CIRCUIT_OPEN || circuitRemainingMs(error.provider) > 0) {
        return error.provider;
      }
      attempts += 1;
      const transient = isTransientDbError(error);
      const failure = {
        category: error.category || (transient ? 'DATABASE' : 'INTERNAL'), provider: error.provider,
        retryable: transient || Boolean(error.retryable), message: error.message
      };
      taskLogger.warn('HISTORY_REFETCH_SEGMENT_FAILED', {
        jobId: String(job._id), symbol: job.symbol, from: segment.from, to: segment.to, attempts, ...failure
      });
      const giveUp = !failure.retryable || attempts >= config.MAX_SEGMENT_ATTEMPTS;
      Object.assign(segment, { status: giveUp ? 'FAILED' : 'PENDING', attempts, error: failure });
      if (giveUp) break;
      await updateOwned(job, context.owner, { $set: { [path]: segment } });
      const backoff = config.SEGMENT_BACKOFF_MS;
      await context.sleep(backoff[Math.min(attempts, backoff.length) - 1]);
    }
  }
  await updateOwned(job, context.owner, { $set: { [path]: segment, interruptions: 0 } });
  return undefined;
}

/**
 * 因熔断放回队列。已向数据源发过请求的任务排在同源等待者之后，
 * 冷却结束的试探不会总落在同一资产上。
 */
function circuitRequeue(provider, context, { attempted }) {
  const wait = circuitRemainingMs(provider);
  const delayMs = attempted ? wait + config.LOCK_DEFER_MS : wait || config.LOCK_DEFER_MS;
  return {
    status: JOB_STATUS.QUEUED,
    nextAttemptAt: new Date(context.now().getTime() + delayMs),
    error: circuitError(provider)
  };
}

// 连续中断达到上限：未完成分段记为失败区间，之后可经重试重新排队。
async function abandon(job, owner, at) {
  const error = {
    category: 'ATTEMPTS_EXHAUSTED', retryable: false,
    message: `执行连续中断 ${job.interruptions} 次，已停止自动重试`
  };
  const segments = job.segments.map(segment => (
    segment.status === 'PENDING' ? { ...segment, status: 'FAILED', error } : segment
  ));
  taskLogger.error('HISTORY_REFETCH_ABANDONED', { jobId: String(job._id), symbol: job.symbol });
  await release(job, owner, { status: 'FAILED', error, segments, finishedAt: at });
}

async function execute(job, asset, context, reportProgress) {
  const total = job.segments.length;
  let completed = job.segments.filter(segment => segment.status !== 'PENDING').length;
  await reportProgress(completed, total);
  for (let index = 0; index < total; index += 1) {
    if (job.segments[index].status !== 'PENDING') continue;
    const blocked = await processSegment(job, index, asset, context);
    if (blocked) {
      await finish(job, context.owner, circuitRequeue(blocked, context, { attempted: true }), context.now());
      return {
        deferred: true,
        totalCount: total,
        successCount: job.segments.filter(segment => segment.status === 'DONE' || segment.status === 'NO_DATA').length,
        failureCount: 1,
        failures: [{ ...circuitError(blocked), item: job.symbol }],
        result: { jobId: String(job._id), assetId: job.assetId, symbol: job.symbol, market: job.market,
          from: job.from, to: job.to, counts: sumCounts(job.segments) }
      };
    }
    completed += 1;
    await reportProgress(completed, total);
  }

  const failed = job.segments.filter(segment => segment.status === 'FAILED');
  const failedRanges = failed.map(({ from, to }) => ({ from, to }));
  const coverage = await evaluateHistoryCoverage({
    asset, from: job.from, to: job.to, startVerified: job.startVerified, failedRanges, now: context.now()
  });
  const status = !failed.length ? 'SUCCEEDED' : failed.length === total ? 'FAILED' : 'PARTIAL';
  await finish(job, context.owner, { status, coverage, finishedAt: context.now() }, context.now());

  return {
    totalCount: total,
    successCount: total - failed.length,
    failureCount: failed.length,
    failures: failed.map(segment => ({
      ...segment.error, item: job.symbol, message: `${segment.from}..${segment.to}: ${segment.error?.message}`
    })),
    result: {
      jobId: String(job._id), assetId: job.assetId, symbol: job.symbol, market: job.market,
      from: job.from, to: job.to, startVerified: job.startVerified,
      counts: sumCounts(job.segments), failureRanges: failedRanges, coverage
    }
  };
}

/**
 * 领取并执行一个待办。队列为空返回 null；否则返回该任务的最新状态
 * （资产锁被占用时仍为 QUEUED，稍后重试）。
 * options 仅供测试替换：fetchHistory / saveHistory / now / sleep / leaseMs / owner。
 */
async function runNextHistoryRefetch(options = {}) {
  const context = {
    fetchHistory: options.fetchHistory || fetchHistory,
    saveHistory: options.saveHistory || saveHistory,
    now: options.now || (() => new Date()),
    sleep: options.sleep || delay,
    owner: options.owner || `${os.hostname()}:${process.pid}`
  };
  const leaseMs = options.leaseMs || config.LEASE_MS;
  await HistoryRefetchJob.init();
  const job = await claimNext({ owner: context.owner, at: context.now(), leaseMs });
  if (!job) return null;

  const snapshot = async () => serializeJob(await HistoryRefetchJob.findById(job._id).lean());
  const defer = async () => {
    await release(job, context.owner, {
      status: 'QUEUED', nextAttemptAt: new Date(context.now().getTime() + config.LOCK_DEFER_MS)
    });
    return snapshot();
  };

  const lockKey = `${TASK.lockKeyPrefix}${job.assetId}`;
  await closeInterruptedRuns(job, lockKey, context.now());
  if (job.interruptions >= config.MAX_INTERRUPTIONS) {
    await abandon(job, context.owner, context.now());
    return snapshot();
  }

  const asset = await getAssetById(job.assetId);
  const changed = asset
    && (asset.market !== job.market || toStorageSymbol(asset.symbol, asset.market) !== job.symbol);
  // 批量任务只覆盖启用资产；手工与自动任务不看启用状态。
  const inactive = job.origin === 'BATCH' && asset?.active === false;
  if (!asset || changed || inactive) {
    let error = { category: 'ASSET_NOT_FOUND', message: '资产已删除' };
    if (changed) error = { category: 'ASSET_CHANGED', message: '资产代码或市场已变更，请重新提交' };
    else if (inactive) error = { category: 'ASSET_INACTIVE', message: '资产已停用' };
    await release(job, context.owner, { status: 'FAILED', error, finishedAt: context.now() });
    return snapshot();
  }

  const holder = await findActiveRunByLockKey(lockKey);
  if (holder && !isStaleRun(holder, TASK.staleAfterMs)) return defer();

  // 数据源已在熔断中：直接放回队列，不产生运行记录。
  const { provider } = resolveFetcher(asset);
  if (circuitRemainingMs(provider) > 0 && job.segments.some(segment => segment.status === 'PENDING')) {
    await release(job, context.owner, circuitRequeue(provider, context, { attempted: false }));
    return snapshot();
  }

  context.runKey = `full:${job._id}:${job.claimCount}`;
  let reportRun = async () => {};
  let progress = [0, job.segments.length];
  const reportProgress = async (...value) => {
    progress = value;
    await reportRun(...value);
  };
  // 长分段期间续租并刷新 TaskRun 心跳。
  const heartbeat = setInterval(() => {
    HistoryRefetchJob.updateOne(
      { _id: job._id, leaseOwner: context.owner },
      { $set: { leaseExpiresAt: new Date(context.now().getTime() + leaseMs) } }
    ).then(() => reportRun(...progress))
      .catch(error => taskLogger.warn('HISTORY_REFETCH_HEARTBEAT_FAILED', { message: error.message }));
  }, Math.max(Math.floor(leaseMs / 3), 100));

  try {
    const handle = await startTrackedTask({
      taskName: TASK.taskName,
      runKey: context.runKey,
      trigger: job.origin === 'AUTO' ? 'SCHEDULED' : 'MANUAL',
      lockKey,
      staleAfterMs: TASK.staleAfterMs,
      resolveStatus: (result) => {
        if (result.deferred) return 'PARTIAL';
        return result.totalCount > 0 && result.successCount === 0 ? 'FAILED' : null;
      },
      execute: async ({ runId, reportProgress: report }) => {
        reportRun = report;
        await updateOwned(job, context.owner, { $set: { runId } });
        return execute(job, asset, context, reportProgress);
      }
    });
    if (!handle.ok) return await defer();
    await handle.promise;
  } finally {
    clearInterval(heartbeat);
  }
  return snapshot();
}

module.exports = { runNextHistoryRefetch };
