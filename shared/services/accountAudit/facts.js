// 从快照提取归属证据（#116）：只陈述数据里有什么，不做归属结论（结论在 attribution.js）。

const { isVisible } = require('../transaction/visibility');
const { TRANSFER_ACTIONS, PAIRED_ACTIONS } = require('../../constants/transaction.constants');
const { digest } = require('./digest');

const idOf = value => (value === undefined || value === null || value === '' ? null : String(value));
const iso = value => {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
};
const scopeIdOf = (portfolioId, sourceAccountId) => `scope:${portfolioId || 'none'}:${sourceAccountId || 'none'}`;
const label = (prefix, index) => `${prefix}-${String(index + 1).padStart(2, '0')}`;

/** 由给定流水构造一个覆盖范围（旧组合 × 来源账户）。 */
function scopeOf(portfolioId, sourceAccountId, transactions) {
  const dates = transactions.map(tx => iso(tx.date)).filter(Boolean).sort();
  return {
    scopeId: scopeIdOf(portfolioId, sourceAccountId),
    portfolioId,
    sourceAccountId,
    transactionCount: transactions.length,
    firstDate: dates[0] || null,
    lastDate: dates[dates.length - 1] || null,
    transactionIds: transactions.map(tx => String(tx._id)).sort(),
    contentHash: digest([...transactions].sort((a, b) => (String(a._id) < String(b._id) ? -1 : 1)))
  };
}

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

function isCompletePair(family, legs) {
  if (legs.length !== 2) return false;
  if (family === 'transfer') return legs.some(tx => tx.action === 'transfer_out') && legs.some(tx => tx.action === 'transfer_in');
  return legs.some(tx => tx.cashAmount < 0) && legs.some(tx => tx.cashAmount > 0);
}

/** 与 transaction.service 的 pairedLegsOf 同口径：同一导入批次、同组号、同类动作为一组。 */
function pairsOf(committed) {
  const familyOf = tx => (TRANSFER_ACTIONS.includes(tx.action) ? 'transfer' : PAIRED_ACTIONS.includes(tx.action) ? 'fx' : null);
  const legs = committed.filter(familyOf);
  const groups = groupBy(legs, tx => (tx.pairGroupId
    ? `${familyOf(tx)}|${idOf(tx.source?.importBatchId)}|${tx.pairGroupId}`
    : `${familyOf(tx)}|unpaired|${tx._id}`));
  return [...groups.values()].map(members => {
    const family = familyOf(members[0]);
    return { family, legs: members, complete: isCompletePair(family, members) };
  });
}

function collectFacts({ data, databaseCommittedCount }) {
  const portfolios = data.portfolios.map((doc, index) => ({
    id: String(doc._id), label: label('P', index), name: doc.name ?? null, archived: doc.archived === true
  }));
  const sourceAccounts = data.sourceAccounts.map((doc, index) => ({
    id: String(doc._id),
    label: label('A', index),
    broker: doc.broker || null,
    accountKeyLast4: doc.accountKeyLast4 || null,
    hasAccountKey: Boolean(doc.accountKeyHash),
    alias: doc.alias || null,
    accountType: doc.accountType || null,
    historicalPortfolioIds: (doc.portfolioIds || []).map(String).sort()
  }));
  const committed = data.transactions.filter(isVisible);
  const scopes = [...groupBy(committed, tx => scopeIdOf(idOf(tx.portfolioId), idOf(tx.sourceAccountId))).values()]
    .map(list => ({ ...scopeOf(idOf(list[0].portfolioId), idOf(list[0].sourceAccountId), list), transactions: list }));

  return {
    portfolios,
    sourceAccounts,
    portfolioById: new Map(portfolios.map(item => [item.id, item])),
    accountById: new Map(sourceAccounts.map(item => [item.id, item])),
    accountKeyHashById: new Map(data.sourceAccounts.map(doc => [String(doc._id), doc.accountKeyHash || null])),
    batches: data.importBatches,
    batchById: new Map(data.importBatches.map(doc => [String(doc._id), doc])),
    legs: data.transferLegs,
    committed,
    pending: data.transactions.filter(tx => !isVisible(tx)),
    databaseCommittedCount,
    scopes,
    pairs: pairsOf(committed)
  };
}

module.exports = { collectFacts, scopeOf, scopeIdOf, idOf, iso, groupBy, label };
