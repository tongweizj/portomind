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

// ─────────────────────────────────────────────────────────────
// 成本核实、单端先到、文件切分、换汇回归
// ─────────────────────────────────────────────────────────────

test('转换成本互证：报表账面成本 × CNV 与转出成本吻合标记 evidence（含汇率方向）；只有账面成本而无换算依据标记 unverified 并随转入流水保存', async (t) => {
  freshWorld(t);
  const evidence = await previewAndCommit(body(await questradeXlsx([
    brw('2026-04-10', 'SYNJ.U', '100.00000', 'USD', IN_DESC), brw('2026-04-10', 'SYNJ', '-100.00000', 'CAD', OUT_DESC), BUY
  ]), { partial: true }));
  assert.deepEqual([byRow(evidence.preview)[2].transfer.costVerification, byRow(evidence.preview)[2].transfer.cnvDirection],
    ['evidence', 'in_priced_in_out']);
  assert.equal((await ledger()).find(tx => tx.action === 'transfer_in').carryCostVerification, 'evidence');
});

test('Family RESP 型 BRW（只有账面成本、没有换算依据）同样配对写入，成本标记为未独立核实，不借用其他账户的结单', async (t) => {
  freshWorld(t);
  const bookOnly = 'SYNTHETIC CURRENCY ETF JOURNAL POSITION FROM CAD COUNTER BOOK VALUE: $948.91';
  const { preview: data, commit } = await previewAndCommit(body(await questradeXlsx([
    brw('2026-04-10', 'SYNJ.U', '100.00000', 'USD', bookOnly), brw('2026-04-10', 'SYNJ', '-100.00000', 'CAD', OUT_DESC), BUY
  ]), { partial: true }));
  const rows = byRow(data);
  assert.deepEqual([rows[2].disposition, rows[3].disposition, rows[2].transfer.costVerification], ['add', 'add', 'unverified']);
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  const txIn = (await ledger()).find(tx => tx.action === 'transfer_in');
  assert.deepEqual([txIn.carryCost, txIn.carryCostSource, txIn.carryCostVerification], [948.91, 'report', 'unverified']);
});

test('单端先到：只有转出端的文件只暂存、不进账本；另一端后到时识别柜台后两端共同入账，重导不多一对', async (t) => {
  freshWorld(t);
  const first = body(await questradeXlsx([brw('2026-04-10', 'SYNJ', '-100.00000', 'CAD', OUT_DESC), BUY]), { partial: true });
  const one = await previewAndCommit(first);
  assert.equal(byRow(one.preview)[2].disposition, 'stage');
  assert.equal(one.commit.status, 201, JSON.stringify(one.commit.body));
  assert.deepEqual((await ledger()).map(tx => tx.action), ['buy'], '转出端暂存，账本没有半对');

  const second = body(await questradeXlsx([brw('2026-04-10', 'SYNJ.U', '100.00000', 'USD', IN_DESC)]), { partial: true });
  const both = await previewAndCommit(second);
  const inRow = byRow(both.preview)[2];
  assert.deepEqual([inRow.disposition, inRow.transfer.partner.kind], ['add', 'staged'], JSON.stringify(inRow));
  assert.equal(both.commit.status, 201, JSON.stringify(both.commit.body));
  assert.deepEqual((await ledger()).map(tx => tx.action).sort(), ['buy', 'transfer_in', 'transfer_out']);

  const retry = await previewAndCommit(second);
  assert.equal(retry.preview.counts.add, 0, JSON.stringify(retry.preview.rows.map(row => [row.rowNumber, row.disposition, row.code])));
  assert.equal((await ledger()).length, 3, '重试不多一对');
});

test('文件切分：500 条边界上，BRW 两端整对移到同一批，不拆成半对；第二次确认补写整对', async (t) => {
  freshWorld(t);
  const fillers = Array.from({ length: 499 }, (_, index) => qtRow({
    'Transaction Date': '2026-03-05', 'Settlement Date': '2026-03-05', 'Activity Type': 'Deposits', Action: 'CON', Symbol: '',
    Description: 'SYNTHETIC CONTRIBUTION', ...ZERO, 'Net Amount': `${index + 1}.00`
  }));
  const input = body(await questradeXlsx([
    brw('2026-04-10', 'SYNJ.U', '100.00000', 'USD', IN_DESC), brw('2026-04-10', 'SYNJ', '-100.00000', 'CAD', OUT_DESC), BUY, ...fillers
  ]), { partial: true });
  const first = await previewAndCommit(input);
  assert.deepEqual(first.preview.batches.map(batch => batch.count), [500, 2], '整对在第二批');
  assert.equal(first.commit.status, 201, JSON.stringify(first.commit.body).slice(0, 300));
  assert.equal((await ledger()).filter(tx => tx.action.startsWith('transfer')).length, 0, '第一批没有半对');

  const second = await previewAndCommit(input);
  assert.equal(second.commit.status, 201, JSON.stringify(second.commit.body).slice(0, 300));
  assert.equal((await ledger()).filter(tx => tx.action.startsWith('transfer')).length, 2);
  const third = await previewAndCommit(input);
  assert.equal(third.preview.counts.add, 0, '重试不多一对');
});

