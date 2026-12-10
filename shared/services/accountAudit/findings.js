// 不改变归属、但须记录或由用户确认的数据问题（#116）：残缺配对、对端不符、重复成交编号、孤立引用。

const { digest } = require('./digest');
const { idOf, groupBy } = require('./facts');

const FAMILY_LABEL = { transfer: '证券划转', fx: '换汇' };

function pairIssues(facts, add) {
  for (const pair of facts.pairs) {
    const recordIds = pair.legs.map(tx => String(tx._id));
    if (!pair.complete) {
      add('INCOMPLETE_PAIR', `${FAMILY_LABEL[pair.family]}配对不完整（${pair.legs.length} 端：${pair.legs.map(tx => tx.action).sort().join('、')}）`, recordIds, true);
      continue;
    }
    if (pair.family !== 'transfer') continue;
    const [a, b] = pair.legs;
    const mismatched = (leg, other) => leg.transfer && (
      (idOf(leg.transfer.counterpartPortfolioId) && idOf(leg.transfer.counterpartPortfolioId) !== idOf(other.portfolioId))
      || (idOf(leg.transfer.counterpartSourceAccountId) && idOf(leg.transfer.counterpartSourceAccountId) !== idOf(other.sourceAccountId)));
    if (mismatched(a, b) || mismatched(b, a)) add('PAIR_COUNTERPART_MISMATCH', '划转记录的对端组合 / 账户与另一端流水实际归属不符', recordIds, true);
  }
}

function findIssues(facts, accepted) {
  const issues = [];
  const add = (code, detail, recordIds, needsConfirmation) => issues.push({ code, detail, recordIds: [...new Set(recordIds)].sort(), needsConfirmation });

  pairIssues(facts, add);

  // 同账户、同编号、同类成交多次入账：合并到一个账本后会重复计数
  const numbered = facts.committed.filter(tx => tx.sourceAccountId && tx.source?.externalId);
  const identity = tx => [idOf(tx.sourceAccountId), tx.source.externalId, tx.action, tx.symbol || '', tx.currency].join('|');
  for (const list of groupBy(numbered, identity).values()) {
    if (list.length > 1) add('DUPLICATE_EXTERNAL_ID', `同一来源账户的同一成交编号入账 ${list.length} 次`, list.map(tx => String(tx._id)), true);
  }

  const orphan = (kind, records, refOf, known, needsConfirmation) => {
    const broken = records.filter(record => refOf(record).some(id => id && !known.has(id)));
    if (broken.length) add('ORPHAN_REFERENCE', `${kind}（${broken.length} 条）`, broken.map(record => String(record._id ?? record.id)), needsConfirmation);
  };
  const activeLegs = facts.legs.filter(leg => ['pending', 'staged', 'consuming'].includes(leg.status));
  orphan('来源账户当前归属的组合不存在', facts.sourceAccounts, item => [item.portfolioId], facts.portfolioById, true);
  orphan('来源账户的历史组合关联指向不存在的组合', facts.sourceAccounts, item => item.historicalPortfolioIds, facts.portfolioById, false);
  orphan('流水引用的导入批次不存在', facts.committed, tx => [idOf(tx.source?.importBatchId)], facts.batchById, false);
  orphan('导入批次引用的组合不存在', facts.batches, item => [idOf(item.portfolioId)], facts.portfolioById, false);
  orphan('导入批次引用的来源账户不存在', facts.batches, item => [idOf(item.sourceAccountId)], facts.accountById, false);
  orphan('划转流水的对端组合不存在', facts.committed, tx => [idOf(tx.transfer?.counterpartPortfolioId)], facts.portfolioById, true);
  orphan('划转流水的对端来源账户不存在', facts.committed, tx => [idOf(tx.transfer?.counterpartSourceAccountId)], facts.accountById, true);
  orphan('待配对划转端引用的组合不存在', activeLegs, leg => [idOf(leg.portfolioId)], facts.portfolioById, true);
  orphan('待配对划转端引用的来源账户不存在', activeLegs, leg => [idOf(leg.sourceAccountId)], facts.accountById, true);

  const decisionById = new Map(accepted.map(item => [item.findingId, item]));
  return issues.map(({ needsConfirmation, ...issue }) => {
    const findingId = `fnd:${digest(issue).slice(0, 16)}`;
    const decision = decisionById.get(findingId);
    const confirmed = needsConfirmation && decision?.action === 'accept';
    return {
      findingId,
      ...issue,
      status: !needsConfirmation ? 'informational' : confirmed ? 'confirmed' : 'needs_confirmation',
      note: confirmed ? decision.note : null
    };
  }).sort((a, b) => (a.findingId < b.findingId ? -1 : 1));
}

module.exports = { findIssues };
