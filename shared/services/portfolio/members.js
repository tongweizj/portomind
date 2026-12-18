// 组合成员（TASK-120 / Spec #115 R3）：归属的唯一事实是 SourceAccount.portfolioId。
// 转入、移出都是对单个账户文档的一次条件更新，因此任何并发下账户至多属于一个组合；
// 归属变化不触碰流水，也不取账户锁。组合 / 家庭读数一律由当前成员推导，没有需要同步的副本。

const mongoose = require('mongoose');
const Portfolio = require('../../models/portfolio');
const SourceAccount = require('../../models/sourceAccount');
const { requireAccount } = require('../transaction/accountLedger');
const { getBrokerageAccount } = require('../brokerageAccount.service');
const { businessError } = require('../transactionImport/common');

const sameId = (left, right) => String(left ?? '') === String(right ?? '');

/** 组合当前成员账户的 id（字符串）。 */
async function memberAccountIds(portfolioId) {
  const accounts = await SourceAccount.find({ portfolioId }).select('_id').lean();
  return accounts.map(account => String(account._id));
}

function assertPortfolioId(id) {
  if (!mongoose.Types.ObjectId.isValid(id)) throw businessError(400, 'INVALID_PORTFOLIO_ID', '组合 id 无效');
}

async function requirePortfolio(portfolioId) {
  assertPortfolioId(portfolioId);
  if (!await Portfolio.exists({ _id: portfolioId })) throw businessError(404, 'PORTFOLIO_NOT_FOUND', '组合不存在');
}

async function membershipChanged(accountId) {
  return businessError(
    409, 'ACCOUNT_MEMBERSHIP_CHANGED', '该账户的归属刚被修改，没有执行本次操作；请核对当前归属后重新确认',
    { account: await getBrokerageAccount(accountId) }
  );
}

/**
 * 把账户加入 / 转入组合。
 * @param {object} options.fromPortfolioId 用户确认时看到的原组合（null = 未分配），必填；与当前归属不符即拒绝。
 * 账户已在目标组合时视为同一确认的重复提交，直接返回。
 */
async function assignAccount(portfolioId, accountId, { fromPortfolioId } = {}) {
  if (fromPortfolioId === undefined) {
    throw businessError(400, 'FROM_PORTFOLIO_REQUIRED', '请给出确认时账户所属的组合（未分配传 null）');
  }
  if (fromPortfolioId !== null) assertPortfolioId(fromPortfolioId);
  await requirePortfolio(portfolioId);
  await requireAccount(accountId);

  const moved = await SourceAccount.findOneAndUpdate(
    { _id: accountId, portfolioId: fromPortfolioId }, { $set: { portfolioId } }, { returnDocument: 'after' }
  ).lean();
  if (!moved && !sameId((await requireAccount(accountId)).portfolioId, portfolioId)) throw await membershipChanged(accountId);

  // 与删除组合并发：删除方在组合消失后再清一次成员，本方在写入后复核组合仍在，二者必有一方清掉悬空归属
  if (!await Portfolio.exists({ _id: portfolioId })) {
    await SourceAccount.updateOne({ _id: accountId, portfolioId }, { $set: { portfolioId: null } });
    throw businessError(404, 'PORTFOLIO_NOT_FOUND', '目标组合刚被删除，账户现为未分配');
  }
  return getBrokerageAccount(accountId);
}

/** 把账户移出组合（变为未分配）。账户已转到其他组合时拒绝；已是未分配时直接返回。 */
async function removeAccount(portfolioId, accountId) {
  assertPortfolioId(portfolioId);
  await requireAccount(accountId);
  const removed = await SourceAccount.findOneAndUpdate(
    { _id: accountId, portfolioId }, { $set: { portfolioId: null } }, { returnDocument: 'after' }
  ).lean();
  if (!removed && (await requireAccount(accountId)).portfolioId) throw await membershipChanged(accountId);
  return getBrokerageAccount(accountId);
}

/** 组合的全部成员变为未分配，返回账户数（删除组合用）。 */
async function releaseMembers(portfolioId) {
  const { modifiedCount } = await SourceAccount.updateMany({ portfolioId }, { $set: { portfolioId: null } });
  return modifiedCount;
}

module.exports = { memberAccountIds, requirePortfolio, assignAccount, removeAccount, releaseMembers };
