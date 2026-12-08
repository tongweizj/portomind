// server/test/integration/transactionImportMissingInstrument.api.test.js
//
// #110（Spec #109）：预览中集中核对和匹配缺失标的（标的问题分组 instrumentIssues）。
// 样本对应 #112「共用验收数据」：NOVA×2（CA）、券商内部代码 Z000014（CAD、市场未知）、
// U01 单价更正、S01 完全一致、LUMA（US）。全部为合成数据。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 的内存替身，不连接 MongoDB。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-transaction-import-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const marketData = require('@portomind/shared/services/marketData.service');

const PORTFOLIO = '64b000000000000000000a01';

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
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

const HEADER = 'activity_type,trade_date,external_id,source_row,symbol,market,quantity,unit_price,cash_currency,commission';

function csv(rows) {
  const lines = rows.map(row => {
    const base = { activity_type: 'buy', trade_date: '2026-02-02', external_id: '', source_row: '', symbol: '', market: '', quantity: '10', unit_price: '10', cash_currency: 'CAD', commission: '0', ...row };
    return HEADER.split(',').map(key => base[key]).join(',');
  });
  return [HEADER, ...lines].join('\n');
}

// #112 共用验收数据（报表第 2–7 行）
const SAMPLE = csv([
  { source_row: '2', external_id: 'N01', symbol: 'NOVA', market: 'CA' },
  { source_row: '3', external_id: 'N02', symbol: 'NOVA', market: 'CA', trade_date: '2026-02-03' },
  { source_row: '4', external_id: 'N03', symbol: 'Z000014' },
  { source_row: '5', external_id: 'U01', symbol: 'PINE', market: 'CA', trade_date: '2026-01-10', unit_price: '11' },
  { source_row: '6', external_id: 'S01', symbol: 'PINE', market: 'CA', trade_date: '2026-01-11' },
  { source_row: '7', external_id: 'N04', symbol: 'LUMA', market: 'US', cash_currency: 'USD', unit_price: '20' }
]);

const ASSET = (id, symbol, market, currency, name) => ({ _id: `64b000000000000000000b${id}`, symbol, name, type: 'stock', market, currency, active: true });
// A（RILL.TO）已在本组合持有 → 候选；B（ORCA.TO）只能通过资产搜索选到
const A = ASSET('11', 'RILL.TO', 'CA', 'CAD', '合成标的 A');
const B = ASSET('12', 'ORCA.TO', 'CA', 'CAD', '合成标的 B');

const SEED = csv([
  { source_row: '5', external_id: 'U01', symbol: 'PINE', market: 'CA', trade_date: '2026-01-10' },
  { source_row: '6', external_id: 'S01', symbol: 'PINE', market: 'CA', trade_date: '2026-01-11' },
  { source_row: '9', external_id: 'A-SEED', symbol: 'RILL', market: 'CA', trade_date: '2026-01-02' }
]);

/** 内存世界 + 已有账本（U01 单价 10、S01、持有 A），返回来源账户引用。hooks 按引用读取，可在种子写入后再注入故障。 */
async function freshWorld(t, hooks = {}) {
  const world = installImportWorld(t, {
    portfolios: [{ _id: PORTFOLIO, name: '合成组合', currency: 'CAD' }],
    assets: [ASSET('01', 'PINE.TO', 'CA', 'CAD', '合成已有标的'), A, B]
  }, hooks);
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  const seed = { portfolioId: PORTFOLIO, format: 'standard', file: { name: 'seed.csv', content: SEED }, sourceAccount: { broker: 'other', alias: '合成测试账户' } };
  const seeded = await preview(seed);
  const commit = await call('POST', '/api/transactions/import/commit', { ...seed, previewToken: seeded.previewToken, ledgerFingerprint: seeded.ledgerFingerprint });
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  return { world, sourceAccount: { id: commit.body.data.sourceAccountId } };
}

function body(overrides = {}) {
  return {
    portfolioId: PORTFOLIO,
    format: 'standard',
    file: { name: 'sample.csv', content: SAMPLE },
    ...overrides
  };
}

