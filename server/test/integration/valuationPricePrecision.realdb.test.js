// server/test/integration/valuationPricePrecision.realdb.test.js
//
// #221：高精度单价入库后，/valuation 原样返回（不在服务端舍入），页面「采用价格」据此显示。
// 真实 MongoDB 测试库（*_test，连不上则 before 明确失败）；只创建 / 清理自己的合成账户、标的、价格与流水。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-valuation-precision-logs');

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { resolveTestDbUri } = require('../helpers/realDbConfig.cjs');
const app = require('../../app');
const Asset = require('@portomind/shared/models/asset');
const ImportSession = require('@portomind/shared/models/importSession');
const ImportBatch = require('@portomind/shared/models/importBatch');
const Price = require('@portomind/shared/models/price');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');
const accounts = require('@portomind/shared/services/brokerageAccount.service');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');

const RUN = `${process.pid}${Date.now() % 100000}`.slice(-6);
const LONG = `ZL${RUN}`.replace(/[^A-Z0-9]/gi, 'X').toUpperCase();
const TINY = `ZT${RUN}`.replace(/[^A-Z0-9]/gi, 'X').toUpperCase();
let server; let baseUrl; let accountId;

test.before(async () => {
  installAdminSession();
  await mongoose.connect(resolveTestDbUri(), { serverSelectionTimeoutMS: 8000 });
  for (const sym of [LONG, TINY]) await Asset.create({ symbol: `${sym}.US`, name: `合成 ${sym}`, type: 'etf', market: 'US', currency: 'USD', active: true });
  ({ id: accountId } = await accounts.createBrokerageAccount({ broker: 'other', alias: `合成精度 ${RUN}`, accountNumber: `SYN-${RUN}` }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await Promise.all([
    Transaction.deleteMany({ sourceAccountId: accountId }), ImportSession.deleteMany({ sourceAccountId: accountId }),
    ImportBatch.deleteMany({ sourceAccountId: accountId }), SourceAccount.deleteMany({ _id: accountId }),
    Price.deleteMany({ symbol: { $in: [`${LONG}.US`, `${TINY}.US`] } }), Asset.deleteMany({ symbol: { $in: [`${LONG}.US`, `${TINY}.US`] } })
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

test('高精度单价入库后，/valuation 原样返回价格，原币市值按同一价格计算', async () => {
  const HEADER = 'activity_type,trade_date,account_number,symbol,market,quantity,unit_price,cash_amount,cash_currency,commission,pair_group,source_row';
  const row = (symbol, quantity) => `buy,2026-03-02,SYN-${RUN},${symbol},US,${quantity},1,,USD,0,,`;
  const content = [HEADER, row(LONG, 1000), row(TINY, 1000000000)].join('\n');
  const created = await call('POST', `/api/source-accounts/${accountId}/import/sessions`, { format: 'standard', partial: true, file: { name: 'synthetic.csv', content } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const view = created.body.data;
  const commit = await call('POST', `/api/source-accounts/${accountId}/import/sessions/${view.sessionId}/commit`, {
    previewToken: view.preview.previewToken, ledgerFingerprint: view.preview.ledgerFingerprint,
    ...(view.preview.accountCheck.requiresConfirmation ? { confirmedAccountId: accountId } : {})
  });
  assert.equal(commit.status, 201, JSON.stringify(commit.body));

  const now = new Date();
  await Price.create([
    { symbol: `${LONG}.US`, price: 12.123456789, currency: 'USD', market: 'US', timestamp: now },
    { symbol: `${TINY}.US`, price: 0.000000001, currency: 'USD', market: 'US', timestamp: now }
  ]);
  const stored = await Price.find({ symbol: { $in: [`${LONG}.US`, `${TINY}.US`] } }).lean();
  assert.deepEqual(Object.fromEntries(stored.map(p => [p.symbol, p.price])), { [`${LONG}.US`]: 12.123456789, [`${TINY}.US`]: 0.000000001 });

  const valuation = (await call('GET', `/api/source-accounts/${accountId}/valuation`)).body.data;
  const holding = symbol => valuation.holdings.find(h => h.symbol === `${symbol}.US`);
  assert.equal(holding(LONG).price, 12.123456789, JSON.stringify(holding(LONG)));
  assert.equal(holding(TINY).price, 0.000000001, JSON.stringify(holding(TINY)));
  assert.equal(holding(LONG).marketValue, 12123.456789, '1,000 × 12.123456789：API 不舍入，页面按现行 2 位显示 12,123.46');
  assert.ok(Math.abs(holding(TINY).marketValue - 1) < 1e-6, `1,000,000,000 × 0.000000001 ≈ 1：${holding(TINY).marketValue}`);
});
