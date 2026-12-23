// 账户期初（#185，Spec #182）：以券商结单日终建立账户期初，账本从结单日次日起重放。
// 期初存于 SourceAccount.opening；合成条目并入重放的口径见 transaction/accountOpening.js。
//
// 写入（录入 / 更正 / 与历史对账后取代）都在账户锁内「读 → 校验重放 → 写」，重放不成立则回滚（不写入、返回 409）；
// 写入成功后账户 / 组合 / 家庭读数本就是按账本实时重放，无需另行回写。
// 幂等：同一期初内容重试返回现有记录（replayed），不产生新版本；取代历史重叠的影响用状态位，不做加减，重试不会累加。
// 缺项永不按 0 补齐；结单币种与资产币种不同的成本按原口径保留、不换算，份额照常并入重放（#224）。

const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const SourceAccount = require('../models/sourceAccount');
const Asset = require('../models/asset');
const Transaction = require('../models/transaction');
const { todayString } = require('../utils/marketTime');
const { normalizeSymbol } = require('../utils/symbol');
const { visibleQuery } = require('./transaction/visibility');
const { requireAccount, replayAccount, summarizeCash } = require('./transaction/accountLedger');
const { withOpening, isReplayablePosition, isUnconvertedCost, coveredByOpeningCash } = require('./transaction/accountOpening');
const { replayLedger, localTradeDay } = require('./transaction/positionCalculator');
const { SETTLED_TRADE_ACTIONS, cashCurrencyOf, hasCashAmount, hasCashEffect, deriveCashAmount, settlementKnown } = require('./transaction/cashFlow');
const { withAccountLock } = require('./transaction/accountLock');
const { accountKeyHash, normalizeAccountNumber } = require('./brokerageAccount.service');
const { DURABLE, businessError, sha256, assertCurrency } = require('./transactionImport/common');
const { invalidateApprovals } = require('./transactionImport/approvalInvalidation');

dayjs.extend(utc);

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TEXT_LIMIT = 200;
// 与结单核对的容差：数量 1e-6 份，金额 0.01（分币）
const QUANTITY_TOLERANCE = 1e-6;
const MONEY_TOLERANCE = 0.01;

const MISSING_REASONS = Object.freeze({
  QUANTITY_MISSING: '结单未给出持有份额',
  COST_MISSING: '结单未给出剩余成本',
  COST_CURRENCY_MISSING: '结单给出了成本金额但没有币种',
  COST_NOT_IN_ASSET_CURRENCY: '结单成本不是以资产原币种计价，按原口径保留：份额已并入重放，成本未换算',
  CASH_AMOUNT_MISSING: '结单未给出该币种的现金金额',
  POSITIONS_LIST_INCOMPLETE: '结单持仓清单未确认完整，未列出的标的仍按全部流水重放',
  CASH_LIST_INCOMPLETE: '结单现金币种未确认齐全，未列出的币种现金无法给出余额',
  ACCOUNT_UNVERIFIED: '结单对应的券商账户标识未核对一致',
  DOCUMENT_REFERENCE_MISSING: '未记录结单标识（文件名或月份）'
});

const isDay = value => typeof value === 'string' && DAY_PATTERN.test(value) && dayjs.utc(value).format('YYYY-MM-DD') === value;
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const near = (left, right, tolerance) => Math.abs(left - right) <= tolerance;

// ── 入参 ──

/** null / undefined / 空串 → null（缺失，不补 0）；其余须为有限数字。 */
function readNumber(value, path, { min } = {}) {
  if (value === undefined || value === null || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number) || (min !== undefined && number < min)) {
    throw businessError(400, 'INVALID_OPENING', `${path} 须为${min === 0 ? '不小于 0 的' : ''}数字`);
  }
  return number;
}

function readCurrency(value, path) {
  if (value === undefined || value === null || value === '') return null;
  const currency = String(value).trim().toUpperCase();
  return assertCurrency(currency, `${path} `);
}

