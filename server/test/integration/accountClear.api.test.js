// server/test/integration/accountClear.api.test.js
//
// #190：券商账户「清空全部流水」与「删除券商账户」（含有流水的账户）。两步式：先预览确认范围（给出 scopeToken），
// 再带 scopeToken 确认；服务端在账户锁内按已确认范围复核。成对删除沿用既有规则：删除跨账户对端前重放受影响账户。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 的内存替身。全部为合成数据（RESP / Family RESP 为脱敏结构）。
// 真实 MongoDB 上的锁与写关注行为见 server/scripts/verify-account-clear.cjs。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-account-clear-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const Transaction = require('@portomind/shared/models/transaction');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const AlertEvent = require('@portomind/shared/models/alertEvent');
const Price = require('@portomind/shared/models/price');
const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');
const { stubLatestRates } = require('../helpers/fxQuotes');
const marketData = require('@portomind/shared/services/marketData.service');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const { completeAccount, importPath, commitBody } = require('../helpers/accountImport');
const { shortLockWait } = require('../helpers/lockWait');

const P1 = '64b000000000000000000a01';
const P2 = '64b000000000000000000a02';
const RESP = '64b000000000000000000d01';
const FAMILY = '64b000000000000000000d02';
const OTHER = '64b000000000000000000d03';
const FREE = '64b000000000000000000d04';
const EMPTY = '64b000000000000000000d05';
const NUMBER = 'SYN-RESP-4827';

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

let serial = 0;
const nextId = () => `64b0000000000000000c${String((serial += 1)).padStart(4, '0')}`;
const day = n => new Date(Date.UTC(2025, 0, 1 + n));

function buy(sourceAccountId, overrides = {}) {
  const id = nextId();
  return {
    _id: id, sourceAccountId, symbol: 'VFV.TO', assetType: 'etf', market: 'CA', currency: 'CAD', action: 'buy',
    quantity: 1, price: 100, fee: 0, date: day(0), updatedAt: day(0), ...overrides
  };
}

function freshWorld(t, transactions = [], extra = {}) {
  const asset = (id, symbol, market, currency) => ({ _id: `64b000000000000000000b0${id}`, symbol, type: 'etf', market, currency, active: true });
  const world = installImportWorld(t, {
    portfolios: [{ _id: P1, name: '合成组合 一', currency: 'CAD' }, { _id: P2, name: '合成组合 二', currency: 'CAD' }],
    assets: [asset(1, 'VFV.TO', 'CA', 'CAD'), asset(2, 'VTI.US', 'US', 'USD')],
    sourceAccounts: [
      completeAccount(RESP, { broker: 'questrade', accountNumber: NUMBER, alias: '合成 RESP', portfolioId: P1 }),
      completeAccount(FAMILY, { alias: '合成 Family RESP', portfolioId: P1 }),
      completeAccount(OTHER, { alias: '合成 其他账户', portfolioId: P2 }),
      completeAccount(FREE, { alias: '合成 未分配账户' }),
      completeAccount(EMPTY, { alias: '合成 空账户', portfolioId: P2 })
    ],
    transactions,
    ...extra
  });
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  t.mock.method(marketData, 'getLatestPriceDetails', async () => ({}));
  return world;
}

/** 脱敏的跨账户证券划转：转出端在 from，转入端在 to，承接成本随转入端。 */
function transferPair(from, to, { symbol = 'VFV.TO', quantity = 5, batch = 'batch-transfer-1', group = 'group-1' } = {}) {
  const common = { symbol, assetType: 'etf', market: 'CA', currency: 'CAD', quantity, price: 0, fee: 0, date: day(30), updatedAt: day(30), pairGroupId: group, source: { kind: 'manual', importBatchId: batch } };
  return [
    { _id: nextId(), sourceAccountId: from, action: 'transfer_out', ...common, transfer: { direction: 'out', counterpartSourceAccountId: to } },
    { _id: nextId(), sourceAccountId: to, action: 'transfer_in', carryCost: quantity * 100, ...common, transfer: { direction: 'in', counterpartSourceAccountId: from } }
  ];
}

