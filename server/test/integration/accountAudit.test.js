// #116 / Spec #115 M1：迁移前只读核验。接缝：runAccountAudit（注入只读库）与映射文件校验函数。

const test = require('node:test');
const assert = require('node:assert/strict');
const { runAccountAudit } = require('@portomind/shared/services/accountAudit');
const { checkCoverage } = require('@portomind/shared/services/accountAudit/coverage');
const { parseAccountMapping, mappingBlockers } = require('@portomind/shared/services/accountAudit/mappingSchema');
const { COLLECTIONS } = require('@portomind/shared/services/accountAudit/snapshot');
const { P, A, T, B, L, portfolio, account, tx, world, fakeDb } = require('../helpers/auditWorld');

const source = { deployment: 'synthetic', dataVersion: 'test', snapshotLabel: 'snap-1', snapshotAt: '2025-06-01T00:00:00.000Z' };
const audit = (parts, options = {}) => runAccountAudit({
  db: fakeDb(world(parts)), source, now: new Date('2025-06-02T00:00:00Z'), ...options
});
const idsOf = items => items.flatMap(item => item.scopes.flatMap(scope => scope.transactionIds)).sort();

test('正常组合：无来源流水随已知来源账户一并映射，沿用原账户并挂回原组合', async () => {
  const { mapping } = await audit({
    portfolios: [portfolio(1)],
    sourceAccounts: [account(1, { portfolioIds: [P(1)] })],
    transactions: [tx(1, 1, 1), tx(2, 1, null), tx(3, 1, 1)]
  });
  assert.equal(mapping.exceptions.length, 0);
  assert.equal(mapping.mappings.length, 1);
  const [item] = mapping.mappings;
  assert.equal(item.target.action, 'reuse');
  assert.equal(item.target.sourceAccountId, A(1));
  assert.equal(item.targetPortfolioId, P(1));
  assert.equal(item.transactionCount, 3);
  assert.deepEqual(item.missingFields, []);
  assert.deepEqual(idsOf([item]), [T(1), T(2), T(3)]);
});

test('全无来源的组合：生成待创建账户并标明三项资料待补，重跑得到同一创建键与映射版本', async () => {
  const parts = { portfolios: [portfolio(1), portfolio(2)], transactions: [tx(1, 1, null)] };
  const first = (await audit(parts)).mapping;
  const second = (await audit(parts, { now: new Date('2025-07-01T00:00:00Z') })).mapping;
  const [item] = first.mappings;
  assert.equal(item.target.action, 'create');
  assert.equal(item.target.sourceAccountId, null);
  assert.deepEqual(item.missingFields, ['broker', 'accountNumber', 'alias']);
  assert.equal(item.identityBasis.kind, 'owner_statement');
  assert.equal(second.mappings[0].target.createKey, item.target.createKey);
  assert.equal(second.mappingVersion, first.mappingVersion);
  assert.deepEqual(first.emptyPortfolioIds, [P(2)]);
});

test('没有流水的来源账户进入映射：保留身份，归属留为未分配而不猜测', async () => {
  const { mapping } = await audit({
    portfolios: [portfolio(1)],
    sourceAccounts: [account(1, { portfolioIds: [P(1)], accountKeyHash: undefined })]
  });
  const [item] = mapping.mappings;
  assert.equal(item.target.sourceAccountId, A(1));
  assert.equal(item.transactionCount, 0);
  assert.equal(item.targetPortfolioId, null);
  assert.deepEqual(item.missingFields, ['accountNumber']);
});

test('已在新版设定归属的账户：没有流水时保留现有归属，资料待补口径与券商账户一致', async () => {
  const { mapping } = await audit({
    portfolios: [portfolio(1)],
    sourceAccounts: [account(1, { portfolioId: P(1), alias: undefined, temporaryName: '券商账户 0001' }), account(2, { portfolioId: null })]
  });
  assert.deepEqual(mapping.mappings.map(item => [item.targetPortfolioId, item.missingFields]), [[P(1), ['alias']], [null, []]]);
});

