// server/test/integration/transactionImportQuestradeActivities.api.test.js
//
// TASK-173（#173，Spec #168）：Questrade 原报表的跨币种成交、划转与 RESP 相关活动。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 内存替身。XLSX 在测试时生成，全部为合成数据
// （无真实账号、金额；仓库为 public）。每条验收一组测试：预览 → 确认 → 账本回读 → 重导。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-transaction-import-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const { completeAccount, importPath, commitBody } = require('../helpers/accountImport');
const marketData = require('@portomind/shared/services/marketData.service');
const { ACCOUNT_NO, ZERO, qtRow, questradeXlsx } = require('../helpers/questradeXlsx');

const ACCOUNT = '64b000000000000000000d01';
const ACCOUNT_B = '64b000000000000000000d02';
const PORTFOLIO_A = '64b000000000000000000c51';
const PORTFOLIO_B = '64b000000000000000000c52';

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
    portfolios: [
      { _id: PORTFOLIO_A, name: '合成组合 QT', currency: 'CAD' },
      { _id: PORTFOLIO_B, name: '合成组合 B', currency: 'CAD' }
    ],
    assets: [
      { _id: '64b000000000000000000e51', symbol: 'SYNQ.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true },
      { _id: '64b000000000000000000e52', symbol: 'SYNU.US', type: 'etf', market: 'US', currency: 'USD', active: true },
      { _id: '64b000000000000000000e53', symbol: 'SYNJ.TO', type: 'etf', market: 'CA', currency: 'CAD', active: true },
      { _id: '64b000000000000000000e54', symbol: 'SYNJ.U.TO', type: 'etf', market: 'CA', currency: 'USD', active: true }
    ],
    sourceAccounts: [
      completeAccount(ACCOUNT, { broker: 'questrade', accountNumber: ACCOUNT_NO, portfolioId: PORTFOLIO_A }),
      completeAccount(ACCOUNT_B, { alias: '合成账户 乙', portfolioId: PORTFOLIO_B })
    ],
    ...extra
  });
  t.mock.method(marketData, 'getLatestPrices', async () => ({}));
  return world;
}

function body(content, overrides = {}) {
  return { format: 'questrade', file: { name: 'synthetic-activities.xlsx', encoding: 'base64', content }, ...overrides };
}

