const tracker = require('./positionTracker');

const rounded = value => (value == null ? null : Number(value.toFixed(2)));

module.exports.computeStats = async function computeStats(portfolioId) {
  return (await tracker.aggregate(portfolioId)).map(position => ({
    symbol: position.symbol,
    assetType: position.assetType,
    quantity: position.quantity,
    remainingCost: rounded(position.remainingCost),
    totalCost: rounded(position.remainingCost),
    avgCost: rounded(position.avgCost),
    realizedPnl: rounded(position.realizedPnl)
  }));
};
