// #194：可续办导入批次的纯展示逻辑。批次状态、进度与「是否仍有确认范围」都由服务端（#183）给出，
// 这里只做文案映射与请求 / 响应形状转换，不判断哪些行可以入账。

export const ROW_STATUS_LABELS = Object.freeze({
  written: '已入账',
  duplicate: '文件内重复',
  skipped: '已跳过',
  staged: '暂存待配对',
  needs_review: '待核对',
  error: '错误',
  ready: '可入账',
  approved_pending: '已确认待写入',
});

export const ROW_STATUS_STYLES = Object.freeze({
  written: 'text-emerald-700',
  ready: 'text-emerald-700',
  approved_pending: 'text-blue-700',
  staged: 'text-indigo-700',
  needs_review: 'text-amber-700',
  error: 'text-red-700',
  duplicate: 'text-gray-500',
  skipped: 'text-gray-500',
});

export const SESSION_STATUS_LABELS = Object.freeze({ open: '进行中', completed: '已完成', closed: '已关闭' });

// 状态计数的展示顺序：已入账与余项在前
export const STATUS_COUNT_ORDER = Object.freeze([
  'written', 'approved_pending', 'ready', 'staged', 'needs_review', 'error', 'duplicate', 'skipped',
]);

/** 页面 state → PUT decisions 的请求体。空时区 / 空修正显式清除（服务端：'' 与 null 均表示未设置）。 */
export function decisionsPatchOf({ resolutions, symbolMap, timeZone, mapping, corrections }) {
  return {
    resolutions: resolutions || {},
    symbolMap: symbolMap || {},
    timeZone: timeZone || '',
    ...(mapping ? { mapping } : {}),
    corrections: corrections
      ? { name: corrections.name, encoding: 'text', content: corrections.text }
      : null,
    partial: true,
  };
}

/** 批次视图 → 页面输入 state（重新打开批次时恢复；原文件不回传，只显示文件名）。 */
export function hydrateFromSession(view) {
  const decisions = view?.decisions || {};
  return {
    format: view.format,
    fileName: view.fileName || '',
    resolutions: decisions.resolutions || {},
    symbolMap: decisions.symbolMap || {},
    timeZone: decisions.timeZone || '',
    mapping: decisions.mapping || view.preview?.mapping || null,
    corrections: decisions.corrections
      ? { name: decisions.corrections.name || '', text: decisions.corrections.content || '' }
      : null,
  };
}

/** 分批进度：服务端 progress 为 null（尚未确认）时返回 null。 */
export function progressOf(view) {
  const progress = view?.progress;
  if (!progress || !progress.total) return null;
  const percent = Math.min(100, Math.round((progress.written / progress.total) * 100));
  return { ...progress, percent, done: progress.remaining === 0 && progress.needsRecheck === 0 };
}

/** 本次确认的写入摘要句（commit 响应的 written / interrupted / progress）。 */
export function describeCommit(response) {
  if (!response?.written) return null;
  const { added, updated, staged, chunks } = response.written;
  const parts = [`新增 ${added} 条`];
  if (updated) parts.push(`更新 ${updated} 条`);
  if (staged) parts.push(`暂存待配对 ${staged} 端`);
  let text = `本次写入 ${chunks} 批：${parts.join('、')}。`;
  if (response.interrupted) text += `写入中断（${response.interrupted.message}），已写入部分不会重复，点击「继续写入」续办。`;
  return text;
}

// ── #195：已核实的标的映射 ──
export const EVIDENCE_SOURCE_LABELS = Object.freeze({
  report_description: '报表描述',
  statement: '月结单',
  instrument: '证券资料',
  manual: '人工核实',
});

/** 映射依据的一行文案：来源 · 凭据说明（备注）。缺项如实显示。 */
export function evidenceText(evidence) {
  if (!evidence) return '无依据记录';
  const label = EVIDENCE_SOURCE_LABELS[evidence.source] || evidence.source || '未知来源';
  return `${label} · ${evidence.reference || '—'}${evidence.note ? `（${evidence.note}）` : ''}`;
}

/** 预览行上「采用了已核实映射」的回查文案；显式 symbolMap 或无映射为 null。 */
export function mappingSourceText(row) {
  const source = row?.symbolMapSource;
  if (source?.type !== 'verified') return null;
  return `已核实映射 ${row.candidate?.mappedFrom ?? row.symbolMapKey} → ${source.assetSymbol}；依据 ${evidenceText(source.evidence)}`;
}

/** 确认失效的原因文案（服务端 approvalInvalidated.reason）。 */
export function invalidationReasonText(reason) {
  if (reason === 'symbol-mapping-saved') return '已保存或更新标的映射';
  if (reason === 'symbol-mapping-removed') return '已删除标的映射';
  if (typeof reason === 'string' && reason.startsWith('opening-')) return '结单期初已变化';
  return '账本或设置已变化';
}

/** 报表键（代码@币种）的币种与资产币种不同时，才需要（也才允许）声明跨币种（#224）。 */
export function canDeclareCrossCurrency(key, assetCurrency) {
  const keyCurrency = String(key || '').includes('@') ? String(key).split('@').at(-1) : null;
  return Boolean(keyCurrency && assetCurrency && keyCurrency !== assetCurrency);
}

/** 保存映射表单 → PUT symbol-mappings 请求体；依据凭据说明必填。 */
export function mappingPayloadOf({ format, key, assetSymbol, source, reference, note, crossCurrency }) {
  const evidence = { source, reference: String(reference || '').trim(), ...(String(note || '').trim() && { note: String(note).trim() }) };
  return { format, key, assetSymbol, evidence, ...(crossCurrency && { crossCurrency: true }) };
}

/**
 * #220：映射读写与保存使用的报表格式。已有批次（sessionId）时只认服务端批次视图返回的 format；
 * 视图尚未取得（或属于别的批次）时返回 null，调用方须暂停映射操作。无批次时才用页面所选格式。
 */
export function effectiveBatchFormat({ sessionId, sessionView, selectedFormat }) {
  if (!sessionId) return selectedFormat || null;
  return sessionView && sessionView.sessionId === sessionId && sessionView.format ? sessionView.format : null;
}
