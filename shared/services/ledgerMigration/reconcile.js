// 迁移核对（TASK-123 / Spec #115 M3）。预期值只由「原账本 + 确认后的映射」推出，不使用迁移计划（plan.js）的改动清单，
// 也不读取迁移自己的写入结果；实际值只由当前数据库内容推出。两者唯一共用的是新建账户的 _id 推导规则。
// 纯函数；行情与汇率由调用方给出（valuation.js），缺失时相应金额为 null 并列出，不按 0 计。

const { digest } = require('../accountAudit/digest');
const { idOf } = require('../accountAudit/facts');
const { displayName } = require('../brokerageAccount.service');
const { buildCurrencyBuckets, buildFamilySummary } = require('../familySummary.service');
const { aggregateAccounts, aggregateHistory } = require('../transaction/accountAggregate');
const { replayAccount, summarizeCash } = require('../transaction/accountLedger');
const { isVisible } = require('../transaction/visibility');
const { targetAccountIds } = require('./plan');

const MONEY_TOLERANCE = 0.005; // 金额：半分以内视为相同
const QUANTITY_TOLERANCE = 1e-8; // 份额
const HISTORY_INTERVAL = 'month';

const omit = (doc, ...keys) => Object.fromEntries(Object.entries(doc).filter(([key]) => !keys.includes(key)));
/** 流水去掉账户归属后的内容：经济字段、来源、备注、配对、顺序、时间戳都在内。 */
const economicContent = tx => digest({
  ...omit(tx, 'sourceAccountId'),
  ...(tx.transfer ? { transfer: omit(tx.transfer, 'counterpartSourceAccountId') } : {})
});
const close = (left, right, tolerance) => (left == null || right == null ? left == null && right == null : Math.abs(left - right) <= tolerance);

/** 一对数值表（键 → { 字段: 数值 }）逐项比较。 */
function compareTables(expected, actual, tolerances) {
  const differences = [];
  for (const key of [...new Set([...expected.keys(), ...actual.keys()])].sort()) {
    const left = expected.get(key);
    const right = actual.get(key);
    const ok = left && right && Object.entries(tolerances).every(([field, tolerance]) => (tolerance === null
      ? left[field] === right[field] : close(left[field], right[field], tolerance)));
    if (!ok) differences.push({ key, expected: left ?? null, actual: right ?? null });
  }
  return differences;
}

function expectedOwnership(mapping, baseline) {
  const targets = targetAccountIds(mapping, baseline.sourceAccounts);
  const accountOf = new Map();
  const portfolioOf = new Map();
  for (const item of mapping.mappings) {
    const accountId = String(targets.get(item.mappingId));
    portfolioOf.set(accountId, item.targetPortfolioId);
    for (const scope of item.scopes) for (const id of scope.transactionIds) accountOf.set(id, accountId);
  }
  return { targets, accountOf, portfolioOf };
}

function groupByAccount(transactions, accountIds, accountOf) {
  const ledgers = new Map([...accountIds].sort().map(id => [id, []]));
  for (const tx of transactions) ledgers.get(accountOf(tx))?.push(tx);
  return ledgers;
}

