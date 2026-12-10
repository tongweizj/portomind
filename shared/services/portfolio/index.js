const settings      = require('./rebalanceSettings');
const tracker       = require('./positionTracker');
const stats         = require('./stats');
const actualRatios  = require('./actualRatios');
const lister         = require('./listPositions');
const deletion       = require('./deletePortfolio');
const summary        = require('./summary');
const members        = require('./members');

module.exports = {
  getRebalanceSettings: settings.getRebalanceSettings,
  updateRebalanceSettings: settings.updateRebalanceSettings,
  aggregatePositions: tracker.aggregate,
  calculatePnL: tracker.calculatePnL,
  getHistory: tracker.getHistory,
  getOverview: tracker.getOverview,
  assignAccount: members.assignAccount,
  removeAccount: members.removeAccount,
  computeStats: stats.computeStats,
  computeActualRatios: actualRatios.computeActualRatios,
  listPositions: lister.listPositions,
  deletePortfolioCascade: deletion.deletePortfolioCascade,
  computeSummary: summary.computeSummary,
  buildPortfolioSummary: summary.buildPortfolioSummary
};
