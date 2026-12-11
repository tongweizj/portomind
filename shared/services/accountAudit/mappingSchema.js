// 迁移映射与用户决议文件的 schema（#116 定义，#123 迁移工具直接复用）。
//
// - parseAccountMapping(value)：结构 + 交叉一致性（覆盖排他、计数、账户只出现一次、版本摘要）全部通过才返回；
// - mappingBlockers(mapping)：仍阻止迁移的事项；为空才允许执行迁移；
// - parseDecisions(value)：用户对例外与待确认事项的决议。
// 字段不兼容地变化时递增 SCHEMA_VERSION；未知字段与未知版本一律拒绝。

const { digest } = require('./digest');
const { AccountAuditError } = require('./errors');

const SCHEMA_VERSION = 1;
const MAPPING_KIND = 'portomind.account-mapping';
const DECISIONS_KIND = 'portomind.account-mapping-decisions';

const EXCEPTION_REASONS = Object.freeze([
  'MULTIPLE_ACCOUNTS_IN_PORTFOLIO', 'SHARED_SOURCE_ACCOUNT', 'ORPHAN_PORTFOLIO', 'ORPHAN_SOURCE_ACCOUNT',
  'DUPLICATE_ACCOUNT_IDENTITY', 'POSSIBLE_DUPLICATE_ACCOUNT', 'UNPROVEN_ACCOUNT_LINK', 'CURRENT_PORTFOLIO_CONFLICT',
  'BROKER_EVIDENCE_CONFLICT', 'SOURCE_EVIDENCE_CONFLICT', 'SELF_TRANSFER', 'USER_FLAGGED'
]);
const FINDING_CODES = Object.freeze([
  'INCOMPLETE_PAIR', 'PAIR_COUNTERPART_MISMATCH', 'DUPLICATE_EXTERNAL_ID', 'ORPHAN_REFERENCE'
]);
const IDENTITY_BASES = Object.freeze(['source_reference', 'source_account_record', 'owner_statement', 'user_confirmation']);
const UNCOMMITTED_KINDS = Object.freeze(['pending_transaction', 'import_batch', 'transfer_leg']);
// settle_before_cutover 切换前须收尾；continue_after_cutover 保持暂存、切换后继续配对；
// preview_again 未入账，切换后在账户下重新预览；decide_before_cutover 目标账户无法判定
const UNCOMMITTED_TREATMENTS = Object.freeze(['settle_before_cutover', 'continue_after_cutover', 'preview_again', 'decide_before_cutover']);

// ── 极简结构校验：每个规则是 (value, path, errors) => void ──
const fail = (errors, path, expected) => errors.push(`${path}: ${expected}`);
const string = (value, path, errors) => { if (typeof value !== 'string' || !value.trim()) fail(errors, path, '须为非空字符串'); };
const text = (value, path, errors) => { if (typeof value !== 'string') fail(errors, path, '须为字符串'); };
const bool = (value, path, errors) => { if (typeof value !== 'boolean') fail(errors, path, '须为布尔值'); };
const count = (value, path, errors) => { if (!Number.isInteger(value) || value < 0) fail(errors, path, '须为非负整数'); };
const dateTime = (value, path, errors) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*Z$/.test(value) || Number.isNaN(Date.parse(value))) fail(errors, path, '须为 ISO 8601 UTC 时间');
};
const sha256 = (value, path, errors) => { if (!/^[0-9a-f]{64}$/.test(String(value))) fail(errors, path, '须为 sha256 摘要'); };
const literal = expected => (value, path, errors) => { if (value !== expected) fail(errors, path, `须为 ${expected}`); };
const oneOf = values => (value, path, errors) => { if (!values.includes(value)) fail(errors, path, `须为 ${values.join(' / ')} 之一`); };
const nullable = rule => (value, path, errors) => { if (value !== null) rule(value, path, errors); };
const optional = rule => Object.assign((value, path, errors) => { if (value !== undefined) rule(value, path, errors); }, { optional: true });
const list = rule => (value, path, errors) => {
  if (!Array.isArray(value)) fail(errors, path, '须为数组');
  else value.forEach((item, index) => rule(item, `${path}[${index}]`, errors));
};
const ids = (value, path, errors) => {
  list(string)(value, path, errors);
  if (Array.isArray(value) && new Set(value).size !== value.length) fail(errors, path, '含重复项');
};
const record = shape => (value, path, errors) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) { fail(errors, path, '须为对象'); return; }
  for (const key of Object.keys(value)) if (!Object.hasOwn(shape, key)) fail(errors, `${path}.${key}`, '未知字段');
  for (const [key, rule] of Object.entries(shape)) {
    if (!Object.hasOwn(value, key)) { if (!rule.optional) fail(errors, `${path}.${key}`, '缺少必填字段'); } else rule(value[key], `${path}.${key}`, errors);
  }
};
const counts = keys => record(Object.fromEntries(keys.map(key => [key, count])));

