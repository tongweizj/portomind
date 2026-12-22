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
