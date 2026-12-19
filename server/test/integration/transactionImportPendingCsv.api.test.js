// server/test/integration/transactionImportPendingCsv.api.test.js
//
// #169（Spec #168 AC-01 / AC-02）：下载待处理流水 CSV。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 内存替身；XLSX 在测试时生成；样例全为合成数据。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-transaction-import-logs');

const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const { completeAccount, importPath, commitBody } = require('../helpers/accountImport');
const marketData = require('@portomind/shared/services/marketData.service');
const { parseCsv } = require('@portomind/shared/services/transactionImport/csv');
const standardCsv = require('@portomind/shared/services/transactionImport/standardCsv');

const ACCOUNT = '64b000000000000000000d01';
const PORTFOLIO = '64b000000000000000000c51';
const ACCOUNT_NO = '90000001';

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

async function post(pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { cookie: authHeaders().cookie, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return response;
}

const QT_HEADERS = ['Transaction Date', 'Settlement Date', 'Action', 'Symbol', 'Description', 'Quantity', 'Price',
  'Gross Amount', 'Commission', 'Net Amount', 'Currency', 'Account #', 'Activity Type', 'Account Type'];
const ZERO = { Quantity: '0.00000', Price: '0.00000000', 'Gross Amount': '0.00', Commission: '0.00' };

function qtRow(row) {
  return {
    'Transaction Date': '2026-03-02 12:00:00 AM', 'Settlement Date': '2026-03-03 12:00:00 AM', Action: 'Buy', Symbol: 'SYNQ.TO',
    Description: 'SYNTHETIC CA EQUITY ETF WE ACTED AS AGENT', Quantity: '10.00000', Price: '20.00000000',
    'Gross Amount': '-200.00', Commission: '0.00', 'Net Amount': '-200.00', Currency: 'CAD',
    'Account #': ACCOUNT_NO, 'Activity Type': 'Trades', 'Account Type': 'Individual Margin', ...row
  };
}

async function xlsx(rows, headers = QT_HEADERS) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Activities');
  sheet.addRow(headers);
  for (const row of rows) sheet.addRow(headers.map(header => row[header] ?? null));
  return Buffer.from(await workbook.xlsx.writeBuffer()).toString('base64');
}

function freshWorld(t) {
  installImportWorld(t, {
    portfolios: [{ _id: PORTFOLIO, name: '合成组合 QT', currency: 'CAD' }],
    assets: [{ _id: '64b000000000000000000e51', symbol: 'SYNQ.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true }],
    sourceAccounts: [completeAccount(ACCOUNT, { broker: 'questrade', accountNumber: ACCOUNT_NO, portfolioId: PORTFOLIO })]
  });
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
}

const pendingPath = () => `/api/source-accounts/${ACCOUNT}/import/pending-csv`;

const body = (content, overrides = {}) => ({
  format: 'questrade',
  file: { name: 'synthetic-activities.xlsx', encoding: 'base64', content },
  ...overrides
});

// 把下载的 CSV 解成 [{ 列名: 值 }]
function tableOf(text) {
  const [header, ...records] = parseCsv(text);
  return records.map(record => Object.fromEntries(header.cells.map((name, index) => [name, record.cells[index] ?? ''])));
}

// 合成报表：1 条可入账、1 条不支持类型（描述含逗号、换行与中文）、1 条正数佣金（解析失败）、
// 1 条缺单价的卖出（零佣金）、1 条负数净额的费用（可入账）
async function mixedContent() {
  return xlsx([
    qtRow({}),
    qtRow({
      'Activity Type': 'Other', Action: 'XYZ', Symbol: '', ...ZERO, 'Net Amount': '-5.00',
      Description: `合成说明, 含逗号\n第二行 "引号" ACCT ${ACCOUNT_NO} BENEFICIARY: SYNTHETIC PERSON`
    }),
    qtRow({ Commission: '0.50', Description: 'POSITIVE COMMISSION' }),
    qtRow({ Action: 'Sell', Quantity: '-3.00000', Price: '', 'Net Amount': '60.00', Commission: '0.00', Description: 'SELL NO PRICE' }),
    qtRow({ 'Activity Type': 'Fees and rebates', Action: 'FCH', Symbol: '', ...ZERO, 'Net Amount': '-4.95', Description: 'SYNTHETIC DATA FEE' })
  ]);
}

test('AC-01：CSV 数据行数 = 全部错误与待核对行（含无法生成标准流水的行），已通过的行不导出', async (t) => {
  freshWorld(t);
  const input = body(await mixedContent());
  const preview = await (await post(importPath(ACCOUNT, 'preview'), input)).json();
  const pendingRows = preview.data.rows.filter(row => ['error', 'review'].includes(row.disposition));
  assert.equal(pendingRows.length, 3, JSON.stringify(preview.data.rows.map(r => [r.rowNumber, r.disposition, r.code])));

  const response = await post(pendingPath(), input);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/csv/);
  assert.match(response.headers.get('content-disposition'), /attachment; filename="portomind-pending-transactions\.csv"/);
  assert.equal(response.headers.get('x-pending-row-count'), '3');

  const table = tableOf(await response.text());
  assert.equal(table.length, pendingRows.length);
  assert.deepEqual(table.map(row => row.original_row).sort(), pendingRows.map(row => String(row.rowNumber)).sort());
  // 已通过的行（第 2 行买入、第 6 行费用）不导出
  assert.ok(!table.some(row => ['2', '6'].includes(row.original_row)));
});

test('AC-01：已入账的行不在导出范围', async (t) => {
  freshWorld(t);
  const input = body(await mixedContent());
  // 只含已通过行的批次先确认入账；再下载含全部行的原报表，已入账行被跳过
  const preview = await (await post(importPath(ACCOUNT, 'preview'), input)).json();
  assert.equal(preview.data.blocking, true);
  const okOnly = body(await xlsx([qtRow({})]));
  const okPreview = await (await post(importPath(ACCOUNT, 'preview'), okOnly)).json();
  const commit = await post(importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, okOnly, okPreview.data));
  assert.equal(commit.status, 201);

  const table = tableOf(await (await post(pendingPath(), input)).text());
  assert.ok(!table.some(row => row.original_row === '2'));
  assert.equal(table.length, 3);
});

