// server/test/integration/accountImport.api.test.js
//
// TASK-119（Spec #115 AC-03、R2）：从券商账户发起报表导入。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 的内存替身，不连接 MongoDB。全部为合成数据。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-transaction-import-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const marketData = require('@portomind/shared/services/marketData.service');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const { completeAccount, importPath, commitBody } = require('../helpers/accountImport');

const PORTFOLIO_A = '64b000000000000000000a01';
const PORTFOLIO_B = '64b000000000000000000a02';
const ASSIGNED = '64b000000000000000000d01';
const UNASSIGNED = '64b000000000000000000d02';
const PENDING = '64b000000000000000000d03';
const NUMBER = 'SYN-000-4827';
const OTHER_NUMBER = 'SYN-000-9135';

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

const HEADER = 'activity_type,trade_date,external_id,account_number,symbol,market,quantity,unit_price,cash_currency,commission';

function csv(rows) {
  const base = {
    activity_type: 'buy', trade_date: '2026-01-05', external_id: '', account_number: NUMBER, symbol: 'VTI', market: 'US',
    quantity: '1', unit_price: '100', cash_currency: 'USD', commission: '0'
  };
  return [HEADER, ...rows.map(row => HEADER.split(',').map(key => ({ ...base, ...row })[key]).join(','))].join('\n');
}

const file = rows => ({ format: 'standard', file: { name: 'synthetic.csv', content: csv(rows) } });

function freshWorld(t, extra = {}, hooks = {}) {
  const world = installImportWorld(t, {
    portfolios: [
      { _id: PORTFOLIO_A, name: '合成组合 A', currency: 'USD' },
      { _id: PORTFOLIO_B, name: '合成组合 B', currency: 'USD' }
    ],
    assets: [{ _id: '64b000000000000000000b01', symbol: 'VTI.US', type: 'etf', market: 'US', currency: 'USD', active: true }],
    sourceAccounts: [
      completeAccount(ASSIGNED, { accountNumber: NUMBER, alias: '合成账户 甲', portfolioId: PORTFOLIO_A }),
      completeAccount(UNASSIGNED, { accountNumber: OTHER_NUMBER, alias: '合成账户 乙' }),
      { _id: PENDING, temporaryName: '券商账户 1234', portfolioId: PORTFOLIO_A, portfolioIds: [] }
    ],
    ...extra
  }, hooks);
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  return world;
}

