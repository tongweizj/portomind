// 核对用的固定估值输入（TASK-123）：截至指定时点的行情与汇率，只读。迁移前后两侧使用同一份。
// 取价口径同组合与家庭读数：价格按存储键（utils/symbol）查，缺失为 null。

const { toStorageSymbol } = require('../../utils/symbol');
const { SUPPORTED_CURRENCIES } = require('../fxRate.service');

async function readValuation(db, transactions, asOf) {
  const keys = new Map(transactions.filter(tx => tx.symbol).map(tx => [tx.symbol, toStorageSymbol(tx.symbol, tx.market)]));
  const [rows, fx] = await Promise.all([
    db.collection('prices').find({ symbol: { $in: [...new Set(keys.values())] }, timestamp: { $lte: asOf } }).sort({ timestamp: 1, _id: 1 }).toArray(),
    db.collection('fxrates').find({ currency: { $in: [...SUPPORTED_CURRENCIES] }, date: { $lte: asOf } }).sort({ date: 1, _id: 1 }).toArray()
  ]);
  const bySymbol = new Map(rows.filter(row => typeof row.price === 'number').map(row => [row.symbol, row.price]));
  return {
    asOf,
    prices: rows,
    latestPrices: Object.fromEntries([...keys].sort().map(([symbol, key]) => [symbol, bySymbol.get(key) ?? null])),
    rates: Object.fromEntries(fx.map(row => [row.currency, Number(row.rateToCny)]))
  };
}

module.exports = { readValuation };
