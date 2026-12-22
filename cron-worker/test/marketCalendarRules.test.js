"use strict";
// #129：历史市场日规则。公告优先，常规规则只在已知覆盖范围适用，来源不足返回待核对。
const { test } = require('node:test');
const assert = require('node:assert');
const { resolveMarketDay } = require('@portomind/shared/services/marketCalendarRules');

test('上交所 1990-12-19 开业前：保留原因、标为休市而不是交易日', () => {
  const r = resolveMarketDay('CN-SH', '1990-12-18');
  assert.equal(r.kind, 'PRE_LAUNCH');
  assert.equal(r.status, 'CLOSED');
  assert.equal(r.reason, 'PRE_LAUNCH');
  assert.equal(r.source, 'MARKET_LAUNCH');
  assert.notEqual(resolveMarketDay('CN-SH', '1990-12-19').kind, 'PRE_LAUNCH');
});

test('开业日当天且无覆盖资料：待核对，不被推算为交易日', () => {
  const r = resolveMarketDay('CN-SH', '1990-12-19');
  assert.equal(r.kind, 'PENDING');
  assert.equal(r.status, undefined);
});

test('深市没有仓库内可信的开业日：早期日期待核对而非早于启用', () => {
  assert.equal(resolveMarketDay('CN-SZ', '1990-12-10').kind, 'PENDING');
});

test('早于 2022 年的美股六月节不得推算休市；2022-06-20 起按规则休市', () => {
  assert.equal(resolveMarketDay('US', '2021-06-18').kind, 'PENDING');
  assert.equal(resolveMarketDay('US', '2021-06-19').kind, 'PENDING');
  const first = resolveMarketDay('US', '2022-06-20');
  assert.equal(first.kind, 'CONFIRMED');
  assert.equal(first.status, 'CLOSED');
  assert.equal(first.reason, 'HOLIDAY');
});

test('覆盖范围内的普通周末休市、普通工作日开市，并携带来源与覆盖范围', () => {
  const sat = resolveMarketDay('US', '2025-03-01');
  assert.deepEqual([sat.kind, sat.status, sat.reason], ['CONFIRMED', 'CLOSED', 'WEEKEND']);
  const mon = resolveMarketDay('US', '2025-03-03');
  assert.deepEqual([mon.kind, mon.status, mon.reason], ['CONFIRMED', 'OPEN', 'REGULAR']);
  assert.equal(mon.source, 'RULE');
  assert.equal(mon.coverage.from <= '2025-03-03' && '2025-03-03' <= mon.coverage.to, true);
});

test('A 股 2025 静态表：国庆休市；沪深各自得出结果', () => {
  for (const market of ['CN-SH', 'CN-SZ']) {
    const r = resolveMarketDay(market, '2025-10-02');
    assert.deepEqual([r.kind, r.status, r.reason, r.source], ['CONFIRMED', 'CLOSED', 'HOLIDAY', 'STATIC_TABLE']);
  }
});

test('A 股 2027 静态表已复核：节假日确认休市，调休后的普通工作日确认开市；2028 无覆盖仍待核对', () => {
  for (const market of ['CN-SH', 'CN-SZ']) {
    const closed = resolveMarketDay(market, '2027-10-01');
    assert.deepEqual([closed.kind, closed.status, closed.reason], ['CONFIRMED', 'CLOSED', 'HOLIDAY']);
    assert.equal(resolveMarketDay(market, '2027-10-08').status, 'OPEN');
    assert.equal(resolveMarketDay(market, '2027-12-11').reason, 'WEEKEND');
    assert.equal(resolveMarketDay(market, '2028-01-12').kind, 'PENDING');
    assert.equal(resolveMarketDay(market, '2028-01-12').reason, 'NO_COVERAGE');
  }
});

test('加拿大规则（Family Day / Civic Holiday / 9-30 未核实）视为待复核：不入库、回退既有规则', () => {
  for (const date of ['2025-03-03', '2025-02-17', '2025-08-04', '2025-09-30', '2026-12-12']) {
    const r = resolveMarketDay('CA', date);
    assert.deepEqual([r.kind, r.reason], ['PENDING', 'UNREVIEWED_SOURCE']);
  }
});

test('交易所公告优先于常规规则，且可超出覆盖范围', () => {
  const announcements = [
    { market: 'US', date: '2025-03-03', status: 'CLOSED', reason: 'ANNOUNCED_CLOSURE', sourceRef: 'fixture-notice-A' },
    { market: 'US', date: '1990-05-01', status: 'CLOSED', reason: 'ANNOUNCED_CLOSURE', sourceRef: 'fixture-notice-B' }
  ];
  const a = resolveMarketDay('US', '2025-03-03', { announcements });
  assert.deepEqual([a.kind, a.status, a.source, a.sourceRef], ['CONFIRMED', 'CLOSED', 'EXCHANGE_NOTICE', 'fixture-notice-A']);
  assert.equal(resolveMarketDay('US', '1990-05-01', { announcements }).source, 'EXCHANGE_NOTICE');
  assert.equal(resolveMarketDay('CA', '2025-03-03', { announcements }).kind, 'PENDING'); // 公告只针对 US
});

test('不支持的市场与非法日期抛错', () => {
  assert.throws(() => resolveMarketDay('JP', '2025-01-01'), /Unsupported market/);
  assert.throws(() => resolveMarketDay('US', '2025-13-01'), /Invalid date/);
});
