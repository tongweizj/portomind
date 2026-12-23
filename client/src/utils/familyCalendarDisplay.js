// 家庭资产日历（#233）的展示口径。日界、归日与金额全部来自服务端，这里只做文案与日期翻页。
// 本文件只依赖同样无依赖的展示工具，便于 node --test 直接引用。
import { formatCnyFixed, INCOMPLETE_TEXT } from './householdDisplay.js';

const shift = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

/** 相邻可查日期：以返回的读数为准，当天尚未结束即没有后一日。 */
export function adjacentDates({ date, finished }) {
  return { previous: shift(date, -1), next: finished ? shift(date, 1) : null };
}

/** 原币金额：两位小数；null 是「待核对」，不是 0。 */
export function amountText(value) {
  if (value == null) return '待核对';
  return Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** 份额 / 单价：保留至多 6 位小数。 */
export function numberText(value) {
  return value == null ? '待核对' : Number(value).toLocaleString('en-US', { maximumFractionDigits: 6 });
}

export function clockText(instant, timeZone) {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(new Date(instant));
}

export function readingText({ finished, timeZone, cutoff }) {
  return finished ? `日终读数（${timeZone}）` : `当日尚未结束，读数截至 ${clockText(cutoff, timeZone)}（${timeZone}）`;
}

// ── #234 按日估值 ──

/** 账户、组合与家庭金额：估值不完整时只把可核对的部分标为「已知」。 */
export function dayAmountText({ cnyValue, valuedCnyValue, totalCny, incomplete }) {
  if (!incomplete) return formatCnyFixed(cnyValue ?? totalCny);
  const known = valuedCnyValue ?? totalCny;
  return known == null ? INCOMPLETE_TEXT : `已知 ${formatCnyFixed(known)}（估值不完整）`;
}

export function priceStatusText({ priceStatus, priceDate, expectedDate, lastQuote, currency }) {
  if (priceStatus === 'current') return '当日收盘';
  if (priceStatus === 'carried') return `沿用 ${priceDate} 报价`;
  if (priceStatus === 'awaiting') return `暂沿用 ${priceDate} 报价（新收盘价尚未到采集时点）`;
  if (priceStatus === 'unconfirmed') return `沿用 ${priceDate} 报价（开休市状态待核对）`;
  if (priceStatus === 'overdue') {
    return `应到未到（应有 ${expectedDate}）；最近 ${lastQuote.price} ${currency} @ ${lastQuote.date}，未采用`;
  }
  return '缺报价';
}

export const rateText = ({ currency, rate }) => (currency === 'CNY' || rate == null ? '—' : `1 ${currency} = ${rate} CNY`);

export function rateStatusText({ currency, rateStatus, rateDate, rateBasis, lastRate }) {
  if (currency === 'CNY') return '—';
  if (rateStatus === 'overdue') return `应到未到；最近 ${lastRate.rate} @ ${lastRate.date}，未采用`;
  if (rateStatus === 'missing') return '缺汇率';
  const text = rateStatus === 'current' ? '当日' : `沿用 ${rateDate} 报价`;
  return rateBasis === 'sync' ? `${text}（仅同步日期）` : text;
}

const PRICE_SOURCES = { MANUAL: '人工录入', HISTORY: '历史行情', DAILY: '日常同步' };
export const priceSourceText = source => (source ? PRICE_SOURCES[source] || source : '—');