function readText(value, path) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.trim().length > TEXT_LIMIT) {
    throw businessError(400, 'INVALID_OPENING', `${path} 须为不超过 ${TEXT_LIMIT} 字的文本`);
  }
  return value.trim();
}

/** 证据：结单对应的实际券商账户。只存末 4 位；完整标识与本账户核对一致才算已核对，不一致即拒绝（结单属于另一个账户）。 */
function readEvidence(raw, account) {
  if (raw !== undefined && !isPlainObject(raw)) throw businessError(400, 'INVALID_OPENING', 'evidence 须为对象');
  const input = raw || {};
  const number = typeof input.accountNumber === 'string' ? normalizeAccountNumber(input.accountNumber) : '';
  const last4Input = typeof input.accountLast4 === 'string' ? normalizeAccountNumber(input.accountLast4) : '';
  const evidence = {
    accountLast4: null, accountVerified: false,
    documentLabel: readText(input.documentLabel, 'evidence.documentLabel'), note: readText(input.note, 'evidence.note')
  };
  const mismatch = () => businessError(409, 'OPENING_ACCOUNT_MISMATCH', '结单上的券商账户与本账户不一致，没有写入期初');
  if (number) {
    evidence.accountLast4 = number.slice(-4);
    if (account.accountKeyHash && account.broker) {
      if (accountKeyHash(account.broker, number) !== account.accountKeyHash) throw mismatch();
      evidence.accountVerified = true;
    }
  } else if (last4Input) {
    if (last4Input.length !== 4) throw businessError(400, 'INVALID_OPENING', 'evidence.accountLast4 须为 4 位');
    if (account.accountKeyLast4 && account.accountKeyLast4 !== last4Input) throw mismatch();
    evidence.accountLast4 = last4Input;
  }
  return evidence;
}

async function readPositions(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw businessError(400, 'INVALID_OPENING', 'positions 须为数组');
  const seen = new Set();
  const positions = [];
  for (const [index, item] of raw.entries()) {
    if (!isPlainObject(item)) throw businessError(400, 'INVALID_OPENING', `positions[${index}] 须为对象`);
    const symbol = normalizeSymbol(item.symbol);
    if (!symbol) throw businessError(400, 'INVALID_SYMBOL', `positions[${index}] 缺少标的代码`);
    if (seen.has(symbol)) throw businessError(400, 'DUPLICATE_OPENING_POSITION', `期初持仓重复：${symbol}`);
    seen.add(symbol);
    const asset = await Asset.findOne({ symbol });
    if (!asset) throw businessError(404, 'ASSET_NOT_FOUND', `标的 ${symbol} 不存在，请先在标的管理中建立`);
    if (item.cost !== undefined && item.cost !== null && !isPlainObject(item.cost)) {
      throw businessError(400, 'INVALID_OPENING', `positions[${index}].cost 须为 { amount, currency }`);
    }
    positions.push({
      symbol, assetType: asset.type, market: asset.market, currency: asset.currency,
      quantity: readNumber(item.quantity, `positions[${index}].quantity`, { min: 0 }),
      cost: {
        amount: readNumber(item.cost?.amount, `positions[${index}].cost.amount`, { min: 0 }),
        currency: readCurrency(item.cost?.currency, `positions[${index}].cost.currency`)
      }
    });
  }
  return positions;
}

function readCash(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw businessError(400, 'INVALID_OPENING', 'cash 须为数组');
  const seen = new Set();
  return raw.map((item, index) => {
    if (!isPlainObject(item)) throw businessError(400, 'INVALID_OPENING', `cash[${index}] 须为对象`);
    const currency = readCurrency(item.currency, `cash[${index}].currency`);
    if (!currency) throw businessError(400, 'INVALID_CURRENCY', `cash[${index}] 缺少币种`);
    if (seen.has(currency)) throw businessError(400, 'DUPLICATE_OPENING_CASH', `期初现金币种重复：${currency}`);
    seen.add(currency);
    return { currency, amount: readNumber(item.amount, `cash[${index}].amount`) };
  });
}

