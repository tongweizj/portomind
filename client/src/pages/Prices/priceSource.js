export const PRICE_SOURCE_LABELS = { MANUAL: '手工', HISTORY: '历史行情', DAILY: '日常同步' };

export const priceSourceLabel = source => PRICE_SOURCE_LABELS[source] || '来源未知';
