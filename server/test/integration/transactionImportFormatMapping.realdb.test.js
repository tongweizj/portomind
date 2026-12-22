// server/test/integration/transactionImportFormatMapping.realdb.test.js
//
// #220（Spec #182）：已核实映射按「券商 + 报表格式」分别保存、回读与复用，在真实 MongoDB 测试库上验收。
// 同一券商（questrade）的两种格式（questrade 原格式 / standard）使用同一原始代码，映射互不串用；
// 重新打开的批次沿用服务端记录的格式。全部为合成数据（仓库为 public）；连不上 *_test 库时 before 明确失败。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-transaction-import-logs');

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { resolveTestDbUri } = require('../helpers/realDbConfig.cjs');
const app = require('../../app');
const marketData = require('@portomind/shared/services/marketData.service');
const Asset = require('@portomind/shared/models/asset');
const BrokerSymbolMapping = require('@portomind/shared/models/brokerSymbolMapping');
const ImportSession = require('@portomind/shared/models/importSession');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');
const accounts = require('@portomind/shared/services/brokerageAccount.service');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { qtRow, questradeXlsx } = require('../helpers/questradeXlsx');

const RUN = `${process.pid}${Date.now() % 100000}`;
const NUMBER = `9${RUN}`.slice(0, 8).padEnd(8, '7');
const CODE = `Z${RUN.slice(-6)}`;
const KEY = `${CODE}@USD`;
const USD = `ZU${RUN.slice(-4)}`.toUpperCase();
const CAD = `ZC${RUN.slice(-4)}`.toUpperCase();
let server;
let baseUrl;
let accountId;

test.before(async () => {
  installAdminSession();
  await mongoose.connect(resolveTestDbUri(), { serverSelectionTimeoutMS: 8000 });
  await Asset.create([
    { symbol: `${USD}.US`, name: '合成 USD', type: 'etf', market: 'US', currency: 'USD', active: true },
    { symbol: `${CAD}.TO`, name: '合成 CAD', type: 'etf', market: 'CA', currency: 'CAD', active: true }
  ]);
  ({ id: accountId } = await accounts.createBrokerageAccount({ broker: 'questrade', alias: `合成 QT ${RUN}`, accountNumber: NUMBER }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await Promise.all([
    BrokerSymbolMapping.deleteMany({ key: KEY }),
    ImportSession.deleteMany({ sourceAccountId: accountId }),
    Transaction.deleteMany({ sourceAccountId: accountId }),
    SourceAccount.deleteMany({ _id: accountId }),
    Asset.deleteMany({ symbol: { $in: [`${USD}.US`, `${CAD}.TO`] } })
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
const base = () => `/api/source-accounts/${accountId}/import`;
const evidence = reference => ({ source: 'statement', reference });

test('同券商两种格式的同代码：映射分别保存、分别回读，原格式批次只复用 questrade 映射，重开批次沿用服务端格式', async (t) => {
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));

  const xlsx = await questradeXlsx([qtRow({ 'Account #': NUMBER, Symbol: CODE, Currency: 'USD', Quantity: '4.00000', Price: '25.00000000',
    'Gross Amount': '-100.00', 'Net Amount': '-100.00', Description: 'SYNTHETIC RESP ETF' })]);
  const qtInput = { format: 'questrade', partial: true, file: { name: 'synthetic.xlsx', encoding: 'base64', content: xlsx } };

  // 原批次：未映射
  const created = await call('POST', `${base()}/sessions`, qtInput);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const sessionId = created.body.data.sessionId;
  assert.equal(created.body.data.format, 'questrade');

  // 同一代码在两种格式下各存一条，指向不同资产
  const savedQt = await call('PUT', `${base()}/symbol-mappings`, { format: 'questrade', key: KEY, assetSymbol: `${USD}.US`, evidence: evidence('QT 月结单（合成）') });
  const savedStd = await call('PUT', `${base()}/symbol-mappings`, { format: 'standard', key: KEY, assetSymbol: `${CAD}.TO`, evidence: evidence('标准 CSV 核实（合成）') });
  assert.equal(savedQt.status, 200, JSON.stringify(savedQt.body));
  assert.equal(savedStd.status, 200, JSON.stringify(savedStd.body));

  // 回读实际存储范围：各自一条，互不串用
  const stored = await BrokerSymbolMapping.find({ key: KEY }).lean();
  assert.deepEqual(stored.map(m => [m.broker, m.format, m.assetSymbol]).sort(),
    [['questrade', 'questrade', `${USD}.US`], ['questrade', 'standard', `${CAD}.TO`]].sort());
  const listQt = (await call('GET', `${base()}/symbol-mappings?format=questrade`)).body.data.filter(m => m.key === KEY);
  const listStd = (await call('GET', `${base()}/symbol-mappings?format=standard`)).body.data.filter(m => m.key === KEY);
  assert.deepEqual([listQt.map(m => m.assetSymbol), listStd.map(m => m.assetSymbol)], [[`${USD}.US`], [`${CAD}.TO`]]);

  // 重新打开原批次：格式仍由服务端给出，重新预览按 questrade 复用 USD 映射，而不是 standard 的 CAD 映射
  const reopened = await call('GET', `${base()}/sessions/${sessionId}`);
  assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
  assert.equal(reopened.body.data.format, 'questrade');
  const row = reopened.body.data.preview.rows.find(r => r.rowNumber === 2);
  assert.equal(row.candidate?.symbol, `${USD}.US`, JSON.stringify(row));
});
