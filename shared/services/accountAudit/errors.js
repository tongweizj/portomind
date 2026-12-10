/** 核验工具的可预期失败；message 不得包含连接串或账户标识。 */
class AccountAuditError extends Error {
  constructor(code, message, details = []) {
    super(message);
    this.name = 'AccountAuditError';
    this.code = code;
    this.details = details;
  }
}

module.exports = { AccountAuditError };