const previewClear = id => call('POST', `/api/source-accounts/${id}/clear-ledger/preview`);
const confirmClear = (id, body) => call('POST', `/api/source-accounts/${id}/clear-ledger`, body);
const previewDelete = id => call('POST', `/api/source-accounts/${id}/delete/preview`);
const confirmDelete = (id, body) => call('DELETE', `/api/source-accounts/${id}`, body);

async function scopeOf(id, previewer = previewClear) {
  const response = await previewer(id);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}
const countOf = (world, accountId) => world.transactions.filter(tx => String(tx.sourceAccountId) === accountId).length;

// ── 清空全部流水 ──

test('超过 500 笔、多日期、CAD / USD：一次确认清空全部，持仓与现金归零，账户资料、身份与组合归属保留，其他账户不变', async (t) => {
  const rows = [];
  for (let i = 0; i < 520; i += 1) {
    rows.push(i % 2
      ? buy(RESP, { symbol: 'VTI.US', market: 'US', currency: 'USD', date: day(i), price: 200 })
      : buy(RESP, { date: day(i) }));
  }
  rows.push(buy(RESP, { action: 'deposit', symbol: undefined, quantity: undefined, price: undefined, currency: 'CAD', cashAmount: 1000, date: day(1) }));
  const untouched = [buy(OTHER), buy(OTHER, { date: day(3) })];
  const world = freshWorld(t, [...rows, ...untouched]);
  const identity = { ...world.sourceAccounts[0] };

  // 当前页面带筛选与分页，不影响确认范围
  const page = await call('GET', `/api/source-accounts/${RESP}/transactions?page=2&pageSize=20&symbol=VTI.US`);
  assert.equal(page.status, 200);

  const scope = await scopeOf(RESP);
  assert.equal(scope.transactionCount, 521);
  assert.deepEqual(
    [scope.account.id, scope.account.broker, scope.account.alias, scope.account.accountKeyLast4],
    [RESP, 'questrade', '合成 RESP', '4827']
  );
  assert.deepEqual([scope.counterparts, scope.blockers, scope.canConfirm], [[], [], true]);
  assert.equal(typeof scope.scopeToken, 'string');
  assert.equal(countOf(world, RESP), 521, '预览不写入');

  const done = await confirmClear(RESP, { scopeToken: scope.scopeToken });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.data.deletedCount, done.body.data.accountDeleted], [521, false]);

  assert.equal(countOf(world, RESP), 0);
  assert.equal(countOf(world, OTHER), 2, '其他账户的流水保持原值');
  const account = (await call('GET', `/api/source-accounts/${RESP}`)).body.data;
  assert.deepEqual([account.transactionCount, account.portfolioId, account.alias, account.accountKeyLast4], [0, P1, '合成 RESP', '4827']);
  assert.deepEqual(world.sourceAccounts.find(item => item._id === RESP).accountKeyHash, identity.accountKeyHash);
  const positions = (await call('GET', `/api/source-accounts/${RESP}/positions`)).body.data;
  assert.deepEqual([positions.positions, positions.totals], [[], []]);
  assert.deepEqual((await call('GET', `/api/source-accounts/${RESP}/cash`)).body.data.currencies, []);
  assert.deepEqual(world.ledgerLocks, []);
});

test('同账户换汇两端共同删除并计入条数；清空空账户不报错', async (t) => {
  const fx = (action, cashAmount, cashCurrency) => ({
    _id: nextId(), sourceAccountId: RESP, action, cashAmount, cashCurrency, currency: cashCurrency,
    pairGroupId: 'fx-1', source: { kind: 'import', importBatchId: 'batch-fx-1' }, date: day(2), updatedAt: day(2)
  });
  const world = freshWorld(t, [fx('fx', -1000, 'CAD'), fx('fx', 700, 'USD'), buy(RESP)]);
  const scope = await scopeOf(RESP);
  assert.equal(scope.transactionCount, 3);
  assert.equal((await confirmClear(RESP, { scopeToken: scope.scopeToken })).status, 200);
  assert.equal(world.transactions.length, 0);

  const empty = await scopeOf(EMPTY);
  assert.deepEqual([empty.transactionCount, empty.canConfirm], [0, true]);
  assert.equal((await confirmClear(EMPTY, { scopeToken: empty.scopeToken })).status, 200);
});

