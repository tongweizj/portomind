// server/test/integration/transactionImportCorrectedCsv.api.test.js
//
// #170（Spec #168 AC-03 / AC-04 / AC-05）：上传修正 CSV 回原导入批次。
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
const { parseCsv, toCsvLine } = require('@portomind/shared/services/transactionImport/csv');

const ACCOUNT = '64b000000000000000000d01';
const OTHER_ACCOUNT = '64b000000000000000000d02';
const PORTFOLIO = '64b000000000000000000c51';
const ACCOUNT_NO = '90000001';
const OTHER_ACCOUNT_NO = '90000002';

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

async function xlsx(rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Activities');
  sheet.addRow(QT_HEADERS);
  for (const row of rows) sheet.addRow(QT_HEADERS.map(header => row[header] ?? null));
  return Buffer.from(await workbook.xlsx.writeBuffer()).toString('base64');
}

function freshWorld(t) {
  const world = installImportWorld(t, {
    portfolios: [{ _id: PORTFOLIO, name: '合成组合 QT', currency: 'CAD' }],
    assets: [{ _id: '64b000000000000000000e51', symbol: 'SYNQ.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true }],
    sourceAccounts: [
      completeAccount(ACCOUNT, { broker: 'questrade', accountNumber: ACCOUNT_NO, portfolioId: PORTFOLIO }),
      completeAccount(OTHER_ACCOUNT, { broker: 'questrade', accountNumber: OTHER_ACCOUNT_NO, portfolioId: PORTFOLIO })
    ]
  });
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  return world;
}

const body = (content, overrides = {}) => ({
  format: 'questrade',
  file: { name: 'synthetic-activities.xlsx', encoding: 'base64', content },
  ...overrides
});

// 合成报表（行号 = XLSX 行号，表头占第 1 行）：
// R2 可入账买入；R3 不支持的活动（描述含账号与受益人）；R4 正数佣金（解析失败）；R5 缺单价的卖出；R6 可入账费用
async function reportContent() {
  return xlsx([
    qtRow({}),
    qtRow({
      'Activity Type': 'Other', Action: 'XYZ', Symbol: '', ...ZERO, 'Net Amount': '-5.00',
      Description: `合成说明 ACCT ${ACCOUNT_NO} BENEFICIARY: SYNTHETIC PERSON`
    }),
    qtRow({ Commission: '0.50', Description: 'POSITIVE COMMISSION' }),
    qtRow({ 'Transaction Date': '2026-03-05 12:00:00 AM', Action: 'Sell', Quantity: '-3.00000', Price: '', 'Net Amount': '60.00', Commission: '0.00', Description: 'SELL NO PRICE' }),
    qtRow({ 'Activity Type': 'Fees and rebates', Action: 'FCH', Symbol: '', ...ZERO, 'Net Amount': '-4.95', Description: 'SYNTHETIC DATA FEE' })
  ]);
}

const pendingCsvOf = async (accountId, input) => {
  const response = await post(`/api/source-accounts/${accountId}/import/pending-csv`, input);
  assert.equal(response.status, 200);
  return response.text();
}

/** 编辑下载的 CSV：edits = { <original_row>: { 列名: 新值 } }，可反转行序。返回新 CSV 文本。 */
function editCsv(text, edits, { reverse = false } = {}) {
  const [header, ...records] = parseCsv(text);
  const names = header.cells;
  const lines = records.map((record) => {
    const cells = [...record.cells];
    const change = edits[cells[names.indexOf('original_row')]] || {};
    for (const [name, value] of Object.entries(change)) cells[names.indexOf(name)] = value;
    return cells;
  });
  if (reverse) lines.reverse();
  return `\uFEFF${[toCsvLine(names), ...lines.map(toCsvLine)].join('\r\n')}\r\n`;
}

const correction = (csv, name = 'corrected.csv') => ({ name, encoding: 'text', content: csv });
const rowOf = (preview, rowNumber) => preview.rows.find(row => row.rowNumber === rowNumber);
const previewOf = async (accountId, input) => {
  const response = await post(importPath(accountId, 'preview'), input);
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).data;
};

test('AC-03：只修部分行并调换行序，修正按来源标识对应原行，未改行保留原状态，可确认笔数单独计出', async (t) => {
  freshWorld(t);
  const input = body(await reportContent());
  const csv = await pendingCsvOf(ACCOUNT, input);
  const before = await previewOf(ACCOUNT, input);
  const untouched = rowOf(before, 4);

  // 补单价（R5）与活动类型（R3）；R4 保持原样；整体调换行序
  const edited = editCsv(csv, { 5: { unit_price: '20' }, 3: { activity_type: 'fee' } }, { reverse: true });
  const preview = await previewOf(ACCOUNT, { ...input, partial: true, corrections: correction(edited) });

  assert.equal(rowOf(preview, 5).disposition, 'add');
  assert.equal(rowOf(preview, 5).candidate.price, 20);
  assert.equal(rowOf(preview, 5).correction.status, 'applied');
  assert.equal(rowOf(preview, 3).disposition, 'add');
  assert.equal(rowOf(preview, 3).correction.status, 'applied');
  // 未改行：状态与原因同下载前一致
  assert.equal(rowOf(preview, 4).disposition, untouched.disposition);
  assert.equal(rowOf(preview, 4).code, untouched.code);
  assert.equal(rowOf(preview, 4).correction.status, 'unchanged');
  // 原本通过的行不受影响
  assert.equal(rowOf(preview, 2).disposition, 'add');
  assert.equal(rowOf(preview, 2).correction, null);
  assert.equal(preview.corrections.applied, 2);
  assert.equal(preview.corrections.unchanged, 1);
  // 仍有待处理行，但可确认的笔数明确：R2 R3 R5 R6
  assert.equal(preview.counts.error, 1);
  assert.equal(preview.writeCount, 4);
  assert.equal(preview.blocking, false);
});

test('AC-03：来源标识缺失、重复、被篡改或来自其他账户的行显示原因并留待处理', async (t) => {
  freshWorld(t);
  const input = body(await reportContent());
  const csv = await pendingCsvOf(ACCOUNT, input);
  const [header, ...records] = parseCsv(csv);
  const refAt = header.cells.indexOf('source_ref');
  const rowAt = header.cells.indexOf('original_row');
  const priceAt = header.cells.indexOf('unit_price');
  const refOfRow = n => records.find(record => record.cells[rowAt] === String(n)).cells[refAt];

  // 行序号不可信：把 R5 的修正挂到 R4 的来源标识上，应整体按来源标识处理（修正落到 R4，而不是 R5）
  const swapped = records.map(record => {
    const cells = [...record.cells];
    if (cells[rowAt] === '5') { cells[refAt] = refOfRow(4); cells[priceAt] = '20'; }
    return cells;
  });
  const swappedCsv = `${[toCsvLine(header.cells), ...swapped.map(toCsvLine)].join('\r\n')}\r\n`;
  const duplicated = await previewOf(ACCOUNT, { ...input, partial: true, corrections: correction(swappedCsv) });
  // R4 的来源标识在 CSV 中出现两次：两条都不采信，R4 保持原状态
  assert.equal(rowOf(duplicated, 4).correction.status, 'rejected');
  assert.equal(rowOf(duplicated, 4).correction.code, 'DUPLICATE_SOURCE_REF');
  assert.equal(rowOf(duplicated, 4).disposition, 'error');
  // R5 没有被任何记录对应，保持原状态
  assert.equal(rowOf(duplicated, 5).disposition, 'error');

  // 缺失与未知来源标识
  const tampered = editCsv(csv, { 3: { source_ref: '' }, 4: { source_ref: 'deadbeef', unit_price: '9' } });
  const unmatched = await previewOf(ACCOUNT, { ...input, partial: true, corrections: correction(tampered) });
  assert.deepEqual(unmatched.corrections.unmatched.map(item => item.code).sort(), ['MISSING_SOURCE_REF', 'UNKNOWN_SOURCE_REF']);
  assert.ok(unmatched.corrections.unmatched.every(item => item.line > 1 && item.reason));

  // 跨账户：别的账户下载的 CSV 不能用于本账户
  const otherInput = body(await xlsx([
    qtRow({}, OTHER_ACCOUNT_NO),
    qtRow({ Commission: '0.50', Description: 'POSITIVE COMMISSION' }, OTHER_ACCOUNT_NO)
  ]));
  const otherCsv = await pendingCsvOf(OTHER_ACCOUNT, otherInput);
  const cross = await previewOf(ACCOUNT, { ...input, partial: true, corrections: correction(otherCsv) });
  assert.equal(cross.corrections.applied, 0);
  assert.equal(cross.corrections.unmatched.length, 1);
  assert.equal(cross.corrections.unmatched[0].code, 'UNKNOWN_SOURCE_REF');
});

test('AC-03：遮蔽值不写入账本；备注未改动时还原原始内容，公式前缀被剥掉', async (t) => {
  const world = freshWorld(t);
  const input = body(await xlsx([
    qtRow({}),
    qtRow({ 'Activity Type': 'Other', Action: 'XYZ', Symbol: '', ...ZERO, 'Net Amount': '-5.00', Description: '=HYPERLINK("x")' }),
    qtRow({
      'Activity Type': 'Other', Action: 'XYZ', Symbol: '', ...ZERO, 'Net Amount': '-6.00',
      Description: `NOTE ACCT ${ACCOUNT_NO}`
    })
  ]));
  const csv = await pendingCsvOf(ACCOUNT, input);
  assert.ok(!csv.includes(ACCOUNT_NO));
  const edited = editCsv(csv, { 3: { activity_type: 'fee' }, 4: { activity_type: 'fee', notes: '人工补充说明' } });
  const withCorrections = { ...input, partial: true, corrections: correction(edited) };
  const preview = await previewOf(ACCOUNT, withCorrections);
  const response = await post(importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, withCorrections, preview));
  assert.equal(response.status, 201, await response.clone().text());

  const written = world.transactions;
  assert.equal(written.length, 3);
  assert.ok(!JSON.stringify(written).includes('****'), '遮蔽后的账号不得写入账本');
  assert.ok(written.some(tx => tx.notes === '=HYPERLINK("x")'), '未改动的备注还原为原始内容');
  assert.ok(written.some(tx => tx.notes === '人工补充说明'), '用户改动的备注原样写入');
  // 每条来源流水带原报表行的来源标识
  assert.ok(written.every(tx => /^[0-9a-f]{64}$/.test(tx.source.sourceRef)));
});

