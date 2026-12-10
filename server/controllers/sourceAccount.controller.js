// TASK-117：券商账户（SourceAccount）协议层。校验、唯一性与删除规则全部在 shared 服务。

const brokerageAccounts = require('@portomind/shared/services/brokerageAccount.service');
const cashReconciliation = require('@portomind/shared/services/transactionImport/cashReconciliation');
const { success } = require('../utils/apiResponse');
const { respondServiceError } = require('../utils/errorResponse');

function handle(run, options) {
  return async (req, res, next) => {
    try {
      return success(res, await run(req), options);
    } catch (error) {
      return respondServiceError(req, res, next, error);
    }
  };
}

exports.list = handle(() => brokerageAccounts.listBrokerageAccounts());
exports.get = handle(req => brokerageAccounts.getBrokerageAccount(req.params.id));
exports.create = handle(req => brokerageAccounts.createBrokerageAccount(req.body), { status: 201 });
exports.update = handle(req => brokerageAccounts.updateBrokerageAccount(req.params.id, req.body));
exports.remove = handle(req => brokerageAccounts.deleteBrokerageAccount(req.params.id));
// TASK-103：按币种核对已结算现金（只读计算；期初 / 期末余额随请求提供，不落库）
exports.reconcileCash = handle(req => cashReconciliation.reconcileCash(req.params.id, req.body || {}));
