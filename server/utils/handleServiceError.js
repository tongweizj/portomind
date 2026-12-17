const { failure } = require('./apiResponse');

/** 控制器包装：带 4xx 状态的业务错误按统一失败响应返回，其余交给错误中间件。 */
module.exports = fn => async (req, res, next) => {
  try {
    return await fn(req, res);
  } catch (error) {
    if (error.status && error.status < 500) {
      return failure(req, res, error.status, error.message, undefined, { code: error.code });
    }
    return next(error);
  }
};
