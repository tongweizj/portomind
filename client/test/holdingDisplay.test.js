// TASK-178：持仓概览的收益与现价呈现（组合与券商账户共用）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeHoldingPnl, describeRealizedPnl, formatSignedAmount, pnlTone, priceDateLabel } from '../src/utils/holdingDisplay.js';

test('剩余成本 2,000、市值 2,120：持有收益 +120.00（+6.00%），金额旁无币种单位，正值为红', () => {
  assert.deepEqual(describeHoldingPnl({ amount: 120, pct: 6 }), { text: '+120.00（+6.00%）', tone: 'up' });
});

test('无成本基准：百分比显示「—」，金额仍显示', () => {
  assert.deepEqual(describeHoldingPnl({ amount: 120, pct: null }), { text: '+120.00（—）', tone: 'up' });
});

test('浮亏 30：-30.00（-1.50%），负值为绿；缺项整格「—」且中性', () => {
  assert.deepEqual(describeHoldingPnl({ amount: -30, pct: -1.5 }), { text: '-30.00（-1.50%）', tone: 'down' });
  assert.deepEqual(describeHoldingPnl({ amount: null, pct: null }), { text: '—', tone: 'neutral' });
  assert.deepEqual(describeHoldingPnl({ amount: undefined, pct: 3 }), { text: '—', tone: 'neutral' });
});

test('零值中性、无符号；舍入后为零同样中性', () => {
  assert.deepEqual(describeHoldingPnl({ amount: 0, pct: 0 }), { text: '0.00（0.00%）', tone: 'neutral' });
  assert.equal(pnlTone(0), 'neutral');
  assert.equal(formatSignedAmount(0.001), '0.00');
});

test('累计收益：卖出 160、费用 5、对应成本 55 → +100.00；千分位；缺项「—」', () => {
  assert.deepEqual(describeRealizedPnl(100), { text: '+100.00', tone: 'up' });
  assert.deepEqual(describeRealizedPnl(-1234.5), { text: '-1,234.50', tone: 'down' });
  assert.deepEqual(describeRealizedPnl(null), { text: '—', tone: 'neutral' });
});

test('现价旁的报价日期：有价且有日期才显示', () => {
  assert.equal(priceDateLabel({ latestPrice: 100, priceDate: '2026-12-11' }), '2026-12-11');
  assert.equal(priceDateLabel({ latestPrice: null, priceDate: '2026-12-11' }), null);
  assert.equal(priceDateLabel({ latestPrice: 100, priceDate: null }), null);
});
