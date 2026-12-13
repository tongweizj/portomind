// server/test/integration/accountTransfer.api.test.js
//
// TASK-121（Spec #115 AC-04、R2）：从券商账户直接发起证券划转，两端一次入账；成对删除可恢复；暂存一端的处理。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 的内存替身。全部为合成数据。
// 真实 MongoDB 上的并发、重试与进程 / 数据库崩溃见 server/scripts/verify-account-transfer.cjs。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-account-transfer-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const marketData = require('@portomind/shared/services/marketData.service');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const { completeAccount, importPath, commitBody } = require('../helpers/accountImport');
const LedgerWriteBoundary = require('@portomind/shared/models/ledgerWriteBoundary');

const PORTFOLIO_A = '64b000000000000000000a01';
const PORTFOLIO_B = '64b000000000000000000a02';
// 甲、乙同属组合 A；丙属组合 B；丁未分配且资料待补
const A = '64b000000000000000000d01';
const B = '64b000000000000000000d02';
const C = '64b000000000000000000d03';
const D = '64b000000000000000000d04';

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
function buy(sourceAccountId, overrides = {}) {
  serial += 1;
  return {
    _id: `64b0000000000000000c${String(serial).padStart(4, '0')}`, sourceAccountId,
    symbol: 'VTI.US', assetType: 'etf', market: 'US', currency: 'USD', action: 'buy', quantity: 10, price: 100, fee: 0,
    date: new Date('2026-01-05T00:00:00.000Z'), updatedAt: new Date('2026-01-05T00:00:00.000Z'), ...overrides
  };
}

function freshWorld(t, transactions = [], hooks = {}) {
  const asset = (id, symbol, market, currency) => ({ _id: `64b000000000000000000b0${id}`, symbol, type: 'etf', market, currency, active: true });
  const world = installImportWorld(t, {
    portfolios: [{ _id: PORTFOLIO_A, name: '合成组合 A' }, { _id: PORTFOLIO_B, name: '合成组合 B' }],
    assets: [asset(1, 'VTI.US', 'US', 'USD'), asset(2, 'XEQ.TO', 'CA', 'CAD'), asset(3, 'XEQ.US', 'US', 'USD')],
    sourceAccounts: [
      completeAccount(A, { alias: '合成账户 甲', portfolioId: PORTFOLIO_A }),
      completeAccount(B, { alias: '合成账户 乙', portfolioId: PORTFOLIO_A }),
      completeAccount(C, { alias: '合成账户 丙', portfolioId: PORTFOLIO_B }),
      { _id: D, temporaryName: '券商账户 4827', portfolioId: null }
    ],
    transactions
  }, hooks);
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  return world;
}

let requests = 0;
const requestId = () => `request-${String(requests += 1).padStart(6, '0')}`;
const VTI = { symbol: 'VTI.US', quantity: 4, date: '2026-03-02' };

const previewTransfer = (from, input) => call('POST', `/api/source-accounts/${from}/transfers/preview`, input);
const confirmTransfer = (from, input) => call('POST', `/api/source-accounts/${from}/transfers`, input);

/** 预览并给出可直接确认（也可原样重试）的请求体。 */
async function prepared(from, to, input = {}) {
  const payload = { ...VTI, ...input, counterpartAccountId: to };
  const { status, body } = await previewTransfer(from, payload);
  assert.equal(status, 200, JSON.stringify(body));
  return { preview: body.data, request: { ...payload, previewToken: body.data.previewToken, requestId: requestId() } };
}

async function transfer(from, to, input) {
  const { preview, request } = await prepared(from, to, input);
  const response = await confirmTransfer(from, request);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return { preview, request, result: response.body.data };
}

