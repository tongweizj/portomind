const Portfolio = require('../../models/portfolio');
const Transaction = require('../../models/transaction');
const RebalanceRecord = require('../../models/rebalanceRecord');
const { releaseMembers } = require('./members');
const { businessError } = require('../transactionImport/common');

/**
 * 删除组合（Spec #115 R3）：成员账户变为未分配，账户与流水不受影响；再平衡记录随组合删除。
 * 没有归入任何账户的旧流水只靠 portfolioId 追溯来源，存在时拒绝删除，留给迁移处理。
 */
async function deletePortfolioCascade(portfolioId) {
  const portfolio = await Portfolio.findById(portfolioId);
  if (!portfolio) return null;
  if (await Transaction.countDocuments({ portfolioId, sourceAccountId: null })) {
    throw businessError(
      409, 'PORTFOLIO_HAS_UNMIGRATED_TRANSACTIONS', '该组合还有未归入券商账户的旧流水，请先完成迁移再删除'
    );
  }

  // 子资源先处理；若失败，组合本身仍保留，避免产生悬空引用。
  const unassigned = await releaseMembers(portfolioId);
  const rebalanceResult = await RebalanceRecord.deleteMany({ portfolioId });
  await Portfolio.findByIdAndDelete(portfolioId);
  // 删除过程中转入的账户（与 members.assignAccount 的复核配对）
  const late = await releaseMembers(portfolioId);

  return {
    portfolio,
    unassignedAccounts: unassigned + late,
    deletedRebalanceRecords: rebalanceResult.deletedCount ?? rebalanceResult.n ?? 0
  };
}

module.exports = { deletePortfolioCascade };
