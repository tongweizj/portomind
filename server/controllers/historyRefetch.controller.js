const mongoose = require('mongoose');
const jobs = require('@portomind/shared/services/historyRefetch.service');
const batches = require('@portomind/shared/services/historyRefetchBatch.service');
const { getAssetById } = require('@portomind/shared/services/asset.service');
const { listPendingDifferences, resolveDifference } = require('@portomind/shared/services/priceStorage.service');
const { normalizeSymbol, toStorageSymbol } = require('@portomind/shared/utils/symbol');
const { success, failure } = require('../utils/apiResponse');

const handle = fn => async (req, res, next) => {
  try {
    return await fn(req, res);
  } catch (error) {
    if (error.status && error.status < 500) {
      return failure(req, res, error.status, error.message, undefined, { code: error.code });
    }
    return next(error);
  }
};

const notFound = (req, res) => failure(req, res, 404, 'Asset not found', undefined, { code: 'ASSET_NOT_FOUND' });

/** 按 assetId 或价格代码定位资产及其活动（否则最近一次）任务。 */
exports.locate = handle(async (req, res) => {
  const { assetId, symbol } = req.query;
  let asset = null;
  if (assetId) asset = mongoose.isValidObjectId(assetId) ? await getAssetById(assetId) : null;
  else if (symbol) asset = await jobs.findAssetBySymbol(String(symbol));
  if (!asset) return notFound(req, res);
  return success(res, {
    assetId: String(asset._id),
    symbol: toStorageSymbol(asset.symbol, asset.market),
    job: await jobs.findHistoryRefetchJobByAsset(asset._id)
  });
});

exports.submit = handle(async (req, res) => success(
  res,
  await jobs.enqueueHistoryRefetch({ assetId: req.body?.assetId, operator: req.user }),
  { status: 202 }
));

exports.getJob = handle(async (req, res) => {
  const job = await jobs.getHistoryRefetchJob(req.params.jobId);
  if (!job) return failure(req, res, 404, 'History refetch job not found', undefined, { code: 'JOB_NOT_FOUND' });
  return success(res, job);
});

exports.retry = handle(async (req, res) => success(
  res, await jobs.retryFailedHistoryRefetch(req.params.jobId), { status: 202 }
));

exports.listDifferences = handle(async (req, res) => {
  const symbol = normalizeSymbol(req.query.symbol);
  if (!symbol) return failure(req, res, 400, 'symbol is required', undefined, { code: 'INVALID_SYMBOL' });
  return success(res, await listPendingDifferences(symbol));
});

exports.resolveDifference = handle(async (req, res) => success(res, await resolveDifference(req.params.id, {
  action: req.body?.action, expectedPrice: req.body?.expectedPrice, operator: req.user
})));

exports.previewBatch = handle(async (req, res) => success(res, await batches.previewHistoryRefetchBatch()));

// 名单由服务端在确认时固定，不接受客户端传入的资产。
exports.submitBatch = handle(async (req, res) => success(
  res, await batches.submitHistoryRefetchBatch({ operator: req.user }), { status: 202 }
));

exports.retryBatch = handle(async (req, res) => success(
  res, await batches.retryHistoryRefetchBatch(req.params.runId, { operator: req.user }), { status: 202 }
));
