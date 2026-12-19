// server/test/integration/transactionImportDirectPartial.api.test.js
//
// #172（Spec #168）：原始 XLSX 无需上传修正 CSV 即可确认可入账流水（页面一律带 partial:true；服务端默认仍为整批语义）。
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

const ACCOUNT = '64b000000000000000000d11';
const PORTFOLIO = '64b000000000000000000c61';
const ACCOUNT_NO = '90000011';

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

const post = (pathname, body) => fetch(`${baseUrl}${pathname}`, {
  method: 'POST',
  headers: { cookie: authHeaders().cookie, 'content-type': 'application/json' },
  body: JSON.stringify(body)
});

const QT_HEADERS = ['Transaction Date', 'Settlement Date', 'Action', 'Symbol', 'Description', 'Quantity', 'Price',
  'Gross Amount', 'Commission', 'Net Amount', 'Currency', 'Account #', 'Activity Type', 'Account Type'];
const ZERO = { Quantity: '0.00000', Price: '0.00000000', 'Gross Amount': '0.00', Commission: '0.00' };

function qtRow(row, accountNo = ACCOUNT_NO) {
  return {
    'Transaction Date': '2026-03-02 12:00:00 AM', 'Settlement Date': '2026-03-03 12:00:00 AM', Action: 'Buy', Symbol: 'SYNQ.TO',
    Description: 'SYNTHETIC CA EQUITY ETF WE ACTED AS AGENT', Quantity: '10.00000', Price: '20.00000000',
    'Gross Amount': '-200.00', Commission: '0.00', 'Net Amount': '-200.00', Currency: 'CAD',
    'Account #': accountNo, 'Activity Type': 'Trades', 'Account Type': 'Individual Margin', ...row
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
  const world = installImportWorld(t, {
    portfolios: [{ _id: PORTFOLIO, name: '合成组合 QT', currency: 'CAD' }],
    assets: [{ _id: '64b000000000000000000e61', symbol: 'SYNQ.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true }],
    sourceAccounts: [completeAccount(ACCOUNT, { broker: 'questrade', accountNumber: ACCOUNT_NO, portfolioId: PORTFOLIO })]
  });
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  return world;
}

// 页面对原 XLSX 与修正 CSV 一律带 partial:true（#172）；服务端不带 partial 时保持整批语义
const body = (content, overrides = {}) => ({
  format: 'questrade',
  file: { name: 'synthetic-activities.xlsx', encoding: 'base64', content },
  partial: true,
  ...overrides
});

const rowOf = (preview, rowNumber) => preview.rows.find(row => row.rowNumber === rowNumber);
const previewRaw = (input) => post(importPath(ACCOUNT, 'preview'), input);
const previewOf = async (input) => {
  const response = await previewRaw(input);
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).data;
};
const commit = (input, preview) => post(importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, input, preview));

// R2 可入账买入；R3 正数佣金（解析失败）；R4 缺单价的卖出；R5 可入账费用
const mixedReport = () => xlsx([
  qtRow({}),
  qtRow({ Commission: '0.50', Description: 'POSITIVE COMMISSION' }),
  qtRow({ 'Transaction Date': '2026-03-05 12:00:00 AM', Action: 'Sell', Quantity: '-3.00000', Price: '', 'Net Amount': '60.00', Description: 'SELL NO PRICE' }),
  qtRow({ 'Activity Type': 'Fees and rebates', Action: 'FCH', Symbol: '', ...ZERO, 'Net Amount': '-4.95', Description: 'SYNTHETIC DATA FEE' })
]);

test('AC-01：原 XLSX（页面请求形状，仅 partial:true、无修正 CSV）能预览出可确认笔数并直接确认，其余行留待处理', async (t) => {
  const world = freshWorld(t);
  const input = body(await mixedReport());
  const preview = await previewOf(input);
  assert.equal(preview.blocking, false);
  assert.equal(preview.writeCount, 2);
  assert.equal(preview.counts.error, 2);
  assert.equal(rowOf(preview, 2).disposition, 'add');
  assert.equal(rowOf(preview, 3).disposition, 'error');

  const response = await commit(input, preview);
  assert.equal(response.status, 201, await response.clone().text());
  assert.equal(world.transactions.length, 2);
  assert.deepEqual(world.transactions.map(tx => tx.action).sort(), ['buy', 'fee']);

  // 其余行仍在原批次：重新预览显示错误行未入账，可下载待处理 CSV
  const after = await previewOf(input);
  assert.equal(rowOf(after, 3).disposition, 'error');
  assert.equal(rowOf(after, 4).disposition, 'error');
  const csv = await post(`/api/source-accounts/${ACCOUNT}/import/pending-csv`, input);
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get('x-pending-row-count'), '2');
});