// ── 歧义一律成为例外 ──

const codes = item => [...new Set(item.reasons.map(reason => reason.code))].sort();

const ambiguous = [
  ['同一来源账户跨两个组合', {
    portfolios: [portfolio(1), portfolio(2)], sourceAccounts: [account(1)], transactions: [tx(1, 1, 1), tx(2, 2, 1), tx(3, 2, null)]
  }, ['SHARED_SOURCE_ACCOUNT']],
  ['组合内两个来源账户', {
    portfolios: [portfolio(1)], sourceAccounts: [account(1), account(2)], transactions: [tx(1, 1, 1), tx(2, 1, 2)]
  }, ['MULTIPLE_ACCOUNTS_IN_PORTFOLIO']],
  ['流水的组合已不存在', { portfolios: [portfolio(1)], transactions: [tx(1, 9, null)] }, ['ORPHAN_PORTFOLIO']],
  ['流水缺少组合', { portfolios: [portfolio(1)], transactions: [tx(1, null, null)] }, ['ORPHAN_PORTFOLIO']],
  ['流水的来源账户已不存在', { portfolios: [portfolio(1)], transactions: [tx(1, 1, 7)] }, ['ORPHAN_SOURCE_ACCOUNT']],
  ['账户标识重复', {
    portfolios: [portfolio(1), portfolio(2)],
    sourceAccounts: [account(1), account(2, { accountKeyHash: account(1).accountKeyHash, accountKeyLast4: '9001' })],
    transactions: [tx(1, 1, 1), tx(2, 2, 2)]
  }, ['DUPLICATE_ACCOUNT_IDENTITY']],
  ['末 4 位相同但其中一条缺标识', {
    portfolios: [portfolio(1), portfolio(2)],
    sourceAccounts: [account(1), account(2, { accountKeyHash: undefined, accountKeyLast4: '9001' })],
    transactions: [tx(1, 1, 1), tx(2, 2, 2)]
  }, ['POSSIBLE_DUPLICATE_ACCOUNT']],
  ['历史关联的账户不能证明拥有无来源流水', {
    portfolios: [portfolio(1)], sourceAccounts: [account(1, { portfolioIds: [P(1)] })], transactions: [tx(1, 1, null)]
  }, ['UNPROVEN_ACCOUNT_LINK']],
  ['账户当前归属与其流水的组合不同', {
    portfolios: [portfolio(1), portfolio(2)], sourceAccounts: [account(1, { portfolioId: P(2) })], transactions: [tx(1, 1, 1)]
  }, ['CURRENT_PORTFOLIO_CONFLICT']],
  ['组合的现有成员账户不能证明拥有无来源流水', {
    portfolios: [portfolio(1)], sourceAccounts: [account(1, { portfolioId: P(1) })], transactions: [tx(1, 1, null)]
  }, ['UNPROVEN_ACCOUNT_LINK']],
  ['报表格式与账户券商矛盾', {
    portfolios: [portfolio(1)], sourceAccounts: [account(1)], transactions: [tx(1, 1, 1, { source: { format: 'wealthsimple' } })]
  }, ['BROKER_EVIDENCE_CONFLICT']],
  ['流水与导入批次的来源账户不一致', {
    portfolios: [portfolio(1)],
    sourceAccounts: [account(1), account(2)],
    importBatches: [{ _id: B(1), portfolioId: P(1), sourceAccountId: A(2), status: 'committed' }],
    transactions: [tx(1, 1, 1, { source: { importBatchId: B(1) } })]
  }, ['SOURCE_EVIDENCE_CONFLICT']],
  ['划转两端落在同一账户', {
    portfolios: [portfolio(1)],
    sourceAccounts: [account(1)],
    transactions: [tx(1, 1, 1, { action: 'transfer_out', pairGroupId: 'g' }), tx(2, 1, 1, { action: 'transfer_in', pairGroupId: 'g' })]
  }, ['SELF_TRANSFER']]
];

