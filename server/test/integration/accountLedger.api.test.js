// server/test/integration/accountLedger.api.test.js
//
// TASK-118（#118，Spec #115 AC-02 / R2）：券商账户账本——账户流水、手工录入、持仓与现金。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 内存替身。全部为合成数据。
// 互斥与并发在真实 MongoDB 上的行为见 server/scripts/verify-account-ledger.cjs。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-account-ledger-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const { shortLockWait } = require('../helpers/lockWait');
const marketData = require('@portomind/shared/services/marketData.service');

const PORTFOLIO = '64b000000000000000000e11';
const ASSIGNED = '64b000000000000000000e21';
const UNASSIGNED = '64b000000000000000000e22';
const PENDING_PROFILE = '64b000000000000000000e23';
const MISSING = '64b000000000000000000eff';

let server;
let baseUrl;

test.before(async () => {
  installAdminSession();
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  uninstallSessionStub();
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
});

async function call(method, pathname, body) {
  const headers = { cookie: authHeaders().cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${pathname}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

function freshWorld(t, extra = {}, prices = { 'VTI.US': 120 }) {
  const world = installImportWorld(t, {
    portfolios: [{ _id: PORTFOLIO, name: '合成组合', currency: 'USD' }],
    assets: [
      { _id: '64b000000000000000000e31', symbol: 'VTI.US', type: 'etf', market: 'US', currency: 'USD', active: true },
      { _id: '64b000000000000000000e32', symbol: 'XEQ.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true },
      { _id: '64b000000000000000000e33', symbol: '600000.SH', type: 'stock', market: 'CN-SH', currency: 'CNY', active: true }
    ],
    sourceAccounts: [
      { _id: ASSIGNED, broker: 'questrade', accountKeyHash: 'hash-a', alias: '合成账户 甲', portfolioId: PORTFOLIO },
      { _id: UNASSIGNED, broker: 'wealthsimple', accountKeyHash: 'hash-b', alias: '合成账户 乙', portfolioId: null },
      { _id: PENDING_PROFILE, temporaryName: '券商账户 4827', portfolioId: PORTFOLIO }
    ],
    ...extra
  });
  t.mock.method(marketData, 'getLatestPriceDetails', async symbols =>
    Object.fromEntries(symbols.map(symbol => [symbol, prices[symbol] ? { price: prices[symbol], stale: false } : null])));
  return world;
}

const ledger = (id, txId) => `/api/source-accounts/${id}/transactions${txId ? `/${txId}` : ''}`;
const BUY = { symbol: 'VTI.US', action: 'buy', quantity: 10, price: 100, fee: 5, date: '2026-01-05' };

async function record(accountId, input = {}) {
  const response = await call('POST', ledger(accountId), { ...BUY, ...input });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.data;
}

async function read(accountId, resource) {
  const response = await call('GET', `/api/source-accounts/${accountId}/${resource}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

for (const [label, accountId] of [['已归属组合', ASSIGNED], ['未分配', UNASSIGNED], ['资料待补', PENDING_PROFILE]]) {
  test(`${label}的账户：录入、编辑、删除后从该账户回读流水、持仓与原币现金`, async (t) => {
    freshWorld(t);
    const bought = await record(accountId);
    assert.equal(bought.sourceAccountId, accountId);
    await record(accountId, { action: 'sell', quantity: 4, price: 130, fee: 1, date: '2026-01-06' });

    const listed = await call('GET', ledger(accountId));
    assert.equal(listed.status, 200);
    assert.equal(listed.body.pagination.total, 2);
    assert.ok(listed.body.data.every(tx => tx.sourceAccountId === accountId));

    const held = (await read(accountId, 'positions')).positions;
    assert.equal(held.length, 1);
    // 成本 1005，均价 100.5；卖 4：盈亏 (130 − 100.5) × 4 − 1 = 117
    assert.deepEqual(
      [held[0].quantity, held[0].remainingCost, held[0].realizedPnl, held[0].marketValue],
      [6, 603, 117, 720]
    );
    const [usd] = (await read(accountId, 'cash')).currencies;
    assert.deepEqual([usd.currency, usd.balance], ['USD', -486]);

    const edited = await call('PUT', ledger(accountId, bought._id), { quantity: 8 });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal((await read(accountId, 'positions')).positions[0].quantity, 4);

    const sellId = listed.body.data.find(tx => tx.action === 'sell')._id;
    const removed = await call('DELETE', ledger(accountId, sellId));
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.deepEqual(removed.body.data.deletedIds, [sellId]);
    assert.equal((await read(accountId, 'positions')).positions[0].quantity, 8);
  });
}

// ── 写入目标只由路由决定 ──

test('请求体带其他账户或组合标识 → 400 拒绝，两个账户的账本都不变', async (t) => {
  const world = freshWorld(t);
  const own = await record(ASSIGNED);
  const before = structuredClone(world.transactions);
  const attempts = [
    ['POST', ledger(ASSIGNED), { ...BUY, sourceAccountId: UNASSIGNED }, 'SOURCE_ACCOUNT_MISMATCH'],
    ['POST', ledger(ASSIGNED), { ...BUY, portfolioId: PORTFOLIO }, 'PORTFOLIO_ID_IMMUTABLE'],
    ['PUT', ledger(ASSIGNED, own._id), { quantity: 1, sourceAccountId: UNASSIGNED }, 'SOURCE_ACCOUNT_MISMATCH'],
    ['PUT', ledger(ASSIGNED, own._id), { quantity: 1, portfolioId: PORTFOLIO }, 'PORTFOLIO_ID_IMMUTABLE'],
    ['DELETE', ledger(ASSIGNED, own._id), { sourceAccountId: UNASSIGNED }, 'SOURCE_ACCOUNT_MISMATCH']
  ];
  for (const [method, pathname, body, code] of attempts) {
    const response = await call(method, pathname, body);
    assert.equal(response.status, 400, `${method} ${JSON.stringify(response.body)}`);
    assert.equal(response.body.code, code);
  }
  assert.deepEqual(world.transactions, before);
  // 与当前账户一致的标识放行
  assert.equal((await call('PUT', ledger(ASSIGNED, own._id), { quantity: 9, sourceAccountId: ASSIGNED })).status, 200);
});

test('经其他账户的路由读取、修改、删除流水 → 404，原账户流水不受影响', async (t) => {
  const world = freshWorld(t);
  const own = await record(ASSIGNED);
  const before = structuredClone(world.transactions);
  for (const [method, body] of [['GET'], ['PUT', { quantity: 1 }], ['DELETE']]) {
    const response = await call(method, ledger(UNASSIGNED, own._id), body);
    assert.equal(response.status, 404, method);
    assert.equal(response.body.code, 'TRANSACTION_NOT_FOUND');
  }
  assert.deepEqual(world.transactions, before);
  assert.equal((await call('GET', ledger(ASSIGNED, own._id))).body.data.quantity, 10);
});

test('不存在或非法的账户、流水 id：404 / 400，不写入', async (t) => {
  const world = freshWorld(t);
  for (const suffix of ['transactions', 'positions', 'cash']) {
    assert.equal((await call('GET', `/api/source-accounts/${MISSING}/${suffix}`)).body.code, 'SOURCE_ACCOUNT_NOT_FOUND');
    assert.equal((await call('GET', `/api/source-accounts/nope/${suffix}`)).status, 400);
  }
  assert.equal((await call('POST', ledger(MISSING), BUY)).body.code, 'SOURCE_ACCOUNT_NOT_FOUND');
  assert.equal((await call('PUT', ledger(ASSIGNED, 'nope'), { quantity: 1 })).status, 400);
  assert.equal(world.transactions.length, 0);
});

test('切换后旧组合写入口停写：410 且账本不变，读取仍可用', async (t) => {
  const world = freshWorld(t);
  const own = await record(ASSIGNED);
  const before = structuredClone(world.transactions);
  const attempts = [
    ['POST', '/api/transactions', { ...BUY, portfolioId: PORTFOLIO }],
    ['PUT', `/api/transactions/${own._id}`, { quantity: 1 }],
    ['DELETE', `/api/transactions/${own._id}`]
  ];
  for (const [method, pathname, body] of attempts) {
    const response = await call(method, pathname, body);
    assert.equal(response.status, 410, method);
    assert.equal(response.body.code, 'PORTFOLIO_WRITE_RETIRED');
    assert.match(response.body.message, /券商账户/);
  }
  assert.deepEqual(world.transactions, before);
  assert.equal((await call('GET', `/api/transactions/${own._id}`)).status, 200);
});

// ── 账户级可售份额与重放 ──

test('同一标的在两个账户都有头寸：可售份额按账户核对，一户卖超不能动用另一户', async (t) => {
  const world = freshWorld(t);
  await record(ASSIGNED, { quantity: 10 });
  await record(UNASSIGNED, { quantity: 3, price: 200, fee: 0 });

  const oversold = await call('POST', ledger(UNASSIGNED), { ...BUY, action: 'sell', quantity: 4, date: '2026-02-01' });
  assert.equal(oversold.status, 400);
  assert.equal(oversold.body.code, 'INSUFFICIENT_POSITION');
  assert.equal(oversold.body.message, '可用持仓不足：2026-02-01 卖出 VTI.US 4 份，当时可用 3 份');
  assert.equal(world.transactions.length, 2);

  await record(UNASSIGNED, { action: 'sell', quantity: 3, price: 210, fee: 0, date: '2026-02-01' });
  const closed = await read(UNASSIGNED, 'positions');
  assert.deepEqual(closed.positions, []);
  assert.equal(closed.totals[0].realizedPnl, 30, '清仓标的的已实现盈亏仍计入');
  assert.equal((await read(ASSIGNED, 'positions')).positions[0].remainingCost, 1005);
});

test('手工录入的校验错误为中文，错误码与状态码不变', async (t) => {
  freshWorld(t);
  for (const [input, status, code] of [
    [{ quantity: 0 }, 400, 'INVALID_QUANTITY'],
    [{ price: -1 }, 400, 'INVALID_PRICE'],
    [{ fee: -1 }, 400, 'INVALID_FEE'],
    [{ date: 'x' }, 400, 'INVALID_DATE'],
    [{ action: 'x' }, 400, 'INVALID_ACTION'],
    [{ symbol: 'NOPE.US' }, 404, 'ASSET_NOT_FOUND']
  ]) {
    const response = await call('POST', ledger(UNASSIGNED), { ...BUY, ...input });
    assert.deepEqual([response.status, response.body.code], [status, code]);
    assert.match(response.body.message, /[\u4e00-\u9fff]/, code);
  }
});

test('编辑或删除使后续卖出超卖 → 400，账本不变；编辑换标的时新旧标的都校验', async (t) => {
  const world = freshWorld(t);
  const bought = await record(ASSIGNED);
  await record(ASSIGNED, { action: 'sell', quantity: 6, date: '2026-01-06' });
  const before = structuredClone(world.transactions);
  for (const [method, body] of [
    ['PUT', { quantity: 5 }], ['PUT', { symbol: 'XEQ.TO' }], ['PUT', { date: '2026-01-07' }], ['DELETE']
  ]) {
    const response = await call(method, ledger(ASSIGNED, bought._id), body);
    assert.equal(response.status, 400, `${method} ${JSON.stringify(body)}`);
    assert.equal(response.body.code, 'INSUFFICIENT_POSITION');
  }
  assert.deepEqual(world.transactions, before);
});

test('某标的账本无法重放时：持仓列出问题标的与原因，其他标的照常', async (t) => {
  freshWorld(t, {
    transactions: [
      { _id: '64b000000000000000000e41', sourceAccountId: ASSIGNED, symbol: 'XEQ.TO', assetType: 'etf', market: 'CA', currency: 'CAD', action: 'sell', quantity: 1, price: 30, fee: 0, date: new Date('2026-01-05') },
      { _id: '64b000000000000000000e42', sourceAccountId: ASSIGNED, symbol: 'VTI.US', assetType: 'etf', market: 'US', currency: 'USD', action: 'buy', quantity: 2, price: 100, fee: 0, date: new Date('2026-01-05') }
    ]
  });
  const view = await read(ASSIGNED, 'positions');
  assert.deepEqual(view.positions.map(item => item.symbol), ['VTI.US']);
  assert.deepEqual(view.issues.map(item => [item.symbol, item.code]), [['XEQ.TO', 'INSUFFICIENT_POSITION']]);
  assert.equal(view.totals.find(item => item.currency === 'CAD').realizedPnl, null, '不完整的币种不给出合计');
});

test('缺最新价：市值与未实现盈亏为 null，不按 0 计', async (t) => {
  freshWorld(t, {}, {});
  await record(ASSIGNED);
  const view = await read(ASSIGNED, 'positions');
  assert.equal(view.positions[0].marketValue, null);
  assert.equal(view.totals[0].marketValue, null);
  assert.equal(view.totals[0].unrealizedPct, null);
  assert.equal(view.totals[0].remainingCost, 1005);
});

// ── 迁移后形态的旧流水 ──

const LEGACY_MANUAL = '64b000000000000000000e51';
const LEGACY_IMPORT = '64b000000000000000000e52';
const BATCH = '64b000000000000000000e61';

function migratedRows(accountId) {
  const vti = { symbol: 'VTI.US', assetType: 'etf', market: 'US', currency: 'USD' };
  return [
    { _id: LEGACY_MANUAL, portfolioId: PORTFOLIO, sourceAccountId: accountId, ...vti, action: 'buy', quantity: 2, price: 100, fee: 0, date: new Date('2026-01-02') },
    {
      _id: LEGACY_IMPORT, portfolioId: PORTFOLIO, sourceAccountId: accountId, ...vti, action: 'buy', quantity: 1, price: 90, fee: 1, grossAmount: 90,
      date: new Date('2026-01-05'), dateKind: 'date', settlementDate: new Date('2026-01-06'), settlementStatus: 'known',
      cashAmount: -91.01, cashCurrency: 'USD', cashAmountSource: 'broker', feeSource: 'broker', orderRank: 1, sequence: 1,
      source: { kind: 'import', format: 'standard', fileName: 'synthetic.csv', rowNumber: 2, rowNumberKind: 'file', externalId: 'X-1', importBatchId: BATCH, rawHash: 'h' }
    },
    {
      _id: '64b000000000000000000e53', portfolioId: PORTFOLIO, sourceAccountId: accountId, currency: 'USD', action: 'interest',
      date: new Date('2026-01-09'), dateKind: 'date', cashAmount: 3, cashCurrency: 'USD', cashAmountSource: 'broker',
      source: { kind: 'import', importBatchId: BATCH }
    }
  ];
}

test('迁移后形态：资料待补账户同时回读旧手工、旧导入与新录入流水，持仓与现金一致', async (t) => {
  freshWorld(t, { transactions: migratedRows(PENDING_PROFILE) });
  await record(PENDING_PROFILE, { action: 'sell', quantity: 1, price: 120, fee: 0, date: '2026-01-08' });

  const listed = await call('GET', ledger(PENDING_PROFILE));
  assert.equal(listed.body.pagination.total, 4);
  assert.deepEqual(listed.body.data.map(tx => tx.source?.kind || 'manual').sort(), ['import', 'import', 'manual', 'manual']);
  const imported = listed.body.data.find(tx => tx._id === LEGACY_IMPORT);
  assert.equal(imported.source.externalId, 'X-1');

  const [held] = (await read(PENDING_PROFILE, 'positions')).positions;
  // 成本 200 + 91 = 291，均价 97；卖 1 → 盈亏 23，剩 2 份成本 194
  assert.deepEqual([held.quantity, held.remainingCost, held.realizedPnl], [2, 194, 23]);

  const [usd] = (await read(PENDING_PROFILE, 'cash')).currencies;
  // −200（推算）−91.01（券商）+3（券商）+120（推算）
  assert.equal(usd.balance, -168.01);
  assert.equal(usd.derivedCount, 2);
  assert.equal(usd.settledBalance, -88.01, '只含结算日已到的部分');
  assert.deepEqual(usd.missing.map(item => [item.code, item.count]), [['SETTLEMENT_UNKNOWN', 2]]);
});

test('编辑旧导入流水：保留来源、顺序与原组合；经济字段变化后现金按新值推算，改日期则结算日作废', async (t) => {
  const world = freshWorld(t, { transactions: migratedRows(ASSIGNED) });
  const stored = () => world.transactions.find(tx => tx._id === LEGACY_IMPORT);

  assert.equal((await call('PUT', ledger(ASSIGNED, LEGACY_IMPORT), { notes: '手工备注' })).status, 200);
  assert.equal(stored().cashAmount, -91.01, '只改备注不动券商现金额');
  assert.equal(stored().notes, '手工备注');

  assert.equal((await call('PUT', ledger(ASSIGNED, LEGACY_IMPORT), { quantity: 2 })).status, 200);
  assert.deepEqual([stored().cashAmount, stored().cashAmountSource, stored().grossAmount], [-181, 'derived', 180]);
  assert.deepEqual([stored().source.externalId, stored().orderRank, stored().portfolioId], ['X-1', 1, PORTFOLIO]);
  assert.equal(stored().settlementStatus, 'known');

  assert.equal((await call('PUT', ledger(ASSIGNED, LEGACY_IMPORT), { date: '2026-01-07' })).status, 200);
  assert.deepEqual([stored().settlementDate, stored().settlementStatus, stored().orderRank], [undefined, 'unknown', undefined]);
});

// ── 现金 ──

test('现金：各币种分开，缺现金金额的流水使该币种余额为 null 并列出缺项', async (t) => {
  freshWorld(t, {
    transactions: [{
      _id: '64b000000000000000000e71', sourceAccountId: ASSIGNED, currency: 'CAD', action: 'interest', date: new Date('2026-01-09'), dateKind: 'date'
    }]
  });
  await record(ASSIGNED, { action: 'div_cash', quantity: 10, price: 0.5, fee: 0 });
  const view = await read(ASSIGNED, 'cash');
  const byCurrency = Object.fromEntries(view.currencies.map(item => [item.currency, item]));
  assert.equal(byCurrency.USD.balance, 5);
  assert.equal(byCurrency.CAD.balance, null);
  assert.deepEqual(byCurrency.CAD.missing.map(item => item.code), ['CASH_AMOUNT_MISSING']);
  assert.ok(view.rules.length > 0);
});

test('现金核对：新录入（无组合字段）的流水计入账户；结算日未知单列，不当作已核对', async (t) => {
  freshWorld(t, { transactions: migratedRows(ASSIGNED) });
  await record(ASSIGNED, { date: '2026-01-07' });
  const response = await call('POST', `/api/source-accounts/${ASSIGNED}/cash-reconciliation`, {
    from: '2026-01-01', to: '2026-01-31', balances: { USD: { opening: 0, closing: -88.01 } }
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const [usd] = response.body.data.currencies;
  assert.equal(usd.knownChange, -88.01);
  assert.equal(usd.status, 'unreconciled');
  assert.equal(usd.unknownSettlement.some(item => item.tradeDate === '2026-01-07'), true);
});

// ── 成对流水 ──

const OUT = '64b000000000000000000e81';
const IN = '64b000000000000000000e82';

function transferWorld(t, extraRows = []) {
  const vti = { symbol: 'VTI.US', assetType: 'etf', market: 'US', currency: 'USD', fee: 0 };
  const pair = { pairGroupId: 'T-1', source: { kind: 'import', importBatchId: BATCH } };
  return freshWorld(t, {
    transactions: [
      { _id: '64b000000000000000000e83', sourceAccountId: ASSIGNED, ...vti, action: 'buy', quantity: 10, price: 100, date: new Date('2026-01-02') },
      { _id: OUT, sourceAccountId: ASSIGNED, ...vti, ...pair, action: 'transfer_out', quantity: 4, price: 100, date: new Date('2026-01-05'), transfer: { direction: 'out', counterpartSourceAccountId: UNASSIGNED } },
      { _id: IN, sourceAccountId: UNASSIGNED, ...vti, ...pair, action: 'transfer_in', quantity: 4, price: 100, carryCost: 400, date: new Date('2026-01-05'), transfer: { direction: 'in', counterpartSourceAccountId: ASSIGNED } },
      ...extraRows
    ]
  });
}

test('删除跨账户划转的一端：两端一起删除，两个账户的持仓都恢复', async (t) => {
  const world = transferWorld(t);
  const removed = await call('DELETE', ledger(UNASSIGNED, IN));
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual([...removed.body.data.deletedIds].sort(), [OUT, IN]);
  assert.equal(world.transactions.length, 1);
  assert.equal((await read(ASSIGNED, 'positions')).positions[0].quantity, 10);
  assert.deepEqual((await read(UNASSIGNED, 'positions')).positions, []);
});

test('删除一端会使对端账户超卖 → 400，两端都保留', async (t) => {
  const world = transferWorld(t, [{
    _id: '64b000000000000000000e84', sourceAccountId: UNASSIGNED, symbol: 'VTI.US', assetType: 'etf', market: 'US', currency: 'USD',
    action: 'sell', quantity: 4, price: 120, fee: 0, date: new Date('2026-01-08')
  }]);
  const removed = await call('DELETE', ledger(ASSIGNED, OUT));
  assert.equal(removed.status, 400);
  assert.equal(removed.body.code, 'INSUFFICIENT_POSITION');
  assert.equal(world.transactions.length, 4);
});

test('成对与导入专有流水不可编辑：即使请求把类型改成手动动作也拒绝，两端不变', async (t) => {
  const world = transferWorld(t);
  const before = structuredClone(world.transactions);
  for (const body of [{ quantity: 2 }, { action: 'buy', quantity: 2, price: 1 }, { notes: '备注' }]) {
    const response = await call('PUT', ledger(UNASSIGNED, IN), body);
    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'TRANSACTION_NOT_EDITABLE');
  }
  assert.deepEqual(world.transactions, before);
});

// ── 账户级互斥 ──

const leaseOf = (accountId, extra = {}) => ({
  _id: `account:${accountId}`, owner: 'other-process', kind: 'manual', expiresAt: new Date(Date.now() + 60_000), ...extra
});

async function assertAllWritesBusy(world, accountId, txId, code) {
  const before = structuredClone(world.transactions);
  const { scopeToken } = (await call('POST', `/api/source-accounts/${accountId}/delete/preview`)).body.data;
  const results = await Promise.all([
    call('POST', ledger(accountId), BUY),
    call('PUT', ledger(accountId, txId), { quantity: 11 }),
    call('DELETE', ledger(accountId, txId)),
    call('DELETE', `/api/source-accounts/${accountId}`, { scopeToken })
  ]);
  for (const response of results) {
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(response.body.code, code);
  }
  assert.deepEqual(world.transactions, before);
}

test('账户账本被占用时：新增、编辑、删除流水与删除账户都返回 409，其他账户不受影响', async (t) => {
  shortLockWait(t);
  const world = freshWorld(t);
  const own = await record(ASSIGNED);
  world.ledgerLocks.push(leaseOf(ASSIGNED));
  await assertAllWritesBusy(world, ASSIGNED, own._id, 'ACCOUNT_LEDGER_BUSY');
  await record(UNASSIGNED);
  world.ledgerLocks[0].kind = 'import';
  await assertAllWritesBusy(world, ASSIGNED, own._id, 'IMPORT_IN_PROGRESS');
});

test('占用者崩溃、租约过期：下一次写入接管，写完后释放', async (t) => {
  const world = freshWorld(t);
  world.ledgerLocks.push(leaseOf(ASSIGNED, { expiresAt: new Date(Date.now() - 1) }));
  await record(ASSIGNED);
  assert.equal(world.transactions.length, 1);
  assert.deepEqual(world.ledgerLocks, []);
});

test('接管崩溃的导入：先回滚其半成品（恢复旧值、删 pending 行），再执行本次写入', async (t) => {
  const world = freshWorld(t, {
    importBatches: [{
      _id: BATCH, portfolioId: PORTFOLIO, status: 'committing', lockKey: `portfolio:${PORTFOLIO}`, createdAt: new Date(), updatedAt: new Date(),
      updates: [{ transactionId: LEGACY_MANUAL, before: { quantity: 2 }, unset: [] }]
    }],
    transactions: [
      { ...migratedRows(ASSIGNED)[0], quantity: 99 },
      { ...migratedRows(ASSIGNED)[1], status: 'pending' }
    ]
  });
  world.ledgerLocks.push(leaseOf(ASSIGNED, { kind: 'import', importBatchId: BATCH, expiresAt: new Date(Date.now() - 1) }));

  // 99 份是崩溃导入的半成品；回滚后只有 2 份可卖
  const oversold = await call('POST', ledger(ASSIGNED), { ...BUY, action: 'sell', quantity: 3, date: '2026-02-01' });
  assert.equal(oversold.body.code, 'INSUFFICIENT_POSITION', JSON.stringify(oversold.body));
  assert.equal(world.importBatches[0].status, 'rolled_back');
  assert.deepEqual(world.transactions.map(tx => [tx._id, tx.quantity]), [[LEGACY_MANUAL, 2]]);
  assert.deepEqual(world.ledgerLocks, []);
});

test('删除划转须同时占用两个账户：对端账户被占用 → 409，两端保留，本账户锁已释放', async (t) => {
  const world = transferWorld(t);
  world.ledgerLocks.push(leaseOf(ASSIGNED));
  const removed = await call('DELETE', ledger(UNASSIGNED, IN));
  assert.equal(removed.status, 409);
  assert.equal(world.transactions.length, 3);
  assert.deepEqual(world.ledgerLocks.map(lock => lock._id), [`account:${ASSIGNED}`]);
});

// ── 提示与校验 ──

test('录入校验：非法字段 400、标的不存在 404；A 股非整手只提示', async (t) => {
  const world = freshWorld(t);
  for (const [input, code, status = 400] of [
    [{ quantity: 0 }, 'INVALID_QUANTITY'], [{ price: -1 }, 'INVALID_PRICE'], [{ fee: -1 }, 'INVALID_FEE'],
    [{ action: 'transfer_in' }, 'INVALID_ACTION'], [{ date: 'x' }, 'INVALID_DATE'], [{ symbol: 'NONE' }, 'ASSET_NOT_FOUND', 404]
  ]) {
    const response = await call('POST', ledger(ASSIGNED), { ...BUY, ...input });
    assert.deepEqual([response.status, response.body.code], [status, code]);
  }
  assert.equal(world.transactions.length, 0);
  const odd = await record(ASSIGNED, { symbol: '600000.SH', quantity: 50 });
  assert.deepEqual(odd.warnings, ['CN_LOT_SIZE:600000.SH']);
});

test('删除组合不改写账户账本：账户流水保留，仍可从账户回读', async (t) => {
  const { deletePortfolioCascade } = require('@portomind/shared/services/portfolio/deletePortfolio');
  const Portfolio = require('@portomind/shared/models/portfolio');
  const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');
  freshWorld(t, { transactions: migratedRows(ASSIGNED) });
  t.mock.method(Portfolio, 'findByIdAndDelete', async () => null);
  t.mock.method(RebalanceRecord, 'deleteMany', async () => ({ deletedCount: 0 }));
  const result = await deletePortfolioCascade(PORTFOLIO);
  assert.equal(result.unassignedAccounts, 2);
  assert.equal((await call('GET', ledger(ASSIGNED))).body.pagination.total, 3);
});
