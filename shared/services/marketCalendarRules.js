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

module.exports = { resolveMarketDay };