for (const [name, parts, expected] of ambiguous) {
  test(`例外：${name}`, async () => {
    const { mapping } = await audit(parts);
    assert.equal(mapping.exceptions.length, 1);
    assert.deepEqual(codes(mapping.exceptions[0]), expected);
    assert.equal(mapping.exceptions[0].transactionCount, parts.transactions.length);
    assert.equal(mapping.mappings.some(item => item.transactionCount > 0), false);
  });
}

test('可证明不同的账户不因别名或末 4 位相似而成为例外', async () => {
  const { mapping } = await audit({
    portfolios: [portfolio(1), portfolio(2)],
    sourceAccounts: [account(1, { alias: 'TFSA', accountKeyLast4: '1111' }), account(2, { alias: 'tfsa', accountKeyLast4: '1111' })],
    transactions: [tx(1, 1, 1), tx(2, 2, 2)]
  });
  assert.equal(mapping.exceptions.length, 0);
  assert.equal(mapping.mappings.length, 2);
});

test('覆盖核对：映射与例外合起来恰好是全部已入账流水，pending 残留另列', async () => {
  const { mapping } = await audit({
    portfolios: [portfolio(1), portfolio(2), portfolio(3)],
    sourceAccounts: [account(1)],
    transactions: [tx(1, 1, null), tx(2, 2, 1), tx(3, 3, 1), tx(4, 1, null, { status: 'pending' }), tx(5, 1, null, { status: 'committed' })]
  });
  assert.deepEqual(idsOf([...mapping.mappings, ...mapping.exceptions]), [T(1), T(2), T(3), T(5)]);
  assert.deepEqual([mapping.coverage.committedCount, mapping.coverage.mappedCount, mapping.coverage.exceptionCount, mapping.coverage.ok], [4, 2, 2, true]);
  assert.deepEqual(mapping.uncommitted.map(item => [item.id, item.treatment]), [[T(4), 'settle_before_cutover']]);
});

test('覆盖核对能发现遗漏、重复与多余；数据库计数不符时不产出映射', async () => {
  const part = ids => ({ scopes: [{ transactionIds: ids }] });
  const result = checkCoverage({ committedIds: ['a', 'b', 'c'], databaseCount: 3, mappings: [part(['a', 'b'])], exceptions: [part(['b', 'x'])] });
  assert.deepEqual([result.missingIds, result.duplicatedIds, result.unexpectedIds, result.ok], [['c'], ['b'], ['x'], false]);

  const parts = world({ portfolios: [portfolio(1)], transactions: [tx(1, 1, null)] });
  await assert.rejects(audit(null, { db: fakeDb(parts, { countOffset: 1 }) }), { code: 'INVALID_MAPPING' });
});

// ── 未入账记录与数据问题 ──

test('待配对暂存端随目标账户延续，进行中批次须先收尾，回滚批次重新预览', async () => {
  const { mapping } = await audit({
    portfolios: [portfolio(1), portfolio(2)],
    sourceAccounts: [account(1)],
    transactions: [tx(1, 1, 1)],
    importBatches: [
      { _id: B(1), portfolioId: P(1), status: 'committing' },
      { _id: B(2), portfolioId: P(1), status: 'rolled_back' },
      { _id: B(3), portfolioId: P(1), status: 'committed' }
    ],
    transferLegs: [
      { _id: L(1), portfolioId: P(1), sourceAccountId: A(1), status: 'staged' },
      { _id: L(2), portfolioId: P(2), status: 'staged' },
      { _id: L(3), portfolioId: P(1), sourceAccountId: A(1), status: 'committed' }
    ]
  });
  const byId = Object.fromEntries(mapping.uncommitted.map(item => [item.id, item]));
  assert.deepEqual(Object.keys(byId).sort(), [B(1), B(2), L(1), L(2)]);
  assert.equal(byId[B(1)].treatment, 'settle_before_cutover');
  assert.equal(byId[B(2)].treatment, 'preview_again');
  assert.equal(byId[L(1)].treatment, 'continue_after_cutover');
  assert.equal(byId[L(1)].targetMappingId, mapping.mappings[0].mappingId);
  assert.equal(byId[L(2)].treatment, 'decide_before_cutover');
});

