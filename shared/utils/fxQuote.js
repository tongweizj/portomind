// 参考汇率报价的纯工具：日期字符串与来源优先级（#253/#254）。fxRate.service 与 fxRateValidity 共用一份。
const { FX_SOURCE_PRIORITY, FX_SOURCES } = require('../constants/fx.constants');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** YYYY-MM-DD 原样返回；其他可解析日期按 UTC 日期串输出；非法抛错。 */
function dateStringOf(value) {
  if (typeof value === 'string' && DATE_RE.test(value)) return value;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid date: ${value}`);
  return date.toISOString().slice(0, 10);
}

/** 同日来源优先级（Valet → er-api → H.10 → 人工）；未知来源排在最后。 */
function priorityOf(quote) {
  const index = FX_SOURCE_PRIORITY.indexOf(quote.source || FX_SOURCES.ER_API);
  return index === -1 ? FX_SOURCE_PRIORITY.length : index;
}

module.exports = { DATE_RE, dateStringOf, priorityOf };
