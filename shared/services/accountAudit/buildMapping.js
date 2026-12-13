// 组装迁移映射文档（#116）。schema 见 mappingSchema.js。

const { missingProfileFields } = require('../brokerageAccount.service');
const { attribute } = require('./attribution');
const { resolveException } = require('./decisions');
const { findIssues } = require('./findings');
const { listUncommitted } = require('./uncommitted');
const { checkCoverage } = require('./coverage');
const { digest } = require('./digest');
const { label } = require('./facts');
const { AccountAuditError } = require('./errors');
const { SCHEMA_VERSION, MAPPING_KIND, mappingVersionOf } = require('./mappingSchema');

const TOOL_VERSION = 'account-audit/1';
const QUERY_METHOD = 'listCollections + find({}).sort({_id:1}) ×2 + countDocuments(status != pending)';

const publicScope = ({ transactions: _transactions, ...scope }) => scope;

/** 沿用账户时的资料缺项；新建账户三项全缺，由用户补齐。 */
const missingFieldsOf = account => (account ? account.missingFields : missingProfileFields({}));

function settledMapping(group, facts) {
  const [accountId = null] = group.sourceAccountIds;
  const [portfolioId = null] = group.portfolioIds;
  const account = accountId && facts.accountById.get(accountId);
  const currentPortfolioId = facts.portfolioById.has(account?.portfolioId) ? account.portfolioId : null;
  let identityBasis = { kind: 'source_reference', detail: '组合内流水只引用这一个来源账户；无来源流水按「一个组合对应一个实际账户」（用户说明）一并归入' };
  if (!account) identityBasis = { kind: 'owner_statement', detail: '流水均无来源账户；按用户说明「每个有流水的组合对应一个实际券商账户」建立待补账户' };
  else if (!group.scopes.length) identityBasis = { kind: 'source_account_record', detail: '没有流水的现有来源账户：保留身份与现有归属，未设定归属的留为未分配' };
  return {
    mappingId: `map:${accountId || portfolioId}`,
    target: account
      ? { action: 'reuse', sourceAccountId: accountId, createKey: null, mergedSourceAccountIds: [] }
      : { action: 'create', sourceAccountId: null, createKey: `create:${portfolioId}`, mergedSourceAccountIds: [] },
    targetPortfolioId: group.scopes.length ? portfolioId : currentPortfolioId,
    missingFields: missingFieldsOf(account),
    identityBasis,
    confirmation: { status: 'not_required', exceptionId: null, confirmedBy: null, confirmedAt: null, note: null },
    transactionCount: group.scopes.reduce((sum, scope) => sum + scope.transactionCount, 0),
    scopes: group.scopes.map(publicScope)
  };
}

/** 例外编号取自其全部内容：范围、原因或账户资料一变即为新例外，旧决议自动失效、须重新确认。 */
function exceptionOf(group, facts) {
  const content = {
    portfolioIds: group.portfolioIds,
    sourceAccounts: group.sourceAccountIds.map(id => ({ ...facts.accountById.get(id), label: undefined, identity: facts.identityById.get(id) })),
    reasons: group.reasons,
    scopes: group.scopes.map(scope => ({ scopeId: scope.scopeId, transactionIds: scope.transactionIds }))
  };
  return { ...group, exceptionId: `exc:${digest(content).slice(0, 16)}` };
}

function summaryOf(facts, mappings, emptyPortfolioIds) {
  const countBy = (items, test) => items.filter(test).length;
  const referenced = new Set(facts.scopes.map(scope => scope.sourceAccountId).filter(Boolean));
  const withTransactions = countBy(facts.sourceAccounts, item => referenced.has(item.id));
  const pairCount = (family, complete) => countBy(facts.pairs, pair => pair.family === family && pair.complete === complete);
  const legCount = (...statuses) => countBy(facts.legs, leg => statuses.includes(leg.status));
  const batchCount = status => countBy(facts.batches, batch => batch.status === status);
  return {
    portfolios: {
      total: facts.portfolios.length,
      withTransactions: facts.portfolios.length - emptyPortfolioIds.length,
      empty: emptyPortfolioIds.length,
      archived: countBy(facts.portfolios, item => item.archived)
    },
    sourceAccounts: {
      total: facts.sourceAccounts.length,
      withTransactions,
      withoutTransactions: facts.sourceAccounts.length - withTransactions,
      incomplete: countBy(facts.sourceAccounts, item => missingFieldsOf(item).length > 0)
    },
    transactions: {
      total: facts.committed.length + facts.pending.length,
      committed: facts.committed.length,
      pending: facts.pending.length,
      withSourceAccount: countBy(facts.committed, tx => tx.sourceAccountId),
      withoutSourceAccount: countBy(facts.committed, tx => !tx.sourceAccountId)
    },
    importBatches: {
      total: facts.batches.length, committing: batchCount('committing'), committed: batchCount('committed'), rolledBack: batchCount('rolled_back')
    },
    pairs: {
      transferComplete: pairCount('transfer', true),
      transferIncomplete: pairCount('transfer', false),
      fxComplete: pairCount('fx', true),
      fxIncomplete: pairCount('fx', false)
    },
    transferLegs: {
      total: facts.legs.length, staged: legCount('staged'), inFlight: legCount('pending', 'consuming'), committed: legCount('committed'), discarded: legCount('discarded')
    }
  };
}