function readFlag(value, path) {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw businessError(400, 'INVALID_OPENING', `${path} 须为布尔值`);
  return value;
}

const contentOf = opening => ({
  statementDate: opening.statementDate,
  evidence: opening.evidence,
  positions: [...opening.positions].sort((a, b) => a.symbol.localeCompare(b.symbol)),
  positionsComplete: opening.positionsComplete,
  cash: [...opening.cash].sort((a, b) => a.currency.localeCompare(b.currency)),
  cashComplete: opening.cashComplete
});

async function parseInput(input, account) {
  if (!isPlainObject(input)) throw businessError(400, 'INVALID_BODY', '请求内容格式无效');
  if (!isDay(input.statementDate)) throw businessError(400, 'INVALID_STATEMENT_DATE', '结单日期须为 YYYY-MM-DD');
  if (input.statementDate > todayString()) throw businessError(400, 'INVALID_STATEMENT_DATE', '结单日期不能晚于今天');
  const draft = {
    statementDate: input.statementDate,
    evidence: readEvidence(input.evidence, account),
    positions: await readPositions(input.positions),
    positionsComplete: readFlag(input.positionsComplete, 'positionsComplete'),
    cash: readCash(input.cash),
    cashComplete: readFlag(input.cashComplete, 'cashComplete')
  };
  if (!draft.positions.length && !draft.cash.length && !draft.positionsComplete && !draft.cashComplete) {
    throw businessError(400, 'EMPTY_OPENING', '期初没有任何持仓或现金内容');
  }
  return { ...draft, contentHash: sha256(contentOf(draft)) };
}

// ── 视图（覆盖范围与缺项由内容推导，不单独存） ──

function positionMissing(position) {
  const missing = [];
  if (position.quantity === null) missing.push('QUANTITY_MISSING');
  if (position.quantity !== 0) {
    if (position.cost.amount === null) missing.push('COST_MISSING');
    else if (!position.cost.currency) missing.push('COST_CURRENCY_MISSING');
    else if (position.cost.currency !== position.currency) missing.push('COST_NOT_IN_ASSET_CURRENCY');
  }
  return missing;
}

function coverageOf(opening) {
  const missing = [];
  const add = (scope, code, extra = {}) => missing.push({ scope, code, reason: MISSING_REASONS[code], ...extra });
  for (const position of opening.positions) {
    for (const code of positionMissing(position)) add('position', code, { symbol: position.symbol });
  }
  for (const item of opening.cash) {
    if (item.amount === null) add('cash', 'CASH_AMOUNT_MISSING', { currency: item.currency });
  }
  if (!opening.positionsComplete) add('positions', 'POSITIONS_LIST_INCOMPLETE');
  if (!opening.cashComplete) add('cash', 'CASH_LIST_INCOMPLETE');
  if (!opening.evidence?.accountVerified) add('evidence', 'ACCOUNT_UNVERIFIED');
  if (!opening.evidence?.documentLabel) add('evidence', 'DOCUMENT_REFERENCE_MISSING');
  const positionsComplete = opening.positionsComplete && !missing.some(item => item.scope === 'position');
  const cashComplete = opening.cashComplete && !missing.some(item => item.code === 'CASH_AMOUNT_MISSING');
  return {
    positions: positionsComplete ? 'complete' : 'partial',
    cash: cashComplete ? 'complete' : 'partial',
    // 全量已核对：持仓、现金、账户标识与结单标识都齐全；任一缺项都不是
    fullyVerified: missing.length === 0,
    missing
  };
}

