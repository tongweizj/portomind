// #123 / Spec #115 M2：迁移计划、差异定位、核对与回退计划的纯函数行为。映射由 #116 的核验真实生成，不手写。
// 冻结、写入、中断续跑与回退在真实 MongoDB 上的验证见 server/scripts/verify-ledger-migration.cjs。

const test = require('node:test');
const assert = require('node:assert/strict');
const { runAccountAudit } = require('@portomind/shared/services/accountAudit');
const { readSnapshot } = require('@portomind/shared/services/accountAudit/snapshot');
const { planMigration } = require('@portomind/shared/services/ledgerMigration/plan');
const { locateDrift } = require('@portomind/shared/services/ledgerMigration/drift');
const { reconcile } = require('@portomind/shared/services/ledgerMigration/reconcile');
const { planRollback } = require('@portomind/shared/services/ledgerMigration/rollbackPlan');
const { PROTECTED_COLLECTIONS } = require('@portomind/shared/services/ledgerMigration/boundary');
const { computeFamilySummary } = require('@portomind/shared/services/familySummary.service');
const fxRateService = require('@portomind/shared/services/fxRate.service');
const marketData = require('@portomind/shared/services/marketData.service');
const Portfolio = require('@portomind/shared/models/portfolio');
const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');
const { isProfilePending, displayName } = require('@portomind/shared/services/brokerageAccount.service');
const { P, A, T, B, L, portfolio, account, tx, world, fakeDb } = require('../helpers/auditWorld');

const source = { deployment: 'synthetic', dataVersion: 'test', snapshotLabel: 'snap-1', snapshotAt: '2025-06-01T00:00:00.000Z' };
const createdAt = new Date('2025-06-02T00:00:00Z');
const before = new Date('2025-01-01T00:00:00Z');
const later = new Date('2025-07-01T00:00:00Z');

async function audited(parts, decide) {
  const data = world(parts);
  let { mapping, decisionsTemplate } = await runAccountAudit({ db: fakeDb(data), source, now: createdAt });
  if (decide) {
    Object.assign(decisionsTemplate, { confirmedBy: 'synthetic-owner', confirmedAt: '2025-06-01T12:00:00Z' });
    decide(decisionsTemplate);
    ({ mapping } = await runAccountAudit({ db: fakeDb(data), source, now: createdAt, decisions: decisionsTemplate }));
  }
  const plan = planMigration({ mapping, data, createdAt });
  return { data, mapping, plan, migrated: migrate(data, plan) };
}

/** 把计划落到内存副本上，得到迁移后的五个集合。 */
function migrate(data, plan) {
  const next = Object.fromEntries(Object.entries(data).map(([key, docs]) => [key, new Map(docs.map(doc => [String(doc._id), doc]))]));
  for (const { collection, changes } of plan.steps) {
    for (const change of changes) {
      if (change.after) next[collection].set(change.id, change.after);
      else next[collection].delete(change.id);
    }
  }
  return Object.fromEntries(Object.entries(next).map(([key, docs]) => [key, structuredCloneDocs([...docs.values()])]));
}
const structuredCloneDocs = docs => docs.map(doc => ({ ...doc, ...(doc.transfer ? { transfer: { ...doc.transfer } } : {}) }));
const valuation = { asOf: later, latestPrices: { 'SYN.TO': 2 }, prices: [{ symbol: 'SYN.TO', price: 2, timestamp: before }], rates: { CAD: 5 } };
const check = (result, code) => result.checks.find(item => item.code === code);
const failed = result => result.checks.filter(item => !item.ok).map(item => item.code);
const accountOf = (docs, id) => String(docs.transactions.find(doc => doc._id === id).sourceAccountId);

