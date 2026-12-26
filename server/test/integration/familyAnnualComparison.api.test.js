"use strict";
// #245 年度资产比较：GET /api/family/annual-comparison。真实 Express + 认证闸门 + 一次性 mongod；固定样本期望值手工复算。
// 样本只有现金账户（CAD / USD），估值是否「数据齐全」完全由参考汇率的沿用 / 应到未到决定，便于精确控制完整日：
//   - 完整日 = 至少一个覆盖账户（当日及之前有可用账本流水，或已生效结单期初）且覆盖账户都没有真正估值缺项；
//   - 后开的账户在早期不覆盖（无流水为 NO_LEDGER_EVIDENCE，结单期初尚未生效为 BEFORE_OPENING），不得让它污染此前日期的完整性。
process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-family-annual-logs');
process.env.SCHEDULER_TIMEZONE = 'America/Toronto';
process.env.MARKET_TIMEZONE = 'America/Toronto';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const app = require('../../app');
const { startMongod, available } = require('../../../cron-worker/test/helpers/disposableMongod');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const FxRate = require('@portomind/shared/models/fxRate');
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
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
});
after(async () => {
  uninstallSessionStub();
  server.close();
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map(collection => collection.deleteMany({})));
});

// ── 固定样本 ──
// 现金账户（金额 × 当日适用汇率 = 人民币日终估值）：
//   TFSA（长钱）CAD 2,000（2024-05-01 入账，2025-06-15 再入 500 → 2,500）
//   RRSP（长钱）CAD 1,250
//   未分组美元户（未分配）USD 1,000
//   年中新增户（长钱）CAD 300（2025-07-01 才入账：期初日无依据、不覆盖）
// 汇率：CAD 4.0 / USD 7.0；报价日期按用例分别控制「年末最后一天是否缺项」。
const IDS = Object.freeze({
  portfolio: '64b000000000000000000c01',
  tfsa: '64b000000000000000000d01',
  rrsp: '64b000000000000000000d02',
  loose: '64b000000000000000000d03',
  added: '64b000000000000000000d04',
  opened: '64b000000000000000000d05'
});

async function seedAnnualSample({ cad = [], usd = [], openedOpening = null } = {}) {
  await Portfolio.create({ _id: IDS.portfolio, name: '长钱', currency: 'CAD' });
  await SourceAccount.create([
    { _id: IDS.tfsa, alias: 'TFSA', portfolioId: IDS.portfolio },
    { _id: IDS.rrsp, alias: 'RRSP', portfolioId: IDS.portfolio },
    { _id: IDS.loose, alias: '未分组美元户', portfolioId: null },
    { _id: IDS.added, alias: '年中新增户', portfolioId: IDS.portfolio },
    ...(openedOpening ? [{ _id: IDS.opened, alias: '期初新增户', portfolioId: IDS.portfolio, opening: openedOpening }] : [])
  ]);
  let sequence = 0;
  const day = date => new Date(`${date}T00:00:00.000Z`);
  const cashIn = (sourceAccountId, currency, amount, date) => ({
    sourceAccountId, action: 'cash_in', currency, cashCurrency: currency, cashAmount: amount,
    date: day(date), dateKind: 'date', sequence: sequence++
  });
  await Transaction.insertMany([
    cashIn(IDS.tfsa, 'CAD', 2000, '2024-05-01'),
    cashIn(IDS.rrsp, 'CAD', 1250, '2024-05-02'),
    cashIn(IDS.loose, 'USD', 1000, '2024-05-03'),
    cashIn(IDS.tfsa, 'CAD', 500, '2025-06-15'),
    cashIn(IDS.added, 'CAD', 300, '2025-07-01')
  ]);
  const fxRow = (currency, date, rateToCny) => ({ currency, rateToCny, source: 'valet', date: day(date), dateBasis: 'quote' });
  await FxRate.insertMany([
    ...cad.map(([date, rate]) => fxRow('CAD', date, rate)),
    ...usd.map(([date, rate]) => fxRow('USD', date, rate))
  ]);
}

