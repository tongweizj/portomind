// 导入中的跨账户证券划转（TASK-099 / Spec #93 AC-07、AC-09、AC-10；TASK-119 起账本、配对与重复识别都以券商账户为界）。
// 从账户页面直接发起的划转在 ../transaction/accountTransfer.js，成本核算共用这里的 settleTransfer（TASK-121）。
//
// Human 决定（2026-11-25）：先到的一端在服务端暂存（TransferLeg，status=staged），不进任何账本；
// 另一端在后续导入中到达时自动配对，两端在同一次确认中写入各自账户（app 级整批提交，commit.js）。
//
// 预览流程（resolveTransfers）：
// 1. 显式跳过 / 重复识别：同账户同内容已入账 → skip ALREADY_IMPORTED；已暂存 → skip TRANSFER_ALREADY_STAGED
//    （若另一端也已暂存，则本行顶替自己的暂存记录参与配对）；与账户内直接发起的划转相符 → review TRANSFER_ALREADY_RECORDED。
// 2. 配对：候选 = 同文件反方向的划转行 + 服务端已暂存的反方向一端，且须是同一证券（sameSecurity）。
//    两端都有 pair_group → 组号一致即候选（组号一致但证券不同 → 错误 TRANSFER_PAIR_INVALID）；
//    否则数量一致且成交日相差 ≤ TRANSFER_PAIR_WINDOW_DAYS 天；暂存端不与同账户同标的的行配对（先后两次导入的一出一入不是同一笔）。
//    没有归属账户的旧暂存记录无法入账，不参与配对，只在列表与原因中提示。
//    用户 pairWith 指定优先；其余互为唯一候选 → 自动配对；仍有候选 → review TRANSFER_PAIR_AMBIGUOUS；
//    没有候选 → stage TRANSFER_AWAITING_COUNTERPART（确认时暂存，不阻塞整批）。
// 3. 核对：两端份额必须一致（TRANSFER_QUANTITY_MISMATCH）；转出端按其账户账本重放取得转出前移动平均成本
//    （持仓不足 → TRANSFER_INSUFFICIENT_POSITION）。
// 4. 承接成本（转入资产原币种）：用户补填 transferCost > 报表 transfer_cost > 同币种承接转出成本
//    > 换算依据（fxRate：1 单位转出币种折合转入币种，用户补填优先于报表）× 转出成本。
//    跨币种且成本与换算依据均缺 → review TRANSFER_COST_REQUIRED，补充其中一项后继续核对。
//    这里的换算只用于记录用户 / 报表给出的承接成本依据，不引用汇率表，不产生跨币种合计（规则 10）。
// 5. 转出端不产生买卖盈亏；转入端以 carryCost 进入移动平均成本（positionCalculator）。

const mongoose = require('mongoose');
const Transaction = require('../../models/transaction');
const TransferLeg = require('../../models/transferLeg');
const SourceAccount = require('../../models/sourceAccount');
const { replayLedger, PREVIEW_BATCH_KEY } = require('../transaction/positionCalculator');
const { visibleQuery } = require('../transaction/visibility');
const { openingPositionEntries } = require('../transaction/accountOpening');
const { TRANSFER_PAIR_WINDOW_DAYS } = require('../../constants/import.constants');
const { TRANSFER_ACTIONS } = require('../../constants/transaction.constants');
const { baseSymbol } = require('../../utils/symbol');
const { displayName, isProfilePending } = require('../brokerageAccount.service');
const { mutualUniquePairs } = require('./pairing');
const { businessError, sha256, markError, markReview, markSkip, ledgerKeyOf } = require('./common');

const EPSILON = 1e-9;
const DAY_MS = 24 * 60 * 60 * 1000;

// 证券划转行，或跨账户现金划转的一端（#186：Questrade RESP 的无标的 TFO / TF6，candidate.cashTransfer = out | in）
const isTransferRow = row => Boolean(row.candidate?.isTransfer || row.candidate?.cashTransfer);

// 统一的一端视图：本文件行（kind=row）或服务端暂存的一端（kind=staged）。
function legOfRow(row, ctx) {
  const c = row.candidate;
  const cash = Boolean(c.cashTransfer);
  return {
    kind: 'row',
    id: row.rowKey,
    row,
    cash,
    direction: cash ? c.cashTransfer : c.direction,
    accountId: ctx.accountId,
    symbol: cash ? null : c.symbol,
    mappedFrom: c.mappedFrom || null,
    currency: cash ? c.cashCurrency : row.asset.currency,
    // 现金划转：数量即原币金额绝对值
    quantity: cash ? Math.abs(c.cashAmount) : c.quantity,
    costCrossCheck: Boolean(c.costCrossCheck),
    crossCurrency: Boolean(c.crossCurrency),
    date: c.date,
    pairGroup: c.pairGroup,
    transferCost: c.transferCost,
    transferCostCurrency: c.transferCostCurrency,
    transferFxRate: c.transferFxRate,
    sequence: row.sequence,
    rowNumber: row.rowNumber
  };
}

function legOfStaged(leg) {
  return {
    kind: 'staged',
    id: String(leg._id),
    leg,
    cash: leg.kind === 'cash',
    costCrossCheck: Boolean(leg.costCrossCheck),
    crossCurrency: Boolean(leg.crossCurrency),
    direction: leg.direction,
    accountId: leg.sourceAccountId ? String(leg.sourceAccountId) : null,
    symbol: leg.symbol,
    mappedFrom: leg.mappedFrom || null,
    currency: leg.currency,
    quantity: leg.quantity,
    date: leg.date,
    pairGroup: leg.pairGroup || null,
    transferCost: leg.transferCost ?? null,
    transferCostCurrency: leg.transferCostCurrency || null,
    transferFxRate: leg.transferFxRate ?? null,
    sequence: leg.sequence,
    rowNumber: leg.source?.rowNumber ?? null
  };
}

// 同一证券：存储代码相同，或去掉市场后缀后相同（跨币种日记账 XEQ.TO → XEQ.US），
// 或经代码映射（#102 symbolMap）前的报表代码与对端一致。
function securityKeysOf(leg) {
  if (leg.cash) return new Set();
  return new Set([leg.symbol, leg.mappedFrom].filter(Boolean).map(baseSymbol));
}

