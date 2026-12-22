// server/test/integration/transactionImportSession.realdb.test.js
//
// #194（Spec #182）：可续办导入批次在真实 MongoDB 测试库上的回读验收。
// 依赖持久层的断言（Mongoose 更新路径、唯一索引、TaskRun 式防重、批次与账本回读）不用 stub：
// 本文件自行连接 *_test 库（连不上则 before 明确失败），只创建 / 清理自己的合成账户、标的与流水，不 drop 库。
// 样例全为合成数据（仓库为 public）。运行：cd server && node --test test/integration/transactionImportSession.realdb.test.js

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-transaction-import-logs');

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { resolveTestDbUri } = require('../helpers/realDbConfig.cjs');
const app = require('../../app');
const marketData = require('@portomind/shared/services/marketData.service');
const Asset = require('@portomind/shared/models/asset');
const ImportBatch = require('@portomind/shared/models/importBatch');
const ImportSession = require('@portomind/shared/models/importSession');
const LedgerLock = require('@portomind/shared/models/ledgerLock');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');
const TransferLeg = require('@portomind/shared/models/transferLeg');
const accounts = require('@portomind/shared/services/brokerageAccount.service');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');

const RUN = `${process.pid}${Date.now() % 100000}`;
const SYM = `ZT${RUN.slice(-5)}`.replace(/[^A-Z0-9]/gi, 'X').toUpperCase();
let server;
let baseUrl;
const createdAccounts = [];

async function newAccount(label) {
  const number = `SYN-${RUN}-${createdAccounts.length}`;
  const { id } = await accounts.createBrokerageAccount({ broker: 'other', alias: `合成 ${label} ${RUN}`, accountNumber: number });
  createdAccounts.push(id);
  return { id, number };
}