// 组合 1：有来源 + 无来源；组合 2：全无来源；组合 3、4：同一实际账户（账户 2、3 合并）；组合 5：空；账户 4：无流水
const PARTS = {
  portfolios: [1, 2, 3, 4, 5].map(n => portfolio(n)),
  sourceAccounts: [account(1), { _id: A(2), broker: 'questrade', portfolioIds: [] }, account(3), account(4, { portfolioId: P(5) })],
  transactions: [
    tx(1, 1, 1), tx(2, 1, null, { notes: '手工备注', updatedAt: before }), tx(3, 2, null),
    tx(4, 3, 2), tx(5, 4, 3), tx(6, 4, 2),
    tx(7, 1, 1, { action: 'transfer_out', quantity: 1, pairGroupId: 'g1', source: { importBatchId: B(1) }, transfer: { direction: 'out', counterpartPortfolioId: P(4), counterpartSourceAccountId: A(3) } }),
    tx(8, 4, 3, { action: 'transfer_in', quantity: 1, carryCost: 1, carryCostCurrency: 'CAD', pairGroupId: 'g1', source: { importBatchId: B(1) }, transfer: { direction: 'in', counterpartPortfolioId: P(1) } })
  ],
  importBatches: [{ _id: B(1), portfolioId: P(1), sourceAccountId: A(1), status: 'committed' }],
  transferLegs: [{ _id: L(1), portfolioId: P(2), direction: 'out', symbol: 'SYN.TO', status: 'staged' }]
};
const merge = template => {
  const [exception] = template.exceptions;
  exception.accounts = [{
    key: 'one', action: 'reuse', sourceAccountId: A(2), mergeSourceAccountIds: [A(3)], targetPortfolioId: P(3),
    scopes: exception.context.scopes.map(({ scopeId }) => ({ scopeId }))
  }];
};

test('旧流水全部归入映射的账户并挂回原组合，只改归属字段；无流水账户、空组合与导入批次原样保留', async () => {
  const { data, plan, migrated } = await audited(PARTS, merge);
  assert.equal(accountOf(migrated, T(1)), A(1));
  assert.equal(accountOf(migrated, T(2)), A(1), '无来源流水随组合一并归入');
  assert.deepEqual(new Set([T(4), T(5), T(6), T(8)].map(id => accountOf(migrated, id))), new Set([A(2)]), '同一实际账户跨组合只保留一个');
  assert.equal(migrated.sourceAccounts.find(doc => doc._id === A(1)).portfolioId, P(1));
  assert.equal(migrated.sourceAccounts.find(doc => doc._id === A(2)).portfolioId, P(3));
  assert.deepEqual(migrated.portfolios, data.portfolios);
  assert.deepEqual(migrated.importBatches, data.importBatches);
  assert.deepEqual(migrated.sourceAccounts.find(doc => doc._id === A(4)), data.sourceAccounts[3]);
  const kept = { ...migrated.transactions.find(doc => doc._id === T(2)) };
  delete kept.sourceAccountId;
  assert.deepEqual(kept, data.transactions[1], '备注、原组合、更新时间都不变');
  assert.deepEqual(plan.correspondence.find(item => item.transactionId === T(6)), {
    transactionId: T(6), mappingId: plan.correspondence.find(item => item.transactionId === T(4)).mappingId,
    originalPortfolioId: P(4), originalSourceAccountId: A(2), targetAccountId: A(2)
  });
});

test('资料缺失的组合得到可编辑的待补账户，只有临时名称；同一映射重算得到相同身份与名称', async () => {
  const { data, mapping, plan, migrated } = await audited(PARTS, merge);
  const created = migrated.sourceAccounts.find(doc => String(doc._id) === accountOf(migrated, T(3)));
  assert.match(created.temporaryName, /^券商账户 \d{4}$/);
  assert.equal(created.alias, undefined);
  assert.equal(isProfilePending(created), true);
  assert.equal(String(created.portfolioId), P(2));
  assert.deepEqual(planMigration({ mapping, data, createdAt }), plan);
  assert.equal(String(migrated.transferLegs[0].sourceAccountId), String(created._id), '待配对划转归入目标账户');
  assert.equal(migrated.transferLegs[0].status, 'staged');
});

test('临时名称与现有账户重名时顺延，不产生两个同名账户', async () => {
  const first = await audited({ portfolios: [portfolio(1)], transactions: [tx(1, 1, null)] });
  const taken = displayName(first.plan.steps[0].changes[0].after);
  const again = await audited({ portfolios: [portfolio(1)], sourceAccounts: [account(9, { alias: taken })], transactions: [tx(1, 1, null)] });
  const name = displayName(again.plan.steps[0].changes[0].after);
  assert.notEqual(name, taken);
  assert.match(name, /^券商账户 \d{4}$/);
});

test('合并同一实际账户：目标承接缺失的标识与名称，被合并记录移除，划转对端随之更新', async () => {
  const { migrated } = await audited(PARTS, merge);
  const target = migrated.sourceAccounts.find(doc => doc._id === A(2));
  assert.equal(target.accountKeyHash, PARTS.sourceAccounts[2].accountKeyHash);
  assert.equal(target.accountKeyLast4, PARTS.sourceAccounts[2].accountKeyLast4);
  assert.equal(target.alias, '合成账户 3');
  assert.equal(migrated.sourceAccounts.some(doc => doc._id === A(3)), false);
  const leg = id => migrated.transactions.find(doc => doc._id === id).transfer;
  assert.equal(leg(T(7)).counterpartSourceAccountId, A(2));
  assert.equal(leg(T(8)).counterpartSourceAccountId, A(1));
  assert.equal(leg(T(7)).counterpartPortfolioId, P(4), '原组合保留');
});

