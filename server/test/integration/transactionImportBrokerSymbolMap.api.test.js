// server/test/integration/transactionImportBrokerSymbolMap.api.test.js
//
// TASK-184（#184，Spec #182）：QT 成交币种校验（错配资产恰好与结算币种相同）与券商代码映射复用。
// 全部为合成数据（仓库为 public）：SYNU.US（USD）、SYNQ.TO（CAD）、CAD 结算。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-transaction-import-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const { completeAccount, importPath, commitBody } = require('../helpers/accountImport');
const marketData = require('@portomind/shared/services/marketData.service');
const { ACCOUNT_NO, qtRow, questradeXlsx } = require('../helpers/questradeXlsx');

const ACCOUNT = '64b000000000000000000d11';
const PORTFOLIO = '64b000000000000000000c61';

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
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

function freshWorld(t, extra = {}) {
  const world = installImportWorld(t, {
    portfolios: [{ _id: PORTFOLIO, name: '合成组合 QT', currency: 'CAD' }],
    assets: [
      { _id: '64b000000000000000000e61', symbol: 'SYNQ.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true },
      { _id: '64b000000000000000000e62', symbol: 'SYNU.US', type: 'etf', market: 'US', currency: 'USD', active: true }
    ],
    sourceAccounts: [completeAccount(ACCOUNT, { broker: 'questrade', accountNumber: ACCOUNT_NO, portfolioId: PORTFOLIO })],
    ...extra
  });
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  return world;
}

const body = (content, overrides = {}) => ({
  format: 'questrade', partial: true,
  file: { name: 'synthetic-activities.xlsx', encoding: 'base64', content }, ...overrides
});

async function preview(input) {
  const response = await call('POST', importPath(ACCOUNT, 'preview'), input);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}
const rowOf = (data, rowNumber) => data.rows.find(row => row.rowNumber === rowNumber);

// 复现夹具：USD 标的 SYNU、CAD 结算；USD 单价 20 × 10 + 佣金 1，EXCHANGE RATE 1.35 → CAD 净额 -271.35
const usdTrade = (overrides = {}) => qtRow({
  'Transaction Date': '2026-03-02', Symbol: 'SYNU', Quantity: '10.00000', Price: '20.00000000', 'Gross Amount': '-200.00',
  Commission: '-1.00', 'Net Amount': '-271.35', Currency: 'CAD',
  Description: 'SYNTHETIC US ETF WE ACTED AS AGENT EXCHANGE RATE: 1.3500', ...overrides
});
// 同一报表里另一笔可独立确认的加元成交
const independentBuy = () => qtRow({ 'Transaction Date': '2026-03-04', Symbol: 'SYNQ.TO', Quantity: '5.00000', Price: '30.00000000',
  'Gross Amount': '-150.00', 'Net Amount': '-150.00', Currency: 'CAD' });

test('#184 复现：SYNU 正确匹配 USD 资产时保留原币单价、佣金、报表汇率与 CAD 净额', async (t) => {
  freshWorld(t);
  const row = rowOf(await preview(body(await questradeXlsx([usdTrade()]))), 2);
  assert.deepEqual([row.disposition, row.candidate.symbol, row.candidate.price, row.candidate.fee, row.candidate.cashAmount, row.candidate.cashCurrency, row.candidate.cashFxRate],
    ['add', 'SYNU.US', 20, 1, -271.35, 'CAD', 1.35]);
});

test('#184 复现：symbolMap 把 USD 成交错配到 CAD 资产（与结算币种相同）时报告冲突并留待核对，部分确认只写其他独立行', async (t) => {
  const world = freshWorld(t);
  const input = body(await questradeXlsx([usdTrade(), independentBuy()]), { symbolMap: { SYNU: 'SYNQ.TO' } });
  const data = await preview(input);
  const bad = rowOf(data, 2);
  assert.deepEqual([bad.disposition, bad.code], ['review', 'CURRENCY_MISMATCH'], JSON.stringify(bad));
  assert.match(bad.reason, /SYNQ\.TO/);
  assert.match(bad.reason, /汇率|币种/);
  assert.ok(bad.options.includes('symbolMap') && bad.options.includes('skip'));
  assert.equal(rowOf(data, 3).disposition, 'add');

  const commit = await call('POST', importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, input, data));
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  const ledger = (await call('GET', `/api/source-accounts/${ACCOUNT}/transactions`)).body.data;
  assert.equal(ledger.length, 1, '错配行不入账，同批独立行入账');
  assert.equal(ledger[0].symbol, 'SYNQ.TO');
  assert.equal(world.transactions.filter(tx => tx.quantity === 10).length, 0);
});

// ─────────────────────────────────────────────────────────────
// 已核实券商代码映射：同券商同格式新批次复用，可回查依据
// ─────────────────────────────────────────────────────────────

