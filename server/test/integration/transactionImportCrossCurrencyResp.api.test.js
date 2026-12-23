// server/test/integration/transactionImportCrossCurrencyResp.api.test.js
//
// #224：以 CAD 记账的 RESP 持有 USD ETF。跨币种声明（代码映射）、CAD 成本期初、TFO / TF6 转户重放清零。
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

const OLD = '64b000000000000000000d21';
const FAMILY = '64b000000000000000000d22';
const PORTFOLIO = '64b000000000000000000c62';
const OLD_NO = '90000004';
const FAMILY_NO = '90000005';
const CODE = 'G000001';
const KEY = `${CODE}@CAD`;
const ETF = 'SYNU.US';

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
    portfolios: [{ _id: PORTFOLIO, name: '合成家庭组合', currency: 'CAD' }],
    assets: [{ _id: '64b000000000000000000e71', symbol: ETF, type: 'etf', market: 'US', currency: 'USD', active: true }],
    sourceAccounts: [
      completeAccount(OLD, { alias: '合成独立 RESP', broker: 'questrade', accountNumber: OLD_NO, portfolioId: PORTFOLIO }),
      completeAccount(FAMILY, { alias: '合成 Family RESP', broker: 'questrade', accountNumber: FAMILY_NO, portfolioId: PORTFOLIO })
    ]
  });
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  t.mock.method(marketData, 'getLatestPriceDetails', async () => ({}));
  return world;
}

const saveMapping = (extra = {}, accountId = OLD) => call('PUT', `/api/source-accounts/${accountId}/import/symbol-mappings`, {
  format: 'questrade', key: KEY, assetSymbol: ETF, evidence: { source: 'statement', reference: '合成结单：该证券以 CAD 持有' }, ...extra
});

const input = async rows => ({ format: 'questrade', file: { name: 'synthetic.xlsx', encoding: 'base64', content: await questradeXlsx(rows) } });