test('AC-02：标准表头与顺序在前、附加列在后；中文、逗号、换行、负数净额、零佣金与缺失字段', async (t) => {
  freshWorld(t);
  const response = await post(pendingPath(), body(await mixedContent()));
  const text = await response.text();
  const [header] = parseCsv(text);
  const standard = standardCsv.STANDARD_COLUMNS.map(column => column.key);
  assert.deepEqual(header.cells.slice(0, standard.length), standard);
  assert.deepEqual(header.cells.slice(standard.length), [
    'original_row', 'original_activity_type', 'original_action', 'original_symbol', 'original_date', 'original_description',
    'original_quantity', 'original_price', 'original_commission', 'original_net_amount', 'original_currency',
    'failure_code', 'failure_reason', 'missing_fields', 'source_ref'
  ]);

  const byRow = Object.fromEntries(tableOf(text).map(row => [row.original_row, row]));
  // 不支持的活动：活动类型留空，标准字段只预填可可靠映射的部分；原始字段、负数净额、描述原样保留
  const unsupported = byRow['3'];
  assert.equal(unsupported.activity_type, '');
  assert.equal(unsupported.trade_date, '2026-03-02');
  assert.equal(unsupported.cash_amount, '-5.00');
  assert.equal(unsupported.original_net_amount, '-5.00');
  assert.equal(unsupported.original_activity_type, 'Other');
  assert.equal(unsupported.original_action, 'XYZ');
  assert.equal(unsupported.failure_code, 'UNSUPPORTED_ACTIVITY');
  assert.match(unsupported.failure_reason, /Other \/ XYZ/);
  assert.match(unsupported.original_description, /^合成说明, 含逗号\n第二行 "引号"/);
  // 默认遮蔽：完整账号与受益人姓名不出现在任何单元格
  assert.ok(!text.includes(ACCOUNT_NO), '完整账号不得出现在下载文件中');
  assert.ok(!text.includes('SYNTHETIC PERSON'), '受益人姓名不得出现在下载文件中');
  assert.equal(unsupported.account_number, '****0001');

  // 零佣金（明确为 0）保持 0，不当作留空；缺单价的卖出留空并指出缺哪项
  const noPrice = byRow['5'];
  assert.equal(noPrice.activity_type, 'sell');
  assert.equal(noPrice.commission, '0');
  assert.equal(noPrice.unit_price, '');
  assert.equal(noPrice.missing_fields, 'unit_price');
  assert.equal(noPrice.failure_code, 'MISSING_FIELD');
  assert.equal(noPrice.original_commission, '0.00');
  assert.equal(noPrice.original_quantity, '-3.00000');

  // 备注与原始描述以文本处理：以公式字符开头时加前缀，防止在 Excel 中被当作公式
  const risky = tableOf(await (await post(pendingPath(), body(await xlsx([
    qtRow({ 'Activity Type': 'Other', Action: 'XYZ', Symbol: '', ...ZERO, 'Net Amount': '1.00', Description: '=HYPERLINK("x")' })
  ])))).text())[0];
  assert.equal(risky.original_description, "'=HYPERLINK(\"x\")");
  assert.equal(risky.notes, "'=HYPERLINK(\"x\")");
});

test('没有任何可识别流水（缺少必需表头）或没有待处理行时不生成文件，提示先处理整批问题', async (t) => {
  freshWorld(t);
  const noHeaders = await post(pendingPath(),
    body(await xlsx([qtRow({})], ['Transaction Date', 'Symbol'])));
  assert.equal(noHeaders.status, 422);
  assert.equal((await noHeaders.json()).code, 'PENDING_CSV_UNAVAILABLE');

  const clean = await post(pendingPath(), body(await xlsx([qtRow({})])));
  assert.equal(clean.status, 422);
  assert.equal((await clean.json()).code, 'NO_PENDING_ROWS');
});
