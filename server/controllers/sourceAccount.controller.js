// TASK-117：券商账户（SourceAccount）协议层。校验、唯一性与删除规则全部在 shared 服务。

const brokerageAccounts = require('@portomind/shared/services/brokerageAccount.service');
const accountClear = require('@portomind/shared/services/accountClear.service');
const accountLedger = require('@portomind/shared/services/transaction/accountLedger');
const { getAccountValuation } = require('@portomind/shared/services/familySummary.service');
const accountTransfer = require('@portomind/shared/services/transaction/accountTransfer');
const transactions = require('@portomind/shared/services/transaction.service');
const cashReconciliation = require('@portomind/shared/services/transactionImport/cashReconciliation');
const accountOpening = require('@portomind/shared/services/accountOpening.service');
const { success, pagination, parsePagination } = require('../utils/apiResponse');
const { validPagination } = require('../utils/pagination');
const { respondServiceError } = require('../utils/errorResponse');

function handle(run, options) {
  return async (req, res, next) => {
    try {
      return success(res, await run(req), options);
    } catch (error) {
      if (error.name === 'ValidationError' || error.name === 'CastError') error.status = 400;
      return respondServiceError(req, res, next, error);
    }
  };
}

exports.list = handle(() => brokerageAccounts.listBrokerageAccounts());
exports.get = handle(req => brokerageAccounts.getBrokerageAccount(req.params.id));
exports.create = handle(req => brokerageAccounts.createBrokerageAccount(req.body), { status: 201 });
exports.update = handle(req => brokerageAccounts.updateBrokerageAccount(req.params.id, req.body));
// #190：清空全部流水 / 删除账户均为两步式：先预览确认范围（scopeToken），再带令牌确认
exports.previewClearLedger = handle(req => accountClear.previewClearLedger(req.params.id));
exports.clearLedger = handle(req => accountClear.clearLedger(req.params.id, req.body));
exports.previewDeleteAccount = handle(req => accountClear.previewDeleteAccount(req.params.id));
exports.deleteAccount = handle(req => accountClear.deleteAccount(req.params.id, req.body));
// TASK-103：按币种核对已结算现金（只读计算；期初 / 期末余额随请求提供，不落库）
exports.reconcileCash = handle(req => cashReconciliation.reconcileCash(req.params.id, req.body || {}));

// #185：结单期初。录入 / 更正 / 与补齐的历史核对（apply=false 只读）；同一内容重试幂等
exports.getOpening = handle(req => accountOpening.getOpening(req.params.id));
exports.createOpening = async (req, res, next) => {
  try {
    const result = await accountOpening.createOpening(req.params.id, req.body);
    return success(res, result, { status: result.replayed ? 200 : 201 });
  } catch (error) {
    return respondServiceError(req, res, next, error);
  }
};
exports.correctOpening = handle(req => accountOpening.correctOpening(req.params.id, req.body));
exports.reconcileOpening = handle(req => accountOpening.reconcileOpening(req.params.id, { apply: req.body?.apply === true }));

// ── TASK-118：账户账本。写入目标只由路由中的账户决定 ──

// TR-08：A 股整手软警告（不阻断，附加到响应）
const withWarnings = transaction => ({
  ...transaction,
  warnings: transactions.detectLotWarnings({ asset: transaction, action: transaction.action, quantity: transaction.quantity })
});

exports.listTransactions = async (req, res, next) => {
  if (!validPagination(req, res)) return;
  try {
    const { page, pageSize } = parsePagination(req.query);
    const { symbol, fundingReason } = req.query;
    const result = await transactions.getAccountTransactions(req.params.id, { page, pageSize, symbol, fundingReason });
    return success(res, result.data, { pagination: pagination(page, pageSize, result.total) });
  } catch (error) {
    return respondServiceError(req, res, next, error);
  }
};
exports.getTransaction = handle(req => transactions.getAccountTransaction(req.params.id, req.params.txId));
exports.createTransaction = handle(
  async req => withWarnings(await transactions.createAccountTransaction(req.params.id, req.body)),
  { status: 201 }
);
// #175：批量补录资金原因
exports.recordFundingReason = handle(req => transactions.recordFundingReason(req.params.id, req.body,
  { operator: req.user.username || req.user.id }));
exports.updateTransaction = handle(
  async req => withWarnings(await transactions.updateAccountTransaction(req.params.id, req.params.txId, req.body))
);
exports.deleteTransaction = handle(req => transactions.deleteAccountTransaction(req.params.id, req.params.txId, req.body));
// TASK-121：从当前账户划转到对方账户。重复提交同一 requestId 返回首次结果（200），首次入账 201
exports.previewTransfer = handle(req => accountTransfer.previewAccountTransfer(req.params.id, req.body));
exports.createTransfer = async (req, res, next) => {
  try {
    const result = await accountTransfer.createAccountTransfer(req.params.id, req.body);
    return success(res, result, { status: result.replayed ? 200 : 201 });
  } catch (error) {
    return respondServiceError(req, res, next, error);
  }
};
exports.positions = handle(req => accountLedger.getAccountPositions(req.params.id));
exports.cash = handle(req => accountLedger.getAccountCash(req.params.id));
// #180：账户最新人民币市值（与家庭总览同一取价、同一取汇率）
exports.valuation = handle(req => getAccountValuation(req.params.id));