function viewOf(account) {
  const { opening } = account;
  if (!opening) return null;
  return {
    accountId: String(account._id),
    state: opening.state,
    revision: opening.revision,
    statementDate: opening.statementDate,
    replayFrom: dayjs.utc(opening.statementDate).add(1, 'day').format('YYYY-MM-DD'),
    recordedAt: opening.recordedAt || null,
    evidence: opening.evidence,
    positions: opening.positions.map(position => ({
      symbol: position.symbol, currency: position.currency, quantity: position.quantity, cost: position.cost,
      costBasis: position.cost.amount === null ? null : (position.cost.currency === position.currency ? 'asset_currency' : 'other_currency'),
      replayable: isReplayablePosition(position),
      missing: positionMissing(position)
    })),
    positionsComplete: opening.positionsComplete,
    cash: opening.cash,
    cashComplete: opening.cashComplete,
    coverage: coverageOf(opening),
    corrections: (opening.corrections || []).map(item => ({
      revision: item.revision, statementDate: item.statementDate, contentHash: item.contentHash, replacedAt: item.replacedAt, reason: item.reason
    })),
    supersededAt: opening.supersededAt || null,
    reconciliation: opening.reconciliation || null
  };
}

/** 账户详情用的摘要。 */
function summaryOf(account) {
  const opening = account.opening;
  if (!opening) return null;
  const { coverage } = viewOf(account);
  return {
    state: opening.state, revision: opening.revision, statementDate: opening.statementDate,
    fullyVerified: coverage.fullyVerified, missingCount: coverage.missing.length
  };
}

// ── 读数（更正前后对照） ──

const round = value => (value === null ? null : Math.round(value * 1e6) / 1e6);

async function visibleTransactions(accountId) {
  return Transaction.find(visibleQuery({ sourceAccountId: accountId })).lean();
}

function readingsOf(account, opening, transactions) {
  const list = withOpening({ ...account, opening }, transactions);
  const replayed = replayAccount(list);
  return {
    positions: [...replayed.positions, ...replayed.closed].map(item => ({
      symbol: item.symbol, currency: item.currency, quantity: round(item.quantity), remainingCost: round(item.remainingCost), realizedPnl: round(item.realizedPnl)
    })),
    issues: replayed.issues,
    cash: summarizeCash(list, { today: todayString() }).map(item => ({ currency: item.currency, balance: item.balance }))
  };
}

const changedOnly = (before, after, keyOf) => {
  const previous = new Map(before.map(item => [keyOf(item), JSON.stringify(item)]));
  return after.filter(item => previous.get(keyOf(item)) !== JSON.stringify(item));
};

function compareReadings(before, after) {
  return {
    positions: {
      before: before.positions, after: after.positions,
      changed: changedOnly(before.positions, after.positions, item => `${item.symbol}|${item.currency}`)
    },
    cash: { before: before.cash, after: after.cash, changed: changedOnly(before.cash, after.cash, item => item.currency) },
    issues: after.issues
  };
}

/** 新期初使原本成立的标的账本不成立（如之后的卖出超过期初份额）→ 回滚。已有的问题不算。 */
function assertReplayHolds(before, after) {
  const existing = new Set(before.issues.map(issue => `${issue.symbol}|${issue.code}`));
  const introduced = after.issues.filter(issue => !existing.has(`${issue.symbol}|${issue.code}`));
  if (introduced.length) {
    throw businessError(409, 'OPENING_REPLAY_FAILED',
      `按该期初重放后 ${introduced[0].symbol} 的账本不成立：${introduced[0].message}。没有写入期初`, { issues: introduced });
  }
}

// ── 录入与更正 ──

function snapshotOf(opening, reason) {
  return {
    revision: opening.revision, statementDate: opening.statementDate, contentHash: opening.contentHash,
    evidence: opening.evidence, positions: opening.positions, positionsComplete: opening.positionsComplete,
    cash: opening.cash, cashComplete: opening.cashComplete, replacedAt: new Date(), reason
  };
}

const readAccount = requireAccount;

/** 当前期初；没有期初时为 null。 */
async function getOpening(accountId) {
  return viewOf(await readAccount(accountId));
}

function result(account, extra = {}) {
  return { opening: viewOf(account), replayed: false, ...extra };
}

