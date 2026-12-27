// 操作建议页 · 检查记录的展示口径（#262）。
// 时间统一按记录保存的家庭时区展示；金额/比例缺省显示「—」，不按 0 猜测。

export const CHECK_SOURCE_LABELS = Object.freeze({ MANUAL: '手动检查', DAILY: '日终巡检' });
export const CHECK_LEVEL_LABELS = Object.freeze({ asset_class: '按资产大类', asset: '按单项资产' });
export const REVIEW_STATUS_LABELS = Object.freeze({ reviewed: '已复查', pending: '待复查' });

export function sourceLabel(source) {
  return CHECK_SOURCE_LABELS[source] || source || '—';
}

export function levelLabel(level) {
  return CHECK_LEVEL_LABELS[level] || '未设置';
}

export function dateTimeParts(value, timeZone = 'America/Toronto') {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { date: '—', time: '—' };
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
  } catch {
    parts = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(date);
  }
  const map = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return { date: `${map.year}-${map.month}-${map.day}`, time: `${map.hour}:${map.minute}` };
}

export function reviewStatus(record) {
  if (record?.reviewedAt) {
    const { date } = dateTimeParts(record.reviewedAt, record.timeZone);
    return { key: 'reviewed', label: REVIEW_STATUS_LABELS.reviewed, date };
  }
  return { key: 'pending', label: REVIEW_STATUS_LABELS.pending, date: null };
}

export function percentText(value, digits = 1) {
  return value == null ? '—' : `${Number(value).toFixed(digits)}%`;
}

export function signedDeltaText(value, digits = 1) {
  if (value == null) return '—';
  const number = Number(value);
  const abs = Math.abs(number).toFixed(digits);
  if (number > 0) return `+${abs} 个百分点`;
  if (number < 0) return `−${abs} 个百分点`;
  return `${abs} 个百分点`;
}

export function moneyText(value, currency) {
  if (value == null) return '—';
  const amount = Number(value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency ? `${currency} ${amount}` : amount;
}

export function allocationRows(snapshot) {
  return Array.isArray(snapshot?.rows) ? snapshot.rows : [];
}

export function triggerRows(snapshot) {
  return Array.isArray(snapshot?.triggers) ? snapshot.triggers : [];
}

export function reasonSummary(record) {
  if (!record) return '';
  if (record.reasonSummary) return record.reasonSummary;
  const causes = triggerRows(record.snapshot).map(trigger => trigger.cause).filter(Boolean);
  return causes.join(' · ') || record.verdict || record.snapshot?.verdict || '';
}