test('残缺配对与重复成交编号列为待确认，批次孤立引用仅作记录，且都不改变覆盖', async () => {
  const { mapping } = await audit({
    portfolios: [portfolio(1), portfolio(2)],
    sourceAccounts: [account(1), account(2)],
    transactions: [
      tx(1, 1, 1, { action: 'transfer_out', pairGroupId: 'g1' }),
      tx(2, 1, 1, { action: 'fx', symbol: undefined, pairGroupId: 'g2', cashAmount: -1 }),
      tx(3, 1, 1, { action: 'fx', symbol: undefined, currency: 'USD', pairGroupId: 'g2', cashAmount: 1 }),
      tx(4, 2, 2, { source: { externalId: 'N-1', importBatchId: B(9) } }),
      tx(5, 2, 2, { source: { externalId: 'N-1' } })
    ]
  });
  const found = mapping.findings.map(item => `${item.code}:${item.status}:${item.recordIds.join()}`).sort();
  assert.deepEqual(found, [
    `DUPLICATE_EXTERNAL_ID:needs_confirmation:${T(4)},${T(5)}`,
    `INCOMPLETE_PAIR:needs_confirmation:${T(1)}`,
    `ORPHAN_REFERENCE:informational:${T(4)}`
  ]);
  assert.equal(mapping.summary.pairs.fxComplete, 1);
  assert.equal(mapping.coverage.mappedCount, 5);
});

// ── 用户确认 ──

const shared = {
  portfolios: [portfolio(1), portfolio(2)], sourceAccounts: [account(1)], transactions: [tx(1, 1, 1), tx(2, 2, 1), tx(3, 2, null)]
};
const decide = (overrides = {}) => ({
  kind: 'portomind.account-mapping-decisions',
  schemaVersion: 1,
  confirmedBy: 'owner',
  confirmedAt: '2025-06-03T00:00:00.000Z',
  flags: [],
  exceptions: [],
  findings: [],
  ...overrides
});
const mergeAll = exception => decide({
  exceptions: [{
    exceptionId: exception.exceptionId,
    accounts: [{
      key: 'one', action: 'reuse', sourceAccountId: A(1), targetPortfolioId: null, scopes: exception.scopes.map(({ scopeId }) => ({ scopeId }))
    }],
    note: '同一账户'
  }]
});

test('确认跨组合为同一账户：保留一个账户承接全部原流水，例外转为已确认映射', async () => {
  const [exception] = (await audit(shared)).mapping.exceptions;
  const { mapping } = await audit(shared, { decisions: mergeAll(exception) });
  assert.equal(mapping.exceptions.length, 0);
  assert.equal(mapping.mappings.length, 1);
  assert.equal(mapping.mappings[0].targetPortfolioId, null);
  assert.equal(mapping.mappings[0].confirmation.confirmedBy, 'owner');
  assert.deepEqual(idsOf(mapping.mappings), [T(1), T(2), T(3)]);
});

test('同一例外可按流水拆到两个账户；漏分、重复分或越界的决议被拒绝', async () => {
  const [exception] = (await audit(shared)).mapping.exceptions;
  const entry = accounts => decide({ exceptions: [{ exceptionId: exception.exceptionId, accounts, note: null }] });
  const reuse = scopes => ({ key: 'a', action: 'reuse', sourceAccountId: A(1), targetPortfolioId: P(1), scopes });
  const create = scopes => ({ key: 'b', action: 'create', targetPortfolioId: P(2), scopes });
  const sourced = [{ scopeId: `scope:${P(1)}:${A(1)}` }, { scopeId: `scope:${P(2)}:${A(1)}` }];
  const unsourced = { scopeId: `scope:${P(2)}:none`, transactionIds: [T(3)] };

  const { mapping } = await audit(shared, { decisions: entry([reuse(sourced), create([unsourced])]) });
  assert.deepEqual(mapping.mappings.map(item => [item.target.action, item.transactionCount]), [['reuse', 2], ['create', 1]]);

  const invalid = {
    漏分流水: [reuse(sourced)],
    重复分配: [reuse([...sourced, unsourced]), create([unsourced])],
    来源账户未说明: [create([...sourced, unsourced])],
    目标组合不存在: [{ ...reuse([...sourced, unsourced]), targetPortfolioId: P(8) }]
  };
  for (const [name, accounts] of Object.entries(invalid)) {
    await assert.rejects(audit(shared, { decisions: entry(accounts) }), { code: 'INVALID_DECISIONS' }, name);
  }
});

