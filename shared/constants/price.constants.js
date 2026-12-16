// 价格来源与写入结果（#140）。写入优先级见 services/priceStorage.service.js。
const PRICE_SOURCES = Object.freeze({
  MANUAL: 'MANUAL', // 管理员手工补录、更正或差异确认
  HISTORY: 'HISTORY', // 历史行情接口（已收盘业务日）
  DAILY: 'DAILY' // 日常同步，以及尚未收盘当日的历史行情
});

// 自动写入未生效的原因。
const PRICE_RETAINED_REASONS = Object.freeze({
  MANUAL_PROTECTED: 'MANUAL_PROTECTED',
  LOCKED: 'LOCKED',
  HISTORY_PROTECTED: 'HISTORY_PROTECTED',
  UNKNOWN_SOURCE: 'UNKNOWN_SOURCE',
  SAME_DAY_CONFLICT: 'SAME_DAY_CONFLICT',
  CURRENCY_MISMATCH: 'CURRENCY_MISMATCH',
  OVERWRITE_DISABLED: 'OVERWRITE_DISABLED'
});

module.exports = { PRICE_SOURCES, PRICE_RETAINED_REASONS };