async function preview(accountId, input) {
  const response = await call('POST', importPath(accountId, 'preview'), input);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

const commit = (accountId, input, data) => call('POST', importPath(accountId, 'commit'), commitBody(accountId, input, data));

async function importRows(accountId, rows) {
  const input = file(rows);
  const data = await preview(accountId, input);
  const response = await commit(accountId, input, data);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return { input, preview: data, result: response.body.data };
}

async function accountRows(accountId) {
  const response = await call('GET', `/api/source-accounts/${accountId}/transactions`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

const codesOf = data => data.rows.map(row => [row.disposition, row.code]);

// ── 只记入当前账户 ──

test('已归属与未分配账户分别导入：预览显示当前账户，流水只记入该账户，不写组合归属', async (t) => {
  const world = freshWorld(t);
  const first = await importRows(ASSIGNED, [{ external_id: 'A-1' }]);
  const { sourceAccount, accountCheck } = first.preview;
  assert.deepEqual(
    [sourceAccount.id, sourceAccount.alias, sourceAccount.accountKeyLast4, sourceAccount.portfolioName],
    [ASSIGNED, '合成账户 甲', '4827', '合成组合 A']
  );
  assert.deepEqual([accountCheck.status, accountCheck.requiresConfirmation], ['matched', false]);
  const second = await importRows(UNASSIGNED, [{ external_id: 'B-1', account_number: OTHER_NUMBER }]);
  assert.equal(second.preview.sourceAccount.portfolioId, null);

  assert.deepEqual((await accountRows(ASSIGNED)).map(tx => tx.source.externalId), ['A-1']);
  assert.deepEqual((await accountRows(UNASSIGNED)).map(tx => tx.source.externalId), ['B-1']);
  assert.ok(world.transactions.every(tx => tx.portfolioId === undefined));
  assert.equal(world.sourceAccounts.length, 3, '导入不新建账户');
  const stored = JSON.stringify([world, first.preview, first.result]);
  assert.ok(!stored.includes(NUMBER) && !stored.includes(NUMBER.replaceAll('-', '')), '完整标识不落库、不回显');
});

test('请求体中的账户或组合标识：与路由不一致一律拒绝，不静默忽略', async (t) => {
  const world = freshWorld(t);
  const input = file([{ external_id: 'A-1' }]);
  const data = await preview(ASSIGNED, input);
  for (const extra of [
    { sourceAccountId: UNASSIGNED }, { sourceAccount: { id: UNASSIGNED } },
    { sourceAccount: { broker: 'other', alias: '新账户' } }, { confirmedAccountId: UNASSIGNED }
  ]) {
    const previewed = await call('POST', importPath(ASSIGNED, 'preview'), { ...input, ...extra });
    assert.deepEqual([previewed.status, previewed.body.code], [400, 'SOURCE_ACCOUNT_MISMATCH']);
    const committed = await call('POST', importPath(ASSIGNED, 'commit'), { ...commitBody(ASSIGNED, input, data), ...extra });
    assert.deepEqual([committed.status, committed.body.code], [400, 'SOURCE_ACCOUNT_MISMATCH']);
  }
  const withPortfolio = await call('POST', importPath(ASSIGNED, 'preview'), { ...input, portfolioId: PORTFOLIO_B });
  assert.deepEqual([withPortfolio.status, withPortfolio.body.code], [400, 'PORTFOLIO_ID_IMMUTABLE']);
  assert.equal(world.transactions.length, 0);
  assert.equal(world.importBatches.length, 0);
});

test('账户不存在 404；旧组合导入入口停写 410，模板与格式说明仍可用', async (t) => {
  const world = freshWorld(t);
  const input = file([{ external_id: 'A-1' }]);
  const missing = await call('POST', importPath('64b000000000000000000dff', 'preview'), input);
  assert.deepEqual([missing.status, missing.body.code], [404, 'SOURCE_ACCOUNT_NOT_FOUND']);
  for (const step of ['preview', 'commit']) {
    const retired = await call('POST', `/api/transactions/import/${step}`, { ...input, portfolioId: PORTFOLIO_A, sourceAccount: { id: ASSIGNED } });
    assert.deepEqual([retired.status, retired.body.code], [410, 'PORTFOLIO_WRITE_RETIRED']);
  }
  assert.equal((await call('GET', '/api/transactions/import/format')).status, 200);
  assert.equal(world.transactions.length, 0);
});

test('报表请求体上限只对导入入口放宽到 2mb', async (t) => {
  freshWorld(t);
  const padding = 'x'.repeat(300 * 1024);
  const imported = await call('POST', importPath(ASSIGNED, 'preview'), { ...file([{ external_id: 'A-1' }]), padding });
  assert.equal(imported.status, 200);
  const manual = await call('POST', `/api/source-accounts/${ASSIGNED}/transactions`, { padding });
  assert.equal(manual.status, 413);
});

// ── 资料待补 ──

test('资料待补的账户：预览与确认都拒绝并列出待补字段，补齐后可以导入', async (t) => {
  const world = freshWorld(t);
  const input = file([{ external_id: 'P-1', account_number: 'SYN-777-1234' }]);
  for (const [step, body] of [['preview', input], ['commit', { ...input, previewToken: 'x', ledgerFingerprint: 'y' }]]) {
    const response = await call('POST', importPath(PENDING, step), body);
    assert.deepEqual([response.status, response.body.code], [409, 'SOURCE_ACCOUNT_PROFILE_PENDING']);
    assert.deepEqual([...response.body.details.missingFields].sort(), ['accountNumber', 'alias', 'broker']);
  }
  assert.equal(world.transactions.length, 0);

  const patched = await call('PATCH', `/api/source-accounts/${PENDING}`, { broker: 'other', accountNumber: 'SYN-777-1234', alias: '合成账户 丙' });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  await importRows(PENDING, [{ external_id: 'P-1', account_number: 'SYN-777-1234' }]);
  assert.equal((await accountRows(PENDING)).length, 1);
});

// ── 标识核对 ──

test('报表标识属于另一个账户：阻止入账，提示并给出正确账户', async (t) => {
  const world = freshWorld(t);
  const input = file([{ external_id: 'B-1', account_number: OTHER_NUMBER }]);
  const response = await call('POST', importPath(ASSIGNED, 'preview'), input);
  assert.deepEqual([response.status, response.body.code], [400, 'SOURCE_ACCOUNT_MISMATCH']);
  assert.deepEqual(
    response.body.details.accounts.map(item => [item.id, item.alias, item.accountKeyLast4]),
    [[UNASSIGNED, '合成账户 乙', '9135']]
  );
  assert.match(response.body.message, /合成账户 乙/);
  // 只回显末 4 位
  assert.ok(!/0009135|000-9135/.test(JSON.stringify(response.body)));
  assert.equal(world.transactions.length, 0);
});

test('报表标识不属于任何已有账户，或报表来自其他券商：阻止入账并提示核对或新建', async (t) => {
  const world = freshWorld(t, {
    sourceAccounts: [completeAccount(ASSIGNED, { broker: 'ibkr', accountNumber: NUMBER })]
  });
  const unknown = await call('POST', importPath(ASSIGNED, 'preview'), file([{ account_number: 'SYN-555-0001' }]));
  assert.deepEqual([unknown.status, unknown.body.code, unknown.body.details.accounts], [400, 'SOURCE_ACCOUNT_MISMATCH', []]);
  assert.match(unknown.body.message, /新建该券商账户/);
  const otherBroker = await call('POST', importPath(ASSIGNED, 'preview'), {
    format: 'wealthsimple',
    file: {
      name: 'synthetic.csv',
      content: 'transaction_date,settlement_date,account_id,account_type,activity_type,activity_sub_type,direction,symbol,name,currency,quantity,unit_price,commission,net_cash_amount\n' +
        '2026-01-05,2026-01-06,SYN0004827,TFSA,Trade,BUY,LONG,VTI,SYN ETF,USD,1,100,0,-100'
    }
  });
  assert.deepEqual([otherBroker.status, otherBroker.body.code], [400, 'SOURCE_ACCOUNT_MISMATCH'], JSON.stringify(otherBroker.body));
  assert.match(otherBroker.body.message, /wealthsimple/i);
  assert.equal(world.transactions.length, 0);
});

test('多账户报表：只取当前账户的行，其余标记为其他账户', async (t) => {
  freshWorld(t);
  const { preview: data } = await importRows(ASSIGNED, [
    { external_id: 'A-1' }, { external_id: 'B-1', account_number: OTHER_NUMBER }
  ]);
  assert.deepEqual(codesOf(data), [['add', null], ['skip', 'OTHER_SOURCE_ACCOUNT']]);
  assert.deepEqual(data.accountCheck.otherAccounts, [{ accountKeyLast4: '9135', rowCount: 1 }]);
  assert.deepEqual((await accountRows(ASSIGNED)).map(tx => tx.source.externalId), ['A-1']);
});

test('多账户报表：其他账户的错误行与待核对行按账户跳过，不阻塞当前账户；本账户与无法判断归属的错误行仍阻塞', async (t) => {
  freshWorld(t);
  const { preview: data } = await importRows(ASSIGNED, [
    { external_id: 'A-1' },
    { external_id: 'B-1', account_number: OTHER_NUMBER, activity_type: 'mystery' },
    { external_id: 'B-2', account_number: OTHER_NUMBER, quantity: 'abc' },
    { external_id: 'B-3', account_number: OTHER_NUMBER, symbol: 'NONE' }
  ]);
  assert.deepEqual(codesOf(data), [['add', null], ...Array(3).fill(['skip', 'OTHER_SOURCE_ACCOUNT'])]);
  assert.deepEqual(data.accountCheck.otherAccounts, [{ accountKeyLast4: '9135', rowCount: 3 }]);

  for (const number of [NUMBER, '', 'x1']) {
    const blocked = await preview(ASSIGNED, file([{ external_id: 'A-2' }, { account_number: number, activity_type: 'mystery' }]));
    assert.deepEqual([blocked.rows[1].disposition, blocked.rows[1].code, blocked.blocking], ['error', 'UNKNOWN_ACTIVITY', true], number);
    assert.equal(blocked.accountCheck.status, 'matched');
  }
});

for (const [label, number, reason] of [
  ['没有账户标识', '', /没有账户标识/],
  ['掩码标识且末尾一致', '****4827', /不完整/],
  ['只有末 4 位且一致', '4827', /不完整/]
]) {
  test(`报表${label}：预览要求确认账户，未确认不能入账`, async (t) => {
    const world = freshWorld(t);
    const input = file([{ external_id: 'A-1', account_number: number }]);
    const data = await preview(ASSIGNED, input);
    assert.deepEqual([data.accountCheck.status, data.accountCheck.requiresConfirmation, data.blocking], ['unverifiable', true, false]);
    assert.match(data.accountCheck.reason, reason);
    const unconfirmed = { ...input, previewToken: data.previewToken, ledgerFingerprint: data.ledgerFingerprint };
    const refused = await call('POST', importPath(ASSIGNED, 'commit'), unconfirmed);
    assert.deepEqual([refused.status, refused.body.code], [422, 'ACCOUNT_CONFIRMATION_REQUIRED']);
    assert.equal(world.transactions.length, 0);
    const confirmed = await call('POST', importPath(ASSIGNED, 'commit'), { ...unconfirmed, confirmedAccountId: ASSIGNED });
    assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
  });
}

test('不完整标识的末尾与账户不一致：按冲突处理，不给确认机会', async (t) => {
  const world = freshWorld(t);
  for (const number of ['****9135', '9135']) {
    const response = await call('POST', importPath(ASSIGNED, 'preview'), file([{ account_number: number }]));
    assert.deepEqual([response.status, response.body.code], [400, 'SOURCE_ACCOUNT_MISMATCH'], number);
  }
  assert.equal(world.transactions.length, 0);
});

// ── 去重以账户为界 ──

test('手工录入、迁入的旧流水与早前导入都参与识别', async (t) => {
  const base = {
    symbol: 'VTI.US', action: 'buy', quantity: 1, price: 100, currency: 'USD', date: new Date('2026-01-05T00:00:00Z'),
    dateKind: 'date', sourceAccountId: ASSIGNED, status: 'committed'
  };
  const world = freshWorld(t);
  await importRows(ASSIGNED, [{ external_id: 'OLD-1', trade_date: '2026-01-02' }]);
  const [earlier] = world.transactions;
  // 迁入的早期导入：带旧组合字段（与账户现在的归属不同）
  earlier.portfolioId = PORTFOLIO_B;
  world.transactions.push(
    // 账户下手工录入：没有 portfolioId
    { ...base, _id: '64b000000000000000000e02' },
    // 迁入的手工流水：带旧组合字段
    { ...base, _id: '64b000000000000000000e03', portfolioId: PORTFOLIO_A, date: new Date('2026-01-06T00:00:00Z') }
  );
  const data = await preview(ASSIGNED, file([
    // 行号与原报表不同：只能靠原成交编号识别
    { external_id: 'N-1' }, { external_id: 'N-2', trade_date: '2026-01-06' }, { external_id: 'OLD-1', trade_date: '2026-01-02' }
  ]));
  assert.deepEqual(data.rows.map(row => [row.disposition, row.code, row.matches[0]?.id]), [
    ['review', 'LEGACY_CANDIDATE', '64b000000000000000000e02'],
    ['review', 'LEGACY_CANDIDATE', '64b000000000000000000e03'],
    ['skip', 'ALREADY_IMPORTED', String(earlier._id)]
  ]);
});

test('账户改名后重新导入同一报表：已入账行全部识别；不同账户的相同编号互不影响', async (t) => {
  freshWorld(t);
  const rows = [{ external_id: 'X-1' }, { trade_date: '2026-01-06', quantity: '2' }];
  await importRows(ASSIGNED, rows);
  const renamed = await call('PATCH', `/api/source-accounts/${ASSIGNED}`, { alias: '改名后的账户' });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.ok((await preview(ASSIGNED, file(rows))).rows.every(row => row.disposition === 'skip'));

  // 同一编号在另一账户是另一笔成交：新增，且不改动原账户
  const before = await accountRows(ASSIGNED);
  const { preview: other } = await importRows(UNASSIGNED, [{ external_id: 'X-1', account_number: OTHER_NUMBER, quantity: '7' }]);
  assert.deepEqual(codesOf(other), [['add', null]]);
  assert.deepEqual(await accountRows(ASSIGNED), before);
  assert.deepEqual((await accountRows(UNASSIGNED)).map(tx => tx.quantity), [7]);
});

test('账户所属组合变化后：已入账行仍识别，未确认的预览仍有效', async (t) => {
  const world = freshWorld(t);
  await importRows(ASSIGNED, [{ external_id: 'X-1' }]);
  const input = file([{ external_id: 'X-1' }, { external_id: 'X-2', trade_date: '2026-01-07' }]);
  const data = await preview(ASSIGNED, input);
  world.sourceAccounts[0].portfolioId = PORTFOLIO_B;
  assert.equal((await commit(ASSIGNED, input, data)).status, 201);
  assert.deepEqual((await accountRows(ASSIGNED)).map(tx => tx.source.externalId).sort(), ['X-1', 'X-2']);
});

// ── 预览锁定 ──

test('旧口径（按组合）生成的未提交预览、其他账户的预览都不能确认', async (t) => {
  const world = freshWorld(t);
  const input = file([{ external_id: 'OLD-1' }]);
  // 由 TASK-119 之前的代码对同一账户、同一文件生成的 token 与指纹（组合口径）
  const legacy = await call('POST', importPath(ASSIGNED, 'commit'), {
    ...input,
    previewToken: '992d4f22da7eb68d9fb9904188286026b1529c1588a69297bc74e4bc6ac70062',
    ledgerFingerprint: 'f6f7a3a8f93e821b07600ee3033acf0ea02420a857601fabbec8a875210014fd'
  });
  assert.deepEqual([legacy.status, legacy.body.code], [409, 'PREVIEW_STALE']);

  // 报表没有标识时最容易误投：在甲预览、到乙提交
  const unnumbered = file([{ external_id: 'OLD-1', account_number: '' }]);
  const data = await preview(ASSIGNED, unnumbered);
  const crossed = await call('POST', importPath(UNASSIGNED, 'commit'), commitBody(UNASSIGNED, unnumbered, data));
  assert.deepEqual([crossed.status, crossed.body.code], [409, 'PREVIEW_STALE']);
  assert.equal(world.transactions.length, 0);
  assert.equal(world.ledgerLocks.length, 0);
});

test('预览后账户标识被更正、或账本新增流水：须重新预览', async (t) => {
  const world = freshWorld(t);
  const unnumbered = file([{ external_id: 'A-1', account_number: '' }]);
  const first = await preview(ASSIGNED, unnumbered);
  const patched = await call('PATCH', `/api/source-accounts/${ASSIGNED}`, { accountNumber: 'SYN-000-7777' });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  const stale = await commit(ASSIGNED, unnumbered, first);
  assert.deepEqual([stale.status, stale.body.code, stale.body.details.reason], [409, 'PREVIEW_STALE', 'INPUT_CHANGED']);

  const second = await preview(ASSIGNED, unnumbered);
  world.transactions.push({
    _id: '64b000000000000000000e09', sourceAccountId: ASSIGNED, symbol: 'VTI.US', action: 'buy', quantity: 3, price: 90,
    currency: 'USD', date: new Date('2026-01-04T00:00:00Z'), status: 'committed', updatedAt: new Date()
  });
  const changed = await commit(ASSIGNED, unnumbered, second);
  assert.deepEqual([changed.status, changed.body.code, changed.body.details.reason], [409, 'PREVIEW_STALE', 'LEDGER_CHANGED']);
  assert.equal(world.transactions.length, 1);
});

// ── 并发与崩溃恢复 ──

test('同一账户并发确认只入账一次；另一账户不受影响', async (t) => {
  const world = freshWorld(t);
  const input = file([{ external_id: 'A-1' }]);
  const otherInput = file([{ external_id: 'B-1', account_number: OTHER_NUMBER }]);
  const data = await preview(ASSIGNED, input);
  const otherData = await preview(UNASSIGNED, otherInput);
  const [one, two, other] = await Promise.all([
    commit(ASSIGNED, input, data), commit(ASSIGNED, input, data), commit(UNASSIGNED, otherInput, otherData)
  ]);
  assert.deepEqual([one.status, two.status].sort(), [201, 409]);
  assert.equal(other.status, 201);
  assert.equal(world.transactions.length, 2);
  assert.equal(world.ledgerLocks.length, 0);
});

/** 把刚完成的导入改回「流水已翻转可见、阶段尚未落盘」的中断现场：第 1 行已可见，第 2 行仍待翻转，另有一端待暂存。 */
async function crashAfterFlip(world, { lockLeft }) {
  await importRows(ASSIGNED, [{ external_id: 'A-1' }, { external_id: 'A-2' }]);
  const [batch] = world.importBatches;
  batch.status = 'committing';
  delete batch.phase;
  world.transactions[1].status = 'pending';
  world.transferLegs.push({
    _id: '64b000000000000000000f01', sourceAccountId: ASSIGNED, direction: 'out', symbol: 'VTI.US', quantity: 1,
    date: new Date('2026-01-08'), status: 'pending', stagedBatchId: batch._id
  });
  if (lockLeft) {
    world.ledgerLocks.push({
      _id: `account:${ASSIGNED}`, owner: 'crashed', kind: 'import', importBatchId: batch._id, expiresAt: new Date(Date.now() - 1000)
    });
  }
  return batch;
}

for (const lockLeft of [true, false]) {
  test(`流水已翻转但阶段未落盘时中断（${lockLeft ? '账户锁已过期' : '账户锁记录已不在'}）：下一次确认把批次补完，不回滚也不重复入账`, async (t) => {
    const world = freshWorld(t);
    const batch = await crashAfterFlip(world, { lockLeft });
    const rows = [{ external_id: 'A-1' }, { external_id: 'A-2' }, { external_id: 'A-3', trade_date: '2026-01-09' }];
    const first = await preview(ASSIGNED, file(rows));
    const refused = await commit(ASSIGNED, file(rows), first);
    assert.deepEqual([refused.status, refused.body.code], [409, 'PREVIEW_STALE'], '补完后账本已变化，须重新预览');
    assert.deepEqual([batch.status, batch.phase, world.transferLegs[0].status], ['committed', 'flipped', 'staged']);

    const { preview: second } = await importRows(ASSIGNED, rows);
    assert.deepEqual(codesOf(second).map(([disposition]) => disposition), ['skip', 'skip', 'add']);
    assert.deepEqual((await accountRows(ASSIGNED)).map(tx => tx.source.externalId).sort(), ['A-1', 'A-2', 'A-3']);
  });
}

test('另一进程正在恢复同一批次：返回中文 409，不透出内部锁错误', async (t) => {
  const world = freshWorld(t);
  const batch = await crashAfterFlip(world, { lockLeft: false });
  world.ledgerLocks.push({
    _id: `import-batch:${batch._id}`, owner: 'peer', kind: 'recovery', expiresAt: new Date(Date.now() + 60_000)
  });
  const input = file([{ external_id: 'A-9', trade_date: '2026-01-09' }]);
  const response = await commit(ASSIGNED, input, await preview(ASSIGNED, input));
  assert.deepEqual([response.status, response.body.code], [409, 'IMPORT_IN_PROGRESS']);
  assert.match(response.body.message, /正在恢复/);
  assert.equal(world.importBatches.length, 1);
  assert.equal(world.ledgerLocks.length, 1, '未写入即失败，账户锁立即释放');
});