async function preview(accountId, body) {
  const response = await call('POST', importPath(accountId, 'preview'), body);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

async function importRows(accountId, rows) {
  const body = await input(rows);
  const data = await preview(accountId, body);
  const response = await call('POST', importPath(accountId, 'commit'), commitBody(accountId, body, data));
  assert.equal(response.status, 201, JSON.stringify([response.body, data.rows.map(row => [row.code, row.reason])]));
  return data;
}

async function read(accountId, resource) {
  const response = await call('GET', `/api/source-accounts/${accountId}/${resource}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

const outcome = data => data.rows.map(row => [row.candidate.action, row.disposition, row.code]);

const dividendRow = (accountNo = OLD_NO) => qtRow({
  'Transaction Date': '2022-03-15', 'Settlement Date': '2022-03-15', 'Activity Type': 'Dividends', Action: 'DIV', Symbol: CODE,
  Description: 'SYNTHETIC US ETF CASH DIV', ...ZERO, 'Net Amount': '12.34', Currency: 'CAD', 'Account #': accountNo
});

// ─────────────────────────────────────────────────────────────
// 跨币种声明（代码映射）
// ─────────────────────────────────────────────────────────────

test('未声明跨币种：CAD 股息映射到 USD 资产仍报 CURRENCY_MISMATCH', async (t) => {
  freshWorld(t);
  assert.equal((await saveMapping()).status, 200);
  assert.deepEqual(outcome(await preview(OLD, await input([dividendRow()]))), [['div_cash', 'review', 'CURRENCY_MISMATCH']]);
});

test('声明跨币种：CAD 股息按报表现金币种入账到 USD 资产', async (t) => {
  freshWorld(t);
  const saved = await saveMapping({ crossCurrency: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.data.crossCurrency, true);
  const data = await importRows(OLD, [dividendRow()]);
  assert.deepEqual(outcome(data), [['div_cash', 'add', null]]);
  assert.deepEqual([data.rows[0].candidate.symbol, data.rows[0].candidate.cashAmount, data.rows[0].candidate.cashCurrency], [ETF, 12.34, 'CAD']);
});

test('声明跨币种不放行没有报表汇率的成交行', async (t) => {
  freshWorld(t);
  await saveMapping({ crossCurrency: true });
  const buy = qtRow({ Symbol: CODE, Currency: 'CAD', 'Account #': OLD_NO });
  assert.deepEqual(outcome(await preview(OLD, await input([buy]))), [['buy', 'review', 'CURRENCY_MISMATCH']]);
});

test('键币种与资产币种相同（或键没有币种）时不能声明跨币种', async (t) => {
  freshWorld(t);
  for (const key of [`${CODE}@USD`, CODE]) {
    const response = await saveMapping({ key, crossCurrency: true });
    assert.deepEqual([response.status, response.body.code], [400, 'INVALID_SYMBOL_MAPPING'], JSON.stringify(response.body));
  }
});

// ─────────────────────────────────────────────────────────────
// 期初：CAD 成本的 USD 持仓
// ─────────────────────────────────────────────────────────────

async function createOpening({ quantity = 10, cash = 100 } = {}) {
  const response = await call('POST', `/api/source-accounts/${OLD}/opening`, {
    statementDate: '2021-11-30',
    evidence: { accountNumber: OLD_NO, documentLabel: 'synthetic-statement-2021-11' },
    positions: [{ symbol: ETF, quantity, cost: { amount: 1300, currency: 'CAD' } }],
    positionsComplete: true,
    cash: [{ currency: 'CAD', amount: cash }],
    cashComplete: true
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.data;
}

const sellRow = (quantity, net) => qtRow({
  'Transaction Date': '2022-06-01', 'Settlement Date': '2022-06-03', Action: 'Sell', Symbol: CODE,
  Description: 'SYNTHETIC US ETF EXCHANGE RATE 1.2500', Quantity: String(-quantity), Price: '100.00000000',
  'Gross Amount': String(net), 'Net Amount': String(net), Currency: 'CAD', 'Account #': OLD_NO
});

test('CAD 成本期初：份额并入重放，成本与已实现盈亏为 null，不猜不按 0', async (t) => {
  freshWorld(t);
  await saveMapping({ crossCurrency: true });
  const { opening } = await createOpening();
  assert.equal(opening.positions[0].replayable, true);
  assert.equal(opening.positions[0].costBasis, 'other_currency');

  const held = (await read(OLD, 'positions')).positions;
  assert.deepEqual(held.map(p => [p.symbol, p.quantity, p.remainingCost, p.avgCost, p.realizedPnl]), [[ETF, 10, null, null, 0]]);

  assert.deepEqual(outcome(await importRows(OLD, [sellRow(4, '500.00')])), [['sell', 'add', null]]);
  const after = await read(OLD, 'positions');
  assert.deepEqual(after.positions.map(p => [p.quantity, p.remainingCost, p.realizedPnl]), [[6, null, null]]);
  assert.deepEqual(after.totals.map(t_ => [t_.currency, t_.remainingCost, t_.realizedPnl]), [['USD', null, null]]);
});

// ─────────────────────────────────────────────────────────────
// TFO / TF6 配对与清零
// ─────────────────────────────────────────────────────────────

const transferRows = ({ accountNo, action, quantity, cash, description }) => [
  qtRow({
    'Transaction Date': '2024-01-17', 'Settlement Date': '2024-01-17', 'Activity Type': 'Transfers', Action: action, Symbol: CODE,
    Description: description, ...ZERO, Quantity: String(quantity), 'Net Amount': '0.00', Currency: 'CAD', 'Account #': accountNo
  }),
  qtRow({
    'Transaction Date': '2024-01-17', 'Settlement Date': '2024-01-17', 'Activity Type': 'Transfers', Action: action, Symbol: '',
    Description: 'SYNTHETIC RESP CASH TRANSFER', ...ZERO, 'Net Amount': String(cash), Currency: 'CAD', 'Account #': accountNo
  })
];
const outRows = (quantity = 10, cash = '-112.34') => transferRows({ accountNo: OLD_NO, action: 'TFO', quantity: -quantity, cash, description: 'SYNTHETIC RESP ACCOUNT TRANSFER OUT' });
const inRows = (quantity = 10, cash = '112.34') => transferRows({ accountNo: FAMILY_NO, action: 'TF6', quantity, cash, description: 'SYNTHETIC RESP ACCOUNT TRANSFER BOOK VALUE $1,300.00' });

for (const order of ['old-first', 'family-first']) {
  test(`${order}：股息 + TFO / TF6 成对写入，独立 RESP 份额与 CAD 现金清零，转入成本未换算`, async (t) => {
    const world = freshWorld(t);
    await saveMapping({ crossCurrency: true });
    await createOpening();
    await importRows(OLD, [dividendRow()]);
    const sides = [[OLD, outRows()], [FAMILY, inRows()]];
    if (order === 'family-first') sides.reverse();
    await importRows(...sides[0]);
    const second = await importRows(...sides[1]);
    assert.deepEqual(second.rows.map(row => row.disposition), ['add', 'add'], JSON.stringify(second.rows.map(row => [row.code, row.reason])));

    assert.deepEqual((await read(OLD, 'positions')).positions, []);
    assert.deepEqual((await read(OLD, 'cash')).currencies.map(c => [c.currency, c.balance]), [['CAD', 0]]);
    const family = (await read(FAMILY, 'positions')).positions;
    assert.deepEqual(family.map(p => [p.symbol, p.quantity, p.remainingCost, p.currency]), [[ETF, 10, null, 'USD']]);
    assert.equal(world.transferLegs.filter(leg => leg.status === 'staged').length, 0);

    // 重导同一批：不重复入账
    for (const [accountId, rows] of sides) {
      const again = await preview(accountId, await input(rows));
      assert.deepEqual(again.rows.map(row => row.disposition), ['skip', 'skip'], JSON.stringify(again.rows.map(row => [row.code, row.reason])));
    }
  });
}

test('转出账户 USD 成本已知（有汇率的买入）：TF6 承接账本成本，不用 CAD BOOK VALUE', async (t) => {
  freshWorld(t);
  await saveMapping({ crossCurrency: true });
  await importRows(OLD, [qtRow({
    'Transaction Date': '2022-06-01', 'Settlement Date': '2022-06-03', Symbol: CODE, Description: 'SYNTHETIC US ETF EXCHANGE RATE 1.2500',
    Quantity: '10.00000', Price: '80.00000000', 'Gross Amount': '-1000.00', 'Net Amount': '-1000.00', Currency: 'CAD', 'Account #': OLD_NO
  })]);
  await importRows(OLD, outRows(10, '-5.00'));
  await importRows(FAMILY, inRows(10, '5.00'));
  const family = (await read(FAMILY, 'positions')).positions;
  assert.deepEqual(family.map(p => [p.quantity, p.remainingCost]), [[10, 800]]);
});

test('缺一端或份额不一致：整对不入账', async (t) => {
  freshWorld(t);
  await saveMapping({ crossCurrency: true });
  await createOpening();
  const alone = await importRows(OLD, outRows());
  assert.deepEqual(alone.rows.map(row => row.disposition), ['stage', 'stage']);
  assert.deepEqual((await read(OLD, 'positions')).positions.map(p => p.quantity), [10]);
  const mismatched = await preview(FAMILY, await input(inRows(9)));
  const security = mismatched.rows.find(row => row.candidate.action === 'transfer_in');
  assert.equal(security.disposition, 'stage', '份额不一致的证券端不配对');
});

test('本批显式 symbolMap 与已声明的映射指向同一标的：跨币种声明仍然生效', async (t) => {
  freshWorld(t);
  await saveMapping({ crossCurrency: true });
  await createOpening();
  const extra = { symbolMap: { [KEY]: ETF } };
  for (const [accountId, rows] of [[OLD, outRows()], [FAMILY, inRows()]]) {
    const body = { ...(await input(rows)), ...extra };
    const data = await preview(accountId, body);
    assert.ok(data.rows.every(row => ['stage', 'add'].includes(row.disposition)), JSON.stringify(data.rows.map(row => [row.code, row.reason])));
    const response = await call('POST', importPath(accountId, 'commit'), commitBody(accountId, body, data));
    assert.equal(response.status, 201, JSON.stringify(response.body));
  }
  assert.deepEqual((await read(FAMILY, 'positions')).positions.map(p => [p.quantity, p.remainingCost]), [[10, null]]);
});

test('成本未换算的划转仍可补填转入成本：按用户补填承接', async (t) => {
  freshWorld(t);
  await saveMapping({ crossCurrency: true });
  await createOpening();
  await importRows(OLD, outRows());
  const body = await input(inRows());
  const first = await preview(FAMILY, body);
  const security = first.rows.find(row => row.candidate.action === 'transfer_in');
  assert.deepEqual([security.transfer.removedCost, security.transfer.carryCostSource], [null, 'unconverted']);
  const withCost = { ...body, resolutions: { [security.rowKey]: { transferCost: 900 } } };
  const data = await preview(FAMILY, withCost);
  const response = await call('POST', importPath(FAMILY, 'commit'), commitBody(FAMILY, withCost, data));
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.deepEqual((await read(FAMILY, 'positions')).positions.map(p => [p.quantity, p.remainingCost]), [[10, 900]]);
});
