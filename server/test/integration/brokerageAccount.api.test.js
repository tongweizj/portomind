// server/test/integration/brokerageAccount.api.test.js
//
// TASK-117（#117，Spec #115 AC-01 / R1）：券商账户的新建、读取、编辑 / 补齐资料与删除规则。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 内存替身。全部为合成数据。
// 唯一索引与条件更新在真实 MongoDB 上的行为见 server/scripts/verify-brokerage-account.cjs。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-brokerage-account-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');

const PORTFOLIO = '64b000000000000000000d11';
const MISSING = '64b000000000000000000dff';
const NUMBER = 'SYN-0001-4827';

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
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

const create = (body) => call('POST', '/api/source-accounts', body);
const list = async () => (await call('GET', '/api/source-accounts')).body.data;
const VALID = { broker: 'questrade', alias: '合成账户 甲', accountNumber: NUMBER };

function assertNoIdentifier(value) {
  const text = JSON.stringify(value);
  for (const secret of [NUMBER, NUMBER.replaceAll('-', ''), 'accountKeyHash']) {
    assert.ok(!text.includes(secret), `响应不得包含 ${secret}`);
  }
}

test('新建账户：三项必填，类型可后补；列表与详情只给掩码标识', async (t) => {
  const world = installImportWorld(t);
  const created = await create(VALID);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const account = created.body.data;
  assert.equal(account.broker, 'questrade');
  assert.equal(account.alias, '合成账户 甲');
  assert.equal(account.accountKeyLast4, '4827');
  assert.equal(account.accountType, null);
  assert.equal(account.portfolioId, null);
  assert.equal(account.profileStatus, 'complete');
  assert.deepEqual(account.missingFields, []);

  const detail = await call('GET', `/api/source-accounts/${account.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.alias, '合成账户 甲');
  assert.equal(detail.body.data.transactionCount, 0);
  const accounts = await list();
  assert.deepEqual(accounts.map(item => item.id), [account.id]);

  assertNoIdentifier([created.body, detail.body, accounts]);
  assert.ok(!JSON.stringify(world.sourceAccounts).includes('SYN'), '完整标识不落库');
});

test('新建账户：缺项、非法券商、过短或带掩码的标识被拒绝且不写库', async (t) => {
  const world = installImportWorld(t);
  const cases = [
    [{ ...VALID, broker: undefined }, 'INVALID_BROKER'],
    [{ ...VALID, broker: 'unknown-broker' }, 'INVALID_BROKER'],
    [{ ...VALID, alias: '   ' }, 'INVALID_ALIAS'],
    [{ ...VALID, alias: '长'.repeat(61) }, 'INVALID_ALIAS'],
    [{ ...VALID, accountNumber: undefined }, 'INVALID_ACCOUNT_NUMBER'],
    [{ ...VALID, accountNumber: ' - ' }, 'INVALID_ACCOUNT_NUMBER'],
    [{ ...VALID, accountNumber: '4827' }, 'INVALID_ACCOUNT_NUMBER'],
    [{ ...VALID, accountNumber: '****4827' }, 'INVALID_ACCOUNT_NUMBER'],
    [{ ...VALID, accountNumber: 10004827 }, 'INVALID_ACCOUNT_NUMBER'],
    [{ ...VALID, accountType: '长'.repeat(61) }, 'INVALID_ACCOUNT_TYPE']
  ];
  for (const [body, code] of cases) {
    const response = await create(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.body.code, code, JSON.stringify(body));
  }
  assert.equal(world.sourceAccounts.length, 0);
});

test('相同券商与标识（忽略空格、连字符、大小写）重复或并发新建只生成一个账户，并指向已有账户', async (t) => {
  const world = installImportWorld(t);
  const results = await Promise.all([
    create(VALID),
    create({ ...VALID, alias: '合成账户 乙', accountNumber: 'syn 0001 4827' }),
    create({ ...VALID, alias: '合成账户 丙' })
  ]);
  assert.deepEqual(results.map(item => item.status).sort(), [201, 409, 409]);
  assert.equal(world.sourceAccounts.length, 1);
  const { id } = results.find(item => item.status === 201).body.data;
  for (const rejected of results.filter(item => item.status === 409)) {
    assert.equal(rejected.body.code, 'SOURCE_ACCOUNT_EXISTS');
    assert.equal(rejected.body.details.account.id, id);
    assertNoIdentifier(rejected.body);
  }
  // 不同券商的同一标识是不同账户
  assert.equal((await create({ ...VALID, broker: 'wealthsimple' })).status, 201);
});

// ── 编辑与补齐资料 ──

const HISTORY = '64b000000000000000000d31';
const LEGACY = '64b000000000000000000d21';
const TEMPORARY = '64b000000000000000000d22';

/** 一个完整的旧来源账户（含历史流水、无 portfolioId 字段）与一个迁移后资料待补的临时账户 */
async function historicalWorld(t) {
  const world = installImportWorld(t, {
    portfolios: [{ _id: PORTFOLIO, name: '合成组合', currency: 'USD' }],
    transactions: [{
      _id: HISTORY, portfolioId: PORTFOLIO, sourceAccountId: LEGACY, action: 'interest', currency: 'USD',
      cashAmount: 5, cashCurrency: 'USD', date: new Date('2026-03-02T00:00:00Z'),
      source: { kind: 'import', format: 'standard', fileName: 'synthetic.csv', rowNumber: 2, externalId: 'SYN-EXT-1' }
    }],
    sourceAccounts: [
      { _id: TEMPORARY, temporaryName: '券商账户 4827', portfolioId: PORTFOLIO, portfolioIds: [PORTFOLIO] }
    ]
  });
  const created = await create(VALID);
  const legacy = world.sourceAccounts.find(item => item._id === created.body.data.id);
  legacy._id = LEGACY;
  legacy.portfolioIds = [PORTFOLIO];
  delete legacy.portfolioId;
  return world;
}

const edit = (id, body) => call('PATCH', `/api/source-accounts/${id}`, body);
const open = async (id) => (await call('GET', `/api/source-accounts/${id}`)).body.data;

test('完整的旧来源账户可直接作为券商账户打开；改名后身份、流水与来源关联可继续回读', async (t) => {
  const world = await historicalWorld(t);
  const opened = await open(LEGACY);
  assert.equal(opened.profileStatus, 'complete');
  assert.equal(opened.portfolioId, null, '旧 portfolioIds 不推断为当前归属');
  assert.equal(opened.transactionCount, 1);

  const before = structuredClone(world.transactions);
  const renamed = await edit(LEGACY, { alias: '合成账户 新名', accountType: 'TFSA' });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal(renamed.body.data.id, LEGACY);
  assert.equal(renamed.body.data.alias, '合成账户 新名');
  assert.equal(renamed.body.data.accountType, 'TFSA');
  assert.equal(renamed.body.data.accountKeyLast4, '4827');
  assert.equal(renamed.body.data.transactionCount, 1);
  assert.deepEqual(world.transactions, before);
  // 流水列表仍以同一账户身份回读，来源信息完整
  const ledger = await call('GET', `/api/source-accounts/${LEGACY}/transactions`);
  assert.equal(ledger.status, 200, JSON.stringify(ledger.body));
  assert.equal(ledger.body.data.length, 1);
  assert.equal(ledger.body.data[0].sourceAccountId, LEGACY);
  assert.equal(ledger.body.data[0].source.externalId, 'SYN-EXT-1');

  // 改名后同一券商与标识仍识别为同一账户
  const again = await create({ ...VALID, alias: '再次新建' });
  assert.equal(again.status, 409);
  assert.equal(again.body.details.account.id, LEGACY);

  const cleared = await edit(LEGACY, { accountType: '' });
  assert.equal(cleared.body.data.accountType, null);
});

test('资料待补由缺项推导：临时名称可辨认，逐项补齐后回到正常状态', async (t) => {
  await historicalWorld(t);
  const listed = (await list()).find(item => item.id === TEMPORARY);
  assert.equal(listed.alias, '券商账户 4827');
  assert.equal(listed.profileStatus, 'pending');
  assert.deepEqual(listed.missingFields, ['broker', 'accountNumber', 'alias']);
  assert.equal(listed.portfolioId, PORTFOLIO);
  assert.equal(listed.portfolioName, '合成组合');

  // 标识哈希依赖券商，未定券商时不能单独补标识
  const noBroker = await edit(TEMPORARY, { accountNumber: 'SYN-9000-1111' });
  assert.equal(noBroker.status, 400);
  assert.equal(noBroker.body.code, 'BROKER_REQUIRED');

  const partial = (await edit(TEMPORARY, { broker: 'other' })).body.data;
  assert.equal(partial.profileStatus, 'pending');
  assert.deepEqual(partial.missingFields, ['accountNumber', 'alias']);

  // 补齐时校验相同的唯一规则
  const conflict = await edit(TEMPORARY, { broker: VALID.broker, accountNumber: VALID.accountNumber, alias: '合成账户 乙' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'SOURCE_ACCOUNT_EXISTS');
  assert.equal(conflict.body.details.account.id, LEGACY);
  assertNoIdentifier(conflict.body);
  assert.equal((await open(TEMPORARY)).alias, '券商账户 4827');

  // 沿用临时名称也算确认
  const completed = (await edit(TEMPORARY, { accountNumber: 'SYN-9000-1111', alias: '券商账户 4827' })).body.data;
  assert.equal(completed.id, TEMPORARY);
  assert.equal(completed.profileStatus, 'complete');
  assert.deepEqual(completed.missingFields, []);
  assert.equal(completed.accountKeyLast4, '1111');
  assert.equal(completed.portfolioId, PORTFOLIO);
});

test('没有写入临时名称的待补账户也有稳定的临时显示名称', async (t) => {
  installImportWorld(t, { sourceAccounts: [{ _id: TEMPORARY, portfolioIds: [] }] });
  const [first] = await list();
  assert.match(first.alias, /^券商账户 \d{4}$/);
  assert.equal((await list())[0].alias, first.alias);
});

test('编辑身份：换券商须重填标识，非法值与空请求被拒绝，账户保持原样', async (t) => {
  const world = await historicalWorld(t);
  const before = structuredClone(world.sourceAccounts);
  for (const [body, code] of [
    [{}, 'NO_CHANGES'],
    [{ alias: '' }, 'INVALID_ALIAS'],
    [{ broker: null }, 'INVALID_BROKER'],
    [{ accountNumber: '' }, 'INVALID_ACCOUNT_NUMBER'],
    [{ broker: 'wealthsimple' }, 'ACCOUNT_NUMBER_REQUIRED']
  ]) {
    const response = await edit(LEGACY, body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.body.code, code);
  }
  assert.deepEqual(world.sourceAccounts, before);

  // 同值重新提交不与自己冲突；换券商并重填后旧身份释放
  assert.equal((await edit(LEGACY, { broker: VALID.broker, accountNumber: VALID.accountNumber })).status, 200);
  assert.equal((await edit(LEGACY, { broker: 'wealthsimple', accountNumber: VALID.accountNumber })).status, 200);
  assert.equal((await create(VALID)).status, 201);
});

test('两个身份编辑并发：后写者得到 409，不会留下券商与标识哈希不匹配的账户', async (t) => {
  installImportWorld(t, { sourceAccounts: [{ _id: TEMPORARY, portfolioIds: [] }] });
  // 让两个请求都读到旧资料后再继续写入
  const SourceAccount = require('@portomind/shared/models/sourceAccount');
  const read = SourceAccount.findById;
  let waiting = 0;
  let release;
  const bothRead = new Promise(resolve => { release = resolve; });
  t.mock.method(SourceAccount, 'findById', (id) => ({
    lean: async () => {
      const doc = await read(id).lean();
      waiting += 1;
      if (waiting === 2) release();
      await bothRead;
      return doc;
    }
  }));
  const results = await Promise.all([
    edit(TEMPORARY, { broker: 'questrade', accountNumber: NUMBER, alias: '合成账户 甲' }),
    edit(TEMPORARY, { broker: 'wealthsimple' })
  ]);
  const winner = results.find(item => item.status === 200);
  const loser = results.find(item => item.status === 409);
  assert.ok(winner && loser, JSON.stringify(results));
  assert.equal(loser.body.code, 'SOURCE_ACCOUNT_CHANGED');
  assert.equal((await open(TEMPORARY)).broker, winner.body.data.broker);
});

test('导入正在确认时更正券商或标识：409 且资料不变；只改名称不受影响', async (t) => {
  const world = installImportWorld(t, {
    sourceAccounts: [{ _id: TEMPORARY, portfolioIds: [] }],
    ledgerLocks: [{ _id: `account:${TEMPORARY}`, owner: 'importer', kind: 'import', expiresAt: new Date(Date.now() + 60_000) }]
  });
  const refused = await edit(TEMPORARY, { broker: 'questrade', accountNumber: NUMBER });
  assert.deepEqual([refused.status, refused.body.code], [409, 'IMPORT_IN_PROGRESS']);
  assert.equal(world.sourceAccounts[0].broker, undefined);
  assert.equal((await edit(TEMPORARY, { alias: '合成账户 甲' })).status, 200);
});

// ── 删除 ──

const remove = (id, body) => call('DELETE', `/api/source-accounts/${id}`, body);

test('没有流水的账户可直接删除，组合与其他账户不受影响；有流水的账户须先预览并带确认令牌（#190）', async (t) => {
  const world = await historicalWorld(t);
  const refused = await remove(LEGACY);
  assert.deepEqual([refused.status, refused.body.code], [400, 'CLEAR_SCOPE_REQUIRED']);
  assert.equal((await open(LEGACY)).transactionCount, 1);

  const removed = await remove(TEMPORARY);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.data.id, TEMPORARY);
  assert.deepEqual((await list()).map(item => item.id), [LEGACY]);
  assert.equal(world.portfolios.length, 1);
  assert.equal(world.transactions.length, 1);
  assert.equal((await remove(TEMPORARY)).status, 404);
});

test('导入写入中的流水（pending）与暂存待配对的划转纳入删除范围，确认后一并清理（#190）', async (t) => {
  const world = installImportWorld(t, {
    sourceAccounts: [{ _id: LEGACY, alias: '合成账户', portfolioIds: [] }, { _id: TEMPORARY, portfolioIds: [] }],
    transactions: [{ _id: HISTORY, sourceAccountId: LEGACY, status: 'pending', action: 'interest' }],
    transferLegs: [{ _id: '64b000000000000000000d41', sourceAccountId: TEMPORARY, direction: 'out', status: 'staged' }]
  });
  assert.equal((await remove(LEGACY, {})).body.code, 'CLEAR_SCOPE_REQUIRED');
  assert.equal((await remove(TEMPORARY, {})).body.code, 'CLEAR_SCOPE_REQUIRED');
  for (const id of [LEGACY, TEMPORARY]) {
    const scope = (await call('POST', `/api/source-accounts/${id}/delete/preview`)).body.data;
    assert.equal((await remove(id, { scopeToken: scope.scopeToken })).status, 200);
  }
  assert.deepEqual([world.transactions, world.transferLegs, world.sourceAccounts], [[], [], []]);
});

test('账户接口受全站认证闸门保护；非法或不存在的 id 分别返回 400 / 404', async (t) => {
  installImportWorld(t);
  const anonymous = await fetch(`${baseUrl}/api/source-accounts`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(VALID)
  });
  assert.equal(anonymous.status, 401);
  for (const [method, body] of [['GET'], ['PATCH', { alias: '新名称' }], ['DELETE']]) {
    assert.equal((await call(method, '/api/source-accounts/not-an-id', body)).status, 400, method);
    const missing = await call(method, `/api/source-accounts/${MISSING}`, body);
    assert.equal(missing.status, 404, method);
    assert.equal(missing.body.code, 'SOURCE_ACCOUNT_NOT_FOUND', method);
  }
});
