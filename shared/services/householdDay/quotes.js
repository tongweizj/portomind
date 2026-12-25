// 某一家庭日适用的收盘价与参考汇率（#234，Spec #232）。取不到或应到未到时不给数值，原最近一笔只作参考。
//
// 收盘价：归属它实际收盘所在的时刻——业务日按市场当地收盘时刻不晚于读数截止点者可用；绝不取下一业务日。
//   current      收盘发生在所选家庭日
//   carried      之后没有新的收盘（休市 / 尚未收盘），沿用
//   awaiting     之后已有收盘，但还没到系统采集时点（PRICE_SYNC_GROUPS），暂沿用
//   unconfirmed  之后的工作日开休市状态无法确认（日历待核对且无记录），沿用并提示；超过上限按应到未到
//   overdue      之后已有应到的收盘价但缺失
//   missing      没有任何可用报价
// 参考汇率：与交易日历同一取值（getRateAsOf，日期不晚于所选日）。没有发布日历可查：只跨过周末的沿用是 carried，
// 跨过工作日的沿用是 unconfirmed（照常计入并提示），超过 FX_OVERDUE_WEEKDAYS 个工作日没有新报价即视为应到未到。

const Price = require('../../models/price');
const { MARKETS } = require('../../config/markets');
const { PRICE_SYNC_GROUPS, priceSyncGroupOf } = require('../../config/priceSync');
const { toStorageSymbol, marketFromSuffix } = require('../../utils/symbol');
const { MARKET_TIMEZONE, dateBounds, marketDate, shiftDate, zonedInstant } = require('../../utils/marketTime');
const marketCalendar = require('../marketCalendar.service');
const { isWeekendDate } = require('../marketCalendarRules');
const fxRate = require('../fxRate.service');

// 开休市状态无法确认的工作日超过此数仍无新报价，不再沿用（最长的连续节假日不超过 5 个工作日）
const UNCONFIRMED_WEEKDAY_LIMIT = 5;
// Valet / er-api 在连续节假日最多停发 2 个工作日
const FX_OVERDUE_WEEKDAYS = 2;
const CALENDAR_LOOKBACK_DAYS = 31;

/** (from, to] 内的工作日数。 */
function weekdaysBetween(from, to) {
  let count = 0;
  for (let date = shiftDate(from, 1); date <= to && count <= 60; date = shiftDate(date, 1)) if (!isWeekendDate(date)) count += 1;
  return count;
}

const closeInstant = (date, config) => zonedInstant(date, config.closeTime, config.timezone);

/** 读数截止点之前已经收盘的最后一个市场当地日期（不区分开休市）。 */
function lastClosedDate(config, day) {
  const date = marketDate(day.cutoff, config.timezone);
  const close = closeInstant(date, config);
  const closed = day.finished ? close < day.cutoff : close <= day.cutoff;
  return closed ? date : shiftDate(date, -1);
}

/** 系统应在何时拿到业务日 date 的收盘价（与日常同步的采集时点一致）。 */
function dueInstant(date, market, timeZone) {
  const group = priceSyncGroupOf(market) || 'US_CA';
  const { hour, minute } = PRICE_SYNC_GROUPS[group];
  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  // US/CA 在次日凌晨采前一开市日，CN/HK 当天中午采
  return zonedInstant(group === 'US_CA' ? shiftDate(date, 1) : date, time, timeZone);
}

/** 存储行的业务日：规范桶（MARKET_TIMEZONE 零点）即该日期；其他时刻的旧记录取市场当地日期。 */
function businessDayOf(timestamp, config) {
  const bucketDate = marketDate(timestamp, MARKET_TIMEZONE);
  return dateBounds(bucketDate).start.getTime() === new Date(timestamp).getTime()
    ? bucketDate
    : marketDate(timestamp, config.timezone);
}

/** 业务日不晚于 last 的最近一笔报价。 */
async function quoteUpTo(symbol, config, last) {
  const rows = await Price.find({ symbol, timestamp: { $lt: dateBounds(last).end } })
    .sort({ timestamp: -1 }).limit(10).lean();
  let best = null;
  for (const row of rows) {
    const date = businessDayOf(row.timestamp, config);
    if (date <= last && (!best || date > best.date)) best = { price: row.price, date, source: row.source ?? null };
  }
  return best;
}

/** 报价之后各日的开休市状态决定它是沿用还是过期。 */
function priceStatusOf({ quote, calendar, config, market, day, now }) {
  if (closedOn(quote, config, day) === day.date) return { status: 'current' };
  const later = calendar.filter(item => item.date > quote.date);
  const open = later.filter(item => item.status === 'OPEN');
  const due = open.filter(item => dueInstant(item.date, market, day.timeZone) <= now);
  if (due.length) return { status: 'overdue', expectedDate: due.at(-1).date };
  if (open.length) return { status: 'awaiting', pendingDate: open.at(-1).date };
  const unknown = later.filter(item => !item.status && !isWeekendDate(item.date));
  if (unknown.length > UNCONFIRMED_WEEKDAY_LIMIT) return { status: 'overdue', expectedDate: unknown.at(-1).date };
  return unknown.length ? { status: 'unconfirmed', unconfirmedDate: unknown.at(-1).date } : { status: 'carried' };
}

