// 流水导入（TASK-094 / Spec #93）：完整批次预览 + 整批确认。目标账户由路由给出（TASK-119 / Spec #115）。
//
// 设计要点（见 docs/handbook/technical/API_CONTRACT.md「流水导入」）：
// - 无状态预览：确认请求重新携带文件、映射与决议，服务端重算预览；
//   previewToken（输入与处置摘要）不一致 → 输入已变；ledgerFingerprint（相关账本摘要）不一致 → 账本已变；
//   两者都返回 409 PREVIEW_STALE，用户须重新预览并确认。
// - 错误行或未决 review 行阻塞整批（422 IMPORT_BLOCKED），不写任何记录。
// - 每次确认最多写入 IMPORT_COMMIT_LIMIT 条来源流水；超出时只提交第 1 批，成对流水（pair_group）不拆开。
// - 单机 MongoDB 无多文档事务：账户锁 + pending 写入 + 单语句翻转 committed + 故障补偿（commit.js）。
//
// 扩展点：PARSERS（#100 Wealthsimple / #102 Questrade）、matchRows（#95）、resolutions（#95–#99）。

// 模块分工（代码审查 T5）：input（校验 / 解码 / 代码映射）→ candidates（资产 / 佣金 / rawHash）→
// matching / pairing / transfers → ledger（同日顺序 / 超卖 / 持仓预演）→ batching（拆批）→ preview → confirm（commit.js 原子提交）。

const {
  IMPORT_FORMATS,
  BINARY_IMPORT_FORMATS,
  IMPORT_COMMIT_LIMIT,
  IMPORT_PREVIEW_LIMIT,
  IMPORT_TIME_ZONE_CHOICES
} = require('../../constants/import.constants');
const standardCsv = require('./standardCsv');
const transfers = require('./transfers');
const { previewImport } = require('./preview');
const { commitImport } = require('./confirm');
const { downloadPendingCsv } = require('./pendingCsv');
const brokerSymbolMapping = require('./brokerSymbolMapping');
const { requireImportAccount } = require('./account');
const session = require('./session');

function describeStandardFormat() {
  return {
    columns: standardCsv.STANDARD_COLUMNS,
    activityTypes: Object.entries(standardCsv.ACTIVITY_RULES).map(([type, rule]) => ({
      type,
      supported: rule.supported,
      required: rule.required || []
    })),
    commitLimit: IMPORT_COMMIT_LIMIT,
    previewLimit: IMPORT_PREVIEW_LIMIT,
    // 代码审查 T4：页面的格式 / 二进制上传 / 时区选项取值以此为准，前端只保留展示名
    formats: [...IMPORT_FORMATS],
    binaryFormats: [...BINARY_IMPORT_FORMATS],
    timeZoneChoices: [...IMPORT_TIME_ZONE_CHOICES]
  };
}

module.exports = {
  listStagedTransfers: transfers.listStagedTransfers,
  discardStagedTransfer: transfers.discardStagedTransfer,
  buildTemplate: standardCsv.buildTemplate,
  describeStandardFormat,
  previewImport,
  commitImport,
  downloadPendingCsv,
  // #184：已核实券商代码映射（按账户所属券商）
  listSymbolMappings: async (accountId, query = {}) => brokerSymbolMapping.listVerifiedMappings(await requireImportAccount(accountId), query),
  saveSymbolMapping: async (accountId, input) => brokerSymbolMapping.saveVerifiedMapping(await requireImportAccount(accountId), input),
  removeSymbolMapping: async (accountId, id) => brokerSymbolMapping.removeVerifiedMapping(await requireImportAccount(accountId), id),
  createSession: session.createSession,
  listSessions: session.listSessions,
  getSession: session.getSession,
  saveDecisions: session.saveDecisions,
  closeSession: session.closeSession,
  commitSession: session.commitSession,
  downloadSessionPendingCsv: session.downloadSessionPendingCsv,
  invalidateApprovals: require('./approvalInvalidation').invalidateApprovals
};
