// server/test/integration/transactionImportCrossCurrencyResp.realdb.test.js
//
// #224：CAD 记账的 USD ETF 在真实 MongoDB 测试库上验收——期初后重放、TFO / TF6 两端、重导防重。
// 只创建 / 清理自己的合成账户、标的、映射与流水，不 drop 库；全部为合成数据（仓库为 public）；连不上 *_test 库时 before 明确失败。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-transaction-import-logs');

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { resolveTestDbUri } = require('../helpers/realDbConfig.cjs');
const app = require('../../app');
const marketData = require('@portomind/shared/services/marketData.service');
const Asset = require('@portomind/shared/models/asset');
const BrokerSymbolMapping = require('@portomind/shared/models/brokerSymbolMapping');
const ImportBatch = require('@portomind/shared/models/importBatch');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');
const TransferLeg = require('@portomind/shared/models/transferLeg');
const accounts = require('@portomind/shared/services/brokerageAccount.service');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { importPath, commitBody } = require('../helpers/accountImport');
const { ZERO, qtRow, questradeXlsx } = require('../helpers/questradeXlsx');

const RUN = `${process.pid}${Date.now() % 100000}`;
const OLD_NO = `8${RUN}`.slice(0, 8).padEnd(8, '1');
const FAMILY_NO = `7${RUN}`.slice(0, 8).padEnd(8, '2');
const CODE = `G${RUN.slice(-6).padStart(6, '0')}`;
const KEY = `${CODE}@CAD`;
const ETF = `ZX${RUN.slice(-5)}.US`;
// 现金划转按原币金额配对：用本次运行独有的金额，避免与测试库里镜像来的暂存记录误配
const CASH = Number(`${RUN.slice(-4)}.37`) + 10000;

let server;
let baseUrl;
let OLD;
let FAMILY;

test.before(async () => {
  installAdminSession();
  await mongoose.connect(resolveTestDbUri(), { serverSelectionTimeoutMS: 8000 });
  await Asset.create({ symbol: ETF, name: '合成 USD ETF', type: 'etf', market: 'US', currency: 'USD', active: true });
  ({ id: OLD } = await accounts.createBrokerageAccount({ broker: 'questrade', alias: `合成独立 RESP ${RUN}`, accountNumber: OLD_NO }));
  ({ id: FAMILY } = await accounts.createBrokerageAccount({ broker: 'questrade', alias: `合成 Family RESP ${RUN}`, accountNumber: FAMILY_NO }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  const ids = [OLD, FAMILY].filter(Boolean);
  await Promise.all([
    Transaction.deleteMany({ sourceAccountId: { $in: ids } }),
    TransferLeg.deleteMany({ sourceAccountId: { $in: ids } }),
    ImportBatch.deleteMany({ sourceAccountId: { $in: ids } }),
    BrokerSymbolMapping.deleteMany({ key: KEY }),
    SourceAccount.deleteMany({ _id: { $in: ids } }),
    Asset.deleteMany({ symbol: ETF })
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
const outRows = (quantity = 10, cash = (-CASH - 12.34).toFixed(2)) => transferRows({ accountNo: OLD_NO, action: 'TFO', quantity: -quantity, cash, description: 'SYNTHETIC RESP ACCOUNT TRANSFER OUT' });
const inRows = (quantity = 10, cash = (CASH + 12.34).toFixed(2)) => transferRows({ accountNo: FAMILY_NO, action: 'TF6', quantity, cash, description: 'SYNTHETIC RESP ACCOUNT TRANSFER BOOK VALUE $1,300.00' });

test('期初后重放、两端成对入账与重导防重：独立 RESP 份额与 CAD 现金清零', async (t) => {
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  t.mock.method(marketData, 'getLatestPriceDetails', async () => ({}));
  assert.equal((await saveMapping({ crossCurrency: true })).status, 200);
  assert.equal((await BrokerSymbolMapping.findOne({ key: KEY }).lean()).crossCurrency, true);

  await createOpening({ cash: CASH });
  await importRows(OLD, [dividendRow()]);
  // 期初之后的卖出不再超卖
  await importRows(OLD, [sellRow(4, '500.00')]);
  await importRows(FAMILY, inRows(6));
  const second = await importRows(OLD, outRows(6, (-CASH - 12.34 - 500).toFixed(2)).slice(0, 1));
  assert.deepEqual(second.rows.map(row => row.disposition), ['add']);
  // 现金端：独立账户转出全部余额
  const cashOut = outRows(6, (-CASH - 12.34 - 500).toFixed(2)).slice(1);
  const cashIn = inRows(6, (CASH + 12.34 + 500).toFixed(2)).slice(1);
  await importRows(OLD, cashOut);
  await importRows(FAMILY, cashIn);

  assert.deepEqual((await read(OLD, 'positions')).positions, []);
  assert.deepEqual((await read(OLD, 'cash')).currencies.map(c => [c.currency, c.balance]), [['CAD', 0]]);
  const family = (await read(FAMILY, 'positions')).positions;
  assert.deepEqual(family.map(p => [p.symbol, p.quantity, p.remainingCost, p.realizedPnl]), [[ETF, 6, null, 0]]);

  const stored = await Transaction.find({ sourceAccountId: { $in: [OLD, FAMILY] }, symbol: ETF, action: /^transfer_/ }).sort({ action: 1 }).lean();
  assert.deepEqual(stored.map(tx => [tx.action, tx.costUnconverted, tx.price, tx.carryCost, tx.carryCostSource]), [
    ['transfer_in', true, undefined, undefined, 'unconverted'],
    ['transfer_out', true, undefined, undefined, undefined]
  ]);

  const before = await Transaction.countDocuments({ sourceAccountId: { $in: [OLD, FAMILY] } });
  for (const [accountId, rows] of [[FAMILY, inRows(6)], [OLD, outRows(6).slice(0, 1)], [OLD, [sellRow(4, '500.00')]]]) {
    const again = await preview(accountId, await input(rows));
    assert.ok(again.rows.every(row => row.disposition === 'skip'), JSON.stringify(again.rows.map(row => [row.disposition, row.code, row.reason])));
  }
  assert.equal(await Transaction.countDocuments({ sourceAccountId: { $in: [OLD, FAMILY] } }), before);
});
