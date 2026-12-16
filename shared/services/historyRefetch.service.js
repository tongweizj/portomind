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

function refetchError(message, status, code) {
  return Object.assign(new Error(message), { status, statusCode: status, code });
}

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
    progress: { completed: segments.filter(s => s.status !== 'PENDING').length, total: segments.length },
    counts: sumCounts(segments),
    failedRanges: segments.filter(s => s.status === 'FAILED')
      .map(s => ({ from: s.from, to: s.to, category: s.error?.category, message: s.error?.message })),
    error: job.error ?? null,
    coverage: job.coverage ?? null,
    runId: job.runId ?? null,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt ?? null
  };
}

const findActive = assetId => HistoryRefetchJob.findOne({ activeKey: assetId }).lean();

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

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const prior = intentKey && await HistoryRefetchJob.findOne({ intentKey }).lean();
    const existing = prior || await findActive(id);
    if (existing) return { created: false, job: serializeJob(existing) };
    const plan = planHistory(asset, now);
    try {
      const job = await HistoryRefetchJob.create({
        assetId: id,
        activeKey: id,
        market: asset.market,
        origin,
        requestedBy: operator ? { id: operator.id, username: operator.username } : undefined,
        intentKey,
        nextAttemptAt: now,
        ...(adjustPlan ? await adjustPlan(plan) : plan)
      });
      return { created: true, job: serializeJob(job) };
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
  }
  return { created: false, job: serializeJob(await findActive(id)) };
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
  const failed = job.segments.filter(segment => segment.status === 'FAILED');
  if (!failed.length) throw refetchError('该任务没有失败区间', 409, 'NOTHING_TO_RETRY');
  for (const segment of failed) Object.assign(segment, { status: 'PENDING', attempts: 0, error: undefined });
  Object.assign(job, {
    status: 'QUEUED', activeKey: job.assetId, nextAttemptAt: now, interruptions: 0,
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