async function preview(input, accountId = ACCOUNT) {
  const response = await call('POST', importPath(accountId, 'preview'), input);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

async function previewAndCommit(input) {
  const data = await preview(input);
  const commit = await call('POST', importPath(ACCOUNT, 'commit'), commitBody(ACCOUNT, input, data));
  return { preview: data, commit };
}

async function ledger(accountId = ACCOUNT) {
  const list = await call('GET', `/api/source-accounts/${accountId}/transactions`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  return list.body.data;
}

async function positions(accountId = ACCOUNT) {
  const response = await call('GET', `/api/source-accounts/${accountId}/positions`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data.positions;
}

const byRow = data => Object.fromEntries(data.rows.map(row => [row.rowNumber, row]));

// 按币种汇总已入账流水的现金变动（不跨币种合计）
function cashByCurrency(txs) {
  const totals = {};
  for (const tx of txs) {
    if (tx.cashAmount === undefined || tx.cashAmount === null) continue;
    totals[tx.cashCurrency] = Math.round(((totals[tx.cashCurrency] || 0) + tx.cashAmount) * 100) / 100;
  }
  return totals;
}

// ─────────────────────────────────────────────────────────────
// 验收 1：描述含 EXCHANGE RATE 的跨币种成交
// ─────────────────────────────────────────────────────────────

const FX_TRADES = [
  // 美元资产以 CAD 结算：单价 / 佣金为资产币种（USD），净额为 CAD = (10×20 + 1) × 1.35
  qtRow({ 'Transaction Date': '2026-03-02', Symbol: 'SYNU', Quantity: '10.00000', Price: '20.00000000', 'Gross Amount': '-200.00',
    Commission: '-1.00', 'Net Amount': '-271.35', Currency: 'CAD', Description: 'SYNTHETIC US ETF WE ACTED AS AGENT EXCHANGE RATE: 1.3500' }),
  // 加元资产以 USD 结算：净额 = (5×30 + 0.50) × 0.74
  qtRow({ 'Transaction Date': '2026-03-03', Symbol: 'SYNQ.TO', Quantity: '5.00000', Price: '30.00000000', 'Gross Amount': '-150.00',
    Commission: '-0.50', 'Net Amount': '-111.37', Currency: 'USD', Description: 'SYNTHETIC CA ETF WE ACTED AS AGENT EXCHANGE RATE: 0.7400' })
];

test('验收 1：EXCHANGE RATE 跨币种成交保留原币单价与佣金、报表现金净额与币种，按报表汇率核对；确认、回读、重导', async (t) => {
  freshWorld(t);
  const input = body(await questradeXlsx(FX_TRADES));
  const { preview: data, commit } = await previewAndCommit(input);
  assert.equal(data.counts.add, 2, JSON.stringify(data.rows));
  const rows = byRow(data);
  const usd = rows[2].candidate;
  assert.deepEqual([rows[2].disposition, usd.symbol, usd.price, usd.fee, usd.cashAmount, usd.cashCurrency, usd.cashFxRate, usd.cashDifference],
    ['add', 'SYNU.US', 20, 1, -271.35, 'CAD', 1.35, null]);
  const cad = rows[3].candidate;
  assert.deepEqual([rows[3].disposition, cad.symbol, cad.price, cad.fee, cad.cashAmount, cad.cashCurrency, cad.cashFxRate, cad.cashDifference],
    ['add', 'SYNQ.TO', 30, 0.5, -111.37, 'USD', 0.74, null]);
  assert.equal(commit.status, 201, JSON.stringify(commit.body));

  const txs = await ledger();
  assert.deepEqual(cashByCurrency(txs), { CAD: -271.35, USD: -111.37 });
  const pos = await positions();
  const synu = pos.find(item => item.symbol === 'SYNU.US');
  assert.equal(synu.quantity, 10);
  assert.equal(synu.totalCost ?? synu.costBasis, 201, '持仓成本保留资产币种 USD（200 + 佣金 1）');
  assert.equal(pos.find(item => item.symbol === 'SYNQ.TO').quantity, 5);

  const again = await preview(input);
  assert.deepEqual([again.counts.add, again.counts.skip], [0, 2], JSON.stringify(again.rows.map(row => [row.rowNumber, row.disposition, row.code])));
  assert.equal((await ledger()).length, 2);
});

test('验收 1：汇率缺失或净额与报表汇率冲突时进入核对（CURRENCY_MISMATCH），不入账', async (t) => {
  freshWorld(t);
  const data = await preview(body(await questradeXlsx([
    // 美元上市资产以 CAD 结算，描述没有汇率
    qtRow({ 'Transaction Date': '2026-03-02', Symbol: 'SYNJ.U.TO', Quantity: '10.00000', Price: '20.00000000', 'Gross Amount': '-200.00',
      Commission: '0.00', 'Net Amount': '-270.00', Currency: 'CAD', Description: 'SYNTHETIC USD ETF WE ACTED AS AGENT' }),
    // 描述有汇率，但净额与 (成交金额 + 佣金) × 汇率 相差悬殊
    qtRow({ 'Transaction Date': '2026-03-03', Symbol: 'SYNJ.U.TO', Quantity: '10.00000', Price: '20.00000000', 'Gross Amount': '-200.00',
      Commission: '0.00', 'Net Amount': '-300.00', Currency: 'CAD', Description: 'SYNTHETIC USD ETF WE ACTED AS AGENT EXCHANGE RATE: 1.3500' })
  ])));
  const rows = byRow(data);
  for (const line of [2, 3]) {
    assert.equal(rows[line].code, 'CURRENCY_MISMATCH', JSON.stringify(rows[line]));
    assert.notEqual(rows[line].disposition, 'add');
  }
  assert.match(rows[2].reason, /汇率/);
  assert.match(rows[3].reason, /冲突/);
  assert.equal(data.blocking, true);
});

// 评审修复（#173）：佣金经用户决议后同样要按报表汇率重新核对净额；冲突进入待核对而非硬错误。
const rateRow = (commission, net) => qtRow({ 'Transaction Date': '2026-03-02', Symbol: 'SYNU', Quantity: '10.00000', Price: '20.00000000',
  'Gross Amount': '-200.00', Commission: commission, 'Net Amount': net, Currency: 'CAD',
  Description: 'SYNTHETIC US ETF WE ACTED AS AGENT EXCHANGE RATE: 1.3500' });

test('评审修复：佣金缺失的跨币种成交，用户补的佣金与净额不符时仍被汇率核对拦下，补对后放行', async (t) => {
  freshWorld(t);
  const file = await questradeXlsx([rateRow('', '-271.35')]);
  const first = byRow(await preview(body(file)))[2];
  assert.equal(first.code, 'FEE_UNKNOWN');
  const wrong = byRow(await preview(body(file, { resolutions: { R2: { fee: 5 } } })))[2];
  assert.deepEqual([wrong.disposition, wrong.code], ['review', 'CURRENCY_MISMATCH'], JSON.stringify(wrong));
  const zero = byRow(await preview(body(file, { resolutions: { R2: { confirmZeroFee: true } } })))[2];
  assert.deepEqual([zero.disposition, zero.code], ['review', 'CURRENCY_MISMATCH'], JSON.stringify(zero));
  const right = byRow(await preview(body(file, { resolutions: { R2: { fee: 1 } } })))[2];
  assert.equal(right.disposition, 'add', JSON.stringify(right));
});

test('评审修复：汇率与净额冲突是可处理的待核对：可补佣金或跳过，不用改源文件，且不自动入账', async (t) => {
  freshWorld(t);
  const file = await questradeXlsx([rateRow('0.00', '-271.35')]);
  const conflict = byRow(await preview(body(file)))[2];
  assert.deepEqual([conflict.disposition, conflict.code], ['review', 'CURRENCY_MISMATCH']);
  assert.deepEqual(conflict.options, ['fee', 'skip']);
  const skipped = await preview(body(file, { resolutions: { R2: { action: 'skip' } } }));
  assert.equal(byRow(skipped)[2].disposition, 'skip');
  const fixed = byRow(await preview(body(file, { resolutions: { R2: { fee: 1 } } })))[2];
  assert.deepEqual([fixed.disposition, fixed.candidate.fee, fixed.candidate.feeSource], ['add', 1, 'user']);
});

test('评审修复：受益人键只认「BENEFICIARY: 姓名」冒号形式，普通描述里的 beneficiary 一词不当作姓名', () => {
  const { decorateCandidate } = require('@portomind/shared/services/transactionImport/questradeXlsx');
  const keyOf = description => decorateCandidate(
    { kind: 'cash', action: 'cash_in' }, { description, currency: 'CAD', 'account #': ACCOUNT_NO }
  ).beneficiaryKey;
  assert.match(keyOf('SYNTHETIC RESP CONTRIBUTION BENEFICIARY: SYNTHETIC ALPHA'), /^[0-9a-f]{16}$/);
  assert.equal(keyOf('SYNTHETIC CONTRIBUTION BENEFICIARY: synthetic   alpha'), keyOf('X beneficiary：SYNTHETIC ALPHA'), '大小写、空白与全角冒号归一');
  assert.equal(keyOf('BENEFICIARY CHANGE FEE REFUND'), undefined);
  assert.equal(keyOf('SYNTHETIC CONTRIBUTION BENEFICIARY'), undefined);
  assert.equal(keyOf('SYNTHETIC CONTRIBUTION BENEFICIARY:'), undefined);
});

// ─────────────────────────────────────────────────────────────
// 验收 2：TF6 证券转入 / 现金转入；同账户 BRW 两端共同核对
// ─────────────────────────────────────────────────────────────

function standardBody(accountId, content) {
  return { format: 'standard', file: { name: 'synthetic-transfer.csv', content }, sourceAccount: { id: accountId } };
}

function seededBuy(overrides = {}) {
  return {
    _id: '64b000000000000000000c91', sourceAccountId: ACCOUNT_B,
    symbol: 'SYNQ.TO', assetType: 'etf', market: 'CA', currency: 'CAD', action: 'buy', quantity: 100, price: 10, fee: 0,
    date: new Date('2026-01-05T00:00:00.000Z'),
    createdAt: new Date('2026-01-05T00:00:00.000Z'), updatedAt: new Date('2026-01-05T00:00:00.000Z'),
    ...overrides
  };
}

const TF6_FILE = [
  // 原报表新 → 旧
  qtRow({ 'Transaction Date': '2026-03-05', 'Settlement Date': '2026-03-05', 'Activity Type': 'Deposits', Action: 'TF6', Symbol: '',
    Description: 'SYNTHETIC CASH TRANSFER IN', ...ZERO, 'Net Amount': '500.00' }),
  qtRow({ 'Transaction Date': '2026-03-04', Action: 'Sell', Symbol: 'SYNQ.TO', Quantity: '-50.00000', Price: '12.00000000',
    'Gross Amount': '600.00', Commission: '0.00', 'Net Amount': '600.00' }),
  qtRow({ 'Transaction Date': '2026-03-03', Action: 'Sell', Symbol: 'SYNQ.TO', Quantity: '-40.00000', Price: '12.00000000',
    'Gross Amount': '480.00', Commission: '0.00', 'Net Amount': '480.00' }),
  qtRow({ 'Transaction Date': '2026-03-02', 'Settlement Date': '2026-03-02', 'Activity Type': 'Transfers', Action: 'TF6', Symbol: 'SYNQ.TO',
    Description: 'SYNTHETIC SECURITY TRANSFER IN BOOK VALUE: $1,000.00', ...ZERO, Quantity: '100.00000', 'Net Amount': '0.00' })
];

test('验收 2：TF6 区分证券转入与现金转入；证券转入保留份额与成本证据，缺对手端待配对且卖出超卖，证据齐备后重放通过并入账、重导', async (t) => {
  freshWorld(t, { transactions: [seededBuy()] });
  const input = body(await questradeXlsx(TF6_FILE));

  // 对手端尚未到达：证券转入进入待配对（暂存），其后的卖出超卖，现金转入照常
  const first = await preview(input);
  const rows = byRow(first);
  assert.deepEqual([rows[2].disposition, rows[2].candidate.action, rows[2].candidate.cashAmount, rows[2].candidate.cashCurrency],
    ['add', 'cash_in', 500, 'CAD']);
  assert.deepEqual([rows[5].disposition, rows[5].code, rows[5].candidate.action, rows[5].candidate.quantity, rows[5].candidate.transferCost, rows[5].candidate.transferCostCurrency],
    ['stage', 'TRANSFER_AWAITING_COUNTERPART', 'transfer_in', 100, 1000, 'CAD']);
  assert.deepEqual([rows[3].code, rows[4].code], ['INSUFFICIENT_POSITION', 'INSUFFICIENT_POSITION']);
  assert.equal(first.blocking, true);

  // 对手端（乙账户转出）先暂存
  const out = standardBody(ACCOUNT_B, 'activity_type,trade_date,symbol,market,quantity\ntransfer_out,2026-03-02,SYNQ,CA,100');
  const stagedPreview = await preview(out, ACCOUNT_B);
  assert.equal(stagedPreview.rows[0].code, 'TRANSFER_AWAITING_COUNTERPART', JSON.stringify(stagedPreview.rows[0]));
  const staged = await call('POST', importPath(ACCOUNT_B, 'commit'), commitBody(ACCOUNT_B, out, stagedPreview));
  assert.equal(staged.status, 201, JSON.stringify(staged.body));

  // 证据齐备：配对后重放，原先的超卖卖出通过
  const { preview: second, commit } = await previewAndCommit(input);
  const paired = byRow(second);
  assert.equal(second.blocking, false, JSON.stringify(second.blockingReasons));
  assert.deepEqual([paired[5].disposition, paired[5].transfer.partner.kind, paired[5].transfer.carryCost, paired[5].transfer.carryCostSource],
    ['add', 'staged', 1000, 'report']);
  assert.deepEqual([paired[3].disposition, paired[4].disposition], ['add', 'add']);
  assert.equal(commit.status, 201, JSON.stringify(commit.body));

  const txs = await ledger();
  assert.deepEqual(txs.map(tx => tx.action).sort(), ['cash_in', 'sell', 'sell', 'transfer_in']);
  assert.equal(cashByCurrency(txs).CAD, 1580, '现金转入 500 + 卖出净额 480 + 600');
  const synq = (await positions()).find(item => item.symbol === 'SYNQ.TO');
  assert.equal(synq.quantity, 10);
  assert.equal((await positions(ACCOUNT_B)).find(item => item.symbol === 'SYNQ.TO')?.quantity ?? 0, 0, '乙账户转出后清零');

  const again = await preview(input);
  assert.deepEqual([again.counts.add, again.counts.skip], [0, 4], JSON.stringify(again.rows.map(row => [row.rowNumber, row.disposition, row.code])));
});

function brwFile(bookValue) {
  return [
    qtRow({ 'Transaction Date': '2026-04-10', 'Settlement Date': '2026-04-10', 'Activity Type': 'Other', Action: 'BRW', Symbol: 'SYNJ',
      Description: `SYNTHETIC USD ETF JOURNAL POSITION FROM CAD BOOK VALUE: $${bookValue} CNV@ 1.3700`, ...ZERO, Quantity: '100.00000', 'Net Amount': '0.00', Currency: 'USD' }),
    qtRow({ 'Transaction Date': '2026-04-10', 'Settlement Date': '2026-04-10', 'Activity Type': 'Other', Action: 'BRW', Symbol: 'SYNJ',
      Description: 'SYNTHETIC USD ETF JOURNAL POSITION TO USD', ...ZERO, Quantity: '-100.00000', 'Net Amount': '0.00', Currency: 'CAD' }),
    qtRow({ Symbol: 'SYNJ.TO', Quantity: '100.00000', Price: '13.00000000', 'Gross Amount': '-1300.00', 'Net Amount': '-1300.00' })
  ];
}
const SYMBOL_MAP = { symbolMap: { 'SYNJ@USD': 'SYNJ.U.TO' } };

test('验收 2：同账户 BRW 两端共同核对成本币种与换算依据：一致则入账，冲突进入核对，补填成本后放行', async (t) => {
  freshWorld(t);
  // 转出成本 1300 CAD；账面成本 948.91 USD × CNV 1.3700 ≈ 1300 CAD：一致
  const consistent = body(await questradeXlsx(brwFile('948.91')), SYMBOL_MAP);
  const { preview: ok, commit } = await previewAndCommit(consistent);
  const okRows = byRow(ok);
  assert.deepEqual([okRows[2].disposition, okRows[2].transfer.carryCost, okRows[2].transfer.carryCostCurrency, okRows[2].transfer.carryCostSource],
    ['add', 948.91, 'USD', 'report'], JSON.stringify(okRows[2]));
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  const usdLine = (await positions()).find(item => item.symbol === 'SYNJ.U.TO');
  assert.deepEqual([usdLine.quantity, usdLine.totalCost ?? usdLine.costBasis], [100, 948.91]);
});

test('验收 2：BRW 账面成本与换算依据同转出成本不符时两端进入核对，用户补填承接成本后入账', async (t) => {
  freshWorld(t);
  const input = body(await questradeXlsx(brwFile('1,020.00')), SYMBOL_MAP);
  const first = await preview(input);
  const rows = byRow(first);
  for (const line of [2, 3]) {
    assert.deepEqual([rows[line].disposition, rows[line].code], ['review', 'TRANSFER_COST_CONFLICT'], JSON.stringify(rows[line]));
  }
  assert.deepEqual(rows[2].options, ['transferCost', 'skip']);
  assert.equal(first.blocking, true);

  const resolved = body(await questradeXlsx(brwFile('1,020.00')), { ...SYMBOL_MAP, resolutions: { R2: { transferCost: 948.91 } } });
  const { preview: second, commit } = await previewAndCommit(resolved);
  const fixed = byRow(second);
  assert.deepEqual([fixed[2].disposition, fixed[2].transfer.carryCost, fixed[2].transfer.carryCostSource], ['add', 948.91, 'user']);
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
});

// ─────────────────────────────────────────────────────────────
// 验收 3：负数 CON 冲正、GRT / EGT / CBT / CFT、正数 FCH、零份额零金额 CBR
// ─────────────────────────────────────────────────────────────

const HELD_BUY = () => seededBuy({ sourceAccountId: ACCOUNT, _id: '64b000000000000000000c92', quantity: 10, price: 20 });

function cashRow(action, activityType, net, date, extra = {}) {
  return qtRow({ 'Transaction Date': date, 'Settlement Date': date, 'Activity Type': activityType, Action: action, Symbol: '',
    Description: `SYNTHETIC ${action} ACTIVITY`, ...ZERO, 'Net Amount': net, ...extra });
}

test('验收 3：GRT 与 EGT 各一笔合计增加 200 CAD、持仓不变，各只入账一次并保留资金原因待核对；重导不重复', async (t) => {
  freshWorld(t, { transactions: [HELD_BUY()] });
  const input = body(await questradeXlsx([
    cashRow('EGT', 'Other', '80.00', '2026-03-20'),
    cashRow('GRT', 'Other', '120.00', '2026-03-10')
  ]));
  const before = (await positions()).map(item => [item.symbol, item.quantity]);
  const { preview: data, commit } = await previewAndCommit(input);
  const rows = byRow(data);
  assert.deepEqual([rows[3].disposition, rows[3].candidate.action, rows[3].candidate.cashAmount, rows[3].candidate.fundingReasonStatus],
    ['add', 'cash_in', 120, 'unconfirmed']);
  assert.deepEqual([rows[2].disposition, rows[2].candidate.action, rows[2].candidate.cashAmount, rows[2].candidate.fundingReasonStatus],
    ['add', 'cash_in', 80, 'unconfirmed']);
  assert.equal(commit.status, 201, JSON.stringify(commit.body));

  const txs = (await ledger()).filter(tx => tx.action === 'cash_in');
  assert.equal(txs.length, 2);
  assert.equal(cashByCurrency(txs).CAD, 200);
  assert.deepEqual(txs.map(tx => tx.fundingReasonStatus), ['unconfirmed', 'unconfirmed']);
  assert.deepEqual((await positions()).map(item => [item.symbol, item.quantity]), before, '持仓不变');

  const again = await preview(input);
  assert.deepEqual([again.counts.add, again.counts.skip], [0, 2], JSON.stringify(again.rows.map(row => [row.rowNumber, row.disposition, row.code])));
  assert.equal((await ledger()).filter(tx => tx.action === 'cash_in').length, 2);
});

test('验收 3：负数 CON 冲正、CBT / CFT 补助、正数 FCH 费用返还按带符号净额入账；零份额零金额 CBR 不产生流水且保留原行', async (t) => {
  freshWorld(t);
  const input = body(await questradeXlsx([
    cashRow('CBR', 'Other', '0.00', '2026-03-14'),
    cashRow('FCH', 'Fees and rebates', '4.95', '2026-03-13'),
    cashRow('CFT', 'Other', '-5.00', '2026-03-12'),
    cashRow('CBT', 'Other', '10.00', '2026-03-11'),
    cashRow('CON', 'Deposits', '-50.00', '2026-03-10'),
    cashRow('CON', 'Deposits', '1000.00', '2026-03-09')
  ]));
  const { preview: data, commit } = await previewAndCommit(input);
  const rows = byRow(data);
  const flat = line => [rows[line].disposition, rows[line].candidate?.action, rows[line].candidate?.cashAmount, rows[line].candidate?.fundingReasonStatus ?? null];
  assert.deepEqual(flat(7), ['add', 'cash_in', 1000, null], '正数供款是已知原因，不标待核对');
  assert.deepEqual(flat(6), ['add', 'cash_out', -50, 'unconfirmed']);
  assert.deepEqual(flat(5), ['add', 'cash_in', 10, 'unconfirmed']);
  assert.deepEqual(flat(4), ['add', 'cash_out', -5, 'unconfirmed']);
  assert.deepEqual(flat(3), ['add', 'cash_in', 4.95, 'unconfirmed']);
  assert.deepEqual([rows[2].disposition, rows[2].code, rows[2].candidate], ['skip', 'ZERO_EFFECT_ACTIVITY', null]);
  assert.equal(rows[2].reason.includes('CBR'), true);
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  assert.equal(commit.body.data.added, 5);

  const txs = await ledger();
  assert.equal(txs.length, 5);
  assert.equal(cashByCurrency(txs).CAD, 1000 - 50 + 10 - 5 + 4.95);
  assert.equal(txs.filter(tx => tx.fundingReasonStatus === 'unconfirmed').length, 4);
  assert.deepEqual((await positions()), []);
});

test('验收 3：CBR 有份额或金额时不猜，按不支持报错并保留原行', async (t) => {
  freshWorld(t);
  const data = await preview(body(await questradeXlsx([cashRow('CBR', 'Other', '7.00', '2026-03-14')])));
  const [row] = data.rows;
  assert.deepEqual([row.disposition, row.code], ['error', 'UNSUPPORTED_ACTIVITY']);
  assert.match(row.reason, /CBR/);
});

// ─────────────────────────────────────────────────────────────
// 验收 4：同日同额的不同受益人供款分别保留；来源不明的重复证据不足
// ─────────────────────────────────────────────────────────────

const contribution = (beneficiary, date = '2026-03-09', net = '1000.00') => cashRow('CON', 'Deposits', net, date, {
  Description: beneficiary ? `SYNTHETIC RESP CONTRIBUTION BENEFICIARY: ${beneficiary}` : 'SYNTHETIC RESP CONTRIBUTION'
});

test('验收 4：同日同额、明确属于不同受益人的供款分别保留；入账后分币种现金回读，重导全部跳过，跨文件同受益人才提示核对', async (t) => {
  freshWorld(t);
  const input = body(await questradeXlsx([contribution('SYNTHETIC BETA'), contribution('SYNTHETIC ALPHA')]));
  const { preview: data, commit } = await previewAndCommit(input);
  assert.deepEqual([data.counts.add, data.counts.review], [2, 0], JSON.stringify(data.rows.map(row => [row.rowNumber, row.disposition, row.code])));
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  const txs = await ledger();
  assert.equal(cashByCurrency(txs).CAD, 2000);
  assert.equal(new Set(txs.map(tx => tx.beneficiaryKey)).size, 2);
  assert.equal(JSON.stringify(txs).includes('ALPHA'), true, '描述原文仍保留在备注');
  assert.equal(txs.every(tx => !/ALPHA|BETA/.test(tx.beneficiaryKey)), true, '受益人键不含姓名');

  const again = await preview(input);
  assert.deepEqual([again.counts.add, again.counts.skip], [0, 2]);

  // 另一份报表：同日同额、受益人不同于已入账者 → 直接可入；受益人相同 → 提示核对
  // 另一份报表（供款不在同一行号，避免与已入账行的来源标识重合）
  const filler = [cashRow('CBT', 'Other', '1.00', '2026-03-12'), cashRow('CBT', 'Other', '2.00', '2026-03-12')];
  const other = await preview(body(await questradeXlsx([...filler, contribution('SYNTHETIC GAMMA')])));
  const gamma = other.rows.find(row => row.candidate?.cashAmount === 1000);
  assert.equal(gamma.disposition, 'add', JSON.stringify(gamma));
  const same = await preview(body(await questradeXlsx([...filler, contribution('SYNTHETIC ALPHA')])));
  const sameBeneficiary = same.rows.find(row => row.candidate?.cashAmount === 1000);
  assert.equal(sameBeneficiary.disposition, 'review', '另一份报表里同受益人同日同额：证据不足以判断是否同一笔，提示核对');
  assert.equal(sameBeneficiary.code, 'CASH_DUPLICATE');
});

test('验收 4：来源不明或只有一方带受益人的同日同额供款证据不足：保留原始字段并提示核对，确认另一笔后才入账', async (t) => {
  freshWorld(t);
  const input = body(await questradeXlsx([contribution(null), contribution(null), contribution('SYNTHETIC ALPHA')]));
  const data = await preview(input);
  const rows = byRow(data);
  assert.equal(rows[4].disposition, 'add', JSON.stringify(rows[4]));
  assert.deepEqual([rows[3].code, rows[2].code], ['CASH_DUPLICATE_IN_FILE', 'CASH_DUPLICATE_IN_FILE']);
  const flagged = data.rows.filter(row => row.code === 'CASH_DUPLICATE_IN_FILE');
  for (const row of flagged) {
    assert.deepEqual(row.options, ['skip', 'add']);
    assert.equal(row.candidate.cashAmount, 1000);
    assert.match(row.candidate.notes, /RESP CONTRIBUTION/, '保留原始描述');
  }
  assert.equal(data.blocking, true);

  const resolutions = Object.fromEntries(flagged.map(row => [row.rowKey, { action: 'add' }]));
  const { commit } = await previewAndCommit({ ...input, resolutions });
  assert.equal(commit.status, 201, JSON.stringify(commit.body));
  assert.equal(cashByCurrency(await ledger()).CAD, 3000);
});
