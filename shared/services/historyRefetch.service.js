// #142 全历史重抓的提交与查询接口（server、cron-worker 与后续自动 / 批量入口共用）。
// 执行见 tasks/assetHistoryRefetch。
const dayjs = require('dayjs');
const mongoose = require('mongoose');
const HistoryRefetchJob = require('../models/historyRefetchJob');
const Asset = require('../models/asset');
const config = require('../config/historyRefetch');
const { normalizeSymbol, baseSymbol, toStorageSymbol } = require('../utils/symbol');
const { getAssetById } = require('./asset.service');
const { isMarketOpenOn, lastOpenDayBefore, marketTimezone } = require('./marketDay.service');
const { marketLocalDate } = require('./priceCoverage.service');
const { resolveFetcher } = require('./priceFetch.service');
const { evaluateHistoryCoverage } = require('./historyCoverage.service');
const { taskLogger } = require('../config/logger');
const { JOB_STATUS, SEGMENT_STATUS } = require('../constants/historyRefetch.constants');
const { serviceError: refetchError } = require('../utils/serviceError');

const isActive = status => status === JOB_STATUS.QUEUED || status === JOB_STATUS.RUNNING;

/** 已结束且还有事可重做：有失败分段，或分段做完但收尾反复失败。 */
const isRetryable = job => !isActive(job.status) && (job.error?.category === 'ATTEMPTS_EXHAUSTED' ||
  (job.segments || []).some(segment => segment.status === SEGMENT_STATUS.FAILED));

/** 已可取得收盘价 / 单位净值的最近业务日（市场当地）。 */
function latestPublishedDay(market, now = new Date()) {
  const tz = marketTimezone(market);
  const local = dayjs(now).tz(tz);
  const today = local.format('YYYY-MM-DD');
  const threshold = config.PUBLISH_MINUTE[market] ?? config.PUBLISH_MINUTE.US;
  if (isMarketOpenOn(market, today) && local.hour() * 60 + local.minute() >= threshold) return today;
  return lastOpenDayBefore(market, today, tz);
}

/** 把 [from, to] 按自然年切成宽分段。 */
function planSegments(from, to, years) {
  const segments = [];
  let start = from;
  while (start <= to) {
    const lastYear = Number(start.slice(0, 4)) + years - 1;
    const end = `${lastYear}-12-31` < to ? `${lastYear}-12-31` : to;
    segments.push({ from: start, to: end });
    start = `${lastYear + 1}-01-01`;
  }
  return segments;
}

function planHistory(asset, now) {
  let to;
  let launchDay = null;
  try {
    to = latestPublishedDay(asset.market, now);
    if (asset.launchDate) launchDay = marketLocalDate(asset.launchDate, asset.market);
  } catch {
    throw refetchError(`Unsupported market: ${asset.market}`, 400, 'UNSUPPORTED_MARKET');
  }
  const from = launchDay || config.EARLIEST_DAY[asset.market] || config.EARLIEST_DAY.DEFAULT;
  if (from > to) throw refetchError('资产上市日期晚于最近可取价日', 400, 'RANGE_BEFORE_LAUNCH');
  const { provider, requestedSymbol } = resolveFetcher(asset);
  return {
    symbol: requestedSymbol,
    from,
    to,
    startVerified: Boolean(launchDay),
    segments: planSegments(from, to, config.SEGMENT_YEARS[provider] || 1)
  };
}

function sumCounts(segments) {
  const counts = { returned: 0, inserted: 0, updated: 0, unchanged: 0, retained: 0, reasons: {} };
  for (const segment of segments) {
    for (const key of ['returned', 'inserted', 'updated', 'unchanged', 'retained']) counts[key] += segment[key] || 0;
    for (const [reason, count] of Object.entries(segment.reasons || {})) {
      counts.reasons[reason] = (counts.reasons[reason] || 0) + count;
    }
  }
  return counts;
}

function serializeJob(job) {
  if (!job) return null;
  const segments = job.segments || [];
  return {
    jobId: String(job._id),
    assetId: job.assetId,
    symbol: job.symbol,
    market: job.market,
    origin: job.origin,
    status: job.status,
    from: job.from,
    to: job.to,
    startVerified: job.startVerified,
    progress: { completed: segments.filter(s => s.status !== SEGMENT_STATUS.PENDING).length, total: segments.length },
    counts: sumCounts(segments),
    failedRanges: segments.filter(s => s.status === SEGMENT_STATUS.FAILED)
      .map(s => ({ from: s.from, to: s.to, category: s.error?.category, message: s.error?.message })),
    error: job.error ?? null,
    coverage: job.coverage ?? null,
    retryable: isRetryable(job),
    runId: job.runId ?? null,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt ?? null
  };
}

const findActive = assetId => HistoryRefetchJob.findOne({ activeKey: assetId }).lean();

// 全历史请求遇到分段不全的活动任务：排队中的直接换成完整计划，执行中的记下、本轮结束后再跑。
// 状态在读与写之间变化时返回 null。
function requireFullRefetch(job, plan, requester, now) {
  const queued = job.status === JOB_STATUS.QUEUED;
  const set = queued
    ? { ...plan, ...requester, partial: false, nextAttemptAt: now }
    : { pendingFull: { ...plan, ...requester } };
  return HistoryRefetchJob.findOneAndUpdate(
    { _id: job._id, status: job.status }, { $set: set }, { returnDocument: 'after' }
  ).lean();
}

