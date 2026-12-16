// #143 资产生命周期的历史导入意图。意图与资产写入同一次落库（Asset.historyImport），在这里换成
// 全历史重抓待办（origin: AUTO）。server 保存后立即调用一次；cron-worker 领取前再扫一遍，补上中断的登记。
//   firstKey   新增资产欠一次首次导入；停用资产保留到首次启用。
//   launchKey  上市 / 成立日期补齐或更正后待重新评估。
const Asset = require('../models/asset');
const HistoryRefetchJob = require('../models/historyRefetchJob');
const config = require('../config/historyRefetch');
const { taskLogger } = require('../config/logger');
const { enqueueHistoryRefetch, planSegments } = require('./historyRefetch.service');
const { countAssetCoverage, groupMissingRanges, marketLocalDate } = require('./priceCoverage.service');
const { resolveFetcher } = require('./priceFetch.service');
const { historyCalendar } = require('./historyCoverage.service');

// 仅当意图仍是本次处理的那一个时清除，期间的新写入保留到下一轮。
const clear = (asset, field, key) => Asset.updateOne(
  { _id: asset._id, [`historyImport.${field}`]: key },
  { $unset: { [`historyImport.${field}`]: 1 } }
);

/**
 * 重新评估的抓取范围：首个有价日之前的缺口，加上之后经日历确认开市却无价的日期（待核对的不抓）；
 * 上次的失败区间原样带过来供重试。
 */
async function planNewGap(plan, asset, previous) {
  const { expected, confirmed } = await historyCalendar(asset.market, plan.from, plan.to);
  const { matchedDates, missingDates } = await countAssetCoverage(asset, plan.from, plan.to, {
    expectedTradingDates: () => expected
  });
  const failed = previous.segments.filter(old => old.status === 'FAILED' && old.to >= plan.from);
  const gap = missingDates.filter(day =>
    (!matchedDates.length || day < matchedDates[0] || confirmed.has(day)) &&
    !failed.some(old => day >= old.from && day <= old.to));
  const years = config.SEGMENT_YEARS[resolveFetcher(asset).provider] || 1;
  // 相隔一周以内的缺口合并为一次请求（跨周末与短假期）。
  const segments = groupMissingRanges(gap, 7).flatMap(range => planSegments(range.from, range.to, years));
  return { ...plan, segments: [...failed, ...segments] };
}

async function enqueueFirstImport(asset, { firstKey, launchKey }, now) {
  const { created, job } = await enqueueHistoryRefetch({
    assetId: asset._id, origin: 'AUTO', intentKey: firstKey, now
  });
  await clear(asset, 'firstKey', firstKey);
  // 新建的任务已按当前日期规划；沿用的旧任务未必，留给下一轮重新评估。
  if (created && launchKey) await clear(asset, 'launchKey', launchKey);
  return job;
}

async function reevaluate(asset, launchKey, now) {
  const previous = await HistoryRefetchJob.findOne({ assetId: String(asset._id) })
    .sort({ createdAt: -1, _id: -1 }).lean();
  // 从未导入过的存量资产不因补日期而自动导入。
  const covered = previous && asset.launchDate && previous.startVerified &&
    previous.from === marketLocalDate(asset.launchDate, asset.market);
  if (!previous || !asset.launchDate || covered) {
    await clear(asset, 'launchKey', launchKey);
    return null;
  }
  const { job } = await enqueueHistoryRefetch({
    assetId: asset._id, origin: 'AUTO', intentKey: launchKey, now,
    adjustPlan: plan => planNewGap(plan, asset, previous)
  });
  // 返回的是另一个进行中的任务时保留意图，等它结束后再评估。
  if (await HistoryRefetchJob.exists({ intentKey: launchKey })) await clear(asset, 'launchKey', launchKey);
  return job;
}

/**
 * 处理一个资产的待办意图。无事可做返回 null；否则返回 { state: 'QUEUED', jobId }，
 * 或登记失败时 { state: 'PENDING' }（意图保留，由 Worker 重试），不抛错。
 */
async function settleHistoryImport(asset, { now = new Date() } = {}) {
  const { firstKey, launchKey } = asset?.historyImport || {};
  if (asset?.active !== true || !(firstKey || launchKey)) return null;
  try {
    const job = firstKey
      ? await enqueueFirstImport(asset, { firstKey, launchKey }, now)
      : await reevaluate(asset, launchKey, now);
    return job && { state: 'QUEUED', jobId: job.jobId };
  } catch (error) {
    taskLogger.warn('HISTORY_IMPORT_PENDING', { assetId: String(asset._id), message: error.message });
    return { state: 'PENDING' };
  }
}

async function settlePendingHistoryImports(options) {
  const assets = await Asset.find({
    active: true,
    $or: [{ 'historyImport.firstKey': { $type: 'string' } }, { 'historyImport.launchKey': { $type: 'string' } }]
  });
  for (const asset of assets) await settleHistoryImport(asset, options);
}

module.exports = { settleHistoryImport, settlePendingHistoryImports };
