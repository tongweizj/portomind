// 统一参考汇率有效性判断（#254，Spec #253）：查询时点估值与家庭日终共用同一套纯规则。
//
// 输入：某币种的报价序列（presented，含实际报价日 date 与 dateBasis）、估值日 requiredDate 与读数时刻 cutoff。
// 规则：
// - 仅 dateBasis='quote' 且实际报价日不晚于估值日的记录可信；来源优先级沿用 FX_SOURCE_PRIORITY（Valet > er-api > H.10 > 人工）。
// - 同日可信报价 → current。
// - 无同日报价时，最近一笔可信历史报价在「最近一个已到发布截止点的 Valet 发布日」当天或之后 → carried（计划停发或截止前可沿用）。
// - 最近可信历史报价早于该发布日（错过发布截止点）→ overdue：不采用，requiredDate 为该应发日，旧报价仅作 referenceQuote。
// - 没有任何可信历史报价 → missing：只把最新记录（含仅同步日期的 sync 旧记录）作 referenceQuote 供核对。
// - 估值日之后的报价绝不参与（包括作为 referenceQuote）；计划停发日不会让已过期的报价复活。
const {
  FX_SOURCE_PRIORITY, FX_DATE_BASIS, FX_BATCH_TIMEZONE, VALET_EXPECTED_BY, FX_RATE_STATUS
} = require('../constants/fx.constants');
const { valetPublishes } = require('./valetCalendar');
const { shiftDate, zonedInstant } = require('../utils/marketTime');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function dateStringOf(value) {
  if (typeof value === 'string' && DATE_RE.test(value)) return value;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid date: ${value}`);
  return date.toISOString().slice(0, 10);
}

function priorityOf(quote) {
  const index = FX_SOURCE_PRIORITY.indexOf(quote.source);
  return index === -1 ? FX_SOURCE_PRIORITY.length : index;
}

const byLatestThenPriority = (a, b) => b.date.localeCompare(a.date) || priorityOf(a) - priorityOf(b);

/** 不晚于 requiredDate 的最近一个「Valet 发布且 16:30 多伦多截止点已到」的日期；没有返回 null。 */
function latestDuePublishDate(requiredDate, cutoff = new Date()) {
  const required = dateStringOf(requiredDate);
  const instant = new Date(cutoff);
  if (Number.isNaN(instant.getTime())) throw new Error(`Invalid cutoff: ${cutoff}`);
  let date = required;
  for (let i = 0; i < 370; i += 1) {
    if (valetPublishes(date) && instant >= zonedInstant(date, VALET_EXPECTED_BY, FX_BATCH_TIMEZONE)) return date;
    date = shiftDate(date, -1);
  }
  return null;
}

/**
 * 纯函数：判断某币种在估值日的参考汇率有效性。
 * @param {Object} input
 * @param {Array<{date:string|Date, source:string, rateToCny:number, dateBasis:string}>} input.quotes presented 报价序列
 * @param {string|Date} input.requiredDate 估值日（YYYY-MM-DD；查询时点为家庭时区当日，日终为所选日）
 * @param {Date|string} [input.cutoff] 读数时刻（查询时点为 now；日终为当日 cutoff/日界）
 * @returns {{status:string, quote:Object|null, requiredDate:string, referenceQuote:Object|null}}
 */
function evaluateFxRateValidity({ quotes = [], requiredDate, cutoff = new Date() } = {}) {
  const required = dateStringOf(requiredDate);
  const eligible = quotes
    .map(quote => ({ ...quote, date: dateStringOf(quote.date) }))
    .filter(quote => quote.date <= required);
  const trusted = eligible.filter(quote => quote.dateBasis === FX_DATE_BASIS.QUOTE);

  const sameDay = trusted.filter(quote => quote.date === required).sort((a, b) => priorityOf(a) - priorityOf(b));
  if (sameDay.length) {
    return { status: FX_RATE_STATUS.CURRENT, quote: sameDay[0], requiredDate: required, referenceQuote: null };
  }

  const priorTrusted = trusted.filter(quote => quote.date < required).sort(byLatestThenPriority);
  const latestTrusted = priorTrusted[0] || null;
  const latestReference = [...eligible].sort(byLatestThenPriority)[0] || null;
  if (!latestTrusted) {
    return { status: FX_RATE_STATUS.MISSING, quote: null, requiredDate: required, referenceQuote: latestReference };
  }

  const dueDate = latestDuePublishDate(required, cutoff);
  if (dueDate && latestTrusted.date < dueDate) {
    return { status: FX_RATE_STATUS.OVERDUE, quote: null, requiredDate: dueDate, referenceQuote: latestReference };
  }
  return { status: FX_RATE_STATUS.CARRIED, quote: latestTrusted, requiredDate: required, referenceQuote: null };
}

module.exports = { evaluateFxRateValidity, latestDuePublishDate };