function sameSecurity(left, right) {
  // 现金划转（#186）：两端都是现金且原币币种相同；现金与证券永不互配
  if (left.cash || right.cash) return Boolean(left.cash && right.cash && left.currency && left.currency === right.currency);
  const keys = securityKeysOf(left);
  if ([...securityKeysOf(right)].some(key => keys.has(key))) return true;
  return sameCounterSecurity(left, right);
}

// #188：加元柜台（DLR）与美元柜台（DLR.U）是同一证券的两个柜台：族键（去掉 .U）相同，且币种相反、
// 美元柜台一端的资产币种为 USD。只在币种确实不同时成立，避免把同币种的不同代码误认为同一证券。
const USD_COUNTER_SUFFIX = /\.U$/;
function counterFamilyKeys(leg) {
  return [...securityKeysOf(leg)].map(key => key.replace(USD_COUNTER_SUFFIX, ''));
}

function sameCounterSecurity(left, right) {
  if (!left.currency || !right.currency || left.currency === right.currency) return false;
  const isUsdCounter = leg => [...securityKeysOf(leg)].some(key => USD_COUNTER_SUFFIX.test(key));
  const [usd, other] = left.currency === 'USD' ? [left, right] : [right, left];
  if (usd.currency !== 'USD' || other.currency !== 'CAD' || !isUsdCounter(usd) || isUsdCounter(other)) return false;
  const family = new Set(counterFamilyKeys(other));
  return counterFamilyKeys(usd).some(key => family.has(key));
}

function compatible(left, right) {
  if (left.direction === right.direction || !sameSecurity(left, right)) return false;
  if (left.pairGroup && right.pairGroup) return left.pairGroup === right.pairGroup;
  if ([left.kind, right.kind].includes('staged') && left.accountId && left.accountId === right.accountId && left.symbol === right.symbol) return false;
  return sameMovement(left, right);
}

/** 份额一致且日期在配对窗口内。 */
function sameMovement(left, right) {
  if (Math.abs(left.quantity - right.quantity) > EPSILON * Math.max(1, left.quantity)) return false;
  return Math.abs(new Date(left.date).getTime() - new Date(right.date).getTime()) <= TRANSFER_PAIR_WINDOW_DAYS * DAY_MS;
}

function legSummary(leg, names) {
  return {
    kind: leg.kind,
    cash: Boolean(leg.cash),
    id: leg.id,
    rowKey: leg.kind === 'row' ? leg.id : null,
    legId: leg.kind === 'staged' ? leg.id : null,
    direction: leg.direction,
    sourceAccountId: leg.accountId,
    sourceAccountAlias: names.get(leg.accountId) || null,
    symbol: leg.symbol,
    currency: leg.currency,
    quantity: leg.quantity,
    date: leg.date,
    rowNumber: leg.rowNumber,
    pairGroup: leg.pairGroup
  };
}

// 写入后的探针（与 index.js probeOf 一致：预览批次键排在全部已入账流水之后）。
function probeOfLeg(leg, extra = {}) {
  const base = leg.kind === 'row'
    ? { ...leg.row.candidate, ...leg.row.asset, sequence: leg.row.sequence, orderRank: leg.row.orderRank }
    : { ...leg.leg, sequence: leg.leg.sequence };
  return {
    ...base,
    action: leg.direction === 'out' ? 'transfer_out' : 'transfer_in',
    quantity: leg.quantity,
    source: { importBatchId: PREVIEW_BATCH_KEY },
    _id: `~${leg.kind}-${leg.id}`,
    ...extra
  };
}

/** 转出端在其账户账本中的转出前移动平均成本 × 份额；持仓不足返回 error。 */
function removedCostOf(ledger, probe) {
  // undefined：探针未被重放（如早于期初日）；null：转出成本未知（未换算的期初）
  let removedCost;
  try {
    replayLedger([...ledger, probe], {
      onApply(tx, effect) { if (tx === probe) removedCost = effect.removedCost; }
    });
  } catch (error) {
    if (error.code !== 'INSUFFICIENT_POSITION') throw error;
    return { error: error.code };
  }
  return { removedCost };
}

function positiveNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : NaN;
}

/**
 * 已知的划转行：用户跳过、本账户同内容（rawHash）已入账或已暂存 → 跳过；
 * 已暂存而另一端也已暂存 → 记下 ownStagedLeg，照常参与配对，入账时一并占用自己的暂存记录；
 * 与本账户直接发起的划转相符 → 待用户核对是否同一笔。
 */
async function skipKnownTransfers(transfers, staged, ctx, result) {
  const { accountId, resolutions = {} } = ctx;
  const stagedLegs = staged.map(legOfStaged);
  for (const row of transfers) {
    if (resolutions[row.rowKey]?.action === 'skip') {
      markSkip(row, 'TRANSFER_SKIPPED', '用户选择跳过此划转行');
      row.resolved = true;
    }
  }

  const hashes = transfers.filter(row => row.disposition === 'transfer').map(row => row.rawHash);
  const existing = hashes.length
    ? await Transaction.find(visibleQuery({ sourceAccountId: accountId, 'source.rawHash': { $in: hashes } })).lean()
    : [];
  result.fingerprintKeys.push(...existing.map(ledgerKeyOf));
  for (const row of transfers) {
    if (row.disposition !== 'transfer') continue;
    const done = existing.find(tx => tx.action === row.candidate.action && tx.source?.rawHash === row.rawHash);
    if (done) {
      markSkip(row, 'ALREADY_IMPORTED', '本账户已入账内容一致的划转');
      row.matches = [{ id: String(done._id) }];
      continue;
    }
    const kept = staged.find(leg => String(leg.sourceAccountId) === accountId && leg.source?.rawHash === row.rawHash);
    if (kept && stagedLegs.some(leg => compatible(legOfRow(row, ctx), leg))) row.ownStagedLeg = kept;
    else if (kept) skipStaged(row, kept);
  }
  await reviewRecordedTransfers(transfers, ctx, result);
}

