// 家庭总览「组合与券商账户」概要与账户详情摘要的展示口径。金额与分组全部来自服务端，这里只做文案与计数，不折算、不舍入。
// 本文件保持无依赖，便于 node --test 直接引用。

export const INCOMPLETE_TEXT = '—（估值不完整）';

/** 人民币金额：¥ + 千分位 + 固定两位小数（逐户行与小计需要显示 ¥100.00）；缺项「—」。 */
export function formatCnyFixed(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  return `¥${Number(value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** 账户行 / 账户摘要的金额：估值不完整时显示「—（估值不完整）」，不显示可估值部分，避免误当成全额。 */
export function accountAmountText({ cnyValue, incomplete }) {
  return incomplete || cnyValue == null ? INCOMPLETE_TEXT : formatCnyFixed(cnyValue);
}

/** 组合小计：服务端在组合含缺项时给 null（沿用既有语义）。 */
export function groupSubtotalText(group) {
  return group.cnyValue == null ? INCOMPLETE_TEXT : formatCnyFixed(group.cnyValue);
}

/** 分成「真实组合」和「未分配」两部分；未分配排在表尾。组合总数 = 真实组合数（含仍有成员的归档组合，不含未分配）。 */
export function splitGroups(contributions = []) {
  const portfolios = contributions.filter(item => item.portfolioId);
  const unassigned = contributions.find(item => !item.portfolioId && item.accountCount > 0) || null;
  return { portfolios, unassigned, portfolioCount: portfolios.length };
}

export const groupTitle = group => `${group.name}${group.archived ? '（已归档）' : ''}`;

// ── #201 估值依据 ──
const RATE_SOURCES = { 'er-api': 'er-api（备份源）', valet: 'Valet（加拿大央行）', h10: 'H.10（美联储）', manual: '人工录入' };
export const rateSourceText = source => (source ? RATE_SOURCES[source] || source : '—');

const RATE_SOURCES_SHORT = { 'er-api': 'er-api', valet: 'Valet', h10: 'H.10', manual: '人工录入' };
const rateSourceShort = source => RATE_SOURCES_SHORT[source] || source || '未知来源';

const PRICE_BASIS_TEXT = { current: '当日报价', 'previous-trading-day': '上一交易日报价', earlier: '更早的报价' };
/** 价格依据：缺价为「无报价」；有价但服务端无法判断新旧时如实说明。 */
export const priceBasisText = ({ price, priceBasis }) => (price == null ? '无报价' : PRICE_BASIS_TEXT[priceBasis] || '报价日期无法判断');

// ── #255 最新估值参考汇率状态与仅供参考报价 ──

/** 最新估值采用报价的状态：current 当日、carried 沿用、overdue 应到未到、missing 缺报价；人民币不显示。 */
export function latestRateStatusText({ currency, rateStatus, rateDate, requiredDate }) {
  if (currency === 'CNY') return '—';
  if (rateStatus === 'current') return '当日报价';
  if (rateStatus === 'carried') return rateDate ? `沿用 ${rateDate} 报价` : '沿用报价';
  if (rateStatus === 'overdue') return requiredDate ? `应到未到（应补 ${requiredDate}）` : '应到未到';
  if (rateStatus === 'missing') return requiredDate ? `缺 ${requiredDate} 报价` : '缺报价';
  return '—';
}

/** 仅供参考的最近一笔报价（缺项/过期时不采用，只供核对）。 */
export function referenceQuoteText({ referenceQuote }) {
  if (!referenceQuote) return '—';
  const basis = referenceQuote.dateBasis === 'sync' ? '（仅同步日期）' : '';
  return `${referenceQuote.date} ${rateSourceShort(referenceQuote.source)} ${referenceQuote.rateToCny}${basis}`;
}

const SYMBOL_REASONS = { PRICE_MISSING: '缺最新价', LEDGER_INVALID: '流水无法推算出持仓' };
/** 缺项原因：逐标的原因、现金缺金额、缺汇率（附所需报价日与仅供参考报价）；全部来自服务端 missing 项。 */
export function missingReasonText({ code, symbols = [], cashMissing, requiredDate, referenceQuote }) {
  const reasons = symbols.map(({ symbol, reason }) => `${symbol}：${SYMBOL_REASONS[reason] || reason}`);
  if (cashMissing) reasons.push('现金缺金额');
  if (code === 'FX_RATE_MISSING' || code === 'FX_RATE_OVERDUE') {
    reasons.push(requiredDate ? `缺 ${requiredDate} 参考汇率` : '缺参考汇率');
    if (referenceQuote) {
      const basis = referenceQuote.dateBasis === 'sync' ? '（仅同步日期）' : '';
      reasons.push(`${referenceQuote.date} 的 ${rateSourceShort(referenceQuote.source)} 报价${basis}仅供参考`);
    }
  }
  return reasons;
}