async function get(path, { auth = true } = {}) {
  const response = await fetch(`${base}${path}`, { headers: auth ? authHeaders() : {} });
  return { status: response.status, body: await response.json() };
}
async function annual(year) {
  const response = await get(`/api/family/annual-comparison?year=${year}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}
async function day(date) {
  const response = await get(`/api/family/day?date=${date}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}
/** 固定时钟：2026-12-15 10:00（多伦多）。 */
const clock = (t, iso = '2026-12-15T15:00:00Z') => t.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });

// 期初（2024-12-30）与期末（2025-12-30）：年末 12-31 的 CAD 报价已跨过 3 个工作日 → 应到未到 → 该日不齐全，回退到 12-30。
const FALLBACK_SEED = {
  cad: [['2024-12-26', 4], ['2025-12-26', 4]],
  usd: [['2024-12-27', 7], ['2025-12-29', 7]]
};

test('完整年：两端各取最后一个数据齐全日，共同账户 20,000 → 22,000（+2,000）', async (t) => {
  clock(t);
  await seedAnnualSample(FALLBACK_SEED);
  const data = await annual(2025);

  assert.equal(data.comparable, true);
  assert.equal(data.reason, null);
  assert.equal(data.isYtd, false);
  assert.deepEqual([data.startDate, data.endDate], ['2024-12-30', '2025-12-30']);
  assert.deepEqual([data.startTotalCny, data.endTotalCny, data.deltaCny], [20000, 22000, 2000]);

  // 逐户两位小数可复算；每户一次，未分配账户在列
  assert.equal(data.accounts.length, 3);
  assert.deepEqual(data.accounts.map(item => item.accountId).sort(), [IDS.tfsa, IDS.rrsp, IDS.loose].sort());
  const row = id => data.accounts.find(item => item.accountId === id);
  assert.deepEqual([row(IDS.tfsa).startCny, row(IDS.tfsa).endCny, row(IDS.tfsa).deltaCny], [8000, 10000, 2000]);
  assert.deepEqual([row(IDS.rrsp).startCny, row(IDS.rrsp).endCny, row(IDS.rrsp).deltaCny], [5000, 5000, 0]);
  assert.deepEqual([row(IDS.loose).startCny, row(IDS.loose).endCny, row(IDS.loose).deltaCny], [7000, 7000, 0]);
  assert.deepEqual([row(IDS.loose).portfolioId, row(IDS.tfsa).portfolioId], [null, IDS.portfolio]);
  assert.equal(row(IDS.tfsa).accountName, 'TFSA');

  // 年中新增账户单列（只给期末金额），不进期初、期末与差额
  assert.deepEqual(data.addedAccounts.map(item => [item.accountId, item.endCny]), [[IDS.added, 1200]]);
  assert.deepEqual(data.removedAccounts, []);

  // 回归：后新增账户的 NO_LEDGER_EVIDENCE 不得污染此前完整日——
  // 同一天的 /family/day 全局估值不完整（含未覆盖账户），年度比较仍取该日为期初。
  const startReading = await day('2024-12-30');
  assert.equal(startReading.valuation.incomplete, true);

  // 两端实际日期与同日 /family/day 逐户金额一致（同一估值内核）
  const endReading = await day('2025-12-30');
  for (const [reading, field] of [[startReading, 'startCny'], [endReading, 'endCny']]) {
    for (const item of data.accounts) {
      const valued = reading.valuation.accounts.find(candidate => candidate.accountId === item.accountId);
      assert.equal(valued.cnyValue, item[field]);
    }
  }
});