function skipStaged(row, leg) {
  markSkip(row, 'TRANSFER_ALREADY_STAGED', '该划转一端已暂存待核对，等待另一端到达');
  row.transfer = { direction: row.candidate.direction, stagedLegId: String(leg._id) };
}

/** 账户内直接发起的划转没有报表来源，无法认定与报表行是同一笔：同标的同方向同份额、日期相近即请用户核对。 */
async function reviewRecordedTransfers(transfers, ctx, result) {
  const { accountId, resolutions = {} } = ctx;
  const active = transfers.filter(row => row.disposition === 'transfer' && !row.candidate.cashTransfer);
  if (!active.length) return;
  const recorded = await Transaction.find(visibleQuery({
    sourceAccountId: accountId, 'source.kind': 'manual', action: { $in: [...TRANSFER_ACTIONS] },
    symbol: { $in: [...new Set(active.map(row => row.candidate.symbol))] }
  })).lean();
  result.fingerprintKeys.push(...recorded.map(ledgerKeyOf));
  for (const row of active) {
    const hits = recorded.filter(tx => tx.action === row.candidate.action && tx.symbol === row.candidate.symbol && sameMovement(tx, row.candidate));
    if (!hits.length || resolutions[row.rowKey]?.action === 'add') continue;
    markReview(row, 'TRANSFER_ALREADY_RECORDED', '本账户已有直接录入的相同划转：是同一笔请跳过，确为另一笔再新增', ['skip', 'add']);
    row.transfer = {
      direction: row.candidate.direction,
      recorded: hits.map(tx => ({ id: String(tx._id), symbol: tx.symbol, quantity: tx.quantity, date: tx.date }))
    };
  }
}

/** 账户 id → 账户文档（暂存一端所在账户）。 */
async function accountsOfLegs(legs) {
  const ids = [...new Set(legs.map(leg => leg.sourceAccountId).filter(Boolean).map(String))];
  const accounts = ids.length ? await SourceAccount.find({ _id: { $in: ids } }).lean() : [];
  return new Map(accounts.map(account => [String(account._id), account]));
}

/**
 * 配对划转一端（S1）：显式同组号但不是同一证券 → 行错误；用户 pairWith 指定优先；其余互为唯一候选自动配对；
 * 仍有候选 → 待核对 TRANSFER_PAIR_AMBIGUOUS；没有候选的行留给调用方暂存。返回 rowKey → 对端。
 */
function pairTransferLegs(active, rowLegs, stagedLegs, resolutions, names) {
  const byGroup = new Map();
  for (const row of active) {
    const group = row.candidate.pairGroup;
    if (group) byGroup.set(group, [...(byGroup.get(group) || []), row]);
  }
  for (const [group, members] of byGroup) {
    if (members.length !== 2) continue;
    const [left, right] = members.map(row => rowLegs.get(row.rowKey));
    if (left.direction !== right.direction && !sameSecurity(left, right)) {
      members.forEach(row => markError(row, 'TRANSFER_PAIR_INVALID', `划转组号 ${group} 的两端不是同一证券（${left.symbol} / ${right.symbol}）`));
    }
  }

  const pairedWith = new Map();
  const claimedStaged = new Set();
  const link = (self, partner) => {
    pairedWith.set(self.id, partner);
    if (partner.kind === 'row') pairedWith.set(partner.id, self);
    else claimedStaged.add(partner.id);
  };
  const freeRowLegs = () => active
    .filter(row => row.disposition === 'transfer' && !pairedWith.has(row.rowKey))
    .map(row => rowLegs.get(row.rowKey));
  // 候选 = 同文件未配对的反方向一端 + 未被占用的暂存一端；暂存一端的候选只看本文件行
  const candidatesOf = self => (self.kind === 'staged'
    ? freeRowLegs().filter(leg => compatible(self, leg))
    : [...freeRowLegs().filter(leg => leg !== self), ...stagedLegs.filter(leg => !claimedStaged.has(leg.id))]
      .filter(leg => compatible(self, leg)));
  const ambiguous = (row, candidates, reason) => {
    markReview(row, 'TRANSFER_PAIR_AMBIGUOUS', reason, ['pairWith', 'skip']);
    row.transfer = { direction: rowLegs.get(row.rowKey).direction, candidates: candidates.map(leg => legSummary(leg, names)) };
  };

  // 1. 用户指定（resolutions[rowKey].pairWith = 另一端 rowKey | 暂存一端 id）
  for (const row of active) {
    const wanted = resolutions[row.rowKey]?.pairWith;
    if (!wanted || row.disposition !== 'transfer' || pairedWith.has(row.rowKey)) continue;
    const self = rowLegs.get(row.rowKey);
    const candidates = candidatesOf(self);
    const partner = candidates.find(leg => leg.id === String(wanted));
    if (partner) link(self, partner);
    else ambiguous(row, candidates, '指定的配对对象不在候选之内，请重新选择');
  }
  // 2. 互为唯一候选 → 自动配对（与换汇建议配对同一规则，不按行序贪心）
  const { pairs } = mutualUniquePairs(freeRowLegs(), candidatesOf, leg => leg.id);
  for (const [self, partner] of pairs) link(self, partner);
  // 3. 仍有候选但不唯一 → 待用户指定；没有候选 → 暂存（见下）
  const leftovers = freeRowLegs().map(self => [self, candidatesOf(self)]);
  for (const [self, candidates] of leftovers) {
    if (candidates.length) ambiguous(self.row, candidates, `有 ${candidates.length} 个可配对的另一端（或另一端还有其他候选）：请指定配对对象`);
  }
  return pairedWith;
}

/**
 * 承接成本（转入资产原币种）：用户 transferCost > 报表 transfer_cost > 同币种承接转出成本 > 换算依据 × 转出成本。
 * 返回 { carryCost, carryCostSource, fxRate }（跨币种且两项均缺时 carryCost 为 null），或 { error: { code, reason } }。
 */
