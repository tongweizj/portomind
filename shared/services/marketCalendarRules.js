// shared/services/marketCalendarRules.js
// 历史市场日判定（纯函数）：交易所公告 > 市场启用日 > 已复核覆盖范围内的常规规则 > 待核对。
// 返回 kind：CONFIRMED（有可信依据）/ PRE_LAUNCH（早于市场启用，休市）/ PENDING（待核对，不入库）。

const { CN_HOLIDAYS, HK_HOLIDAYS } = require('../config/markets');
const { usHolidays, caHolidays } = require('./calendar.service');
const {
  CALENDAR_MARKETS, RULE_COVERAGE, MARKET_ANNOUNCEMENTS
} = require('../config/marketCalendar');

function assertDate(dateStr) {
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(dateStr || '') ? new Date(`${dateStr}T00:00:00Z`) : null;
  const ok = parsed && !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === dateStr;
  if (!ok) throw new Error(`Invalid date: ${dateStr}`);
}

function isWeekendDate(dateStr) {
  const day = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

function holidayHit(config, dateStr) {
  const year = dateStr.slice(0, 4);
  if (config.staticTable === 'CN') return (CN_HOLIDAYS[year] || []).includes(dateStr);
  if (config.staticTable === 'HK') return (HK_HOLIDAYS[year] || []).includes(dateStr);
  const set = config.rule === 'US' ? usHolidays(Number(year)) : caHolidays(Number(year));
  return set.has(dateStr);
}

function coverageKey(config) {
  return config.staticTable || config.rule;
}

// 相邻两笔行情相隔超过该天数视为数据断档（A 股早年春节连休可达 16～19 天），不据此推断休市。
const MAX_INDEX_GAP_DAYS = 21;

function indexGapDays(indexData, dateStr) {
  if (!indexData.sorted) indexData.sorted = [...indexData.dates].sort();
  const list = indexData.sorted;
  let low = 0;
  let high = list.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (list[mid] < dateStr) low = mid + 1; else high = mid;
  }
  return (Date.parse(list[low]) - Date.parse(list[low - 1])) / 86400000;
}

// 指数行情推断（#129 补充，经 Human 确认）：有行情 = 交易日；覆盖区间内无行情 = 休市。区间外返回 null。
function resolveFromIndex(indexData, dateStr) {
  if (!indexData || dateStr < indexData.first || dateStr > indexData.last) return null;
  const base = {
    kind: 'CONFIRMED', source: 'INDEX_QUOTE', sourceRef: indexData.ref,
    coverage: { from: indexData.first, to: indexData.last }
  };
  if (indexData.dates.has(dateStr)) return { ...base, status: 'OPEN', reason: 'REGULAR' };
  if (indexGapDays(indexData, dateStr) > MAX_INDEX_GAP_DAYS) return { kind: 'PENDING', reason: 'INDEX_GAP' };
  return { ...base, status: 'CLOSED', reason: isWeekendDate(dateStr) ? 'WEEKEND' : 'HOLIDAY' };
}

function resolveMarketDay(market, dateStr, options = {}) {
  const config = CALENDAR_MARKETS[market];
  if (!config) throw new Error(`Unsupported market: ${market}`);
  assertDate(dateStr);
  const announcements = options.announcements || MARKET_ANNOUNCEMENTS;

  const notice = announcements.find(item => item.market === market && item.date === dateStr);
  if (notice) {
    return {
      kind: 'CONFIRMED', status: notice.status, reason: notice.reason || 'ANNOUNCED_CLOSURE',
      source: 'EXCHANGE_NOTICE', sourceRef: notice.sourceRef, coverage: { from: dateStr, to: dateStr }
    };
  }

  if (config.launchDate && dateStr < config.launchDate) {
    return {
      kind: 'PRE_LAUNCH', status: 'CLOSED', reason: 'PRE_LAUNCH', source: 'MARKET_LAUNCH',
      sourceRef: `${config.exchange} 正式开业日 ${config.launchDate}`,
      coverage: { to: config.launchDate }
    };
  }

  const quoted = resolveFromIndex(options.indexData, dateStr);
  if (quoted) return quoted;
  // 日常任务（indexOnly）：行情尚未覆盖到的日期不套节假日规则（插入后无法改正）；只有周末可直接记休市。
  if (options.indexData && options.indexData.indexOnly) {
    if (dateStr > options.indexData.last && isWeekendDate(dateStr)) {
      return { kind: 'CONFIRMED', status: 'CLOSED', reason: 'WEEKEND', source: 'RULE', sourceRef: '周末', coverage: { from: dateStr, to: dateStr } };
    }
    return { kind: 'PENDING', reason: 'AWAITING_QUOTE' };
  }

  const ranges = RULE_COVERAGE[coverageKey(config)] || [];
  const range = ranges.find(item => item.from <= dateStr && dateStr <= item.to);
  if (!range) return { kind: 'PENDING', reason: 'NO_COVERAGE' };
  if (!range.reviewed) return { kind: 'PENDING', reason: 'UNREVIEWED_SOURCE', sourceRef: range.ref };

  const base = {
    kind: 'CONFIRMED', source: range.source, sourceRef: range.ref,
    coverage: { from: range.from, to: range.to }
  };
  if (isWeekendDate(dateStr)) return { ...base, status: 'CLOSED', reason: 'WEEKEND' };
  if (holidayHit(config, dateStr)) return { ...base, status: 'CLOSED', reason: 'HOLIDAY' };
  return { ...base, status: 'OPEN', reason: 'REGULAR' };
}

module.exports = { resolveMarketDay, isWeekendDate };