test('年中经生效结单期初新增的账户：早期 BEFORE_OPENING 不污染完整日，年末列入新增且不改差额', async (t) => {
  clock(t);
  await seedAnnualSample({
    ...FALLBACK_SEED,
    // 目标年中途才生效的结单期初（statementDate 晚于期初候选日），账户此前没有流水
    openedOpening: {
      state: 'active', revision: 1, contentHash: 'test-mid-year-opening',
      statementDate: '2025-06-01', positions: [], positionsComplete: true,
      cash: [{ currency: 'CAD', amount: 300 }], cashComplete: true
    }
  });
  const data = await annual(2025);

  // 期初日不被“尚未生效的结单期初”污染，期初 / 期末与差额只计共同覆盖账户
  assert.deepEqual([data.comparable, data.reason], [true, null]);
  assert.deepEqual([data.startDate, data.endDate], ['2024-12-30', '2025-12-30']);
  assert.deepEqual([data.startTotalCny, data.endTotalCny, data.deltaCny], [20000, 22000, 2000]);
  assert.deepEqual(data.accounts.map(item => item.accountId).sort(), [IDS.tfsa, IDS.rrsp, IDS.loose].sort());

  // 年末该账户已到期初日，作为本期新增单列（300 CAD × 4.0 = 1,200）
  const added = new Map(data.addedAccounts.map(item => [item.accountId, item]));
  assert.deepEqual([...added.keys()].sort(), [IDS.added, IDS.opened].sort());
  assert.deepEqual([added.get(IDS.opened).accountName, added.get(IDS.opened).endCny], ['期初新增户', 1200]);

  // 同日 /family/day 口径不变：未到结单日的账户仍标 BEFORE_OPENING、估值不完整；年末已适用期初
  const startReading = await day('2024-12-30');
  const openedStart = startReading.accounts.find(account => account.accountId === IDS.opened);
  assert.ok(openedStart.gaps.some(gap => gap.code === 'BEFORE_OPENING'));
  assert.equal(startReading.valuation.accounts.find(row => row.accountId === IDS.opened).cnyValue, null);
  const endReading = await day('2025-12-30');
  assert.equal(endReading.valuation.accounts.find(row => row.accountId === IDS.opened).cnyValue, 1200);
});

test('期初年末缺项回退到上一个数据齐全日，期末照常取年末', async (t) => {
  clock(t);
  // 2024-12-31 的 CAD 报价跨过 3 个工作日 → 该日不齐全；2025-12-31 当日报价齐全
  await seedAnnualSample({ cad: [['2024-12-26', 4], ['2025-12-31', 4]], usd: [['2024-12-27', 7], ['2025-12-31', 7]] });
  const data = await annual(2025);
  assert.deepEqual([data.comparable, data.reason], [true, null]);
  assert.deepEqual([data.startDate, data.endDate], ['2024-12-30', '2025-12-31']);
  assert.deepEqual([data.startTotalCny, data.endTotalCny, data.deltaCny], [20000, 22000, 2000]);
});

test('期末年末缺项回退到上一个数据齐全日，期初照常取年末', async (t) => {
  clock(t);
  // 2025-12-31 的 CAD 报价跨过 3 个工作日 → 该日不齐全；2024-12-31 当日报价齐全
  await seedAnnualSample({ cad: [['2024-12-31', 4], ['2025-12-26', 4]], usd: [['2024-12-31', 7], ['2025-12-29', 7]] });
  const data = await annual(2025);
  assert.deepEqual([data.comparable, data.reason], [true, null]);
  assert.deepEqual([data.startDate, data.endDate], ['2024-12-31', '2025-12-30']);
  assert.deepEqual([data.startTotalCny, data.endTotalCny, data.deltaCny], [20000, 22000, 2000]);
});