test('AC-04：先确认可导入行，再上传修正文件并确认；重传修正文件或原 XLSX 不会重复入账', async (t) => {
  const world = freshWorld(t);
  const input = body(await reportContent());
  const csv = await pendingCsvOf(ACCOUNT, input);

  // 1) 先确认当前可导入的行（R2 R6）
  const firstInput = { ...input, partial: true };
  const first = await previewOf(ACCOUNT, firstInput);
  assert.equal(first.writeCount, 2);
  assert.equal((await post(importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, firstInput, first))).status, 201);
  assert.equal(world.transactions.length, 2);

  // 2) 再上传修正文件（R3 R5）并确认
  const edited = editCsv(csv, { 5: { unit_price: '20' }, 3: { activity_type: 'fee' } });
  const corrected = { ...input, partial: true, corrections: correction(edited) };
  const preview = await previewOf(ACCOUNT, corrected);
  assert.equal(preview.writeCount, 2);
  const committed = await post(importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, corrected, preview));
  assert.equal(committed.status, 201);
  assert.equal(world.transactions.length, 4);
  const batch = (await committed.json()).data;
  assert.equal(batch.added, 2);
  assert.equal(batch.rows.find(row => row.rowNumber === 4).disposition, 'error');

  // 3) 重传修正文件：已入账的行显示已有结果，没有可写入的内容
  const again = await previewOf(ACCOUNT, corrected);
  assert.equal(again.corrections.alreadyImported, 2);
  assert.equal(rowOf(again, 5).disposition, 'skip');
  assert.equal(rowOf(again, 5).code, 'ALREADY_IMPORTED');
  assert.equal(rowOf(again, 5).correction.status, 'already_imported');
  const blocked = await post(importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, corrected, again));
  assert.equal(blocked.status, 422);

  // 4) 重传原 XLSX（不带修正）：修正入账的行（内容已与原报表不同）同样识别为已入账
  const original = await previewOf(ACCOUNT, { ...input, partial: true });
  for (const n of [2, 3, 5, 6]) assert.equal(rowOf(original, n).disposition, 'skip', `R${n}`);
  assert.equal(rowOf(original, 3).code, 'ALREADY_IMPORTED');
  assert.equal(original.writeCount, 0);

  // 回读账本：每条原报表流水只产生一次来源记录
  const refs = world.transactions.map(tx => tx.source.sourceRef);
  assert.equal(new Set(refs).size, 4);
  assert.equal(world.transactions.length, 4);
});