function carryCostOf(resolution, inn, outCurrency, inCurrency, removedCost) {
  const userCost = positiveNumber(resolution.transferCost);
  const userFx = positiveNumber(resolution.fxRate);
  if (Number.isNaN(userCost) || Number.isNaN(userFx)) {
    return { error: { code: 'TRANSFER_COST_INVALID', reason: '补填的承接成本或换算依据必须大于 0' } };
  }
  if (userCost !== null) return { carryCost: userCost, carryCostSource: 'user', fxRate: null };
  const otherCurrencyCost = Boolean(inn.transferCostCurrency) && inn.transferCostCurrency !== inCurrency;
  // 跨币种声明（#224）：记账币种的报表账面成本不是资产币种成本，不使用；其余情形币种不符仍报错
  if (inn.transferCost !== null && inn.transferCost !== undefined && !(otherCurrencyCost && inn.crossCurrency)) {
    if (otherCurrencyCost) {
      return { error: { code: 'TRANSFER_COST_CURRENCY', reason: `划转成本币种 ${inn.transferCostCurrency} 须与转入资产币种 ${inCurrency} 一致` } };
    }
    return { carryCost: inn.transferCost, carryCostSource: 'report', fxRate: null };
  }
  if (removedCost === null) return { carryCost: null, carryCostSource: 'unconverted', fxRate: null };
  if (outCurrency === inCurrency) return { carryCost: removedCost, carryCostSource: 'carried', fxRate: null };
  if (userFx !== null || positiveNumber(inn.transferFxRate)) {
    const fxRate = userFx !== null ? userFx : Number(inn.transferFxRate);
    return { carryCost: removedCost * fxRate, carryCostSource: 'fx', fxRate };
  }
  return { carryCost: null, carryCostSource: null, fxRate: null };
}

/**
 * 核算一对划转（导入配对与账户内直接发起共用的唯一口径）：按转出账户的账本取得转出前移动平均成本，再定承接成本。
 * @param {object} pair { ledger: 转出账户该标的的流水, outProbe: 转出端流水, outName, inn: 转入端, outCurrency, inCurrency }
 * @param {object} resolution 用户补填的 { transferCost, fxRate }
 * @returns {{ error }|{ removedCost, carryCost, carryCostSource, fxRate, outPrice, inPrice }}
 *   跨币种且成本与换算依据均缺时 carryCost 为 null，须用户补充后才能入账。
 */
function settleTransfer({ ledger, outProbe, outName, inn, outCurrency, inCurrency }, resolution = {}) {
  const { removedCost, error } = removedCostOf(ledger, outProbe);
  if (error) {
    return { error: { code: 'TRANSFER_INSUFFICIENT_POSITION', reason: `转出端（${outName}）在转出日的可用持仓不足 ${outProbe.quantity}` } };
  }
  const carry = carryCostOf(resolution, inn, outCurrency, inCurrency, removedCost);
  if (carry.error) return carry;
  if (removedCost === undefined ||
      (carry.carryCost !== null && !(carry.carryCost > 0 && (removedCost === null || removedCost > 0)))) {
    return { error: { code: 'TRANSFER_COST_INVALID', reason: '承接成本必须大于 0' } };
  }
  return {
    ...carry,
    removedCost,
    outPrice: removedCost === null ? null : removedCost / outProbe.quantity,
    inPrice: carry.carryCost === null ? null : carry.carryCost / outProbe.quantity
  };
}

// 报表承接成本与换算依据的互证容差：相对转出成本（两者都是取整后的报表值）
const COST_EVIDENCE_TOLERANCE = 0.01;

/**
 * 跨币种划转两端共同核对（#173）：转入端同时给出承接成本（BOOK VALUE）与换算依据（CNV@）时，
 * 成本按换算依据折回转出币种应与转出成本一致；换算方向报表没有写明，正反两个方向任一吻合即可。
 * 局限：方向不明所以接受正反任一；换算依据接近 1（如 1.005）时两个方向互相重叠，检查实际上只能拦住相差超过容差的成本，
 * 不能证明方向正确。这是证据互证而不是校验，最终入账成本仍可由用户补填覆盖。
 * 都不吻合 → 返回冲突说明，调用方进入待核对（用户补填承接成本可放行）。用户补填的成本不再核对。
 */
function costEvidenceConflict({ inn, carryCost, carryCostSource, removedCost, outCurrency, inCurrency }) {
  const rate = inn.kind === 'row' ? inn.row.candidate.reportCnvRate : null;
  if (carryCostSource !== 'report' || !rate || outCurrency === inCurrency) return null;
  // 转出成本不为正时容差无意义（settleTransfer 已拒绝此情形，此处防御）：不在此给出冲突结论
  if (!(removedCost > 0) || !(carryCost > 0)) return null;
  if (cnvDirectionOf({ rate, carryCost, removedCost })) return null;
  return `转入账面成本 ${carryCost} ${inCurrency} 按换算依据 ${rate} 与转出成本 ${removedCost} ${outCurrency} 不一致：请核对两端的成本币种与换算依据，或补填承接成本`;
}

/** 报表承接成本与转出成本的绝对容差（报表取整到分）。 */
const COST_CROSS_CHECK_ABSOLUTE = 0.02;

/** 同币种、转入端标记须互核（RESP TF6）的报表账面成本与转出账本成本不一致 → 冲突说明；否则 null。 */
function sameCurrencyCostConflict({ inn, carryCost, carryCostSource, removedCost, outCurrency, inCurrency }) {
  if (!inn.costCrossCheck || carryCostSource !== 'report' || outCurrency !== inCurrency) return null;
  if (removedCost === null || !(removedCost >= 0) || !(carryCost >= 0)) return null;
  const tolerance = Math.max(COST_CROSS_CHECK_ABSOLUTE, COST_EVIDENCE_TOLERANCE * removedCost * 0.1);
  if (Math.abs(carryCost - removedCost) <= tolerance) return null;
  return `转入端报表账面成本 ${carryCost} ${inCurrency} 与转出账户账本成本 ${removedCost} ${outCurrency} 不一致：请核对转出账户的期初与历史成本，或补填承接成本`;
}