test('本年尚未结束（YTD）：期末截止最近已结束的家庭日，盘中日期与其汇率绝不作为终点', async (t) => {
  clock(t); // 多伦多 2026-12-15 10:00：家庭今天 12-15，最近已结束日 12-14；12-15 的 9.99 是盘中污染汇率
  await seedAnnualSample({
    cad: [['2025-12-31', 4], ['2026-12-14', 4], ['2026-12-15', 9.99]],
    usd: [['2025-12-31', 7], ['2026-12-14', 7], ['2026-12-15', 9.99]]
  });
  const data = await annual(2026);

  assert.deepEqual([data.comparable, data.reason], [true, null]);
  assert.equal(data.isYtd, true);
  assert.deepEqual([data.startDate, data.endDate], ['2025-12-31', '2026-12-14']);
  // 期末按 12-14 的汇率，不受 12-15 盘中报价影响
  const loose = data.accounts.find(item => item.accountId === IDS.loose);
  assert.deepEqual([loose.startCny, loose.endCny, loose.deltaCny], [7000, 7000, 0]);
  assert.deepEqual([data.startTotalCny, data.endTotalCny, data.deltaCny], [23200, 23200, 0]);
  // 年中新增户 2025 年期末已被覆盖：属于两端共同账户，不再单列；每户一次
  assert.equal(data.accounts.length, 4);
  assert.deepEqual(data.addedAccounts, []);
  assert.deepEqual(data.removedAccounts, []);
});

test('上一年没有任何数据齐全日：NO_START_VALUATION，金额为 null、绝不按 0 计算', async (t) => {
  clock(t);
  // 2024 全年没有任何 CAD 报价：覆盖账户（TFSA / RRSP 持 CAD 现金）天天缺汇率
  await seedAnnualSample({ cad: [['2025-12-26', 4]], usd: [['2024-12-27', 7], ['2025-12-29', 7]] });
  const data = await annual(2025);
  assert.deepEqual([data.comparable, data.reason, data.isYtd], [false, 'NO_START_VALUATION', false]);
  assert.deepEqual([data.startDate, data.endDate], [null, null]);
  assert.deepEqual([data.startTotalCny, data.endTotalCny, data.deltaCny], [null, null, null]);
  assert.deepEqual(data.accounts, []);
  assert.deepEqual(data.addedAccounts, []);
  assert.deepEqual(data.removedAccounts, []);
});

test('所选年没有任何数据齐全日：NO_END_VALUATION，期初仍给出实际日期', async (t) => {
  clock(t);
  // 2026 全年的 CAD / USD 报价都停在 2025-12-15：2026 每天都应到未到；
  // 2025 年沿用上限是跨过 2 个工作日（12-16、12-17），故最后一个齐全日为 12-17，12-18 起 overdue。
  await seedAnnualSample({ cad: [['2024-12-31', 4], ['2025-12-15', 4]], usd: [['2024-12-31', 7], ['2025-12-15', 7]] });
  const data = await annual(2026);
  assert.deepEqual([data.comparable, data.reason, data.isYtd], [false, 'NO_END_VALUATION', true]);
  assert.deepEqual([data.startDate, data.endDate], ['2025-12-17', null]);
  assert.deepEqual([data.startTotalCny, data.endTotalCny, data.deltaCny], [null, null, null]);
  assert.deepEqual(data.accounts, []);
});

test('年度比较端点受统一认证闸门保护，非法与未来年份在协议层返回 400', async (t) => {
  clock(t);
  const unauthenticated = await get('/api/family/annual-comparison?year=2025', { auth: false });
  assert.equal(unauthenticated.status, 401);

  for (const query of ['', '?year=', '?year=abc', '?year=2025.5', '?year=999', '?year=10000', '?year=2027']) {
    const response = await get(`/api/family/annual-comparison${query}`);
    assert.equal(response.status, 400, query);
    assert.equal(response.body.success, false);
  }
});