const mappingPath = `/api/source-accounts/${ACCOUNT}/import/symbol-mappings`;
// 内部证券代码（Z 加数字）：报表无法对应资产库代码，必须映射
const internalBuy = (overrides = {}) => qtRow({ Symbol: 'Z000001', Currency: 'USD', Quantity: '4.00000', Price: '25.00000000',
  'Gross Amount': '-100.00', 'Net Amount': '-100.00', Description: 'SYNTHETIC RESP ETF', ...overrides });
const evidence = { source: 'statement', reference: '2021-11 月结单（合成）', note: '期末持仓代码与币种一致' };

test('#184：已核实映射需要依据；保存后同券商同格式的新批次直接复用，行上可回查依据；显式 symbolMap 优先', async (t) => {
  const world = freshWorld(t);
  const input = body(await questradeXlsx([internalBuy()]));
  assert.equal(rowOf(await preview(input), 2).code, 'SYMBOL_UNMAPPED');

  const noEvidence = await call('PUT', mappingPath, { format: 'questrade', key: 'Z000001@USD', assetSymbol: 'SYNU.US' });
  assert.equal(noEvidence.status, 400);
  assert.equal(noEvidence.body.code ?? noEvidence.body.error?.code, 'EVIDENCE_REQUIRED');
  const saved = await call('PUT', mappingPath, { format: 'questrade', key: 'Z000001@USD', assetSymbol: 'SYNU.US', evidence });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(world.symbolMappings.length, 1);
  const listed = (await call('GET', `${mappingPath}?format=questrade`)).body.data;
  assert.deepEqual([listed.length, listed[0].assetSymbol, listed[0].evidence.reference], [1, 'SYNU.US', evidence.reference]);

  const row = rowOf(await preview(input), 2);
  assert.deepEqual([row.disposition, row.candidate.symbol, row.candidate.mappedFrom, row.symbolMapSource.type, row.symbolMapSource.evidence.reference],
    ['add', 'SYNU.US', 'Z000001', 'verified', evidence.reference], JSON.stringify(row));

  // 显式 symbolMap 优先于已核实映射；另一券商的账户不受影响
  const explicit = rowOf(await preview({ ...input, symbolMap: { 'Z000001@USD': 'SYNQ.TO' } }), 2);
  assert.equal(explicit.symbolMapSource, null);
  assert.equal(world.symbolMappings[0].broker, 'questrade');
});

test('#184：同一代码有多个已核实候选，或映射资产币种与报表证券币种冲突时，列出差异并留待核对', async (t) => {
  freshWorld(t, { symbolMappings: [
    { _id: 'm1', broker: 'questrade', format: 'questrade', key: 'Z000001@USD', assetSymbol: 'SYNU.US', evidence: { source: 'statement', reference: 'A 月结单' } },
    { _id: 'm2', broker: 'questrade', format: 'questrade', key: 'Z000001@USD', assetSymbol: 'SYNQ.TO', evidence: { source: 'manual', reference: 'B 人工' } },
    { _id: 'm3', broker: 'questrade', format: 'questrade', key: 'Z000002@USD', assetSymbol: 'SYNQ.TO', evidence: { source: 'statement', reference: 'C 月结单' } }
  ] });
  const data = await preview(body(await questradeXlsx([internalBuy(), internalBuy({ Symbol: 'Z000002' })])));
  const multi = rowOf(data, 2);
  assert.deepEqual([multi.disposition, multi.code], ['review', 'SYMBOL_AMBIGUOUS']);
  assert.match(multi.reason, /SYNU\.US[\s\S]*SYNQ\.TO/);
  const conflict = rowOf(data, 3);
  assert.deepEqual([conflict.disposition, conflict.code], ['review', 'CURRENCY_MISMATCH']);
  assert.match(conflict.reason, /SYNQ\.TO.*CAD.*USD|CAD[\s\S]*USD/);
  assert.equal(data.blocking, true);
});

