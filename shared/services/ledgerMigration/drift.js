// 定位「核验快照」与「目标库当前内容」的差异（TASK-123）。纯函数。
// 映射文件只带集合摘要、范围摘要与记录 id，没有逐条内容：新增与删除可精确到记录；
// 修改精确到流水范围，并用快照时点之后的 updatedAt 列出最可能的记录。

const { collectFacts, scopeOf, idOf } = require('../accountAudit/facts');

const REVIEW = '请以当前数据重新运行存量核验，并重新核对受影响的映射';

/**
 * @param {object} mapping 已校验的映射
 * @param {object} snapshot readSnapshot 的结果
 * @returns {Array<{ collection, kind: 'added'|'removed'|'modified', ids: string[], scopeIds: string[], detail: string }>}
 *   空数组即与快照一致（集合从不存在变为空集合不算变化）。
 */
function locateDrift(mapping, snapshot) {
  const expected = new Map(mapping.snapshot.collections.map(item => [item.name, item]));
  const changed = new Set(snapshot.collections
    .filter(item => item.count !== expected.get(item.name)?.count || item.hash !== expected.get(item.name)?.hash).map(item => item.name));
  if (!changed.size) return [];

  const facts = collectFacts(snapshot);
  const since = Date.parse(mapping.source.snapshotAt);
  const touched = docs => docs.filter(doc => Date.parse(doc.updatedAt ?? doc.createdAt) > since).map(doc => String(doc._id));
  const drifts = [];
  const add = (collection, kind, ids, detail, scopeIds = []) => {
    if (ids.length || scopeIds.length) drifts.push({ collection, kind, ids, scopeIds, detail });
  };
  const compareIds = (collection, known, current, scopesOf = () => []) => {
    const now = new Set(current);
    const before = new Set(known);
    const added = current.filter(id => !before.has(id));
    const removed = known.filter(id => !now.has(id));
    add(collection, 'added', added, '快照之后新增', scopesOf(added));
    add(collection, 'removed', removed, '快照之后删除', scopesOf(removed));
  };

  if (changed.has('transactions')) {
    const scopes = [...mapping.mappings, ...mapping.exceptions].flatMap(item => item.scopes);
    const scopeOfId = new Map([
      ...facts.scopes.flatMap(scope => scope.transactionIds.map(id => [id, scope.scopeId])),
      ...scopes.flatMap(scope => scope.transactionIds.map(id => [id, scope.scopeId]))
    ]);
    const known = [...scopes.flatMap(scope => scope.transactionIds), ...mapping.uncommitted.filter(item => item.kind === 'pending_transaction').map(item => item.id)];
    compareIds('transactions', known, snapshot.data.transactions.map(doc => String(doc._id)),
      ids => [...new Set(ids.map(id => scopeOfId.get(id)).filter(Boolean))]);
    const byId = new Map(facts.committed.map(tx => [String(tx._id), tx]));
    for (const scope of scopes) {
      const present = scope.transactionIds.filter(id => byId.has(id)).map(id => byId.get(id));
      if (present.length !== scope.transactionIds.length) continue;
      if (scopeOf(idOf(scope.portfolioId), idOf(scope.sourceAccountId), present).contentHash === scope.contentHash) continue;
      const likely = touched(present);
      add('transactions', 'modified', likely.length ? likely : scope.transactionIds,
        likely.length ? '该范围内的流水在快照之后被修改' : '该范围内有流水被修改，没有更新时间可供缩小范围', [scope.scopeId]);
    }
  }

  // 代号（label）随集合内容重排，不作为差异
  const compareListed = (collection, listed, current, docs) => {
    compareIds(collection, listed.map(item => item.id), current.map(item => item.id));
    const before = new Map(listed.map(item => [item.id, JSON.stringify({ ...item, label: null })]));
    const modified = current.filter(item => before.has(item.id) && before.get(item.id) !== JSON.stringify({ ...item, label: null })).map(item => item.id);
    add(collection, 'modified', [...new Set([...modified, ...touched(docs).filter(id => before.has(id))])], '快照之后被修改');
  };
  if (changed.has('portfolios')) compareListed('portfolios', mapping.portfolios, facts.portfolios, snapshot.data.portfolios);
  if (changed.has('sourceaccounts')) compareListed('sourceaccounts', mapping.sourceAccounts, facts.sourceAccounts, snapshot.data.sourceAccounts);
  for (const [name, docs, kind] of [
    ['importbatches', snapshot.data.importBatches, 'import_batch'], ['transferlegs', snapshot.data.transferLegs, 'transfer_leg']
  ]) {
    if (!changed.has(name)) continue;
    const present = new Set(docs.map(doc => String(doc._id)));
    add(name, 'removed', mapping.uncommitted.filter(item => item.kind === kind && !present.has(item.id)).map(item => item.id), '快照之后删除');
    add(name, 'modified', touched(docs), '快照之后新增或修改');
  }

  // 摘要不同但上面的线索都没有命中（如组合的目标配置没有更新时间）：至少指出集合
  for (const name of changed) {
    if (drifts.some(item => item.collection === name)) continue;
    const { count } = snapshot.collections.find(item => item.name === name);
    drifts.push({
      collection: name, kind: 'modified', ids: [], scopeIds: [],
      detail: `集合内容与快照不同（记录数 ${expected.get(name)?.count ?? 0} → ${count}），无法从映射定位到具体记录`
    });
  }
  return drifts;
}

module.exports = { locateDrift, REVIEW };