test('AC-05：修正后仍超卖的行保持待处理，其余可确认的行入账；预览后账本变化要求重新预览', async (t) => {
  const world = freshWorld(t);
  const input = body(await reportContent());
  const csv = await pendingCsvOf(ACCOUNT, input);

  // R5 卖出 500 股（远超持仓 10 股）：仍缺足够份额；R3 修正后可入账
  const edited = editCsv(csv, { 5: { unit_price: '20', quantity: '500' }, 3: { activity_type: 'fee' } });
  const corrected = { ...input, partial: true, corrections: correction(edited) };
  const preview = await previewOf(ACCOUNT, corrected);
  assert.equal(rowOf(preview, 5).disposition, 'error');
  assert.equal(rowOf(preview, 5).code, 'INSUFFICIENT_POSITION');
  assert.equal(rowOf(preview, 3).disposition, 'add');
  assert.equal(preview.blocking, false);

  // 预览后账本发生变化（另一次确认写入了 R2 R6）→ 要求重新预览
  const other = { ...input, partial: true };
  const otherPreview = await previewOf(ACCOUNT, other);
  assert.equal((await post(importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, other, otherPreview))).status, 201);
  const stale = await post(importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, corrected, preview));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'PREVIEW_STALE');

  // 重新预览后确认：只写入可成立的行，超卖行留在原批次
  const fresh = await previewOf(ACCOUNT, corrected);
  const ok = await post(importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, corrected, fresh));
  assert.equal(ok.status, 201);
  assert.equal(world.transactions.length, 3);
  const after = await previewOf(ACCOUNT, corrected);
  assert.equal(rowOf(after, 5).disposition, 'error');
  assert.equal(rowOf(after, 5).code, 'INSUFFICIENT_POSITION');
});

