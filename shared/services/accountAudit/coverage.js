// 覆盖与排他核对（#116）：以快照中的已入账流水为准，独立于归属判定过程重新清点。

/**
 * @param {string[]} committedIds 快照中全部已入账流水
 * @param {number} databaseCount 数据库侧独立计数
 */
function checkCoverage({ committedIds, databaseCount, mappings, exceptions }) {
  const idsIn = items => items.flatMap(item => item.scopes.flatMap(scope => scope.transactionIds));
  const mapped = idsIn(mappings);
  const excepted = idsIn(exceptions);
  const expected = new Set(committedIds);
  const seen = new Set();
  const duplicated = new Set();
  for (const id of [...mapped, ...excepted]) {
    if (seen.has(id)) duplicated.add(id);
    seen.add(id);
  }
  const missingIds = committedIds.filter(id => !seen.has(id));
  const unexpectedIds = [...seen].filter(id => !expected.has(id));
  return {
    committedCount: committedIds.length,
    databaseCount,
    mappedCount: mapped.length,
    exceptionCount: excepted.length,
    missingIds,
    duplicatedIds: [...duplicated],
    unexpectedIds,
    ok: !missingIds.length && !duplicated.size && !unexpectedIds.length && databaseCount === committedIds.length
  };
}

module.exports = { checkCoverage };