/** 换算依据的方向：'out_to_in' 转入成本 × 汇率 ≈ 转出成本（汇率 = 1 单位转入币种折合转出币种）；'in_to_out' 转入成本 ÷ 汇率 ≈ 转出成本；都不吻合为 null。 */
function cnvDirectionOf({ rate, carryCost, removedCost }) {
  const tolerance = COST_EVIDENCE_TOLERANCE * removedCost;
  if (Math.abs(carryCost * rate - removedCost) <= tolerance) return 'in_priced_in_out';
  if (Math.abs(carryCost / rate - removedCost) <= tolerance) return 'out_priced_in_in';
  return null;
}

/**
 * 承接成本的核实状态（#188，供预览展示并随转入流水保存）：
 * - evidence：报表账面成本与换算依据同转出成本互证一致（同时给出汇率方向 cnvDirection）；
 * - user：用户补填，不再核对；
 * - unverified：跨币种但没有可互证的凭据（只有报表账面成本、仅有换算依据等），成本未独立核实；
 * - not_applicable：同币种承接转出成本，无需核实。
 */
function costVerificationOf({ inn, carryCost, carryCostSource, removedCost, outCurrency, inCurrency }) {
  if (outCurrency === inCurrency) return { status: 'not_applicable', cnvDirection: null };
  if (carryCostSource === 'user') return { status: 'user', cnvDirection: null };
  const rate = inn.kind === 'row' ? inn.row.candidate.reportCnvRate : null;
  if (carryCostSource === 'report' && rate && removedCost > 0 && carryCost > 0) {
    const cnvDirection = cnvDirectionOf({ rate, carryCost, removedCost });
    if (cnvDirection) return { status: 'evidence', cnvDirection };
  }
  return { status: 'unverified', cnvDirection: null };
}

const costRequiredReason = (outCurrency, inCurrency) =>
  `跨币种划转（${outCurrency} → ${inCurrency}）缺少转入成本与换算依据：请补充转入成本（${inCurrency}）或换算依据（1 ${outCurrency} = ? ${inCurrency}）其中一项`;

/**
 * 预览阶段的划转处理。行在调用前 disposition === 'transfer'（已解析标的、算好 rawHash，未参与成交匹配）。
 * @param {object[]} rows 全部预览行（非划转行只读，用于转出成本重放）
 * @param {object} ctx { account, resolutions, probeOf }
 * @returns {{ fingerprintKeys: string[], counterpartAccountIds: string[], extraProbes: object[], partnerWrites: object[] }}
 */
