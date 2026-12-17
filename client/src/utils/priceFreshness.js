// 价格新鲜度的呈现口径（#46）。是否过期由服务端按交易日历判断，这里只做文案，不算阈值。
// 本文件保持无依赖，便于 node --test 直接引用。

/**
 * @param {{ hasPrice: boolean, stale?: boolean|null, active?: boolean, isNew?: boolean }} input
 * @returns {{ text: string, tone: 'success'|'warning'|'gray' }}
 */
export function describeFreshness({ hasPrice, stale = null, active = true, isNew = false }) {
  if (!active) return { text: '已停用', tone: 'gray' };
  if (!hasPrice) return isNew ? { text: '尚未同步', tone: 'gray' } : { text: '缺价', tone: 'warning' };
  if (stale === true) return { text: '过期', tone: 'warning' };
  return stale === false ? { text: '正常', tone: 'success' } : { text: '新旧未知', tone: 'warning' };
}

/** 过期价格清单里的一项（服务端 stalePrices 或带 priceStale 的持仓行）。 */
export function stalePriceText({ symbol, priceDate, accountName }) {
  const owner = accountName ? `${accountName} · ` : '';
  return `${owner}${symbol}（价格日期${priceDate ? ` ${priceDate}` : '未知'}）`;
}

const REBALANCE_PRICE_WARNINGS = {
  STALE_PRICE: symbol => `${symbol} 价格已过期，建议数量可能不准`,
  UNKNOWN_PRICE_AGE: symbol => `${symbol} 无法判断价格新旧`,
};

export function rebalanceWarningText(warning) {
  const [code, symbol] = warning.split(':');
  return REBALANCE_PRICE_WARNINGS[code]?.(symbol) ?? warning;
}

/** 带价格的持仓行是否需要提示：过期或无法判断新旧。 */
export function needsPriceWarning({ latestPrice, priceStale }) {
  return latestPrice != null && priceStale !== undefined && priceStale !== false;
}