const scope = record({
  scopeId: string, portfolioId: nullable(string), sourceAccountId: nullable(string), transactionCount: count,
  firstDate: nullable(dateTime), lastDate: nullable(dateTime), transactionIds: ids, contentHash: sha256
});
// 取值与 brokerageAccount.service 的 missingProfileFields 一致
const missingFields = list(oneOf(['broker', 'accountNumber', 'alias']));
const reason = record({ code: oneOf(EXCEPTION_REASONS), detail: string, portfolioIds: ids, sourceAccountIds: ids });
const confirmation = record({
  status: oneOf(['not_required', 'confirmed']), exceptionId: nullable(string), confirmedBy: nullable(string), confirmedAt: nullable(dateTime), note: nullable(text)
});

const SUMMARY_FIELDS = Object.freeze({
  portfolios: ['total', 'withTransactions', 'empty', 'archived'],
  sourceAccounts: ['total', 'withTransactions', 'withoutTransactions', 'incomplete'],
  transactions: ['total', 'committed', 'pending', 'withSourceAccount', 'withoutSourceAccount'],
  importBatches: ['total', 'committing', 'committed', 'rolledBack'],
  pairs: ['transferComplete', 'transferIncomplete', 'fxComplete', 'fxIncomplete'],
  transferLegs: ['total', 'staged', 'inFlight', 'committed', 'discarded']
});

const mappingShape = record({
  kind: literal(MAPPING_KIND),
  schemaVersion: literal(SCHEMA_VERSION),
  mappingVersion: string,
  generatedAt: dateTime,
  source: record({
    deployment: string, dataVersion: string, snapshotLabel: string, snapshotAt: dateTime, database: string, toolVersion: string, queryMethod: string
  }),
  snapshot: record({ fingerprint: sha256, collections: list(record({ name: string, present: bool, count, hash: sha256 })) }),
  summary: record(Object.fromEntries(Object.entries(SUMMARY_FIELDS).map(([key, fields]) => [key, counts(fields)]))),
  portfolios: list(record({ id: string, label: string, name: nullable(text), archived: bool })),
  sourceAccounts: list(record({
    id: string, label: string, broker: nullable(string), accountKeyLast4: nullable(string), missingFields,
    alias: nullable(text), temporaryName: nullable(text), accountType: nullable(text), portfolioId: nullable(string), historicalPortfolioIds: ids
  })),
  emptyPortfolioIds: ids,
  mappings: list(record({
    mappingId: string,
    target: record({
      action: oneOf(['reuse', 'create']), sourceAccountId: nullable(string), createKey: nullable(string), mergedSourceAccountIds: ids
    }),
    targetPortfolioId: nullable(string),
    missingFields,
    identityBasis: record({ kind: oneOf(IDENTITY_BASES), detail: string }),
    confirmation,
    transactionCount: count,
    scopes: list(scope)
  })),
  exceptions: list(record({
    exceptionId: string, label: string, status: literal('needs_confirmation'), reasons: list(reason),
    portfolioIds: ids, sourceAccountIds: ids, transactionCount: count, scopes: list(scope)
  })),
  resolvedExceptions: list(record({ exceptionId: string, reasons: list(reason), mappingIds: ids })),
  findings: list(record({
    findingId: string, code: oneOf(FINDING_CODES), detail: string, status: oneOf(['informational', 'needs_confirmation', 'confirmed']),
    recordIds: ids, note: nullable(text)
  })),
  uncommitted: list(record({
    kind: oneOf(UNCOMMITTED_KINDS), id: string, status: string, portfolioId: nullable(string), sourceAccountId: nullable(string),
    treatment: oneOf(UNCOMMITTED_TREATMENTS), targetMappingId: nullable(string)
  })),
  coverage: record({
    committedCount: count, databaseCount: count, mappedCount: count, exceptionCount: count,
    missingIds: ids, duplicatedIds: ids, unexpectedIds: ids, ok: bool
  }),
  decisions: nullable(record({
    confirmedBy: string, confirmedAt: dateTime, staleExceptionIds: ids, staleFindingIds: ids
  }))
});

