// server/test/integration/transactionImportSession.api.test.js
//
// TASK-183（Spec #182）：可续办的导入批次。起真实 Express + 认证闸门；模型层用 helpers/importWorld 内存替身。
// 样例全为合成数据（仓库为 public，禁止使用真实券商报表）。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-transaction-import-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const marketData = require('@portomind/shared/services/marketData.service');
const ImportBatch = require('@portomind/shared/models/importBatch');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const { completeAccount } = require('../helpers/accountImport');

const ACCOUNT = '64b000000000000000000d83';
const PORTFOLIO = '64b000000000000000000a83';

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

const base = `/api/source-accounts/${ACCOUNT}/import/sessions`;
const HEADER = 'activity_type,trade_date,symbol,market,quantity,unit_price,cash_currency,commission,cash_amount';

function csv(rows) {
  const line = row => {
    const full = { activity_type: 'buy', trade_date: '2026-03-02', symbol: 'VTI', market: 'US', quantity: '1', unit_price: '100', cash_currency: 'USD', commission: '0', cash_amount: '', ...row };
    return HEADER.split(',').map(key => full[key]).join(',');
  };
  return [HEADER, ...rows.map(line)].join('\n');
}

// 第 i 天一笔买入：日期互不相同，避免互相构成疑似重复
const day = i => new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
const manyBuys = count => csv(Array.from({ length: count }, (_, i) => ({ trade_date: day(i) })));

const input = (content, extra = {}) => ({ format: 'standard', file: { name: 'synthetic.csv', content }, partial: true, ...extra });

function freshWorld(t, extra = {}) {
  const world = installImportWorld(t, {
    portfolios: [{ _id: PORTFOLIO, name: '合成组合', currency: 'USD' }],
    assets: [{ _id: '64b000000000000000000b83', symbol: 'VTI.US', type: 'etf', market: 'US', currency: 'USD', active: true }],
    sourceAccounts: [completeAccount(ACCOUNT, { portfolioId: PORTFOLIO })],
    ...extra
  });
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  return world;
}

const create = async (body) => {
  const response = await call('POST', base, body);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.data;
};
const confirmBody = view => ({
  previewToken: view.preview.previewToken,
  ledgerFingerprint: view.preview.ledgerFingerprint,
  ...(view.preview.accountCheck.requiresConfirmation ? { confirmedAccountId: ACCOUNT } : {})
});
const statusOf = (view, rowNumber) => view.preview.rows.find(row => row.rowNumber === rowNumber).status;

// 与同日同标的的手工旧流水构成疑似重复（LEGACY_CANDIDATE → 待核对）
const legacyBuy = (date, overrides = {}) => ({
  _id: '64b000000000000000000f83', portfolioId: PORTFOLIO, sourceAccountId: ACCOUNT, symbol: 'VTI.US', assetType: 'etf', market: 'US',
  currency: 'USD', action: 'buy', quantity: 1, price: 100, fee: 0, date: new Date(`${date}T00:00:00Z`), dateKind: 'date',
  updatedAt: new Date('2026-01-01'), ...overrides
});

test('原文件只上传一次：重新打开批次可回查文件、逐行状态与已确认处理', async (t) => {
  const world = freshWorld(t, { transactions: [legacyBuy('2026-03-03')] });
  const view = await create(input(csv([{ trade_date: '2026-03-02' }, { trade_date: '2026-03-03' }, { trade_date: '2026-03-04' }])));
  assert.equal(view.fileName, 'synthetic.csv');
  assert.equal(statusOf(view, 2), 'ready');
  assert.equal(statusOf(view, 3), 'needs_review');

  const commit = await call('POST', `${base}/${view.sessionId}/commit`, confirmBody(view));
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  assert.equal(commit.body.data.written.added, 2);

  // 「关闭页面」后只凭批次号重开：不再上传文件
  const reopened = (await call('GET', `${base}/${view.sessionId}`)).body.data;
  assert.equal(reopened.fileName, 'synthetic.csv');
  assert.equal(statusOf(reopened, 2), 'written');
  assert.equal(statusOf(reopened, 3), 'needs_review');
  assert.equal(statusOf(reopened, 4), 'written');
  assert.deepEqual(reopened.preview.rows.find(row => row.rowNumber === 2).decision, null);
  assert.equal(world.transactions.length, 3);
  const listed = (await call('GET', base)).body.data;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionId, view.sessionId);
});

