// 价格日期的 MARKET_TIMEZONE 规范化。
// 本文件是全仓唯一实现（server 与 cron-worker 共用），两进程共用同一日期边界口径。

const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');

dayjs.extend(utc);
dayjs.extend(timezone);

const MARKET_TIMEZONE = process.env.MARKET_TIMEZONE || 'America/Toronto';

try {
  new Intl.DateTimeFormat('en-US', { timeZone: MARKET_TIMEZONE }).format();
} catch {
  throw new Error(`Invalid MARKET_TIMEZONE: ${MARKET_TIMEZONE}`);
}

// #206：这些函数在历史覆盖 / 补采的逐日循环里被反复调用，而 dayjs.tz 与 new Intl.DateTimeFormat 每次都很贵
// （实测约 66 µs / 39 µs，复用格式化器约 0.75 µs）。日期边界是 (日期, 时区) 的纯函数，做有上限的记忆化；
// 缓存的是毫秒值，每次返回新的 Date（Date 可变，不能共享）。
const CACHE_LIMIT = 20000;
function memoize() {
  const cache = new Map();
  return (key, build) => {
    if (cache.has(key)) return cache.get(key);
    const value = build();
    if (cache.size >= CACHE_LIMIT) cache.clear();
    cache.set(key, value);
    return value;
  };
}
const dateStringCache = memoize();
const dateBoundsCache = memoize();
const monthBoundsCache = memoize();

function isDateString(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  return dateStringCache(`${MARKET_TIMEZONE}|${value}`, () => dayjs.tz(value, MARKET_TIMEZONE).format('YYYY-MM-DD') === value);
}

function dateBounds(date) {
  if (!isDateString(date)) throw new Error('Invalid date format. Use YYYY-MM-DD.');
  return zonedDayBounds(date, MARKET_TIMEZONE);
}

/** 家庭时区：调度时区优先，其次 MARKET_TIMEZONE，最后 America/Toronto（与 marketDate 默认值同一规则）。 */
function householdTimeZone() {
  return process.env.SCHEDULER_TIMEZONE || process.env.MARKET_TIMEZONE || 'America/Toronto';
}

/** 日历日期加减（与时区无关）。 */
function shiftDate(date, days) {
  return dayjs.utc(`${date}T00:00:00Z`).add(days, 'day').format('YYYY-MM-DD');
}

/** 某时区自然日 date 的 [start, end)：当地零点到次日当地零点（夏令时下为 23 / 25 小时）。 */
function zonedDayBounds(date, timeZone) {
  const [start, end] = dateBoundsCache(`${timeZone}|${date}`, () => [
    dayjs.tz(date, timeZone).startOf('day').valueOf(),
    dayjs.tz(shiftDate(date, 1), timeZone).startOf('day').valueOf()
  ]);
  return { start: new Date(start), end: new Date(end) };
}

/** 某时区自然日 date 的当地 time（HH:mm）对应的时刻。 */
function zonedInstant(date, time, timeZone) {
  return dayjs.tz(`${date} ${time}`, timeZone).toDate();
}

function monthBounds(year, month) {
  const value = `${year}-${String(month).padStart(2, '0')}-01`;
  if (!Number.isInteger(year) || year < 1970 || year > 9999 ||
      !Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error('Invalid year/month.');
  }
  const [start, end] = monthBoundsCache(`${MARKET_TIMEZONE}|${value}`, () => {
    const startOfMonth = dayjs.tz(value, MARKET_TIMEZONE).startOf('month');
    const nextMonth = dayjs.utc(`${value}T00:00:00Z`).add(1, 'month').format('YYYY-MM-DD');
    const endOfMonth = dayjs.tz(nextMonth, MARKET_TIMEZONE).startOf('month');
    return [startOfMonth.valueOf(), endOfMonth.valueOf()];
  });
  return { start: new Date(start), end: new Date(end) };
}

// 时区日期字符串：date（UTC 时间点）按 timeZone 解释为 YYYY-MM-DD。
// 默认时区遵循「调度时区优先，其次 MARKET_TIMEZONE，最后 America/Toronto」（与任务 runKey 语义一致），每次调用读取环境变量。
const dateFormatters = new Map();
function dateFormatter(timeZone) {
  let formatter = dateFormatters.get(timeZone);
  if (!formatter) {
    // 非法时区在此抛 RangeError，不会被缓存
    formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    dateFormatters.set(timeZone, formatter);
  }
  return formatter;
}

function marketDate(date = new Date(), timeZone = householdTimeZone()) {
  return dateFormatter(timeZone).format(date);
}

// MARKET_TIMEZONE 语义下的「今天」，即 marketDate 的 MARKET_TIMEZONE 特例。
function todayString(now = new Date()) {
  return marketDate(now, MARKET_TIMEZONE);
}

function canonicalDayTimestamp(value) {
  const date = dayjs(value);
  if (!date.isValid()) throw new Error('Invalid price timestamp');
  return dateBounds(marketDate(date.toDate(), MARKET_TIMEZONE)).start;
}

module.exports = {
  MARKET_TIMEZONE,
  isDateString,
  dateBounds,
  monthBounds,
  marketDate,
  todayString,
  canonicalDayTimestamp,
  householdTimeZone,
  shiftDate,
  zonedDayBounds,
  zonedInstant
};
