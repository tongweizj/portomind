// 核验摘要报告（#116）：只含汇总数字、代号（P-01 / A-01 / E-01）与末 4 位掩码。
// 组合名、别名、记录 id、文件名、备注、标的与金额一律不进入本报告；代号对照在 account-mapping.json。

const { mappingBlockers } = require('./mappingSchema');

const TREATMENT_TEXT = {
  settle_before_cutover: '切换前须收尾（完成或回滚导入）后重新核验',
  continue_after_cutover: '保持暂存，切换后在目标账户继续配对',
  preview_again: '未入账，切换后在账户下重新预览报表',
  decide_before_cutover: '目标账户无法判定，切换前须处理'
};
const STATUS_TEXT = { needs_confirmation: '待确认', confirmed: '已确认', informational: '仅记录' };

const table = (headers, rows) => (rows.length
  ? [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`, ...rows.map(row => `| ${row.map(cell => String(cell).replace(/\|/g, '\\|')).join(' | ')} |`)].join('\n')
  : '无。');
const day = value => (value ? value.slice(0, 10) : '—');

function renderReport(mapping) {
  const portfolioLabel = new Map(mapping.portfolios.map(item => [item.id, item.label]));
  const accountLabel = new Map(mapping.sourceAccounts.map(item => [item.id, item.label]));
  const portfolioOf = id => (id === null ? '（缺组合）' : portfolioLabel.get(id) || '（组合已不存在）');
  const accountOf = id => (id === null ? '无来源' : accountLabel.get(id) || '（账户已不存在）');
  const labels = (ids, of) => ids.map(of).join('、') || '—';
  const mask = last4 => (last4 ? `****${last4}` : '—');
  const { source, snapshot, summary, coverage } = mapping;
  const blockers = mappingBlockers(mapping);

  const placements = [
    ...mapping.mappings.map(item => [item, item.confirmation.status === 'confirmed' ? '已映射（用户确认）' : '已映射']),
    ...mapping.exceptions.map(item => [item, `例外 ${item.label}`])
  ];
  const scopeRows = placements.flatMap(([item, state]) => item.scopes.map(scope => [
    portfolioOf(scope.portfolioId), accountOf(scope.sourceAccountId), scope.transactionCount, day(scope.firstDate), day(scope.lastDate), state
  ])).sort((a, b) => (a.join() < b.join() ? -1 : 1));
  const targetOf = ({ target }) => (target.action === 'reuse'
    ? `沿用 ${accountOf(target.sourceAccountId)}${target.mergedSourceAccountIds.length ? `（合并 ${labels(target.mergedSourceAccountIds, accountOf)}）` : ''}`
    : '新建');

  const sections = [
    ['数据来源', [
      `- 部署：${source.deployment}；数据版本：${source.dataVersion}；库：${source.database}`,
      `- 快照：${source.snapshotLabel}，时点 ${source.snapshotAt}`,
      `- 快照指纹：\`${snapshot.fingerprint}\``,
      `- 映射版本：\`${mapping.mappingVersion}\`（schema v${mapping.schemaVersion}，${source.toolVersion}）；生成于 ${mapping.generatedAt}`,
      `- 方法：${source.queryMethod}；全库范围，未加日期或组合筛选`,
      '',
      table(['集合', '记录数', '状态'], snapshot.collections.map(item => [item.name, item.count, item.present ? '已读取' : '集合不存在（数据缺口）']))
    ].join('\n')],
    ['结论', blockers.length ? `**尚不可迁移**：${blockers.length} 项待处理（见「例外」「数据问题」「尚未入账」）。` : '没有待处理事项，映射可供迁移预演使用。'],
    ['概况', table(['对象', '统计'], [
      ['组合', `共 ${summary.portfolios.total}；有流水 ${summary.portfolios.withTransactions}；空 ${summary.portfolios.empty}；归档 ${summary.portfolios.archived}`],
      ['来源账户', `共 ${summary.sourceAccounts.total}；有流水 ${summary.sourceAccounts.withTransactions}；无流水 ${summary.sourceAccounts.withoutTransactions}；资料待补 ${summary.sourceAccounts.incomplete}`],
      ['流水', `共 ${summary.transactions.total}；已入账 ${summary.transactions.committed}（有来源 ${summary.transactions.withSourceAccount}，无来源 ${summary.transactions.withoutSourceAccount}）；未入账 ${summary.transactions.pending}`],
      ['导入批次', `共 ${summary.importBatches.total}；进行中 ${summary.importBatches.committing}；已提交 ${summary.importBatches.committed}；已回滚 ${summary.importBatches.rolledBack}`],
      ['证券划转配对', `完整 ${summary.pairs.transferComplete}；不完整 ${summary.pairs.transferIncomplete}`],
      ['换汇配对', `完整 ${summary.pairs.fxComplete}；不完整 ${summary.pairs.fxIncomplete}`],
      ['划转暂存端', `共 ${summary.transferLegs.total}；待配对 ${summary.transferLegs.staged}；处理中 ${summary.transferLegs.inFlight}；已入账 ${summary.transferLegs.committed}；已放弃 ${summary.transferLegs.discarded}`]
    ])],
    ['覆盖核对', [
      `数据库计数 ${coverage.databaseCount}；快照已入账 ${coverage.committedCount} = 映射 ${coverage.mappedCount} + 例外 ${coverage.exceptionCount}。`,
      `遗漏 ${coverage.missingIds.length}；重复 ${coverage.duplicatedIds.length}；多余 ${coverage.unexpectedIds.length}。结果：${coverage.ok ? '通过' : '未通过'}。`
    ].join('\n')],
    ['各组合流水来源', table(['组合', '来源账户', '流水数', '最早', '最晚', '归类'], scopeRows)],
    ['空组合', labels(mapping.emptyPortfolioIds, portfolioOf)],
    ['来源账户', table(['账户', '券商', '标识', '待补资料'], mapping.sourceAccounts.map(item => [
      item.label, item.broker || '缺失', mask(item.accountKeyLast4), item.missingFields.join('、') || '完整'
    ]))],
    ['映射', table(['目标账户', '原组合', '目标组合', '流水数', '待补资料', '身份依据', '确认'], mapping.mappings.map(item => [
      targetOf(item),
      labels([...new Set(item.scopes.map(scope => scope.portfolioId))], portfolioOf),
      item.targetPortfolioId === null ? '未分配' : portfolioOf(item.targetPortfolioId),
      item.transactionCount,
      item.missingFields.join('、') || '—',
      item.identityBasis.kind,
      item.confirmation.status === 'confirmed' ? '用户已确认' : '—'
    ]))],
    ['例外（须用户确认）', table(['编号', '原因', '涉及组合', '涉及账户', '流水数'], mapping.exceptions.map(item => [
      item.label, [...new Set(item.reasons.map(reason => reason.code))].join('、'), labels(item.portfolioIds, portfolioOf), labels(item.sourceAccountIds, accountOf), item.transactionCount
    ]))],
    ['数据问题', table(['代码', '说明', '记录数', '状态'], mapping.findings.map(item => [item.code, item.detail, item.recordIds.length, STATUS_TEXT[item.status]]))],
    ['尚未入账', [
      '导入预览不落库，没有可清点的预览记录；切换后一律在账户下重新预览。',
      '',
      table(['类型', '状态', '组合', '来源账户', '切换处理'], mapping.uncommitted.map(item => [
        item.kind, item.status, portfolioOf(item.portfolioId), accountOf(item.sourceAccountId), TREATMENT_TEXT[item.treatment]
      ]))
    ].join('\n')]
  ];
  if (mapping.decisions) {
    sections.push(['用户决议', `确认时间 ${mapping.decisions.confirmedAt}；落实例外 ${mapping.resolvedExceptions.length}；失效决议 ${mapping.decisions.staleExceptionIds.length + mapping.decisions.staleFindingIds.length}（对应内容已变化，须重新确认）。`]);
  }
  return `# 存量账户核验报告\n\n${sections.map(([title, body]) => `## ${title}\n\n${body}`).join('\n\n')}\n`;
}

module.exports = { renderReport };
