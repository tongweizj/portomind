// server/test/integration/transactionImportQuestradeResp.api.test.js
//
// TASK-186（#186，Spec #182）：Questrade 独立 RESP（TFO）与 Family RESP（TF6）的双端转户。
// 五对证券 + 一对原币现金，两份原表各自属于自己的券商账户，按任一顺序导入，两端在同一次确认中写入各自账户。
// 复用 #188 的成对写入保护（transferPairGuard.enforceTransferPairIntegrity）与 #99 的跨账户暂存。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 内存替身；XLSX 在测试时生成，全部为合成数据。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-transaction-import-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const { completeAccount, importPath, commitBody } = require('../helpers/accountImport');
const marketData = require('@portomind/shared/services/marketData.service');
const { ZERO, qtRow, questradeXlsx } = require('../helpers/questradeXlsx');

const OLD = '64b000000000000000000d11';
const FAMILY = '64b000000000000000000d12';
const PORTFOLIO = '64b000000000000000000c61';
const OLD_NO = '90000002';
const FAMILY_NO = '90000003';
const DAY = '2024-01-17';
const OPENING_DAY = '2021-11-30';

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

// 合成的五只证券：三只加元（SYNA / SYNB / SYNC）、两只美元（SYND / SYNE，报表为裸代码）
const SECURITIES = [
  { report: 'SYNA.TO', stored: 'SYNA.TO', currency: 'CAD', quantity: 100, cost: 1234.56 },
  { report: 'SYNB.TO', stored: 'SYNB.TO', currency: 'CAD', quantity: 40, cost: 800 },
  { report: 'SYNC.TO', stored: 'SYNC.TO', currency: 'CAD', quantity: 25.5, cost: 510.25 },
  { report: 'SYND', stored: 'SYND.US', currency: 'USD', quantity: 10, cost: 300.1 },
  { report: 'SYNE', stored: 'SYNE.US', currency: 'USD', quantity: 60, cost: 1500 }
];
const CASH = { currency: 'CAD', amount: 150.25 };

function freshWorld(t, extra = {}, hooks = {}) {
  const world = installImportWorld(t, {
    portfolios: [{ _id: PORTFOLIO, name: '合成家庭组合', currency: 'CAD' }],
    assets: SECURITIES.map((item, index) => ({
      _id: `64b000000000000000000e6${index}`, symbol: item.stored, type: 'etf', market: item.stored.endsWith('.US') ? 'US' : 'CA',
      currency: item.currency, active: true
    })),
    sourceAccounts: [
      completeAccount(OLD, { alias: '合成独立 RESP', broker: 'questrade', accountNumber: OLD_NO, portfolioId: PORTFOLIO }),
      completeAccount(FAMILY, { alias: '合成 Family RESP', broker: 'questrade', accountNumber: FAMILY_NO, portfolioId: PORTFOLIO })
    ],
    ...extra
  }, hooks);
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  t.mock.method(marketData, 'getLatestPriceDetails', async () => ({}));
  return world;
}

