// 供用户确认例外的材料（#116）：决议模板与逐笔证据。两者都含可识别数据，只写入受控目录。
// 模板从不预填归属，只列出待决事项与可选范围。

const { iso, idOf } = require('./facts');
const { DECISIONS_KIND, SCHEMA_VERSION } = require('./mappingSchema');

function buildDecisionsTemplate(mapping, previous) {
  const portfolios = new Map(mapping.portfolios.map(item => [item.id, item]));
  const accounts = new Map(mapping.sourceAccounts.map(item => [item.id, item]));
  const resolvedIds = new Set(mapping.resolvedExceptions.map(item => item.exceptionId));
  const findings = new Map(mapping.findings.map(item => [item.findingId, item]));
  const keptFindings = (previous?.findings || []).filter(item => findings.get(item.findingId)?.status === 'confirmed');
  return {
    kind: DECISIONS_KIND,
    schemaVersion: SCHEMA_VERSION,
    confirmedBy: previous?.confirmedBy ?? null,
    confirmedAt: previous?.confirmedAt ?? null,
    flags: previous?.flags ?? [],
    exceptions: [
      ...(previous?.exceptions || []).filter(item => resolvedIds.has(item.exceptionId)),
      ...mapping.exceptions.map(item => ({
        exceptionId: item.exceptionId,
        context: {
          label: item.label,
          reasons: item.reasons.map(reason => `${reason.code}：${reason.detail}`),
          portfolios: item.portfolioIds.map(id => ({ id, label: portfolios.get(id).label, name: portfolios.get(id).name })),
          sourceAccounts: item.sourceAccountIds.map(id => {
            const { label, alias, temporaryName, broker, accountKeyLast4, portfolioId } = accounts.get(id);
            return { id, label, alias, temporaryName, broker, accountKeyLast4, portfolioId };
          }),
          scopes: item.scopes.map(({ scopeId, transactionCount, firstDate, lastDate }) => ({ scopeId, transactionCount, firstDate, lastDate }))
        },
        accounts: [],
        note: null
      }))
    ],
    findings: [
      ...keptFindings,
      ...mapping.findings.filter(item => item.status === 'needs_confirmation').map(item => ({
        findingId: item.findingId, context: { code: item.code, detail: item.detail, recordIds: item.recordIds }, action: null, note: null
      }))
    ]
  };
}

function evidenceOf(tx) {
  return {
    id: String(tx._id),
    portfolioId: idOf(tx.portfolioId),
    sourceAccountId: idOf(tx.sourceAccountId),
    date: iso(tx.date),
    action: tx.action ?? null,
    symbol: tx.symbol ?? null,
    quantity: tx.quantity ?? null,
    price: tx.price ?? null,
    currency: tx.currency ?? null,
    cashAmount: tx.cashAmount ?? null,
    notes: tx.notes ?? null,
    format: tx.source?.format ?? null,
    fileName: tx.source?.fileName ?? null,
    externalId: tx.source?.externalId ?? null,
    pairGroupId: tx.pairGroupId ?? null
  };
}

function buildEvidence(mapping, facts) {
  const byId = new Map(facts.committed.map(tx => [String(tx._id), tx]));
  const rows = ids => [...ids].sort().filter(id => byId.has(id)).map(id => evidenceOf(byId.get(id)));
  return {
    mappingVersion: mapping.mappingVersion,
    snapshotFingerprint: mapping.snapshot.fingerprint,
    exceptions: mapping.exceptions.map(item => ({
      exceptionId: item.exceptionId, label: item.label, reasons: item.reasons, transactions: rows(item.scopes.flatMap(scope => scope.transactionIds))
    })),
    findings: mapping.findings.filter(item => item.status === 'needs_confirmation').map(item => ({
      findingId: item.findingId, code: item.code, transactions: rows(item.recordIds)
    }))
  };
}

module.exports = { buildDecisionsTemplate, buildEvidence };