test.before(async () => {
  installAdminSession();
  // 连不上真实 MongoDB 时明确失败，不挂住也不降级为 stub
  await mongoose.connect(resolveTestDbUri(), { serverSelectionTimeoutMS: 8000 });
  await Asset.create({ symbol: `${SYM}.US`, name: '合成标的', type: 'etf', market: 'US', currency: 'USD', active: true });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  const ids = createdAccounts;
  await Promise.all([
    Transaction.deleteMany({ sourceAccountId: { $in: ids } }),
    ImportBatch.deleteMany({ sourceAccountId: { $in: ids } }),
    ImportSession.deleteMany({ sourceAccountId: { $in: ids } }),
    TransferLeg.deleteMany({ sourceAccountId: { $in: ids } }),
    LedgerLock.deleteMany({ sourceAccountId: { $in: ids } }).catch(() => {}),
    SourceAccount.deleteMany({ _id: { $in: ids } }),
    Asset.deleteMany({ symbol: `${SYM}.US` })
  ]);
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

const HEADER = 'activity_type,trade_date,account_number,symbol,market,quantity,unit_price,cash_amount,cash_currency,commission,pair_group,source_row';
function csv(rows, accountNumber = '') {
  return [HEADER, ...rows.map((row) => {
    const full = {
      activity_type: 'buy', trade_date: '2026-03-02', account_number: accountNumber, symbol: SYM, market: 'US', quantity: '1',
      unit_price: '100', cash_amount: '', cash_currency: 'USD', commission: '0', pair_group: '', source_row: '', ...row
    };
    return HEADER.split(',').map(key => full[key]).join(',');
  })].join('\n');
}
const day = i => new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
const manyBuys = (count, accountNumber = '') => csv(Array.from({ length: count }, (_, i) => ({ trade_date: day(i) })), accountNumber);
const input = (content, extra = {}) => ({ format: 'standard', file: { name: 'synthetic.csv', content }, partial: true, ...extra });
const sessionsPath = id => `/api/source-accounts/${id}/import/sessions`;
const create = async (accountId, body, expected = 201) => {
  const response = await call('POST', sessionsPath(accountId), body);
  assert.equal(response.status, expected, JSON.stringify(response.body));
  return response.body.data;
};
const confirmBody = view => ({
  previewToken: view.preview.previewToken,
  ledgerFingerprint: view.preview.ledgerFingerprint,
  ...(view.preview.accountCheck.requiresConfirmation ? { confirmedAccountId: view.sourceAccountId } : {})
});
const statusOf = (view, rowNumber) => view.preview.rows.find(row => row.rowNumber === rowNumber).status;
const ledger = id => Transaction.find({ sourceAccountId: id }).lean();
const stubPrices = t => t.mock.method(marketData, 'getLatestPrices', async () => ({}));

test('部分确认：只写入可入账行，错误与未知标的留在批次并保留原行号与原因；错选账户被阻止', async (t) => {
  stubPrices(t);
  const a = await newAccount('甲');
  const b = await newAccount('乙');
  const content = csv([{ trade_date: '2026-03-02' }, { trade_date: '2026-03-03', quantity: '' }, { trade_date: '2026-03-04', symbol: 'NOSUCHX' }, { trade_date: '2026-03-05' }], a.number);

  // 错选账户：报表属于甲，在乙下上传 → 被拒，乙没有批次也没有流水
  const wrong = await call('POST', sessionsPath(b.id), input(content));
  assert.equal(wrong.status, 400, JSON.stringify(wrong.body));
  assert.equal(wrong.body.code, 'SOURCE_ACCOUNT_MISMATCH');
  assert.equal((await call('GET', sessionsPath(b.id))).body.data.length, 0);
  assert.equal((await ledger(b.id)).length, 0);

  const view = await create(a.id, input(content));
  assert.deepEqual([statusOf(view, 2), statusOf(view, 3), statusOf(view, 4), statusOf(view, 5)], ['ready', 'error', 'error', 'ready']);
  const commit = await call('POST', `${sessionsPath(a.id)}/${view.sessionId}/commit`, confirmBody(view));
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  assert.equal(commit.body.data.written.added, 2);
  assert.equal((await ledger(a.id)).length, 2);

  // 回读持久化的批次：原表行号、状态与原因都在
  const stored = await ImportSession.findOne({ _id: view.sessionId }).lean();
  const byRow = Object.fromEntries(stored.rows.map(row => [row.rowNumber, row]));
  assert.deepEqual([2, 3, 4, 5].map(n => byRow[n].status), ['written', 'error', 'error', 'written']);
  assert.ok(byRow[3].reason && byRow[4].reason, '余项保留原因');
  assert.equal(stored.status, 'open');
});

test('同表重传新增 0 笔；重叠导出只补新行；待核对行缺少新证据时仍待核对', async (t) => {
  stubPrices(t);
  const a = await newAccount('甲');
  const first = await create(a.id, input(csv([{ trade_date: '2026-03-02' }, { trade_date: '2026-03-03' }])));
  await call('POST', `${sessionsPath(a.id)}/${first.sessionId}/commit`, confirmBody(first));
  assert.equal((await ledger(a.id)).length, 2);

  const same = await create(a.id, input(csv([{ trade_date: '2026-03-02' }, { trade_date: '2026-03-03' }])));
  assert.equal(same.preview.counts.add, 0);
  assert.deepEqual([statusOf(same, 2), statusOf(same, 3)], ['written', 'written']);
  assert.equal((await call('POST', `${sessionsPath(a.id)}/${same.sessionId}/commit`, confirmBody(same))).body.data.written.added, 0);
  assert.equal((await ledger(a.id)).length, 2);

  // 重叠导出：旧 2 行 + 新 1 行（行号整体后移）
  const overlap = await create(a.id, input(csv([{ trade_date: '2026-03-01' }, { trade_date: '2026-03-02' }, { trade_date: '2026-03-03' }])));
  assert.equal(overlap.preview.counts.add, 1);
  await call('POST', `${sessionsPath(a.id)}/${overlap.sessionId}/commit`, confirmBody(overlap));
  const rows = await ledger(a.id);
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map(tx => tx.source.sourceRef)).size, 3);

  // 疑似重复保持：手工旧流水与导入行同日同标的 → 待核对；移走旧流水后仍待核对
  const legacy = await Transaction.create({
    portfolioId: new mongoose.Types.ObjectId(), sourceAccountId: a.id, symbol: `${SYM}.US`, assetType: 'etf', market: 'US', currency: 'USD',
    action: 'buy', quantity: 1, price: 100, fee: 0, date: new Date('2026-04-03T00:00:00Z'), dateKind: 'date', source: { type: 'manual' }
  });
  {
    const held = await create(a.id, input(csv([{ trade_date: '2026-04-03' }])));
    assert.equal(statusOf(held, 2), 'needs_review');
    await Transaction.deleteOne({ _id: legacy._id });
    const reopened = (await call('GET', `${sessionsPath(a.id)}/${held.sessionId}`)).body.data;
    assert.equal(reopened.preview.rows[0].code, 'HELD_FOR_REVIEW');
    assert.equal(reopened.preview.rows[0].disposition, 'review');
  }
});

