// #140：价格盘点（只读分析）。
const test = require('node:test');
const assert = require('node:assert/strict');

const { analyzePrices } = require('@portomind/shared/services/priceInventory.service');

const row = (id, symbol, iso, price, extra = {}) => ({ _id: id, symbol, timestamp: new Date(iso), price, ...extra });

test('盘点同日冲突、旧时间戳桶、来源不明与旧代码写法', () => {
  const report = analyzePrices([
    row('a', 'VOO.US', '2026-08-24T04:00:00Z', 100, { source: 'DAILY' }),
    row('b', 'VOO.US', '2026-08-24T19:00:00Z', 101),
    row('c', 'VOO', '2026-08-25T04:00:00Z', 102),
    // 多伦多 08-23（周日）桶里的 A 股价格：旧的跨时区归桶
    row('d', '600519.SS', '2026-08-23T04:00:00Z', 1400, { market: 'CN-SH' })
  ], [{ symbol: 'VOO', market: 'US' }, { symbol: '600519', market: 'CN-SH' }]);

  assert.equal(report.total, 4);
  assert.deepEqual(report.bySource, { DAILY: 1, UNKNOWN: 3 });
  assert.deepEqual(report.sameDayConflicts.map(c => [c.symbol, c.businessDay, c.effectiveId, c.valuesDiffer, c.rows.length]),
    [['VOO.US', '2026-08-24', 'b', true, 2]]);
  assert.deepEqual(report.nonCanonicalTimestamps.map(r => r.id), ['b']);
  assert.deepEqual(report.closedDayRows.map(r => [r.id, r.businessDay]), [['d', '2026-08-23']]);
  assert.deepEqual(report.symbolVariants, [{ symbol: 'VOO', expected: 'VOO.US', count: 1 }]);
});