test('AC-02：重传原 XLSX 已入账行不再记账；全部待处理时不可确认；显式 partial:false 保持整批语义', async (t) => {
  const world = freshWorld(t);
  const input = body(await mixedReport());
  const first = await previewOf(input);
  assert.equal((await commit(input, first)).status, 201);

  const again = await previewOf(input);
  assert.equal(rowOf(again, 2).disposition, 'skip');
  assert.equal(rowOf(again, 2).code, 'ALREADY_IMPORTED');
  assert.equal(again.writeCount, 0);
  assert.equal(again.blocking, true);
  assert.equal(again.blockingReasons.some(r => r.code === 'NOTHING_TO_IMPORT'), true);
  assert.equal((await commit(input, again)).status, 422);
  assert.equal(world.transactions.length, 2);
  assert.equal(new Set(world.transactions.map(tx => tx.source.sourceRef)).size, 2);

  // 全部行待处理
  const allBad = body(await xlsx([qtRow({ Commission: '0.50', Description: 'POSITIVE COMMISSION' })]));
  const none = await previewOf(allBad);
  assert.equal(none.writeCount, 0);
  assert.equal(none.blocking, true);
  assert.equal(none.blockingReasons.some(r => r.code === 'NOTHING_TO_IMPORT'), true);

  // 显式整批模式
  const strict = await previewOf({ ...input, partial: false });
  assert.equal(strict.partial, false);

});

test('AC-03：账户不匹配、缺必需列、预览过期仍阻止确认', async (t) => {
  const world = freshWorld(t);
  const wrongAccount = body(await xlsx([qtRow({}, '90000099')]));
  const mismatch = await previewRaw(wrongAccount);
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).code, 'SOURCE_ACCOUNT_MISMATCH');
  assert.equal((await post(importPath(ACCOUNT, 'commit'), { ...wrongAccount, previewToken: 'x', ledgerFingerprint: 'x' })).status, 400);

  const noColumn = body(await xlsx([qtRow({})], QT_HEADERS.filter(h => h !== 'Activity Type')));
  const missing = await previewRaw(noColumn);
  if (missing.status === 200) {
    const data = (await missing.json()).data;
    assert.equal(data.blocking, true);
    assert.equal((await commit(noColumn, data)).status, 422);
  } else {
    assert.equal(missing.status, 400);
  }

  // 预览过期：预览后账本变化
  const input = body(await mixedReport());
  const stalePreview = await previewOf(input);
  const other = body(await xlsx([qtRow({ 'Transaction Date': '2026-03-09 12:00:00 AM' })]));
  assert.equal((await commit(other, await previewOf(other))).status, 201);
  const stale = await commit(input, stalePreview);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'PREVIEW_STALE');
  assert.equal(world.transactions.length, 1);
});

test('AC-03：时区未确认（成交时间无时区）在 partial:true 下仍阻止确认，提供时区后可确认', async (t) => {
  const world = freshWorld(t);
  const header = 'activity_type,trade_date,trade_time,time_zone,symbol,market,quantity,unit_price,cash_currency,commission';
  const line = (date, time) => `buy,${date},${time},,SYNQ,CA,10,20,CAD,0`;
  const input = {
    format: 'standard', partial: true,
    file: { name: 'synthetic-tz.csv', encoding: 'text', content: [header, line('2026-03-02', '10:30:00'), line('2026-03-03', '')].join('\n') }
  };
  const preview = await previewOf(input);
  assert.equal(preview.requiresTimeZone, true);
  assert.equal(rowOf(preview, 2).code, 'TIME_ZONE_UNCONFIRMED');
  assert.equal(rowOf(preview, 3).disposition, 'add');
  assert.equal(preview.blocking, true);
  assert.ok(preview.blockingReasons.some(item => item.code === 'TIME_ZONE_REQUIRED'));
  const blocked = await commit(input, preview);
  assert.equal(blocked.status, 422);
  assert.equal((await blocked.json()).code, 'IMPORT_BLOCKED');
  assert.equal(world.transactions.length, 0);

  const confirmed = { ...input, timeZone: 'America/Toronto' };
  const ok = await previewOf(confirmed);
  assert.equal(ok.blocking, false);
  assert.equal((await commit(confirmed, ok)).status, 201);
  assert.equal(world.transactions.length, 2);
});