test('核对：正确的迁移全部通过，预期取自原账本与映射', async () => {
  const { data, mapping, migrated } = await audited(PARTS, merge);
  const result = reconcile({ mapping, baseline: data, actual: migrated, valuation });
  assert.deepEqual(failed(result), []);
  // 手算：账户 1 买入 2 份、转出 1 份；家庭共 1 + 1 + (3 + 1) = 6 份 × 2 加元 × 汇率 5 = 60；
  // 6 笔早期手工买入没有现金金额，按 份额 × 价格 推算现金 −6 加元（划转无现金效果）：(12 − 6) × 5 = 30
  assert.deepEqual(result.issues, []);
  const own = result.positions.find(item => item.key === `${A(1)}|SYN.TO|CAD`);
  assert.equal(own.quantity, 1);
  assert.equal(result.familyTotals.find(item => item.currency === 'CNY 合计').amount, 30);
  assert.deepEqual(result.comparablePortfolioIds, [P(1), P(2)]);
  assert.deepEqual(result.changedPortfolioIds, [P(3), P(4)]);
});

test('核对能发现每一类错误迁移', async () => {
  const { data, mapping, migrated } = await audited(PARTS, merge);
  const broken = (change) => {
    const actual = Object.fromEntries(Object.entries(migrated).map(([key, docs]) => [key, structuredCloneDocs(docs)]));
    change(actual);
    return failed(reconcile({ mapping, baseline: data, actual, valuation }));
  };
  const edit = (id, fields) => actual => Object.assign(actual.transactions.find(doc => doc._id === id), fields);
  assert.deepEqual(broken(edit(T(1), { sourceAccountId: A(4) })).sort(), ['CASH', 'PORTFOLIO_HISTORY', 'POSITIONS', 'TRANSACTION_ACCOUNT'].sort());
  assert.deepEqual(broken(edit(T(2), { notes: '被改写' })), ['TRANSACTION_CONTENT']);
  assert.ok(broken(edit(T(3), { quantity: 9 })).includes('FAMILY_TOTAL'));
  assert.ok(broken(actual => actual.transactions.pop()).includes('TRANSACTION_COVERAGE'));
  assert.ok(broken(actual => actual.transactions.push(tx(50, 1, 1))).includes('TRANSACTION_COVERAGE'));
  assert.deepEqual(broken(actual => { actual.transactions.find(doc => doc._id === T(7)).transfer.counterpartSourceAccountId = A(3); }), ['TRANSFER_COUNTERPART']);
  assert.deepEqual(broken(actual => { actual.sourceAccounts.push(account(8)); }), ['ACCOUNTS']);
  assert.ok(broken(actual => { actual.sourceAccounts.find(doc => doc._id === A(1)).portfolioId = null; }).includes('ACCOUNTS'));
  assert.deepEqual(broken(actual => { actual.portfolios[4] = { ...actual.portfolios[4], targets: [] }; }), ['PORTFOLIOS']);
  assert.deepEqual(broken(actual => { actual.transferLegs[0] = { ...actual.transferLegs[0], status: 'committed' }; }), ['TRANSFER_LEGS']);
});

