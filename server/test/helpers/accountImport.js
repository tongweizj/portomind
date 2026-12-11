// server/test/helpers/accountImport.js
//
// TASK-119：在券商账户下导入的测试公共部分：资料齐备的合成账户与预览 / 确认的请求形状。

const { accountKeyHash, last4 } = require('@portomind/shared/services/brokerageAccount.service');

/** 资料齐备（可导入）的合成账户；accountNumber 只用于派生哈希与末 4 位，与真实存储一致。 */
function completeAccount(id, { broker = 'other', accountNumber = `SYN-${String(id).slice(-8)}`, alias = '合成券商账户', ...rest } = {}) {
  return {
    _id: id, broker, alias, accountKeyHash: accountKeyHash(broker, accountNumber), accountKeyLast4: last4(accountNumber),
    portfolioId: null, portfolioIds: [], createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01'), ...rest
  };
}

const importPath = (accountId, step) => `/api/source-accounts/${accountId}/import/${step}`;

/** 按预览确认：报表没有可核对标识时，带上用户对该账户的确认（页面的「确认账户」勾选）。 */
function commitBody(accountId, input, preview) {
  return {
    ...input,
    previewToken: preview.previewToken,
    ledgerFingerprint: preview.ledgerFingerprint,
    ...(preview.accountCheck.requiresConfirmation ? { confirmedAccountId: accountId } : {})
  };
}

module.exports = { completeAccount, importPath, commitBody };
