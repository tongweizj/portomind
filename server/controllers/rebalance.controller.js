const { thresholdChecker, suggestionGenerator, recorder } = require('@portomind/shared/services/rebalance');
const { success, failure, pagination, parsePagination } = require('../utils/apiResponse');
const { respondServiceError } = require('../utils/errorResponse');

exports.check = async (req, res, next) => {
  try {
    return success(res, await thresholdChecker.checkThresholds(req.params.pid));
  } catch (err) {
    next(err);
  }
};

exports.suggestions = async (req, res, next) => {
  try {
    return success(res, await suggestionGenerator.getSuggestions(req.params.pid, {
      feeModel: req.body.feeModel || {},
      cashBudget: req.body.cashBudget || 0,
      mode: 'MANUAL'
    }), { status: 201 });
  } catch (err) {
    next(err);
  }
};

exports.history = async (req, res, next) => {
  try {
    const { page, pageSize } = parsePagination(req.query);
    const result = await recorder.getHistory(req.params.pid, page, pageSize);
    return success(res, result.data, { pagination: pagination(page, pageSize, result.total) });
  } catch (err) {
    next(err);
  }
};

const changeRecord = change => async (req, res, next) => {
  try {
    return success(res, await change(req.params.recordId));
  } catch (err) {
    return respondServiceError(req, res, next, err);
  }
};

exports.markAdjusted = changeRecord(recorder.markAdjusted);
exports.unmarkAdjusted = changeRecord(recorder.unmarkAdjusted);

// TASK-120：再平衡只给建议，不再写入流水。执行、撤销、重新执行的旧入口统一停用。
exports.executionRetired = (req, res) => failure(
  req, res, 410,
  '再平衡不再写入交易：请在券商成交后到所属账户录入或导入流水，并把建议标记为已调仓',
  undefined,
  { code: 'REBALANCE_EXECUTION_RETIRED' }
);
