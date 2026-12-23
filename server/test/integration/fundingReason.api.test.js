// server/test/integration/fundingReason.api.test.js
//
// #175：资金原因待补充的现金流水——筛选、批量补录（自由文本）、补录后清除标记、重导与导入更新不重置。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 内存替身；全部为合成数据。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-transaction-import-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const { completeAccount, importPath, commitBody } = require('../helpers/accountImport');
const marketData = require('@portomind/shared/services/marketData.service');
const { ACCOUNT_NO, ZERO, qtRow, questradeXlsx } = require('../helpers/questradeXlsx');

const ACCOUNT = '64b000000000000000000d31';
const OTHER = '64b000000000000000000d32';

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
  const response = await fetch(`${baseUrl}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}

function freshWorld(t) {
  const world = installImportWorld(t, {
    assets: [],
    sourceAccounts: [
      completeAccount(ACCOUNT, { broker: 'questrade', accountNumber: ACCOUNT_NO }),
      completeAccount(OTHER, { alias: '合成账户 乙' })
    ]
  });
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  return world;
}

const cashRow = (action, type, net, date) => qtRow({ 'Transaction Date': date, 'Settlement Date': date, 'Activity Type': type, Action: action,
  Symbol: '', Description: `SYNTHETIC ${action} ACTIVITY`, ...ZERO, 'Net Amount': net });
const ROWS = [
  cashRow('GRT', 'Other', '120.00', '2026-03-10'),
  cashRow('CBT', 'Other', '10.00', '2026-03-09'),
  cashRow('CON', 'Deposits', '1000.00', '2026-03-08')
];
const importInput = async () => ({ format: 'questrade', file: { name: 'synthetic.xlsx', encoding: 'base64', content: await questradeXlsx(ROWS) } });

async function preview(body) {
  const response = await call('POST', importPath(ACCOUNT, 'preview'), body);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

async function seed() {
  const body = await importInput();
  const data = await preview(body);
  const response = await call('POST', importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, body, data));
  assert.equal(response.status, 201, JSON.stringify(response.body));
}

async function list(query = '') {
  const response = await call('GET', `/api/source-accounts/${ACCOUNT}/transactions${query}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}

const record = (transactionIds, reason, accountId = ACCOUNT) =>
  call('POST', `/api/source-accounts/${accountId}/transactions/funding-reason`, { transactionIds, reason });

const pendingIds = async () => (await list('?fundingReason=unconfirmed')).data.map(tx => tx._id);
const money = tx => [tx.action, tx.cashAmount, tx.cashCurrency, tx.currency];

test('列表可只看资金原因待补充的流水', async (t) => {
  freshWorld(t);
  await seed();
  const filtered = await list('?fundingReason=unconfirmed');
  assert.deepEqual(filtered.data.map(tx => tx.cashAmount).sort((a, b) => a - b), [10, 120]);
  assert.equal(filtered.pagination.total, 2);
  assert.equal((await list()).data.length, 3);
  const bad = await call('GET', `/api/source-accounts/${ACCOUNT}/transactions?fundingReason=done`);
  assert.deepEqual([bad.status, bad.body.code], [400, 'INVALID_FUNDING_REASON_FILTER']);
});

test('批量补录：标记清除，记录原因、时间与操作人，金额币种不变', async (t) => {
  freshWorld(t);
  await seed();
  const before = (await list()).data.map(money);
  const response = await record(await pendingIds(), '  合成政府补助  ');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.data.updated, 2);

  const after = (await list()).data;
  assert.deepEqual(after.map(money), before);
  const filled = after.filter(tx => tx.fundingReason);
  assert.deepEqual(filled.map(tx => [tx.fundingReason, tx.fundingReasonStatus ?? null, tx.fundingReasonRecordedBy]),
    [['合成政府补助', null, 'admin'], ['合成政府补助', null, 'admin']]);
  assert.ok(filled.every(tx => !Number.isNaN(Date.parse(tx.fundingReasonRecordedAt))));
  assert.deepEqual(await pendingIds(), []);

  // 补录过的原因可以改
  assert.equal((await record([filled[0]._id], '合成更正原因')).status, 200);
  assert.equal((await list()).data.find(tx => tx._id === filled[0]._id).fundingReason, '合成更正原因');
});

test('整批校验：任一流水不符或入参无效，一笔都不写', async (t) => {
  freshWorld(t);
  await seed();
  const ids = await pendingIds();
  const known = (await list()).data.find(tx => tx.cashAmount === 1000)._id;
  const cases = [
    [ids, '   ', ACCOUNT, 400, 'INVALID_FUNDING_REASON'],
    [ids, 'x'.repeat(201), ACCOUNT, 400, 'INVALID_FUNDING_REASON'],
    [[], '原因', ACCOUNT, 400, 'INVALID_TRANSACTION_ID'],
    [[...ids, 'nope'], '原因', ACCOUNT, 400, 'INVALID_TRANSACTION_ID'],
    [[...ids, known], '原因', ACCOUNT, 400, 'FUNDING_REASON_NOT_APPLICABLE'],
    [ids, '原因', OTHER, 404, 'TRANSACTION_NOT_FOUND']
  ];
  for (const [transactionIds, reason, accountId, status, code] of cases) {
    const response = await record(transactionIds, reason, accountId);
    assert.deepEqual([response.status, response.body.code], [status, code], JSON.stringify(response.body));
  }
  assert.equal((await pendingIds()).length, 2);
});

test('重新导入同一份原报表：已补录的流水不重置、不重复入账', async (t) => {
  freshWorld(t);
  await seed();
  await record(await pendingIds(), '合成原因');
  const data = await preview(await importInput());
  assert.deepEqual([data.counts.add, data.counts.skip], [0, 3]);
  assert.deepEqual((await list()).data.filter(tx => tx.fundingReason).length, 2);
  assert.deepEqual(await pendingIds(), []);
});

test('导入以「更新」改写已补录的流水时，不把标记改回待补充', async (t) => {
  const world = freshWorld(t);
  await seed();
  await record(await pendingIds(), '合成原因');
  // 带原成交编号的同一笔、金额有变化：匹配到旧流水，由用户确认更新
  const target = world.transactions.find(tx => tx.cashAmount === 120);
  target.source.externalId = 'SYN-1';
  const standard = { format: 'standard', file: { name: 'synthetic.csv', content:
    'activity_type,trade_date,external_id,cash_amount,cash_currency\ncash_in,2026-03-10,SYN-1,121,CAD' } };
  const first = await preview(standard);
  const [row] = first.rows;
  assert.ok(row.options.includes('update'), JSON.stringify(row));
  const withUpdate = { ...standard, resolutions: { [row.rowKey]: { action: 'update' } } };
  const data = await preview(withUpdate);
  const response = await call('POST', importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, withUpdate, data));
  assert.equal(response.status, 201, JSON.stringify(response.body));
  const updated = (await list()).data.find(tx => tx._id === String(target._id));
  assert.deepEqual([updated.cashAmount, updated.fundingReason, updated.fundingReasonStatus ?? null], [121, '合成原因', null]);
});