async function writeOpening(accountId, filter, opening) {
  const outcome = await SourceAccount.updateOne({ _id: accountId, ...filter }, { $set: { opening } }, DURABLE);
  if (!outcome?.matchedCount) {
    throw businessError(409, 'OPENING_CHANGED', '期初已被其他操作修改，没有写入；请刷新后重试');
  }
  // 期初录入 / 更正 / 取代都改变账本重放：未结束导入批次的旧确认作废，须重新预览并确认
  await invalidateApprovals(accountId, `opening-revision-${opening.revision}-${opening.state}`);
}

/**
 * 录入期初。账户已有期初：内容相同则幂等返回（replayed），不同则 409，更正请用 correctOpening。
 */
async function createOpening(accountId, input) {
  return withAccountLock([accountId], async (lock) => {
    const account = await readAccount(accountId);
    const draft = await parseInput(input, account);
    if (account.opening) {
      if (account.opening.contentHash === draft.contentHash) return { ...result(account), replayed: true };
      throw businessError(409, 'OPENING_EXISTS', '账户已有期初；如需调整请按已核对的资料更正（附上基于的版本号与原因）');
    }
    const transactions = await visibleTransactions(accountId);
    const before = readingsOf(account, undefined, transactions);
    const opening = { ...draft, state: 'active', revision: 1, recordedAt: new Date(), corrections: [] };
    const after = readingsOf(account, opening, transactions);
    assertReplayHolds(before, after);
    await lock.confirm();
    await writeOpening(accountId, { opening: { $exists: false } }, opening);
    return result(await readAccount(accountId), { readings: compareReadings(before, after) });
  });
}

/**
 * 更正期初。须基于当前版本（baseRevision）；内容未变化时幂等返回，不产生新版本（重试安全）。
 * 重放使某标的账本不成立 → 409 并回滚；旧版本进入 corrections 供回查。已被历史取代的期初更正后重新生效。
 */
async function correctOpening(accountId, input) {
  return withAccountLock([accountId], async (lock) => {
    const account = await readAccount(accountId);
    if (!account.opening) throw businessError(404, 'OPENING_NOT_FOUND', '账户还没有期初');
    const draft = await parseInput(input, account);
    const reason = readText(input.reason, 'reason');
    const current = account.opening;
    if (draft.contentHash === current.contentHash && current.state === 'active') return { ...result(account), replayed: true };
    if (!reason) throw businessError(400, 'REASON_REQUIRED', '更正期初须写明原因（依据）');
    if (input.baseRevision !== current.revision) {
      throw businessError(409, 'OPENING_REVISION_CONFLICT', `期初已更新到第 ${current.revision} 版，请基于最新版本更正`, { revision: current.revision });
    }
    const transactions = await visibleTransactions(accountId);
    const before = readingsOf(account, current, transactions);
    const opening = {
      ...draft, state: 'active', revision: current.revision + 1, recordedAt: new Date(),
      corrections: [...(current.corrections || []), snapshotOf(current, reason)]
    };
    const after = readingsOf(account, opening, transactions);
    assertReplayHolds(before, after);
    await lock.confirm();
    await writeOpening(accountId, { 'opening.revision': current.revision }, opening);
    return result(await readAccount(accountId), { readings: compareReadings(before, after) });
  });
}

// ── 与补齐的早期流水核对 ──

/** 期初日及之前的流水，只重放它们（不含期初）得到的持仓；历史自身不成立（如超卖）时给出原因。 */
function historyPosition(transactions, symbol, cutoff) {
  const list = transactions.filter(tx => tx.symbol === symbol && (localTradeDay(tx) || '') <= cutoff);
  if (!list.length) return { absent: true };
  try {
    const position = replayLedger(list).get(symbol);
    return { quantity: position.quantity, remainingCost: position.remainingCost, currency: position.currency };
  } catch (error) {
    if (error.status !== 400) throw error;
    return { invalid: true, code: error.code, message: error.message };
  }
}

