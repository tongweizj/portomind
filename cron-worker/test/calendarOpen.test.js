// #206：isMarketOpenToday 去掉逐次 dayjs.tz 后的差分回归：与改前的 dayjs 实现逐日逐时刻比对。
const test = require('node:test');
const assert = require('node:assert/strict');
const dayjs = require('dayjs');
dayjs.extend(require('dayjs/plugin/utc'));
dayjs.extend(require('dayjs/plugin/timezone'));
const { isMarketOpenToday, usHolidays, caHolidays } = require('@portomind/shared/services/calendar.service');
const { MARKETS, CN_HOLIDAYS, HK_HOLIDAYS } = require('@portomind/shared/config/markets');

// 改前实现（参照）：dayjs(date).tz(...) 取当地日期、年份与星期
function reference(market, date) {
  const config = MARKETS[market];
  const day = dayjs(date).tz(config.timezone);
  const dateStr = day.format('YYYY-MM-DD');
  const year = day.year();
  if (day.day() === 0 || day.day() === 6) return false;
  if (market === 'CN') return !(CN_HOLIDAYS[year] || []).includes(dateStr);
  if (market === 'HK') return !(HK_HOLIDAYS[year] || []).includes(dateStr);
  return !(market === 'US' ? usHolidays(year) : caHolidays(year)).has(dateStr);
}

test('2023-2025 逐日、多个 UTC 时刻（含各市场日界两侧）：与 dayjs 参照实现完全一致', () => {
  const hours = [0, 3, 4, 5, 12, 15, 16, 20, 23];
  let compared = 0;
  for (let t = Date.UTC(2023, 0, 1); t < Date.UTC(2026, 0, 1); t += 86_400_000) {
    for (const hour of hours) {
      const date = new Date(t + hour * 3_600_000 + 59_000);
      for (const market of ['US', 'CA', 'CN', 'HK']) {
        assert.equal(isMarketOpenToday(market, date), reference(market, date), `${market} ${date.toISOString()}`);
        compared += 1;
      }
    }
  }
  assert.ok(compared > 30000);
});

test('已知节日：美国感恩节与加拿大国庆日休市，普通工作日开市，周末休市', () => {
  assert.equal(isMarketOpenToday('US', new Date('2024-11-28T15:00:00Z')), false);
  assert.equal(isMarketOpenToday('CA', new Date('2024-07-01T15:00:00Z')), false);
  assert.equal(isMarketOpenToday('US', new Date('2024-11-27T15:00:00Z')), true);
  assert.equal(isMarketOpenToday('US', new Date('2024-11-30T15:00:00Z')), false);
});

test('入参兼容 Date、ISO 字符串与 dayjs 对象', () => {
  const iso = '2024-11-28T15:00:00Z';
  for (const input of [new Date(iso), iso, dayjs(iso)]) assert.equal(isMarketOpenToday('US', input), false);
});