test('疑似重复的待核对行：账本变化后缺乏新证据不被改判为可新增，仍可选择新增', async (t) => {
  const world = freshWorld(t, { transactions: [legacyBuy('2026-03-03')] });
  const view = await create(input(csv([{ trade_date: '2026-03-02' }, { trade_date: '2026-03-03' }])));
  assert.equal(statusOf(view, 3), 'needs_review');
  assert.equal(view.heldCount, 1);

  // 对照旧流水被移走：没有用户决议，不能因此自动变成可新增
  world.transactions.splice(0, world.transactions.length);
  const reopened = (await call('GET', `${base}/${view.sessionId}`)).body.data;
  const row = reopened.preview.rows.find(item => item.rowNumber === 3);
  assert.equal(row.disposition, 'review');
  assert.equal(row.code, 'HELD_FOR_REVIEW');
  assert.deepEqual(row.options, ['add', 'skip']);

  // 保留确认另一笔活动的入口：保存决议后可写入，并按决议回读
  const saved = await call('PUT', `${base}/${view.sessionId}/decisions`, { resolutions: { [row.rowKey]: { action: 'add' } } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(statusOf(saved.body.data, 3), 'ready');
  assert.deepEqual(saved.body.data.decisions.resolutions[row.rowKey], { action: 'add' });
  const commit = await call('POST', `${base}/${view.sessionId}/commit`, confirmBody(saved.body.data));
  assert.equal(commit.body.data.written.added, 2);
  assert.equal(world.transactions.length, 2);
});

test('行号变化的重传：新批次沿用同账户批次里的待核对行，不因行号不同而改判', async (t) => {
  const world = freshWorld(t, { transactions: [legacyBuy('2026-03-03')] });
  const first = await create(input(csv([{ trade_date: '2026-03-03' }])));
  assert.equal(statusOf(first, 2), 'needs_review');
  world.transactions.splice(0, world.transactions.length);

  // 重叠导出：同一笔活动出现在不同行号
  const again = await create(input(csv([{ trade_date: '2026-03-01' }, { trade_date: '2026-03-02' }, { trade_date: '2026-03-03' }])));
  assert.equal(statusOf(again, 4), 'needs_review');
  assert.equal(statusOf(again, 2), 'ready');
});

test('超过单次上限：确认一次，系统分批写入并保存进度，原文件只上传一次', async (t) => {
  const world = freshWorld(t);
  const view = await create(input(manyBuys(600)));
  assert.equal(view.preview.batches.length, 2);
  const commit = await call('POST', `${base}/${view.sessionId}/commit`, confirmBody(view));
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  assert.equal(commit.body.data.written.chunks, 2);
  assert.equal(world.transactions.length, 600);
  assert.deepEqual({ ...commit.body.data.progress, approvedAt: undefined }, { approvedAt: undefined, total: 600, written: 600, remaining: 0, needsRecheck: 0 });
  assert.equal(commit.body.data.status, 'completed');
});

test('写入中途中断：从批次看到已写入与剩余，重试续办且不重复入账', async (t) => {
  const world = freshWorld(t);
  const view = await create(input(manyBuys(600)));
  let calls = 0;
  const original = ImportBatch.create;
  t.mock.method(ImportBatch, 'create', async (...args) => {
    calls += 1;
    if (calls === 2) throw new Error('synthetic connection lost');
    return original.apply(ImportBatch, args);
  });
  const first = await call('POST', `${base}/${view.sessionId}/commit`, confirmBody(view));
  assert.equal(first.status, 201);
  assert.equal(first.body.data.interrupted.message, 'synthetic connection lost');
  assert.equal(world.transactions.length, 500);
  assert.deepEqual({ written: first.body.data.progress.written, remaining: first.body.data.progress.remaining }, { written: 500, remaining: 100 });

  // 重新打开页面：进度仍在，无需重传文件或重新确认
  const reopened = (await call('GET', `${base}/${view.sessionId}`)).body.data;
  assert.equal(reopened.progress.remaining, 100);
  assert.equal(reopened.statusCounts.written, 500);
  assert.equal(reopened.statusCounts.approved_pending, 100);

  const resumed = await call('POST', `${base}/${view.sessionId}/commit`, {});
  assert.equal(resumed.status, 201, JSON.stringify(resumed.body));
  assert.equal(world.transactions.length, 600);
  assert.equal(new Set(world.transactions.map(tx => tx.source.sourceRef)).size, 600);
  assert.equal(resumed.body.data.progress.remaining, 0);
});

test('账本在续办前变化：受影响的行回到待核对，其余确认过的行照常写入', async (t) => {
  const world = freshWorld(t);
  const view = await create(input(manyBuys(600)));
  let calls = 0;
  const original = ImportBatch.create;
  t.mock.method(ImportBatch, 'create', async (...args) => {
    calls += 1;
    if (calls === 2) throw new Error('synthetic connection lost');
    return original.apply(ImportBatch, args);
  });
  await call('POST', `${base}/${view.sessionId}/commit`, confirmBody(view));
  // 中断期间有人手工录入了与剩余某一行同日同标的的流水
  world.transactions.push(legacyBuy(day(550)));

  const resumed = await call('POST', `${base}/${view.sessionId}/commit`, {});
  assert.equal(resumed.status, 201, JSON.stringify(resumed.body));
  assert.equal(world.transactions.length, 600);
  assert.equal(resumed.body.data.progress.needsRecheck, 1);
  const affected = resumed.body.data.preview.rows.find(row => row.status === 'needs_review');
  assert.equal(affected.candidate.date.slice(0, 10), day(550));
});

test('同一批次并发确认：只有一个写入，另一个得到 409，持仓与单次写入一致', async (t) => {
  const world = freshWorld(t);
  const view = await create(input(csv([{ trade_date: '2026-03-02' }, { trade_date: '2026-03-03' }])));
  const [a, b] = await Promise.all([
    call('POST', `${base}/${view.sessionId}/commit`, confirmBody(view)),
    call('POST', `${base}/${view.sessionId}/commit`, confirmBody(view))
  ]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  assert.equal(world.transactions.length, 2);
  const retry = await call('POST', `${base}/${view.sessionId}/commit`, {});
  assert.equal(retry.status, 409); // 批次已完成，重复请求不再写入
  assert.equal(world.transactions.length, 2);
  const positions = (await call('GET', `/api/source-accounts/${ACCOUNT}/positions`)).body.data.positions;
  assert.equal(positions.find(item => item.symbol === 'VTI.US').quantity, 2);
});

test('未确认预览无法续办；确认用的预览过期返回 409；关闭后不可再写入', async (t) => {
  freshWorld(t);
  const view = await create(input(csv([{ trade_date: '2026-03-02' }])));
  assert.equal((await call('POST', `${base}/${view.sessionId}/commit`, {})).status, 400);
  const stale = await call('POST', `${base}/${view.sessionId}/commit`, { previewToken: 'x', ledgerFingerprint: 'y' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error?.code || stale.body.code, 'PREVIEW_STALE');
  assert.equal((await call('DELETE', `${base}/${view.sessionId}`)).status, 200);
  assert.equal((await call('POST', `${base}/${view.sessionId}/commit`, confirmBody(view))).status, 409);
  assert.equal((await call('GET', `${base}/64b0000000000000000fffff`)).status, 404);
});

test('确认失效钩子：期初更正等变化调用 invalidateApprovals 后，旧确认不再可续办', async (t) => {
  freshWorld(t);
  const transactionImport = require('@portomind/shared/services/transactionImport');
  const view = await create(input(manyBuys(600)));
  let calls = 0;
  const original = ImportBatch.create;
  t.mock.method(ImportBatch, 'create', async (...args) => {
    calls += 1;
    if (calls === 2) throw new Error('synthetic connection lost');
    return original.apply(ImportBatch, args);
  });
  await call('POST', `${base}/${view.sessionId}/commit`, confirmBody(view));
  await transactionImport.invalidateApprovals(ACCOUNT, 'opening-balance-corrected');
  const resumed = await call('POST', `${base}/${view.sessionId}/commit`, {});
  assert.equal(resumed.status, 400);
  const reopened = (await call('GET', `${base}/${view.sessionId}`)).body.data;
  assert.equal(reopened.approvalInvalidated.reason, 'opening-balance-corrected');
});

// ── 评审修复（TASK-182）：确认范围随期初 / 映射变化失效 ──

async function interruptedSession(t) {
  const world = freshWorld(t);
  const view = await create(input(manyBuys(600)));
  let calls = 0;
  const original = ImportBatch.create;
  t.mock.method(ImportBatch, 'create', async (...args) => {
    calls += 1;
    if (calls === 2) throw new Error('synthetic connection lost');
    return original.apply(ImportBatch, args);
  });
  const first = await call('POST', `${base}/${view.sessionId}/commit`, confirmBody(view));
  assert.equal(first.body.data.interrupted.message, 'synthetic connection lost');
  return { world, view };
}

test('期初录入 / 更正后，中断批次的旧确认失效，续办不再按旧确认写入', async (t) => {
  const { world, view } = await interruptedSession(t);
  const before = world.transactions.length;
  const opening = await call('POST', `/api/source-accounts/${ACCOUNT}/opening`, {
    statementDate: '2023-12-31', evidence: { accountNumber: `SYN-${ACCOUNT.slice(-8)}`, documentLabel: 'synthetic-statement' },
    positions: [], positionsComplete: true, cash: [{ currency: 'USD', amount: 0 }], cashComplete: true
  });
  assert.equal(opening.status, 201, JSON.stringify(opening.body));
  const resumed = await call('POST', `${base}/${view.sessionId}/commit`, {});
  assert.ok([400, 409].includes(resumed.status), JSON.stringify(resumed.body));
  assert.equal(world.transactions.length, before);
  const reopened = (await call('GET', `${base}/${view.sessionId}`)).body.data;
  assert.match(reopened.approvalInvalidated.reason, /opening/);
});

test('已核实映射保存 / 删除后，中断批次的旧确认失效', async (t) => {
  const { world, view } = await interruptedSession(t);
  const before = world.transactions.length;
  const saved = await call('PUT', `${base.replace('/sessions', '')}/symbol-mappings`, {
    format: 'standard', key: 'ZZZ@USD', assetSymbol: 'VTI.US', evidence: { source: 'statement', reference: 'synthetic' }
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const resumed = await call('POST', `${base}/${view.sessionId}/commit`, {});
  assert.equal(resumed.status, 400, JSON.stringify(resumed.body));
  assert.equal(world.transactions.length, before);
});

test('续办时账户期初印记与确认时不一致（绕过失效钩子）：409，不写入', async (t) => {
  const { world, view } = await interruptedSession(t);
  const before = world.transactions.length;
  const account = world.sourceAccounts.find(item => String(item._id) === ACCOUNT);
  account.opening = { revision: 1, state: 'active', contentHash: 'h', statementDate: '2023-12-31', positions: [], cash: [], positionsComplete: true, cashComplete: true };
  const resumed = await call('POST', `${base}/${view.sessionId}/commit`, {});
  assert.equal(resumed.status, 409, JSON.stringify(resumed.body));
  assert.equal(world.transactions.length, before);
});

// #194：重开批次后客户端不再持有原文件，待处理 CSV 与修正回传都只凭批次号
test('批次内下载待处理 CSV、部分修正回传：只确认选中行，未修余项留在原批次且来源可回读', async (t) => {
  const { parseCsv, toCsvLine } = require('@portomind/shared/services/transactionImport/csv');
  const world = freshWorld(t);
  // R2 可入账；R3、R4 缺数量（错误）
  const view = await create(input(csv([{ trade_date: '2026-03-02' }, { trade_date: '2026-03-03', quantity: '' }, { trade_date: '2026-03-04', quantity: '' }])));
  assert.equal(statusOf(view, 3), 'error');

  const download = await fetch(`${baseUrl}${base}/${view.sessionId}/pending-csv`, { headers: { cookie: authHeaders().cookie } });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('x-pending-row-count'), '2');
  const [header, ...records] = parseCsv(await download.text());
  const names = header.cells;
  assert.deepEqual(records.map(record => record.cells[names.indexOf('original_row')]), ['3', '4']);
  assert.ok(records.every(record => record.cells[names.indexOf('source_ref')]));

  // 只修第 3 行
  const fixed = records.map(record => {
    const cells = [...record.cells];
    if (cells[names.indexOf('original_row')] === '3') cells[names.indexOf('quantity')] = '2';
    return cells;
  });
  const content = `\uFEFF${[toCsvLine(names), ...fixed.map(toCsvLine)].join('\r\n')}\r\n`;
  const saved = await call('PUT', `${base}/${view.sessionId}/decisions`, { corrections: { name: 'fixed.csv', encoding: 'text', content } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(statusOf(saved.body.data, 3), 'ready');
  assert.equal(statusOf(saved.body.data, 4), 'error');

  const commit = await call('POST', `${base}/${view.sessionId}/commit`, confirmBody(saved.body.data));
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  assert.equal(commit.body.data.written.added, 2);
  assert.equal(world.transactions.length, 2);
  const reopened = (await call('GET', `${base}/${view.sessionId}`)).body.data;
  assert.equal(statusOf(reopened, 2), 'written');
  assert.equal(statusOf(reopened, 3), 'written');
  assert.equal(statusOf(reopened, 4), 'error');
  assert.equal(reopened.status, 'open');
  assert.ok(world.transactions.every(tx => tx.source.sourceRef));
});

test('批次内下载待处理 CSV：没有待处理行 422，他账户批次 404', async (t) => {
  freshWorld(t);
  const view = await create(input(csv([{ trade_date: '2026-03-02' }])));
  const none = await fetch(`${baseUrl}${base}/${view.sessionId}/pending-csv`, { headers: { cookie: authHeaders().cookie } });
  assert.equal(none.status, 422);
  assert.equal((await none.json()).code, 'NO_PENDING_ROWS');
  const other = await fetch(`${baseUrl}/api/source-accounts/64b000000000000000000d99/import/sessions/${view.sessionId}/pending-csv`, { headers: { cookie: authHeaders().cookie } });
  assert.ok([404, 400].includes(other.status));
});

test('移除已保存的修正文件（corrections: null）：回到原行状态，时区可用空串清除', async (t) => {
  freshWorld(t);
  const view = await create(input(csv([{ trade_date: '2026-03-02', quantity: '' }])));
  const download = await fetch(`${baseUrl}${base}/${view.sessionId}/pending-csv`, { headers: { cookie: authHeaders().cookie } });
  const { parseCsv, toCsvLine } = require('@portomind/shared/services/transactionImport/csv');
  const [header, record] = parseCsv(await download.text());
  const cells = [...record.cells];
  cells[header.cells.indexOf('quantity')] = '3';
  const content = [toCsvLine(header.cells), toCsvLine(cells)].join('\r\n');
  const fixed = await call('PUT', `${base}/${view.sessionId}/decisions`, { corrections: { name: 'f.csv', encoding: 'text', content }, timeZone: 'America/Toronto' });
  assert.equal(statusOf(fixed.body.data, 2), 'ready');
  const removed = await call('PUT', `${base}/${view.sessionId}/decisions`, { corrections: null, timeZone: '' });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(statusOf(removed.body.data, 2), 'error');
  assert.equal(removed.body.data.decisions.corrections, null);
});

test('文件内内容完全相同的无编号现金行：先写入第一行后，第二行仍待核对，续办不得替用户决定写入', async (t) => {
  const world = freshWorld(t);
  // 第 2、3 行同日同类型同币种同金额，无原成交编号 → 第 3 行 CASH_DUPLICATE_IN_FILE（待核对）
  const view = await create(input(csv([
    { activity_type: 'interest', symbol: '', market: '', quantity: '', unit_price: '', commission: '', cash_amount: '5', trade_date: '2026-03-02' },
    { activity_type: 'interest', symbol: '', market: '', quantity: '', unit_price: '', commission: '', cash_amount: '5', trade_date: '2026-03-02' },
    { trade_date: '2026-03-05' }
  ])));
  assert.deepEqual([statusOf(view, 2), statusOf(view, 3)], ['ready', 'needs_review']);

  const commit = await call('POST', `${base}/${view.sessionId}/commit`, confirmBody(view));
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  assert.equal(world.transactions.length, 2, '只写入第 2 行与第 4 行');

  const reopened = (await call('GET', `${base}/${view.sessionId}`)).body.data;
  assert.equal(statusOf(reopened, 2), 'written');
  assert.equal(statusOf(reopened, 3), 'needs_review', '第 3 行没有用户决议，不能因第 2 行入账而变成「已确认待写入」');

  const resume = await call('POST', `${base}/${view.sessionId}/commit`, {});
  assert.ok(resume.status < 300, JSON.stringify(resume.body));
  assert.equal(world.transactions.length, 2, '续办没有写入第 3 行');
  assert.equal(world.transactions.filter(tx => tx.action === 'interest').length, 1);
});

test('跳过的同内容现金行：原批次保留跳过与原因，重传同一文件新增 0 笔且仍可确认为另一笔（#231）', async (t) => {
  const world = freshWorld(t);
  const interest = { activity_type: 'interest', trade_date: '2026-03-13', symbol: '', market: '', quantity: '', unit_price: '', commission: '', cash_amount: '0.01' };
  const content = csv([interest, interest]);
  const first = await create(input(content));
  const skip = { [first.preview.rows[1].rowKey]: { action: 'skip' } };
  const saved = await call('PUT', `${base}/${first.sessionId}/decisions`, { resolutions: skip });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));

  const committed = await call('POST', `${base}/${first.sessionId}/commit`, confirmBody(saved.body.data));
  assert.equal(committed.status, 201, JSON.stringify(committed.body));
  const original = committed.body.data.preview.rows[1];
  assert.deepEqual([original.status, original.code], ['skipped', 'CASH_DUPLICATE_IN_FILE'], original.reason);
  assert.equal(world.transactions.length, 1);

  // 重传：不带决议时回到待核对并给出原因；带同一决议时仍为跳过
  const again = await create(input(content));
  const row = again.preview.rows[1];
  assert.deepEqual([row.disposition, row.code, row.options], ['review', 'CASH_DUPLICATE_IN_FILE', ['skip', 'add']]);
  assert.equal(again.preview.counts.add, 0);
  const stateless = await call('POST', `/api/source-accounts/${ACCOUNT}/import/preview`, input(content, { resolutions: skip }));
  assert.equal(stateless.body.data.rows[1].disposition, 'skip', JSON.stringify(stateless.body.data.rows[1]));

  // 仍可确认它是另一笔活动
  const confirmed = await call('PUT', `${base}/${again.sessionId}/decisions`, { resolutions: { [row.rowKey]: { action: 'add' } } });
  const added = await call('POST', `${base}/${again.sessionId}/commit`, confirmBody(confirmed.body.data));
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal(world.transactions.length, 2);
});

test('显式的跳过决议对本来可新增的行同样生效（#231）', async (t) => {
  freshWorld(t);
  const response = await call('POST', `/api/source-accounts/${ACCOUNT}/import/preview`,
    input(csv([{}]), { resolutions: { L2: { action: 'skip' } } }));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const [row] = response.body.data.rows;
  assert.deepEqual([row.disposition, row.resolved, response.body.data.counts.add], ['skip', true, 0]);
  assert.deepEqual(row.options, ['skip', 'add'], '页面须能撤销这条跳过');
});

// 写入其中一行、跳过另一行，再重传同一文件
for (const [label, skipped] of [['跳过后一行', 'L3'], ['跳过前一行、写入后一行', 'L2']]) {
  test(`同内容现金分红（${label}）：重传新增 0 笔并保留重复原因（#231）`, async (t) => {
    const world = freshWorld(t);
    const dividend = { activity_type: 'div_cash', quantity: '', unit_price: '', commission: '', cash_amount: '5' };
    const content = csv([dividend, dividend]);
    const resolutions = { L2: { action: skipped === 'L2' ? 'skip' : 'add' }, L3: { action: skipped === 'L3' ? 'skip' : 'add' } };
    const first = await create(input(content, { resolutions }));
    const committed = await call('POST', `${base}/${first.sessionId}/commit`, confirmBody(first));
    assert.equal(committed.status, 201, JSON.stringify(committed.body));
    assert.equal(world.transactions.length, 1);

    const again = await create(input(content));
    assert.equal(again.preview.counts.add, 0, JSON.stringify(again.preview.rows));
    const row = again.preview.rows.find(item => item.rowKey === skipped);
    assert.deepEqual([row.disposition, row.code], ['review', 'CASH_DUPLICATE_IN_FILE']);
  });
}
