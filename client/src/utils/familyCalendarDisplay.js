// 家庭资产日历（#233）的展示口径。日界、归日与金额全部来自服务端，这里只做文案与日期翻页。
// 本文件保持无依赖，便于 node --test 直接引用。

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
