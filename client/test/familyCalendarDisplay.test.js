import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adjacentDates, amountText, readingText } from '../src/utils/familyCalendarDisplay.js';

test('前后一日跨月跨年；读数为今天（未结束）时没有后一日', () => {
  assert.deepEqual(adjacentDates({ date: '2026-03-01', finished: true }), { previous: '2026-02-28', next: '2026-03-02' });
  assert.deepEqual(adjacentDates({ date: '2025-12-31', finished: false }), { previous: '2025-12-30', next: null });
});

test('缺项金额显示「待核对」，有依据的零显示 0.00', () => {
  assert.equal(amountText(null), '待核对');
  assert.equal(amountText(0), '0.00');
  assert.equal(amountText(-1234.5), '-1,234.50');
});

test('读数说明区分日终与当日尚未结束', () => {
  assert.equal(readingText({ finished: true, timeZone: 'America/Toronto', cutoff: '2026-12-02T05:00:00.000Z' }), '日终读数（America/Toronto）');
  assert.equal(readingText({ finished: false, timeZone: 'America/Toronto', cutoff: '2026-12-15T15:00:00.000Z' }),
    '当日尚未结束，读数截至 10:00（America/Toronto）');
});
