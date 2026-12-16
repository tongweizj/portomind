// 加拿大央行 Valet 日均汇率的停发日（周末与央行假日）。规则对照 Valet 2018–2026 实际缺失日校验过。
// 与 TSX 休市表不同（含 9/30、国殇纪念日等），不要混用 calendar.service。
const { easterSunday } = require('./calendar.service');

const pad = n => String(n).padStart(2, '0');
const iso = date => `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
const utc = (year, month, date) => new Date(Date.UTC(year, month - 1, date));
const addDays = (date, days) => new Date(date.getTime() + days * 86400000);
const isWeekend = date => date.getUTCDay() === 0 || date.getUTCDay() === 6;

const nthMonday = (year, month, n) => {
  const first = utc(year, month, 1);
  return addDays(first, ((8 - first.getUTCDay()) % 7) + (n - 1) * 7);
};

// 逢周末顺延到下一个尚未占用的工作日。
function observe(holidays, date) {
  let day = date;
  while (isWeekend(day) || holidays.has(iso(day))) day = addDays(day, 1);
  holidays.add(iso(day));
}

const cache = new Map();

function holidaysOf(year) {
  if (cache.has(year)) return cache.get(year);
  const set = new Set();
  observe(set, utc(year, 1, 1));
  set.add(iso(nthMonday(year, 2, 3))); // Family Day
  set.add(iso(addDays(easterSunday(year), -2))); // Good Friday
  const may24 = utc(year, 5, 24);
  set.add(iso(addDays(may24, -((may24.getUTCDay() + 6) % 7)))); // Victoria Day
  observe(set, utc(year, 7, 1));
  set.add(iso(nthMonday(year, 8, 1))); // Civic Holiday
  set.add(iso(nthMonday(year, 9, 1))); // Labour Day
  if (year >= 2021) observe(set, utc(year, 9, 30));
  set.add(iso(nthMonday(year, 10, 2))); // Thanksgiving
  observe(set, utc(year, 11, 11));
  observe(set, utc(year, 12, 25));
  observe(set, utc(year, 12, 26));
  cache.set(year, set);
  return set;
}

const isValetHoliday = date => holidaysOf(Number(date.slice(0, 4))).has(date);

/** Valet 当天是否会发布日均报价。 */
const valetPublishes = date => !isWeekend(new Date(`${date}T00:00:00Z`)) && !isValetHoliday(date);

module.exports = { isValetHoliday, valetPublishes };
