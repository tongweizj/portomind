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

// #221：估值依据「采用价格」保留同次响应的有效小数位；12.3456 × 1,000 = 12,345.60 可由页面单价复算
import { fmtPrice, fmtPriceExact } from '../src/utils/priceDisplay.js';
import { formatMoney } from '../src/utils/ledgerDisplay.js';

test('fmtPriceExact：完整单价精度，复算与同次响应的原币市值一致', () => {
  const response = { price: 12.3456, quantity: 1000, marketValue: 12345.6, currency: 'USD' };
  assert.equal(fmtPrice(response.price, 'USD'), '$12.35', '持仓表口径不变（现行 2 位）');
  const shown = fmtPriceExact(response.price, 'USD');
  assert.equal(shown, '$12.3456');
  const recomputed = Number(shown.replace('$', '')) * response.quantity;
  assert.equal(formatMoney(recomputed), '12,345.60');
  assert.equal(formatMoney(recomputed), formatMoney(response.marketValue));
});

test('fmtPriceExact：普通报价按币种位数可读，缺价仍为「—」，其他币种位数不同', () => {
  assert.equal(fmtPriceExact(12.3, 'USD'), '$12.30');
  assert.equal(fmtPriceExact(100, 'CAD'), 'C$100.00');
  assert.equal(fmtPriceExact(1.5, 'CNY'), '¥1.500');
  assert.equal(fmtPriceExact(1.23456, 'CNY'), '¥1.23456');
  assert.equal(fmtPriceExact(0.00000123, 'HKD'), 'HK$0.00000123');
  for (const missing of [null, undefined, Number.NaN, 'abc']) assert.equal(fmtPriceExact(missing, 'USD'), '—');
});

// #221 补充：不固定位数舍入；正价格不得显示为零；与同次响应数值逐位一致
test('fmtPriceExact：超过 8 位小数的单价原样显示，极小正价格不显示为零', () => {
  assert.equal(fmtPriceExact(12.123456789, 'USD'), '$12.123456789');
  assert.equal(fmtPriceExact(0.000000001, 'USD'), '$0.000000001');
  assert.equal(fmtPriceExact(1.5e-7, 'CAD'), 'C$0.00000015');
  assert.equal(fmtPriceExact(-1e-9, 'USD'), '$-0.000000001');
  assert.equal(fmtPriceExact(1e21, 'USD'), '$1000000000000000000000.00');
  assert.equal(fmtPriceExact('12.123456789', 'USD'), '$12.123456789', '接口以字符串返回时同样适用');
  for (const price of [12.3456, 12.123456789, 0.000000001, 1e-7, 30, 0.5]) {
    assert.equal(Number(fmtPriceExact(price, 'USD').replace('$', '')), price, `显示值与响应逐位一致：${price}`);
    assert.ok(price <= 0 || Number(fmtPriceExact(price, 'USD').replace(/[^0-9.]/g, '')) > 0, '正价格不显示为零');
  }
  assert.equal(fmtPriceExact(0, 'USD'), '$0.00', '真实为 0 的价格不改变');
  assert.equal(fmtPriceExact(Infinity, 'USD'), '—');
});