async function resolveTransfers(rows, { account, resolutions = {}, probeOf }) {
  const accountId = String(account._id);
  const ctx = { accountId, resolutions };
  const transfers = rows.filter(row => row.disposition === 'transfer');
  const result = { fingerprintKeys: [], counterpartAccountIds: [], extraProbes: [], partnerWrites: [] };
  if (!transfers.length) return result;

  // 没有账户的旧暂存记录无法入账，不参与配对，只用于提示
  const allStaged = await TransferLeg.find({ status: 'staged' }).lean();
  const staged = allStaged.filter(leg => leg.sourceAccountId);
  const unowned = allStaged.filter(leg => !leg.sourceAccountId).map(legOfStaged);
  result.fingerprintKeys.push(...staged.map(leg => `leg:${leg._id}:${new Date(leg.updatedAt || 0).getTime()}`));
  await skipKnownTransfers(transfers, staged, ctx, result);

  const active = transfers.filter(row => row.disposition === 'transfer');
  const rowLegs = new Map(active.map(row => [row.rowKey, legOfRow(row, ctx)]));
  const replaced = new Set(active.filter(row => row.ownStagedLeg).map(row => String(row.ownStagedLeg._id)));
  const stagedLegs = staged.map(legOfStaged).filter(leg => !replaced.has(leg.id));

  const accounts = (await accountsOfLegs(staged)).set(accountId, account);
  const names = new Map([...accounts].map(([id, item]) => [id, displayName(item)]));

  const pairedWith = pairTransferLegs(active, rowLegs, stagedLegs, resolutions, names);

  // 账本缓存（账户 + 标的）
  const ledgerCache = new Map();
  const ledgerOf = async (legAccountId, symbol) => {
    const key = `${legAccountId}|${symbol}`;
    if (!ledgerCache.has(key)) {
      const list = await Transaction.find(visibleQuery({ sourceAccountId: legAccountId, symbol })).lean();
      if (legAccountId !== accountId) {
        result.fingerprintKeys.push(...list.map(ledgerKeyOf));
      }
      // 账户有结单期初（#185）：转出成本与份额以期初为起点重放
      const owner = accounts.get(legAccountId);
      ledgerCache.set(key, owner?.opening ? [...list, ...openingPositionEntries(owner, list, symbol)] : list);
    }
    return ledgerCache.get(key);
  };
  // 本账户本次新增 / 更新的非划转行也参与转出成本重放
  const currentProbes = symbol => rows
    .filter(row => (row.disposition === 'add' || row.disposition === 'update') && !isTransferRow(row) && row.candidate.symbol === symbol)
    .map(probeOf);
  const partnerProbesIn = new Map();

  const handled = new Set();
  for (const row of active) {
    if (row.disposition !== 'transfer' || handled.has(row.rowKey)) continue;
    const partner = pairedWith.get(row.rowKey);
    const self = rowLegs.get(row.rowKey);
    if (!partner && row.ownStagedLeg) {
      // 另一端已被本文件的其他行配走：本端保持原有暂存
      skipStaged(row, row.ownStagedLeg);
      continue;
    }
    if (!partner) {
      row.disposition = 'stage';
      row.code = 'TRANSFER_AWAITING_COUNTERPART';
      row.reason = `${self.direction === 'out' ? '转出' : '转入'}端先到：确认后暂存待核对（两边账本均不变），另一端导入后自动配对并共同确认`;
      if (unowned.some(leg => compatible(self, leg))) {
        row.reason += '。另有一条没有归属账户的旧暂存记录可能就是另一端：它归入账户之前不能配对，也可以放弃它，再从所属账户重新导入那一端';
      }
      row.transfer = { direction: self.direction, partner: null };
      continue;
    }
    const pairRows = partner.kind === 'row' ? [row, partner.row] : [row];
    pairRows.forEach(item => handled.add(item.rowKey));
    const out = self.direction === 'out' ? self : partner;
    const inn = self.direction === 'in' ? self : partner;
    const pairKey = self.pairGroup || partner.pairGroup ||
      `xfer-${sha256([out.kind === 'row' ? out.row.rawHash : out.id, inn.kind === 'row' ? inn.row.rawHash : inn.id]).slice(0, 16)}`;
    const fail = (code, reason) => pairRows.forEach(item => {
      markError(item, code, reason);
      item.transfer = { direction: rowLegs.get(item.rowKey).direction, partner: legSummary(item === row ? partner : self, names) };
    });

    const owner = accounts.get(partner.accountId);
    if (!owner || isProfilePending(owner)) {
      // 确认会同时写入对端账户：对端同样须资料齐备才能导入
      markReview(row, 'TRANSFER_COUNTERPART_UNAVAILABLE', owner
        ? `对端账户「${displayName(owner)}」资料待补：请先补齐其资料，再重新预览，或跳过此行`
        : '对端账户已不存在：请放弃暂存的一端后重新预览，或跳过此行', ['skip']);
      row.transfer = { direction: self.direction, partner: legSummary(partner, names) };
      continue;
    }

    if (Math.abs(out.quantity - inn.quantity) > EPSILON * Math.max(1, out.quantity)) {
      fail('TRANSFER_QUANTITY_MISMATCH', `转出 ${out.quantity} 与转入 ${inn.quantity} 份额不一致`);
      continue;
    }

    if (self.cash) {
      // 现金划转（#186）：原币金额一致、币种相同即成对；现金不进持仓重放，没有承接成本，余额由现金核对另行校验
      for (const item of pairRows) {
        const leg = rowLegs.get(item.rowKey);
        item.disposition = 'add';
        item.code = item.code || null;
        item.pairKey = pairKey;
        item.transferWrite = { direction: leg.direction, counterpartAccountId: (leg === out ? inn : out).accountId, stagedLegId: item.ownStagedLeg?._id };
        item.transfer = {
          direction: leg.direction, pairKey, partner: legSummary(item === row ? partner : self, names),
          cash: true, cashCurrency: out.currency, cashAmount: out.quantity
        };
      }
      if (partner.kind === 'staged') {
        result.partnerWrites.push({ rowKey: row.rowKey, leg: partner.leg, pairKey, cash: true, carry: {} });
        if (!result.counterpartAccountIds.includes(partner.accountId) && partner.accountId !== accountId) result.counterpartAccountIds.push(partner.accountId);
      }
      continue;
    }

    const ledger = await ledgerOf(out.accountId, out.symbol);
    const context = [
      ...ledger,
      ...(out.accountId === accountId ? currentProbes(out.symbol) : []),
      ...(partnerProbesIn.get(`${out.accountId}|${out.symbol}`) || [])
    ];
    const outCurrency = out.currency;
    const inCurrency = inn.currency;

    // 承接成本：决议可写在本对任一行上
    const resolution = pairRows.map(item => resolutions[item.rowKey]).find(item => item && (item.transferCost !== undefined || item.fxRate !== undefined)) || {};
    const settled = settleTransfer({
      ledger: context, outProbe: probeOfLeg(out), outName: names.get(out.accountId), inn, outCurrency, inCurrency
    }, resolution);
    if (settled.error) {
      fail(settled.error.code, settled.error.reason);
      continue;
    }
    const { removedCost, carryCost, carryCostSource, fxRate, outPrice, inPrice } = settled;
    // RESP 转户（#186）：同币种的报表账面成本须与转出账户的账本成本一致，否则两端待核对（补填承接成本可放行）
    const crossCheck = sameCurrencyCostConflict({ inn, carryCost, carryCostSource, removedCost, outCurrency, inCurrency });

    const verification = costVerificationOf({ inn, carryCost, carryCostSource, removedCost, outCurrency, inCurrency });
    const transferInfo = item => ({
      direction: rowLegs.get(item.rowKey).direction,
      pairKey,
      partner: legSummary(item === row ? partner : self, names),
      removedCost,
      removedCostCurrency: outCurrency,
      carryCost,
      carryCostCurrency: inCurrency,
      carryCostSource,
      fxRate,
      crossCurrency: outCurrency !== inCurrency,
      // #188：成本核实状态与汇率方向；柜台转换的识别依据（不同报表代码）
      costVerification: verification.status,
      cnvDirection: verification.cnvDirection,
      counterEvidence: row.candidate.counterEvidence || partner.row?.candidate.counterEvidence || null
    });

    const conflict = crossCheck || costEvidenceConflict({ inn, carryCost, carryCostSource, removedCost, outCurrency, inCurrency });
    if (conflict) {
      pairRows.forEach(item => {
        markReview(item, 'TRANSFER_COST_CONFLICT', conflict, ['transferCost', 'skip']);
        item.transfer = transferInfo(item);
      });
      continue;
    }

    if (carryCost === null && carryCostSource !== 'unconverted') {
      pairRows.forEach(item => {
        markReview(item, 'TRANSFER_COST_REQUIRED', costRequiredReason(outCurrency, inCurrency), ['transferCost', 'fxRate', 'skip']);
        item.transfer = transferInfo(item);
      });
      continue;
    }

    // 落定：本文件行写入候选值；暂存对端生成伴随写入
    const counterpartOf = leg => (leg === out ? inn : out);
    for (const item of pairRows) {
      const leg = rowLegs.get(item.rowKey);
      const counterpart = counterpartOf(leg);
      item.disposition = 'add';
      item.code = item.code || null;
      item.pairKey = pairKey;
      item.candidate.price = leg.direction === 'out' ? outPrice : inPrice;
      // 成本未知的一端没有单价快照，按未换算记（#224）
      item.candidate.costUnconverted = (leg.direction === 'out' ? removedCost : carryCost) === null || undefined;
      if (leg.direction === 'in') {
        item.candidate.carryCost = carryCost ?? undefined;
        item.candidate.carryCostCurrency = inCurrency;
        item.candidate.carryCostSource = carryCostSource;
        item.candidate.carryCostVerification = verification.status;
        item.candidate.transferFxRate = fxRate ?? undefined;
      }
      item.transferWrite = {
        direction: leg.direction,
        counterpartAccountId: counterpart.accountId,
        stagedLegId: item.ownStagedLeg?._id
      };
      item.transfer = transferInfo(item);
    }
    if (partner.kind === 'staged') {
      const isIn = partner.direction === 'in';
      const write = {
        rowKey: row.rowKey,
        leg: partner.leg,
        pairKey,
        price: isIn ? inPrice : outPrice,
        carry: {
          costUnconverted: (isIn ? carryCost : removedCost) === null || undefined,
          ...(isIn ? { carryCost: carryCost ?? undefined, carryCostCurrency: inCurrency, carryCostSource, carryCostVerification: verification.status, transferFxRate: fxRate ?? undefined } : {})
        }
      };
      result.partnerWrites.push(write);
      const probe = probeOfLeg(partner, { price: write.price, ...write.carry });
      const key = `${partner.accountId}|${partner.symbol}`;
      partnerProbesIn.set(key, [...(partnerProbesIn.get(key) || []), probe]);
      if (partner.accountId === accountId) result.extraProbes.push({ ...probe, importRowKey: row.rowKey });
      else if (!result.counterpartAccountIds.includes(partner.accountId)) result.counterpartAccountIds.push(partner.accountId);
    }
  }

  // 暂存对端所在的其他账户：对端写入后该标的整本账仍须可重放（不超卖）
  for (const write of result.partnerWrites) {
    if (write.cash) continue;
    const legAccountId = String(write.leg.sourceAccountId);
    if (legAccountId === accountId) continue;
    const key = `${legAccountId}|${write.leg.symbol}`;
    try {
      replayLedger([...(await ledgerOf(legAccountId, write.leg.symbol)), ...(partnerProbesIn.get(key) || [])]);
    } catch (error) {
      if (error.code !== 'INSUFFICIENT_POSITION' && error.code !== 'INVALID_CARRY_COST') throw error;
      const row = rows.find(item => item.rowKey === write.rowKey);
      markError(row, 'TRANSFER_INSUFFICIENT_POSITION', `对端账户（${names.get(legAccountId)}）写入划转后持仓不足`);
    }
  }
  result.counterpartAccountIds.sort();
  return result;
}

