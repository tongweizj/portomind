// 分页参数校验（交易列表与账户流水共用）：不合法时直接写出 400 并返回 false。

const { failure } = require('./apiResponse');

function validPagination(req, res) {
  for (const field of ['page', 'pageSize']) {
    if (req.query[field] !== undefined && !/^[1-9]\d*$/.test(req.query[field])) {
      failure(req, res, 400, `${field} must be a positive integer`);
      return false;
    }
  }
  if (Number(req.query.pageSize) > 100) {
    failure(req, res, 400, 'pageSize cannot exceed 100');
    return false;
  }
  return true;
}

module.exports = { validPagination };
