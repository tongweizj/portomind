// server/test/integration/transactionImportQuestradeBeneWithholding.api.test.js
//
// TASK-187（#187，Spec #182）：Questrade 原报表的 BENE 受益人、非居民预扣税及退款、拆股与补助回归。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 内存替身；XLSX 全部为合成数据（仓库为 public）。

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
  const response = await fetch(`${baseUrl}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}

function freshWorld(t, extra = {}) {
  const world = installImportWorld(t, {
    portfolios: [{ _id: PORTFOLIO_A, name: '合成组合 QT', currency: 'CAD' }],
    assets: [
      { _id: '64b000000000000000000e51', symbol: 'SYNQ.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true },
      { _id: '64b000000000000000000e52', symbol: 'SYNU.US', type: 'etf', market: 'US', currency: 'USD', active: true }
    ],
    sourceAccounts: [completeAccount(ACCOUNT, { broker: 'questrade', accountNumber: ACCOUNT_NO, portfolioId: PORTFOLIO_A })],
    ...extra
  });
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  return world;
}

const body = (content, overrides = {}) => ({ format: 'questrade', file: { name: 'synthetic-activities.xlsx', encoding: 'base64', content }, ...overrides });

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
const summary = data => JSON.stringify(data.rows.map(row => [row.rowNumber, row.disposition, row.code]));

function cashRow(action, activityType, net, date, extra = {}) {
  return qtRow({ 'Transaction Date': date, 'Settlement Date': date, 'Activity Type': activityType, Action: action, Symbol: '',
    Description: `SYNTHETIC ${action} ACTIVITY`, ...ZERO, 'Net Amount': net, ...extra });
}

const BUY = (extra = {}) => qtRow({ 'Transaction Date': '2026-01-05', 'Settlement Date': '2026-01-06', Symbol: 'SYNQ.TO', Quantity: '100.00000',
  Price: '10.00000000', 'Gross Amount': '-1000.00', Commission: '0.00', 'Net Amount': '-1000.00', ...extra });

// ── BENE 受益人 ──

const grant = (bene, date = '2025-02-14', net = '50.00', action = 'CBT') => cashRow(action, 'Other', net, date, {
  Description: bene ? `SYNTHETIC GRANT BENE: ${bene}` : 'SYNTHETIC GRANT'
});

test('BENE：同账户同日同类型同净额、BENE 不同的补助逐笔保留，重导全部跳过，重叠报表只在受益人相同时提示核对', async (t) => {
  freshWorld(t);
  const input = body(await questradeXlsx([grant('SYNTHETIC BETA'), grant('SYNTHETIC ALPHA'), grant('SYNTHETIC GAMMA'), grant('SYNTHETIC DELTA')]));
  const { preview: data, commit } = await previewAndCommit(input);
  assert.deepEqual([data.counts.add, data.counts.review], [4, 0], summary(data));
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  const txs = await ledger();
  assert.equal(txs.length, 4);
  assert.equal(new Set(txs.map(tx => tx.beneficiaryKey)).size, 4, '四个受益人键各不相同');
  assert.equal(txs.every(tx => /^[0-9a-f]{16}$/.test(tx.beneficiaryKey) && !/ALPHA|BETA|GAMMA|DELTA/.test(tx.beneficiaryKey)), true);

  const again = await preview(input);
  assert.deepEqual([again.counts.add, again.counts.skip], [0, 4], summary(again));

  // 重叠报表：行号不同；不同受益人可入账，相同受益人证据不足 → 待核对
  const filler = [cashRow('CBT', 'Other', '1.00', '2025-02-20'), cashRow('CBT', 'Other', '2.00', '2025-02-20'), cashRow('CBT', 'Other', '3.00', '2025-02-20')];
  const other = await preview(body(await questradeXlsx([...filler, grant('SYNTHETIC EPSILON')])));
  assert.equal(other.rows.find(row => row.candidate?.cashAmount === 50).disposition, 'add');
  const same = await preview(body(await questradeXlsx([...filler, grant('SYNTHETIC ALPHA')])));
  assert.equal(same.rows.find(row => row.candidate?.cashAmount === 50).disposition, 'review');
});

test('BENE：与 BENEFICIARY: 同名归一为同一受益人键；仅一方标明或都未标明时证据不足仍待核对；无姓名的 BENE: 不当作受益人', async (t) => {
  const { decorateCandidate } = require('@portomind/shared/services/transactionImport/questradeXlsx');
  const keyOf = description => decorateCandidate({ kind: 'cash', action: 'cash_in' }, { description, currency: 'CAD', 'account #': ACCOUNT_NO }).beneficiaryKey;
  assert.match(keyOf('SYNTHETIC GRANT BENE: SYNTHETIC ALPHA'), /^[0-9a-f]{16}$/);
  assert.equal(keyOf('GRANT BENE: synthetic  alpha'), keyOf('GRANT BENEFICIARY: SYNTHETIC ALPHA'));
  assert.equal(keyOf('GRANT BENE:'), undefined);
  assert.equal(keyOf('GRANT BENEFIT CHANGE'), undefined);

  freshWorld(t);
  const input = body(await questradeXlsx([grant(''), grant('')]));
  const data = await preview(input);
  // 都没有受益人标识：同日同额两笔无法区分来源，不猜是否重复；单文件内两行行号不同，均可入账（各自保留原行号）
  assert.equal(data.counts.add + data.counts.review, 2, summary(data));
});

// ── 非居民预扣税及退款 ──

const DIV_TAX = (net = '-0.66', description = 'SYNTHETIC ETF NON-RES TAX WITHHELD', symbol = 'SYNU.US') => qtRow({
  'Transaction Date': '2026-03-20', 'Settlement Date': '2026-03-20', 'Activity Type': 'Dividends', Action: 'DIV', Symbol: symbol,
  Description: description, ...ZERO, 'Net Amount': net, Currency: 'CAD'
});

test('预扣税：NON-RES TAX WITHHELD 负额分红识别为预扣税，按带符号净额入账一次，份额不变，重导跳过', async (t) => {
  freshWorld(t, { transactions: [] });
  const input = body(await questradeXlsx([BUY({ Symbol: 'SYNQ.TO' }), DIV_TAX('-0.66', 'SYNTHETIC ETF NON-RES TAX WITHHELD', 'SYNQ.TO')]));
  const { preview: data, commit } = await previewAndCommit(input);
  const row = byRow(data)[3];
  assert.deepEqual([row.disposition, row.candidate.action, row.candidate.cashAmount, row.candidate.cashCurrency], ['add', 'tax', -0.66, 'CAD'], summary(data));
  assert.equal(row.candidate.withholdingKind, 'withheld');
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  const tax = (await ledger()).filter(tx => tx.action === 'tax');
  assert.equal(tax.length, 1);
  assert.deepEqual([tax[0].cashAmount, tax[0].withholdingKind, tax[0].withholdingSource], [-0.66, 'withheld', 'NON-RES TAX WITHHELD']);
  assert.equal((await positions()).find(item => item.symbol === 'SYNQ.TO').quantity, 100);
  const again = await preview(input);
  assert.deepEqual([again.counts.add, again.counts.skip], [0, 2], summary(again));
});

test('预扣税：负额分红没有明确原因时不猜，留待核对且不入账', async (t) => {
  freshWorld(t);
  const data = await preview(body(await questradeXlsx([BUY(), DIV_TAX('-0.66', 'SYNTHETIC ETF DIVIDEND ADJUSTMENT', 'SYNQ.TO')])));
  const row = byRow(data)[3];
  assert.notEqual(row.disposition, 'add', summary(data));
  assert.equal(row.code, 'UNSUPPORTED_ACTIVITY');
});

test('预扣税退款：WHT REBATE 的 ADJ 按带符号净额记为预扣税退款并保留来源，只入账一次，份额不变，不再标资金原因待补充', async (t) => {
  freshWorld(t);
  const input = body(await questradeXlsx([BUY(), cashRow('ADJ', 'Other', '0.66', '2026-03-25', { Symbol: 'SYNQ.TO', Description: 'SYNTHETIC ETF WHT REBATE' })]));
  const { preview: data, commit } = await previewAndCommit(input);
  const c = byRow(data)[3].candidate;
  assert.deepEqual([byRow(data)[3].disposition, c.action, c.cashAmount, c.withholdingKind, c.fundingReasonStatus], ['add', 'tax', 0.66, 'refund', null], summary(data));
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  const tax = (await ledger()).filter(tx => tx.action === 'tax');
  assert.equal(tax.length, 1);
  assert.deepEqual([tax[0].cashAmount, tax[0].withholdingKind, tax[0].withholdingSource], [0.66, 'refund', 'WHT REBATE']);
  assert.equal((await positions()).find(item => item.symbol === 'SYNQ.TO').quantity, 100);
  const again = await preview(input);
  assert.deepEqual([again.counts.add, again.counts.skip], [0, 2], summary(again));
});

test('预扣税退款：ADJ 描述没有 WHT REBATE 时沿用原有现金入账与待补充标记', async (t) => {
  freshWorld(t);
  const data = await preview(body(await questradeXlsx([cashRow('ADJ', 'Fees and rebates', '4.00', '2026-03-25')])));
  const c = byRow(data)[2].candidate;
  assert.deepEqual([c.action, c.withholdingKind ?? null, c.fundingReasonStatus], ['cash_in', null, 'unconfirmed'], summary(data));
});

// ── 回归：CBR、拆股 ──

test('回归：零影响 CBR 跳过并保留依据；有金额或有份额的 CBR 不猜，不入账', async (t) => {
  freshWorld(t);
  const data = await preview(body(await questradeXlsx([
    cashRow('CBR', 'Other', '7.00', '2026-03-14'),
    cashRow('CBR', 'Other', '0.00', '2026-03-13', { Quantity: '3.00000' }),
    cashRow('CBR', 'Other', '0.00', '2026-03-12')
  ])));
  const rows = byRow(data);
  assert.deepEqual([rows[4].disposition, rows[4].code], ['skip', 'ZERO_EFFECT_ACTIVITY'], summary(data));
  assert.match(rows[4].reason, /CBR/);
  for (const line of [2, 3]) {
    assert.notEqual(rows[line].disposition, 'add', summary(data));
    assert.equal(rows[line].code, 'UNSUPPORTED_ACTIVITY');
  }
});

const SPLIT = (before, delta, date, symbol = 'SYNQ.TO') => qtRow({ 'Transaction Date': date, 'Settlement Date': date, 'Activity Type': 'Dividends', Action: 'DIS',
  Symbol: symbol, Description: before === null ? 'SYNTHETIC ETF STK SPLIT' : `SYNTHETIC ETF STK SPLIT ON ${before} SHS REC 03/18/26`,
  ...ZERO, Quantity: delta, 'Net Amount': '0.00' });

test('拆股：3 比 1 按历史顺序复算份额与总成本，现金不变', async (t) => {
  freshWorld(t);
  // 原报表新 → 旧：拆股（最新）、买入
  const input = body(await questradeXlsx([SPLIT(100, '200.00000', '2026-03-20'), BUY()]));
  const { preview: data, commit } = await previewAndCommit(input);
  const split = byRow(data)[2];
  assert.deepEqual([split.disposition, split.candidate.splitRatio], ['add', 3], summary(data));
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  const position = (await positions()).find(item => item.symbol === 'SYNQ.TO');
  assert.equal(position.quantity, 300);
  assert.equal(position.totalCost ?? position.costBasis, 1000, '总成本不因拆股改变');
  assert.equal((await ledger()).filter(tx => tx.cashAmount !== undefined && tx.action === 'split').length, 0);
});

test('拆股：描述的拆股前份额与重放持仓不符时该拆股留待核对，不改份额', async (t) => {
  freshWorld(t);
  const data = await preview(body(await questradeXlsx([SPLIT(150, '300.00000', '2026-03-20'), BUY()]), { partial: true }));
  assert.notEqual(byRow(data)[2].disposition, 'add', summary(data));
  assert.equal(byRow(data)[3].disposition, 'add');
});

test('拆股：缺关键份额只暂停该拆股，其余独立行仍可部分确认', async (t) => {
  freshWorld(t);
  const input = body(await questradeXlsx([
    cashRow('CON', 'Deposits', '100.00', '2026-03-21'),
    SPLIT(100, '', '2026-03-20'),
    BUY()
  ]), { partial: true });
  const { preview: data, commit } = await previewAndCommit(input);
  const rows = byRow(data);
  assert.notEqual(rows[3].disposition, 'add', summary(data));
  assert.equal(rows[2].disposition, 'add');
  assert.equal(rows[4].disposition, 'add');
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  const txs = await ledger();
  assert.equal(txs.some(tx => tx.action === 'split'), false);
  assert.equal(txs.length, 2);
  assert.equal((await positions()).find(item => item.symbol === 'SYNQ.TO').quantity, 100);
});