// ── 确认阶段的文档构造（commit.js 调用）──

function transferFieldsOfRow(row) {
  const write = row.transferWrite;
  return {
    pairGroupId: row.pairKey,
    costUnconverted: row.candidate.costUnconverted,
    carryCost: row.candidate.carryCost ?? undefined,
    carryCostCurrency: row.candidate.carryCostCurrency ?? undefined,
    carryCostSource: row.candidate.carryCostSource ?? undefined,
    carryCostVerification: row.candidate.carryCostVerification ?? undefined,
    transferFxRate: row.candidate.transferFxRate ?? undefined,
    transfer: {
      direction: write.direction,
      counterpartSourceAccountId: write.counterpartAccountId,
      stagedLegId: write.stagedLegId
    }
  };
}

function partnerDocument(write, ctx) {
  const leg = write.leg;
  if (leg.kind === 'cash') return cashPartnerDocument(write, ctx);
  return {
    sourceAccountId: leg.sourceAccountId,
    symbol: leg.symbol,
    assetType: leg.assetType,
    market: leg.market,
    currency: leg.currency,
    action: leg.direction === 'out' ? 'transfer_out' : 'transfer_in',
    quantity: leg.quantity,
    price: write.price ?? undefined,
    fee: 0,
    date: leg.date,
    notes: leg.notes || undefined,
    source: {
      kind: 'import',
      format: leg.source?.format,
      fileName: leg.source?.fileName || undefined,
      rowNumber: leg.source?.rowNumber,
      rowNumberKind: leg.source?.rowNumberKind,
      externalId: leg.source?.externalId ?? null,
      importBatchId: ctx.importBatchId,
      rawHash: leg.source?.rawHash
    },
    dateKind: leg.dateKind,
    timeZone: leg.timeZone || undefined,
    timeZoneSource: leg.timeZoneSource || undefined,
    settlementDate: leg.settlementDate || undefined,
    settlementStatus: leg.settlementStatus,
    feeSource: 'broker',
    sequence: leg.sequence,
    pairGroupId: write.pairKey,
    ...write.carry,
    transfer: {
      direction: leg.direction,
      counterpartSourceAccountId: ctx.sourceAccountId,
      stagedLegId: leg._id
    },
    status: 'pending'
  };
}

// 现金划转的暂存对端写入对端账户的入金 / 出金流水（原币、带符号金额）；两端以 pairGroupId 关联并标明对端账户，不是外部出入金
function cashPartnerDocument(write, ctx) {
  const leg = write.leg;
  return {
    sourceAccountId: leg.sourceAccountId,
    currency: leg.cashCurrency || leg.currency,
    action: leg.direction === 'out' ? 'cash_out' : 'cash_in',
    fee: 0,
    date: leg.date,
    notes: leg.notes || undefined,
    source: {
      kind: 'import',
      format: leg.source?.format,
      fileName: leg.source?.fileName || undefined,
      rowNumber: leg.source?.rowNumber,
      rowNumberKind: leg.source?.rowNumberKind,
      externalId: leg.source?.externalId ?? null,
      importBatchId: ctx.importBatchId,
      rawHash: leg.source?.rawHash
    },
    dateKind: leg.dateKind,
    timeZone: leg.timeZone || undefined,
    timeZoneSource: leg.timeZoneSource || undefined,
    settlementDate: leg.settlementDate || undefined,
    settlementStatus: leg.settlementStatus,
    cashAmount: leg.cashAmount,
    cashCurrency: leg.cashCurrency || leg.currency,
    sequence: leg.sequence,
    pairGroupId: write.pairKey,
    transfer: {
      direction: leg.direction,
      counterpartSourceAccountId: ctx.sourceAccountId,
      stagedLegId: leg._id
    },
    status: 'pending'
  };
}

