// server/test/integration/transactionImportQuestradeBrw.api.test.js
//
// TASK-188（#188，Spec #182）：Questrade BRW 柜台转换（SYNJ 加元柜台 / SYNJ.U 美元柜台，均为合成代码）
// 的识别与配对，以及配对在账本重放之后的共同写入保护（preview.js 的 enforceTransferPairIntegrity）。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 内存替身；XLSX 在测试时生成，全部为合成数据。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-transaction-import-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const { completeAccount, importPath, commitBody } = require('../helpers/accountImport');
const marketData = require('@portomind/shared/services/marketData.service');
const { ACCOUNT_NO, ZERO, qtRow, questradeXlsx } = require('../helpers/questradeXlsx');

const ACCOUNT = '64b000000000000000000d01';
const PORTFOLIO_A = '64b000000000000000000c51';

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
  return { status: response.status, body: await response.json().catch(() => null) };
}

function freshWorld(t, extra = {}) {
  const world = installImportWorld(t, {
    portfolios: [{ _id: PORTFOLIO_A, name: '合成组合 QT', currency: 'CAD' }],
    assets: [
      { _id: '64b000000000000000000e53', symbol: 'SYNJ.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true },
      { _id: '64b000000000000000000e54', symbol: 'SYNJ.U.TO', type: 'etf', market: 'CA', currency: 'USD', active: true },
      { _id: '64b000000000000000000e55', symbol: 'SYNK.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true }
    ],
    sourceAccounts: [completeAccount(ACCOUNT, { broker: 'questrade', accountNumber: ACCOUNT_NO, portfolioId: PORTFOLIO_A })],
    ...extra
  });
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  return world;
}

function body(content, overrides = {}) {
  return { format: 'questrade', file: { name: 'synthetic-brw.xlsx', encoding: 'base64', content }, ...overrides };
}

async function preview(input) {
  const response = await call('POST', importPath(ACCOUNT, 'preview'), input);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

async function previewAndCommit(input) {
  const data = await preview(input);
  const commit = await call('POST', importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, input, data));
  return { preview: data, commit };
}

async function ledger() {
  const list = await call('GET', `/api/source-accounts/${ACCOUNT}/transactions`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  return list.body.data;
}

async function positions() {
  const response = await call('GET', `/api/source-accounts/${ACCOUNT}/positions`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data.positions;
}

const byRow = data => Object.fromEntries(data.rows.map(row => [row.rowNumber, row]));
const brw = (date, symbol, quantity, currency, description) => qtRow({
  'Transaction Date': date, 'Settlement Date': date, 'Activity Type': 'Other', Action: 'BRW', Symbol: symbol,
  Description: description, ...ZERO, Quantity: quantity, 'Net Amount': '0.00', Currency: currency
});
const OUT_DESC = 'SYNTHETIC CURRENCY ETF JOURNAL POSITION TO USD COUNTER';
const IN_DESC = 'SYNTHETIC CURRENCY ETF JOURNAL POSITION FROM CAD COUNTER BOOK VALUE: $948.91 CNV@ 1.3700';
const BUY = qtRow({ Symbol: 'SYNJ.TO', Quantity: '100.00000', Price: '13.00000000', 'Gross Amount': '-1300.00', 'Net Amount': '-1300.00' });

// ─────────────────────────────────────────────────────────────
// 复现一：不同报表代码的柜台（SYNJ 加元 / SYNJ.U 美元）未配对
// ─────────────────────────────────────────────────────────────

test('复现一：同账户同日等额反向的 SYNJ 转出（CAD 柜台）与 SYNJ.U 转入（USD 柜台）识别为同一证券的柜台转换并共同入账', async (t) => {
  freshWorld(t);
  const content = await questradeXlsx([
    brw('2026-04-10', 'SYNJ.U', '100.00000', 'USD', IN_DESC),
    brw('2026-04-10', 'SYNJ', '-100.00000', 'CAD', OUT_DESC),
    BUY
  ]);
  const input = body(content, { partial: true });
  const { preview: data, commit } = await previewAndCommit(input);
  const rows = byRow(data);
  assert.ok(rows[2].candidate.pairGroup, '转入端应获得共同组号');
  assert.equal(rows[2].candidate.pairGroup, rows[3].candidate.pairGroup);
  assert.deepEqual([rows[2].disposition, rows[3].disposition], ['add', 'add'], JSON.stringify(data.rows.map(row => [row.rowNumber, row.disposition, row.code, row.reason])));
  assert.deepEqual([rows[3].candidate.symbol, rows[2].candidate.symbol], ['SYNJ.TO', 'SYNJ.U.TO']);
  assert.deepEqual([rows[2].transfer.carryCost, rows[2].transfer.carryCostCurrency, rows[2].transfer.removedCost, rows[2].transfer.removedCostCurrency],
    [948.91, 'USD', 1300, 'CAD']);
  assert.equal(commit.status, 201, JSON.stringify(commit.body));

  const txs = await ledger();
  assert.deepEqual(txs.map(tx => tx.action).sort(), ['buy', 'transfer_in', 'transfer_out']);
  assert.equal(txs.filter(tx => tx.action.startsWith('transfer')).every(tx => tx.cashAmount === undefined || tx.cashAmount === null), true, '转换本身不产生现金');
  const sell = txs.find(tx => tx.action === 'transfer_out');
  assert.equal(sell.realizedPnl ?? 0, 0);
  const list = await positions();
  assert.equal(list.find(p => p.symbol === 'SYNJ.TO'), undefined, '加元柜台清零');
  const usd = list.find(p => p.symbol === 'SYNJ.U.TO');
  assert.deepEqual([usd.quantity, usd.totalCost ?? usd.costBasis], [100, 948.91]);
});

test('目标柜台不唯一（同日两笔等额转入）时整个识别配对待核对，不自动选择', async (t) => {
  freshWorld(t);
  const content = await questradeXlsx([
    brw('2026-04-10', 'SYNJ.U', '100.00000', 'USD', IN_DESC),
    brw('2026-04-10', 'SYNJ.U', '100.00000', 'USD', IN_DESC),
    brw('2026-04-10', 'SYNJ', '-100.00000', 'CAD', OUT_DESC),
    BUY
  ]);
  const data = await preview(body(content, { partial: true }));
  const rows = byRow(data);
  for (const line of [2, 3, 4]) assert.notEqual(rows[line].disposition, 'add', JSON.stringify([line, rows[line].disposition, rows[line].code]));
  assert.equal(rows[5].disposition, 'add');
  const commit = await call('POST', importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, body(content, { partial: true }), data));
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  assert.deepEqual((await ledger()).map(tx => tx.action), ['buy'], '只写入独立的买入，没有半对');
});

// ─────────────────────────────────────────────────────────────
// 复现二：已配对的第二组在重放中失败时，第二组转入不得单边入账
// ─────────────────────────────────────────────────────────────

function twoGroups() {
  return [
    // 原报表新 → 旧：第二组（4-17）、第一组（4-10）、买入
    brw('2026-04-17', 'SYNJ', '100.00000', 'USD', IN_DESC),
    brw('2026-04-17', 'SYNJ', '-100.00000', 'CAD', OUT_DESC),
    brw('2026-04-10', 'SYNJ', '100.00000', 'USD', IN_DESC),
    brw('2026-04-10', 'SYNJ', '-100.00000', 'CAD', OUT_DESC),
    BUY
  ];
}
const SYMBOL_MAP = { symbolMap: { 'SYNJ@USD': 'SYNJ.U.TO' } };

test('复现二：第二组转出持仓不足时两端均留待核对，部分确认只写入有效的第一对，账本回读无半对', async (t) => {
  freshWorld(t);
  const input = body(await questradeXlsx(twoGroups()), { ...SYMBOL_MAP, partial: true });
  const { preview: data, commit } = await previewAndCommit(input);
  const rows = byRow(data);
  assert.deepEqual([rows[4].disposition, rows[5].disposition], ['add', 'add'], '第一组');
  assert.equal(rows[3].code, 'INSUFFICIENT_POSITION', JSON.stringify(rows[3]));
  assert.notEqual(rows[2].disposition, 'add', `第二组转入不得单边入账：${JSON.stringify([rows[2].disposition, rows[2].code])}`);
  assert.equal(rows[2].disposition, 'review');
  assert.equal(rows[2].code, 'TRANSFER_PAIR_BLOCKED');
  assert.deepEqual(rows[2].options, ['skip']);
  assert.equal(commit.status, 201, JSON.stringify(commit.body));

  const txs = await ledger();
  assert.deepEqual(txs.map(tx => tx.action).sort(), ['buy', 'transfer_in', 'transfer_out']);
  const usd = (await positions()).find(p => p.symbol === 'SYNJ.U.TO');
  assert.equal(usd.quantity, 100, '持仓只来自第一对');

  // 重试同一文件：不生成半对、不多一对
  const again = await previewAndCommit(input);
  assert.equal(again.preview.counts.add, 0, JSON.stringify(again.preview.rows.map(row => [row.rowNumber, row.disposition, row.code])));
  assert.equal((await ledger()).length, 3);
});

test('依赖第二组转入份额的后续卖出：转入端因配对失败退出后，该卖出按收敛后的账本重新校验并报超卖', async (t) => {
  freshWorld(t);
  const sellUsd = qtRow({ 'Transaction Date': '2026-04-18', Action: 'Sell', Symbol: 'SYNJ.U.TO', Quantity: '-200.00000', Price: '10.00000000',
    'Gross Amount': '2000.00', 'Net Amount': '2000.00', Currency: 'USD' });
  const input = body(await questradeXlsx([sellUsd, ...twoGroups()]), { ...SYMBOL_MAP, partial: true });
  const rows = byRow(await preview(input));
  // 行号：2 卖出，3-4 第二组，5-6 第一组，7 买入
  assert.equal(rows[2].disposition, 'error', JSON.stringify([rows[2].disposition, rows[2].code]));
  assert.equal(rows[2].code, 'INSUFFICIENT_POSITION');
  assert.notEqual(rows[3].disposition, 'add');
  assert.notEqual(rows[4].disposition, 'add');
  assert.deepEqual([rows[5].disposition, rows[6].disposition], ['add', 'add']);
});

test('一端被用户跳过时，另一端不能单独入账（TRANSFER_PAIR_BLOCKED），一并跳过后其余照常', async (t) => {
  freshWorld(t);
  const input = body(await questradeXlsx(twoGroups().slice(2)), { ...SYMBOL_MAP, partial: true, resolutions: { R3: { action: 'skip' } } });
  const data = await preview(input);
  const rows = byRow(data);
  assert.equal(rows[3].disposition, 'skip');
  assert.equal(rows[2].disposition, 'review', JSON.stringify(rows[2]));
  assert.equal(rows[2].code, 'TRANSFER_PAIR_BLOCKED');
  const both = await preview({ ...input, resolutions: { R3: { action: 'skip' }, R2: { action: 'skip' } } });
  assert.deepEqual([byRow(both)[2].disposition, byRow(both)[3].disposition], ['skip', 'skip']);
});
