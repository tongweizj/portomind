// 价格存量盘点（#140）：只做分析，不读写数据库。
// 归并策略：同一业务日以读者所见的最新一条为有效价格，不物理合并；
// 同日多条的日期对自动写入冻结，由管理员处理。
const { MARKET_TIMEZONE, dateBounds, marketDate } = require('../utils/marketTime');
const { normalizeSymbol, baseSymbol, marketFromSuffix, toStorageSymbol } = require('../utils/symbol');
const { isMarketOpenOn } = require('./marketDay.service');

const describe = row => ({
  id: String(row._id),
  timestamp: row.timestamp.toISOString(),
  price: row.price,
  source: row.source ?? null,
  locked: Boolean(row.locked)
});

function analyzePrices(rows, assets = []) {
  const expected = new Set(assets.map(asset => toStorageSymbol(asset.symbol, asset.market)));
  const expectedByBase = new Map([...expected].map(symbol => [baseSymbol(symbol), symbol]));
  const bySource = {};
  const days = new Map();
  const variants = new Map();
  const nonCanonicalTimestamps = [];
  const closedDayRows = [];

  for (const row of rows) {
    const source = row.source || 'UNKNOWN';
    bySource[source] = (bySource[source] || 0) + 1;
    const businessDay = marketDate(row.timestamp, MARKET_TIMEZONE);
    const key = `${row.symbol}|${businessDay}`;
    if (!days.has(key)) days.set(key, []);
    days.get(key).push(row);

    const located = { symbol: row.symbol, businessDay, ...describe(row) };
    if (row.timestamp.getTime() !== dateBounds(businessDay).start.getTime()) nonCanonicalTimestamps.push(located);
    const market = row.market || marketFromSuffix(row.symbol);
    try {
      if (market && !isMarketOpenOn(market, businessDay)) closedDayRows.push(located);
    } catch {
      // 无开休市规则的市场不做判断。
    }

    if (!expected.has(row.symbol)) {
      const target = expectedByBase.get(baseSymbol(normalizeSymbol(row.symbol)));
      if (target) {
        const variant = variants.get(row.symbol) || { symbol: row.symbol, expected: target, count: 0 };
        variant.count += 1;
        variants.set(row.symbol, variant);
      }
    }
  }

  const sameDayConflicts = [...days.entries()].filter(([, group]) => group.length > 1).map(([key, group]) => {
    const [symbol, businessDay] = key.split('|');
    const sorted = [...group].sort((a, b) => b.timestamp - a.timestamp);
    return {
      symbol,
      businessDay,
      effectiveId: String(sorted[0]._id),
      valuesDiffer: new Set(sorted.map(row => row.price)).size > 1,
      rows: sorted.map(describe)
    };
  });

  return {
    total: rows.length, bySource, sameDayConflicts, nonCanonicalTimestamps, closedDayRows,
    symbolVariants: [...variants.values()]
  };
}

module.exports = { analyzePrices };
