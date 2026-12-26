// 年度资产比较（#245）的纯展示口径：年份归一、原因文案、增减方向与账户名。金额由服务端计算。
import { formatCnyFixed } from './householdDisplay.js';

export const ANNUAL_VIEWS = Object.freeze([
  { key: 'day', label: '按日查看' },
  { key: 'year', label: '年度比较' },
]);

export function normalizeCalendarView(raw) {
  return raw === 'year' ? 'year' : 'day';
}

/** 家庭当前年只取家庭日读数的 today（家庭时区）；读数未加载或缺失时返回 null，不回落本机时钟。 */
export function familyCurrentYear(reading) {
  const match = /^(\d{4})-\d{2}-\d{2}$/.exec(reading?.today ?? '');
  return match ? Number(match[1]) : null;
}

/** URL 的 year 必须是整数；缺失/非法时选家庭当前年。 */
export function normalizeAnnualYear(raw, currentYear) {
  const value = Number(raw);
  return raw !== null && raw !== '' && Number.isInteger(value) && value >= 1000 && value <= currentYear
    ? value
    : currentYear;
}

/** 年度页选年：家庭当前年未取得时返回 null（不请求、不写 URL）；否则按 URL 年份归一。 */
export function resolveAnnualYear(raw, reading) {
  const currentYear = familyCurrentYear(reading);
  return currentYear === null ? null : normalizeAnnualYear(raw, currentYear);
}

/** 年份选项：家庭当前年向前 20 年，当年在最前。 */
export function annualYearOptions(currentYear) {
  return Array.from({ length: 21 }, (_, index) => currentYear - index);
}

export function annualAccountLabel({ broker, accountName }) {
  return broker ? `${broker} · ${accountName}` : accountName;
}

export function annualDeltaText(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  if (value > 0) return `增加 ${formatCnyFixed(value)}`;
  if (value < 0) return `减少 ${formatCnyFixed(-value)}`;
  return '持平';
}

export function annualDeltaTone(value) {
  if (value > 0) return 'up';
  if (value < 0) return 'down';
  return 'flat';
}

/** 不可比较原因与下一步。只解释服务端给定的原因码与年份，不自行补日期或金额。 */
export function annualUnavailableText({ year, reason, addedAccounts = [], removedAccounts = [] }) {
  if (reason === 'NO_START_VALUATION') {
    return {
      detail: `上一年（${year - 1}）没有估值数据齐全的日期，无法取得期初金额。`,
      next: `到运维中心「资产数据」补齐 ${year - 1} 年的日终估值后再比较。`,
    };
  }
  if (reason === 'NO_END_VALUATION') {
    return {
      detail: `所选年份（${year}）没有估值数据齐全的日期，无法取得期末金额。`,
      next: '补齐当年日终估值，或改选一个已有完整估值的年份。',
    };
  }
  return {
    detail: `两端没有共同覆盖的可比账户：期初 ${removedAccounts.length} 户、期末 ${addedAccounts.length} 户，交集为空。`,
    next: '新增或移出的账户不参与差额，请选择有共同账户覆盖的年份。',
  };
}
