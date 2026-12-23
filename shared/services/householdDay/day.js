// 家庭日（#233，Spec #232）：按家庭时区把「YYYY-MM-DD」解析为日界与读数截止点，并给流水归日。纯函数。
// - 日界：当地零点到次日当地零点，左闭右开（夏令时下为 23 / 25 小时）；
// - 当天尚未结束时以查询时点为截止（finished=false）；
// - 带时刻流水按家庭时区归日（不是流水自带时区）；仅日期流水与旧流水沿用账本日期（UTC 零点只是保存方式）。

const { householdTimeZone, isDateString, marketDate, shiftDate, zonedDayBounds } = require('../../utils/marketTime');

function dayError(code, message) {
  return Object.assign(new Error(message), { status: 400, code });
}

/** date 取此值时解析为家庭时区「今天」的前一天，即最近一个已结束的家庭日（日历默认打开的日期，#242）。 */
const LATEST_FINISHED = 'latest-finished';

/** 日期缺失、非法或晚于家庭时区今天时抛 400（code：DATE_REQUIRED / INVALID_DATE / FUTURE_DATE）。 */
function resolveHouseholdDay(date, { now = new Date(), timeZone = householdTimeZone() } = {}) {
  if (date === undefined || date === null || date === '') throw dayError('DATE_REQUIRED', '请选择日期（date=YYYY-MM-DD）');
  const today = marketDate(now, timeZone);
  if (date === LATEST_FINISHED) date = shiftDate(today, -1);
  if (!isDateString(date)) throw dayError('INVALID_DATE', '日期无效，格式须为 YYYY-MM-DD');
  if (date > today) throw dayError('FUTURE_DATE', `日期不能晚于今天（${timeZone} 时区的 ${today}）`);
  const { start, end } = zonedDayBounds(date, timeZone);
  const finished = date < today;
  return { date, today, timeZone, start, end, cutoff: finished ? end : now, finished };
}

/** 流水归属的家庭日。 */
function familyDayOf(transaction, timeZone) {
  const instant = new Date(transaction.date);
  if (transaction.dateKind === 'datetime') return marketDate(instant, timeZone);
  return instant.toISOString().slice(0, 10);
}

/** 流水在所选日的读数里是否可见：归日不晚于所选日；当天未结束时，带时刻流水还须不晚于查询时点。 */
function isWithinReading(transaction, day) {
  const familyDay = familyDayOf(transaction, day.timeZone);
  if (familyDay > day.date) return false;
  return !(transaction.dateKind === 'datetime' && !day.finished && new Date(transaction.date) > day.cutoff);
}

module.exports = { LATEST_FINISHED, resolveHouseholdDay, familyDayOf, isWithinReading };