test('核对的家庭总额与家庭总览一致（持仓市值 + 现金，含负现金与缺现金金额）', async (t) => {
  const cash = (n, portfolioN, extra) => tx(n, portfolioN, null, { symbol: undefined, quantity: undefined, price: undefined, ...extra });
  const { data, mapping, migrated } = await audited({
    portfolios: [portfolio(1), portfolio(2)],
    transactions: [tx(1, 1, null), cash(2, 1, { action: 'cash_in', cashAmount: 10, cashCurrency: 'CAD' }), tx(3, 2, null, { price: 7 })]
  });
  const reads = docs => ({ sort: () => reads(docs), limit: () => reads(docs), lean: async () => docs });
  t.mock.method(Portfolio, 'find', () => reads(migrated.portfolios));
  t.mock.method(SourceAccount, 'find', () => reads(migrated.sourceAccounts));
  t.mock.method(Transaction, 'find', filter => reads(filter.sourceAccountId ? migrated.transactions : []));
  t.mock.method(RebalanceRecord, 'find', () => reads([]));
  t.mock.method(fxRateService, 'getLatestRates', async () => valuation.rates);
  t.mock.method(marketData, 'getLatestPriceDetails', async () => Object.fromEntries(
    Object.entries(valuation.latestPrices).map(([symbol, price]) => [symbol, price == null ? null : { price, stale: false }])));
  const agrees = async (changed) => {
    const result = reconcile({ mapping, baseline: data, actual: migrated, valuation });
    const shown = await computeFamilySummary({ now: later });
    assert.equal(result.familyTotals.find(item => item.currency === 'CNY 合计').amount, shown.totalCny, changed);
    return shown;
  };
  // 账户一：市值 2 + 现金 (10 − 1) = 11；账户二：市值 2 − 7 = −5；(11 − 5) × 5
  const shown = await agrees('含负现金');
  assert.equal(shown.totalCny, 30);
  assert.deepEqual(shown.negativeCash.map(item => item.amount), [-7]);

  const unknown = cash(4, 2, { action: 'interest' });
  data.transactions.push(unknown);
  migrated.transactions.push({ ...unknown, sourceAccountId: accountOf(migrated, T(3)) });
  assert.equal((await agrees('缺现金金额')).totalCny, 55);
});

test('缺价与缺汇率列为缺项，不按 0 计入家庭总额', async () => {
  const { data, mapping, migrated } = await audited({ portfolios: [portfolio(1)], transactions: [tx(1, 1, null)] });
  const result = reconcile({ mapping, baseline: data, actual: migrated, valuation: { ...valuation, latestPrices: { 'SYN.TO': null } } });
  assert.equal(result.ok, true);
  assert.deepEqual(result.missing.map(item => item.code), ['VALUE_MISSING']);
});

test('快照之后的新增、修改、删除逐类定位到记录或范围', async () => {
  const parts = { portfolios: [portfolio(1), portfolio(2)], sourceAccounts: [account(1)], transactions: [tx(1, 1, 1), tx(2, 1, 1), tx(3, 2, null)] };
  const { data, mapping } = await audited(parts);
  const driftOf = async changed => locateDrift(mapping, await readSnapshot(fakeDb({ ...data, ...changed })));
  assert.deepEqual(await driftOf({}), []);

  const [added] = await driftOf({ transactions: [...parts.transactions, tx(4, 2, null)] });
  assert.deepEqual([added.kind, added.ids], ['added', [T(4)]]);
  const [removed] = await driftOf({ transactions: parts.transactions.slice(1) });
  assert.deepEqual([removed.kind, removed.ids, removed.scopeIds], ['removed', [T(1)], [`scope:${P(1)}:${A(1)}`]]);
  const [modified] = await driftOf({ transactions: [tx(1, 1, 1), tx(2, 1, 1, { price: 3, updatedAt: later }), tx(3, 2, null)] });
  assert.deepEqual([modified.kind, modified.ids, modified.scopeIds], ['modified', [T(2)], [`scope:${P(1)}:${A(1)}`]]);
  const [untimed] = await driftOf({ transactions: [tx(1, 1, 1), tx(2, 1, 1, { price: 3 }), tx(3, 2, null)] });
  assert.deepEqual(untimed.ids, [T(1), T(2)], '没有更新时间时给出整个范围');

  assert.deepEqual((await driftOf({ portfolios: [portfolio(1, { name: '改名' }), portfolio(2)] })).map(item => [item.collection, item.kind, item.ids]), [['portfolios', 'modified', [P(1)]]]);
  assert.deepEqual((await driftOf({ portfolios: [portfolio(1, { targets: [{ symbol: 'X' }] }), portfolio(2)] })).map(item => [item.collection, item.ids]), [['portfolios', []]], '至少指出集合');
  assert.deepEqual((await driftOf({ sourceAccounts: [account(1), account(2)] })).map(item => [item.collection, item.kind, item.ids]), [['sourceaccounts', 'added', [A(2)]]]);
  assert.deepEqual((await driftOf({ transferLegs: [{ _id: L(1), status: 'staged', updatedAt: later }] })).map(item => [item.collection, item.ids]), [['transferlegs', [L(1)]]]);
});

const rollback = ({ data, mapping }, current, state = 'completed') => planRollback({ run: { mapping, startedAt: createdAt, state }, baseline: data, current });
const counts = writes => Object.fromEntries(Object.entries(writes).filter(([, list]) => list.length).map(([key, list]) => [key, list.length]));

