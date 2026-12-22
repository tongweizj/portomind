// 价格展示口径统一（TASK-043 独立审查 N-6）
// 目的：Today 与 AssetDetail 曾各持一份 CURRENCY_META / fmtPrice / daysSince / gapLabel，
// 口径漂移风险高（例如缺口阈值只改一处）。此处为唯一实现。
import { ASSET_CLASSES } from '../constants/enums.js';
import { colors } from '../constants/design-tokens.js';

// 新建标的在这么多天内还没有价格时显示「尚未同步」而不是缺价。
// 价格是否过期由服务端按交易日历判断（`priceStale` / `stale`），这里不设过期阈值。
export const NEW_ASSET_GRACE_DAYS = 3;

// 涨跌幅回看窗口（日历日）。取 14 天而非 7 天：
// 中国春节/国庆休市常达 9–10 个日历日，7 天窗口会让节后所有 CN 标的涨跌幅退化为「—」。
export const CHANGE_LOOKBACK_DAYS = 14;

export const assetClassLabels = Object.fromEntries(ASSET_CLASSES.map(o => [o.value, o.label]));

// `symbol` 用于行情/成交价（紧邻代码列，上下文自明，取紧凑写法）；
// `householdSymbol` 用于家庭层金额卡（卡片式、无上下文，`$` 无法区分美元与加元）。
// OD-1（Human 2026-10-21 裁决）：家庭层沿用 `US$` / `CA$`。两套符号并存是刻意的，勿合并。
const CURRENCY_META = {
  USD: { symbol: '$', householdSymbol: 'US$', digits: 2 },
  CAD: { symbol: 'C$', householdSymbol: 'CA$', digits: 2 },
  CNY: { symbol: '¥', householdSymbol: '¥', digits: 3 },
  HKD: { symbol: 'HK$', householdSymbol: 'HK$', digits: 2 },
};

export function currencyMeta(currency) {
  return CURRENCY_META[currency] || { symbol: '', digits: 2 };
}

/** 家庭层币种符号（`US$`/`CA$`/`¥`/`HK$`）；未知币种返回空串。 */
export function householdCurrencySymbol(currency) {
  return (CURRENCY_META[currency] || {}).householdSymbol ?? '';
}

export function fmtPrice(value, currency) {
  if (value == null || Number.isNaN(Number(value))) return '—';
  const meta = currencyMeta(currency);
  return `${meta.symbol}${Number(value).toFixed(meta.digits)}`;
}

/**
 * 估值依据的「采用价格」（#221）：显示同次估值响应传回的数值本身，不做固定位数舍入。
 * 至少按币种惯用位数补齐（USD 12.30、CNY 1.500），超出部分按数值实际小数位原样保留（12.123456789、0.000000001），
 * 因此正价格不会被显示成零。只用于展示单价，不参与任何计算；金额仍用各自现有的显示精度。
 */
export function fmtPriceExact(value, currency) {
  if (value == null || value === '' || Number.isNaN(Number(value))) return '—';
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  const meta = currencyMeta(currency);
  let text = String(number);
  const exponent = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/i.exec(text);
  if (exponent) {
    // 极小 / 极大数值的科学计数法展开为十进制，避免出现「1e-9」
    const [, sign, whole, fraction = '', power] = exponent;
    const shift = Number(power);
    if (shift < 0) {
      const digits = whole + fraction;
      text = `${sign}0.${'0'.repeat(-shift - whole.length)}${digits}`;
    } else {
      const digits = (whole + fraction).padEnd(whole.length + shift, '0');
      text = `${sign}${digits.slice(0, whole.length + shift)}`;
    }
  }
  const dot = text.indexOf('.');
  const decimals = dot === -1 ? 0 : text.length - dot - 1;
  if (decimals < meta.digits) text = `${dot === -1 ? text : text.slice(0, dot)}.${(dot === -1 ? '' : text.slice(dot + 1)).padEnd(meta.digits, '0')}`;
  return `${meta.symbol}${text}`;
}

