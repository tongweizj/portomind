// #206：marketTime 的行为固化（夏令时边界、跨时区、默认时区取值）。性能优化前后断言必须一致。
// 期望值按 UTC 偏移独立推出（多伦多冬令 -05:00 / 夏令 -04:00），不由被测实现生成。
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MARKET_TIMEZONE, isDateString, dateBounds, monthBounds, marketDate, todayString, canonicalDayTimestamp
} = require('@portomind/shared/utils/marketTime');

const iso = date => date.toISOString();

test('测试环境的 MARKET_TIMEZONE 为默认 America/Toronto', () => {
  assert.equal(MARKET_TIMEZONE, 'America/Toronto');
});

test('isDateString：格式与真实日期都要成立', () => {
  for (const ok of ['2024-02-29', '2024-03-10', '2024-11-03', '1970-01-01']) assert.equal(isDateString(ok), true, ok);
  for (const bad of ['2023-02-29', '2024-02-30', '2024-13-01', '2024-00-10', '2024-1-01', '', null, undefined, '2024-03-10T00:00']) {
    assert.equal(isDateString(bad), false, String(bad));
  }
});

test('dateBounds：普通日、春季前移日（23 小时）、秋季回拨日（25 小时）、闰日', () => {
  const cases = {
    '2024-01-15': ['2024-01-15T05:00:00.000Z', '2024-01-16T05:00:00.000Z'],
    '2024-03-10': ['2024-03-10T05:00:00.000Z', '2024-03-11T04:00:00.000Z'],
    '2024-11-03': ['2024-11-03T04:00:00.000Z', '2024-11-04T05:00:00.000Z'],
    '2024-02-29': ['2024-02-29T05:00:00.000Z', '2024-03-01T05:00:00.000Z'],
    '2023-12-31': ['2023-12-31T05:00:00.000Z', '2024-01-01T05:00:00.000Z'],
  };
  for (const [day, [start, end]] of Object.entries(cases)) {
    const bounds = dateBounds(day);
    assert.deepEqual([iso(bounds.start), iso(bounds.end)], [start, end], day);
  }
  assert.throws(() => dateBounds('2024-02-30'), /Invalid date format/);
});

test('monthBounds：夏令时月份、跨年、非法参数', () => {
  const cases = [
    [2024, 3, '2024-03-01T05:00:00.000Z', '2024-04-01T04:00:00.000Z'],
    [2024, 11, '2024-11-01T04:00:00.000Z', '2024-12-01T05:00:00.000Z'],
    [2024, 12, '2024-12-01T05:00:00.000Z', '2025-01-01T05:00:00.000Z'],
    [2024, 2, '2024-02-01T05:00:00.000Z', '2024-03-01T05:00:00.000Z'],
  ];
  for (const [year, month, start, end] of cases) {
    const bounds = monthBounds(year, month);
    assert.deepEqual([iso(bounds.start), iso(bounds.end)], [start, end], `${year}-${month}`);
  }
  assert.throws(() => monthBounds(2024, 13), /Invalid year\/month/);
  assert.throws(() => monthBounds(1969, 1), /Invalid year\/month/);
});

test('marketDate：按时区归桶，边界精确到秒（多伦多夏令时切换日、上海、UTC）', () => {
  assert.equal(marketDate(new Date('2024-03-11T03:59:59Z'), 'America/Toronto'), '2024-03-10');
  assert.equal(marketDate(new Date('2024-03-11T04:00:00Z'), 'America/Toronto'), '2024-03-11');
  assert.equal(marketDate(new Date('2024-11-04T04:59:59Z'), 'America/Toronto'), '2024-11-03');
  assert.equal(marketDate(new Date('2024-11-04T05:00:00Z'), 'America/Toronto'), '2024-11-04');
  assert.equal(marketDate(new Date('2024-03-10T15:59:59Z'), 'Asia/Shanghai'), '2024-03-10');
  assert.equal(marketDate(new Date('2024-03-10T16:00:00Z'), 'Asia/Shanghai'), '2024-03-11');
  assert.equal(marketDate(new Date('2024-03-10T23:59:59Z'), 'UTC'), '2024-03-10');
});

test('marketDate 默认时区：每次调用读 SCHEDULER_TIMEZONE，其次 MARKET_TIMEZONE，最后 America/Toronto', (t) => {
  const instant = new Date('2024-03-10T20:00:00Z'); // 多伦多 16:00 同日，上海次日 04:00
  const saved = { s: process.env.SCHEDULER_TIMEZONE, m: process.env.MARKET_TIMEZONE };
  t.after(() => {
    for (const [key, value] of [['SCHEDULER_TIMEZONE', saved.s], ['MARKET_TIMEZONE', saved.m]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  delete process.env.SCHEDULER_TIMEZONE; delete process.env.MARKET_TIMEZONE;
  assert.equal(marketDate(instant), '2024-03-10');
  process.env.MARKET_TIMEZONE = 'Asia/Shanghai';
  assert.equal(marketDate(instant), '2024-03-11');
  process.env.SCHEDULER_TIMEZONE = 'America/Toronto';
  assert.equal(marketDate(instant), '2024-03-10');
  process.env.SCHEDULER_TIMEZONE = 'Not/AZone';
  assert.throws(() => marketDate(instant), RangeError);
});

test('todayString 与 canonicalDayTimestamp 沿用 MARKET_TIMEZONE 日界', () => {
  assert.equal(todayString(new Date('2024-03-11T03:59:59Z')), '2024-03-10');
  assert.equal(todayString(new Date('2024-03-11T04:00:00Z')), '2024-03-11');
  assert.equal(iso(canonicalDayTimestamp('2024-03-11T03:59:59Z')), '2024-03-10T05:00:00.000Z');
  assert.equal(iso(canonicalDayTimestamp(new Date('2024-11-04T05:00:00Z'))), '2024-11-04T05:00:00.000Z');
  assert.throws(() => canonicalDayTimestamp('not a date'), /Invalid price timestamp/);
});
