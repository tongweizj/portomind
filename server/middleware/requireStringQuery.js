// server/middleware/requireStringQuery.js
//
// #167：查询参数只允许字符串。
// app.js 使用 extended 查询解析器，`a[b]=1`、`a=1&a=2` 会被解析为对象或数组；
// 若控制器把这类值直接放进数据库过滤条件，调用方可以改变过滤条件的含义。
// 在协议层统一拒绝非字符串值（含嵌套对象与数组），各控制器不再逐个重复校验类型。
// 挂在认证闸门之后、全部业务路由之前。

const { failure } = require('../utils/apiResponse');

module.exports = function requireStringQuery(req, res, next) {
  const bad = Object.entries(req.query || {}).filter(([, value]) => typeof value !== 'string').map(([key]) => key);
  if (bad.length === 0) return next();
  return failure(req, res, 400, '查询参数必须是字符串，不接受对象或数组', { params: bad }, { code: 'INVALID_QUERY_PARAM' });
};
