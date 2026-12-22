// TASK-179 / TASK-180：逐户概要与账户摘要的展示口径、侧栏点击规则。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountAmountText, formatCnyFixed, groupSubtotalText, groupTitle, splitGroups, INCOMPLETE_TEXT } from '../src/utils/householdDisplay.js';
import { parentClick } from '../src/utils/sidebarNav.js';

test('账户行固定两位小数；缺项「—」', () => {
  assert.equal(formatCnyFixed(100), '¥100.00');
  assert.equal(formatCnyFixed(20800), '¥20,800.00');
  assert.equal(formatCnyFixed(200.01), '¥200.01');
  assert.equal(formatCnyFixed(null), '—');
});

test('估值不完整的账户显示「—（估值不完整）」，不显示可估值部分', () => {
  assert.equal(INCOMPLETE_TEXT, '—（估值不完整）');
  assert.equal(accountAmountText({ cnyValue: null, valuedCnyValue: 5200, incomplete: true }), '—（估值不完整）');
  assert.equal(accountAmountText({ cnyValue: 12800, incomplete: false }), '¥12,800.00');
  assert.equal(accountAmountText({ cnyValue: null, incomplete: false }), '—（估值不完整）', '缺值同样不当 0 显示');
  assert.equal(accountAmountText({ cnyValue: 0, incomplete: false }), '¥0.00');
});

test('组合小计缺项显示「—（估值不完整）」', () => {
  assert.equal(groupSubtotalText({ cnyValue: 20800 }), '¥20,800.00');
  assert.equal(groupSubtotalText({ cnyValue: null }), '—（估值不完整）');
});

test('组合数含有成员的归档组合、不含未分配；未分配无成员时不出现', () => {
  const groups = [
    { portfolioId: 'a', name: '加拿大长钱', accountCount: 2 },
    { portfolioId: 'b', name: '旧组合', archived: true, accountCount: 1 },
    { portfolioId: null, name: '未分配账户', accountCount: 1 }
  ];
  const { portfolios, unassigned, portfolioCount } = splitGroups(groups);
  assert.equal(portfolioCount, 2);
  assert.deepEqual(portfolios.map(groupTitle), ['加拿大长钱', '旧组合（已归档）']);
  assert.equal(unassigned.name, '未分配账户');
  assert.equal(splitGroups(groups.slice(0, 2)).unassigned, null);
  assert.deepEqual(splitGroups(undefined), { portfolios: [], unassigned: null, portfolioCount: 0 });
});

test('侧栏：收起时点击 → 展开并进入落点；展开时点击 → 只收起，不跳转', () => {
  assert.deepEqual(parentClick(false), { expanded: true, navigate: true });
  assert.deepEqual(parentClick(true), { expanded: false, navigate: false });
});