/** 一组账本（账户 → 流水）与归属推出的全部读数。 */
function readingsOf(ledgers, portfolioOf, { latestPrices, prices, rates, portfolios, today }) {
  const cash = new Map();
  const positions = new Map();
  const issues = new Map();
  const accounts = [];
  for (const [accountId, transactions] of ledgers) {
    for (const row of summarizeCash(transactions, { today })) {
      cash.set(`${accountId}|${row.currency}`, { balance: row.balance, settledBalance: row.settledBalance, missing: row.missing.map(item => `${item.code}:${item.count}`).join('、') });
    }
    const replayed = replayAccount(transactions);
    for (const item of [...replayed.positions, ...replayed.closed]) {
      positions.set(`${accountId}|${item.symbol}|${item.currency}`, { quantity: item.quantity, remainingCost: item.remainingCost, realizedPnl: item.realizedPnl });
    }
    for (const issue of replayed.issues) issues.set(`${accountId}|${issue.symbol}`, { code: issue.code });
    const valued = aggregateAccounts(new Map([[accountId, transactions]]), latestPrices);
    accounts.push({ accountId, portfolioId: portfolioOf.get(accountId) ?? null, buckets: buildCurrencyBuckets(valued.positions) });
  }
  const family = buildFamilySummary({
    accounts, rates, portfolios: portfolios.map(doc => ({ portfolioId: String(doc._id), name: doc.name, currency: doc.currency }))
  });
  const familyTotals = new Map([['CNY 合计', { amount: family.totalCny }],
    ...Object.entries(family.buckets).map(([currency, bucket]) => [currency, { amount: bucket.amount }])]);

  const historyOf = memberIds => {
    const members = new Map(memberIds.map(id => [id, ledgers.get(id) || []]));
    const symbols = new Set([...members.values()].flat().map(tx => tx.symbol).filter(Boolean));
    if (!symbols.size) return new Map();
    const rows = aggregateHistory(members, prices.filter(price => symbols.has(price.symbol)), HISTORY_INTERVAL);
    return new Map(rows.map(row => [`${row.date}|${row.currency}`, { remainingCost: row.remainingCost, marketValue: row.marketValue }]));
  };
  return { cash, positions, issues, familyTotals, missing: family.missing, historyOf };
}

/**
 * 组合是否可与迁移前直接比较：全部旧流水归入一个账户，且该账户只承接它、仍归属它。
 */
function comparablePortfolios(mapping) {
  const comparable = new Set();
  for (const item of mapping.mappings) {
    const sources = new Set(item.scopes.map(scope => scope.portfolioId));
    const [only] = sources;
    if (sources.size !== 1 || only === null || item.targetPortfolioId !== only) continue;
    const elsewhere = mapping.mappings.some(other => other !== item
      && (other.targetPortfolioId === only ? other.scopes.length > 0 : other.scopes.some(scope => scope.portfolioId === only)));
    if (!elsewhere) comparable.add(only);
  }
  return comparable;
}

/**
 * @param {object} input
 * @param {object} input.mapping
 * @param {object} input.baseline 原账本（已与快照摘要核对）
 * @param {object} input.actual 当前数据库五个集合的全部文档
 * @param {object} input.valuation { asOf, latestPrices, prices, rates }
 * @returns {{ ok, checks: Array<{ code, title, ok, expected, actual, differences }>, missing, comparablePortfolioIds, precision }}
 */