function historyCash(transactions, currency, cutoff) {
  let total = 0;
  let count = 0;
  let incomplete = false;
  for (const tx of transactions.filter(item => hasCashEffect(item) && cashCurrencyOf(item) === currency)) {
    if (!coveredByOpeningCash(tx, cutoff)) continue;
    count += 1;
    const amount = hasCashAmount(tx) ? tx.cashAmount : deriveCashAmount(tx);
    // 结算日未知的成交无法判断是否在期初日前结算：不能用来核对
    if (amount === null || (SETTLED_TRADE_ACTIONS.includes(tx.action) && !settlementKnown(tx))) incomplete = true;
    else total += amount;
  }
  return count ? { balance: round(total), incomplete } : { absent: true };
}

function comparePosition(position, history, positionsKnown) {
  const base = { symbol: position.symbol, currency: position.currency, statementQuantity: position.quantity, statementCost: position.cost };
  if (history.invalid) return { ...base, status: 'history_invalid', code: history.code, reason: history.message };
  if (position.quantity === null) return { ...base, status: 'statement_missing', reason: MISSING_REASONS.QUANTITY_MISSING };
  if (history.absent) {
    return position.quantity === 0 && positionsKnown ? { ...base, status: 'match' } : { ...base, status: 'history_absent', reason: '没有期初日及之前的流水可核对' };
  }
  const quantityDiff = round(history.quantity - position.quantity);
  const historyCostKnown = history.remainingCost !== null;
  const costComparable = historyCostKnown && (position.quantity === 0 || (isReplayablePosition(position) && !isUnconvertedCost(position)));
  const costDiff = costComparable ? round(history.remainingCost - (position.quantity === 0 ? 0 : position.cost.amount)) : null;
  const detail = { ...base, historyQuantity: round(history.quantity), historyCost: round(history.remainingCost), quantityDifference: quantityDiff, costDifference: costDiff };
  if (!near(history.quantity, position.quantity, QUANTITY_TOLERANCE)) return { ...detail, status: 'mismatch' };
  if (!costComparable) return { ...detail, status: 'cost_unverifiable', reason: historyCostKnown ? '结单成本不是资产原币种，无法与流水成本核对' : '流水成本未换算，无法与结单成本核对' };
  return near(history.remainingCost, position.quantity === 0 ? 0 : position.cost.amount, MONEY_TOLERANCE) ? { ...detail, status: 'match' } : { ...detail, status: 'mismatch' };
}

function compareCash(currency, amount, history, cashKnown) {
  const base = { currency, statementAmount: amount };
  if (history.absent) return amount === 0 && cashKnown ? { ...base, status: 'match' } : { ...base, status: 'history_absent', reason: '没有期初日及之前已结算的现金流水可核对' };
  if (amount === null) return { ...base, status: 'statement_missing', reason: MISSING_REASONS.CASH_AMOUNT_MISSING };
  if (history.incomplete) return { ...base, status: 'history_incomplete', historyBalance: history.balance, reason: '早期流水有缺金额或结算日未知的成交' };
  const difference = round(history.balance - amount);
  return { ...base, historyBalance: history.balance, difference, status: near(history.balance, amount, MONEY_TOLERANCE) ? 'match' : 'mismatch' };
}

