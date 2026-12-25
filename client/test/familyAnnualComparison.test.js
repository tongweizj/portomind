import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  annualAccountLabel,
  annualDeltaText,
  annualDeltaTone,
  annualUnavailableText,
  annualYearOptions,
  normalizeAnnualYear,
  normalizeCalendarView,
} from '../src/utils/annualComparisonDisplay.js';

test('年度比较 URL：view 只接受 year，其余回落按日；年份限定为家庭当前年及以前', () => {
  assert.equal(normalizeCalendarView('year'), 'year');
  for (const value of [null, '', 'day', 'records']) assert.equal(normalizeCalendarView(value), 'day');
  assert.equal(normalizeAnnualYear('2025', 2026), 2025);
  for (const value of [null, '', 'abc', '2025.5', '2027', '999']) assert.equal(normalizeAnnualYear(value, 2026), 2026);
  assert.deepEqual(annualYearOptions(2026).slice(0, 3), [2026, 2025, 2024]);
});

test('差额文案区分增加、减少与持平；涨红跌绿口径来自展示工具', () => {
  assert.equal(annualDeltaText(2000), '增加 ¥2,000.00');
  assert.equal(annualDeltaText(-1500), '减少 ¥1,500.00');
  assert.equal(annualDeltaText(0), '持平');
  assert.equal(annualDeltaText(null), '—');
  assert.deepEqual([annualDeltaTone(1), annualDeltaTone(-1), annualDeltaTone(0)], ['up', 'down', 'flat']);
});

test('不可比较原因区分上一年无估值、所选年无估值与无共同账户', () => {
  assert.match(annualUnavailableText({ year: 2025, reason: 'NO_START_VALUATION' }).detail, /上一年（2024）/);
  assert.match(annualUnavailableText({ year: 2026, reason: 'NO_END_VALUATION' }).detail, /所选年份（2026）/);
  const overlap = annualUnavailableText({
    year: 2025,
    reason: 'NO_COMPARABLE_ACCOUNTS',
    removedAccounts: [{ accountId: 'a' }],
    addedAccounts: [{ accountId: 'b' }, { accountId: 'c' }],
  });
  assert.match(overlap.detail, /期初 1 户、期末 2 户/);
});

test('账户标签保留券商与账户名，缺券商时不拼空分隔符', () => {
  assert.equal(annualAccountLabel({ broker: '华泰证券', accountName: '长钱账户' }), '华泰证券 · 长钱账户');
  assert.equal(annualAccountLabel({ broker: null, accountName: '未分配账户' }), '未分配账户');
});