test('例外涉及的流水变化后旧决议失效：例外重新待确认并报告失效编号', async () => {
  const [exception] = (await audit(shared)).mapping.exceptions;
  const { mapping } = await audit({ ...shared, transactions: [...shared.transactions, tx(4, 2, 1)] }, { decisions: mergeAll(exception) });
  assert.equal(mapping.exceptions.length, 1);
  assert.deepEqual(mapping.decisions.staleExceptionIds, [exception.exceptionId]);
});

test('数据看不出的归属问题可由用户标记：被标记的组合一并转为例外', async () => {
  const parts = { portfolios: [portfolio(1), portfolio(2)], transactions: [tx(1, 1, null), tx(2, 2, null)] };
  const { mapping } = await audit(parts, { decisions: decide({ flags: [{ portfolioIds: [P(1), P(2)], sourceAccountIds: [], note: '实为同一账户' }] }) });
  assert.equal(mapping.mappings.length, 0);
  assert.deepEqual(codes(mapping.exceptions[0]), ['USER_FLAGGED']);
});

// ── schema 与快照一致性 ──

test('映射 schema：JSON 往返后可读取；篡改、未知字段与未知版本被拒绝；未决事项构成迁移阻塞', async () => {
  const { mapping } = await audit(shared);
  const copy = () => JSON.parse(JSON.stringify(mapping));
  assert.deepEqual(parseAccountMapping(copy()), mapping);
  assert.deepEqual(mappingBlockers(mapping).map(item => item.type), ['exception']);

  const edits = [
    doc => { doc.schemaVersion = 2; },
    doc => { doc.extra = 1; },
    doc => { doc.exceptions[0].scopes[0].transactionIds.pop(); },
    doc => { doc.exceptions[0].scopes[0].transactionIds[0] = doc.exceptions[0].scopes[1].transactionIds[0]; },
    doc => { doc.exceptions = []; },
    doc => { delete doc.coverage; }
  ];
  for (const edit of edits) {
    const doc = copy();
    edit(doc);
    assert.throws(() => parseAccountMapping(doc), { code: 'INVALID_MAPPING' });
  }
});

test('核验期间数据变化或目标集合缺失时中止，不产出映射', async () => {
  const data = world({ portfolios: [portfolio(1)], transactions: [tx(1, 1, null)] });
  const missing = fakeDb(data, { absent: ['transactions'] });
  await assert.rejects(audit(null, { db: missing }), { code: 'TARGET_DATA_MISSING' });
  let reads = 0;
  const changing = fakeDb(data, {
    onFind: name => {
      if (name !== 'transactions') return;
      reads += 1;
      if (reads === 2) data.transactions = [tx(1, 1, null, { quantity: 2 })];
    }
  });
  await assert.rejects(audit(null, { db: changing }), { code: 'SNAPSHOT_CHANGED' });
});

test('读取的集合名与模型一致', () => {
  const models = { portfolios: 'portfolio', sourceAccounts: 'sourceAccount', transactions: 'transaction', importBatches: 'importBatch', transferLegs: 'transferLeg' };
  for (const [key, file] of Object.entries(models)) {
    assert.equal(COLLECTIONS[key], require(`@portomind/shared/models/${file}`).collection.name);
  }
});