test('AC-03：依赖未入账买入的卖出留待核对，不单独入账', async (t) => {
  const world = freshWorld(t);
  const input = body(await xlsx([
    qtRow({ Commission: '0.50', Description: 'POSITIVE COMMISSION' }),
    qtRow({ 'Transaction Date': '2026-03-05 12:00:00 AM', Action: 'Sell', Quantity: '-3.00000', Price: '20.00000000', 'Gross Amount': '60.00', 'Net Amount': '60.00', Description: 'SELL OK' }),
    qtRow({ 'Activity Type': 'Fees and rebates', Action: 'FCH', Symbol: '', ...ZERO, 'Net Amount': '-4.95', Description: 'FEE' })
  ]));
  const preview = await previewOf(input);
  assert.equal(rowOf(preview, 3).code, 'INSUFFICIENT_POSITION');
  assert.equal((await commit(input, preview)).status, 201);
  assert.equal(world.transactions.length, 1);
});

test('AC-03：成对换汇只有一端可用时不单独入账，两端都可用时按组入账', async (t) => {
  const world = freshWorld(t);
  const header = 'activity_type,trade_date,pair_group,account_number,cash_amount,cash_currency';
  const fx = (second) => ({
    format: 'standard',
    partial: true,
    file: { name: 'synthetic-fx.csv', encoding: 'text', content: `${header}\r\nfx,2026-04-02,FX-1,${ACCOUNT_NO},-1370.00,CAD\r\nfx,2026-04-02,FX-1,${ACCOUNT_NO},1000.00,${second}\r\nfee,2026-04-02,,${ACCOUNT_NO},-1.00,CAD\r\n` }
  });
  const broken = fx('XXX');
  const preview = await previewOf(broken);
  assert.equal(preview.writeCount, 1);
  assert.equal((await commit(broken, preview)).status, 201);
  assert.equal(world.transactions.length, 1);

  const good = fx('USD');
  const ok = await previewOf(good);
  assert.equal(ok.writeCount, 2);
  assert.equal((await commit(good, ok)).status, 201);
  assert.equal(world.transactions.length, 3);
  assert.equal(new Set(world.transactions.filter(tx => tx.pairGroupId).map(tx => tx.pairGroupId)).size, 1);
});

test('不带 partial 的直连请求保持整批语义；显式 partial:false 同样整批阻塞', async (t) => {
  freshWorld(t);
  const { partial, ...bare } = body(await mixedReport());
  for (const input of [bare, { ...bare, partial: false }]) {
    const preview = await previewOf(input);
    assert.equal(preview.blocking, true);
    assert.equal((await commit(input, preview)).status, 422);
  }
});

test('AC-02：原 XLSX 确认后仍可上传修正 CSV 继续确认其余行，账本共四笔且各来源只一次', async (t) => {
  const world = freshWorld(t);
  const input = body(await mixedReport());
  assert.equal((await commit(input, await previewOf(input))).status, 201);

  const csvText = await (await post(`/api/source-accounts/${ACCOUNT}/import/pending-csv`, input)).text();
  const { parseCsv, toCsvLine } = require('@portomind/shared/services/transactionImport/csv');
  const [header, ...records] = parseCsv(csvText);
  const names = header.cells;
  const edited = records.map((record) => {
    const cells = [...record.cells];
    const rowNo = cells[names.indexOf('original_row')];
    if (rowNo === '3') cells[names.indexOf('commission')] = '0';
    if (rowNo === '4') cells[names.indexOf('unit_price')] = '20';
    return cells;
  });
  const text = `\uFEFF${[toCsvLine(names), ...edited.map(toCsvLine)].join('\r\n')}\r\n`;
  const corrected = { ...input, corrections: { name: 'corrected.csv', encoding: 'text', content: text } };
  const preview = await previewOf(corrected);
  assert.equal(preview.writeCount, 2);
  assert.equal((await commit(corrected, preview)).status, 201);
  assert.equal(world.transactions.length, 4);
  assert.equal(new Set(world.transactions.map(tx => tx.source.sourceRef)).size, 4);
});