test('#195：多个已核实候选与映射币种冲突的行进入「待匹配」组（key 同 symbolMapKey），候选含各映射资产，选定后可入账', async (t) => {
  freshWorld(t, { symbolMappings: [
    { _id: 'm1', broker: 'questrade', format: 'questrade', key: 'Z000001@USD', assetSymbol: 'SYNU.US', evidence: { source: 'statement', reference: 'A 月结单' } },
    { _id: 'm2', broker: 'questrade', format: 'questrade', key: 'Z000001@USD', assetSymbol: 'SYNQ.TO', evidence: { source: 'manual', reference: 'B 人工' } },
    { _id: 'm3', broker: 'questrade', format: 'questrade', key: 'Z000002@USD', assetSymbol: 'SYNQ.TO', evidence: { source: 'statement', reference: 'C 月结单' } }
  ] });
  const input = body(await questradeXlsx([internalBuy(), internalBuy({ Symbol: 'Z000002' })]));
  const data = await preview(input);
  const groups = Object.fromEntries(data.instrumentIssues.map(group => [group.key, group]));
  assert.deepEqual(Object.keys(groups).sort(), ['Z000001@USD', 'Z000002@USD'], JSON.stringify(data.instrumentIssues));
  assert.deepEqual([groups['Z000001@USD'].kind, groups['Z000001@USD'].code, groups['Z000001@USD'].rowNumbers], ['match', 'SYMBOL_AMBIGUOUS', [2]]);
  assert.deepEqual(groups['Z000001@USD'].candidates.map(item => item.symbol).sort(), ['SYNQ.TO', 'SYNU.US']);
  assert.deepEqual([groups['Z000002@USD'].kind, groups['Z000002@USD'].code], ['match', 'CURRENCY_MISMATCH']);
  assert.match(groups['Z000002@USD'].reason, /已核实映射/);

  // 在页面里选定 SYNU.US（显式 symbolMap 优先于映射）后，两行都可入账
  const resolved = await preview({ ...input, symbolMap: { 'Z000001@USD': 'SYNU.US', 'Z000002@USD': 'SYNU.US' } });
  assert.deepEqual([rowOf(resolved, 2).disposition, rowOf(resolved, 3).disposition], ['add', 'add']);
  assert.deepEqual(resolved.instrumentIssues, []);
});

test('#215：按报表代码解析不到资产的股息行，复用键完全匹配的已核实映射；本来能解析的行不被映射改写', async (t) => {
  freshWorld(t, {
    assets: [
      { _id: '64b000000000000000000e61', symbol: 'SYNQ.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true },
      { _id: '64b000000000000000000e62', symbol: 'SYNU.US', type: 'etf', market: 'US', currency: 'USD', active: true },
      { _id: '64b000000000000000000e63', symbol: 'SYNZ.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true },
      { _id: '64b000000000000000000e64', symbol: 'SYNZ.U.TO', type: 'etf', market: 'CA', currency: 'USD', active: true }
    ],
    symbolMappings: [
      { _id: 'm1', broker: 'questrade', format: 'questrade', key: 'SYNZ@USD', assetSymbol: 'SYNZ.U.TO', evidence: { source: 'manual', reference: '验收人核实：美元份额' } },
      // 键完全匹配也不改写本来就能解析的行（SYNU 在目录里直接解析为 SYNU.US）
      { _id: 'm2', broker: 'questrade', format: 'questrade', key: 'SYNU@USD', assetSymbol: 'SYNQ.TO', evidence: { source: 'manual', reference: '陈旧映射' } }
    ]
  });
  const dividend = symbol => qtRow({ 'Activity Type': 'Dividends', Action: 'DIV', Symbol: symbol, Description: 'SYNTHETIC CASH DIV', Quantity: '0.00000', Price: '0.00000000',
    'Gross Amount': '0.00', Commission: '0.00', 'Net Amount': '3.10', Currency: 'USD' });
  const data = await preview(body(await questradeXlsx([dividend('SYNZ'), dividend('SYNU')])));
  const mapped = rowOf(data, 2);
  assert.deepEqual([mapped.disposition, mapped.candidate.symbol, mapped.candidate.mappedFrom, mapped.symbolMapSource?.assetSymbol], ['add', 'SYNZ.U.TO', 'SYNZ', 'SYNZ.U.TO'], JSON.stringify(mapped));
  const natural = rowOf(data, 3);
  assert.deepEqual([natural.disposition, natural.candidate.symbol, natural.symbolMapSource], ['add', 'SYNU.US', null], JSON.stringify(natural));
  assert.deepEqual(data.instrumentIssues, []);
});

test('#215 边界：已核实映射指向已不存在的资产时，ASSET_NOT_FOUND 行保持原提示且不被改写', async (t) => {
  freshWorld(t, {
    assets: [{ _id: '64b000000000000000000e71', symbol: 'SYNQ.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true }],
    symbolMappings: [{ _id: 'm9', broker: 'questrade', format: 'questrade', key: 'SYNZ@USD', assetSymbol: 'GONE.U.TO', evidence: { source: 'manual', reference: '资产已删除' } }]
  });
  const row = qtRow({ 'Activity Type': 'Dividends', Action: 'DIV', Symbol: 'SYNZ', Description: 'SYNTHETIC CASH DIV', Quantity: '0.00000', Price: '0.00000000',
    'Gross Amount': '0.00', Commission: '0.00', 'Net Amount': '3.10', Currency: 'USD' });
  const data = await preview(body(await questradeXlsx([row])));
  const r = rowOf(data, 2);
  assert.equal(r.code, 'ASSET_NOT_FOUND');
  assert.match(r.reason, /SYNZ/);
  assert.doesNotMatch(r.reason, /GONE/);
});
