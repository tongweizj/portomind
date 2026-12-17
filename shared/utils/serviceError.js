// 业务错误：带 HTTP 状态与稳定错误码，控制器据此归一响应。
function serviceError(message, status, code) {
  return Object.assign(new Error(message), { status, statusCode: status, code });
}

module.exports = { serviceError };
