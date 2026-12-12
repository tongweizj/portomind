// 迁移产出（TASK-123）。摘要报告只含代号（P-01 / A-01，与核验报告一致）、计数与结论；
// 组合名、记录 id、金额只出现在 JSON 文件中，须留在受控目录。

const fs = require('fs');
const path = require('path');

const table = (headers, rows) => (rows.length
  ? [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`, ...rows.map(row => `| ${row.map(cell => String(cell).replace(/\|/g, '\\|')).join(' | ')} |`)].join('\n')
  : '无。');

function mappingSection(mapping) {
  const portfolioLabel = new Map(mapping.portfolios.map(item => [item.id, item.label]));
  const accountLabel = new Map(mapping.sourceAccounts.map(item => [item.id, item.label]));
  const portfolioOf = id => (id === null ? '（缺组合）' : portfolioLabel.get(id) || '（组合已不存在）');
  return table(['原组合', '目标账户', '迁移后归属', '流水数', '待补资料', '确认'], mapping.mappings.map(({ target, scopes, targetPortfolioId, transactionCount, missingFields, confirmation }) => [
    [...new Set(scopes.map(scope => portfolioOf(scope.portfolioId)))].join('、') || '（没有流水）',
    target.action === 'create' ? '新建待补账户' : `沿用 ${accountLabel.get(target.sourceAccountId)}${target.mergedSourceAccountIds.length ? `，合并 ${target.mergedSourceAccountIds.map(id => accountLabel.get(id)).join('、')}` : ''}`,
    targetPortfolioId === null ? '未分配' : portfolioOf(targetPortfolioId),
    transactionCount,
    missingFields.join('、') || '—',
    confirmation.status === 'confirmed' ? '用户已确认' : '—'
  ]));
}

const STATUS_TEXT = {
  ready: '可以迁移', blocked: '**不可迁移**：见下方待处理事项', already_applied: '该映射已迁移完成，重跑不会写入', in_progress: '该映射的迁移中断在半途：重跑 apply 继续，或 rollback',
  applied: '迁移完成，核对通过；账本仍冻结，待放行', open: '已放行写入', rolled_back: '已回退，账本仍冻结，待放行', preview: '回退预览，没有写入',
  verified: '核对通过', failed: '**未通过**：账本保持冻结'
};

/** @param {object} result { command, status, mapping, drifts?, blockers?, steps?, notices?, verification?, newer?, run?, error? } */
function renderReport(result) {
  const { command, status, mapping, run, error } = result;
  const sections = [['结论', [
    `- 命令：${command}；结果：${STATUS_TEXT[status] || status}${error ? `（${error.code}：${error.message}）` : ''}`,
    ...(mapping ? [
      `- 映射版本：\`${mapping.mappingVersion}\`；快照：${mapping.source.snapshotLabel}，时点 ${mapping.source.snapshotAt}，指纹 \`${mapping.snapshot.fingerprint}\``,
      `- 覆盖：已入账 ${mapping.coverage.committedCount} 笔，映射 ${mapping.coverage.mappedCount} 笔，例外 ${mapping.coverage.exceptionCount} 笔`
    ] : []),
    ...(run ? [`- 迁移记录：\`${run._id}\`；备份：${run.backup}；冻结于 ${new Date(run.frozenAt).toISOString()}`] : [])
  ].join('\n')]];
  if (mapping) sections.push(['映射', mappingSection(mapping)]);
  if (result.blockers) sections.push(['待处理事项', table(['类型', '编号', '说明'], result.blockers.map(item => [item.type, item.id, item.detail]))]);
  if (result.drifts) {
    sections.push(['与核验快照的差异', result.drifts.length
      ? `${table(['集合', '变化', '记录数', '涉及范围', '说明'], result.drifts.map(item => [item.collection, item.kind, item.ids.length || '未知', item.scopeIds.length || '—', item.detail]))}\n\n记录 id 与范围见 \`details.json\`。请以当前数据重新核验，并核对受影响的映射。`
      : '无，内容与快照一致。']);
  }
  if (result.steps) sections.push(['写入范围', table(['步骤', '记录数'], result.steps.map(item => [item.name, item.count]))]);
  if (result.notices?.length) sections.push(['提示', result.notices.map(item => `- ${item}`).join('\n')]);
  if (result.verification) {
    const { checks, missing, issues, comparablePortfolioIds, changedPortfolioIds, precision, valuation } = result.verification;
    sections.push(['核对', [
      table(['项目', '预期', '实际', '差异', '结果'], checks.map(item => [item.title, item.expected ?? '缺项', item.actual ?? '缺项', item.differences.length, item.ok ? '通过' : '**未通过**'])),
      '',
      `- 估值时点 ${valuation.asOf}；金额精度 ±${precision.money}，份额精度 ±${precision.quantity}，历史按 ${precision.historyInterval} 抽查。`,
      `- 可与旧账本直接比较的组合 ${comparablePortfolioIds.length} 个；归属有变化、按最终成员账户计算预期的组合 ${changedPortfolioIds.length} 个。`,
      `- 缺价或缺汇率而未计入家庭总额的（账户, 币种）${missing.length} 项；账本本身不成立的标的 ${issues.length} 个（迁移前后相同）。`
    ].join('\n')]);
  }
  if (result.newer) sections.push(['迁移之后的改动', result.newer.length
    ? `${table(['集合', '变化', '字段'], result.newer.map(item => [item.collection, item.kind, item.fields.join('、') || '—']))}\n\n完整内容见 \`newer-changes.json\`。`
    : '无。']);
  return `# 账本迁移报告\n\n${sections.map(([title, body]) => `## ${title}\n\n${body}`).join('\n\n')}\n`;
}

/** 写入受控目录（由 accountAudit/output.prepareOutputDirectory 准备）。 */
function writeReport(directory, result) {
  const { mapping, correspondence, newer, verification, drifts, blockers, error } = result;
  const files = { 'migration-report.md': renderReport(result) };
  const json = (name, value) => { files[name] = `${JSON.stringify(value, null, 2)}\n`; };
  if (correspondence) json('correspondence.json', { mappingVersion: mapping?.mappingVersion, runId: result.run?._id ?? null, transactions: correspondence });
  if (verification) json('verification.json', verification);
  if (newer?.length) json('newer-changes.json', newer);
  if (drifts?.length || blockers?.length || error) json('details.json', { blockers, drifts, error: error ? { code: error.code, details: error.details } : null });
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(directory, name), content, { flag: 'wx', mode: 0o600 });
  return Object.keys(files);
}

module.exports = { renderReport, writeReport };
