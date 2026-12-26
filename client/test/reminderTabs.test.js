import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_REMINDER_VIEW,
  REMINDER_VIEWS,
  normalizeReminderView,
  reminderViewParams,
  selectLogTabParams,
} from '../src/constants/logTabs.js';

test('提醒子视图固定为待处理、规则、家庭资产，默认待处理', () => {
  assert.deepEqual(REMINDER_VIEWS.map(view => view.key), ['pending', 'rules', 'assets']);
  assert.equal(DEFAULT_REMINDER_VIEW, 'pending');
});

test('提醒子视图只接受白名单，空值与非法值回退待处理', () => {
  for (const view of REMINDER_VIEWS) assert.equal(normalizeReminderView(view.key), view.key);
  for (const value of [null, '', ' records ', 'table', '__proto__']) {
    assert.equal(normalizeReminderView(value), 'pending');
  }
});

test('切换运维页签清理子视图，避免资产与提醒串用 view', () => {
  const current = new URLSearchParams('tab=alerts&view=pending&portfolioId=p1');
  const next = selectLogTabParams(current, 'assets');
  assert.equal(next.get('tab'), 'assets');
  assert.equal(next.has('view'), false);
  assert.equal(next.get('portfolioId'), 'p1');

  const reminders = selectLogTabParams(new URLSearchParams('tab=assets&view=records'), 'alerts');
  assert.equal(reminders.get('tab'), 'alerts');
  assert.equal(reminders.has('view'), false);
});

test('提醒视图参数统一写 tab=alerts 与 view，非待处理视图清掉组合筛选', () => {
  const pending = reminderViewParams(new URLSearchParams('tab=assets&view=records'), 'pending', { portfolioId: 'p1' });
  assert.equal(pending.get('tab'), 'alerts');
  assert.equal(pending.get('view'), 'pending');
  assert.equal(pending.get('portfolioId'), 'p1');

  const cleared = reminderViewParams(pending, 'pending', { portfolioId: '' });
  assert.equal(cleared.has('portfolioId'), false);

  const rules = reminderViewParams(pending, 'rules');
  assert.equal(rules.get('view'), 'rules');
  assert.equal(rules.has('portfolioId'), false);
});
