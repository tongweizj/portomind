// 归属判定（#116 / Spec #115 M1）。
//
// 把旧组合与来源账户当作图的节点，按「同一范围的流水」和「歧义证据」连边；每个连通分量要么
// 毫无歧义（一个组合 ≤ 一个账户）→ 自动映射，要么整体成为一条例外，等用户确认。
// 分量互不相交，所以每笔已入账流水天然只落在一处；coverage.js 再独立核对一次。

const { TRANSFER_ACTIONS } = require('../../constants/transaction.constants');
const { digest } = require('./digest');
const { idOf, groupBy } = require('./facts');

const PORTFOLIO_NONE = 'none';
const portfolioNode = id => `p:${id || PORTFOLIO_NONE}`;
const accountNode = id => `a:${id}`;
// standard 是通用格式，不指示券商；'other' 是「未说明券商」，不构成证据
const BROKER_FORMATS = Object.freeze(['wealthsimple', 'questrade']);

class Components {
  constructor() { this.parent = new Map(); }

  find(node) {
    if (!this.parent.has(node)) this.parent.set(node, node);
    let root = node;
    while (this.parent.get(root) !== root) root = this.parent.get(root);
    this.parent.set(node, root);
    return root;
  }

  join(a, b) { this.parent.set(this.find(a), this.find(b)); }
}

const knownBroker = broker => (broker && broker !== 'other' ? broker : null);
const normalizedAlias = alias => String(alias || '').normalize('NFKC').toLowerCase().replace(/[\s\-_·.]/g, '');

/** 两个账户记录的身份关系：same 同一标识 / possible 迹象相同但无法证明 / null 可证明不同或无迹象。 */
function identityRelation(a, b, identityById) {
  const [{ hash: hashA, last4: last4A }, { hash: hashB, last4: last4B }] = [identityById.get(a.id), identityById.get(b.id)];
  if (hashA && hashA === hashB) return 'same';
  const sameLast4 = Boolean(last4A) && last4A === last4B;
  const sameAlias = Boolean(normalizedAlias(a.alias)) && normalizedAlias(a.alias) === normalizedAlias(b.alias);
  if (!sameLast4 && !sameAlias) return null;
  if (last4A && last4B && !sameLast4) return null;
  if (knownBroker(a.broker) && knownBroker(b.broker) && a.broker !== b.broker) return null;
  // 哈希含券商前缀：同券商的两个不同哈希即两个不同账号
  if (a.broker && a.broker === b.broker && hashA && hashB) return null;
  return 'possible';
}

/** 没有流水支撑、只见于现有或历史归属 / 批次 / 暂存端的「账户 × 组合」联系。 */
function historicalLinks(facts) {
  const links = new Map();
  const add = (portfolioId, accountId) => {
    if (facts.portfolioById.has(portfolioId) && facts.accountById.has(accountId)) links.set(`${portfolioId}|${accountId}`, { portfolioId, accountId });
  };
  for (const account of facts.sourceAccounts) [account.portfolioId, ...account.historicalPortfolioIds].forEach(pid => add(pid, account.id));
  for (const record of [...facts.batches, ...facts.legs]) add(idOf(record.portfolioId), idOf(record.sourceAccountId));
  return [...links.values()];
}

function brokerEvidence(scope, siblings, facts) {
  const formats = new Set(scope.transactions.map(tx => tx.source?.format).filter(format => BROKER_FORMATS.includes(format)));
  if (!formats.size) return new Set();
  const accountIds = scope.sourceAccountId ? [scope.sourceAccountId] : siblings.map(item => item.sourceAccountId).filter(Boolean);
  for (const id of accountIds) {
    const broker = knownBroker(facts.accountById.get(id)?.broker);
    if (broker) formats.add(broker);
  }
  return formats;
}