test('跨账户证券划转：预览列出对手账户与对端流水；对端可安全删除时两端一起消失，对手账户其他流水保留', async (t) => {
  const [out, inn] = transferPair(RESP, FAMILY);
  const world = freshWorld(t, [buy(RESP, { quantity: 5 }), out, buy(FAMILY, { date: day(1) }), inn]);

  const scope = await scopeOf(RESP);
  assert.equal(scope.transactionCount, 2);
  assert.equal(scope.counterparts.length, 1);
  const [counterpart] = scope.counterparts;
  assert.deepEqual([counterpart.account.id, counterpart.account.alias], [FAMILY, '合成 Family RESP']);
  assert.deepEqual(counterpart.transactions.map(item => [item.id, item.action, item.symbol]), [[inn._id, 'transfer_in', 'VFV.TO']]);
  assert.equal(scope.canConfirm, true);

  const done = await confirmClear(RESP, { scopeToken: scope.scopeToken });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.data.deletedCount, done.body.data.counterpartDeletedCount], [3, 1]);
  assert.deepEqual(world.transactions.map(tx => [tx.sourceAccountId, tx.action]), [[FAMILY, 'buy']]);
});

test('对端有依赖这些份额的卖出时整次拒绝：预览标出阻止原因，确认 409，两侧账本不变', async (t) => {
  const [out, inn] = transferPair(RESP, FAMILY, { quantity: 5 });
  const sell = buy(FAMILY, { action: 'sell', quantity: 3, price: 120, date: day(40), updatedAt: day(40) });
  const world = freshWorld(t, [buy(RESP, { quantity: 5 }), out, inn, sell]);
  const before = structuredClone(world.transactions);

  const scope = await scopeOf(RESP);
  assert.equal(scope.canConfirm, false);
  assert.equal(scope.blockers.length, 1);
  assert.deepEqual(
    [scope.blockers[0].accountId, scope.blockers[0].symbol, scope.blockers[0].transactionIds],
    [FAMILY, 'VFV.TO', [inn._id]]
  );
  assert.match(scope.blockers[0].reason, /./);

  const refused = await confirmClear(RESP, { scopeToken: scope.scopeToken });
  assert.deepEqual([refused.status, refused.body.code], [409, 'CLEAR_COUNTERPART_BLOCKED']);
  assert.equal(refused.body.details.blockers[0].accountId, FAMILY);
  assert.deepEqual(world.transactions, before);
  assert.deepEqual(world.importBatches, []);
  assert.deepEqual(world.ledgerLocks, []);
});

test('对端无法核实（未归入账户）：整次拒绝并说明', async (t) => {
  const [out, inn] = transferPair(RESP, FAMILY);
  delete inn.sourceAccountId;
  const world = freshWorld(t, [buy(RESP, { quantity: 5 }), out, inn]);
  const scope = await scopeOf(RESP);
  assert.equal(scope.canConfirm, false);
  assert.equal(scope.blockers[0].code, 'COUNTERPART_UNVERIFIABLE');
  const refused = await confirmClear(RESP, { scopeToken: scope.scopeToken });
  assert.deepEqual([refused.status, refused.body.code], [409, 'CLEAR_COUNTERPART_BLOCKED']);
  assert.equal(world.transactions.length, 3);
});

test('取消不写入；预览后账本新增流水则确认 409 且不删除；用新预览才能继续', async (t) => {
  const world = freshWorld(t, [buy(RESP), buy(RESP, { date: day(2) })]);
  const scope = await scopeOf(RESP);
  assert.equal(world.transactions.length, 2, '只预览不确认等同取消');

  const added = await call('POST', `/api/source-accounts/${RESP}/transactions`, { symbol: 'VFV.TO', action: 'buy', quantity: 1, price: 101, date: '2025-03-01' });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const stale = await confirmClear(RESP, { scopeToken: scope.scopeToken });
  assert.deepEqual([stale.status, stale.body.code], [409, 'CLEAR_SCOPE_CHANGED']);
  assert.equal(world.transactions.length, 3);

  const fresh = await scopeOf(RESP);
  assert.equal(fresh.transactionCount, 3);
  assert.equal((await confirmClear(RESP, { scopeToken: fresh.scopeToken })).status, 200);
  assert.equal(world.transactions.length, 0);
});

