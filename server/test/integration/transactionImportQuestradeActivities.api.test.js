// server/test/integration/transactionImportQuestradeActivities.api.test.js
//
// TASK-173（#173，Spec #168）：Questrade 原报表的跨币种成交、划转与 RESP 相关活动。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 内存替身。XLSX 在测试时生成，全部为合成数据
// （无真实账号、金额；仓库为 public）。每条验收一组测试：预览 → 确认 → 账本回读 → 重导。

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
const ACCOUNT_B = '64b000000000000000000d02';
const PORTFOLIO_A = '64b000000000000000000c51';
const PORTFOLIO_B = '64b000000000000000000c52';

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
    portfolios: [
      { _id: PORTFOLIO_A, name: '合成组合 QT', currency: 'CAD' },
      { _id: PORTFOLIO_B, name: '合成组合 B', currency: 'CAD' }
    ],
    assets: [
      { _id: '64b000000000000000000e51', symbol: 'SYNQ.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true },
      { _id: '64b000000000000000000e52', symbol: 'SYNU.US', type: 'etf', market: 'US', currency: 'USD', active: true },
      { _id: '64b000000000000000000e53', symbol: 'SYNJ.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true },
      { _id: '64b000000000000000000e54', symbol: 'SYNJ.U.TO', type: 'etf', market: 'CA', currency: 'USD', active: true }
    ],
    sourceAccounts: [
      completeAccount(ACCOUNT, { broker: 'questrade', accountNumber: ACCOUNT_NO, portfolioId: PORTFOLIO_A }),
      completeAccount(ACCOUNT_B, { alias: '合成账户 乙', portfolioId: PORTFOLIO_B })
    ],
    ...extra
  });
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  return world;
}

function body(content, overrides = {}) {
  return { format: 'questrade', file: { name: 'synthetic-activities.xlsx', encoding: 'base64', content }, ...overrides };
}

async function preview(input, accountId = ACCOUNT) {
  const response = await call('POST', importPath(accountId, 'preview'), input);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

async function previewAndCommit(input) {
  const data = await preview(input);
  const commit = await call('POST', importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, input, data));
  return { preview: data, commit };
}

async function ledger(accountId = ACCOUNT) {
  const list = await call('GET', `/api/source-accounts/${accountId}/transactions`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  return list.body.data;
}

async function positions(accountId = ACCOUNT) {
  const response = await call('GET', `/api/source-accounts/${accountId}/positions`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data.positions;
}

const byRow = data => Object.fromEntries(data.rows.map(row => [row.rowNumber, row]));

// 按币种汇总已入账流水的现金变动（不跨币种合计）
function cashByCurrency(txs) {
  const totals = {};
  for (const tx of txs) {
    if (tx.cashAmount === undefined || tx.cashAmount === null) continue;
    totals[tx.cashCurrency] = Math.round(((totals[tx.cashCurrency] || 0) + tx.cashAmount) * 100) / 100;
  }
  return totals;
}

// ─────────────────────────────────────────────────────────────
// 验收 1：描述含 EXCHANGE RATE 的跨币种成交
// ─────────────────────────────────────────────────────────────

const FX_TRADES = [
  // 美元资产以 CAD 结算：单价 / 佣金为资产币种（USD），净额为 CAD = (10×20 + 1) × 1.35
  qtRow({ 'Transaction Date': '2026-03-02', Symbol: 'SYNU', Quantity: '10.00000', Price: '20.00000000', 'Gross Amount': '-200.00',
    Commission: '-1.00', 'Net Amount': '-271.35', Currency: 'CAD', Description: 'SYNTHETIC US ETF WE ACTED AS AGENT EXCHANGE RATE: 1.3500' }),
  // 加元资产以 USD 结算：净额 = (5×30 + 0.50) × 0.74
  qtRow({ 'Transaction Date': '2026-03-03', Symbol: 'SYNQ.TO', Quantity: '5.00000', Price: '30.00000000', 'Gross Amount': '-150.00',
    Commission: '-0.50', 'Net Amount': '-111.37', Currency: 'USD', Description: 'SYNTHETIC CA ETF WE ACTED AS AGENT EXCHANGE RATE: 0.7400' })
];

test('验收 1：EXCHANGE RATE 跨币种成交保留原币单价与佣金、报表现金净额与币种，按报表汇率核对；确认、回读、重导', async (t) => {
  freshWorld(t);
  const input = body(await questradeXlsx(FX_TRADES));
  const { preview: data, commit } = await previewAndCommit(input);
  assert.equal(data.counts.add, 2, JSON.stringify(data.rows));
  const rows = byRow(data);
  const usd = rows[2].candidate;
  assert.deepEqual([rows[2].disposition, usd.symbol, usd.price, usd.fee, usd.cashAmount, usd.cashCurrency, usd.cashFxRate, usd.cashDifference],
    ['add', 'SYNU.US', 20, 1, -271.35, 'CAD', 1.35, null]);
  const cad = rows[3].candidate;
  assert.deepEqual([rows[3].disposition, cad.symbol, cad.price, cad.fee, cad.cashAmount, cad.cashCurrency, cad.cashFxRate, cad.cashDifference],
    ['add', 'SYNQ.TO', 30, 0.5, -111.37, 'USD', 0.74, null]);
  assert.equal(commit.status, 201, JSON.stringify(commit.body));

  const txs = await ledger();
  assert.deepEqual(cashByCurrency(txs), { CAD: -271.35, USD: -111.37 });
  const pos = await positions();
  const synu = pos.find(item => item.symbol === 'SYNU.US');
  assert.equal(synu.quantity, 10);
  assert.equal(synu.totalCost ?? synu.costBasis, 201, '持仓成本保留资产币种 USD（200 + 佣金 1）');
  assert.equal(pos.find(item => item.symbol === 'SYNQ.TO').quantity, 5);

  const again = await preview(input);
  assert.deepEqual([again.counts.add, again.counts.skip], [0, 2], JSON.stringify(again.rows.map(row => [row.rowNumber, row.disposition, row.code])));
  assert.equal((await ledger()).length, 2);
});

test('验收 1：汇率缺失或净额与报表汇率冲突时进入核对（CURRENCY_MISMATCH），不入账', async (t) => {
  freshWorld(t);
  const data = await preview(body(await questradeXlsx([
    // 美元上市资产以 CAD 结算，描述没有汇率
    qtRow({ 'Transaction Date': '2026-03-02', Symbol: 'SYNJ.U.TO', Quantity: '10.00000', Price: '20.00000000', 'Gross Amount': '-200.00',
      Commission: '0.00', 'Net Amount': '-270.00', Currency: 'CAD', Description: 'SYNTHETIC USD ETF WE ACTED AS AGENT' }),
    // 描述有汇率，但净额与 (成交金额 + 佣金) × 汇率 相差悬殊
    qtRow({ 'Transaction Date': '2026-03-03', Symbol: 'SYNJ.U.TO', Quantity: '10.00000', Price: '20.00000000', 'Gross Amount': '-200.00',
      Commission: '0.00', 'Net Amount': '-300.00', Currency: 'CAD', Description: 'SYNTHETIC USD ETF WE ACTED AS AGENT EXCHANGE RATE: 1.3500' })
  ])));
  const rows = byRow(data);
  for (const line of [2, 3]) {
    assert.equal(rows[line].code, 'CURRENCY_MISMATCH', JSON.stringify(rows[line]));
    assert.notEqual(rows[line].disposition, 'add');
  }
  assert.match(rows[2].reason, /汇率/);
  assert.match(rows[3].reason, /冲突/);
  assert.equal(data.blocking, true);
});