/** 全部歧义证据：每条给出原因代码、说明及涉及的组合 / 来源账户。 */
function findAmbiguities(facts, flags) {
  const reasons = [];
  const add = (code, detail, portfolioIds, sourceAccountIds) => reasons.push({
    code, detail, portfolioIds: [...new Set(portfolioIds)].sort(), sourceAccountIds: [...new Set(sourceAccountIds)].sort()
  });
  const byPortfolio = groupBy(facts.scopes, scope => scope.portfolioId || PORTFOLIO_NONE);
  const byAccount = groupBy(facts.scopes.filter(scope => scope.sourceAccountId), scope => scope.sourceAccountId);

  for (const [key, scopes] of byPortfolio) {
    const accountIds = scopes.map(scope => scope.sourceAccountId).filter(Boolean);
    if (key === PORTFOLIO_NONE) add('ORPHAN_PORTFOLIO', '流水没有组合归属', [], accountIds);
    else if (!facts.portfolioById.has(key)) add('ORPHAN_PORTFOLIO', '流水引用的组合已不存在', [key], accountIds);
    if (accountIds.length > 1) add('MULTIPLE_ACCOUNTS_IN_PORTFOLIO', `同一组合的流水来自 ${accountIds.length} 个来源账户`, [key], accountIds);
  }
  for (const [accountId, scopes] of byAccount) {
    const portfolioIds = scopes.map(scope => scope.portfolioId).filter(Boolean);
    if (!facts.accountById.has(accountId)) add('ORPHAN_SOURCE_ACCOUNT', '流水引用的来源账户已不存在', portfolioIds, [accountId]);
    const current = facts.accountById.get(accountId)?.portfolioId;
    if (current && portfolioIds.some(id => id !== current)) add('CURRENT_PORTFOLIO_CONFLICT', '账户当前归属的组合与其流水所在组合不同', portfolioIds, [accountId]);
    if (scopes.length > 1) add('SHARED_SOURCE_ACCOUNT', `同一来源账户的流水分布在 ${scopes.length} 个组合`, portfolioIds, [accountId]);
  }
  for (const scope of facts.scopes) {
    const evidence = brokerEvidence(scope, byPortfolio.get(scope.portfolioId || PORTFOLIO_NONE), facts);
    const ids = [[scope.portfolioId].filter(Boolean), [scope.sourceAccountId].filter(Boolean)];
    if (evidence.size > 1) add('BROKER_EVIDENCE_CONFLICT', `报表格式与账户券商指向不同券商（${[...evidence].sort().join('、')}）`, ...ids);
    if (!scope.sourceAccountId) continue;
    // 划转的对端流水由另一账户的批次共同入账，批次账户不同属正常
    const conflicting = scope.transactions.filter(tx => {
      const batchAccountId = idOf(facts.batchById.get(idOf(tx.source?.importBatchId))?.sourceAccountId);
      return batchAccountId && batchAccountId !== scope.sourceAccountId && !TRANSFER_ACTIONS.includes(tx.action);
    });
    if (conflicting.length) add('SOURCE_EVIDENCE_CONFLICT', `${conflicting.length} 笔流水的来源账户与其导入批次的来源账户不一致`, ...ids);
  }
  for (const pair of facts.pairs) {
    const [a, b] = pair.legs;
    if (pair.family !== 'transfer' || !pair.complete) continue;
    if (idOf(a.portfolioId) === idOf(b.portfolioId) && idOf(a.sourceAccountId) === idOf(b.sourceAccountId)) {
      add('SELF_TRANSFER', '划转两端记在同一组合的同一账户，可能实际涉及两个账户', [idOf(a.portfolioId)].filter(Boolean), [idOf(a.sourceAccountId)].filter(Boolean));
    }
  }
  for (const { portfolioId, accountId } of historicalLinks(facts)) {
    const scopes = byPortfolio.get(portfolioId) || [];
    if (scopes.some(scope => scope.sourceAccountId === accountId) || !scopes.some(scope => !scope.sourceAccountId)) continue;
    add('UNPROVEN_ACCOUNT_LINK', '来源账户与组合有归属、批次或暂存记录上的关联，但该组合的无来源流水不能证明属于它', [portfolioId], [accountId]);
  }
  facts.sourceAccounts.forEach((a, index) => facts.sourceAccounts.slice(index + 1).forEach(b => {
    const relation = identityRelation(a, b, facts.identityById);
    if (relation === 'same') add('DUPLICATE_ACCOUNT_IDENTITY', '两条来源账户记录的账户标识相同', [], [a.id, b.id]);
    if (relation === 'possible') add('POSSIBLE_DUPLICATE_ACCOUNT', '两条来源账户记录的末 4 位或别名相同，不足以认定同一账户', [], [a.id, b.id]);
  }));
  for (const flag of flags) add('USER_FLAGGED', flag.note, flag.portfolioIds, flag.sourceAccountIds);
  return [...new Map(reasons.map(reason => [digest(reason), reason])).values()];
}

/** 自动映射与例外。每个来源账户、每个有流水的组合、每笔已入账流水恰好属于一个分量。 */
function attribute(facts, flags = []) {
  const reasons = findAmbiguities(facts, flags);
  const components = new Components();
  const nodesOf = item => [...item.portfolioIds.map(portfolioNode), ...item.sourceAccountIds.map(accountNode)];
  for (const account of facts.sourceAccounts) components.find(accountNode(account.id));
  for (const scope of facts.scopes) {
    const node = portfolioNode(scope.portfolioId);
    components.find(node);
    if (scope.sourceAccountId) components.join(node, accountNode(scope.sourceAccountId));
  }
  for (const reason of reasons) {
    const nodes = nodesOf(reason);
    nodes.forEach(node => components.join(nodes[0], node));
  }

  const groups = new Map();
  const groupOf = node => {
    const root = components.find(node);
    if (!groups.has(root)) groups.set(root, { portfolioIds: new Set(), sourceAccountIds: new Set(), scopes: [], reasons: [] });
    return groups.get(root);
  };
  for (const account of facts.sourceAccounts) groupOf(accountNode(account.id)).sourceAccountIds.add(account.id);
  for (const scope of facts.scopes) groupOf(portfolioNode(scope.portfolioId)).scopes.push(scope);
  for (const reason of reasons) groupOf(nodesOf(reason)[0] || portfolioNode(null)).reasons.push(reason);
  for (const group of groups.values()) {
    const referenced = [...group.scopes.map(scope => scope.portfolioId), ...group.reasons.flatMap(reason => reason.portfolioIds)];
    referenced.filter(id => facts.portfolioById.has(id)).forEach(id => group.portfolioIds.add(id));
  }

  const plain = [...groups.values()].map(group => ({
    portfolioIds: [...group.portfolioIds].sort(),
    sourceAccountIds: [...group.sourceAccountIds].sort(),
    scopes: [...group.scopes].sort((a, b) => (a.scopeId < b.scopeId ? -1 : 1)),
    reasons: [...group.reasons].sort((a, b) => (digest(a) < digest(b) ? -1 : 1))
  }));
  return { settled: plain.filter(group => !group.reasons.length), ambiguous: plain.filter(group => group.reasons.length) };
}

module.exports = { attribute };
