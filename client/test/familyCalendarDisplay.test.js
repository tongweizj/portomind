import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adjacentDates, amountText, dayAmountText, priceStatusText, rateStatusText, rateText, readingText } from '../src/utils/familyCalendarDisplay.js';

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

test('估值金额：不完整时给出已知部分并标明，完全未知不显示 0', () => {
  assert.equal(dayAmountText({ cnyValue: 115834.4, incomplete: false }), '¥115,834.40');
  assert.equal(dayAmountText({ cnyValue: null, valuedCnyValue: 41548, incomplete: true }), '已知 ¥41,548.00（估值不完整）');
  assert.equal(dayAmountText({ totalCny: 5, incomplete: true }), '已知 ¥5.00（估值不完整）');
  assert.equal(dayAmountText({ cnyValue: null, valuedCnyValue: null, incomplete: true }), '—（估值不完整）');
});

test('价格依据区分沿用与应到未到，并保留原报价日', () => {
  assert.equal(priceStatusText({ priceStatus: 'current' }), '当日收盘');
  assert.equal(priceStatusText({ priceStatus: 'carried', priceDate: '2026-10-09' }), '沿用 2026-10-09 报价');
  assert.equal(priceStatusText({ priceStatus: 'overdue', expectedDate: '2026-10-13', currency: 'CAD', lastQuote: { price: 40, date: '2026-10-09' } }),
    '应到未到（应有 2026-10-13）；最近 40 CAD @ 2026-10-09，未采用');
  assert.equal(priceStatusText({ priceStatus: 'missing' }), '缺报价');
});

test('汇率写明折算方向与沿用情况', () => {
  assert.equal(rateText({ currency: 'USD', rate: 7.12 }), '1 USD = 7.12 CNY');
  assert.equal(rateText({ currency: 'CNY', rate: 1 }), '—');
  assert.equal(rateStatusText({ currency: 'CAD', rateStatus: 'carried', rateDate: '2026-10-09' }), '沿用 2026-10-09 报价');
  assert.equal(rateStatusText({ currency: 'CAD', rateStatus: 'overdue', lastRate: { rate: 5.1, date: '2026-10-06' } }),
    '应到未到；最近 5.1 @ 2026-10-06，未采用');
  assert.equal(rateStatusText({ currency: 'CAD', rateStatus: 'current', rateBasis: 'sync', rateDate: '2026-10-12' }), '当日（仅同步日期）');
});
