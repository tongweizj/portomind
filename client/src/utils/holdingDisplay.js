// 持仓概览（组合与券商账户共用）的收益与现价呈现口径。服务端给出金额与百分比，这里只做格式与配色分档，不自算。
// 本文件保持无依赖，便于 node --test 直接引用。

const AMOUNT = { minimumFractionDigits: 2, maximumFractionDigits: 2 };

const usable = value => value != null && Number.isFinite(Number(value));

/** 红涨绿跌：正 up、负 down，零值与缺项 neutral。 */
export function pnlTone(value) {
  if (!usable(value)) return 'neutral';
  const number = Number(value);
  if (number === 0) return 'neutral';
  return number > 0 ? 'up' : 'down';
}

/** 带符号金额，两位小数，不带币种单位（币种在资产列标示）。零值不带符号；缺项「—」。 */
export function formatSignedAmount(value) {
  if (!usable(value)) return '—';
  const number = Number(value);
  const text = Math.abs(number).toLocaleString('en-US', AMOUNT);
  if (Number(text.replace(/,/g, '')) === 0) return text;
  return `${number > 0 ? '+' : '-'}${text}`;
}

/** 带符号百分比，两位小数；缺项「—」（缺少成本基准时服务端给 null）。 */
export function formatSignedPercent(value) {
  if (!usable(value)) return '—';
  const text = `${Math.abs(Number(value)).toFixed(2)}%`;
  if (Number(value).toFixed(2) === '0.00' || Number(value).toFixed(2) === '-0.00') return '0.00%';
  return `${Number(value) > 0 ? '+' : '-'}${text}`;
}

/**
 * 持有收益：`+120.00（+6.00%）`。百分比以剩余成本为基准，无成本基准时为「—」；金额缺项时整格「—」。
 * 颜色按金额分档。
 */
export function describeHoldingPnl({ amount, pct }) {
  if (!usable(amount)) return { text: '—', tone: 'neutral' };
  return { text: `${formatSignedAmount(amount)}（${formatSignedPercent(pct)}）`, tone: pnlTone(amount) };
}

/** 仅金额的收益读数（累计收益、币种合计的持有收益）：同样的配色与缺项规则。 */
export function describePnlAmount(amount) {
  return { text: formatSignedAmount(amount), tone: pnlTone(amount) };
}

/** 现价旁的实际报价日期；缺价或没有日期返回 null。 */
export function priceDateLabel({ latestPrice, priceDate }) {
  return latestPrice != null && priceDate ? priceDate : null;
}
