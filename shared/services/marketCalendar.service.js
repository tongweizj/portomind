// shared/services/marketCalendar.service.js
// 交易日历查询入口（TASK-129）：市场日状态的唯一读取点。
//  - listMarketDays：按市场 + 当地日期范围读取已入库状态与来源（供 #128 交易日历使用）
//  - getMarketDay：单日查询，已入库用库内记录，否则按规则即时判定（不写库）
//  - isMarketOpenForCollection：价格采集统一经此判断开休市；待核对时回退既有规则，采集不停摆

const { CALENDAR_MARKETS } = require('../config/marketCalendar');
const { taskLogger } = require('../config/logger');
const { resolveMarketDay } = require('./marketCalendarRules');
const { isMarketOpenToday } = require('./calendar.service');

// 资产 market → 入库市场键。CN-FUND 与 A 股同休市（按沪市记录）。
function calendarMarketOf(market) {
  const normalized = String(market || '').trim().toUpperCase();
  if (normalized === 'CN' || normalized === 'CN-FUND') return 'CN-SH';
  if (!CALENDAR_MARKETS[normalized]) throw new Error(`Unsupported market: ${market}`);
  return normalized;
}

function defaultStore() {
  return require('./marketDayStatus.service').mongoStore;
}

async function listMarketDays({ markets, from, to, store }) {
  return (store || defaultStore()).listRange({ markets: markets && markets.map(calendarMarketOf), from, to });
}

async function getMarketDay(market, dateStr, options = {}) {
  const key = calendarMarketOf(market);
  const store = options.store || defaultStore();
  const [row] = await store.listRange({ markets: [key], from: dateStr, to: dateStr });
  if (row) return { ...row, persisted: true };
  const resolved = resolveMarketDay(key, dateStr, { announcements: options.announcements });
  if (resolved.kind === 'PENDING') return { market: key, date: dateStr, status: null, pending: true, reason: resolved.reason, persisted: false };
  return { market: key, date: dateStr, persisted: false, ...resolved };
}

// options.cache（Map）：一次运行（如一次 dailySync）内按 (入库市场键, 日期) 缓存结果，
// 避免逐资产重复查库，同一待核对回退也只记一次 warn。缓存的是 promise，并发安全。
function isMarketOpenForCollection(market, dateStr, options = {}) {
  if (!options.cache) return resolveOpenForCollection(market, dateStr, options);
  const key = `${calendarMarketOf(market)}|${dateStr}`;
  if (!options.cache.has(key)) options.cache.set(key, resolveOpenForCollection(market, dateStr, options));
  return options.cache.get(key);
}

async function resolveOpenForCollection(market, dateStr, options) {
  const day = await getMarketDay(market, dateStr, options);
  if (day.status) return day.status === 'OPEN';
  taskLogger.warn('MARKET_DAY_PENDING_FALLBACK', { market, date: dateStr, reason: day.reason });
  return isMarketOpenToday(market, new Date(`${dateStr}T12:00:00Z`));
}

module.exports = { calendarMarketOf, listMarketDays, getMarketDay, isMarketOpenForCollection };