function assertFlagsKnown(flags, facts) {
  for (const flag of flags) {
    const unknown = [...flag.portfolioIds.filter(id => !facts.portfolioById.has(id)), ...flag.sourceAccountIds.filter(id => !facts.accountById.has(id))];
    if (unknown.length) throw new AccountAuditError('INVALID_DECISIONS', `flags 引用了快照中不存在的记录：${unknown.join('、')}`);
  }
}

function buildMapping({ facts, snapshot, decisions, source, now }) {
  const flags = decisions?.flags || [];
  assertFlagsKnown(flags, facts);
  const { settled, ambiguous } = attribute(facts, flags);
  const mappings = settled.map(group => settledMapping(group, facts));
  const exceptions = [];
  const resolvedExceptions = [];

  const decisionById = new Map((decisions?.exceptions || []).map(item => [item.exceptionId, item]));
  const current = ambiguous.map(group => exceptionOf(group, facts)).sort((a, b) => (a.exceptionId < b.exceptionId ? -1 : 1));
  for (const item of current) {
    const decision = decisionById.get(item.exceptionId);
    if (decision?.accounts.length) {
      const resolved = resolveException(item, decision, { facts, decisions, missingFieldsOf });
      mappings.push(...resolved);
      resolvedExceptions.push({ exceptionId: item.exceptionId, reasons: item.reasons, mappingIds: resolved.map(mapping => mapping.mappingId) });
    } else {
      exceptions.push({
        exceptionId: item.exceptionId,
        label: label('E', exceptions.length),
        status: 'needs_confirmation',
        reasons: item.reasons,
        portfolioIds: item.portfolioIds,
        sourceAccountIds: item.sourceAccountIds,
        transactionCount: item.scopes.reduce((sum, scope) => sum + scope.transactionCount, 0),
        scopes: item.scopes.map(publicScope)
      });
    }
  }
  mappings.sort((a, b) => (a.mappingId < b.mappingId ? -1 : 1));

  const findings = findIssues(facts, decisions?.findings || []);
  const used = new Set(facts.scopes.map(scope => scope.portfolioId));
  const emptyPortfolioIds = facts.portfolios.map(item => item.id).filter(id => !used.has(id));
  const stale = (items, idKey, known) => items.map(item => item[idKey]).filter(id => !known.has(id));
  const mapping = {
    kind: MAPPING_KIND,
    schemaVersion: SCHEMA_VERSION,
    mappingVersion: '',
    generatedAt: now.toISOString(),
    source: { ...source, toolVersion: TOOL_VERSION, queryMethod: QUERY_METHOD },
    snapshot: { fingerprint: snapshot.fingerprint, collections: snapshot.collections },
    summary: summaryOf(facts, mappings, emptyPortfolioIds),
    portfolios: facts.portfolios,
    sourceAccounts: facts.sourceAccounts,
    emptyPortfolioIds,
    mappings,
    exceptions,
    resolvedExceptions,
    findings,
    uncommitted: listUncommitted(facts, mappings),
    coverage: checkCoverage({
      committedIds: facts.committed.map(tx => String(tx._id)), databaseCount: facts.databaseCommittedCount, mappings, exceptions
    }),
    decisions: decisions?.confirmedBy && decisions.confirmedAt ? {
      confirmedBy: decisions.confirmedBy,
      confirmedAt: decisions.confirmedAt,
      staleExceptionIds: stale(decisions.exceptions, 'exceptionId', new Set(current.map(item => item.exceptionId))),
      staleFindingIds: stale(decisions.findings, 'findingId', new Set(findings.map(item => item.findingId)))
    } : null
  };
  mapping.mappingVersion = mappingVersionOf(mapping);
  return mapping;
}

module.exports = { buildMapping };
