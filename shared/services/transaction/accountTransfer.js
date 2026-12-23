// 从券商账户直接发起的证券划转（TASK-121 / Spec #115 R2、AC-04）。
// 当前账户是转出方，用户只选对方账户；两端同批写入，流水形状、成本口径与导入配对入账一致：
// - 成本由 transactionImport/transfers.js 的 settleTransfer 核算，这里不另定规则；份额只按转出账户核对；
// - 写入由 transactionImport/commit.js 的 runAtomicCommit 完成：两个账户一起加锁、预写日志、一次翻转、崩溃后回滚或补完；
// - 每个确认请求带 requestId：重复提交返回首次结果，不会产生第二对。
// 先到一端的报表行仍走导入暂存与配对（transfers.js），不在这里处理。

const mongoose = require('mongoose');
const ImportBatch = require('../../models/importBatch');
const Transaction = require('../../models/transaction');
const TransferLeg = require('../../models/transferLeg');
const { toView, displayName } = require('../brokerageAccount.service');
const { assetSnapshot } = require('../transaction.service');
const { assertAccountScope } = require('../transactionImport/account');
const { runAtomicCommit } = require('../transactionImport/commit');
const { businessError, sha256 } = require('../transactionImport/common');
const { compatible, costRequiredReason, legOfStaged, sameSecurity, settleTransfer } = require('../transactionImport/transfers');
const { assertAccountLedger, readAccountLedgers, requireAccount } = require('./accountLedger');
const { PREVIEW_BATCH_KEY, replayLedger } = require('./positionCalculator');

const NOTES_LIMIT = 500;
const REQUEST_ID = /^[\w-]{8,64}$/;

// ── 入参 ──