test('缺少或伪造 scopeToken 一律拒绝', async (t) => {
  const world = freshWorld(t, [buy(RESP)]);
  assert.deepEqual((await confirmClear(RESP, {})).body.code, 'CLEAR_SCOPE_REQUIRED');
  assert.deepEqual((await confirmClear(RESP, { scopeToken: 'forged' })).body.code, 'CLEAR_SCOPE_CHANGED');
  assert.equal(world.transactions.length, 1);
});

test('与导入、手工写入互斥：账户被占用时 409 且不删除；占用释放后可继续', async (t) => {
  shortLockWait(t);
  const world = freshWorld(t, [buy(RESP)]);
  const scope = await scopeOf(RESP);
  world.ledgerLocks.push({ _id: `account:${RESP}`, owner: 'other-process', kind: 'import', expiresAt: new Date(Date.now() + 60_000) });
  const busy = await confirmClear(RESP, { scopeToken: scope.scopeToken });
  assert.deepEqual([busy.status, busy.body.code], [409, 'IMPORT_IN_PROGRESS']);
  assert.equal(world.transactions.length, 1);
  world.ledgerLocks.length = 0;
  assert.equal((await confirmClear(RESP, { scopeToken: scope.scopeToken })).status, 200);
});

test('多账户划转时同时锁对手账户：对手账户被占用则整次拒绝', async (t) => {
  shortLockWait(t);
  const [out, inn] = transferPair(RESP, FAMILY);
  const world = freshWorld(t, [buy(RESP, { quantity: 5 }), out, inn]);
  const scope = await scopeOf(RESP);
  world.ledgerLocks.push({ _id: `account:${FAMILY}`, owner: 'other-process', kind: 'manual', expiresAt: new Date(Date.now() + 60_000) });
  const busy = await confirmClear(RESP, { scopeToken: scope.scopeToken });
  assert.deepEqual([busy.status, busy.body.code], [409, 'ACCOUNT_LEDGER_BUSY']);
  assert.equal(world.transactions.length, 3);
});