test('回退：没有新改动时恢复为逐字相同的原账本', async () => {
  const context = await audited(PARTS, merge);
  const { newer, expected } = rollback(context, context.migrated);
  assert.deepEqual(newer, []);
  for (const [key, docs] of Object.entries(expected)) {
    assert.deepEqual([...docs.values()].sort((a, b) => (a._id < b._id ? -1 : 1)), context.data[key], key);
  }
});

test('回退：迁移做到一半时只撤销已做的部分，缺少的新账户不算改动', async () => {
  const context = await audited(PARTS, merge);
  const { newer, writes } = rollback(context, context.data, 'applying');
  assert.deepEqual(newer, []);
  assert.deepEqual(counts(writes), {});
});

test('回退：放行后的新增、修改、删除都列出并保留，只撤销迁移写入的归属', async () => {
  const context = await audited(PARTS, merge);
  const current = context.migrated;
  const created = accountOf(current, T(3));
  Object.assign(current.transactions.find(doc => doc._id === T(1)), { notes: '放行后补的备注' });
  current.transactions = current.transactions.filter(doc => doc._id !== T(4));
  current.transactions.push({ ...tx(60, null, null), sourceAccountId: created });
  Object.assign(current.sourceAccounts.find(doc => doc._id === A(4)), { alias: '放行后改名' });

  const { newer, expected } = rollback(context, current);
  assert.deepEqual(newer.map(item => [item.kind, item.id, item.fields]).sort(), [
    ['added', T(60), []], ['modified', A(4), ['alias']], ['modified', T(1), ['notes']], ['removed', T(4), []]
  ].sort());
  const edited = expected.transactions.get(T(1));
  assert.equal(edited.notes, '放行后补的备注');
  assert.equal(edited.sourceAccountId, A(1), '原本就有的来源账户');
  assert.equal(expected.transactions.has(T(4)), false, '用户删除的流水不复活');
  assert.equal(String(expected.transactions.get(T(60)).sourceAccountId), created);
  assert.ok(expected.sourceAccounts.has(created), '新流水所在的账户保留');
  assert.equal(expected.transactions.get(T(3)).sourceAccountId, undefined);
  assert.equal(expected.sourceAccounts.get(A(4)).alias, '放行后改名');
});

test('回退：补齐过资料的账户与放行后改过的归属不被覆盖；标识三项整体保留', async () => {
  const context = await audited(PARTS, merge);
  const created = accountOf(context.migrated, T(3));
  Object.assign(context.migrated.sourceAccounts.find(doc => String(doc._id) === created), { alias: '已确认', broker: 'other', accountKeyHash: 'f'.repeat(64) });
  Object.assign(context.migrated.sourceAccounts.find(doc => doc._id === A(1)), { portfolioId: P(5) });
  Object.assign(context.migrated.sourceAccounts.find(doc => doc._id === A(2)), { accountKeyHash: 'e'.repeat(64), accountKeyLast4: '1111' });
  const { newer, expected } = rollback(context, context.migrated);
  assert.equal(expected.sourceAccounts.get(created).alias, '已确认');
  assert.equal(expected.sourceAccounts.get(A(1)).portfolioId, P(5));
  const { broker, accountKeyHash, accountKeyLast4 } = expected.sourceAccounts.get(A(2));
  assert.deepEqual([broker, accountKeyHash, accountKeyLast4], ['questrade', 'e'.repeat(64), '1111']);
  assert.ok(expected.sourceAccounts.has(A(3)), '被合并的记录恢复');
  assert.deepEqual(newer.map(item => item.id).sort(), [A(1), A(2), created].sort());
});

test('回退会造成两个账户同一标识时，在写入之前拒绝', async () => {
  const context = await audited(PARTS, merge);
  const created = accountOf(context.migrated, T(3));
  Object.assign(context.migrated.sourceAccounts.find(doc => doc._id === A(2)), { accountKeyHash: 'e'.repeat(64) });
  Object.assign(context.migrated.sourceAccounts.find(doc => String(doc._id) === created), { broker: 'questrade', accountKeyHash: PARTS.sourceAccounts[2].accountKeyHash });
  assert.throws(() => rollback(context, context.migrated), { code: 'ROLLBACK_IDENTITY_CONFLICT' });
});

test('数据库级拦截覆盖全部挂了写入闸门的模型', () => {
  const names = ['alertEvent', 'importBatch', 'portfolio', 'rebalanceRecord', 'sourceAccount', 'transaction', 'transferLeg'];
  const guarded = names.map(name => require(`@portomind/shared/models/${name}`)).map(model => model.collection.collectionName);
  assert.deepEqual([...PROTECTED_COLLECTIONS].sort(), guarded.sort());
});