function readDate(value) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00.000Z`) : new Date(NaN);
  // 2026-02-30 之类会被顺延，须与原文一致才算有效
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw businessError(400, 'INVALID_DATE', '划转日期须为有效的 YYYY-MM-DD');
  }
  return date;
}

const readSymbol = value => String(value ?? '').trim().toUpperCase();

function normalizeTransfer(accountId, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw businessError(400, 'INVALID_BODY', 'request body must be an object');
  assertAccountScope(input, accountId);
  const symbol = readSymbol(input.symbol);
  if (!symbol) throw businessError(400, 'INVALID_SYMBOL', '请选择要划转的标的');
  const quantity = Number(input.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) throw businessError(400, 'INVALID_QUANTITY', '划转份额必须大于 0');
  const notes = input.notes ?? '';
  if (typeof notes !== 'string' || notes.trim().length > NOTES_LIMIT) {
    throw businessError(400, 'INVALID_NOTES', `备注不超过 ${NOTES_LIMIT} 个字`);
  }
  const optional = value => (value === undefined || value === null || value === '' ? undefined : Number(value));
  return {
    symbol,
    toSymbol: readSymbol(input.toSymbol) || symbol,
    quantity,
    date: readDate(input.date),
    notes: notes.trim() || undefined,
    cost: { transferCost: optional(input.transferCost), fxRate: optional(input.fxRate) }
  };
}

/** 转出账户（路由给出）与对方账户。资料待补的账户同手工录入一样可以划转，只是不能导入报表。 */
async function requireParties(accountId, input) {
  const sender = await requireAccount(accountId);
  const receiver = await requireAccount(input?.counterpartAccountId);
  if (String(sender._id) === String(receiver._id)) {
    throw businessError(400, 'TRANSFER_SAME_ACCOUNT', '对方账户不能是当前账户');
  }
  return { sender, receiver };
}

// ── 核算 ──

/** 两端流水（不含写入时才有的批次、组号与成本）。 */
function legsOf({ sender, receiver }, request, outAsset, inAsset) {
  const leg = (owner, counterpart, direction, symbol, asset) => ({
    sourceAccountId: owner._id,
    symbol,
    ...asset,
    action: direction === 'out' ? 'transfer_out' : 'transfer_in',
    quantity: request.quantity,
    fee: 0,
    date: request.date,
    dateKind: 'date',
    notes: request.notes,
    transfer: { direction, counterpartSourceAccountId: counterpart._id }
  });
  return {
    out: leg(sender, receiver, 'out', request.symbol, outAsset),
    inn: leg(receiver, sender, 'in', request.toSymbol, inAsset)
  };
}

// 预演时尚无批次号：排在同日全部已入账流水之后，与写入后的重放位置一致
const asProbe = (leg, extra) => ({ ...leg, ...extra, source: { importBatchId: PREVIEW_BATCH_KEY }, _id: `~${leg.transfer.direction}` });

/** 可能是同一笔划转的导入暂存端：直接入账后再导入另一端会记两次，提示用户。 */
async function stagedLookalikes({ sender, receiver }, { out, inn }) {
  const staged = await TransferLeg.find({ status: 'staged' }).lean();
  return staged.filter((doc) => {
    const leg = legOfStaged(doc);
    const [owner, opposite] = leg.direction === 'out' ? [sender, inn] : [receiver, out];
    const mine = !doc.sourceAccountId || String(doc.sourceAccountId) === String(owner._id);
    return mine && compatible({ ...opposite, direction: opposite.transfer.direction }, leg);
  }).length;
}

/** 识别重复提交：requestKey 定位这次请求，requestHash 核对内容没有变。 */
const requestIdentity = ({ sender, receiver }, request, requestId) => ({
  requestKey: `${sender._id}:${requestId}`,
  requestHash: sha256([String(receiver._id), request])
});

/**
 * 按当前账本核算一次划转；不成立时抛 400。
 * previewToken 摘要转出账户该标的的账本与核算结果：确认前账本变过就须重新核对。
 */
async function planTransfer(parties, request) {
  const { sender, receiver } = parties;
  if (!sameSecurity({ symbol: request.symbol }, { symbol: request.toSymbol })) {
    throw businessError(400, 'TRANSFER_PAIR_INVALID', `转出与转入不是同一证券（${request.symbol} / ${request.toSymbol}）`);
  }
  const outAsset = await assetSnapshot(request.symbol);
  const inAsset = request.toSymbol === request.symbol ? outAsset : await assetSnapshot(request.toSymbol);
  const legs = legsOf(parties, request, outAsset, inAsset);
  const ledger = (await readAccountLedgers([sender._id], { symbol: request.symbol })).get(String(sender._id));
  const outProbe = asProbe(legs.out);
  const settled = settleTransfer({
    ledger, outProbe, outName: displayName(sender), inn: {}, outCurrency: outAsset.currency, inCurrency: inAsset.currency
  }, request.cost);
  if (settled.error) throw businessError(400, settled.error.code, settled.error.reason);

  // 未换算（#224）：成本未知但可以入账；跨币种缺成本与换算依据时仍须补充
  const carry = settled.carryCost === null && settled.carryCostSource !== 'unconverted' ? null : {
    costUnconverted: settled.carryCost === null || undefined,
    carryCost: settled.carryCost ?? undefined,
    carryCostCurrency: inAsset.currency,
    carryCostSource: settled.carryCostSource,
    transferFxRate: settled.fxRate ?? undefined
  };
  // 转入端写入后对方该标的的账本仍须可重放（如补记在拆股之前）；这不是份额核对
  if (settled.removedCost === null) legs.out.costUnconverted = true;
  if (carry) await assertAccountLedger(receiver._id, { symbol: request.toSymbol, candidate: asProbe(legs.inn, carry) });

  let quantityAfter = null;
  replayLedger([...ledger, outProbe], { onApply(tx, effect) { if (tx === outProbe) quantityAfter = effect.position.quantity; } });
  const ledgerKeys = ledger.map(tx => `${tx._id}:${new Date(tx.updatedAt || 0).getTime()}`).sort();
  return {
    legs,
    settled,
    carry,
    quantityAfter,
    previewToken: sha256([String(sender._id), String(receiver._id), request, settled, ledgerKeys])
  };
}

async function previewAccountTransfer(accountId, input) {
  const parties = await requireParties(accountId, input);
  const request = normalizeTransfer(accountId, input);
  // 上一次确认可能已入账而页面没收到结果：先认出它，否则只会按转出后的份额去核对
  if (REQUEST_ID.test(input.requestId ?? '')) {
    const recorded = await replayRequest(requestIdentity(parties, request, input.requestId));
    if (recorded) return { alreadyRecorded: recorded };
  }
  const { legs, settled, carry, quantityAfter, previewToken } = await planTransfer(parties, request);
  const stagedCount = await stagedLookalikes(parties, legs);
  const costMissing = !carry;
  return {
    previewToken,
    sourceAccount: toView(parties.sender),
    counterpartAccount: toView(parties.receiver),
    symbol: request.symbol,
    toSymbol: request.toSymbol,
    quantity: request.quantity,
    date: request.date,
    // 转出日当时转出账户的份额
    quantityBefore: quantityAfter + request.quantity,
    quantityAfter,
    crossCurrency: legs.out.currency !== legs.inn.currency,
    removedCost: settled.removedCost,
    removedCostCurrency: legs.out.currency,
    carryCost: settled.carryCost,
    carryCostCurrency: legs.inn.currency,
    carryCostSource: settled.carryCostSource,
    fxRate: settled.fxRate,
    // 非空即还不能确认：须补其中一项后重新预览
    requires: costMissing ? ['transferCost', 'fxRate'] : [],
    warnings: stagedCount ? [{
      code: 'TRANSFER_STAGED_EXISTS',
      message: `有 ${stagedCount} 条报表导入的待配对划转与这笔相同。如果是同一笔，请改为导入另一端的报表完成配对，或先放弃暂存，否则会重复入账`
    }] : []
  };
}

// ── 入账 ──

const transfersOfBatch = async batchId => (await Transaction.find({ 'source.importBatchId': batchId, status: 'committed' }).lean())
  .sort((left, right) => (left.transfer.direction === right.transfer.direction ? 0 : left.transfer.direction === 'out' ? -1 : 1));

/** 该请求此前已入账则返回首次结果；尚未入账返回 null。 */
async function replayRequest({ requestKey, requestHash }) {
  const [batch] = await ImportBatch.find({ requestKey, status: 'committed' }).lean();
  if (!batch) return null;
  if (batch.requestHash !== requestHash) {
    throw businessError(409, 'REQUEST_ID_REUSED', '上一次提交已经入账，本次内容与它不同，没有写入；请先到账户流水核对，再重新发起');
  }
  const transactions = await transfersOfBatch(batch._id);
  if (!transactions.length) {
    throw businessError(409, 'TRANSFER_ALREADY_DELETED', '这笔划转此前已入账并被删除，没有重新写入；如需再次划转请重新发起');
  }
  return { id: String(batch._id), replayed: true, transactions };
}

/**
 * 确认划转：两端在两个账户的锁内一起写入。
 * @param {object} input 预览的全部入参 + { previewToken, requestId }；重试须原样带回同一 requestId
 * @returns {{ id, replayed, transactions: [转出, 转入] }}
 */
async function createAccountTransfer(accountId, input) {
  if (typeof input?.requestId !== 'string' || !REQUEST_ID.test(input.requestId)) {
    throw businessError(400, 'REQUEST_ID_REQUIRED', '缺少有效的 requestId，无法识别重复提交');
  }
  if (typeof input.previewToken !== 'string') throw businessError(400, 'PREVIEW_REQUIRED', '请先核对划转预览再确认');
  const parties = await requireParties(accountId, input);
  const request = normalizeTransfer(accountId, input);
  const senderId = String(parties.sender._id);
  const receiverId = String(parties.receiver._id);
  const identity = requestIdentity(parties, request, input.requestId);

  return runAtomicCommit({
    kind: 'transfer',
    accountId: senderId,
    lockAccountIds: [senderId, receiverId],
    batchFields: identity,
    replay: () => replayRequest(identity),
    async prepare() {
      // 锁内重读：等待期间账户可能已被删除、账本可能已变
      const plan = await planTransfer(await requireParties(accountId, input), request);
      if (!plan.carry) {
        throw businessError(422, 'TRANSFER_COST_REQUIRED', costRequiredReason(plan.legs.out.currency, plan.legs.inn.currency));
      }
      if (plan.previewToken !== input.previewToken) {
        throw businessError(409, 'PREVIEW_STALE', '预览后转出账户的账本或划转内容已变化，请重新核对并确认', { reason: 'LEDGER_CHANGED' });
      }
      return plan;
    },
    buildDocuments({ legs, carry, settled }, { importBatchId }) {
      const shared = { pairGroupId: `xfer-${importBatchId}`, source: { kind: 'manual', importBatchId }, status: 'pending' };
      return [
        { rowKey: 'out', doc: { ...legs.out, ...shared, price: settled.outPrice ?? undefined } },
        { rowKey: 'in', doc: { ...legs.inn, ...shared, ...carry, price: settled.inPrice ?? undefined } }
      ];
    },
    async summarize(plan, { importBatchId }) {
      return { id: String(importBatchId), replayed: false, transactions: await transfersOfBatch(importBatchId) };
    }
  });
}

module.exports = { previewAccountTransfer, createAccountTransfer };