async function preview(input) {
  const response = await call('POST', '/api/transactions/import/preview', input);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

const rowsByExternalId = data => Object.fromEntries(data.rows.map(row => [row.candidate.externalId, row]));

test('首次预览：标的缺失 3 行（error）、标的待核对 1 行（review），按标的分组并给出行号', async (t) => {
  const { sourceAccount } = await freshWorld(t);
  const data = await preview(body({ sourceAccount }));
  const byId = rowsByExternalId(data);
  assert.deepEqual(
    ['N01', 'N02', 'N03', 'N04'].map(id => [byId[id].disposition, byId[id].code]),
    [['error', 'ASSET_NOT_FOUND'], ['error', 'ASSET_NOT_FOUND'], ['review', 'MARKET_REQUIRED'], ['error', 'ASSET_NOT_FOUND']]
  );
  assert.equal(data.counts.error, 3);
  assert.equal(data.counts.review, 2, 'Z000014 + U01 更正（EXTERNAL_ID_CHANGED）');
  assert.equal(data.counts.skip, 1);
  assert.equal(data.format, 'standard');

  const issues = data.instrumentIssues;
  assert.deepEqual(issues.map(issue => [issue.kind, issue.rawSymbol, issue.market, issue.currency, issue.rowNumbers]), [
    ['missing', 'NOVA', 'CA', 'CAD', [2, 3]],
    ['match', 'Z000014', null, 'CAD', [4]],
    ['missing', 'LUMA', 'US', 'USD', [7]]
  ]);
  const [nova, internal, luma] = issues;
  assert.equal(nova.rowCount, 2);
  assert.deepEqual(nova.createDraft, { symbol: 'NOVA', market: 'CA', currency: 'CAD' });
  assert.deepEqual(luma.createDraft, { symbol: 'LUMA', market: 'US', currency: 'USD' });
  assert.ok(nova.reason && internal.reason && luma.reason);
  assert.equal(internal.createDraft, null);
  // 候选：本组合已持有、币种一致的已有标的；B 未持有，不在候选中
  assert.deepEqual(internal.candidates.map(c => c.symbol).sort(), ['PINE.TO', 'RILL.TO']);
  assert.deepEqual(internal.candidates.find(c => c.symbol === 'RILL.TO'), { symbol: 'RILL.TO', name: '合成标的 A', market: 'CA', currency: 'CAD' });
  assert.equal(internal.selectedSymbol, null);
  // 行与组互相可查
  assert.equal(byId.N01.instrumentKey, nova.key);
  assert.equal(byId.N03.instrumentKey, internal.key);
  assert.equal(byId.N03.symbolMapKey, internal.key);
  assert.equal(byId.U01.instrumentKey, null);
  assert.equal(byId.N03.candidate.reportSymbol, 'Z000014');
});

test('同一代码：已知市场各自分组，市场未知的行单独待核对；对市场未知组的选择不串用到已知市场的行', async (t) => {
  const { sourceAccount } = await freshWorld(t);
  const content = csv([
    { source_row: '2', external_id: 'X1', symbol: 'NOVA', market: 'CA' },
    { source_row: '3', external_id: 'X2', symbol: 'NOVA', market: 'CA' },
    { source_row: '4', external_id: 'X3', symbol: 'NOVA', market: 'US' },
    { source_row: '5', external_id: 'X4', symbol: 'NOVA' }
  ]);
  const data = await preview(body({ sourceAccount, file: { name: 'nova.csv', content } }));
  assert.deepEqual(data.instrumentIssues.map(issue => [issue.key, issue.kind, issue.market, issue.rowNumbers]), [
    ['NOVA@CA@CAD', 'missing', 'CA', [2, 3]],
    ['NOVA@US@CAD', 'missing', 'US', [4]],
    ['NOVA@CAD', 'match', null, [5]]
  ]);

  const mapped = await preview(body({ sourceAccount, file: { name: 'nova.csv', content }, symbolMap: { 'NOVA@CAD': 'RILL.TO' } }));
  const byId = rowsByExternalId(mapped);
  assert.deepEqual(['X1', 'X2', 'X3', 'X4'].map(id => [byId[id].disposition, byId[id].candidate.symbol]),
    [['error', 'NOVA.TO'], ['error', 'NOVA.TO'], ['error', 'NOVA.US'], ['add', 'RILL.TO']]);
  assert.deepEqual(mapped.instrumentIssues.map(issue => issue.key), ['NOVA@CA@CAD', 'NOVA@US@CAD']);
});

test('券商内部代码：搜索选中候选之外的已有标的 B，重新预览后整组更新并参与预计持仓；新批次不沿用手动选择', async (t) => {
  const { sourceAccount } = await freshWorld(t);
  const first = await preview(body({ sourceAccount }));
  const internal = first.instrumentIssues.find(issue => issue.rawSymbol === 'Z000014');
  assert.ok(!internal.candidates.some(c => c.symbol === B.symbol), 'B 不在候选中，需通过资产搜索选到');
  assert.ok(!(first.positionsAfter || []).some(position => position.symbol === B.symbol));

  const withB = await preview(body({ sourceAccount, symbolMap: { [internal.key]: B.symbol } }));
  const n03 = rowsByExternalId(withB).N03;
  assert.deepEqual([n03.disposition, n03.candidate.symbol, n03.candidate.reportSymbol, n03.instrumentKey], ['add', 'ORCA.TO', 'Z000014', null]);
  assert.ok(!withB.instrumentIssues.some(issue => issue.key === internal.key), '已匹配的组不再列出');
  assert.deepEqual(withB.instrumentIssues.map(issue => issue.rawSymbol), ['NOVA', 'LUMA']);
  assert.equal(withB.counts.error, 3);
  assert.equal(withB.counts.review, 1, '仅剩 U01 更正');
  const position = withB.positionsAfter.find(item => item.symbol === B.symbol);
  assert.deepEqual([position.quantity, position.currency], [10, 'CAD']);
  assert.ok(!withB.positionsAfter.some(item => item.symbol === 'NOVA.TO'), '错误行不计入预计持仓');

  // 改选 A：预览结果随之更新，旧 previewToken 作废
  const withA = await preview(body({ sourceAccount, symbolMap: { [internal.key]: A.symbol } }));
  assert.equal(rowsByExternalId(withA).N03.candidate.symbol, 'RILL.TO');
  assert.notEqual(withA.previewToken, withB.previewToken);

  // 新批次（不带 symbolMap）：按现有自动匹配规则，Z000014 仍待匹配，未预选
  const again = await preview(body({ sourceAccount }));
  const fresh = again.instrumentIssues.find(issue => issue.rawSymbol === 'Z000014');
  assert.equal(rowsByExternalId(again).N03.disposition, 'review');
  assert.equal(fresh.selectedSymbol, null);
});

test('选择的标的与报表币种不符：整组仍待匹配，显示已选标的并提示核对代码、市场和币种', async (t) => {
  const { world, sourceAccount } = await freshWorld(t);
  world.assets.push(ASSET('13', 'LUMA.US', 'US', 'USD', '合成美股'));
  const data = await preview(body({ sourceAccount, symbolMap: { 'Z000014@CAD': 'LUMA.US' } }));
  const issue = data.instrumentIssues.find(item => item.rawSymbol === 'Z000014');
  assert.deepEqual([issue.kind, issue.selectedSymbol, issue.rowNumbers], ['match', 'LUMA.US', [4]]);
  assert.match(issue.reason, /核对代码、市场和币种/);
  assert.equal(rowsByExternalId(data).N03.disposition, 'error');
  assert.ok(!data.instrumentIssues.some(item => item.rawSymbol === 'LUMA'), 'LUMA.US 已添加，第 7 行不再缺失');
});

// #111（Spec #109 AC-03）：从预览「去添加」——添加页以 createDraft 预填，经标的管理 API 保存；
// 保存标的不写账本，导入页凭原文件、设置与本批选择点一次「重新预览」即全部应用。
test('按 createDraft 经标的管理保存两个标的：账本不变，原输入与已选匹配一次重新预览全部应用', async (t) => {
  const { world, sourceAccount } = await freshWorld(t);
  const ledgerBefore = structuredClone(world.transactions);
  const first = await preview(body({ sourceAccount }));
  const internal = first.instrumentIssues.find(issue => issue.rawSymbol === 'Z000014');
  const symbolMap = { [internal.key]: A.symbol };

  for (const rawSymbol of ['NOVA', 'LUMA']) {
    const { createDraft } = first.instrumentIssues.find(issue => issue.rawSymbol === rawSymbol);
    const saved = await call('POST', '/api/assets', { ...createDraft, name: `合成 ${rawSymbol}`, type: 'stock', active: true });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
  }
  assert.deepEqual(
    world.assets.filter(asset => ['NOVA.TO', 'LUMA.US'].includes(asset.symbol)).map(asset => [asset.symbol, asset.market, asset.currency]),
    [['NOVA.TO', 'CA', 'CAD'], ['LUMA.US', 'US', 'USD']],
    '标的管理中出现完整存储代码'
  );
  assert.deepEqual(world.transactions, ledgerBefore, '保存标的不写账本');

  const again = await preview(body({ sourceAccount, symbolMap }));
  const byId = rowsByExternalId(again);
  assert.deepEqual(['N01', 'N02', 'N03', 'N04'].map(id => [byId[id].disposition, byId[id].candidate.symbol]),
    [['add', 'NOVA.TO'], ['add', 'NOVA.TO'], ['add', 'RILL.TO'], ['add', 'LUMA.US']]);
  assert.deepEqual(again.instrumentIssues, []);
  assert.deepEqual(world.transactions, ledgerBefore, '重新预览不写账本');

  // 重复保存同一标的：409，不产生第二条
  const duplicate = await call('POST', '/api/assets', { symbol: 'NOVA', market: 'CA', currency: 'CAD', name: '重复', type: 'stock' });
  assert.equal(duplicate.status, 409);
  assert.equal(world.assets.filter(asset => asset.symbol === 'NOVA.TO').length, 1);
});

// #112（Spec #109 AC-04 / AC-05）：重新预览、整批确认。预览无状态，「本批手动选择」= 请求体 symbolMap，
// 「重新预览」= 同一文件与设置 + 当前标的目录 + symbolMap 重新 POST /preview；确认按最新预览的 token 整批提交。

async function saveInstrument(symbol, market, currency) {
  const saved = await call('POST', '/api/assets', { symbol, market, currency, name: `合成 ${symbol}`, type: 'stock', active: true });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
}

test('保存的标的市场与报表不符：重新预览后第 2、3 行仍待添加，提示核对代码、市场和币种，整批不可确认', async (t) => {
  const { world, sourceAccount } = await freshWorld(t);
  await saveInstrument('NOVA', 'US', 'CAD');
  assert.ok(world.assets.some(asset => asset.symbol === 'NOVA.US'));

  const data = await preview(body({ sourceAccount }));
  const byId = rowsByExternalId(data);
  assert.deepEqual(['N01', 'N02'].map(id => byId[id].disposition), ['error', 'error']);
  const nova = data.instrumentIssues.find(issue => issue.rawSymbol === 'NOVA');
  assert.deepEqual([nova.kind, nova.market, nova.currency, nova.rowNumbers], ['missing', 'CA', 'CAD', [2, 3]]);
  assert.match(nova.reason, /NOVA\.US/);
  assert.match(nova.reason, /核对代码、市场和币种/);
  assert.equal(data.blocking, true);
});

// 回归（#109 代码审查）：保存的标的代码正确（NOVA.TO）但币种填错（USD，报表为 CAD）。
// 修复前该组从「待添加」消失，第 2、3 行只剩逐行 CURRENCY_MISMATCH，没有核对提示。
test('保存的标的代码正确但币种与报表不符：第 2、3 行仍归入 NOVA 组，提示核对代码、市场和币种，不再提供添加草稿', async (t) => {
  const { world, sourceAccount } = await freshWorld(t);
  await saveInstrument('NOVA', 'CA', 'USD');
  assert.ok(world.assets.some(asset => asset.symbol === 'NOVA.TO' && asset.currency === 'USD'));

  const data = await preview(body({ sourceAccount }));
  const byId = rowsByExternalId(data);
  assert.deepEqual(['N01', 'N02'].map(id => byId[id].disposition), ['error', 'error']);
  const nova = data.instrumentIssues.find(issue => issue.rawSymbol === 'NOVA');
  assert.ok(nova, 'NOVA 组仍列出');
  assert.deepEqual([nova.kind, nova.market, nova.currency, nova.rowNumbers], ['missing', 'CA', 'CAD', [2, 3]]);
  assert.equal(byId.N01.instrumentKey, nova.key);
  assert.match(nova.reason, /NOVA\.TO（CA · USD）/);
  assert.match(nova.reason, /核对代码、市场和币种/);
  assert.equal(nova.createDraft, null, '同一存储代码已存在，再添加会重复：应修正已保存的标的');
  assert.equal(data.blocking, true);
});

/** U01 单价更正走现有决议流程：指定更新旧流水（唯一候选）。rowKey 在重新预览间稳定。 */
function updateU01(data) {
  return { [rowsByExternalId(data).U01.rowKey]: { action: 'update' } };
}

const ledgerSnapshot = world => world.transactions.map(tx => ({ id: String(tx._id), externalId: tx.source?.externalId, symbol: tx.symbol, price: tx.price, status: tx.status }));

/** 解决全部标的项（保存 NOVA.TO、LUMA.US，第 4 行选 selection）后得到可确认的最新预览与请求体。 */
async function committablePreview(sourceAccount, selection) {
  const first = await preview(body({ sourceAccount }));
  const internalKey = first.instrumentIssues.find(issue => issue.rawSymbol === 'Z000014').key;
  await saveInstrument('NOVA', 'CA', 'CAD');
  await saveInstrument('LUMA', 'US', 'USD');
  const input = body({ sourceAccount, symbolMap: { [internalKey]: selection }, resolutions: updateU01(first) });
  return { input, data: await preview(input), internalKey };
}

test('共用数据：分步解决标的后逐次重新预览；改选 B 后旧预览被拒；按最终选择 B 整批入账', async (t) => {
  const { world, sourceAccount } = await freshWorld(t);
  const before = ledgerSnapshot(world);
  const u01Before = world.transactions.find(tx => tx.source?.externalId === 'U01');
  const s01Before = structuredClone(world.transactions.find(tx => tx.source?.externalId === 'S01'));

  // 首次预览（无任何决议）：U01 同一原成交编号已入账但单价不同，按现有匹配规则进入待核对
  // （EXTERNAL_ID_CHANGED，本 Spec 有意不改）。因此此时 review 为 2（Z000014 + U01）、update 为 0。
  const initial = await preview(body({ sourceAccount }));
  assert.deepEqual([rowsByExternalId(initial).U01.disposition, rowsByExternalId(initial).U01.code], ['review', 'EXTERNAL_ID_CHANGED']);
  assert.deepEqual([initial.counts.error, initial.counts.review, initial.counts.update, initial.counts.skip, initial.counts.add], [3, 2, 0, 1, 0]);

  // #112 的「首次预览计数」（标的缺失 3、标的待核对 1、更新 1、跳过 1）已包含用户对 U01 选择「更新旧流水」：
  // 带上该决议重新预览后计数与 #112 一致。
  const first = await preview(body({ sourceAccount, resolutions: updateU01(initial) }));
  assert.equal(rowsByExternalId(first).U01.disposition, 'update');
  assert.deepEqual([first.counts.error, first.counts.review, first.counts.update, first.counts.skip, first.counts.add], [3, 1, 1, 1, 0]);
  assert.equal(first.blocking, true);
  const internalKey = first.instrumentIssues.find(issue => issue.rawSymbol === 'Z000014').key;
  const resolutions = updateU01(first);

  // AC-04 第 2 步：第 4 行选 A + 保存 NOVA.TO → 重新预览：新增 3、更新 1、跳过 1，仅第 7 行仍缺失
  await saveInstrument('NOVA', 'CA', 'CAD');
  const step2 = await preview(body({ sourceAccount, symbolMap: { [internalKey]: A.symbol }, resolutions }));
  assert.deepEqual([step2.counts.add, step2.counts.update, step2.counts.skip, step2.counts.error, step2.counts.review], [3, 1, 1, 1, 0]);
  assert.deepEqual(step2.instrumentIssues.map(issue => [issue.rawSymbol, issue.rowNumbers]), [['LUMA', [7]]]);
  assert.equal(step2.blocking, true);
  assert.ok(!step2.positionsAfter.some(position => position.symbol === 'LUMA.US'), '第 7 行尚未计入预计持仓');

  // AC-04 第 3 步：保存 LUMA.US → 新增 4、更新 1、跳过 1，可确认；账本仍未变
  await saveInstrument('LUMA', 'US', 'USD');
  const withA = body({ sourceAccount, symbolMap: { [internalKey]: A.symbol }, resolutions });
  const step3 = await preview(withA);
  assert.deepEqual([step3.counts.add, step3.counts.update, step3.counts.skip, step3.counts.error, step3.counts.review], [4, 1, 1, 0, 0]);
  assert.deepEqual(step3.instrumentIssues, []);
  assert.equal(step3.blocking, false);
  assert.deepEqual(ledgerSnapshot(world), before);

  // AC-05 第 1 步：改选 B 后，A 的预览不能用于提交
  const withB = body({ sourceAccount, symbolMap: { [internalKey]: B.symbol }, resolutions });
  const stale = await call('POST', '/api/transactions/import/commit', { ...withB, previewToken: step3.previewToken, ledgerFingerprint: step3.ledgerFingerprint });
  assert.equal(stale.status, 409);
  assert.deepEqual([stale.body.code, stale.body.details?.reason], ['PREVIEW_STALE', 'INPUT_CHANGED']);
  assert.deepEqual(ledgerSnapshot(world), before, '被拒的提交不写账本');

  // AC-05 第 3、4 步：重新预览（选 B）后确认
  const latest = await preview(withB);
  assert.equal(rowsByExternalId(latest).N03.candidate.symbol, B.symbol);
  assert.deepEqual([latest.counts.add, latest.counts.update, latest.counts.skip], [4, 1, 1]);
  const commit = await call('POST', '/api/transactions/import/commit', { ...withB, previewToken: latest.previewToken, ledgerFingerprint: latest.ledgerFingerprint });
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  assert.deepEqual([commit.body.data.added, commit.body.data.updated, commit.body.data.skipped], [4, 1, 1]);

  const visible = world.transactions.filter(tx => tx.status !== 'pending');
  const byExternal = id => visible.filter(tx => tx.source?.externalId === id);
  assert.deepEqual(['N01', 'N02', 'N03', 'N04'].map(id => byExternal(id).map(tx => tx.symbol)),
    [['NOVA.TO'], ['NOVA.TO'], ['ORCA.TO'], ['LUMA.US']]);
  assert.ok(['N01', 'N02', 'N03', 'N04', 'U01'].every(id => String(byExternal(id)[0].sourceAccountId) === String(sourceAccount.id)));
  assert.equal(byExternal('U01').length, 1);
  assert.equal(String(byExternal('U01')[0]._id), String(u01Before._id), 'U01 保留原账本记录身份');
  assert.equal(byExternal('U01')[0].price, 11);
  assert.deepEqual(byExternal('S01'), [s01Before], 'S01 原记录未变');
  assert.equal(world.transactions.length, before.length + 4);
});

test('提交中断：最新预览可确认但写入在翻转前中断 → 无新增、U01 / S01 保留原值、记录数不变', async (t) => {
  const hooks = {};
  const { world, sourceAccount } = await freshWorld(t, hooks);
  const before = structuredClone(world.transactions);
  const { input, data } = await committablePreview(sourceAccount, B.symbol);
  assert.equal(data.blocking, false);

  hooks.beforeFlip = async () => { throw new Error('simulated crash'); };
  const commit = await call('POST', '/api/transactions/import/commit', { ...input, previewToken: data.previewToken, ledgerFingerprint: data.ledgerFingerprint });
  assert.equal(commit.status, 500);
  assert.deepEqual(world.transactions.map(tx => [String(tx._id), tx.source?.externalId, tx.price, tx.status]),
    before.map(tx => [String(tx._id), tx.source?.externalId, tx.price, tx.status]));
});

test('非标的阻塞：标的项全部解决后，缺数量的买入行仍按原有流程报错（行号、原因），整批不可确认', async (t) => {
  const { sourceAccount } = await freshWorld(t);
  const content = `${SAMPLE}\n${csv([{ source_row: '8', external_id: 'Q01', symbol: 'PINE', market: 'CA', quantity: '' }]).split('\n')[1]}`;
  const first = await preview(body({ sourceAccount }));
  const internalKey = first.instrumentIssues.find(issue => issue.rawSymbol === 'Z000014').key;
  await saveInstrument('NOVA', 'CA', 'CAD');
  await saveInstrument('LUMA', 'US', 'USD');
  const data = await preview(body({ sourceAccount, file: { name: 'sample.csv', content }, symbolMap: { [internalKey]: A.symbol }, resolutions: updateU01(first) }));
  const q01 = data.rows.find(row => row.rowNumber === 8);
  assert.equal(q01.disposition, 'error');
  assert.ok(q01.reason);
  assert.deepEqual(data.instrumentIssues, [], '不计入标的问题分组');
  assert.equal(q01.instrumentKey, null);
  assert.equal(data.counts.error, 1);
  assert.equal(data.blocking, true);
  assert.ok(data.blockingReasons.some(reason => reason.code === 'ROW_ERRORS'));
});
