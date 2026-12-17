// #46：新鲜度只呈现服务端的判断，前端不自算阈值。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeFreshness, rebalanceWarningText, stalePriceText } from '../src/utils/priceFreshness.js';

const status = (input) => describeFreshness(input).text;

test('状态取服务端 stale：过期 / 正常 / 无法判断', () => {
  assert.equal(describeFreshness({ hasPrice: true, stale: true }).tone, 'warning');
  assert.equal(status({ hasPrice: true, stale: true }), '过期');
  assert.equal(status({ hasPrice: true, stale: false }), '正常');
  assert.equal(status({ hasPrice: true, stale: null }), '新旧未知');
});

test('缺价、新建与停用不显示为正常', () => {
  assert.equal(status({ hasPrice: false }), '缺价');
  assert.equal(status({ hasPrice: false, isNew: true }), '尚未同步');
  assert.equal(status({ hasPrice: true, stale: true, active: false }), '已停用');
});

test('过期价格提示带标的、账户与价格日期', () => {
  assert.equal(stalePriceText({ symbol: 'XIC.TO', priceDate: '2026-01-02', priceStale: true }), 'XIC.TO（价格日期 2026-01-02）');
  assert.equal(stalePriceText({ symbol: 'XIC.TO', priceDate: null, priceStale: null, accountName: '账户一' }), '账户一 · XIC.TO（价格日期未知）');
});

test('再平衡的价格警告代码转成中文，其他代码原样保留', () => {
  assert.equal(rebalanceWarningText('STALE_PRICE:XIC.TO'), 'XIC.TO 价格已过期，建议数量可能不准');
  assert.equal(rebalanceWarningText('UNKNOWN_PRICE_AGE:XIC.TO'), 'XIC.TO 无法判断价格新旧');
  assert.equal(rebalanceWarningText('MISSING_PRICE:XIC.TO'), 'MISSING_PRICE:XIC.TO');
});
