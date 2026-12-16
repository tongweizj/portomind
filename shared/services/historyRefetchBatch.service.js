// #144 重抓全部启用资产：预览、确认（固定名单）与失败项重试。
// 批量运行就是一条 asset-history-refetch-batch TaskRun，名单与逐资产状态存在 result.assets；
// 分批入队与汇总见 tasks/assetHistoryRefetchBatch，由 cron-worker 执行。
const mongoose = require('mongoose');
const TaskRun = require('../models/taskRun');
const { OPS_TASK_CONFIG } = require('../config/opsTasks');
const { getActiveAssets } = require('./asset.service');
const { findActiveRunByLockKey } = require('./taskRunner');
const { toStorageSymbol } = require('../utils/symbol');
const { BATCH_ITEM_STATUS: ITEM } = require('../constants/historyRefetch.constants');
const { serviceError: batchError } = require('../utils/serviceError');

const TASK = OPS_TASK_CONFIG.assetRefetchBatch;


const accepted = (run, created) => ({ created, runId: String(run._id), assetCount: run.totalCount });

async function createRun({ assets, operator, retryOf, now }) {
  await TaskRun.init();
  const _id = new mongoose.Types.ObjectId();
  try {
    return accepted(await TaskRun.create({
      _id,
      taskName: TASK.taskName,
      runKey: `batch:${_id}`,
      trigger: 'MANUAL',
      startedAt: now,
      lockKey: TASK.lockKey,
      progress: { completed: 0, total: assets.length, updatedAt: now },
      totalCount: assets.length,
      result: {
        assetCount: assets.length,
        ...(retryOf ? { retryOf } : {}),
        ...(operator ? { requestedBy: { id: operator.id, username: operator.username } } : {}),
        assets
      }
    }), true);
  } catch (error) {
    if (error.code !== 11000) throw error;
    return accepted(await findActiveRunByLockKey(TASK.lockKey), false);
  }
}

async function previewHistoryRefetchBatch() {
  const [assets, active] = await Promise.all([getActiveAssets(), findActiveRunByLockKey(TASK.lockKey)]);
  return { assetCount: assets.length, activeRunId: active ? String(active._id) : null };
}

/** 确认时固定当前全部启用资产。已有进行中的批次时返回它（created: false）。 */
async function submitHistoryRefetchBatch({ operator, now = new Date() } = {}) {
  const active = await findActiveRunByLockKey(TASK.lockKey);
  if (active) return accepted(active, false);
  const assets = (await getActiveAssets()).map(asset => ({
    assetId: String(asset._id),
    symbol: toStorageSymbol(asset.symbol, asset.market),
    market: asset.market,
    status: ITEM.PENDING
  }));
  if (!assets.length) throw batchError('没有启用资产', 400, 'NO_ACTIVE_ASSETS');
  return createRun({ assets, operator, now });
}

/** 以原批次的失败与部分失败项开一个新批次；原记录保持不变。 */
async function retryHistoryRefetchBatch(runId, { operator, now = new Date() } = {}) {
  const source = mongoose.isValidObjectId(runId)
    ? await TaskRun.findOne({ _id: runId, taskName: TASK.taskName }).lean()
    : null;
  if (!source) throw batchError('Batch run not found', 404, 'BATCH_NOT_FOUND');
  if (source.status === 'RUNNING') throw batchError('批次仍在进行', 409, 'BATCH_RUNNING');
  const assets = source.result.assets
    .filter(item => item.status === ITEM.FAILED || item.status === ITEM.PARTIAL)
    .map(({ assetId, symbol, market, jobId }) => ({
      assetId, symbol, market, status: ITEM.PENDING, ...(jobId ? { previousJobId: jobId } : {})
    }));
  if (!assets.length) throw batchError('该批次没有失败项', 409, 'NOTHING_TO_RETRY');
  const result = await createRun({ assets, operator, retryOf: String(source._id), now });
  if (!result.created) throw batchError('已有批量重抓在进行', 409, 'TASK_ALREADY_RUNNING');
  return result;
}

module.exports = { previewHistoryRefetchBatch, submitHistoryRefetchBatch, retryHistoryRefetchBatch };