function reconcileView(account, transactions) {
  const { opening } = account;
  const cutoff = opening.statementDate;
  const positions = opening.positions.map(position => comparePosition(position, historyPosition(transactions, position.symbol, cutoff), opening.positionsComplete));
  const listed = new Set(opening.positions.map(item => item.symbol));
  // 结单列全了持仓：流水里期初日有份额而结单没有的标的是差异
  const extra = opening.positionsComplete
    ? [...new Set(transactions.map(tx => tx.symbol).filter(symbol => symbol && !listed.has(symbol)))].sort()
      .map(symbol => comparePosition({ symbol, currency: transactions.find(tx => tx.symbol === symbol).currency, quantity: 0, cost: { amount: 0, currency: null } },
        historyPosition(transactions, symbol, cutoff), true))
      .filter(item => item.status !== 'match')
    : [];
  const currencies = new Set([...opening.cash.map(item => item.currency), ...transactions.filter(hasCashEffect).map(cashCurrencyOf)]);
  const cash = [...currencies].sort().map((currency) => {
    const item = opening.cash.find(entry => entry.currency === currency);
    const amount = item ? item.amount : (opening.cashComplete ? 0 : null);
    return compareCash(currency, amount, historyCash(transactions, currency, cutoff), opening.cashComplete);
  });
  const covered = transactions.filter(tx => (localTradeDay(tx) || '') <= cutoff);
  const items = [...positions, ...extra, ...cash];
  const { coverage } = viewOf(account);
  return {
    accountId: String(account._id), state: opening.state, revision: opening.revision, statementDate: cutoff,
    overlap: { transactionCount: covered.length, earliestDay: covered.map(tx => localTradeDay(tx)).sort()[0] || null },
    positions: [...positions, ...extra], cash,
    // 取代的前提：期初覆盖完整（持仓与现金都齐全）、且每一项都与补齐的流水一致
    canSupersede: coverage.positions === 'complete' && coverage.cash === 'complete' && items.length > 0 && items.every(item => item.status === 'match')
  };
}

/**
 * 期初日之前的读数能否用账本历史（#232）：期初日及之前的流水与结单逐项对得上的标的与币种可以接续。
 * @returns {{ complete: boolean, symbolMatches: (symbol) => boolean, cashMatches: (currency) => boolean }}
 *   complete：结单列全了持仓与现金且每一项都对得上。
 */
function historyContinuity(account, transactions) {
  const { opening } = account;
  const report = reconcileView(account, transactions);
  // cost_unverifiable：份额一致，只是结单与流水的成本无法互相核对
  const positionMatches = item => item.status === 'match' || item.status === 'cost_unverifiable';
  const positions = new Map(report.positions.map(item => [item.symbol, item]));
  const cash = new Map(report.cash.map(item => [item.currency, item]));
  return {
    complete: opening.positionsComplete && opening.cashComplete &&
      report.positions.every(positionMatches) && report.cash.every(item => item.status === 'match'),
    // 报告里没有的标的 / 币种：结单列全了即为零，且历史里也没有
    symbolMatches: symbol => (positions.has(symbol) ? positionMatches(positions.get(symbol)) : opening.positionsComplete),
    cashMatches: currency => (cash.has(currency) ? cash.get(currency).status === 'match' : opening.cashComplete)
  };
}

/**
 * 核对补齐的早期流水与期初的重叠。apply=true 且全部一致时，期初的影响被流水取代（状态位 superseded，
 * 账本改为只按流水重放）；已取代的重复提交幂等返回，期初不会与流水叠加。不一致时 409 并保持期初生效。
 */
async function reconcileOpening(accountId, { apply = false } = {}) {
  const run = async (lock) => {
    const account = await readAccount(accountId);
    if (!account.opening) throw businessError(404, 'OPENING_NOT_FOUND', '账户还没有期初');
    const transactions = await visibleTransactions(accountId);
    const report = reconcileView(account, transactions);
    if (!apply) return { ...report, replayed: false };
    if (account.opening.state === 'superseded') return { ...report, replayed: true };
    if (!report.canSupersede) {
      throw businessError(409, 'OPENING_HISTORY_MISMATCH', '早期流水与期初不一致或不完整，期初继续生效', { reconciliation: report });
    }
    await lock.confirm();
    const opening = { ...account.opening, state: 'superseded', supersededAt: new Date(), reconciliation: { ...report, canSupersede: undefined, checkedAt: new Date() } };
    await writeOpening(accountId, { 'opening.revision': account.opening.revision }, opening);
    return { ...reconcileView(await readAccount(accountId), transactions), replayed: false };
  };
  return apply ? withAccountLock([accountId], run) : run();
}

module.exports = {
  getOpening, createOpening, correctOpening, reconcileOpening, historyContinuity, summaryOf, viewOf, coverageOf, MISSING_REASONS
};