test('暂存待配对划转与未确认导入预览：确认后暂存作废，旧预览不能再确认；其他账户的暂存不受影响', async (t) => {
  const staged = (accountId, status = 'staged') => ({
    _id: nextId(), sourceAccountId: accountId, direction: 'out', symbol: 'VFV.TO', quantity: 1, date: day(5), status
  });
  const world = freshWorld(t, [buy(RESP)], { transferLegs: [staged(RESP), staged(RESP, 'pending'), staged(OTHER)] });
  world.assets.push({ _id: '64b000000000000000000b09', symbol: 'AAA.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true });
  const HEADER = 'activity_type,trade_date,external_id,account_number,symbol,market,quantity,unit_price,cash_currency,commission';
  const input = { format: 'standard', file: { name: 'synthetic.csv', content: `${HEADER}\nbuy,2025-02-01,R-1,${NUMBER},AAA,CA,2,50,CAD,0` } };
  const previewed = await call('POST', importPath(RESP, 'preview'), input);
  assert.equal(previewed.status, 200, JSON.stringify(previewed.body));

  const scope = await scopeOf(RESP);
  assert.equal(scope.stagedTransferCount, 2);
  assert.equal((await confirmClear(RESP, { scopeToken: scope.scopeToken })).status, 200);
  assert.deepEqual(world.transferLegs.map(leg => [leg.sourceAccountId, leg.status]), [[RESP, 'discarded'], [RESP, 'discarded'], [OTHER, 'staged']]);

  const stale = await call('POST', importPath(RESP, 'commit'), commitBody(RESP, input, previewed.body.data));
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(countOf(world, RESP), 0);
});

test('清空后重新导入同一报表入账一次，再传按来源键防重', async (t) => {
  const world = freshWorld(t);
  const HEADER = 'activity_type,trade_date,external_id,account_number,symbol,market,quantity,unit_price,cash_currency,commission';
  const rows = ['buy,2025-01-05,R-1', 'buy,2025-01-06,R-2'].map(row => `${row},${NUMBER},VTI,US,1,100,USD,0`);
  const input = { format: 'standard', file: { name: 'synthetic.csv', content: [HEADER, ...rows].join('\n') } };
  const importOnce = async () => {
    const previewed = await call('POST', importPath(RESP, 'preview'), input);
    assert.equal(previewed.status, 200, JSON.stringify(previewed.body));
    const added = previewed.body.data.rows.filter(row => row.disposition === 'add').length;
    if (added) assert.equal((await call('POST', importPath(RESP, 'commit'), commitBody(RESP, input, previewed.body.data))).status, 201);
    return added;
  };
  assert.equal(await importOnce(), 2);
  assert.equal(await importOnce(), 0, '未清空前防重');

  const scope = await scopeOf(RESP);
  assert.equal((await confirmClear(RESP, { scopeToken: scope.scopeToken })).status, 200);
  assert.equal(countOf(world, RESP), 0);
  assert.equal(await importOnce(), 2, '清空后已删流水不再被识别为已入账');
  assert.equal(countOf(world, RESP), 2);
  assert.equal(await importOnce(), 0, '重导后再传仍按来源键防重');
});

// ── 中断、重试与重复提交 ──

test('重复提交同一确认：第二次返回同一结果（replayed），不扩大范围、不删除之后新增的流水', async (t) => {
  const world = freshWorld(t, [buy(RESP), buy(RESP, { date: day(1) })]);
  const scope = await scopeOf(RESP);
  const first = await confirmClear(RESP, { scopeToken: scope.scopeToken });
  assert.deepEqual([first.status, first.body.data.replayed], [200, false]);
  await call('POST', `/api/source-accounts/${RESP}/transactions`, { symbol: 'VFV.TO', action: 'buy', quantity: 1, price: 101, date: '2025-03-01' });
  const again = await confirmClear(RESP, { scopeToken: scope.scopeToken });
  assert.deepEqual([again.status, again.body.data.replayed, again.body.data.deletedCount], [200, true, 2]);
  assert.equal(countOf(world, RESP), 1, '重试不会扩大范围');
});

test('写入中断：已确认范围向前补完，同一请求重试返回 replayed；恢复失败留下的日志由重试补完', async (t) => {
  const [out, inn] = transferPair(RESP, FAMILY);
  const world = freshWorld(t, [buy(RESP, { quantity: 5 }), out, buy(FAMILY, { date: day(1) }), inn]);
  const scope = await scopeOf(RESP);

  const original = Transaction.deleteMany;
  let failures = 2;
  t.mock.method(Transaction, 'deleteMany', async (...args) => {
    if (failures > 0) { failures -= 1; throw new Error('simulated crash'); }
    return original.apply(Transaction, args);
  });
  const interrupted = await confirmClear(RESP, { scopeToken: scope.scopeToken });
  assert.ok(interrupted.status >= 400, JSON.stringify(interrupted.body));
  assert.equal(world.importBatches.length, 1);
  assert.equal(world.importBatches[0].status, 'committing', '恢复也失败：日志留下，等待接管');
  world.ledgerLocks.length = 0;

  const retried = await confirmClear(RESP, { scopeToken: scope.scopeToken });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.data.replayed, true);
  assert.deepEqual(world.transactions.map(tx => [tx.sourceAccountId, tx.action]), [[FAMILY, 'buy']]);
  assert.equal(world.importBatches[0].status, 'committed');
});

// ── 删除券商账户 ──

test('删除非空账户：账户与流水、组合成员关系一并移除；组合与其他账户、全部交易读回一致', async (t) => {
  const world = freshWorld(t, [buy(RESP), buy(RESP, { date: day(1) }), buy(FAMILY), buy(OTHER)]);
  const scope = await scopeOf(RESP, previewDelete);
  assert.deepEqual([scope.mode, scope.transactionCount, scope.account.portfolioName], ['delete', 2, '合成组合 一']);

  const missingToken = await confirmDelete(RESP, {});
  assert.deepEqual([missingToken.status, missingToken.body.code], [400, 'CLEAR_SCOPE_REQUIRED']);
  assert.equal(world.sourceAccounts.length, 5);

  const done = await confirmDelete(RESP, { scopeToken: scope.scopeToken });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.data.id, done.body.data.deletedCount, done.body.data.accountDeleted], [RESP, 2, true]);

  assert.ok(!(await call('GET', '/api/source-accounts')).body.data.some(item => item.id === RESP));
  assert.equal((await call('GET', `/api/source-accounts/${RESP}`)).status, 404);
  assert.equal(world.portfolios.length, 2, '组合保留');
  assert.deepEqual(world.sourceAccounts.filter(item => item.portfolioId === P1).map(item => item._id), [FAMILY]);
  const all = (await call('GET', '/api/transactions?pageSize=50')).body;
  assert.deepEqual(all.data.map(tx => String(tx.sourceAccountId)).sort(), [FAMILY, OTHER]);
  // 重复提交：账户已不在，仍返回首次结果
  const again = await confirmDelete(RESP, { scopeToken: scope.scopeToken });
  assert.deepEqual([again.status, again.body.data.replayed], [200, true]);
});

