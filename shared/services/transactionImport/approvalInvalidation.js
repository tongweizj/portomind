// 批次确认失效（TASK-183 挂点，#184 / #185 接入）。独立成模块，避免 session.js 与映射 / 期初服务循环引用。
// 期初录入、更正、取代，已核实映射的保存与删除，都会改变预览结论：此前保存的确认范围随之作废，须重新预览并确认。

const ImportSession = require('../../models/importSession');
const SourceAccount = require('../../models/sourceAccount');

const stamp = reason => ({ approval: null, approvalInvalidated: { reason: String(reason), at: new Date().toISOString() } });

/** 使账户下未结束批次的确认失效；已写入的流水不受影响。 */
async function invalidateApprovals(accountId, reason) {
  await ImportSession.updateMany(
    { sourceAccountId: accountId, status: 'open', approval: { $ne: null } },
    { $set: stamp(reason) }
  );
}

/** 已核实映射按券商生效：同券商全部账户的未结束批次确认一并失效。 */
async function invalidateApprovalsForBroker(broker, reason) {
  const accounts = await SourceAccount.find({ broker }).lean();
  if (!accounts.length) return;
  await ImportSession.updateMany(
    { sourceAccountId: { $in: accounts.map(account => account._id) }, status: 'open', approval: { $ne: null } },
    { $set: stamp(reason) }
  );
}

module.exports = { invalidateApprovals, invalidateApprovalsForBroker };