test('超过单次上限：中断后从批次回读已写入与剩余，续办后每行只写一次', async (t) => {
  stubPrices(t);
  const a = await newAccount('甲');
  const view = await create(a.id, input(manyBuys(600)));
  assert.equal(view.preview.batches.length, 2);
  let calls = 0;
  const original = ImportBatch.create.bind(ImportBatch);
  t.mock.method(ImportBatch, 'create', async (...args) => {
    calls += 1;
    if (calls === 2) throw new Error('synthetic connection lost');
    return original(...args);
  });
  const first = await call('POST', `${sessionsPath(a.id)}/${view.sessionId}/commit`, confirmBody(view));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.data.interrupted.message, 'synthetic connection lost');
  assert.equal((await ledger(a.id)).length, 500);

  const reopened = (await call('GET', `${sessionsPath(a.id)}/${view.sessionId}`)).body.data;
  assert.deepEqual({ w: reopened.progress.written, r: reopened.progress.remaining }, { w: 500, r: 100 });
  const resumed = await call('POST', `${sessionsPath(a.id)}/${view.sessionId}/commit`, {});
  assert.equal(resumed.status, 201, JSON.stringify(resumed.body));
  const rows = await ledger(a.id);
  assert.equal(rows.length, 600);
  assert.equal(new Set(rows.map(tx => tx.source.sourceRef)).size, 600);
  assert.equal(resumed.body.data.progress.remaining, 0);
  // 再续办一次：不重复写入
  await call('POST', `${sessionsPath(a.id)}/${view.sessionId}/commit`, {}).catch(() => {});
  assert.equal((await ledger(a.id)).length, 600);
});

test('期初录入使旧确认失效：续办不写入，重新预览并确认后才写入', async (t) => {
  stubPrices(t);
  const a = await newAccount('甲');
  const view = await create(a.id, input(manyBuys(600)));
  let calls = 0;
  const original = ImportBatch.create.bind(ImportBatch);
  const mock = t.mock.method(ImportBatch, 'create', async (...args) => {
    calls += 1;
    if (calls === 2) throw new Error('synthetic connection lost');
    return original(...args);
  });
  await call('POST', `${sessionsPath(a.id)}/${view.sessionId}/commit`, confirmBody(view));
  mock.mock.restore();
  assert.equal((await ledger(a.id)).length, 500);

  const opening = await call('POST', `/api/source-accounts/${a.id}/opening`, {
    statementDate: '2023-12-31', evidence: { accountNumber: a.number, documentLabel: 'synthetic-statement' },
    positions: [], positionsComplete: true, cash: [{ currency: 'USD', amount: 0 }], cashComplete: true
  });
  assert.equal(opening.status, 201, JSON.stringify(opening.body));
  const resumed = await call('POST', `${sessionsPath(a.id)}/${view.sessionId}/commit`, {});
  assert.ok([400, 409].includes(resumed.status), JSON.stringify(resumed.body));
  assert.equal((await ledger(a.id)).length, 500);
  const reopened = (await call('GET', `${sessionsPath(a.id)}/${view.sessionId}`)).body.data;
  assert.match(reopened.approvalInvalidated.reason, /opening/);

  // 重新预览并确认后继续
  const confirmed = await call('POST', `${sessionsPath(a.id)}/${view.sessionId}/commit`, confirmBody(reopened));
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
  assert.equal((await ledger(a.id)).length, 600);
});

test('换汇缺一端：整对不入账；证据齐备（补上另一端）后两端各写一次，重试不重复', async (t) => {
  stubPrices(t);
  const a = await newAccount('甲');
  const cad = { activity_type: 'fx', symbol: '', market: '', quantity: '', unit_price: '', pair_group: 'FX-1', cash_amount: '-1370.00', cash_currency: 'CAD', trade_date: '2026-04-02' };
  const usd = { ...cad, cash_amount: '1000.00', cash_currency: 'USD' };
  const lone = await create(a.id, input(csv([cad])));
  assert.notEqual(statusOf(lone, 2), 'ready');
  await call('POST', `${sessionsPath(a.id)}/${lone.sessionId}/commit`, confirmBody(lone));
  assert.equal((await ledger(a.id)).filter(tx => tx.action === 'fx').length, 0);

  const both = await create(a.id, input(csv([cad, usd])));
  assert.deepEqual([statusOf(both, 2), statusOf(both, 3)], ['ready', 'ready']);
  const body = confirmBody(both);
  assert.equal((await call('POST', `${sessionsPath(a.id)}/${both.sessionId}/commit`, body)).status, 201);
  await call('POST', `${sessionsPath(a.id)}/${both.sessionId}/commit`, body).catch(() => {});
  const fx = (await ledger(a.id)).filter(tx => tx.action === 'fx');
  assert.equal(fx.length, 2);
  assert.equal(new Set(fx.map(tx => tx.pairGroupId)).size, 1);
});