/** 完全没有报价时应补哪一天：不晚于 last 的最后一个开市日；开休市未知的工作日按可能开市。 */
function fillDateOf(calendar, last) {
  return calendar.findLast(item => item.date <= last
    && (item.status === 'OPEN' || (!item.status && !isWeekendDate(item.date))))?.date ?? last;
}

const closedOn = (quote, config, day) => marketDate(closeInstant(quote.date, config), day.timeZone);

const noPrice = status => ({ price: null, priceDate: null, priceSource: null, priceStatus: status });

// options.cache（Map）：同一次请求内（如年度比较的多个候选日）按查询键复用结果；缓存 promise，并发安全。
// 单日查询不传 cache，每次照常查库。
const cached = (cache, key, run) => {
  if (!cache) return run();
  if (!cache.has(key)) cache.set(key, run());
  return cache.get(key);
};

/**
 * 各持仓在所选日适用的收盘价。
 * @param {Array<{symbol, market}>} holdings
 * @param {Object} [options] now 测试可注入；cache 见上（跨候选日复用行情与日历查询）
 * @returns {Promise<Map<string, object>>} symbol →
 *   { price, priceDate, priceSource, priceStatus, expectedDate?, lastQuote?, unconfirmedDate?, pendingDate?, fillDate? }
 */
async function loadPriceQuotes(holdings, day, { now = new Date(), cache } = {}) {
  const calendars = new Map();
  const calendarOf = (market, last) => {
    const key = marketCalendar.calendarMarketOf(market);
    const from = shiftDate(last, -CALENDAR_LOOKBACK_DAYS);
    if (!calendars.has(key)) {
      calendars.set(key, cached(cache, `calendar:${key}:${from}:${last}`,
        () => marketCalendar.resolveMarketDays(key, from, last)));
    }
    return calendars.get(key);
  };
  const markets = new Map(holdings.map(item => [item.symbol, item.market || marketFromSuffix(item.symbol)]));
  const quotes = await Promise.all([...markets].map(async ([symbol, market]) => {
    const config = MARKETS[market];
    if (!config) return [symbol, noPrice('missing')];
    const last = lastClosedDate(config, day);
    const quote = await cached(cache, `price:${toStorageSymbol(symbol, market)}:${last}`,
      () => quoteUpTo(toStorageSymbol(symbol, market), config, last));
    const calendar = await calendarOf(market, last);
    if (!quote) return [symbol, { ...noPrice('missing'), fillDate: fillDateOf(calendar, last) }];
    const { status, ...dates } = priceStatusOf({ quote, calendar, config, market, day, now });
    return [symbol, status === 'overdue'
      ? { ...noPrice(status), ...dates, lastQuote: quote }
      : { price: quote.price, priceDate: quote.date, priceSource: quote.source, priceStatus: status, ...dates }];
  }));
  return new Map(quotes);
}

const noRate = status => ({ rate: null, rateDate: null, rateSource: null, rateBasis: null, rateStatus: status });

/**
 * 各币种在所选日适用的参考汇率（人民币恒为 1）。
 * 当天尚未结束且没有任何可信报价时，沿用估值既有的同步日期兜底（rateBasis: 'sync'）。
 * @param {Object} [options] cache 见 loadPriceQuotes（跨候选日复用汇率查询）
 * @returns {Promise<Map<string, object>>}
 */
async function loadRateQuotes(currencies, day, { cache } = {}) {
  const asOf = new Date(`${day.date}T00:00:00.000Z`);
  const fallback = day.finished ? {} : await cached(cache, `fx-latest:${day.date}`, () => fxRate.getLatestRateQuotes(asOf));
  const rates = await Promise.all([...new Set(currencies)].map(async (currency) => {
    if (currency === 'CNY') return [currency, { ...noRate('current'), rate: 1 }];
    const quote = await cached(cache, `fx-asof:${currency}:${day.date}`, () => fxRate.getRateAsOf(currency, asOf))
      || fallback[currency];
    if (!quote) return [currency, noRate('missing')];
    const missed = weekdaysBetween(quote.date, day.finished ? day.date : shiftDate(day.date, -1));
    if (missed > FX_OVERDUE_WEEKDAYS) {
      return [currency, { ...noRate('overdue'), lastRate: { rate: quote.rateToCny, date: quote.date, source: quote.source } }];
    }
    return [currency, {
      rate: quote.rateToCny, rateDate: quote.date, rateSource: quote.source, rateBasis: quote.dateBasis,
      // 没有发布日历：跨过工作日的沿用分不清停发还是漏取
      rateStatus: quote.date === day.date ? 'current' : missed ? 'unconfirmed' : 'carried'
    }];
  }));
  return new Map(rates);
}

module.exports = { loadPriceQuotes, loadRateQuotes };
