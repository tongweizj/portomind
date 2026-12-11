/** 迁移工具的可预期失败；message 不得包含连接串、账户标识或记录内容，逐条差异放 details。 */
class LedgerMigrationError extends Error {
  constructor(code, message, details = []) {
    super(message);
    this.name = 'LedgerMigrationError';
    this.code = code;
    this.details = details;
  }
}

module.exports = { LedgerMigrationError };