const OUT_DESC = 'SYNTHETIC RESP ACCOUNT TRANSFER OUT';
const bookValue = amount => `SYNTHETIC RESP ACCOUNT TRANSFER BOOK VALUE $${amount.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;

// 独立 RESP（旧账户）的 TFO 行：五只证券 + 一笔现金
function oldRows({ date = DAY } = {}) {
  const rows = SECURITIES.map(item => qtRow({
    'Transaction Date': date, 'Settlement Date': date, 'Activity Type': 'Transfers', Action: 'TFO', Symbol: item.report,
    Description: OUT_DESC, ...ZERO, Quantity: String(-item.quantity),
    'Net Amount': '0.00', Currency: item.currency, 'Account #': OLD_NO
  }));
  rows.push(qtRow({
    'Transaction Date': date, 'Settlement Date': date, 'Activity Type': 'Transfers', Action: 'TFO', Symbol: '',
    Description: 'SYNTHETIC RESP CASH TRANSFER OUT', ...ZERO, 'Net Amount': `-${CASH.amount.toFixed(2)}`, Currency: CASH.currency, 'Account #': OLD_NO
  }));
  return rows;
}

// Family RESP 的 TF6 行：无冒号的 TRANSFER BOOK VALUE
function familyRows({ date = DAY, costs = {} } = {}) {
  const rows = SECURITIES.map(item => qtRow({
    'Transaction Date': date, 'Settlement Date': date, 'Activity Type': 'Transfers', Action: 'TF6', Symbol: item.report,
    Description: bookValue(costs[item.stored] ?? item.cost), ...ZERO, Quantity: `${item.quantity}`, 'Net Amount': '0.00',
    Currency: item.currency, 'Account #': FAMILY_NO
  }));
  rows.push(qtRow({
    'Transaction Date': date, 'Settlement Date': date, 'Activity Type': 'Transfers', Action: 'TF6', Symbol: '',
    Description: 'SYNTHETIC RESP CASH TRANSFER IN', ...ZERO, 'Net Amount': CASH.amount.toFixed(2), Currency: CASH.currency, 'Account #': FAMILY_NO
  }));
  return rows;
}

const input = async rows => ({ format: 'questrade', file: { name: 'synthetic-resp.xlsx', encoding: 'base64', content: await questradeXlsx(rows) } });

async function preview(accountId, body) {
  const response = await call('POST', importPath(accountId, 'preview'), body);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

async function commit(accountId, body, data) {
  return call('POST', importPath(accountId, 'commit'), commitBody(accountId, body, data));
}

async function previewAndCommit(accountId, body) {
  const data = await preview(accountId, body);
  return { preview: data, commit: await commit(accountId, body, data) };
}

async function ledger(accountId) {
  const response = await call('GET', `/api/source-accounts/${accountId}/transactions`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

async function read(accountId, resource) {
  const response = await call('GET', `/api/source-accounts/${accountId}/${resource}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