const decisionsShape = record({
  kind: literal(DECISIONS_KIND),
  schemaVersion: literal(SCHEMA_VERSION),
  confirmedBy: nullable(string),
  confirmedAt: nullable(dateTime),
  flags: list(record({ portfolioIds: ids, sourceAccountIds: ids, note: string })),
  exceptions: list(record({
    exceptionId: string,
    context: optional(() => {}),
    accounts: list(record({
      key: string,
      action: oneOf(['reuse', 'create']),
      sourceAccountId: optional(nullable(string)),
      mergeSourceAccountIds: optional(ids),
      targetPortfolioId: nullable(string),
      scopes: list(record({ scopeId: string, transactionIds: optional(ids) }))
    })),
    note: nullable(text)
  })),
  findings: list(record({ findingId: string, context: optional(() => {}), action: nullable(literal('accept')), note: nullable(text) }))
});

/** 映射版本：只取决于内容（快照、映射、例外、确认），与生成时间及操作者填写的标签无关。 */
function mappingVersionOf(mapping) {
  const { snapshot, mappings, exceptions, resolvedExceptions, findings, uncommitted } = mapping;
  return `v${SCHEMA_VERSION}-${digest({ snapshot, mappings, exceptions, resolvedExceptions, findings, uncommitted }).slice(0, 16)}`;
}

const duplicates = values => [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];

function crossCheck(doc, errors) {
  const portfolioIds = new Set(doc.portfolios.map(item => item.id));
  const accountIds = new Set(doc.sourceAccounts.map(item => item.id));
  const placed = [...doc.mappings.map((item, i) => [item, `mappings[${i}]`]), ...doc.exceptions.map((item, i) => [item, `exceptions[${i}]`])];
  const seen = new Set();
  for (const [item, path] of placed) {
    for (const [index, part] of item.scopes.entries()) {
      if (part.transactionCount !== part.transactionIds.length) fail(errors, `${path}.scopes[${index}]`, 'transactionCount 与 transactionIds 数量不符');
      for (const id of part.transactionIds) {
        if (seen.has(id)) fail(errors, `${path}.scopes[${index}]`, `流水 ${id} 重复出现在映射或例外中`);
        seen.add(id);
      }
    }
    if (item.transactionCount !== item.scopes.reduce((sum, part) => sum + part.transactionCount, 0)) fail(errors, path, 'transactionCount 与各范围合计不符');
  }
  doc.mappings.forEach((item, index) => {
    const path = `mappings[${index}]`;
    const { action, sourceAccountId, createKey, mergedSourceAccountIds } = item.target;
    const valid = action === 'reuse' ? accountIds.has(sourceAccountId) && createKey === null : sourceAccountId === null && createKey !== null;
    if (!valid) fail(errors, `${path}.target`, 'reuse 须引用清单内来源账户，create 须只带 createKey');
    if (mergedSourceAccountIds.some(id => !accountIds.has(id))) fail(errors, `${path}.target`, '合并的来源账户不在清单内');
    if (item.targetPortfolioId !== null && !portfolioIds.has(item.targetPortfolioId)) fail(errors, `${path}.targetPortfolioId`, '目标组合不在清单内');
    if ((item.confirmation.status === 'confirmed') !== (item.identityBasis.kind === 'user_confirmation')) fail(errors, `${path}.confirmation`, '确认状态与身份依据不一致');
    if (item.confirmation.status === 'confirmed' && !(item.confirmation.exceptionId && item.confirmation.confirmedBy && item.confirmation.confirmedAt)) {
      fail(errors, `${path}.confirmation`, '已确认项须记录例外编号、确认人与时间');
    }
  });

  const accountUses = [
    ...doc.mappings.flatMap(item => [item.target.sourceAccountId, ...item.target.mergedSourceAccountIds].filter(Boolean)),
    ...doc.exceptions.flatMap(item => item.sourceAccountIds)
  ];
  for (const id of duplicates(accountUses)) fail(errors, 'sourceAccounts', `来源账户 ${id} 出现在多处`);
  for (const id of accountIds) if (!accountUses.includes(id)) fail(errors, 'sourceAccounts', `来源账户 ${id} 未进入映射或例外`);
  const used = new Set(placed.flatMap(([item]) => item.scopes.map(part => part.portfolioId)));
  for (const id of portfolioIds) {
    if (used.has(id) === doc.emptyPortfolioIds.includes(id)) fail(errors, 'emptyPortfolioIds', `组合 ${id} 的空 / 非空归类与流水范围矛盾`);
  }
  const mappingIds = doc.mappings.map(item => item.mappingId);
  for (const id of duplicates(mappingIds)) fail(errors, 'mappings', `mappingId ${id} 重复`);
  for (const id of duplicates(doc.mappings.map(item => item.target.createKey).filter(Boolean))) fail(errors, 'mappings', `createKey ${id} 重复`);
  for (const id of duplicates(doc.exceptions.map(item => item.exceptionId))) fail(errors, 'exceptions', `exceptionId ${id} 重复`);
  doc.uncommitted.forEach((item, index) => {
    if (item.targetMappingId !== null && !mappingIds.includes(item.targetMappingId)) fail(errors, `uncommitted[${index}]`, 'targetMappingId 不存在');
  });

  const { coverage } = doc;
  const sum = items => items.reduce((total, item) => total + item.transactionCount, 0);
  if (coverage.mappedCount !== sum(doc.mappings) || coverage.exceptionCount !== sum(doc.exceptions)) fail(errors, 'coverage', '计数与映射 / 例外内容不符');
  const clean = !coverage.missingIds.length && !coverage.duplicatedIds.length && !coverage.unexpectedIds.length
    && coverage.committedCount === coverage.databaseCount && coverage.committedCount === coverage.mappedCount + coverage.exceptionCount
    && coverage.committedCount === seen.size;
  if (!clean || !coverage.ok) fail(errors, 'coverage', '已入账流水未能恰好覆盖一次');
  if (doc.mappingVersion !== mappingVersionOf(doc)) fail(errors, 'mappingVersion', '与内容摘要不符：文件生成后被改动');
}

