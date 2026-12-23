// server/test/integration/fundingReason.realdb.test.js
//
// #175：资金原因补录在真实 MongoDB 测试库上的回读验收（$unset 更新路径、筛选查询、整批校验）。
// 只创建 / 清理自己的合成账户与流水，不 drop 库；全部为合成数据；连不上 *_test 库时 before 明确失败。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-transaction-import-logs');

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { resolveTestDbUri } = require('../helpers/realDbConfig.cjs');
const app = require('../../app');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');
const accounts = require('@portomind/shared/services/brokerageAccount.service');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');

let server;
let baseUrl;
let accountId;

test.before(async () => {
  installAdminSession();
  await mongoose.connect(resolveTestDbUri(), { serverSelectionTimeoutMS: 8000 });
  ({ id: accountId } = await accounts.createBrokerageAccount({
    broker: 'other', alias: `合成资金原因 ${process.pid}-${Date.now()}`, accountNumber: `SYN-FR-${process.pid}-${Date.now()}`
  }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await Transaction.deleteMany({ sourceAccountId: accountId });
  await SourceAccount.deleteMany({ _id: accountId });
  uninstallSessionStub();
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  await mongoose.disconnect();
});

async function call(method, pathname, body) {
  const headers = { cookie: authHeaders().cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}

test('补录写入并清除标记，筛选随之更新；金额不变', async () => {
  const base = { sourceAccountId: accountId, action: 'cash_in', currency: 'CAD', cashCurrency: 'CAD', date: new Date('2026-03-10T00:00:00.000Z') };
  const [pending, plain] = await Transaction.create([
    { ...base, cashAmount: 120, fundingReasonStatus: 'unconfirmed' },
    { ...base, cashAmount: 1000 }
  ]);
  const path = `/api/source-accounts/${accountId}/transactions`;
  const listed = async () => (await call('GET', `${path}?fundingReason=unconfirmed`)).body.data.map(tx => tx._id);
  assert.deepEqual(await listed(), [String(pending._id)]);

  const rejected = await call('POST', `${path}/funding-reason`, { transactionIds: [String(pending._id), String(plain._id)], reason: '合成原因' });
  assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
  assert.equal((await Transaction.findById(pending._id).lean()).fundingReason, undefined);

  const saved = await call('POST', `${path}/funding-reason`, { transactionIds: [String(pending._id)], reason: '合成原因' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const stored = await Transaction.findById(pending._id).lean();
  assert.deepEqual([stored.fundingReason, 'fundingReasonStatus' in stored, stored.fundingReasonRecordedBy, stored.cashAmount],
    ['合成原因', false, 'admin', 120]);
  assert.ok(stored.fundingReasonRecordedAt instanceof Date);
  assert.deepEqual(await listed(), []);
});