test('删除组合最后一个成员与未分配账户：组合与配置保留', async (t) => {
  const world = freshWorld(t, [buy(OTHER), buy(FREE)]);
  for (const id of [OTHER, FREE]) {
    const scope = await scopeOf(id, previewDelete);
    assert.equal((await confirmDelete(id, { scopeToken: scope.scopeToken })).status, 200);
  }
  assert.equal(world.portfolios.length, 2);
  assert.ok(world.sourceAccounts.every(item => item.portfolioId !== P2 || item._id === EMPTY));
  assert.equal(world.transactions.length, 0);
});

test('空账户可不带确认令牌直接删除；有暂存划转的账户须带令牌并一并清理', async (t) => {
  const world = freshWorld(t, [], { transferLegs: [{ _id: nextId(), sourceAccountId: FREE, direction: 'in', status: 'staged', date: day(1) }] });
  assert.equal((await confirmDelete(EMPTY)).status, 200);
  assert.deepEqual((await confirmDelete(FREE, {})).body.code, 'CLEAR_SCOPE_REQUIRED');
  const scope = await scopeOf(FREE, previewDelete);
  assert.equal(scope.stagedTransferCount, 1);
  assert.equal((await confirmDelete(FREE, { scopeToken: scope.scopeToken })).status, 200);
  assert.deepEqual(world.transferLegs, []);
});

test('删除账户沿用对端复核：对端有依赖卖出时整次拒绝，账户与流水都保留', async (t) => {
  const [out, inn] = transferPair(RESP, FAMILY, { quantity: 5 });
  const sell = buy(FAMILY, { action: 'sell', quantity: 3, price: 120, date: day(40) });
  const world = freshWorld(t, [buy(RESP, { quantity: 5 }), out, inn, sell]);
  const scope = await scopeOf(RESP, previewDelete);
  assert.equal(scope.canConfirm, false);
  const refused = await confirmDelete(RESP, { scopeToken: scope.scopeToken });
  assert.deepEqual([refused.status, refused.body.code], [409, 'CLEAR_COUNTERPART_BLOCKED']);
  assert.equal(world.sourceAccounts.length, 5);
  assert.equal(world.transactions.length, 4);
});

test('不存在的账户：预览与确认 404；非法 id 400', async (t) => {
  freshWorld(t);
  const missing = '64b000000000000000000dff';
  assert.equal((await previewClear(missing)).status, 404);
  assert.equal((await confirmClear(missing, { scopeToken: 'x' })).status, 404);
  assert.equal((await previewClear('bad')).status, 400);
});

// ── #190 评审修复 ──

const stagedLeg = (accountId, status = 'staged', extra = {}) => ({
  _id: nextId(), sourceAccountId: accountId, direction: 'out', symbol: 'VFV.TO', quantity: 1, date: day(5), status, ...extra
});

test('重放不再作废首次确认之后新产生的暂存划转：只补完日志本身', async (t) => {
  const old = stagedLeg(RESP);
  const world = freshWorld(t, [buy(RESP)], { transferLegs: [old] });
  const scope = await scopeOf(RESP);
  assert.equal((await confirmClear(RESP, { scopeToken: scope.scopeToken })).status, 200);
  assert.equal(world.transferLegs[0].status, 'discarded');

  const fresh = stagedLeg(RESP);
  world.transferLegs.push(fresh);
  const again = await confirmClear(RESP, { scopeToken: scope.scopeToken });
  assert.deepEqual([again.status, again.body.data.replayed], [200, true]);
  assert.equal(world.transferLegs.find(leg => leg._id === fresh._id).status, 'staged', '重试不扩大范围');
});