function parseWith(shape, value, code, title, check) {
  const errors = [];
  shape(value, '$', errors);
  if (!errors.length && check) check(value, errors);
  if (errors.length) throw new AccountAuditError(code, `${title}校验失败（${errors.length} 处）：${errors.slice(0, 5).join('；')}`, errors);
  return value;
}

const parseAccountMapping = value => parseWith(mappingShape, value, 'INVALID_MAPPING', '迁移映射', crossCheck);

const parseDecisions = value => parseWith(decisionsShape, value, 'INVALID_DECISIONS', '决议文件', (doc, errors) => {
  const decided = doc.exceptions.some(item => item.accounts.length) || doc.findings.some(item => item.action);
  if (decided && !(doc.confirmedBy && doc.confirmedAt)) fail(errors, '$', '有决议内容时须填写 confirmedBy 与 confirmedAt');
  for (const id of duplicates([...doc.exceptions.map(item => item.exceptionId), ...doc.findings.map(item => item.findingId)])) fail(errors, '$', `${id} 有多条决议`);
  doc.flags.forEach((flag, index) => {
    if (!flag.portfolioIds.length && !flag.sourceAccountIds.length) fail(errors, `$.flags[${index}]`, '须至少引用一个组合或来源账户');
  });
});

/** 仍阻止迁移的事项（已通过 parseAccountMapping 的映射）。 */
function mappingBlockers(mapping) {
  return [
    ...mapping.exceptions.map(item => ({ type: 'exception', id: item.exceptionId, detail: item.reasons.map(entry => entry.code).join('、') })),
    ...mapping.findings.filter(item => item.status === 'needs_confirmation').map(item => ({ type: 'finding', id: item.findingId, detail: item.code })),
    ...mapping.uncommitted.filter(item => ['settle_before_cutover', 'decide_before_cutover'].includes(item.treatment))
      .map(item => ({ type: 'uncommitted', id: item.id, detail: `${item.kind}:${item.treatment}` }))
  ];
}

module.exports = {
  SCHEMA_VERSION, MAPPING_KIND, DECISIONS_KIND, SUMMARY_FIELDS, EXCEPTION_REASONS, FINDING_CODES,
  mappingVersionOf, parseAccountMapping, parseDecisions, mappingBlockers
};