function reconcile({ mapping, baseline, actual, valuation }) {
  const { targets, accountOf, portfolioOf } = expectedOwnership(mapping, baseline);
  const checks = [];
  const check = (code, title, differences, expected, observed) => checks.push({ code, title, ok: !differences.length, expected, actual: observed, differences });

  // ── 逐笔 ──
  const originals = new Map(baseline.transactions.map(tx => [String(tx._id), tx]));
  const current = new Map(actual.transactions.map(tx => [String(tx._id), tx]));
  const shared = [...originals.keys()].filter(id => current.has(id));
  check('TRANSACTION_COVERAGE', '每笔旧流水恰好对应一次，没有遗漏或额外生成', [
    ...[...originals.keys()].filter(id => !current.has(id)).map(id => ({ id, problem: '缺失' })),
    ...[...current.keys()].filter(id => !originals.has(id)).map(id => ({ id, problem: '迁移前不存在' })),
    ...[...originals.keys()].filter(id => !accountOf.has(id)).map(id => ({ id, problem: '不在映射中' }))
  ], originals.size, current.size);
  check('TRANSACTION_CONTENT', '流水身份、经济字段、来源、备注、顺序与配对关系不变',
    shared.filter(id => economicContent(originals.get(id)) !== economicContent(current.get(id))).map(id => ({ id, problem: '内容不同' })), originals.size, shared.length);
  check('TRANSACTION_ACCOUNT', '流水归入映射指定的账户',
    shared.filter(id => idOf(current.get(id).sourceAccountId) !== accountOf.get(id))
      .map(id => ({ id, expected: accountOf.get(id) ?? null, actual: idOf(current.get(id).sourceAccountId) })), accountOf.size, shared.length);

  // 完整划转配对：两端互为对端账户；其余流水的对端字段不应变化（指向被合并账户的除外）
  const mergedInto = new Map(mapping.mappings.flatMap(item => item.target.mergedSourceAccountIds.map(id => [id, String(targets.get(item.mappingId))])));
  const transfers = baseline.transactions.filter(tx => isVisible(tx) && tx.transfer);
  const partnersOf = tx => baseline.transactions.filter(other => tx.pairGroupId && other.pairGroupId === tx.pairGroupId
    && idOf(other.source?.importBatchId) === idOf(tx.source?.importBatchId)
    && ['transfer_out', 'transfer_in'].includes(other.action) && String(other._id) !== String(tx._id));
  check('TRANSFER_COUNTERPART', '证券划转两端互为对端账户', transfers.flatMap(tx => {
    const id = String(tx._id);
    const partners = partnersOf(tx);
    const recorded = idOf(tx.transfer.counterpartSourceAccountId);
    const paired = partners.length === 1 && partners[0].action !== tx.action;
    const expected = paired ? accountOf.get(String(partners[0]._id)) : mergedInto.get(recorded) ?? recorded;
    const observed = idOf(current.get(id)?.transfer?.counterpartSourceAccountId);
    return observed === expected ? [] : [{ id, expected, actual: observed }];
  }), transfers.length, transfers.length);

  // ── 账户、组合、批次、暂存端 ──
  const actualAccounts = new Map(actual.sourceAccounts.map(doc => [String(doc._id), doc]));
  const accountProblems = [];
  const originalAccounts = new Map(baseline.sourceAccounts.map(doc => [String(doc._id), doc]));
  for (const item of mapping.mappings) {
    const id = String(targets.get(item.mappingId));
    const doc = actualAccounts.get(id);
    if (!doc) { accountProblems.push({ id, problem: '账户不存在' }); continue; }
    if (idOf(doc.portfolioId) !== item.targetPortfolioId) accountProblems.push({ id, problem: '归属不符', expected: item.targetPortfolioId, actual: idOf(doc.portfolioId) });
    if (item.target.action === 'create') {
      if (!doc.temporaryName || doc.alias || doc.broker || doc.accountKeyHash) accountProblems.push({ id, problem: '新建账户应为待补的临时记录' });
      continue;
    }
    const before = originalAccounts.get(id);
    const donors = item.target.mergedSourceAccountIds.map(key => originalAccounts.get(key));
    for (const key of new Set([...Object.keys(before), ...Object.keys(doc)])) {
      if (key === 'portfolioId' || digest({ v: before[key] ?? null }) === digest({ v: doc[key] ?? null })) continue;
      const inherited = !before[key] && donors.some(donor => donor[key] && donor[key] === doc[key]);
      if (!inherited) accountProblems.push({ id, problem: `资料 ${key} 与迁移前不同` });
    }
  }
  const names = new Map();
  for (const doc of actual.sourceAccounts.filter(item => item.temporaryName && !item.alias)) {
    if (names.has(displayName(doc))) accountProblems.push({ id: String(doc._id), problem: '临时名称重复' });
    names.set(displayName(doc), doc);
  }
  accountProblems.push(...[...actualAccounts.keys()].filter(id => !portfolioOf.has(id)).map(id => ({ id, problem: '不在映射中的账户' })));
  check('ACCOUNTS', '账户身份、资料与归属符合映射，没有重复或多余账户', accountProblems, portfolioOf.size, actualAccounts.size);

  const unchanged = (code, title, key, expectedDoc = doc => doc) => {
    const left = new Map(baseline[key].map(doc => [String(doc._id), digest(expectedDoc(doc))]));
    const right = new Map(actual[key].map(doc => [String(doc._id), digest(doc)]));
    check(code, title, [...new Set([...left.keys(), ...right.keys()])].filter(id => left.get(id) !== right.get(id)).map(id => ({ id, problem: '内容不同' })), left.size, right.size);
  };
  unchanged('PORTFOLIOS', '组合（含空组合）及其配置不变', 'portfolios');
  unchanged('IMPORT_BATCHES', '历史导入批次不变', 'importBatches');
  const legAccount = new Map(mapping.uncommitted.filter(item => item.kind === 'transfer_leg' && item.targetMappingId)
    .map(item => [item.id, targets.get(item.targetMappingId)]));
  unchanged('TRANSFER_LEGS', '待配对划转保持未入账，并归入对应账户', 'transferLegs',
    leg => (legAccount.has(String(leg._id)) ? { ...leg, sourceAccountId: legAccount.get(String(leg._id)) } : leg));

  // ── 现金、持仓、家庭总额、组合历史 ──
  const inputs = { ...valuation, portfolios: baseline.portfolios, today: valuation.asOf.toISOString().slice(0, 10) };
  const accountIds = new Set([...portfolioOf.keys(), ...actualAccounts.keys()]);
  const expectedLedgers = groupByAccount(baseline.transactions.filter(isVisible), accountIds, tx => accountOf.get(String(tx._id)));
  const actualLedgers = groupByAccount(actual.transactions.filter(isVisible), accountIds, tx => idOf(tx.sourceAccountId));
  const actualPortfolioOf = new Map([...actualAccounts].map(([id, doc]) => [id, idOf(doc.portfolioId)]));
  const expected = readingsOf(expectedLedgers, portfolioOf, inputs);
  const observed = readingsOf(actualLedgers, actualPortfolioOf, inputs);

  check('CASH', '各账户按币种的现金', compareTables(expected.cash, observed.cash, { balance: MONEY_TOLERANCE, settledBalance: MONEY_TOLERANCE, missing: null }), expected.cash.size, observed.cash.size);
  check('POSITIONS', '各账户按标的与币种的份额、成本与已实现盈亏',
    compareTables(expected.positions, observed.positions, { quantity: QUANTITY_TOLERANCE, remainingCost: MONEY_TOLERANCE, realizedPnl: MONEY_TOLERANCE }), expected.positions.size, observed.positions.size);
  check('LEDGER_ISSUES', '账本不成立的标的没有增减', compareTables(expected.issues, observed.issues, { code: null }), expected.issues.size, observed.issues.size);
  check('FAMILY_TOTAL', '家庭总额（固定行情与汇率）', compareTables(expected.familyTotals, observed.familyTotals, { amount: MONEY_TOLERANCE }),
    expected.familyTotals.get('CNY 合计').amount, observed.familyTotals.get('CNY 合计').amount);

  // 可比组合：预期取自旧口径（流水的原组合），不经过映射
  const comparable = comparablePortfolios(mapping);
  const history = { differences: [], expected: 0, actual: 0 };
  for (const portfolio of baseline.portfolios) {
    const id = String(portfolio._id);
    const members = [...actualPortfolioOf].filter(([, owner]) => owner === id).map(([accountId]) => accountId);
    const before = comparable.has(id)
      ? readingsOf(new Map([[id, baseline.transactions.filter(tx => isVisible(tx) && idOf(tx.portfolioId) === id)]]), new Map(), inputs).historyOf([id])
      : expected.historyOf([...portfolioOf].filter(([, owner]) => owner === id).map(([accountId]) => accountId));
    const after = observed.historyOf(members);
    history.expected += before.size;
    history.actual += after.size;
    history.differences.push(...compareTables(before, after, { remainingCost: MONEY_TOLERANCE, marketValue: MONEY_TOLERANCE }).map(item => ({ portfolioId: id, ...item })));
  }
  check('PORTFOLIO_HISTORY', '组合历史表现（按月；一对一组合以旧账本为预期，其余按最终成员账户）', history.differences, history.expected, history.actual);

  return {
    ok: checks.every(item => item.ok),
    checks,
    comparablePortfolioIds: [...comparable].sort(),
    changedPortfolioIds: baseline.portfolios.map(doc => String(doc._id)).filter(id => !comparable.has(id) && !mapping.emptyPortfolioIds.includes(id)),
    missing: expected.missing,
    issues: [...expected.issues].map(([key, value]) => ({ key, ...value })),
    familyTotals: [...observed.familyTotals].map(([currency, value]) => ({ currency, ...value })),
    cash: [...observed.cash].map(([key, value]) => ({ key, ...value })),
    positions: [...observed.positions].map(([key, value]) => ({ key, ...value })),
    precision: { money: MONEY_TOLERANCE, quantity: QUANTITY_TOLERANCE, historyInterval: HISTORY_INTERVAL },
    valuation: { asOf: valuation.asOf.toISOString(), rates: valuation.rates, latestPrices: valuation.latestPrices }
  };
}

module.exports = { reconcile };