test('证券划转缺一端：转出端暂存、两端账本均无划转流水；对端到达后两端各写一次', async (t) => {
  stubPrices(t);
  const a = await newAccount('转出');
  const b = await newAccount('转入');
  const buy = await create(a.id, input(csv([{ quantity: '10', trade_date: '2026-03-01' }])));
  await call('POST', `${sessionsPath(a.id)}/${buy.sessionId}/commit`, confirmBody(buy));

  // 划转行的行号取报表原行号（source_row）
  const out = await create(a.id, input(csv([{ activity_type: 'transfer_out', trade_date: '2026-03-02', source_row: '7', quantity: '-5', unit_price: '' }])));
  assert.equal(statusOf(out, 7), 'staged');
  await call('POST', `${sessionsPath(a.id)}/${out.sessionId}/commit`, confirmBody(out));
  const transferTxs = async () => (await Transaction.find({ sourceAccountId: { $in: [a.id, b.id] }, action: { $in: ['transfer_out', 'transfer_in'] } }).lean());
  assert.equal((await transferTxs()).length, 0, '缺对端：两端账本都没有划转流水');
  assert.equal((await TransferLeg.find({ sourceAccountId: a.id, status: 'staged' }).lean()).length, 1);

  const inn = await create(b.id, input(csv([{ activity_type: 'transfer_in', trade_date: '2026-03-03', source_row: '3', quantity: '5', unit_price: '' }])));
  assert.equal(statusOf(inn, 3), 'ready');
  const body = confirmBody(inn);
  assert.equal((await call('POST', `${sessionsPath(b.id)}/${inn.sessionId}/commit`, body)).status, 201);
  await call('POST', `${sessionsPath(b.id)}/${inn.sessionId}/commit`, {}).catch(() => {});
  const txs = await transferTxs();
  assert.deepEqual(txs.map(tx => tx.action).sort(), ['transfer_in', 'transfer_out']);
});

test('报表账号已与账户匹配（无需另行确认账户）：写入中断后续办不被误判为账户不一致', async (t) => {
  stubPrices(t);
  const a = await newAccount('甲');
  const view = await create(a.id, input(manyBuys(600, a.number)));
  assert.equal(view.preview.accountCheck.requiresConfirmation, false);
  let calls = 0;
  const original = ImportBatch.create.bind(ImportBatch);
  const mock = t.mock.method(ImportBatch, 'create', async (...args) => {
    calls += 1;
    if (calls === 2) throw new Error('synthetic connection lost');
    return original(...args);
  });
  const first = await call('POST', `${sessionsPath(a.id)}/${view.sessionId}/commit`, confirmBody(view));
  assert.equal(first.body.data.interrupted.message, 'synthetic connection lost');
  mock.mock.restore();
  assert.equal((await ledger(a.id)).length, 500);
  // 真实库把未提供的 confirmedAccountId 存成 null；续办不得把它当作「另一个账户」
  const resumed = await call('POST', `${sessionsPath(a.id)}/${view.sessionId}/commit`, {});
  assert.equal(resumed.status, 201, JSON.stringify(resumed.body));
  const rows = await ledger(a.id);
  assert.equal(rows.length, 600);
  assert.equal(new Set(rows.map(tx => tx.source.sourceRef)).size, 600);
});

test('内容完全相同的无编号现金行：第一行入账后第二行仍待核对，续办不写入（真实库，rawHash 经持久层回读）', async (t) => {
  stubPrices(t);
  const a = await newAccount('丙');
  const cash = overrides => ({ activity_type: 'interest', symbol: '', market: '', quantity: '', unit_price: '', cash_amount: '5', commission: '', trade_date: '2026-03-02', ...overrides });
  const view = await create(a.id, input(csv([cash(), cash(), { trade_date: '2026-03-05' }], a.number)));
  assert.deepEqual([statusOf(view, 2), statusOf(view, 3)], ['ready', 'needs_review']);
  assert.equal((await call('POST', `${sessionsPath(a.id)}/${view.sessionId}/commit`, confirmBody(view))).status, 201);
  const rows = await ledger(a.id);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(tx => tx.source?.rawHash), '持久化的流水带 rawHash');

  const reopened = (await call('GET', `${sessionsPath(a.id)}/${view.sessionId}`)).body.data;
  assert.equal(statusOf(reopened, 3), 'needs_review');
  assert.ok((await call('POST', `${sessionsPath(a.id)}/${view.sessionId}/commit`, {})).status < 300);
  assert.equal((await ledger(a.id)).filter(tx => tx.action === 'interest').length, 1, '续办没有写入第 3 行');
});