function stagedLegDocument(row, preview, ctx) {
  const c = row.candidate;
  if (c.cashTransfer) {
    return {
      sourceAccountId: ctx.sourceAccountId,
      kind: 'cash',
      direction: c.cashTransfer,
      currency: c.cashCurrency,
      cashCurrency: c.cashCurrency,
      cashAmount: c.cashAmount,
      quantity: Math.abs(c.cashAmount),
      date: c.date,
      dateKind: c.dateKind,
      timeZone: c.timeZone || undefined,
      timeZoneSource: c.timeZoneSource || undefined,
      settlementDate: c.settlementDate || undefined,
      settlementStatus: c.settlementStatus,
      sequence: row.sequence,
      notes: c.notes || undefined,
      source: {
        format: preview.format,
        fileName: preview.file.name || undefined,
        rowNumber: row.rowNumber,
        rowNumberKind: row.rowNumberKind,
        externalId: c.externalId,
        rawHash: row.rawHash
      },
      status: 'pending',
      stagedBatchId: ctx.importBatchId
    };
  }
  return {
    sourceAccountId: ctx.sourceAccountId,
    direction: c.direction,
    symbol: c.symbol,
    mappedFrom: c.mappedFrom || undefined,
    assetType: row.asset.type,
    market: row.asset.market,
    currency: row.asset.currency,
    quantity: c.quantity,
    date: c.date,
    dateKind: c.dateKind,
    timeZone: c.timeZone || undefined,
    timeZoneSource: c.timeZoneSource || undefined,
    settlementDate: c.settlementDate || undefined,
    settlementStatus: c.settlementStatus,
    pairGroup: c.pairGroup || undefined,
    transferCost: c.transferCost ?? undefined,
    transferCostCurrency: c.transferCostCurrency || undefined,
    transferFxRate: c.transferFxRate ?? undefined,
    costCrossCheck: c.costCrossCheck || undefined,
    crossCurrency: c.crossCurrency || undefined,
    sequence: row.sequence,
    notes: c.notes || undefined,
    source: {
      format: preview.format,
      fileName: preview.file.name || undefined,
      rowNumber: row.rowNumber,
      rowNumberKind: row.rowNumberKind,
      externalId: c.externalId,
      rawHash: row.rawHash
    },
    status: 'pending',
    stagedBatchId: ctx.importBatchId
  };
}

// ── 暂存一端的查询与放弃 ──

/**
 * 暂存一端的配对状态：WAITING 等待另一端；READY 另一端也已暂存，重新导入任一端的报表即可配对入账；
 * ACCOUNT_MISSING 旧记录没有归属账户，归入账户（迁移）之前不能配对，也可放弃后从所属账户重新导入。
 */
function pairingOf(leg, staged) {
  if (!leg.sourceAccountId) return 'ACCOUNT_MISSING';
  const self = legOfStaged(leg);
  return staged.some(other => other.sourceAccountId && compatible(self, legOfStaged(other))) ? 'READY' : 'WAITING';
}

function publicLeg(leg, accounts, staged) {
  const account = accounts.get(String(leg.sourceAccountId));
  return {
    id: String(leg._id),
    sourceAccountId: leg.sourceAccountId ? String(leg.sourceAccountId) : null,
    sourceAccountAlias: account ? displayName(account) : null,
    direction: leg.direction,
    kind: leg.kind || 'security',
    symbol: leg.symbol || null,
    currency: leg.currency,
    quantity: leg.quantity,
    cashAmount: leg.cashAmount ?? null,
    date: leg.date,
    dateKind: leg.dateKind || 'date',
    pairGroup: leg.pairGroup || null,
    transferCost: leg.transferCost ?? null,
    transferCostCurrency: leg.transferCostCurrency || null,
    transferFxRate: leg.transferFxRate ?? null,
    rowNumber: leg.source?.rowNumber ?? null,
    rowNumberKind: leg.source?.rowNumberKind || null,
    fileName: leg.source?.fileName || null,
    status: leg.status,
    pairing: pairingOf(leg, staged),
    createdAt: leg.createdAt
  };
}

async function listStagedTransfers({ sourceAccountId } = {}) {
  const scoped = sourceAccountId !== undefined && sourceAccountId !== '';
  if (scoped && !mongoose.Types.ObjectId.isValid(sourceAccountId)) throw businessError(400, 'INVALID_SOURCE_ACCOUNT_ID', '券商账户 id 无效');
  // 配对状态取决于全部暂存端，读出后再按账户筛选
  const staged = await TransferLeg.find({ status: 'staged' }).sort({ date: 1 }).lean();
  const legs = scoped ? staged.filter(leg => String(leg.sourceAccountId) === String(sourceAccountId)) : staged;
  const accounts = await accountsOfLegs(legs);
  return legs.map(leg => publicLeg(leg, accounts, staged));
}

/** 放弃暂存的一端（之后需重新提供该端的报表行）。只能放弃仍处于 staged 的一端。 */
async function discardStagedTransfer(id) {
  if (!mongoose.Types.ObjectId.isValid(id)) throw businessError(400, 'INVALID_TRANSFER_LEG_ID', 'Invalid transfer leg id');
  const outcome = await TransferLeg.updateOne({ _id: id, status: 'staged' }, { $set: { status: 'discarded' } });
  if (!outcome.matchedCount) throw businessError(404, 'TRANSFER_LEG_NOT_FOUND', '暂存的划转一端不存在或已入账');
  return { id: String(id), status: 'discarded' };
}

module.exports = {
  isTransferRow,
  sameSecurity,
  compatible,
  legOfStaged,
  settleTransfer,
  costRequiredReason,
  resolveTransfers,
  transferFieldsOfRow,
  partnerDocument,
  stagedLegDocument,
  listStagedTransfers,
  discardStagedTransfer
};
