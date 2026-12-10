// 把用户对一条例外的决议落实为映射项（#116）。决议只能重新分配该例外已列出的流水与账户：
// 每笔流水恰好分到一个账户，每个现有来源账户恰好沿用或合并一次；任何遗漏、重复或越界都拒绝。

const { scopeOf } = require('./facts');
const { AccountAuditError } = require('./errors');

function resolveException(exception, decision, { facts, decisions, missingFieldsOf }) {
  const errors = [];
  const reject = message => errors.push(message);
  const scopeById = new Map(exception.scopes.map(scope => [scope.scopeId, scope]));
  const assigned = new Set();
  const usedAccounts = new Set();

  const useAccount = (id, key) => {
    if (!exception.sourceAccountIds.includes(id)) reject(`${key}：来源账户 ${id} 不在该例外内`);
    else if (usedAccounts.has(id)) reject(`${key}：来源账户 ${id} 被重复使用`);
    usedAccounts.add(id);
  };

  const keys = decision.accounts.map(item => item.key);
  if (new Set(keys).size !== keys.length) reject('账户 key 重复');

  const mappings = decision.accounts.map(item => {
    const merged = item.mergeSourceAccountIds || [];
    if (item.action === 'reuse') {
      if (item.sourceAccountId) useAccount(item.sourceAccountId, item.key);
      else reject(`${item.key}：沿用账户须给出 sourceAccountId`);
    } else if (item.sourceAccountId || merged.length) reject(`${item.key}：新建账户不能同时引用来源账户`);
    merged.forEach(id => useAccount(id, item.key));
    if (item.targetPortfolioId !== null && !facts.portfolioById.has(item.targetPortfolioId)) reject(`${item.key}：目标组合 ${item.targetPortfolioId} 不存在`);
    if (item.action === 'create' && !item.scopes.length) reject(`${item.key}：新建账户没有分配任何流水`);

    const scopes = item.scopes.map(({ scopeId, transactionIds }) => {
      const scope = scopeById.get(scopeId);
      if (!scope) { reject(`${item.key}：范围 ${scopeId} 不在该例外内`); return null; }
      const wanted = new Set(transactionIds || scope.transactionIds);
      const transactions = scope.transactions.filter(tx => wanted.has(String(tx._id)));
      if (!transactions.length || transactions.length !== wanted.size) reject(`${item.key}：范围 ${scopeId} 为空或含不属于它的流水`);
      for (const tx of transactions) {
        const id = String(tx._id);
        if (assigned.has(id)) reject(`${item.key}：流水 ${id} 被重复分配`);
        assigned.add(id);
      }
      return scopeOf(scope.portfolioId, scope.sourceAccountId, transactions);
    }).filter(Boolean);

    return {
      mappingId: `map:${exception.exceptionId}:${item.key}`,
      target: item.action === 'reuse'
        ? { action: 'reuse', sourceAccountId: item.sourceAccountId, createKey: null, mergedSourceAccountIds: [...merged].sort() }
        : { action: 'create', sourceAccountId: null, createKey: `create:${exception.exceptionId}:${item.key}`, mergedSourceAccountIds: [] },
      targetPortfolioId: item.targetPortfolioId,
      missingFields: missingFieldsOf(item.action === 'reuse' ? facts.accountById.get(item.sourceAccountId) : null),
      identityBasis: { kind: 'user_confirmation', detail: `用户确认例外 ${exception.exceptionId}` },
      confirmation: {
        status: 'confirmed', exceptionId: exception.exceptionId, confirmedBy: decisions.confirmedBy, confirmedAt: decisions.confirmedAt, note: decision.note
      },
      transactionCount: scopes.reduce((sum, scope) => sum + scope.transactionCount, 0),
      scopes
    };
  });

  const unassigned = exception.scopes.flatMap(scope => scope.transactionIds).filter(id => !assigned.has(id));
  if (unassigned.length) reject(`${unassigned.length} 笔流水未分配`);
  const unusedAccounts = exception.sourceAccountIds.filter(id => !usedAccounts.has(id));
  if (unusedAccounts.length) reject(`来源账户 ${unusedAccounts.join('、')} 未说明沿用或合并`);
  if (errors.length) throw new AccountAuditError('INVALID_DECISIONS', `例外 ${exception.exceptionId} 的决议无效：${errors.slice(0, 5).join('；')}`, errors);
  return mappings;
}

module.exports = { resolveException };