const fxt = (date, net, currency) => qtRow({ 'Transaction Date': date, 'Settlement Date': date, 'Activity Type': 'FX conversion', Action: 'FXT', Symbol: '',
  Description: 'SYNTHETIC CONVERSION - CAD/USD', ...ZERO, 'Net Amount': net, Currency: currency });

test('回归：两组 FXT 各保留两种原币与带符号净额并同组写入；缺端的 FXT 留待核对而不影响整组', async (t) => {
  freshWorld(t);
  const input = body(await questradeXlsx([
    fxt('2026-09-16', '-500.00', 'USD'), // 缺对端
    fxt('2026-09-09', '-1370.00', 'CAD'), fxt('2026-09-09', '1000.00', 'USD'),
    fxt('2026-09-02', '-2740.00', 'CAD'), fxt('2026-09-02', '2000.00', 'USD')
  ]), { partial: true });
  const { preview: data, commit } = await previewAndCommit(input);
  const rows = byRow(data);
  assert.equal(rows[2].disposition, 'review');
  assert.equal(rows[2].code, 'FX_UNPAIRED');
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  const fxLegs = (await ledger()).filter(tx => tx.action === 'fx');
  assert.equal(fxLegs.length, 4);
  const groups = new Map();
  for (const leg of fxLegs) groups.set(leg.pairGroupId, [...(groups.get(leg.pairGroupId) || []), `${leg.cashCurrency}${leg.cashAmount}`]);
  assert.deepEqual([...groups.values()].map(list => list.sort()).sort(), [['CAD-1370', 'USD1000'], ['CAD-2740', 'USD2000']]);
});

test('回归：同日多组 FXT 互为多候选时全部待核对，不凭空配出一对', async (t) => {
  freshWorld(t);
  const data = await preview(body(await questradeXlsx([
    fxt('2026-09-09', '-1370.00', 'CAD'), fxt('2026-09-09', '1000.00', 'USD'),
    fxt('2026-09-09', '-2740.00', 'CAD'), fxt('2026-09-09', '2000.00', 'USD')
  ]), { partial: true }));
  assert.equal(data.counts.add, 0, JSON.stringify(data.rows.map(row => [row.rowNumber, row.disposition, row.code])));
  assert.ok(data.rows.every(row => row.code === 'FX_PAIR_AMBIGUOUS'));
});

test('评审修复：重叠重传时一端已入账，另一端不因已入账的伙伴而被降级为 TRANSFER_PAIR_BLOCKED', async (t) => {
  const world = freshWorld(t);
  const content = await questradeXlsx([
    brw('2026-04-10', 'SYNJ.U', '100.00000', 'USD', IN_DESC),
    brw('2026-04-10', 'SYNJ', '-100.00000', 'CAD', OUT_DESC),
    BUY
  ]);
  const input = body(content, { partial: true });
  const first = await previewAndCommit(input);
  assert.equal(first.commit.status, 201, JSON.stringify(first.commit.body));
  // 转入端缺失（例如旧账本只保留了一端）：重传同一文件，转出端与买入已入账
  const inIndex = world.transactions.findIndex(tx => tx.action === 'transfer_in');
  world.transactions.splice(inIndex, 1);
  const data = await preview(input);
  const rows = byRow(data);
  assert.equal(rows[3].code, 'ALREADY_IMPORTED', JSON.stringify(data.rows.map(row => [row.rowNumber, row.disposition, row.code])));
  assert.notEqual(rows[2].code, 'TRANSFER_PAIR_BLOCKED', JSON.stringify(rows[2]));
});

test('评审修复：确认范围同样约束划转暂存端（stage）：不在确认范围内的暂存行回到待核对，不被写入', async (t) => {
  const world = freshWorld(t);
  const ImportBatch = require('@portomind/shared/models/importBatch');
  const content = await questradeXlsx([brw('2026-04-10', 'SYNJ', '-100.00000', 'CAD', OUT_DESC), BUY]);
  const sessionBase = `/api/source-accounts/${ACCOUNT}/import/sessions`;
  const created = await call('POST', sessionBase, body(content, { partial: true }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const view = created.body.data;
  assert.equal(view.preview.rows.find(row => row.rowNumber === 2).disposition, 'stage');
  // 首批写入失败：确认范围已保存，但尚未写入任何行
  const original = ImportBatch.create;
  let failOnce = true;
  t.mock.method(ImportBatch, 'create', async (...args) => {
    if (failOnce) { failOnce = false; throw new Error('synthetic connection lost'); }
    return original.apply(ImportBatch, args);
  });
  const failed = await call('POST', `${sessionBase}/${view.sessionId}/commit`, commitBody(ACCOUNT, {}, view.preview));
  assert.notEqual(failed.status, 201);
  const session = world.importSessions.find(doc => String(doc._id) === view.sessionId);
  assert.ok(session.approval, '确认范围已保存');
  // 模拟「确认之后新冒出的暂存行」：从确认范围里去掉它
  const stagedKey = view.preview.rows.find(row => row.rowNumber === 2).identity;
  session.approval.rows = session.approval.rows.filter(item => item.key !== stagedKey);
  const resumed = await call('POST', `${sessionBase}/${view.sessionId}/commit`, {});
  assert.equal(resumed.status, 201, JSON.stringify(resumed.body));
  assert.equal(world.transferLegs.length, 0, '未确认的划转行不得暂存');
  assert.equal(resumed.body.data.preview.rows.find(row => row.rowNumber === 2).status, 'needs_review');
});
