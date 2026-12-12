// 导入的目标账户与报表标识核对（TASK-119 / Spec #115 R2、AC-03）。
// 目标账户只由调用方（路由）给出，导入链路不新建、不改选、不改名账户。核对结果只有三种：
// - matched：报表有完整标识且与账户一致；多账户报表只取属于本账户的行；
// - unverifiable：报表没有标识，或只有掩码 / 过短的值 → 预览可看，确认时须带用户对本账户的确认；
// - 冲突：抛 400 SOURCE_ACCOUNT_MISMATCH，details 给出报表所属的已有账户（若有），供界面指向正确入口。
// 完整标识的判定与哈希沿用 ../brokerageAccount.service.js；任何结果只含末 4 位。

const SourceAccount = require('../../models/sourceAccount');
const { SOURCE_BROKERS } = require('../../constants/import.constants');
const { requireAccount } = require('../transaction/accountLedger');
const {
  accountKeyHash, last4, normalizeAccountNumber, isCompleteAccountNumber, isMaskedAccountNumber,
  missingProfileFields, describeAccounts, displayName
} = require('../brokerageAccount.service');
const { businessError, markError, markSkip } = require('./common');

const CONFIRM_REASONS = Object.freeze({
  absent: '报表没有账户标识，无法自动核对：请确认这份报表属于当前账户',
  partial: '报表中的账户标识不完整，无法自动核对：请确认这份报表属于当前账户'
});

/** 可导入的账户文档：须存在，且券商、标识、名称齐备。 */
async function requireImportAccount(accountId) {
  const account = await requireAccount(accountId);
  const missingFields = missingProfileFields(account);
  if (missingFields.length) {
    throw businessError(409, 'SOURCE_ACCOUNT_PROFILE_PENDING', '该账户资料待补，请先补齐券商、账户标识和账户名称，再导入流水', { missingFields });
  }
  return account;
}

/** 请求体中的任何账户 / 组合标识都只能与路由中的账户一致，否则拒绝，不静默忽略。 */
function assertAccountScope(input, accountId) {
  const claimed = [
    input.sourceAccountId,
    input.confirmedAccountId,
    input.sourceAccount === undefined ? undefined : input.sourceAccount?.id ?? null
  ].filter(value => value !== undefined);
  if (claimed.some(value => String(value) !== String(accountId))) {
    throw businessError(400, 'SOURCE_ACCOUNT_MISMATCH', '提交的账户与当前券商账户不一致，没有写入；请回到对应账户重新预览');
  }
  if (input.portfolioId !== undefined) {
    throw businessError(400, 'PORTFOLIO_ID_IMMUTABLE', '流水归属由券商账户决定，不能指定所属组合');
  }
}

/** 不完整标识中可与账户末 4 位比较的部分：掩码后露出的末几位，或只写了 3–4 位数字；无从比较时为空。 */
function visibleTail(number) {
  if (isMaskedAccountNumber(number)) return number.match(/[^*•●…]*$/)[0].slice(-4);
  return /^\d{3,4}$/.test(number) ? number : '';
}

const maskOf = group => (group.complete || visibleTail(group.number) ? last4(group.number) : null);

/** 冲突：找出报表标识对应的已有账户，供界面引导到它的导入页。 */
async function mismatchError(account, groups, brokerReason) {
  const hashes = groups.filter(group => group.complete)
    .flatMap(group => SOURCE_BROKERS.map(broker => accountKeyHash(broker, group.number)));
  const owners = hashes.length ? await SourceAccount.find({ accountKeyHash: { $in: hashes } }).lean() : [];
  const others = owners.filter(owner => String(owner._id) !== String(account._id));
  const tails = groups.map(maskOf).filter(Boolean).map(tail => `…${tail}`).join('、');
  const found = brokerReason || `报表的账户标识${tails ? `（${tails}）` : ''}与当前账户「${displayName(account)}」（…${account.accountKeyLast4}）不一致`;
  const next = others.length
    ? `请到「${others.map(displayName).join('」「')}」中导入`
    : '请核对报表文件；如属于其他账户，请先新建该券商账户再导入；如当前账户资料填写有误，请先更正';
  return businessError(400, 'SOURCE_ACCOUNT_MISMATCH', `${found}，没有入账。${next}`, { accounts: await describeAccounts(others) });
}