/** 距今整天数。未来时间戳（时区误差）归为 0，不产生负数。 */
export function daysSince(timestamp) {
  if (!timestamp) return null;
  const diff = Date.now() - new Date(timestamp).getTime();
  if (!Number.isFinite(diff)) return null;
  return Math.max(0, Math.floor(diff / 86400000));
}

/**
 * 上次再平衡日期 → `YYYY-MM-DD`，按浏览器本地时区（与再平衡历史的时间列一致）。
 * 按 UTC 截取会让多伦多晚间的调仓显示成次日。健康表、组合卡、组合页头与建议页共用本函数。
 *
 * 无值 / 非法值返回 `null`，由调用方决定显示「从未」还是「—」。
 *
 * @param {string|Date|null|undefined} value ISO 字符串或 Date
 * @returns {string|null}
 */
export function lastRebalanceDateStr(value) {
  if (value == null) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const pad = part => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * 标的详情的「最近更新」文案：只陈述距今多久；90 天内完全无数据才标红。
 *
 * @param {object} [params]
 * @param {number|null} [params.days] 距最新记录的自然日差；null 表示回溯窗口内无数据
 * @param {boolean} [params.neverSynced] 从未同步过（新建标的）
 * @param {boolean} [params.suppressGap] 停用标的（不再参与同步，不应持续告警）
 * @param {number|null} [params.beyondWindowDays] 窗口内无数据时用于生成「近 N 天无数据」
 */
export function describeAge({ days = null, neverSynced = false, suppressGap = false, beyondWindowDays = null } = {}) {
  if (suppressGap) {
    return { text: days == null ? '已停用' : `已停用 · ${days} 天前`, color: colors.textMuted, isGap: false };
  }
  if (days == null) {
    if (neverSynced) return { text: '尚未同步', color: colors.textMuted, isGap: false };
    if (beyondWindowDays != null) {
      // 「近 N 天无数据」而非「≥N 天」：资产可能只创建了几天就从未同步成功（审查 B2）
      return { text: `近 ${beyondWindowDays} 天无数据 · 缺口`, color: colors.up, isGap: true };
    }
    return { text: '无数据', color: colors.textMuted, isGap: false };
  }
  return { text: days <= 0 ? '今天' : `${days} 天前`, color: colors.textMuted, isGap: false };
}

/**
 * 涨跌幅展示。0 值用中性色（原实现「▲ 0.00%」标红会把持平误读为上涨）。
 * 注意：本系统的红涨绿跌为中国市场惯例。
 */
export function fmtChange(change) {
  if (change == null || Number.isNaN(Number(change))) {
    return { text: '—', color: colors.textMuted };
  }
  const value = Number(change);
  if (value === 0) return { text: '0.00%', color: colors.textMuted };
  const arrow = value > 0 ? '▲' : '▼';
  return {
    text: `${arrow} ${Math.abs(value).toFixed(2)}%`,
    color: value > 0 ? colors.up : colors.down,
  };
}

/** 生成本地日历日字符串 YYYY-MM-DD，offsetDays 为回溯天数。 */
export function localDateStr(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() - offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * RMB 金额展示：`¥` + 千分位 + 最多 2 位小数；`null`/`undefined` 显示「—」。
 *
 * TASK-049 抽为唯一源头，供「家庭总览」各区块共用
 * （「同源同格式」）。TASK-050 起全仓仅此一处实现。
 */
export function formatCny(value) {
  if (value == null) return '—';
  return `¥${Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`;
}

/**
 * 家庭层金额展示：币种符号 + 千分位 + 最多 2 位小数；`null`/`undefined` 显示「—」。
 *
 * 与 `fmtPrice` 的区别（**别合并**）：`fmtPrice` 是**单价**口径，按 `digits` 固定小数位
 * （CNY 3 位），用于行情/成交价；本函数是**金额**口径，千分位 + 至多 2 位小数，用于分桶与占比。
 * 符号用 `householdSymbol`（`US$`/`CA$`），理由见 `CURRENCY_META` 上方注释（OD-1）。
 */
export function formatCurrencyAmount(value, currency) {
  if (value == null) return '—';
  return `${householdCurrencySymbol(currency)}${Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`;
}
