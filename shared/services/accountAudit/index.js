// 存量账户、流水与迁移映射的只读核验（#116 / Spec #115 M1）。
// 读快照 → 取证（facts）→ 归属判定（attribution）→ 映射文档 → 覆盖核对 → schema 校验 → 报告与确认材料。
// 本函数不连接数据库、不写文件；命令行入口为 server/scripts/audit-brokerage-accounts.cjs，
// 操作说明见 docs/handbook/ops/ACCOUNT_AUDIT.md。

const { readSnapshot } = require('./snapshot');
const { collectFacts } = require('./facts');
const { buildMapping } = require('./buildMapping');
const { buildDecisionsTemplate, buildEvidence } = require('./confirmation');
const { renderReport } = require('./report');
const { parseAccountMapping, parseDecisions } = require('./mappingSchema');

/**
 * @param {object} input
 * @param {object} input.db 目标快照的只读句柄（readOnlyDatabase.js）
 * @param {{deployment, dataVersion, snapshotLabel, snapshotAt}} input.source 操作者声明的数据来源
 * @param {object|null} [input.decisions] 用户决议文件内容
 * @param {Date} [input.now]
 */
async function runAccountAudit({ db, source, decisions = null, now = new Date() }) {
  const confirmed = decisions ? parseDecisions(decisions) : null;
  const snapshot = await readSnapshot(db);
  const facts = collectFacts(snapshot);
  const mapping = parseAccountMapping(buildMapping({
    facts, snapshot, decisions: confirmed, now, source: { ...source, database: db.databaseName }
  }));
  return {
    mapping,
    report: renderReport(mapping),
    decisionsTemplate: buildDecisionsTemplate(mapping, confirmed),
    evidence: buildEvidence(mapping, facts)
  };
}

module.exports = { runAccountAudit };
