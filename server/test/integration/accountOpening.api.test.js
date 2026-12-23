// server/test/integration/accountOpening.api.test.js
//
// #185（Spec #182 / TASK-185）：以券商结单建立账户期初，账本从结单日次日起重放。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 内存替身。全部为合成数据。
// 覆盖：录入与缺项（不按 0 补齐）、跨截止日成交的成交日 / 结算日只计一次、期初不是交易、
// 更正与回滚、重试幂等、旧导入预览作废、早期流水补齐后与期初核对并取代。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-account-opening-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const { completeAccount, importPath, commitBody } = require('../helpers/accountImport');
const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');
const marketData = require('@portomind/shared/services/marketData.service');

const PORTFOLIO = '64b000000000000000000f11';
const SOURCE_ID = '64b000000000000000000f21';
const ACCOUNT_NUMBER = 'SYN-OPENING-0001';
const CUTOFF = '2026-03-31';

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
  return { status: response.status, body: await response.json() };
}

function freshWorld(t) {
  const world = installImportWorld(t, {
    portfolios: [{ _id: PORTFOLIO, name: '合成组合', currency: 'USD' }],
    assets: [
      { _id: '64b000000000000000000f31', symbol: 'VTI.US', type: 'etf', market: 'US', currency: 'USD', active: true },
      { _id: '64b000000000000000000f32', symbol: 'XEQ.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true }
    ],
    sourceAccounts: [completeAccount(SOURCE_ID, { alias: '合成期初账户', accountNumber: ACCOUNT_NUMBER, portfolioId: PORTFOLIO })]
  });
  t.mock.method(RebalanceRecord, 'findOne', () => ({ sort: () => ({ lean: async () => null }) }));
  t.mock.method(marketData, 'getLatestPriceDetails', async () => ({}));
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  return world;
}

const HEADER = 'activity_type,trade_date,settlement_date,external_id,pair_group,symbol,market,quantity,unit_price,cash_amount,cash_currency,commission,notes';
function csv(rows) {
  const base = Object.fromEntries(HEADER.split(',').map(key => [key, '']));
  return [HEADER, ...rows.map(row => HEADER.split(',').map(key => ({ ...base, ...row })[key]).join(','))].join('\n');
}
const buyRow = (id, tradeDate, settlementDate, quantity, price = 100) => ({
  activity_type: 'buy', trade_date: tradeDate, settlement_date: settlementDate, external_id: id, symbol: 'VTI', market: 'US',
  quantity: String(quantity), unit_price: String(price), commission: '0', cash_amount: String(-quantity * price), cash_currency: 'USD'
});
const sellRow = (id, tradeDate, settlementDate, quantity, price = 100) => ({
  ...buyRow(id, tradeDate, settlementDate, quantity, price), activity_type: 'sell', cash_amount: String(quantity * price)
});

async function importRows(rows, fileName = 'synthetic-opening.csv', { expectRows } = {}) {
  const input = { format: 'standard', file: { name: fileName, content: csv(rows) } };
  const preview = await call('POST', importPath(SOURCE_ID, 'preview'), input);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  if (expectRows) expectRows(preview.body.data.rows);
  const commit = await call('POST', importPath(SOURCE_ID, 'commit'), commitBody(SOURCE_ID, input, preview.body.data));
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  return commit.body.data;
}

const openingPath = suffix => `/api/source-accounts/${SOURCE_ID}/opening${suffix || ''}`;
const FULL = {
  statementDate: CUTOFF,
  evidence: { accountNumber: ACCOUNT_NUMBER, documentLabel: 'synthetic-statement-2026-03' },
  positions: [{ symbol: 'VTI.US', quantity: 10, cost: { amount: 1000, currency: 'USD' } }],
  positionsComplete: true,
  cash: [{ currency: 'USD', amount: 20 }, { currency: 'CAD', amount: 500 }],
  cashComplete: true
};

async function createOpening(body = FULL) {
  const response = await call('POST', openingPath(), body);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.data;
}

async function read(resource) {
  const response = await call('GET', `/api/source-accounts/${SOURCE_ID}/${resource}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

const positionOf = (data, symbol = 'VTI.US') => data.positions.find(item => item.symbol === symbol);
const cashOf = (data, currency) => data.currencies.find(item => item.currency === currency);

test('结单期初：持仓与分币种现金从期初起算，证据可回查，全量核对只在无缺项时成立', async (t) => {
  freshWorld(t);
  const created = await createOpening();
  assert.equal(created.opening.revision, 1);
  assert.equal(created.opening.replayFrom, '2026-04-01');
  assert.equal(created.opening.evidence.accountVerified, true);
  assert.equal(created.opening.evidence.accountLast4, '0001');
  assert.equal(created.opening.coverage.fullyVerified, true);
  assert.ok(!JSON.stringify(created).includes(ACCOUNT_NUMBER), '不回显完整账户标识');

  const positions = await read('positions');
  assert.equal(positionOf(positions).quantity, 10);
  assert.equal(positionOf(positions).remainingCost, 1000);
  assert.equal(positions.totals[0].realizedPnl, 0, '期初不产生已实现盈亏');
  const cash = await read('cash');
  assert.equal(cashOf(cash, 'USD').balance, 20);
  assert.equal(cashOf(cash, 'CAD').balance, 500);

  // 期初不是流水：账户流水列表为空，也不是家庭外部出入金
  const transactions = await call('GET', `/api/source-accounts/${SOURCE_ID}/transactions`);
  assert.equal(transactions.body.data.length, 0);

  // 组合读数同样从期初起算（组合按成员账户逐个重放后汇总）
  const overview = await call('GET', `/api/portfolios/${PORTFOLIO}/overview`);
  assert.equal(overview.status, 200, JSON.stringify(overview.body));
  assert.equal(overview.body.data.totals.find(item => item.currency === 'USD').remainingCost, 1000);
  assert.equal(overview.body.data.cash.currencies.find(item => item.currency === 'CAD').balance, 500);

  // 账户详情可回查依据
  const detail = await call('GET', `/api/source-accounts/${SOURCE_ID}`);
  assert.deepEqual(detail.body.data.opening, { state: 'active', revision: 1, statementDate: CUTOFF, fullyVerified: true, missingCount: 0 });
  const evidence = await read('opening');
  assert.equal(evidence.evidence.documentLabel, 'synthetic-statement-2026-03');
});

test('缺失的份额、成本、现金不按 0 补齐，也不标为全量已核对', async (t) => {
  freshWorld(t);
  const created = await createOpening({
    statementDate: CUTOFF,
    evidence: { accountLast4: '0001' },
    positions: [
      { symbol: 'VTI.US', quantity: 10, cost: { amount: 1300, currency: 'CAD' } },
      { symbol: 'XEQ.TO' }
    ],
    cash: [{ currency: 'USD' }, { currency: 'CAD', amount: 500 }]
  });
  const { opening } = created;
  assert.equal(opening.coverage.fullyVerified, false);
  assert.equal(opening.coverage.positions, 'partial');
  assert.equal(opening.coverage.cash, 'partial');
  const codes = opening.coverage.missing.map(item => item.code);
  for (const code of ['COST_NOT_IN_ASSET_CURRENCY', 'QUANTITY_MISSING', 'COST_MISSING', 'CASH_AMOUNT_MISSING',
    'POSITIONS_LIST_INCOMPLETE', 'CASH_LIST_INCOMPLETE', 'ACCOUNT_UNVERIFIED', 'DOCUMENT_REFERENCE_MISSING']) {
    assert.ok(codes.includes(code), `缺 ${code}`);
  }
  // 折算口径的成本按原口径保留、不换算；份额照常并入重放（#224）
  const vti = opening.positions.find(item => item.symbol === 'VTI.US');
  assert.deepEqual(vti.cost, { amount: 1300, currency: 'CAD' });
  assert.equal(vti.costBasis, 'other_currency');
  assert.equal(vti.replayable, true);

  const positions = await read('positions');
  assert.deepEqual(positions.positions.map(item => [item.symbol, item.quantity, item.remainingCost]), [['VTI.US', 10, null]],
    '缺份额的期初持仓不产生持仓；非资产币种成本记为 null，不按 0');
  const cash = await read('cash');
  assert.equal(cashOf(cash, 'USD').balance, null, '缺金额的币种现金为 null，不按 0');
  assert.ok(cashOf(cash, 'USD').missing.some(item => item.code === 'OPENING_CASH_MISSING'));
  assert.equal(cashOf(cash, 'CAD').balance, 500);
});

test('结单账户标识与本账户不一致时拒绝写入', async (t) => {
  const world = freshWorld(t);
  const response = await call('POST', openingPath(), { ...FULL, evidence: { accountNumber: 'SYN-OTHER-9999' } });
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'OPENING_ACCOUNT_MISMATCH');
  assert.equal(world.sourceAccounts[0].opening, undefined);
});

test('截止日两边的成交：份额按成交日、现金按结算日，各只计一次，期初之前的成交不重复', async (t) => {
  freshWorld(t);
  await createOpening();
  await importRows([
    buyRow('T-1', '2026-03-30', '2026-03-31', 2), // 成交与结算都在期初日及之前：已含在期初
    buyRow('T-2', '2026-03-31', '2026-04-02', 3), // 成交在期初日、结算在之后：份额已含，现金在期初之后
    buyRow('T-3', '2026-04-01', '2026-04-03', 1) // 都在期初之后
  ]);
  const positions = await read('positions');
  assert.equal(positionOf(positions).quantity, 11, '10 + 1');
  assert.equal(positionOf(positions).remainingCost, 1100);
  const cash = await read('cash');
  assert.equal(cashOf(cash, 'USD').balance, 20 - 300 - 100, '期初 20，T-2 与 T-3 的现金在期初之后');
  assert.equal(cashOf(cash, 'CAD').balance, 500);

  // 重新导入同一文件不改变任何读数
  await call('POST', importPath(SOURCE_ID, 'preview'), { format: 'standard', file: { name: 'synthetic-opening.csv', content: csv([buyRow('T-3', '2026-04-01', '2026-04-03', 1)]) } });
  assert.equal(positionOf(await read('positions')).quantity, 11);
});

test('导入预览以期初为起点校验超卖', async (t) => {
  freshWorld(t);
  await createOpening();
  await importRows([sellRow('S-1', '2026-04-05', '2026-04-07', 10)], 'sell-ok.csv', {
    expectRows: rows => assert.equal(rows[0].disposition, 'add', '卖出期初持有的份额应可入账')
  });
  assert.equal((await read('positions')).positions.length, 0);
  const input = { format: 'standard', file: { name: 'sell-over.csv', content: csv([sellRow('S-2', '2026-04-08', '2026-04-10', 1)]) } };
  const preview = await call('POST', importPath(SOURCE_ID, 'preview'), input);
  assert.equal(preview.body.data.rows[0].disposition, 'error');
});

test('同一期初重试幂等；内容不同必须走更正', async (t) => {
  const world = freshWorld(t);
  await createOpening();
  const again = await call('POST', openingPath(), FULL);
  assert.equal(again.status, 200);
  assert.equal(again.body.data.replayed, true);
  assert.equal(again.body.data.opening.revision, 1);
  const other = await call('POST', openingPath(), { ...FULL, positions: [{ symbol: 'VTI.US', quantity: 11, cost: { amount: 1100, currency: 'USD' } }] });
  assert.equal(other.status, 409);
  assert.equal(other.body.code, 'OPENING_EXISTS');
  assert.equal(world.sourceAccounts[0].opening.revision, 1);
});

test('更正期初：需要原因与基准版本，重放受影响读数，重试不产生新版本，重放不成立时回滚', async (t) => {
  const world = freshWorld(t);
  await createOpening();
  await importRows([sellRow('S-1', '2026-04-05', '2026-04-07', 4)]);
  assert.equal(positionOf(await read('positions')).quantity, 6);

  const corrected = { ...FULL, positions: [{ symbol: 'VTI.US', quantity: 12, cost: { amount: 1260, currency: 'USD' } }], cash: [{ currency: 'USD', amount: 25 }, { currency: 'CAD', amount: 500 }] };
  const noReason = await call('PUT', openingPath(), { ...corrected, baseRevision: 1 });
  assert.equal(noReason.body.code, 'REASON_REQUIRED');
  const stale = await call('PUT', openingPath(), { ...corrected, baseRevision: 7, reason: '依据结单更正' });
  assert.equal(stale.body.code, 'OPENING_REVISION_CONFLICT');

  const body = { ...corrected, baseRevision: 1, reason: '结单页 2 核对后更正份额与成本' };
  const done = await call('PUT', openingPath(), body);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.data.opening.revision, 2);
  assert.equal(done.body.data.opening.corrections.length, 1);
  assert.equal(done.body.data.opening.corrections[0].reason, body.reason);
  assert.equal(done.body.data.readings.positions.changed[0].quantity, 8);
  // 按成本均价 105 卖出 4 份后剩余成本 840
  const positions = await read('positions');
  assert.equal(positionOf(positions).quantity, 8);
  assert.equal(positionOf(positions).remainingCost, 840);
  assert.equal(cashOf(await read('cash'), 'USD').balance, 25 + 400);

  // 重试同一更正：不产生新版本
  const retry = await call('PUT', openingPath(), body);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.data.replayed, true);
  assert.equal(retry.body.data.opening.revision, 2);
  assert.equal(world.sourceAccounts[0].opening.corrections.length, 1);

  // 更正到份额不足以覆盖之后的卖出：回滚，期初不变
  const tooSmall = await call('PUT', openingPath(), {
    ...FULL, positions: [{ symbol: 'VTI.US', quantity: 2, cost: { amount: 200, currency: 'USD' } }], baseRevision: 2, reason: '试探'
  });
  assert.equal(tooSmall.status, 409);
  assert.equal(tooSmall.body.code, 'OPENING_REPLAY_FAILED');
  assert.equal(world.sourceAccounts[0].opening.revision, 2);
  assert.equal(positionOf(await read('positions')).quantity, 8);
});

test('期初录入或更正使旧的导入预览作废', async (t) => {
  freshWorld(t);
  await createOpening();
  const input = { format: 'standard', file: { name: 'stale.csv', content: csv([buyRow('T-9', '2026-04-02', '2026-04-04', 1)]) } };
  const preview = await call('POST', importPath(SOURCE_ID, 'preview'), input);
  assert.equal(preview.status, 200);
  const correction = await call('PUT', openingPath(), {
    ...FULL, positions: [{ symbol: 'VTI.US', quantity: 9, cost: { amount: 900, currency: 'USD' } }], baseRevision: 1, reason: '更正份额'
  });
  assert.equal(correction.status, 200);
  const commit = await call('POST', importPath(SOURCE_ID, 'commit'), commitBody(SOURCE_ID, input, preview.body.data));
  assert.equal(commit.status, 409);
  assert.equal(commit.body.code, 'PREVIEW_STALE');
  assert.equal(commit.body.details.reason, 'LEDGER_CHANGED');
});

const HISTORY = [
  { activity_type: 'cash_in', trade_date: '2026-03-01', external_id: 'C-1', cash_amount: '1020', cash_currency: 'USD' },
  buyRow('H-1', '2026-03-02', '2026-03-04', 10)
];

// 结单只有 USD 现金：CAD 在结单上没有，早期流水里也没有，可以与历史核对
const USD_ONLY = { ...FULL, cash: [{ currency: 'USD', amount: 20 }] };

test('早期流水后补齐：与期初一致时取代期初的影响，重试不累加', async (t) => {
  freshWorld(t);
  await createOpening(USD_ONLY);
  await importRows(HISTORY);
  // 期初之前的流水已含在期初里，读数不变
  assert.equal(positionOf(await read('positions')).quantity, 10);
  assert.equal(cashOf(await read('cash'), 'USD').balance, 20);

  const report = await call('POST', openingPath('/reconcile'), {});
  assert.equal(report.status, 200, JSON.stringify(report.body));
  assert.equal(report.body.data.canSupersede, true);
  assert.equal(report.body.data.overlap.transactionCount, 2);
  assert.equal(report.body.data.state, 'active');

  const applied = await call('POST', openingPath('/reconcile'), { apply: true });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.data.state, 'superseded');
  // 取代后只按流水重放：读数与取代前相同，且不再叠加期初
  assert.equal(positionOf(await read('positions')).quantity, 10);
  assert.equal(positionOf(await read('positions')).remainingCost, 1000);
  assert.equal(cashOf(await read('cash'), 'USD').balance, 20);

  const retry = await call('POST', openingPath('/reconcile'), { apply: true });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.data.replayed, true);
  assert.equal(positionOf(await read('positions')).quantity, 10);
  assert.equal(cashOf(await read('cash'), 'USD').balance, 20);
});

test('补齐的早期流水与期初不一致，或期初有流水无法核对的币种：不取代，期初继续生效并列出差异', async (t) => {
  const world = freshWorld(t);
  await createOpening();
  await importRows([HISTORY[0], buyRow('H-1', '2026-03-02', '2026-03-04', 8)]);
  const response = await call('POST', openingPath('/reconcile'), { apply: true });
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'OPENING_HISTORY_MISMATCH');
  const item = response.body.details.reconciliation.positions.find(entry => entry.symbol === 'VTI.US');
  assert.equal(item.status, 'mismatch');
  assert.equal(item.quantityDifference, -2);
  assert.equal(world.sourceAccounts[0].opening.state, 'active');
  assert.equal(positionOf(await read('positions')).quantity, 10);
});

test('期初现金币种在早期流水里无从核对时不取代', async (t) => {
  const world = freshWorld(t);
  await createOpening();
  await importRows(HISTORY);
  const response = await call('POST', openingPath('/reconcile'), { apply: true });
  assert.equal(response.status, 409);
  const cad = response.body.details.reconciliation.cash.find(entry => entry.currency === 'CAD');
  assert.equal(cad.status, 'history_absent');
  assert.equal(world.sourceAccounts[0].opening.state, 'active');
});
