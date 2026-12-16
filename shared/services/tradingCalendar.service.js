// shared/services/tradingCalendar.service.js
// 交易日历查询（TASK-128）：日期范围内「一天一行」，合并四市场开休市状态与 USD/CAD/HKD 兑 CNY 同日汇率。
//  - 市场状态只读已入库记录（listMarketDays）：无记录 = 待核对，不在读取时按规则猜，缺口因此可见；
//  - 汇率只取同日可信报价，优先级 Valet → er-api（备份）→ H.10 → 人工（见 fxRate.service），
//    没有同日可信报价为 null（页面「无当日报价」），不借前后日期；
//  - 「家庭时区今天」= marketDate(now)（调度时区 → MARKET_TIMEZONE → America/Toronto），不取 UTC；
//  - 系统内部查询入口（#128 AC-1）一并从这里提供：按市场+当地日期读状态、按币种读指定日/最近有效日汇率。
//    这里只是调用时才解析底层模块的薄委托（不缓存函数引用，底层的 mock/日志/缓存照常生效）；
//    唯一实现仍在 marketCalendar.service / fxRate.service，不要在此复制规则。

const dayjs = require('dayjs');
const { CALENDAR_MARKETS } = require('../config/marketCalendar');
const { FX_CURRENCIES } = require('../constants/fx.constants');
const { marketDate } = require('../utils/marketTime');
const marketCalendar = require('./marketCalendar.service');
const fxRate = require('./fxRate.service');

const DEFAULT_DAYS = 100;
const EARLIEST_YEAR = 1980;

// 展示列：A 股由沪深两个入库市场合成一列。
const CALENDAR_COLUMNS = Object.freeze([
  { key: 'CN', label: 'A 股', timezone: CALENDAR_MARKETS['CN-SH'].timezone },
  { key: 'HK', label: '港股', timezone: CALENDAR_MARKETS.HK.timezone },
  { key: 'US', label: '美股', timezone: CALENDAR_MARKETS.US.timezone },
  { key: 'CA', label: '加拿大股市', timezone: CALENDAR_MARKETS.CA.timezone }
]);
const STORE_MARKETS = Object.freeze(['CN-SH', 'CN-SZ', 'HK', 'US', 'CA']);

class TradingCalendarQueryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TradingCalendarQueryError';
    this.statusCode = 400;
  }
}

const pad = n => String(n).padStart(2, '0');
const stateOf = row => (row ? row.status : 'PENDING');

function datesDesc(from, to) {
  const dates = [];
  for (let d = dayjs.utc(to); !d.isBefore(dayjs.utc(from)); d = d.subtract(1, 'day')) dates.push(d.format('YYYY-MM-DD'));
  return dates;
}

/** 解析 year/month：成对出现或都不给；1980 起；不晚于家庭时区今天所在月。 */
function resolveRange(query, today) {
  const hasYear = query.year !== undefined && query.year !== null && query.year !== '';
  const hasMonth = query.month !== undefined && query.month !== null && query.month !== '';
  if (!hasYear && !hasMonth) {
    return { mode: 'recent', year: null, month: null, from: dayjs.utc(today).subtract(DEFAULT_DAYS - 1, 'day').format('YYYY-MM-DD'), to: today };
  }
  if (!hasYear || !hasMonth) throw new TradingCalendarQueryError('year and month must be provided together');
  if (!/^\d{4}$/.test(String(query.year)) || !/^\d{1,2}$/.test(String(query.month))) {
    throw new TradingCalendarQueryError('year and month must be integers');
  }
  const year = Number(query.year);
  const month = Number(query.month);
  if (month < 1 || month > 12) throw new TradingCalendarQueryError('month must be between 1 and 12');
  if (year < EARLIEST_YEAR) throw new TradingCalendarQueryError(`year must be ${EARLIEST_YEAR} or later`);
  const first = `${year}-${pad(month)}-01`;
  if (first > today) throw new TradingCalendarQueryError('Future months cannot be selected');
  const monthEnd = dayjs.utc(first).endOf('month').format('YYYY-MM-DD');
  return { mode: 'month', year, month, from: first, to: monthEnd > today ? today : monthEnd };
}

function mergeChina(sh, sz) {
  const shState = stateOf(sh);
  const szState = stateOf(sz);
  if (shState === szState) return { status: shState, split: false, sh: shState, sz: szState };
  return { status: null, split: true, sh: shState, sz: szState };
}

function ratePayload(item) {
  if (!item) return null;
  return {
    rateToCny: item.rateToCny, date: item.date, source: item.source,
    sourceLabel: item.sourceLabel, isBackup: item.isBackup
  };
}

/**
 * @param {{year?, month?}} query 缺省 = 最近 100 个自然日
 * @param {{ now?: Date, store?: Object }} options
 */
async function getTradingCalendar(query = {}, options = {}) {
  const today = marketDate(options.now || new Date());
  const range = resolveRange(query, today);
  const [marketRows, rates] = await Promise.all([
    marketCalendar.listMarketDays({ markets: STORE_MARKETS, from: range.from, to: range.to, store: options.store }),
    fxRate.getRatesForRange(range.from, range.to, FX_CURRENCIES)
  ]);
  const byKey = new Map(marketRows.map(row => [`${row.market}|${row.date}`, row]));
  const rows = datesDesc(range.from, range.to).map((date) => {
    const at = market => byKey.get(`${market}|${date}`);
    const day = rates.get(date) || {};
    return {
      date,
      markets: {
        CN: mergeChina(at('CN-SH'), at('CN-SZ')),
        HK: { status: stateOf(at('HK')) },
        US: { status: stateOf(at('US')) },
        CA: { status: stateOf(at('CA')) }
      },
      rates: Object.fromEntries(FX_CURRENCIES.map(currency => [currency, ratePayload((day[currency] || [])[0])]))
    };
  });
  return {
    today, mode: range.mode, year: range.year, month: range.month, from: range.from, to: range.to,
    earliestYear: EARLIEST_YEAR,
    markets: CALENDAR_COLUMNS.map(column => ({ ...column })),
    currencies: [...FX_CURRENCIES],
    rows
  };
}

module.exports = {
  CALENDAR_COLUMNS,
  EARLIEST_YEAR,
  TradingCalendarQueryError,
  getTradingCalendar,
  // 系统内部查询入口（估值、行情采集共用）：调用时才解析底层函数的薄委托
  getMarketDay: (...args) => marketCalendar.getMarketDay(...args),
  isMarketOpenForCollection: (...args) => marketCalendar.isMarketOpenForCollection(...args),
  getRateForDate: (...args) => fxRate.getRateForDate(...args),
  getRateAsOf: (...args) => fxRate.getRateAsOf(...args)
};