test('全年无完整日需倒推 300+ 天时，行情与日历查询不随候选日线性增长', async (t) => {
  clock(t); // 多伦多 2026-12-15：2026 终点 12-14，要从 12-14 倒推至 01-01 才确认无完整日
  await SourceAccount.create({ _id: IDS.tfsa, alias: '性能样本' });
  await Transaction.insertMany([
    { sourceAccountId: IDS.tfsa, action: 'cash_in', currency: 'CNY', cashCurrency: 'CNY', cashAmount: 1000, date: new Date('2025-01-01T00:00:00.000Z'), dateKind: 'date', sequence: 0 },
    { sourceAccountId: IDS.tfsa, action: 'buy', symbol: 'NOPRICE.SS', assetType: 'etf', market: 'CN-SH', currency: 'CNY', quantity: 1, price: 10, fee: 0, date: new Date('2026-01-01T00:00:00.000Z'), dateKind: 'date', sequence: 1 }
  ]);

  const originalExec = mongoose.Query.prototype.exec;
  const queries = {};
  let total = 0;
  mongoose.Query.prototype.exec = async function profiledExec(...args) {
    total += 1;
    queries[this.model.modelName] = (queries[this.model.modelName] || 0) + 1;
    return originalExec.apply(this, args);
  };
  let data;
  try {
    data = await annual(2026);
  } finally {
    mongoose.Query.prototype.exec = originalExec;
  }

  assert.deepEqual([data.comparable, data.reason], [false, 'NO_END_VALUATION']);
  assert.equal(data.startDate, '2025-12-31');
  assert.ok(total <= 30, `倒推 348 天应预载行情/日历，实际查询 ${total} 次：${JSON.stringify(queries)}`);
});

// ── 纯函数：真实数据无法构造的分支（覆盖单调递增，移出 / 无交集只能在这里钉住） ──

const { compareAnnualDays } = require('@portomind/shared/services/householdDay/annualComparison');
const coveredRow = (accountId, accountName, cnyValue) => ({ accountId, accountName, broker: null, portfolioId: null, cnyValue });

test('两端没有共同覆盖账户：NO_COMPARABLE_ACCOUNTS，两端账户各自单列、金额不按 0 计算', () => {
  const result = compareAnnualDays(
    { date: '2024-12-31', covered: [coveredRow('a1', '甲户', 100)] },
    { date: '2025-12-31', covered: [coveredRow('b1', '乙户', 50)] }
  );
  assert.deepEqual([result.comparable, result.reason], [false, 'NO_COMPARABLE_ACCOUNTS']);
  assert.deepEqual([result.startDate, result.endDate], ['2024-12-31', '2025-12-31']);
  assert.deepEqual([result.startTotalCny, result.endTotalCny, result.deltaCny], [null, null, null]);
  assert.deepEqual(result.accounts, []);
  assert.deepEqual(result.addedAccounts.map(item => [item.accountId, item.endCny]), [['b1', 50]]);
  assert.deepEqual(result.removedAccounts.map(item => [item.accountId, item.startCny]), [['a1', 100]]);
});

test('移出账户单列且不进合计；逐户与合计按两位小数复算', () => {
  const result = compareAnnualDays(
    {
      date: '2024-12-30',
      covered: [coveredRow('a1', '甲户', 10.01), coveredRow('a2', '乙户', 20.02), coveredRow('gone', '移出户', 5)]
    },
    { date: '2025-12-30', covered: [coveredRow('a1', '甲户', 30.03), coveredRow('a2', '乙户', 40.04)] }
  );
  assert.equal(result.comparable, true);
  assert.deepEqual([result.startTotalCny, result.endTotalCny, result.deltaCny], [30.03, 70.07, 40.04]);
  assert.deepEqual(result.removedAccounts.map(item => [item.accountId, item.startCny]), [['gone', 5]]);
  assert.deepEqual(result.addedAccounts, []);
  const row = id => result.accounts.find(item => item.accountId === id);
  assert.deepEqual([row('a1').startCny, row('a1').endCny, row('a1').deltaCny], [10.01, 30.03, 20.02]);
  assert.deepEqual([row('a2').startCny, row('a2').endCny, row('a2').deltaCny], [20.02, 40.04, 20.02]);
});
