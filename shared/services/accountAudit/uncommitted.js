// 尚未入账的记录及其切换处理（#116 / Spec #115 M1）。它们不计入已入账覆盖核对。
// 导入预览本身不落库（每次由报表重新计算），因此没有可清点的预览记录：切换后一律在账户下重新预览。

const { idOf } = require('./facts');

/** 暂存端归入的目标账户：先按来源账户身份，缺来源时仅当原组合只对应一个映射才可判定。 */
function targetMappingOf(portfolioId, sourceAccountId, mappings) {
  if (sourceAccountId) {
    return mappings.find(({ target }) => target.sourceAccountId === sourceAccountId || target.mergedSourceAccountIds.includes(sourceAccountId))?.mappingId ?? null;
  }
  const candidates = mappings.filter(item => item.scopes.some(scope => portfolioId && scope.portfolioId === portfolioId));
  return candidates.length === 1 ? candidates[0].mappingId : null;
}

function listUncommitted(facts, mappings) {
  const entry = (kind, record, status, treatment, targetMappingId = null) => ({
    kind,
    id: String(record._id),
    status,
    portfolioId: idOf(record.portfolioId),
    sourceAccountId: idOf(record.sourceAccountId),
    treatment,
    targetMappingId
  });
  return [
    ...facts.pending.map(tx => entry('pending_transaction', tx, 'pending', 'settle_before_cutover')),
    ...facts.batches.filter(batch => batch.status !== 'committed').map(batch => entry(
      'import_batch', batch, String(batch.status), batch.status === 'rolled_back' ? 'preview_again' : 'settle_before_cutover'
    )),
    ...facts.legs.filter(leg => !['committed', 'discarded'].includes(leg.status)).map(leg => {
      if (leg.status !== 'staged') return entry('transfer_leg', leg, String(leg.status), 'settle_before_cutover');
      const mappingId = targetMappingOf(idOf(leg.portfolioId), idOf(leg.sourceAccountId), mappings);
      return entry('transfer_leg', leg, 'staged', mappingId ? 'continue_after_cutover' : 'decide_before_cutover', mappingId);
    })
  ];
}

module.exports = { listUncommitted };
