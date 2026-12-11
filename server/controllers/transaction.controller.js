const mongoose = require('mongoose');
const transactionService = require('@portomind/shared/services/transaction.service');
const { success, failure, pagination, parsePagination } = require('../utils/apiResponse');
const { validPagination } = require('../utils/pagination');

function validId(req, res, id, label = 'transaction') {
  if (mongoose.Types.ObjectId.isValid(id)) return true;
  failure(req, res, 400, `Invalid ${label} ID`);
  return false;
}

function forwardBusinessError(error, next) {
  if (error.name === 'ValidationError' || error.name === 'CastError') error.status = 400;
  next(error);
}

exports.getAllTransactions = async (req, res, next) => {
  if (!validPagination(req, res)) return;
  if (req.query.portfolioId && !validId(req, res, req.query.portfolioId, 'portfolio')) return;
  if (req.query.sourceAccountId && !validId(req, res, req.query.sourceAccountId, 'source account')) return;
  try {
    const { page, pageSize } = parsePagination(req.query);
    const result = await transactionService.getTransactions({
      page,
      pageSize,
      portfolioId: req.query.portfolioId,
      sourceAccountId: req.query.sourceAccountId,
      symbol: req.query.symbol
    });
    return success(res, result.data, { pagination: pagination(page, pageSize, result.total) });
  } catch (error) {
    forwardBusinessError(error, next);
  }
};

exports.getByPortfolio = async (req, res, next) => {
  if (!validPagination(req, res)) return;
  if (!validId(req, res, req.params.pid, 'portfolio')) return;
  try {
    const { page, pageSize } = parsePagination(req.query, { pageSize: 50 });
    const result = await transactionService.getTransactionsByPortfolio(req.params.pid, {
      symbol: req.query.symbol,
      page,
      pageSize
    });
    return success(res, result.data, { pagination: pagination(page, pageSize, result.total) });
  } catch (error) {
    forwardBusinessError(error, next);
  }
};

exports.getTransactionById = async (req, res, next) => {
  if (!validId(req, res, req.params.id)) return;
  try {
    const transaction = await transactionService.getTransactionById(req.params.id);
    if (!transaction) return failure(req, res, 404, 'Transaction not found');
    return success(res, transaction);
  } catch (error) {
    forwardBusinessError(error, next);
  }
};

// TASK-118：账本改由券商账户承载，按组合写流水的旧入口停写；写入见 /api/source-accounts/:id/transactions。
exports.writeRetired = (req, res) => failure(
  req, res, 410,
  '按组合新增、修改、删除、导入流水的入口已停用，请到流水所属的券商账户中操作',
  undefined,
  { code: 'PORTFOLIO_WRITE_RETIRED' }
);