test('只有暂存划转、没有流水的账户：预览计数成立，确认可作废暂存', async (t) => {
  const world = freshWorld(t, [], { transferLegs: [stagedLeg(RESP), stagedLeg(RESP, 'pending'), stagedLeg(OTHER)] });
  const scope = await scopeOf(RESP);
  assert.deepEqual([scope.transactionCount, scope.stagedTransferCount, scope.canConfirm], [0, 2, true]);
  const done = await confirmClear(RESP, { scopeToken: scope.scopeToken });
  assert.deepEqual([done.status, done.body.data.discardedTransferCount], [200, 2]);
  assert.deepEqual(world.transferLegs.map(leg => leg.status), ['discarded', 'discarded', 'staged']);
});

test('已入账划转的暂存记录指向被删流水：对手账户与本账户的记录一并作废，不留悬空引用', async (t) => {
  const [out, inn] = transferPair(RESP, FAMILY);
  const committed = (accountId, tx) => stagedLeg(accountId, 'committed', { transactionId: tx._id });
  const world = freshWorld(t, [buy(RESP, { quantity: 5 }), out, inn], {
    transferLegs: [committed(RESP, out), committed(FAMILY, inn), stagedLeg(OTHER)]
  });
  const scope = await scopeOf(RESP);
  assert.equal((await confirmClear(RESP, { scopeToken: scope.scopeToken })).status, 200);
  assert.equal(world.transactions.length, 0);
  assert.deepEqual(world.transferLegs.map(leg => [leg.status, leg.transactionId]), [['discarded', undefined], ['discarded', undefined], ['staged', undefined]]);
});

test('删除账户同样清理对手账户指向被删对端流水的暂存记录', async (t) => {
  const [out, inn] = transferPair(RESP, FAMILY);
  const world = freshWorld(t, [buy(RESP, { quantity: 5 }), out, inn], {
    transferLegs: [stagedLeg(FAMILY, 'committed', { transactionId: inn._id })]
  });
  const scope = await scopeOf(RESP, previewDelete);
  assert.equal((await confirmDelete(RESP, { scopeToken: scope.scopeToken })).status, 200);
  assert.deepEqual(world.transferLegs.map(leg => [leg.status, leg.transactionId]), [['discarded', undefined]]);
});

test('对端现金腿（无标的）删除后对端币种现金为负：视为超卖整次拒绝', async (t) => {
  const fx = (accountId, cashAmount, cashCurrency) => ({
    _id: nextId(), sourceAccountId: accountId, action: 'fx', cashAmount, cashCurrency, currency: cashCurrency,
    pairGroupId: 'fx-x', source: { kind: 'import', importBatchId: 'batch-fx-x' }, date: day(2), updatedAt: day(2)
  });
  const cash = (accountId, action, amount, d) => ({
    _id: nextId(), sourceAccountId: accountId, action, cashAmount: amount, cashCurrency: 'USD', currency: 'USD', date: day(d), updatedAt: day(d)
  });
  const world = freshWorld(t, [fx(RESP, -1000, 'CAD'), fx(FAMILY, 700, 'USD'), cash(FAMILY, 'cash_out', -500, 3)]);
  const scope = await scopeOf(RESP);
  assert.equal(scope.canConfirm, false);
  assert.deepEqual([scope.blockers[0].accountId, scope.blockers[0].symbol], [FAMILY, null]);
  assert.match(scope.blockers[0].reason, /USD/);
  const refused = await confirmClear(RESP, { scopeToken: scope.scopeToken });
  assert.deepEqual([refused.status, refused.body.code], [409, 'CLEAR_COUNTERPART_BLOCKED']);
  assert.equal(world.transactions.length, 3);
});

