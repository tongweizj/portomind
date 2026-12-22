// #151：A 股 / 港股节假日表。期望值来自官方发布，不从实现推导：
//   A 股 2026：上证公告〔2025〕45号；A 股 2027：国办发明电〔2026〕10号，并与上海期货交易所〔2026〕302号公告核对一致
//   港股 2026 / 2027：香港政府公众假期数据 https://www.1823.gov.hk/common/ical/en.json

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-holiday-tables-logs');

const test = require('node:test');
const assert = require('node:assert/strict');
const { isMarketOpenToday } = require('@portomind/shared/services/calendar.service');
const { resolveMarketDay } = require('@portomind/shared/services/marketCalendarRules');

/** 该年全部周一至周五的休市日（按日历服务逐日判定） */
function weekdayClosures(market, year) {
  const closed = [];
  for (let day = new Date(`${year}-01-01T04:00:00Z`); day.getUTCFullYear() === year; day = new Date(day.getTime() + 86_400_000)) {
    if (![0, 6].includes(day.getUTCDay()) && !isMarketOpenToday(market, day)) closed.push(day.toISOString().slice(5, 10));
  }
  return closed;
}

const EXPECTED = {
  'CN 2026': ['01-01', '01-02', '02-16', '02-17', '02-18', '02-19', '02-20', '02-23', '04-06', '05-01', '05-04', '05-05',
    '06-19', '09-25', '10-01', '10-02', '10-05', '10-06', '10-07'],
  'CN 2027': ['01-01', '02-05', '02-08', '02-09', '02-10', '02-11', '02-12', '04-05', '05-03', '05-04', '05-05',
    '06-09', '09-15', '10-01', '10-04', '10-05', '10-06', '10-07'],
  'HK 2026': ['01-01', '02-17', '02-18', '02-19', '04-03', '04-06', '04-07', '05-01', '05-25', '06-19', '07-01',
    '10-01', '10-19', '12-25'],
  'HK 2027': ['01-01', '02-08', '02-09', '03-26', '03-29', '04-05', '05-13', '06-09', '07-01', '09-16', '10-01',
    '10-08', '12-27']
};

for (const [name, expected] of Object.entries(EXPECTED)) {
  const [market, year] = name.split(' ');
  test(`${name} 工作日休市日与官方发布一致`, () => {
    assert.deepEqual(weekdayClosures(market, Number(year)), expected);
  });
}

test('有官方发布的年份视为已复核；未维护的年份仍待核对', () => {
  const status = (market, date) => resolveMarketDay(market, date);
  for (const [market, date] of [['CN-SH', '2026-02-23'], ['CN-SZ', '2026-02-23'], ['HK', '2026-04-07'], ['HK', '2027-02-08'], ['CN-SH', '2027-02-08'], ['CN-SZ', '2027-10-01']]) {
    assert.equal(status(market, date).kind, 'CONFIRMED', `${market} ${date}`);
    assert.equal(status(market, date).status, 'CLOSED', `${market} ${date}`);
  }
  assert.equal(status('CN-SH', '2028-02-08').kind, 'PENDING');
  assert.equal(status('CN-SH', '2028-02-08').reason, 'NO_COVERAGE');
});
