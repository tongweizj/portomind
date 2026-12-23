"use strict";
// #233（Spec #232）家庭资产日历按日查账：GET /api/family/day。真实 Express + 认证闸门 + 一次性 mongod；固定账本，期望值手工复算。
process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-family-day-logs');
process.env.SCHEDULER_TIMEZONE = 'America/Toronto';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const app = require('../../app');
const { startMongod, available } = require('../../../cron-worker/test/helpers/disposableMongod');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const Portfolio = require('@portomind/shared/models/portfolio');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');

let server;
let base;
let mongod;

before(async () => {
  assert.ok(available, '本用例需要本机 mongod（或 MONGOD_BIN）');
  installAdminSession();
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  mongod = await startMongod();
  await mongoose.connect(mongod.uri);
});
after(async () => {
  uninstallSessionStub();
  server.close();
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});

async function get(path, { auth = true } = {}) {
  const response = await fetch(`${base}${path}`, { headers: auth ? authHeaders() : {} });
  return { status: response.status, body: await response.json() };
}
async function day(date) {
  const response = await get(`/api/family/day?date=${date}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}
/** 固定时钟：2026-12-15 10:00（多伦多）。 */
const clock = (t, iso = '2026-12-15T15:00:00Z') => t.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });

const PORTFOLIO = '64b000000000000000000c01';
const TFSA = '64b000000000000000000d01';
const RRSP = '64b000000000000000000d02';
const LOOSE = '64b000000000000000000d03';

async function seedAccounts(accounts = [
  { _id: TFSA, alias: 'TFSA', portfolioId: PORTFOLIO },
  { _id: RRSP, alias: 'RRSP', portfolioId: PORTFOLIO },
  { _id: LOOSE, alias: '未分组美元户', portfolioId: null }
]) {
  await Portfolio.create({ _id: PORTFOLIO, name: '长钱', currency: 'CAD' });
  await SourceAccount.create(accounts);
}

let serial = 0;
/** 固定账本的一笔流水（直接落库）；dateOnly 按账本约定存 UTC 零点。 */
function tx(accountId, fields) {
  const base = { _id: new mongoose.Types.ObjectId(), sourceAccountId: accountId, sequence: serial++, fee: 0 };
  const row = { ...base, currency: 'CAD', ...fields };
  if (row.symbol) Object.assign(row, { assetType: row.assetType || 'etf', market: row.market || (row.currency === 'USD' ? 'US' : 'CA') });
  row.date = new Date(row.date.length === 10 ? `${row.date}T00:00:00.000Z` : row.date);
  if (row.settlementDate) row.settlementDate = new Date(`${row.settlementDate}T00:00:00.000Z`);
  return row;
}
const insert = (...rows) => Transaction.insertMany(rows);
const accountOf = (data, id) => data.accounts.find(item => item.accountId === id);
const cashOf = (data, id, currency = 'CAD') => accountOf(data, id).cash.find(item => item.currency === currency);
const positionOf = (data, id, symbol) => accountOf(data, id).positions.find(item => item.symbol === symbol);
const idsOf = (data, id) => accountOf(data, id).transactions.map(item => item.id);

// ── 日期参数 ──

test('date=latest-finished 解析为家庭时区「今天」的前一天（最近一个已结束的家庭日），读数为日终', async (t) => {
  clock(t, '2026-12-15T03:00:00Z'); // 多伦多仍是 12-14 22:00 → 最近已结束日为 12-13
  await seedAccounts();
  const data = await day('latest-finished');
  assert.deepEqual([data.date, data.today, data.finished], ['2026-12-13', '2026-12-14', true]);
  assert.deepEqual((await day('2026-12-13')).cutoff, data.cutoff);
});

test('缺失、非法、未来日期返回明确的参数错误；未登录 401', async (t) => {
  clock(t);
  const cases = [
    ['/api/family/day', 'DATE_REQUIRED'],
    ['/api/family/day?date=', 'DATE_REQUIRED'],
    ['/api/family/day?date=2026-02-30', 'INVALID_DATE'],
    ['/api/family/day?date=12/01/2026', 'INVALID_DATE'],
    ['/api/family/day?date=2026-12-16', 'FUTURE_DATE']
  ];
  for (const [path, code] of cases) {
    const response = await get(path);
    assert.deepEqual([path, response.status, response.body.code], [path, 400, code]);
    assert.ok(response.body.message);
  }
  assert.equal((await get('/api/family/day?date=2026-12-01', { auth: false })).status, 401);
  assert.equal((await get('/api/family/day?date=2026-12-01&date=2026-12-02')).status, 400);
});

test('日界按家庭时区当地自然日（含 23 / 25 小时日），今天以查询时点截止', async (t) => {
  clock(t);
  const bounds = async date => { const d = await day(date); return [d.timeZone, d.start, d.end, d.cutoff, d.finished]; };
  assert.deepEqual(await bounds('2026-12-01'),
    ['America/Toronto', '2026-12-01T05:00:00.000Z', '2026-12-02T05:00:00.000Z', '2026-12-02T05:00:00.000Z', true]);
  // 2026-03-08 拨快（23 小时）、2026-11-01 拨慢（25 小时）
  assert.deepEqual((await bounds('2026-03-08')).slice(1, 3), ['2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z']);
  assert.deepEqual((await bounds('2026-11-01')).slice(1, 3), ['2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z']);
  const today = await day('2026-12-15');
  assert.deepEqual([today.finished, today.cutoff, today.today], [false, '2026-12-15T15:00:00.000Z', '2026-12-15']);
});

// ── 归日、逐户读数 ──

const cashIn = (accountId, date, amount, extra = {}) => tx(accountId, { action: 'cash_in', date, cashAmount: amount, cashCurrency: 'CAD', ...extra });
const at = (accountId, instant, amount, extra = {}) => cashIn(accountId, instant, amount, { dateKind: 'datetime', ...extra });

test('流水按家庭日归日（夏令时、仅日期旧流水、下一日零点），持仓与现金累计到日终，次日与未提交流水无影响', async (t) => {
  clock(t);
  await seedAccounts();
  const rows = {
    opening: cashIn(TFSA, '2026-02-27', 10000, { dateKind: 'date' }),
    buy: tx(TFSA, { action: 'buy', symbol: 'XIU.TO', quantity: 100, price: 35, fee: 10, date: '2026-03-02', dateKind: 'date', settlementDate: '2026-03-04' }),
    beforeMidnight: at(TFSA, '2026-03-08T04:59:59Z', 2, { timeZone: 'America/Toronto' }), // 03-07 23:59:59
    shanghai: at(TFSA, '2026-03-08T02:00:00Z', 3, { timeZone: 'Asia/Shanghai' }),        // 家庭 03-07 21:00
    legacy: cashIn(TFSA, '2026-03-08', 1),                                               // 旧流水（无 dateKind）
    lateEvening: at(TFSA, '2026-03-09T03:30:00Z', 5, { timeZone: 'America/Toronto' }),    // 03-08 23:30 EDT
    nextMidnight: at(TFSA, '2026-03-09T04:00:00Z', 7, { timeZone: 'America/Toronto' }),   // 03-09 00:00
    pending: cashIn(TFSA, '2026-03-08', 999, { status: 'pending' }),
    old: tx(RRSP, { action: 'buy', symbol: 'XIU.TO', quantity: 10, price: 30, date: '2026-01-05', dateKind: 'date', settlementDate: '2026-01-07' })
  };
  await insert(...Object.values(rows));
  const id = name => String(rows[name]._id);

  const d7 = await day('2026-03-07');
  assert.deepEqual(idsOf(d7, TFSA).sort(), [id('beforeMidnight'), id('shanghai')].sort());
  assert.equal(cashOf(d7, TFSA).balance, 6495); // 10000 − 3510 + 2 + 3

  const d8 = await day('2026-03-08');
  assert.deepEqual(idsOf(d8, TFSA).sort(), [id('legacy'), id('lateEvening')].sort());
  assert.equal(cashOf(d8, TFSA).balance, 6501);
  assert.deepEqual([positionOf(d8, TFSA, 'XIU.TO').quantity, positionOf(d8, TFSA, 'XIU.TO').remainingCost], [100, 3510]);
  // 当日无流水的账户仍看得到以前形成的持仓与现金
  assert.deepEqual([idsOf(d8, RRSP), positionOf(d8, RRSP, 'XIU.TO').quantity, cashOf(d8, RRSP).balance], [[], 10, -300]);

  assert.equal(cashOf(await day('2026-03-09'), TFSA).balance, 6508);
  const d1 = await day('2026-03-01');
  assert.deepEqual([accountOf(d1, TFSA).positions, cashOf(d1, TFSA).balance], [[], 10000]);

  // 成交日计入交易日口径现金；结算日之前记应付，结算后转入已结算且交易日口径不变
  const d3 = cashOf(await day('2026-03-03'), TFSA);
  assert.deepEqual([d3.balance, d3.settledBalance, d3.payable, d3.receivable], [6490, 10000, 3510, 0]);
  const d4 = cashOf(await day('2026-03-04'), TFSA);
  assert.deepEqual([d4.balance, d4.settledBalance, d4.payable, d4.receivable], [6490, 6490, 0, 0]);
});

test('各账户只出现一次并带当前组合分组；没有账本依据的账户标为待核对而不是 0；流水可回查', async (t) => {
  clock(t);
  await seedAccounts();
  const sell = tx(RRSP, { action: 'sell', symbol: 'XIU.TO', quantity: 4, price: 40, fee: 1, date: '2026-04-02', dateKind: 'date', settlementDate: '2026-04-06', notes: '减仓' });
  await insert(
    tx(RRSP, { action: 'buy', symbol: 'XIU.TO', quantity: 10, price: 30, date: '2026-01-05', dateKind: 'date', settlementDate: '2026-01-07' }),
    cashIn(RRSP, '2026-01-02', 300), sell
  );
  const data = await day('2026-04-02');
  assert.deepEqual(data.accounts.map(item => item.accountId).sort(), [TFSA, RRSP, LOOSE].sort());
  assert.deepEqual(data.portfolios.map(item => [item.portfolioId, item.name, item.accountIds]), [
    [PORTFOLIO, '长钱', [TFSA, RRSP]], [null, '未分配账户', [LOOSE]]
  ]);
  const loose = accountOf(data, LOOSE);
  assert.deepEqual([loose.accountName, loose.status, loose.positions, loose.cash, loose.transactions], ['未分组美元户', 'unverified', [], [], []]);
  assert.deepEqual(loose.gaps.map(gap => gap.code), ['NO_LEDGER_EVIDENCE']);

  const rrsp = accountOf(data, RRSP);
  assert.equal(rrsp.status, 'ok');
  // 0 是有依据的零余额：300 − 300，卖出应收 159 计入交易日口径
  const cash = cashOf(data, RRSP);
  assert.deepEqual([cash.balance, cash.settledBalance, cash.receivable, cash.payable], [159, 0, 159, 0]);
  assert.equal(positionOf(data, RRSP, 'XIU.TO').quantity, 6);
  const [row] = rrsp.transactions;
  assert.deepEqual([row.id, row.action, row.symbol, row.quantity, row.price, row.cashAmount, row.cashCurrency, row.notes],
    [String(sell._id), 'sell', 'XIU.TO', 4, 40, 159, 'CAD', '减仓']);
  const original = await get(`/api/source-accounts/${RRSP}/transactions/${row.id}`);
  assert.equal(original.status, 200);
});

test('结算日未知保留交易日口径金额并提示结算待核对；缺金额按未知显示', async (t) => {
  clock(t);
  await seedAccounts();
  await insert(
    cashIn(TFSA, '2026-01-02', 1000),
    tx(TFSA, { action: 'buy', symbol: 'XIU.TO', quantity: 10, price: 30, date: '2026-01-05' }),
    cashIn(RRSP, '2026-01-02', 1000),
    tx(RRSP, { action: 'tax', date: '2026-01-05' }) // 税款缺金额
  );
  const data = await day('2026-01-05');
  const unknown = cashOf(data, TFSA);
  assert.deepEqual([unknown.balance, unknown.settledBalance, unknown.receivable, unknown.payable], [700, null, null, null]);
  assert.deepEqual(unknown.missing.map(item => item.code), ['SETTLEMENT_UNKNOWN']);
  const missing = cashOf(data, RRSP);
  assert.deepEqual([missing.balance, missing.missing.map(item => item.code)], [null, ['CASH_AMOUNT_MISSING']]);
  assert.equal(accountOf(data, RRSP).status, 'unverified');
});

test('账本不成立的标的（跨时区归日造成卖出早于买入）标为待核对，不给出数量', async (t) => {
  clock(t);
  await seedAccounts();
  await insert(
    tx(TFSA, { action: 'buy', symbol: 'XIU.TO', quantity: 10, price: 30, date: '2026-03-03', dateKind: 'date', settlementDate: '2026-03-05' }),
    // 北京 03-03 09:00 成交，家庭日为 03-02
    tx(TFSA, { action: 'sell', symbol: 'XIU.TO', quantity: 10, price: 31, date: '2026-03-03T01:00:00Z', dateKind: 'datetime', timeZone: 'Asia/Shanghai', settlementDate: '2026-03-04' })
  );
  const data = await day('2026-03-02');
  const held = positionOf(data, TFSA, 'XIU.TO');
  assert.deepEqual([held.quantity, held.status], [null, 'unverified']);
  assert.deepEqual(accountOf(data, TFSA).gaps.map(gap => [gap.code, gap.symbol]), [['INSUFFICIENT_POSITION', 'XIU.TO']]);
});

test('查询不写入账本', async (t) => {
  clock(t);
  await seedAccounts();
  await insert(cashIn(TFSA, '2026-01-02', 1000));
  const snapshot = async () => JSON.stringify(await Promise.all(
    (await mongoose.connection.db.listCollections().toArray()).map(c => c.name).sort()
      .map(async name => [name, await mongoose.connection.db.collection(name).find().sort({ _id: 1 }).toArray()])));
  const before = await snapshot();
  await day('2026-01-02');
  await day('2026-12-15');
  assert.equal(await snapshot(), before);
});

// ── 结单期初 ──

const opening = (extra = {}) => ({
  state: 'active', statementDate: '2026-06-30', positionsComplete: true, cashComplete: true,
  positions: [
    { symbol: 'XIU.TO', assetType: 'etf', market: 'CA', currency: 'CAD', quantity: 100, cost: { amount: 3000, currency: 'CAD' } },
    { symbol: 'VTI.US', assetType: 'etf', market: 'US', currency: 'USD', quantity: 5, cost: { amount: null, currency: null } }
  ],
  cash: [{ currency: 'CAD', amount: 500 }],
  ...extra
});

test('结单期初自覆盖日终起适用：已成交未结算的买卖份额与现金各计一次，之后逐日接续', async (t) => {
  clock(t);
  await seedAccounts([{ _id: TFSA, alias: 'TFSA', portfolioId: PORTFOLIO, opening: opening() }]);
  await insert(
    // 期初日前成交、期初日后结算：份额已含在期初，现金在期初之外
    tx(TFSA, { action: 'buy', symbol: 'XIU.TO', quantity: 10, price: 20, date: '2026-06-29', dateKind: 'date', settlementDate: '2026-07-02' }),
    // 期初日前已结算：已含在期初
    cashIn(TFSA, '2026-06-01', 9999),
    tx(TFSA, { action: 'sell', symbol: 'XIU.TO', quantity: 5, price: 40, date: '2026-07-03', dateKind: 'date', settlementDate: '2026-07-07' })
  );
  const read = async (date) => {
    const data = await day(date);
    const cash = cashOf(data, TFSA);
    return { data, figures: [positionOf(data, TFSA, 'XIU.TO').quantity, cash.balance, cash.settledBalance, cash.receivable, cash.payable] };
  };
  assert.deepEqual((await read('2026-06-30')).figures, [100, 300, 500, 0, 200]);
  assert.deepEqual((await read('2026-07-02')).figures, [100, 300, 300, 0, 0]);
  assert.deepEqual((await read('2026-07-03')).figures, [95, 500, 300, 200, 0]);
  const after = await read('2026-07-07');
  assert.deepEqual(after.figures, [95, 500, 500, 0, 0]);

  // 结单只给了份额、缺原币成本：展示已知份额，成本待核对
  const vti = positionOf(after.data, TFSA, 'VTI.US');
  assert.deepEqual([vti.quantity, vti.remainingCost, vti.status], [5, null, 'ok']);
  assert.deepEqual(accountOf(after.data, TFSA).gaps.map(gap => [gap.code, gap.symbol]), [['COST_UNKNOWN', 'VTI.US']]);
});

test('覆盖日之前按当日已入账证据列出参考读数，金额标为待核对；被历史取代的期初不适用', async (t) => {
  clock(t);
  await seedAccounts([
    { _id: TFSA, alias: 'TFSA', portfolioId: PORTFOLIO, opening: opening() },
    { _id: RRSP, alias: 'RRSP', portfolioId: PORTFOLIO, opening: opening({ state: 'superseded' }) }
  ]);
  await insert(
    tx(TFSA, { action: 'buy', symbol: 'XIU.TO', quantity: 10, price: 20, date: '2026-06-01', dateKind: 'date', settlementDate: '2026-06-03' }),
    cashIn(RRSP, '2026-06-01', 42)
  );
  const data = await day('2026-06-05');
  const held = positionOf(data, TFSA, 'XIU.TO');
  assert.deepEqual([held.quantity, held.ledgerQuantity, held.status], [null, 10, 'unverified']);
  assert.equal(positionOf(data, TFSA, 'VTI.US'), undefined, '期初在所选日尚不适用');
  const cash = cashOf(data, TFSA);
  assert.deepEqual([cash.balance, cash.settledBalance, cash.ledgerBalance], [null, null, -200]);
  assert.deepEqual([accountOf(data, TFSA).status, accountOf(data, TFSA).gaps.map(gap => gap.code)], ['unverified', ['BEFORE_OPENING']]);
  assert.equal(idsOf(await day('2026-06-01'), TFSA).length, 1, '合成期初条目不进当日流水');

  assert.deepEqual([accountOf(data, RRSP).status, cashOf(data, RRSP).balance, accountOf(data, RRSP).positions], ['ok', 42, []]);
  assert.deepEqual(idsOf(await day('2026-06-30'), TFSA), []);
});

test('结单未列全：未列标的与币种保持待核对；期初附近结算日未知的成交提示结算待核对', async (t) => {
  clock(t);
  await seedAccounts([{
    _id: TFSA, alias: 'TFSA', portfolioId: PORTFOLIO,
    opening: opening({ positionsComplete: false, cashComplete: false, positions: [{ symbol: 'ZSP.TO', assetType: 'etf', market: 'CA', currency: 'CAD', quantity: null }] })
  }]);
  await insert(
    tx(TFSA, { action: 'buy', symbol: 'XIU.TO', quantity: 1, price: 30, date: '2026-06-29', dateKind: 'date' }), // 结算日未知
    tx(TFSA, { action: 'buy', symbol: 'AAPL.US', currency: 'USD', quantity: 2, price: 100, date: '2026-07-02', dateKind: 'date', settlementDate: '2026-07-06' })
  );
  const data = await day('2026-07-06');
  assert.deepEqual(['ZSP.TO', 'XIU.TO', 'AAPL.US'].map(symbol => positionOf(data, TFSA, symbol)?.quantity), [null, null, null]);
  assert.deepEqual([cashOf(data, TFSA).balance, cashOf(data, TFSA, 'USD').balance], [500, null]);
  const codes = accountOf(data, TFSA).gaps.map(gap => gap.code);
  for (const code of ['OPENING_POSITIONS_INCOMPLETE', 'OPENING_CASH_INCOMPLETE', 'OPENING_CASH_MISSING', 'OPENING_SETTLEMENT_UNCONFIRMED']) {
    assert.ok(codes.includes(code), code);
  }
});

// ── 现金依据 ──

test('没有现金依据的币种按未知显示、不计为 0；结单列全了现金时的零仍是 0', async (t) => {
  clock(t);
  const held = [{ symbol: 'VTI.US', assetType: 'etf', market: 'US', currency: 'USD', quantity: 5, cost: { amount: 500, currency: 'USD' } }];
  await seedAccounts([
    { _id: TFSA, alias: 'TFSA', portfolioId: PORTFOLIO, opening: opening({ cashComplete: false, positions: held }) },
    { _id: RRSP, alias: 'RRSP', portfolioId: PORTFOLIO, opening: opening({ positions: held }) },
    { _id: LOOSE, alias: '只有划入', portfolioId: null }
  ]);
  await insert(tx(LOOSE, { action: 'transfer_in', symbol: 'VTI.US', currency: 'USD', quantity: 2, price: 100, date: '2026-07-01' }));
  const data = await day('2026-07-02');
  const usd = id => data.valuation.accounts.find(item => item.accountId === id).byCurrency.find(item => item.currency === 'USD');

  for (const id of [TFSA, LOOSE]) {
    assert.deepEqual([cashOf(data, id, 'USD').balance, cashOf(data, id, 'USD').settledBalance, usd(id).cash, usd(id).amount], [null, null, null, null], id);
    assert.ok(data.valuation.gaps.some(gap => gap.accountId === id), id);
  }
  assert.deepEqual([cashOf(data, RRSP, 'USD').balance, cashOf(data, RRSP, 'USD').settledBalance, usd(RRSP).cash], [0, 0, 0]);
});

test('带时刻的现金流水按家庭日判断是否结算：他时区的划入不显示为未结算应收', async (t) => {
  clock(t);
  await seedAccounts();
  // 北京 03-03 09:00，家庭日为 03-02
  await insert(at(TFSA, '2026-03-03T01:00:00Z', 100, { timeZone: 'Asia/Shanghai' }));
  const cash = cashOf(await day('2026-03-02'), TFSA);
  assert.deepEqual([cash.balance, cash.settledBalance, cash.receivable, cash.payable], [100, 100, 0, 0]);
});

test('覆盖日之前：与结单期初接得上的账本历史给出读数，接不上的部分仍待核对', async (t) => {
  clock(t);
  const statement = () => opening({
    positions: [{ symbol: 'XIU.TO', assetType: 'etf', market: 'CA', currency: 'CAD', quantity: 100, cost: { amount: 3000, currency: 'CAD' } }]
  });
  await seedAccounts([
    { _id: TFSA, alias: 'TFSA', portfolioId: PORTFOLIO, opening: statement() },
    { _id: RRSP, alias: 'RRSP', portfolioId: PORTFOLIO, opening: statement() }
  ]);
  const bought = accountId => tx(accountId, { action: 'buy', symbol: 'XIU.TO', quantity: 100, price: 30, date: '2026-06-02', dateKind: 'date', settlementDate: '2026-06-04' });
  await insert(
    cashIn(TFSA, '2026-06-01', 3500), bought(TFSA),
    cashIn(RRSP, '2026-06-01', 9000), bought(RRSP) // 历史现金 6000 与结单 500 对不上
  );
  const data = await day('2026-06-03');

  const held = positionOf(data, TFSA, 'XIU.TO');
  assert.deepEqual([held.quantity, held.remainingCost, held.status], [100, 3000, 'ok']);
  const cash = cashOf(data, TFSA);
  assert.deepEqual([cash.balance, cash.settledBalance, cash.payable], [500, 3500, 3000]);
  assert.deepEqual([accountOf(data, TFSA).status, accountOf(data, TFSA).gaps], ['ok', []]);

  assert.deepEqual([positionOf(data, RRSP, 'XIU.TO').quantity, cashOf(data, RRSP).balance, cashOf(data, RRSP).ledgerBalance], [100, null, 6000]);
  assert.deepEqual(accountOf(data, RRSP).gaps.map(gap => gap.code), ['BEFORE_OPENING']);
});