async function read(accountId, resource) {
  const response = await call('GET', `/api/source-accounts/${accountId}/${resource}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}
const positionOf = async (accountId, symbol = 'VTI.US') =>
  (await read(accountId, 'positions')).positions.find(item => item.symbol === symbol) || null;
const legsIn = world => world.transactions.filter(tx => tx.action.startsWith('transfer_'));

// ── 入账与归属 ──

for (const [label, from, to] of [['同组合', A, B], ['跨组合', A, C], ['转入未分配且资料待补的账户', A, D], ['从未分配账户转出', D, A]]) {
  test(`${label}：只给出对方账户，两侧账本各记一端并互指对方，承接转出前平均成本`, async (t) => {
    const world = freshWorld(t, [buy(from), buy(from, { price: 200, date: new Date('2026-01-06') })]);
    const { preview } = await transfer(from, to, { quantity: 5, notes: '合成划转' });
    assert.deepEqual(
      [preview.removedCost, preview.carryCost, preview.carryCostCurrency, preview.carryCostSource, preview.quantityBefore, preview.quantityAfter],
      [750, 750, 'USD', 'carried', 20, 15]
    );

    const [out] = (await read(from, 'transactions')).filter(tx => tx.action === 'transfer_out');
    const [inn] = (await read(to, 'transactions')).filter(tx => tx.action === 'transfer_in');
    assert.deepEqual([out.transfer.counterpartSourceAccountId, inn.transfer.counterpartSourceAccountId], [to, from]);
    assert.equal(out.pairGroupId, inn.pairGroupId);
    assert.deepEqual([out.source.kind, inn.source.kind, out.notes, inn.notes], ['manual', 'manual', '合成划转', '合成划转']);
    assert.deepEqual([out.date.slice(0, 10), inn.date.slice(0, 10)], ['2026-03-02', '2026-03-02']);

    const [sender, receiver] = [await positionOf(from), await positionOf(to)];
    assert.deepEqual([sender.quantity, sender.remainingCost, sender.realizedPnl], [15, 2250, 0]);
    assert.deepEqual([receiver.quantity, receiver.remainingCost, receiver.avgCost, receiver.realizedPnl], [5, 750, 150, 0]);
    // 划转没有现金效果：转出方仍只有两笔买入的现金，转入方没有现金行
    assert.equal((await read(from, 'cash')).currencies[0].balance, -3000);
    assert.deepEqual((await read(to, 'cash')).currencies, []);
    assert.deepEqual(world.ledgerLocks, []);
  });
}

test('只按出账账户核对份额：同组合的其他账户（含对方账户）持仓再多也不能替它转出', async (t) => {
  const world = freshWorld(t, [buy(A, { quantity: 3 }), buy(B, { quantity: 100 })]);
  const payload = { ...VTI, counterpartAccountId: B };
  for (const response of [
    await previewTransfer(A, payload),
    await confirmTransfer(A, { ...payload, previewToken: 'x'.repeat(64), requestId: requestId() })
  ]) {
    assert.deepEqual([response.status, response.body.code], [400, 'TRANSFER_INSUFFICIENT_POSITION'], JSON.stringify(response.body));
    assert.match(response.body.message, /合成账户 甲/);
  }
  assert.equal(legsIn(world).length, 0);
  // 转出日之后才买入的份额同样不可用
  world.transactions.push(buy(A, { quantity: 50, date: new Date('2026-06-01') }));
  assert.equal((await previewTransfer(A, payload)).body.code, 'TRANSFER_INSUFFICIENT_POSITION');
});

test('跨币种：缺转入成本与换算依据时不能确认；补其中一项后按既有规则承接', async (t) => {
  const world = freshWorld(t, [buy(A, { symbol: 'XEQ.TO', market: 'CA', currency: 'CAD', price: 30 })]);
  const cross = { symbol: 'XEQ.TO', toSymbol: 'XEQ.US', quantity: 10 };
  const { preview, request } = await prepared(A, C, cross);
  assert.deepEqual(
    [preview.crossCurrency, preview.removedCost, preview.removedCostCurrency, preview.carryCost, preview.carryCostCurrency, preview.requires],
    [true, 300, 'CAD', null, 'USD', ['transferCost', 'fxRate']]
  );
  const refused = await confirmTransfer(A, request);
  assert.deepEqual([refused.status, refused.body.code], [422, 'TRANSFER_COST_REQUIRED']);
  assert.equal(legsIn(world).length, 0);

  const byRate = (await prepared(A, C, { ...cross, fxRate: 0.75 })).preview;
  assert.deepEqual([byRate.carryCost, byRate.carryCostSource, byRate.fxRate, byRate.requires], [225, 'fx', 0.75, []]);
  await transfer(A, C, { ...cross, transferCost: 230 });
  const received = await positionOf(C, 'XEQ.US');
  assert.deepEqual([received.quantity, received.remainingCost, received.currency], [10, 230, 'USD']);
  assert.equal(await positionOf(A, 'XEQ.TO'), null);
  assert.equal(legsIn(world).find(tx => tx.action === 'transfer_in').carryCostSource, 'user');
});

test('无效请求：一律拒绝且不写入', async (t) => {
  const world = freshWorld(t, [buy(A)]);
  const { request } = await prepared(A, B);
  for (const [change, status, code] of [
    [{ counterpartAccountId: A }, 400, 'TRANSFER_SAME_ACCOUNT'],
    [{ counterpartAccountId: undefined }, 400, 'INVALID_SOURCE_ACCOUNT_ID'],
    [{ counterpartAccountId: '64b000000000000000000dff' }, 404, 'SOURCE_ACCOUNT_NOT_FOUND'],
    [{ toSymbol: 'XEQ.US' }, 400, 'TRANSFER_PAIR_INVALID'],
    [{ symbol: 'NONE.US' }, 404, 'ASSET_NOT_FOUND'],
    [{ quantity: 0 }, 400, 'INVALID_QUANTITY'],
    [{ quantity: -1 }, 400, 'INVALID_QUANTITY'],
    [{ date: '2026-02-30' }, 400, 'INVALID_DATE'],
    [{ date: undefined }, 400, 'INVALID_DATE'],
    [{ fxRate: -1 }, 400, 'TRANSFER_COST_INVALID'],
    [{ sourceAccountId: B }, 400, 'SOURCE_ACCOUNT_MISMATCH'],
    [{ portfolioId: PORTFOLIO_B }, 400, 'PORTFOLIO_ID_IMMUTABLE'],
    [{ requestId: undefined }, 400, 'REQUEST_ID_REQUIRED'],
    [{ previewToken: undefined }, 400, 'PREVIEW_REQUIRED']
  ]) {
    const response = await confirmTransfer(A, { ...request, ...change });
    assert.deepEqual([response.status, response.body.code], [status, code], JSON.stringify([change, response.body]));
  }
  assert.equal(world.transactions.length, 1);
  assert.equal(world.importBatches.length, 0);
});

// ── 重试与并发 ──

test('确认已入账但页面没收到结果：带同一 requestId 重新核对时认出已入账，不再当作新划转', async (t) => {
  const world = freshWorld(t, [buy(A, { quantity: 4 })]);
  const { request, result } = await transfer(A, B);
  const { previewToken, ...input } = request;
  // 份额已经转完：不认请求号的话这里只会报份额不足
  const again = await previewTransfer(A, input);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.data.alreadyRecorded.id, result.id);
  assert.equal(again.body.data.previewToken, undefined);
  const changed = await previewTransfer(A, { ...input, quantity: 1 });
  assert.deepEqual([changed.status, changed.body.code], [409, 'REQUEST_ID_REUSED']);
  assert.equal(legsIn(world).length, 2);
});

test('重复提交同一请求：返回首次结果，不再写入；同一请求号换了内容则拒绝', async (t) => {
  const world = freshWorld(t, [buy(A)]);
  const { request, result } = await transfer(A, B);
  const again = await confirmTransfer(A, request);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.data.replayed, true);
  assert.deepEqual(again.body.data.transactions.map(tx => tx._id), result.transactions.map(tx => tx._id));
  for (const change of [{ quantity: 2 }, { counterpartAccountId: C }]) {
    const changed = await confirmTransfer(A, { ...request, ...change });
    assert.deepEqual([changed.status, changed.body.code], [409, 'REQUEST_ID_REUSED']);
  }
  assert.equal(legsIn(world).length, 2);

  // 入账后又被删除：迟到的重试不会让它重新出现
  assert.equal((await call('DELETE', `/api/source-accounts/${A}/transactions/${result.transactions[0]._id}`)).status, 200);
  const late = await confirmTransfer(A, request);
  assert.deepEqual([late.status, late.body.code], [409, 'TRANSFER_ALREADY_DELETED']);
  assert.equal(legsIn(world).length, 0);
});

test('同一请求并发确认只入账一次；另一窗口基于旧账本的确认须重新预览', async (t) => {
  const world = freshWorld(t, [buy(A)]);
  const first = (await prepared(A, B)).request;
  const otherTab = (await prepared(A, B)).request;
  const results = await Promise.all([first, first, first].map(request => confirmTransfer(A, request)));
  assert.deepEqual(results.map(item => item.status).sort(), [200, 200, 201], JSON.stringify(results.map(item => item.body)));
  const stale = await confirmTransfer(A, otherTab);
  assert.deepEqual([stale.status, stale.body.code], [409, 'PREVIEW_STALE']);
  assert.equal(legsIn(world).length, 2);
});

test('入账中断：翻转前整体回滚、翻转后向前补完，用同一请求重试都恰好一对', async (t) => {
  let fail = false;
  const world = freshWorld(t, [buy(A)], { beforeFlip: async () => { if (fail) throw new Error('injected interruption'); } });
  const { request } = await prepared(A, B);
  fail = true;
  assert.equal((await confirmTransfer(A, request)).status, 500);
  assert.equal(legsIn(world).length, 0);
  assert.deepEqual([world.importBatches[0].status, world.ledgerLocks], ['rolled_back', []]);
  fail = false;
  assert.equal((await confirmTransfer(A, request)).status, 201);
  assert.equal((await confirmTransfer(A, request)).status, 200);
  assert.deepEqual(legsIn(world).map(tx => tx.status), ['committed', 'committed']);
});

test('进程崩溃后租约到期：同一请求重试先恢复遗留批次，结果仍是一对', async (t) => {
  for (const flipped of [false, true]) {
    await t.test(flipped ? '两端已翻转' : '两端仍不可见', async (t2) => {
      const world = freshWorld(t2, [buy(A)]);
      const { request } = await transfer(A, B);
      // 把已完成的划转改回崩溃当时的样子
      const [batch] = world.importBatches;
      batch.status = 'committing';
      delete batch.phase;
      if (!flipped) legsIn(world).forEach(tx => { tx.status = 'pending'; });
      for (const id of [A, B]) {
        world.ledgerLocks.push({ _id: `account:${id}`, owner: 'dead', kind: 'transfer', importBatchId: batch._id, expiresAt: new Date(Date.now() - 1) });
      }
      const retried = await confirmTransfer(A, request);
      assert.equal(retried.status, flipped ? 200 : 201, JSON.stringify(retried.body));
      assert.deepEqual(legsIn(world).map(tx => tx.status), ['committed', 'committed']);
      assert.equal(batch.status, flipped ? 'committed' : 'rolled_back');
    });
  }
});

test('对方账户正被占用：不写入任何一端，也不留下本账户的锁', async (t) => {
  const world = freshWorld(t, [buy(A)]);
  const { request } = await prepared(A, B);
  const peer = { _id: `account:${B}`, owner: 'peer', kind: 'manual', expiresAt: new Date(Date.now() + 60_000) };
  world.ledgerLocks.push(peer);
  const response = await confirmTransfer(A, request);
  assert.deepEqual([response.status, response.body.code], [409, 'ACCOUNT_LEDGER_BUSY']);
  assert.equal(legsIn(world).length, 0);
  assert.deepEqual(world.ledgerLocks, [peer]);
});

// ── 成对删除 ──

const remove = (accountId, txId) => call('DELETE', `/api/source-accounts/${accountId}/transactions/${txId}`);

test('删除划转的一端：两端一起删除并留下日志；重复删除返回同一结果', async (t) => {
  const world = freshWorld(t, [buy(A)]);
  const { result } = await transfer(A, B);
  const [out, inn] = result.transactions.map(tx => tx._id);
  const first = await remove(B, inn);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual([first.body.data.deletedIds.sort(), first.body.data.accountIds.sort()], [[out, inn].sort(), [A, B]]);
  assert.equal(legsIn(world).length, 0);
  // 响应丢失后重试：任一端都得到「已删除」，不是 404
  for (const [accountId, id] of [[B, inn], [A, out]]) {
    const again = await remove(accountId, id);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.deepEqual(again.body.data.deletedIds.sort(), [out, inn].sort());
  }
  // 不能借此探得其他账户的流水
  assert.equal((await remove(C, inn)).status, 404);
  assert.equal((await positionOf(A)).quantity, 10);
});

for (const [label, survivor] of [['只剩转出端', 'out'], ['只剩转入端', 'in'], ['两端都还在', null]]) {
  test(`成对删除中断（${label}）：从任一账户重试都补完删除，不留单边`, async (t) => {
    const world = freshWorld(t, [buy(A)]);
    const { result } = await transfer(A, B);
    const ids = { out: result.transactions[0]._id, in: result.transactions[1]._id };
    // 日志已落库、删除只完成一部分时数据库或进程崩溃，租约已到期
    const batchId = '64b000000000000000000f01';
    world.importBatches.push({ _id: batchId, kind: 'deletion', status: 'committing', sourceAccountId: A, accountIds: [A, B], deletes: [ids.out, ids.in] });
    for (const id of [A, B]) {
      world.ledgerLocks.push({ _id: `account:${id}`, owner: 'dead', kind: 'deletion', importBatchId: batchId, expiresAt: new Date(Date.now() - 1) });
    }
    if (survivor) world.transactions.splice(world.transactions.findIndex(tx => tx._id === ids[survivor === 'out' ? 'in' : 'out']), 1);

    const retried = await remove(B, ids.in);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(legsIn(world).length, 0);
    assert.equal(world.importBatches.find(item => item._id === batchId).status, 'committed');
    assert.deepEqual(world.ledgerLocks, []);
  });
}

test('成对删除中断后不重试：下一次对任一账户的写入先补完删除', async (t) => {
  const world = freshWorld(t, [buy(A)]);
  const { result } = await transfer(A, B);
  const [out, inn] = result.transactions.map(tx => tx._id);
  const batchId = '64b000000000000000000f02';
  world.importBatches.push({ _id: batchId, kind: 'deletion', status: 'committing', sourceAccountId: A, accountIds: [A, B], deletes: [out, inn] });
  world.ledgerLocks.push({ _id: `account:${B}`, owner: 'dead', kind: 'deletion', importBatchId: batchId, expiresAt: new Date(Date.now() - 1) });
  const written = await call('POST', `/api/source-accounts/${B}/transactions`, { symbol: 'VTI.US', action: 'buy', quantity: 1, price: 1, date: '2026-04-01' });
  assert.equal(written.status, 201, JSON.stringify(written.body));
  assert.equal(legsIn(world).length, 0);
});

test('删除一端会使对方账户超卖：拒绝，两端保留，不登记删除', async (t) => {
  const world = freshWorld(t, [buy(A)]);
  const { result } = await transfer(A, B);
  world.transactions.push(buy(B, { action: 'sell', quantity: 4, date: new Date('2026-04-01') }));
  const refused = await remove(A, result.transactions[0]._id);
  assert.deepEqual([refused.status, refused.body.code], [400, 'INSUFFICIENT_POSITION']);
  assert.equal(legsIn(world).length, 2);
  assert.equal(world.importBatches.filter(item => item.kind === 'deletion').length, 0);
});

// ── 导入的一端：按账户配对 ──

const HEADER = 'activity_type,trade_date,source_row,symbol,market,quantity,unit_price,cash_currency,transfer_cost';
function report(row) {
  const base = { activity_type: 'transfer_out', trade_date: '2026-03-02', source_row: '7', symbol: 'VTI', market: 'US', cash_currency: 'USD' };
  return { format: 'standard', file: { name: 'synthetic.csv', content: [HEADER, HEADER.split(',').map(key => ({ ...base, ...row })[key] ?? '').join(',')].join('\n') } };
}
const OUT_ROW = { quantity: '-4' };
const IN_ROW = { activity_type: 'transfer_in', trade_date: '2026-03-03', source_row: '3', quantity: '4' };

async function previewReport(accountId, row, extra = {}) {
  const input = { ...report(row), ...extra };
  const { status, body } = await call('POST', importPath(accountId, 'preview'), input);
  assert.equal(status, 200, JSON.stringify(body));
  return { input, data: body.data, row: body.data.rows[0] };
}

async function importReport(accountId, row, extra) {
  const { input, data } = await previewReport(accountId, row, extra);
  const response = await call('POST', importPath(accountId, 'commit'), commitBody(accountId, input, data));
  assert.equal(response.status, 201, JSON.stringify([response.body, data.blockingReasons]));
  return response.body.data;
}
const stagedLegs = async () => (await call('GET', '/api/transactions/import/transfers')).body.data;

for (const [label, first, second] of [['转出端先到', [A, OUT_ROW], [D, IN_ROW]], ['转入端先到', [D, IN_ROW], [A, OUT_ROW]]]) {
  test(`${label}（对方未分配）：先到端暂存不入账，后到端确认时两端从各自账户成对写入并保留各自来源`, async (t) => {
    const world = freshWorld(t, [buy(A)]);
    Object.assign(world.sourceAccounts[3], completeAccount(D, { alias: '合成账户 丁' }));
    await importReport(...first);
    assert.equal(legsIn(world).length, 0);
    assert.deepEqual((await stagedLegs()).map(leg => [leg.sourceAccountId, leg.pairing]), [[first[0], 'WAITING']]);
    await importReport(...second);
    const [out, inn] = ['transfer_out', 'transfer_in'].map(action => legsIn(world).find(tx => tx.action === action));
    assert.deepEqual([String(out.sourceAccountId), out.source.rowNumber, String(inn.sourceAccountId), inn.source.rowNumber], [A, 7, D, 3]);
    assert.equal(inn.carryCost, 400);
    assert.equal(legsIn(world).length, 2);
    assert.deepEqual(await stagedLegs(), []);
  });
}

test('同账户同标的的一出一入不是一笔划转：没有组号时不互相配对', async (t) => {
  freshWorld(t, [buy(A)]);
  await importReport(A, OUT_ROW);
  const { row } = await previewReport(A, IN_ROW);
  assert.deepEqual([row.disposition, row.code], ['stage', 'TRANSFER_AWAITING_COUNTERPART']);
});

test('没有归属账户的旧暂存端：照常列出并说明处理，导入另一端时给出提示；补上账户后重新导入即可配对', async (t) => {
  const world = freshWorld(t, [buy(A)]);
  await importReport(A, OUT_ROW);
  delete world.transferLegs[0].sourceAccountId; // 迁移前的旧记录
  const [legacy] = await stagedLegs();
  assert.deepEqual([legacy.sourceAccountId, legacy.pairing], [null, 'ACCOUNT_MISSING']);

  const waiting = await previewReport(B, IN_ROW);
  assert.equal(waiting.row.disposition, 'stage');
  assert.match(waiting.row.reason, /没有归属账户的旧暂存/);
  await importReport(B, IN_ROW);

  world.transferLegs[0].sourceAccountId = A; // 迁移补上归属
  assert.deepEqual((await stagedLegs()).map(leg => leg.pairing), ['READY', 'READY']);
  const ready = await previewReport(B, IN_ROW);
  assert.deepEqual([ready.row.disposition, ready.row.transfer.partner.sourceAccountId], ['add', A], JSON.stringify(ready.row));
  await importReport(B, IN_ROW);
  assert.deepEqual(legsIn(world).map(tx => [tx.action, String(tx.sourceAccountId)]).sort(), [['transfer_in', B], ['transfer_out', A]]);
  assert.deepEqual(world.transferLegs.map(leg => leg.status), ['committed', 'committed']);
  assert.deepEqual(await stagedLegs(), []);
  assert.equal((await previewReport(B, IN_ROW)).row.code, 'ALREADY_IMPORTED');
});

test('两端都已暂存、配对入账时中断：两条暂存都恢复，重试后恰好一对', async (t) => {
  let fail = false;
  const world = freshWorld(t, [buy(A)], { beforeFlip: async () => { if (fail) throw new Error('injected interruption'); } });
  await importReport(A, OUT_ROW);
  world.transferLegs[0].status = 'discarded';
  await importReport(B, IN_ROW);
  world.transferLegs[0].status = 'staged'; // 两个账户同时各自导入时可能两端都进了暂存
  const { input, data } = await previewReport(B, IN_ROW);
  fail = true;
  assert.equal((await call('POST', importPath(B, 'commit'), commitBody(B, input, data))).status, 500);
  assert.deepEqual(world.transferLegs.map(leg => leg.status), ['staged', 'staged']);
  assert.equal(legsIn(world).length, 0);
  fail = false;
  await importReport(B, IN_ROW);
  assert.equal(legsIn(world).length, 2);
});

// ── 直接划转与报表导入指向同一笔 ──

test('直接划转后再导入含同一笔的报表：要求核对，跳过则不重复，确认是另一笔才继续', async (t) => {
  const world = freshWorld(t, [buy(A)]);
  await transfer(A, B);
  for (const [accountId, row] of [[A, OUT_ROW], [B, IN_ROW]]) {
    const checked = await previewReport(accountId, row);
    assert.deepEqual([checked.row.disposition, checked.row.code, checked.row.options], ['review', 'TRANSFER_ALREADY_RECORDED', ['skip', 'add']]);
    assert.equal(checked.row.transfer.recorded.length, 1);
    const key = checked.row.rowKey;
    assert.equal((await previewReport(accountId, row, { resolutions: { [key]: { action: 'skip' } } })).row.disposition, 'skip');
    assert.equal((await previewReport(accountId, row, { resolutions: { [key]: { action: 'add' } } })).row.disposition, 'stage');
  }
  assert.equal(legsIn(world).length, 2);
  // 份额不同或日期相距较远的不是同一笔
  assert.equal((await previewReport(A, { quantity: '-3' })).row.disposition, 'stage');
  assert.equal((await previewReport(A, { ...OUT_ROW, trade_date: '2026-05-02' })).row.disposition, 'stage');
});

test('直接划转前已有相同的暂存端：预览给出提示，避免之后重复入账', async (t) => {
  const world = freshWorld(t, [buy(A)]);
  await importReport(A, OUT_ROW);
  assert.deepEqual((await prepared(A, B)).preview.warnings.map(item => item.code), ['TRANSFER_STAGED_EXISTS']);
  assert.deepEqual((await prepared(A, B, { quantity: 3 })).preview.warnings, []);
  // 反方向的划转与它无关
  world.transactions.push(buy(B));
  assert.deepEqual((await prepared(B, A)).preview.warnings, []);
});

// ── 迁移写入边界（TASK-123） ──

function setBoundary(t, state) {
  const boundary = { state };
  t.mock.method(LedgerWriteBoundary, 'findById', () => ({ lean: async () => ({ _id: 'ledger', ...boundary }) }));
  return boundary;
}

test('迁移冻结期间：可以核对划转，但确认返回 423 且两端都不写入；放行后同一请求照常入账', async (t) => {
  const world = freshWorld(t, [buy(A)]);
  const boundary = setBoundary(t, 'frozen');
  const { request } = await prepared(A, C);
  const refused = await confirmTransfer(A, request);
  assert.equal(refused.status, 423);
  assert.equal(refused.body.code, 'LEDGER_WRITE_FROZEN');
  assert.deepEqual([legsIn(world).length, world.importBatches.length, world.ledgerLocks.length], [0, 0, 0]);

  boundary.state = 'draining';
  assert.equal((await confirmTransfer(A, request)).status, 423, '收尾阶段不接受新的划转');
  boundary.state = 'open';
  assert.equal((await confirmTransfer(A, request)).status, 201);
  assert.equal(legsIn(world).length, 2);
});

test('迁移冻结期间：删除划转的一端返回 423，两端都保留', async (t) => {
  const world = freshWorld(t, [buy(A)]);
  const { result } = await transfer(A, C);
  setBoundary(t, 'frozen');
  const refused = await call('DELETE', `/api/source-accounts/${C}/transactions/${result.transactions[1]._id}`);
  assert.equal(refused.status, 423);
  assert.equal(refused.body.code, 'LEDGER_WRITE_FROZEN');
  assert.equal(legsIn(world).length, 2);
  assert.equal(world.importBatches.filter(batch => batch.kind === 'deletion').length, 0);
});