test('删除账户后家庭总览读回不再包含该账户', async (t) => {
  freshWorld(t, [buy(RESP), buy(FAMILY), buy(OTHER)]);
  const empty = { sort: () => empty, limit: () => empty, lean: async () => [] };
  t.mock.method(RebalanceRecord, 'aggregate', async () => []);
  t.mock.method(RebalanceRecord, 'find', () => empty);
  t.mock.method(RebalanceRecord, 'findOne', () => ({ sort: () => ({ lean: async () => null }) }));
  t.mock.method(AlertEvent, 'aggregate', async () => []);
  t.mock.method(Price, 'find', () => empty);
  stubLatestRates(t, { USD: 7, CAD: 5 });
  const names = async () => (await call('GET', '/api/family/summary')).body.data.recentTransactions.map(item => item.accountName).sort();
  assert.deepEqual(await names(), ['合成 Family RESP', '合成 RESP', '合成 其他账户']);
  const scope = await scopeOf(RESP, previewDelete);
  assert.equal((await confirmDelete(RESP, { scopeToken: scope.scopeToken })).status, 200);
  assert.deepEqual(await names(), ['合成 Family RESP', '合成 其他账户']);
});

test('删除模式在流水删完、账户尚未移除时中断：同一请求重试补完并返回 replayed', async (t) => {
  const world = freshWorld(t, [buy(RESP), buy(RESP, { date: day(1) })]);
  const scope = await scopeOf(RESP, previewDelete);
  const original = SourceAccount.deleteOne;
  let failed = false;
  t.mock.method(SourceAccount, 'deleteOne', async (...args) => {
    if (!failed) { failed = true; throw new Error('simulated crash'); }
    return original.apply(SourceAccount, args);
  });
  const interrupted = await confirmDelete(RESP, { scopeToken: scope.scopeToken });
  assert.ok(interrupted.status >= 400, JSON.stringify(interrupted.body));
  assert.equal(countOf(world, RESP), 0);
  assert.ok(world.sourceAccounts.some(item => item._id === RESP), '账户仍在');
  world.ledgerLocks.length = 0;

  const retried = await confirmDelete(RESP, { scopeToken: scope.scopeToken });
  assert.deepEqual([retried.status, retried.body.data.replayed, retried.body.data.deletedCount], [200, true, 2]);
  assert.ok(!world.sourceAccounts.some(item => item._id === RESP));
});

test('并发提交同一确认：只写一次，另一请求被互斥拒绝或返回首次结果', async (t) => {
  const world = freshWorld(t, [buy(RESP), buy(RESP, { date: day(1) })]);
  const scope = await scopeOf(RESP);
  const [a, b] = await Promise.all([
    confirmClear(RESP, { scopeToken: scope.scopeToken }),
    confirmClear(RESP, { scopeToken: scope.scopeToken })
  ]);
  const statuses = [a.status, b.status].sort();
  assert.ok(statuses.includes(200), JSON.stringify([a.body, b.body]));
  assert.ok(statuses.every(status => status === 200 || status === 409), JSON.stringify([a.body, b.body]));
  assert.equal(countOf(world, RESP), 0);
  assert.equal(world.importBatches.filter(batch => batch.kind === 'deletion').length, 1, '日志只写一次');
  assert.deepEqual(world.ledgerLocks, []);
});

test('超过 500 笔成对换汇：对端按批量查询取得，不随笔数逐条查库', async (t) => {
  const rows = [];
  for (let i = 0; i < 520; i += 1) {
    const base = { sourceAccountId: RESP, action: 'fx', pairGroupId: `fx-${i}`, source: { kind: 'import', importBatchId: `b-${i}` }, date: day(i), updatedAt: day(i) };
    rows.push({ _id: nextId(), ...base, cashAmount: -100, cashCurrency: 'CAD', currency: 'CAD' });
    rows.push({ _id: nextId(), ...base, cashAmount: 70, cashCurrency: 'USD', currency: 'USD' });
  }
  const world = freshWorld(t, rows);
  const find = Transaction.find;
  let calls = 0;
  t.mock.method(Transaction, 'find', (...args) => { calls += 1; return find.apply(Transaction, args); });
  const scope = await scopeOf(RESP);
  assert.equal(scope.transactionCount, 1040);
  assert.ok(calls < 20, `预览查询 Transaction ${calls} 次`);
  assert.equal(world.transactions.length, 1040);
});