test('不带 partial 时，仍有错误行的整批照旧阻塞（现有整批语义不变）', async (t) => {
  freshWorld(t);
  const input = body(await reportContent());
  const preview = await previewOf(ACCOUNT, input);
  assert.equal(preview.blocking, true);
  const response = await post(importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, input, preview));
  assert.equal(response.status, 422);
});

test('不是本批次下载的 CSV（缺少来源标识列）直接拒绝', async (t) => {
  freshWorld(t);
  const input = body(await reportContent());
  const response = await post(importPath(ACCOUNT, 'preview'), {
    ...input, partial: true, corrections: correction('activity_type,trade_date\r\nfee,2026-03-02\r\n')
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'CORRECTION_NOT_PENDING_CSV');
});

test('AC-05：换汇成对流水只修一端时不单独入账，两端都修好后按组确认', async (t) => {
  const world = freshWorld(t);
  const header = 'activity_type,trade_date,pair_group,account_number,cash_amount,cash_currency';
  const report = {
    format: 'standard',
    file: {
      name: 'synthetic-fx.csv',
      encoding: 'text',
      content: `${header}\r\nfx,2026-04-02,FX-1,${ACCOUNT_NO},-1370.00,CAD\r\nfx,2026-04-02,FX-1,${ACCOUNT_NO},1000.00,XXX\r\n`
    }
  };
  const csv = await pendingCsvOf(ACCOUNT, report);

  // 对端缺失（币种无效）时，另一端不能单独写入
  const alone = await previewOf(ACCOUNT, { ...report, partial: true });
  assert.equal(alone.writeCount, 0);

  const fixed = { ...report, partial: true, corrections: correction(editCsv(csv, { 3: { cash_currency: 'USD' } })) };
  const preview = await previewOf(ACCOUNT, fixed);
  assert.equal(preview.writeCount, 2);
  assert.equal((await post(importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, fixed, preview))).status, 201);
  assert.equal(world.transactions.length, 2);
  assert.equal(new Set(world.transactions.map(tx => tx.pairGroupId)).size, 1);
});

// ---- code-review 修复（#168）----

