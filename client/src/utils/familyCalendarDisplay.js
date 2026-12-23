// 家庭资产日历（#233）的展示口径。日界、归日与金额全部来自服务端，这里只做文案与日期翻页。
// 本文件只依赖同样无依赖的展示工具与路由常量，便于 node --test 直接引用。
import { ROUTES } from '../constants/routes.js';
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
  let text = rateStatus === 'current' ? '当日' : `沿用 ${rateDate} 报价`;
  if (rateStatus === 'unconfirmed') text += '（是否停发待核实）';
  return rateBasis === 'sync' ? `${text}（仅同步日期）` : text;
}

const PRICE_SOURCES = { MANUAL: '人工录入', HISTORY: '历史行情', DAILY: '日常同步' };
export const priceSourceText = source => (source ? PRICE_SOURCES[source] || source : '—');

// ── #235 缺项定位 ──

const GAP_KINDS = {
  PRICE_MISSING: '缺价',
  PRICE_OVERDUE: '应到未到',
  PRICE_CALENDAR_UNCONFIRMED: '开休市待核对',
  FX_RATE_MISSING: '缺汇率',
  FX_RATE_OVERDUE: '汇率应到未到',
  HOLDING_UNVERIFIED: '份额待核对',
  CASH_UNKNOWN: '现金待核对',
  LEDGER_UNVERIFIED: '账本待核对',
  PRICE_AWAITING: '新收盘价未到',
  FX_RATE_UNCONFIRMED: '汇率沿用待核实',
  SETTLEMENT_UNKNOWN: '结算待核对',
  OPENING_SETTLEMENT_UNCONFIRMED: '期初结算待核对',
  COST_UNKNOWN: '成本待核对'
};
export const gapKindText = code => GAP_KINDS[code] || '待核对';

export const gapKey = ({ accountId = '', code, symbol = '', currency = '' }) => `${accountId}:${code}:${symbol}:${currency}`;

/** 缺项（金额受影响）与提示（照常计入）分开展示。 */
export const splitGaps = gaps => ({
  missing: gaps.filter(gap => gap.impact !== 'none'),
  notices: gaps.filter(gap => gap.impact === 'none')
});

const UNVERIFIED_QUOTE_CODES = new Set(['PRICE_CALENDAR_UNCONFIRMED', 'PRICE_AWAITING', 'FX_RATE_UNCONFIRMED']);
/** 金额里是否含未能确认的沿用报价：与确定的休市沿用区分。 */
export const hasUnverifiedQuotes = gaps => gaps.some(gap => UNVERIFIED_QUOTE_CODES.has(gap.code));

/** 缺项对金额的影响：范围由服务端给出，这里只做文案。 */
export function gapImpactText({ impact, currency }) {
  if (impact === 'unit') return `该账户的 ${currency} 持仓与现金未计入`;
  if (impact === 'account') return '该账户估值不完整，只计入可核对部分';
  return currency ? `${currency} 金额照常计入` : '照常计入';
}

/** 缺项 → 已有的核对页面。手工价格只有管理员能录。 */
export function gapLink({ accountId, fix }, { isAdmin } = {}) {
  const { kind, symbol, currency, date } = fix;
  if (kind === 'price') {
    return {
      to: ROUTES.PRICE_HISTORY(symbol, date),
      label: isAdmin ? `补录 ${date} 收盘价` : `查看价格历史（补录 ${date} 需管理员）`
    };
  }
  if (kind === 'fx') return { to: ROUTES.FAMILY_FX(currency, date), label: `录入 ${date} ${currency} 汇率` };
  if (kind === 'calendar') return { to: ROUTES.TRADING_CALENDAR_MONTH(date), label: `核对 ${date} 开休市` };
  return { to: ROUTES.BROKERAGE_ACCOUNT_DETAIL(accountId), label: '到账户账本核对' };
}

/** 本次估值里确定沿用旧报价的项目（休市等，不是缺项，金额照常计入）。 */
export function carriedQuotes({ accounts }) {
  const carried = new Set();
  for (const { holdings, byCurrency } of accounts) {
    for (const { symbol, priceStatus, priceDate } of holdings) {
      if (priceStatus === 'carried') carried.add(`${symbol} 价格 ${priceDate}`);
    }
    for (const { currency, rateStatus, rateDate } of byCurrency) {
      if (currency !== 'CNY' && rateStatus === 'carried') carried.add(`${currency} 汇率 ${rateDate}`);
    }
  }
  return [...carried];
}
