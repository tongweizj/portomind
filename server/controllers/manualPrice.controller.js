const mongoose = require('mongoose');
const asyncHandler = require('express-async-handler');
const { saveManualPrice } = require('@portomind/shared/services/manualPrice.service');
const { success, failure } = require('../utils/apiResponse');

exports.saveManualPrice = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return failure(req, res, 400, 'Invalid asset ID');
  try {
    const result = await saveManualPrice(req.params.id, req.body, { operator: req.user });
    if (!result) return failure(req, res, 404, 'Asset not found');
    return success(res, result.record, { status: result.outcome === 'inserted' ? 201 : 200 });
  } catch (error) {
    if (!['INVALID_PRICE', 'PRICE_CHANGED'].includes(error.code)) throw error;
    return failure(req, res, error.status, error.message, undefined, { code: error.code });
  }
});