async function createOpening() {
  const response = await call('POST', `/api/source-accounts/${OLD}/opening`, {
    statementDate: OPENING_DAY,
    evidence: { accountNumber: OLD_NO, documentLabel: 'synthetic-statement-2021-11' },
    positions: SECURITIES.map(item => ({ symbol: item.stored, quantity: item.quantity, cost: { amount: item.cost, currency: item.currency } })),
    positionsComplete: true,
    cash: [{ currency: 'CAD', amount: CASH.amount }, { currency: 'USD', amount: 0 }],
    cashComplete: true
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
}

const bySymbol = data => Object.fromEntries(data.rows.map(row => [row.candidate.symbol || row.candidate.action, row]));
const cashRow = data => data.rows.find(row => !row.candidate.symbol);
const transferTxs = txs => txs.filter(tx => tx.transfer);

// ─────────────────────────────────────────────────────────────
// 识别与单端暂存
// ─────────────────────────────────────────────────────────────

test('独立 RESP 的 TFO（证券与现金）可识别：旧账户先到只暂存六端，不写任何流水', async (t) => {
  const world = freshWorld(t);
  await createOpening();
  const body = await input(oldRows());
  const { preview: data, commit: result } = await previewAndCommit(OLD, body);
  assert.equal(data.rows.length, 6);
  for (const row of data.rows) {
    assert.deepEqual([row.disposition, row.code], ['stage', 'TRANSFER_AWAITING_COUNTERPART'], JSON.stringify([row.rowNumber, row.candidate.action, row.code, row.reason]));
  }
  assert.equal(data.rows.filter(row => row.candidate.action === 'transfer_out').length, 5);
  assert.equal(cashRow(data).candidate.cashAmount, -CASH.amount);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal(result.body.data.staged, 6);
  assert.equal((await ledger(OLD)).length, 0, '无单端写入');
  assert.equal(world.transferLegs.filter(leg => leg.status === 'staged').length, 6);
});

test('Family RESP 先到：TF6（含无冒号的 TRANSFER BOOK VALUE 与现金）只暂存，承接成本保留，不写流水', async (t) => {
  const world = freshWorld(t);
  const { preview: data, commit: result } = await previewAndCommit(FAMILY, await input(familyRows()));
  const rows = bySymbol(data);
  for (const item of SECURITIES) {
    assert.deepEqual([rows[item.stored].disposition, rows[item.stored].candidate.transferCost, rows[item.stored].candidate.transferCostCurrency],
      ['stage', item.cost, item.currency], JSON.stringify(rows[item.stored]));
  }
  assert.equal(cashRow(data).disposition, 'stage');
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal((await ledger(FAMILY)).length, 0);
  assert.equal(world.transferLegs.filter(leg => leg.status === 'staged').length, 6);
});

// ─────────────────────────────────────────────────────────────
// 三种到达顺序 + 六对同一确认写入
// ─────────────────────────────────────────────────────────────

async function assertSixPairsWritten(world) {
  const oldTxs = await ledger(OLD);
  const familyTxs = await ledger(FAMILY);
  assert.equal(oldTxs.length, 6);
  assert.equal(familyTxs.length, 6);
  assert.deepEqual(transferTxs(oldTxs).length + transferTxs(familyTxs).length, 12, '十二条流水都带划转对端标记');
  assert.equal([...oldTxs, ...familyTxs].filter(tx => ['buy', 'sell'].includes(tx.action)).length, 0, '无买卖');
  assert.ok([...oldTxs, ...familyTxs].every(tx => !tx.realizedPnl), '无已实现盈亏');
  assert.equal(new Set([...oldTxs, ...familyTxs].map(tx => tx.pairGroupId)).size, 6, '恰好六个配对组');
  assert.equal(world.transferLegs.filter(leg => leg.status === 'staged').length, 0, '没有残留暂存端');

  // 证券：转出账户清零，承接账户的份额与成本同报表
  const oldPositions = (await read(OLD, 'positions')).positions;
  const familyPositions = (await read(FAMILY, 'positions')).positions;
  for (const item of SECURITIES) {
    const gone = oldPositions.find(position => position.symbol === item.stored);
    assert.ok(!gone || (gone.quantity === 0 && (gone.remainingCost ?? 0) === 0), `${item.stored} 转出账户清零`);
    const got = familyPositions.find(position => position.symbol === item.stored);
    assert.deepEqual([got.quantity, got.remainingCost], [item.quantity, item.cost], `${item.stored} 承接份额与成本同报表`);
  }
  const inTx = familyTxs.find(tx => tx.symbol === 'SYNA.TO');
  assert.deepEqual([inTx.action, inTx.carryCost, inTx.carryCostCurrency, inTx.carryCostSource], ['transfer_in', 1234.56, 'CAD', 'report']);
  assert.deepEqual([inTx.transfer.counterpartSourceAccountId, inTx.transfer.direction], [OLD, 'in']);

  // 现金：按币种原值入支，两账户合计为零（家庭外部资金进出为零：两端都带对端标记，不是外部出入金）
  const oldCash = (await read(OLD, 'cash')).currencies;
  const familyCash = (await read(FAMILY, 'cash')).currencies;
  assert.equal(oldCash.find(item => item.currency === 'CAD').balance, 0);
  assert.equal(oldCash.find(item => item.currency === 'USD').balance, 0);
  assert.equal(familyCash.find(item => item.currency === 'CAD').balance, CASH.amount);
  const cashLegs = [...oldTxs, ...familyTxs].filter(tx => ['cash_in', 'cash_out'].includes(tx.action));
  assert.equal(cashLegs.length, 2);
  assert.ok(cashLegs.every(tx => tx.transfer && tx.transfer.counterpartSourceAccountId), '现金两端标明对端账户，不是外部出入金');
  assert.equal(Math.round(cashLegs.reduce((sum, tx) => sum + tx.cashAmount, 0) * 100), 0);
  assert.deepEqual(cashLegs.map(tx => tx.cashCurrency), ['CAD', 'CAD']);
}

test('旧账户先到 → Family 后到：六对在同一次确认中按真实账户写入；重复导入与重复确认不多一对', async (t) => {
  const world = freshWorld(t);
  await createOpening();
  const oldBody = await input(oldRows());
  assert.equal((await previewAndCommit(OLD, oldBody)).commit.status, 201);

  const familyBody = await input(familyRows());
  const second = await preview(FAMILY, familyBody);
  for (const row of second.rows) assert.equal(row.disposition, 'add', JSON.stringify([row.candidate.action, row.candidate.symbol, row.code, row.reason]));
  assert.equal(second.counterpartAccountIds.length, 1);
  const done = await commit(FAMILY, familyBody, second);
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal(done.body.data.added, 6);
  assert.equal(done.body.data.counterpartsWritten, 6);
  await assertSixPairsWritten(world);

  // 重复确认同一预览：409，不多写
  const repeat = await commit(FAMILY, familyBody, second);
  assert.equal(repeat.status, 409, JSON.stringify(repeat.body));
  // 反复导入同一报表：两边都按已入账跳过
  const again = await preview(FAMILY, familyBody);
  assert.deepEqual([again.counts.add, again.counts.stage, again.counts.skip], [0, 0, 6], JSON.stringify(again.rows.map(row => [row.code])));
  const againOld = await preview(OLD, oldBody);
  assert.deepEqual([againOld.counts.add, againOld.counts.stage, againOld.counts.skip], [0, 0, 6], JSON.stringify(againOld.rows.map(row => [row.code])));
  await assertSixPairsWritten(world);
});

test('Family 先到 → 旧账户后到：同样六对同一确认写入，转出成本由结单期初承接', async (t) => {
  const world = freshWorld(t);
  await createOpening();
  const familyBody = await input(familyRows());
  assert.equal((await previewAndCommit(FAMILY, familyBody)).commit.status, 201);

  const oldBody = await input(oldRows());
  const second = await preview(OLD, oldBody);
  for (const row of second.rows) assert.equal(row.disposition, 'add', JSON.stringify([row.candidate.action, row.candidate.symbol, row.code, row.reason]));
  const done = await commit(OLD, oldBody, second);
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal(done.body.data.counterpartsWritten, 6);
  await assertSixPairsWritten(world);
});

test('两份原表几乎同时到达：先确认的一端暂存，另一端的旧预览作废（409），重新预览后成对写入', async (t) => {
  const world = freshWorld(t);
  await createOpening();
  const oldBody = await input(oldRows());
  const familyBody = await input(familyRows());
  const oldPreview = await preview(OLD, oldBody);
  const familyPreview = await preview(FAMILY, familyBody);
  assert.equal(oldPreview.counts.stage, 6);
  assert.equal(familyPreview.counts.stage, 6);
  assert.equal((await commit(OLD, oldBody, oldPreview)).status, 201);
  assert.equal((await commit(FAMILY, familyBody, familyPreview)).status, 409, '对端已暂存，Family 的旧预览（也是暂存）作废');
  assert.equal((await ledger(FAMILY)).length, 0);
  const retry = await previewAndCommit(FAMILY, familyBody);
  assert.equal(retry.commit.status, 201, JSON.stringify(retry.commit.body));
  await assertSixPairsWritten(world);
});

// ─────────────────────────────────────────────────────────────
// 失败：两端一起待核对，独立流水继续
// ─────────────────────────────────────────────────────────────

const DIVIDEND = qtRow({
  'Transaction Date': DAY, 'Settlement Date': DAY, 'Activity Type': 'Dividends', Action: 'DIV', Symbol: 'SYNA.TO',
  Description: 'SYNTHETIC DIVIDEND', ...ZERO, 'Net Amount': '12.34', Currency: 'CAD', 'Account #': FAMILY_NO
});

test('承接成本与转出成本冲突：该证券两端待核对（暂存端保持暂存），其余五对与独立流水部分确认后照常写入', async (t) => {
  const world = freshWorld(t);
  await createOpening();
  assert.equal((await previewAndCommit(OLD, await input(oldRows()))).commit.status, 201);

  const body = { ...(await input([...familyRows({ costs: { 'SYNB.TO': 999 } }), DIVIDEND])), partial: true };
  const data = await preview(FAMILY, body);
  const rows = bySymbol(data);
  assert.deepEqual([rows['SYNB.TO'].disposition, rows['SYNB.TO'].code], ['review', 'TRANSFER_COST_CONFLICT'], JSON.stringify(rows['SYNB.TO']));
  assert.ok(rows['SYNB.TO'].options.includes('transferCost'));
  for (const item of SECURITIES.filter(entry => entry.stored !== 'SYNB.TO')) assert.equal(rows[item.stored].disposition, 'add', item.stored);
  assert.equal(cashRow(data).disposition, 'add');
  const done = await commit(FAMILY, body, data);
  assert.equal(done.status, 201, JSON.stringify(done.body));

  const familyTxs = await ledger(FAMILY);
  assert.equal(familyTxs.filter(tx => tx.symbol === 'SYNB.TO').length, 0, '冲突证券没有单端写入');
  assert.equal(familyTxs.filter(tx => tx.action === 'transfer_in').length, 4);
  assert.equal(familyTxs.filter(tx => tx.action === 'div_cash').length, 1, '独立流水继续');
  const oldTxs = await ledger(OLD);
  assert.equal(oldTxs.filter(tx => tx.symbol === 'SYNB.TO').length, 0, '转出端仍暂存，旧账户没有 SYNB 转出');
  assert.equal(world.transferLegs.filter(leg => leg.status === 'staged').length, 1);
  assert.equal(world.transferLegs.find(leg => leg.status === 'staged').symbol, 'SYNB.TO');
});

test('转出端份额不足（期初不含该证券）：两端均不写入，转入端待核对、转出暂存端保持，其余成对写入', async (t) => {
  const world = freshWorld(t);
  // 期初只含四只证券
  const response = await call('POST', `/api/source-accounts/${OLD}/opening`, {
    statementDate: OPENING_DAY,
    evidence: { accountNumber: OLD_NO, documentLabel: 'synthetic-statement-2021-11' },
    positions: SECURITIES.filter(item => item.stored !== 'SYNC.TO')
      .map(item => ({ symbol: item.stored, quantity: item.quantity, cost: { amount: item.cost, currency: item.currency } })),
    positionsComplete: true,
    cash: [{ currency: 'CAD', amount: CASH.amount }, { currency: 'USD', amount: 0 }],
    cashComplete: true
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal((await previewAndCommit(OLD, await input(oldRows()))).commit.status, 201);

  const body = { ...(await input(familyRows())), partial: true };
  const data = await preview(FAMILY, body);
  const rows = bySymbol(data);
  assert.deepEqual([rows['SYNC.TO'].disposition, rows['SYNC.TO'].code], ['error', 'TRANSFER_INSUFFICIENT_POSITION'], JSON.stringify(rows['SYNC.TO']));
  assert.equal((await commit(FAMILY, body, data)).status, 201);
  const familyTxs = await ledger(FAMILY);
  assert.equal(familyTxs.filter(tx => tx.symbol === 'SYNC.TO').length, 0);
  assert.equal(familyTxs.length, 5, '其余四对证券与一对现金写入');
  assert.equal(world.transferLegs.filter(leg => leg.status === 'staged').length, 1);
});

test('现金金额不一致：没有配对凭据，不凭空配对，现金两端各自保持暂存', async (t) => {
  const world = freshWorld(t);
  await createOpening();
  assert.equal((await previewAndCommit(OLD, await input(oldRows()))).commit.status, 201);
  const rows = familyRows();
  rows[rows.length - 1]['Net Amount'] = '150.26';
  const body = { ...(await input(rows)), partial: true };
  const data = await preview(FAMILY, body);
  assert.equal(cashRow(data).disposition, 'stage');
  assert.equal((await commit(FAMILY, body, data)).status, 201);
  const cash = [...await ledger(OLD), ...await ledger(FAMILY)].filter(tx => ['cash_in', 'cash_out'].includes(tx.action));
  assert.equal(cash.length, 0, '现金两端均未入账');
  assert.equal(world.transferLegs.filter(leg => leg.status === 'staged' && leg.kind === 'cash').length, 2);
});

// ─────────────────────────────────────────────────────────────
// 回归
// ─────────────────────────────────────────────────────────────

test('回归：Deposits 类 TF6 现金流入仍是普通现金流入（原币金额不变、不等待对端）；证券 TF6 带冒号的账面成本仍识别', async (t) => {
  freshWorld(t);
  const plain = qtRow({
    'Transaction Date': DAY, 'Settlement Date': DAY, 'Activity Type': 'Deposits', Action: 'TF6', Symbol: '',
    Description: 'SYNTHETIC CASH TRANSFER IN', ...ZERO, 'Net Amount': '500.00', Currency: 'CAD', 'Account #': FAMILY_NO
  });
  const colon = qtRow({
    'Transaction Date': DAY, 'Settlement Date': DAY, 'Activity Type': 'Transfers', Action: 'TF6', Symbol: 'SYNA.TO',
    Description: 'SYNTHETIC SECURITY TRANSFER IN BOOK VALUE: $1,000.00', ...ZERO, Quantity: '100.00000', 'Net Amount': '0.00', 'Account #': FAMILY_NO
  });
  const data = await preview(FAMILY, await input([plain, colon]));
  const rows = data.rows;
  const cash = rows.find(row => !row.candidate.symbol);
  assert.deepEqual([cash.disposition, cash.candidate.action, cash.candidate.cashAmount, cash.candidate.cashCurrency], ['add', 'cash_in', 500, 'CAD']);
  const security = rows.find(row => row.candidate.symbol);
  assert.deepEqual([security.candidate.action, security.candidate.transferCost], ['transfer_in', 1000]);
  assert.equal(security.disposition, 'stage');
});

test('删除现金划转的一端：两个账户的两端一起删除，证券两端不受影响', async (t) => {
  freshWorld(t);
  await createOpening();
  assert.equal((await previewAndCommit(OLD, await input(oldRows()))).commit.status, 201);
  assert.equal((await previewAndCommit(FAMILY, await input(familyRows()))).commit.status, 201);
  const cashLeg = (await ledger(OLD)).find(tx => tx.action === 'cash_out');
  const removed = await call('DELETE', `/api/source-accounts/${OLD}/transactions/${cashLeg._id}`);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal((await ledger(OLD)).filter(tx => tx.action === 'cash_out').length, 0);
  assert.equal((await ledger(FAMILY)).filter(tx => tx.action === 'cash_in').length, 0, '对端现金一起删除');
  assert.equal((await ledger(FAMILY)).filter(tx => tx.action === 'transfer_in').length, 5);
});

test('中断恢复：翻转前写入中断，两账户都没有划转流水、六个暂存端恢复；重试后恰好六对十二条流水', async (t) => {
  let fail = false;
  const world = freshWorld(t, {}, { beforeFlip: async () => { if (fail) throw new Error('injected interruption'); } });
  await createOpening();
  assert.equal((await previewAndCommit(OLD, await input(oldRows()))).commit.status, 201);
  fail = true;
  const familyBody = await input(familyRows());
  const first = await preview(FAMILY, familyBody);
  assert.equal((await commit(FAMILY, familyBody, first)).status, 500);
  assert.equal((await ledger(OLD)).length, 0);
  assert.equal((await ledger(FAMILY)).length, 0);
  assert.equal(world.transferLegs.filter(leg => leg.status === 'staged').length, 6);
  assert.equal(world.importBatches.filter(item => item.status === 'committing').length, 0);

  fail = false;
  const retry = await previewAndCommit(FAMILY, familyBody);
  assert.equal(retry.commit.status, 201, JSON.stringify(retry.commit.body));
  await assertSixPairsWritten(world);
});
