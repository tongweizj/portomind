const mongoose = require('mongoose');

/**
 * 迁移记录的只读模型。记录由 services/ledgerMigration（命令行）以原生驱动写入；
 * 应用只读它来认出被合并账户留下的历史导入批次，不经此模型写入。
 */
const LedgerMigrationSchema = new mongoose.Schema(
  { _id: String, state: String, mapping: mongoose.Schema.Types.Mixed },
  { collection: 'ledgermigrations', versionKey: false, autoCreate: false, autoIndex: false }
);

module.exports = mongoose.model('LedgerMigration', LedgerMigrationSchema);