/**
 * 提交一次全历史重抓。该资产已有活动任务时返回它（created: false）。
 * origin: MANUAL | AUTO | BATCH。启用与停用资产均可。
 * intentKey（#143）：同一意图至多建一个任务，任务结束后重复提交仍返回它。
 * adjustPlan：在默认的全历史计划上收窄分段。
 */
async function enqueueHistoryRefetch({
  assetId, origin = 'MANUAL', operator, intentKey, adjustPlan, now = new Date()
}) {
  const asset = mongoose.isValidObjectId(assetId) ? await getAssetById(assetId) : null;
  if (!asset) throw refetchError('Asset not found', 404, 'ASSET_NOT_FOUND');
  const id = String(asset._id);
  await HistoryRefetchJob.init();

  const requester = {
    origin,
    ...(operator ? { requestedBy: { id: operator.id, username: operator.username } } : {})
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const prior = intentKey && await HistoryRefetchJob.findOne({ intentKey }).lean();
    if (prior) return { created: false, job: serializeJob(prior) };
    const active = await findActive(id);
    if (active) {
      if (adjustPlan || !active.partial) return { created: false, job: serializeJob(active) };
      const upgraded = await requireFullRefetch(active, planHistory(asset, now), requester, now);
      if (upgraded) return { created: false, job: serializeJob(upgraded) };
      continue;
    }
    const plan = planHistory(asset, now);
    try {
      const job = await HistoryRefetchJob.create({
        assetId: id,
        activeKey: id,
        market: asset.market,
        ...requester,
        intentKey,
        nextAttemptAt: now,
        partial: Boolean(adjustPlan),
        ...(adjustPlan ? await adjustPlan(plan) : plan)
      });
      return { created: true, job: serializeJob(job) };
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
  }
  throw refetchError('任务状态频繁变化，请稍后重试', 409, 'TASK_ALREADY_RUNNING');
}

// 已结束任务的覆盖结果按库内现状（价格、差异、开休市记录）重新评估，不回写任务：
// 任务内保留结束当时的结果。评估失败时返回该结果。
async function presentJob(job, now = new Date()) {
  const view = serializeJob(job);
  if (!view?.coverage || !job.finishedAt || job.activeKey) return view;
  try {
    const asset = await getAssetById(job.assetId);
    if (asset) {
      view.coverage = await evaluateHistoryCoverage({
        asset, from: job.from, to: job.to, startVerified: job.startVerified, now,
        failedRanges: view.failedRanges
      });
    }
  } catch (error) {
    taskLogger.warn('HISTORY_COVERAGE_REEVALUATE_FAILED', { jobId: view.jobId, message: error.message });
  }
  return view;
}

async function getHistoryRefetchJob(jobId) {
  if (!mongoose.isValidObjectId(jobId)) return null;
  return presentJob(await HistoryRefetchJob.findById(jobId).lean());
}

/** 页面刷新后按资产重新定位：活动任务优先，否则最近一次。 */
async function findHistoryRefetchJobByAsset(assetId) {
  const id = String(assetId);
  return presentJob(await findActive(id)
    || await HistoryRefetchJob.findOne({ assetId: id }).sort({ createdAt: -1, _id: -1 }).lean());
}

/** 重新排队同一任务，只重做失败分段。资产已有其他活动任务时返回那一个。 */
async function retryFailedHistoryRefetch(jobId, { now = new Date() } = {}) {
  const job = mongoose.isValidObjectId(jobId) ? await HistoryRefetchJob.findById(jobId) : null;
  if (!job) throw refetchError('History refetch job not found', 404, 'JOB_NOT_FOUND');
  if (job.activeKey) return { created: false, job: serializeJob(job) };
  if (!isRetryable(job)) throw refetchError('该任务没有失败区间', 409, 'NOTHING_TO_RETRY');
  for (const segment of job.segments.filter(item => item.status === SEGMENT_STATUS.FAILED)) {
    Object.assign(segment, { status: SEGMENT_STATUS.PENDING, attempts: 0, error: undefined });
  }
  // 暂存的全历史请求未及执行时，重试直接按完整计划做。
  if (job.pendingFull) job.set({ ...job.pendingFull, partial: false, pendingFull: undefined });
  else job.partial = job.segments.some(segment => segment.status !== SEGMENT_STATUS.PENDING);
  Object.assign(job, {
    status: JOB_STATUS.QUEUED, activeKey: job.assetId, nextAttemptAt: now, interruptions: 0,
    error: undefined, finishedAt: undefined
  });
  try {
    await job.save();
  } catch (error) {
    if (error.code !== 11000) throw error;
    return { created: false, job: serializeJob(await findActive(job.assetId)) };
  }
  return { created: true, job: serializeJob(job) };
}

/** 历史页只持有价格代码：按存储代码定位资产，找不到返回 null。 */
async function findAssetBySymbol(symbol) {
  const storage = normalizeSymbol(symbol);
  const assets = await Asset.find({ symbol: { $in: [storage, baseSymbol(storage)] } }).lean();
  return assets.find(asset => toStorageSymbol(asset.symbol, asset.market) === storage) || null;
}

module.exports = {
  findAssetBySymbol,
  latestPublishedDay,
  planSegments,
  sumCounts,
  serializeJob,
  enqueueHistoryRefetch,
  getHistoryRefetchJob,
  findHistoryRefetchJobByAsset,
  retryFailedHistoryRefetch
};