test('review#1：来源标识不依赖描述里的完整账号与受益人姓名（只依赖遮蔽后的文本）', () => {
  const { sourceRefOf } = require('@portomind/shared/services/transactionImport/corrections');
  const rowWith = (accountNo, name) => ({
    rowKey: 'r2',
    raw: { 'account #': accountNo, description: `NOTE ACCT ${accountNo} BENEFICIARY: ${name}`, 'net amount': '-5.00' }
  });
  // 末 4 位相同、账号与姓名不同：遮蔽后的 CSV 内容一致，来源标识必须一致
  assert.equal(sourceRefOf(ACCOUNT, 'questrade', rowWith('11110001', 'PERSON A')), sourceRefOf(ACCOUNT, 'questrade', rowWith('22220001', 'PERSON B')));
  // 其他可见内容不同则不同
  const other = rowWith('11110001', 'PERSON A');
  other.raw['net amount'] = '-6.00';
  assert.notEqual(sourceRefOf(ACCOUNT, 'questrade', other), sourceRefOf(ACCOUNT, 'questrade', rowWith('11110001', 'PERSON A')));
});

test('review#2：partial 下待处理的买入在前、已通过的卖出在后，卖出保持待处理', async (t) => {
  freshWorld(t);
  const input = body(await xlsx([
    qtRow({ Commission: '0.50', Description: 'POSITIVE COMMISSION' }),
    qtRow({ 'Transaction Date': '2026-03-05 12:00:00 AM', Action: 'Sell', Quantity: '-3.00000', Price: '20.00000000', 'Gross Amount': '60.00', 'Net Amount': '60.00', Description: 'SELL OK' }),
    qtRow({ 'Activity Type': 'Fees and rebates', Action: 'FCH', Symbol: '', ...ZERO, 'Net Amount': '-4.95', Description: 'FEE' })
  ]));
  const preview = await previewOf(ACCOUNT, { ...input, partial: true });
  assert.equal(rowOf(preview, 2).disposition, 'error');
  assert.equal(rowOf(preview, 3).disposition, 'error');
  assert.equal(rowOf(preview, 3).code, 'INSUFFICIENT_POSITION');
  assert.equal(rowOf(preview, 4).disposition, 'add');
  assert.equal(preview.writeCount, 1);
});

test('review#4：Excel 改写日期与数字格式的单元格视为未改动', async (t) => {
  freshWorld(t);
  const input = body(await reportContent());
  const csv = await pendingCsvOf(ACCOUNT, input);
  const edited = editCsv(csv, { 4: { trade_date: '3/2/2026', quantity: '10.0', unit_price: '20.000', cash_amount: '-200.0' } });
  const preview = await previewOf(ACCOUNT, { ...input, partial: true, corrections: correction(edited) });
  assert.equal(rowOf(preview, 4).correction.status, 'unchanged');
  assert.equal(preview.corrections.applied, 0);
});

test('review#5：重复来源标识的汇总计数等于记录总数；base64 带 BOM 的文件首列仍被识别', async (t) => {
  freshWorld(t);
  const input = body(await reportContent());
  const csv = await pendingCsvOf(ACCOUNT, input);
  const [header, ...records] = parseCsv(csv);
  const refAt = header.cells.indexOf('source_ref');
  const rowAt = header.cells.indexOf('original_row');
  const refOfRow = n => records.find(record => record.cells[rowAt] === String(n)).cells[refAt];
  const cells = records.map(record => [...record.cells]);
  cells.find(c => c[rowAt] === '5')[refAt] = refOfRow(4);
  const text = `\uFEFF${[toCsvLine(header.cells), ...cells.map(toCsvLine)].join('\r\n')}\r\n`;
  const preview = await previewOf(ACCOUNT, {
    ...input, partial: true, corrections: { name: 'c.csv', encoding: 'base64', content: Buffer.from(text, 'utf8').toString('base64') }
  });
  const report = preview.corrections;
  assert.equal(report.rejected, 2);
  assert.equal(report.applied + report.unchanged + report.alreadyImported + report.rejected + report.unmatched.length, report.total);
});

test('review#6：预览与确认的 partial 不一致得到 409 PREVIEW_STALE', async (t) => {
  freshWorld(t);
  const input = body(await reportContent());
  const preview = await previewOf(ACCOUNT, { ...input, partial: true });
  const response = await post(importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, { ...input, partial: false }, preview));
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'PREVIEW_STALE');
});