/** 行的报表账户标识。解析失败的行没有 candidate，取原字段；只在标识完整时采信，错列产生的短值不作依据。 */
function reportNumberOf(row) {
  if (row.candidate) return normalizeAccountNumber(row.candidate.accountNumber);
  const number = row.fields?.account_number;
  return isCompleteAccountNumber(number) ? normalizeAccountNumber(number) : '';
}

/**
 * 核对报表标识并把不属于本账户的行（含错误行与待核对行）标记为跳过（就地修改 rows）。
 * 返回 { status:'matched'|'unverifiable', requiresConfirmation, reason, otherAccounts }。
 */
async function checkReportAccount(rows, account, format) {
  const groups = new Map();
  for (const row of rows) {
    const number = reportNumberOf(row);
    if (!number) continue;
    if (!groups.has(number)) groups.set(number, { number, complete: isCompleteAccountNumber(number), rows: [], parsed: false });
    groups.get(number).rows.push(row);
    if (row.candidate) groups.get(number).parsed = true;
  }
  const all = [...groups.values()];

  // 原格式报表只可能来自该券商；「其他」券商不足以判定冲突，交给标识核对或用户确认
  if (SOURCE_BROKERS.includes(format) && account.broker !== format && account.broker !== 'other') {
    throw await mismatchError(account, all, `这是 ${format} 的报表，当前账户「${displayName(account)}」的券商是 ${account.broker}`);
  }
  if (!all.length) return { status: 'unverifiable', requiresConfirmation: true, reason: CONFIRM_REASONS.absent, otherAccounts: [] };

  const matched = all.find(group => group.complete && accountKeyHash(account.broker, group.number) === account.accountKeyHash);
  // 不完整的标识：露出的末几位与账户一致才可能是本账户；单一且无从比较的值（如账户别称）留给用户确认
  const sameTail = all.filter(group => !group.complete && visibleTail(group.number) &&
    String(account.accountKeyLast4 || '').endsWith(visibleTail(group.number)));
  const parsed = all.filter(group => group.parsed);
  const only = parsed.length === 1 && !parsed[0].complete && !visibleTail(parsed[0].number) ? parsed[0] : null;
  const own = matched || (sameTail.length === 1 && sameTail[0]) || only;
  if (!own) throw await mismatchError(account, all);

  for (const row of rows) {
    if (!['pending', 'review', 'error'].includes(row.disposition)) continue;
    const number = reportNumberOf(row);
    // 本身已有错误或待核对的行：只在能确定属于其他账户时跳过，否则保留原有原因
    if (row.disposition !== 'pending' && (!number || sameTail.includes(groups.get(number)))) continue;
    if (!number) markError(row, 'MISSING_FIELD', '同一文件中其他行有账号，此行缺少账号（account_number）');
    else if (number !== own.number && sameTail.includes(groups.get(number))) {
      markError(row, 'MISSING_FIELD', '此行的账号（account_number）不完整，无法判断是否属于当前账户');
    } else if (number !== own.number) markSkip(row, 'OTHER_SOURCE_ACCOUNT', '属于报表中的其他账户，不在当前账户入账');
  }
  return {
    status: matched ? 'matched' : 'unverifiable',
    requiresConfirmation: !matched,
    reason: matched ? null : CONFIRM_REASONS.partial,
    otherAccounts: all.filter(group => group !== own).map(group => ({ accountKeyLast4: maskOf(group), rowCount: group.rows.length }))
  };
}

module.exports = { requireImportAccount, assertAccountScope, checkReportAccount };
