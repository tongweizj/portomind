// server/test/integration/portfolioMembers.api.test.js
//
// TASK-120（#120，Spec #115 AC-01 / AC-05 / AC-06 / R3）：组合成员管理与按当前成员汇总。
// 起真实 Express + 认证闸门；模型层用 helpers/importWorld 内存替身。全部为合成数据。
// 并发转入的排他性在真实 MongoDB 上的证明见 server/scripts/verify-portfolio-members.cjs。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-portfolio-members-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld, matches } = require('../helpers/importWorld');
const AlertEvent = require('@portomind/shared/models/alertEvent');
const AlertRule = require('@portomind/shared/models/alertRule');
const Portfolio = require('@portomind/shared/models/portfolio');
const Price = require('@portomind/shared/models/price');
const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const alertEngine = require('@portomind/shared/services/alertEngine.service');
const fxRateService = require('@portomind/shared/services/fxRate.service');
const { stubLatestRates, quotesOf } = require('../helpers/fxQuotes');
const marketData = require('@portomind/shared/services/marketData.service');

const A = '64b000000000000000000a01';
const B = '64b000000000000000000a02';
const MISSING = '64b000000000000000000aff';
const ONE = '64b000000000000000000b01';
const TWO = '64b000000000000000000b02';
const FREE = '64b000000000000000000b03';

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
  return { status: response.status, body: await response.json() };
}

async function ok(method, pathname, body) {
  const response = await call(method, pathname, body);
  assert.ok(response.status < 300, `${method} ${pathname} → ${response.status} ${JSON.stringify(response.body)}`);
  return response.body.data;
}

const VTI = { symbol: 'VTI.US', assetType: 'etf', market: 'US', currency: 'USD', fee: 0 };
const XEQ = { symbol: 'XEQ.TO', assetType: 'etf', market: 'CA', currency: 'CAD', fee: 0 };
let serial = 0;
const tx = (sourceAccountId, day, fields) => {
  serial += 1;
  return {
    _id: `64c0000000000000000${String(serial).padStart(5, '0')}`,
    sourceAccountId, action: 'buy', ...VTI, date: new Date(`${day}T00:00:00Z`), ...fields
  };
};

/** 组合 A 配置了目标与再平衡规则，B 为空配置；账户默认未分配，accounts 给出初始归属。 */
function freshWorld(t, { accounts = {}, transactions = [], prices = { 'VTI.US': 120, 'XEQ.TO': 30 }, history = [], records = [] } = {}) {
  const world = installImportWorld(t, {
    portfolios: [
      {
        _id: A, name: '合成组合 A', currency: 'USD',
        targets: [{ symbol: 'VTI.US', targetRatio: 50, level: 'asset' }, { symbol: 'XEQ.TO', targetRatio: 50, level: 'asset' }],
        rebalanceSettings: { absoluteDeviation: 5, relativeDeviation: 10, timeInterval: null, rebalanceSchedule: 'weekly' }
      },
      { _id: B, name: '合成组合 B', currency: 'CAD', targets: [], rebalanceSettings: {} }
    ],
    sourceAccounts: [
      { _id: ONE, broker: 'questrade', accountKeyHash: 'hash-1', accountKeyLast4: '1111', alias: '合成账户 一', portfolioId: accounts.ONE ?? null },
      { _id: TWO, broker: 'wealthsimple', accountKeyHash: 'hash-2', accountKeyLast4: '2222', alias: '合成账户 二', portfolioId: accounts.TWO ?? null },
      // 迁移产生的待补账户：没有 portfolioId 字段；旧的 portfolioIds 不得被当作归属
      { _id: FREE, temporaryName: '券商账户 4827', portfolioIds: [A] }
    ],
    transactions
  });
  world.records = records;
  const remove = (list, filter) => {
    const keep = list.filter(doc => !matches(doc, filter));
    const deletedCount = list.length - keep.length;
    list.splice(0, list.length, ...keep);
    return { deletedCount };
  };
  t.mock.method(Portfolio.prototype, 'save', async function save() {
    const doc = this.toObject();
    world.portfolios.push({ ...doc, _id: String(doc._id) });
    return this;
  });
  t.mock.method(Portfolio, 'findByIdAndDelete', async id => remove(world.portfolios, { _id: id }));
  t.mock.method(RebalanceRecord, 'deleteMany', async filter => remove(records, filter));
  t.mock.method(RebalanceRecord, 'aggregate', async () => []);
  const chain = list => ({ sort: () => chain(list), limit: () => chain(list), lean: async () => structuredClone(list) });
  t.mock.method(RebalanceRecord, 'find', () => chain(records));
  t.mock.method(RebalanceRecord, 'findOne', () => ({ sort: () => ({ lean: async () => null }) }));
  t.mock.method(RebalanceRecord.prototype, 'save', async function save() {
    records.push(this.toObject());
    return this;
  });
  t.mock.method(AlertEvent, 'aggregate', async () => []);
  t.mock.method(Price, 'find', () => chain(history));
  stubLatestRates(t, { USD: 7, CAD: 5 });
  t.mock.method(marketData, 'getLatestPrices', async symbols =>
    Object.fromEntries(symbols.map(symbol => [symbol, prices[symbol] ?? null])));
  t.mock.method(marketData, 'getLatestPriceDetails', async symbols =>
    Object.fromEntries(symbols.map(symbol => [symbol, prices[symbol] ? { price: prices[symbol], stale: false } : null])));
  return world;
}

const members = async id => (await ok('GET', '/api/source-accounts')).filter(account => account.portfolioId === id);
const memberIds = async id => (await members(id)).map(account => account.id).sort();
const join = (portfolioId, accountId, fromPortfolioId = null) =>
  call('PUT', `/api/portfolios/${portfolioId}/accounts/${accountId}`, { fromPortfolioId });
const leave = (portfolioId, accountId) => call('DELETE', `/api/portfolios/${portfolioId}/accounts/${accountId}`);
const positions = id => ok('GET', `/api/portfolios/${id}/stats/positions`);
const overview = id => ok('GET', `/api/portfolios/${id}/overview`);
const history = id => ok('GET', `/api/portfolios/${id}/positions/history`);

// ── 成员管理 ──

test('空组合加入两个账户、全部移出后保留组合，并可再次加入', async (t) => {
  freshWorld(t, { transactions: [tx(ONE, '2026-01-05', { quantity: 10, price: 100 })] });
  const created = await ok('POST', '/api/portfolios', { name: '合成空组合', currency: 'USD', targets: [] });
  const id = String(created._id);
  assert.deepEqual(await positions(id), []);
  assert.deepEqual(await history(id), []);
  assert.deepEqual(await memberIds(id), []);

  assert.equal((await join(id, ONE)).status, 200);
  const joined = await join(id, TWO);
  assert.equal(joined.body.data.portfolioName, '合成空组合');
  const listed = await members(id);
  assert.deepEqual(listed.map(account => account.accountKeyLast4).sort(), ['1111', '2222']);
  assert.ok(!JSON.stringify(listed).includes('hash-'), '不回显标识哈希');

  for (const accountId of [ONE, TWO]) assert.equal((await leave(id, accountId)).status, 200);
  assert.deepEqual(await memberIds(id), []);
  const empty = await overview(id);
  assert.deepEqual([empty.accountCount, empty.positionCount, empty.totals, empty.cash.currencies], [0, 0, [], []]);
  assert.equal((await ok('GET', `/api/portfolios/${id}`)).name, '合成空组合');

  assert.equal((await join(id, ONE)).status, 200);
  assert.equal((await positions(id))[0].quantity, 10);
});

test('转入以用户看到的原组合为条件：过期确认被拒绝并给出当前归属，不覆盖', async (t) => {
  freshWorld(t, { accounts: { ONE: A } });
  assert.equal((await join(B, ONE, A)).status, 200);

  // 另一页面仍以为账户未分配，或在某个更早的组合
  for (const stale of [null, MISSING]) {
    const rejected = await join(A, ONE, stale);
    assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
    assert.equal(rejected.body.code, 'ACCOUNT_MEMBERSHIP_CHANGED');
    assert.equal(rejected.body.details.account.portfolioId, B);
  }
  assert.deepEqual([await memberIds(A), await memberIds(B)], [[], [ONE]]);

  // 同一确认重复提交：已在目标组合，幂等成功
  assert.equal((await join(B, ONE, A)).status, 200);
  assert.deepEqual(await memberIds(B), [ONE]);
});

test('转入的参数与对象校验', async (t) => {
  freshWorld(t);
  const path = `/api/portfolios/${A}/accounts/${ONE}`;
  assert.equal((await call('PUT', path, {})).body.code, 'FROM_PORTFOLIO_REQUIRED');
  assert.equal((await call('PUT', path, { fromPortfolioId: 'x' })).body.code, 'INVALID_PORTFOLIO_ID');
  assert.equal((await call('PUT', path, { fromPortfolioId: '' })).status, 400);
  assert.equal((await join(MISSING, ONE)).status, 404);
  assert.equal((await join('x', ONE)).status, 400);
  assert.equal((await join(A, MISSING)).status, 404);
  assert.equal((await join(A, 'x')).status, 400);
  assert.deepEqual(await memberIds(A), []);
});

test('移出只作用于本组合的成员：已转走的账户不受过期移出影响', async (t) => {
  freshWorld(t, { accounts: { ONE: B } });
  const rejected = await leave(A, ONE);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.code, 'ACCOUNT_MEMBERSHIP_CHANGED');
  assert.deepEqual(await memberIds(B), [ONE]);
  assert.equal((await leave(B, ONE)).status, 200);
  assert.equal((await leave(B, ONE)).status, 200, '重复移出幂等');
});

test('转入途中目标组合被删除：账户不会挂在已删除的组合上', async (t) => {
  const world = freshWorld(t);
  const update = SourceAccount.findOneAndUpdate;
  t.mock.method(SourceAccount, 'findOneAndUpdate', (...args) => ({
    lean: async () => {
      const doc = await update(...args).lean();
      world.portfolios.splice(0, 1);
      return doc;
    }
  }));
  assert.equal((await join(A, ONE)).status, 404);
  assert.equal((await ok('GET', `/api/source-accounts/${ONE}`)).portfolioId, null);
});

test('删除组合：成员变为未分配，流水与来源可回读，再平衡记录随组合删除', async (t) => {
  const source = { kind: 'import', fileName: 'synthetic.csv', rowNumber: 3 };
  freshWorld(t, {
    accounts: { ONE: A, TWO: B },
    transactions: [tx(ONE, '2026-01-05', { quantity: 10, price: 100, portfolioId: A, source })],
    records: [{ _id: 'r1', portfolioId: A }, { _id: 'r2', portfolioId: B }]
  });
  const deleted = await ok('DELETE', `/api/portfolios/${A}`);
  assert.deepEqual([deleted.unassignedAccounts, deleted.deletedRebalanceRecords], [1, 1]);
  assert.equal((await call('GET', `/api/portfolios/${A}`)).status, 404);
  assert.equal((await ok('GET', `/api/source-accounts/${ONE}`)).portfolioId, null);
  const [kept] = await ok('GET', `/api/source-accounts/${ONE}/transactions`);
  assert.deepEqual(kept.source, source);
  assert.deepEqual(await memberIds(B), [TWO]);
});

test('仍有未归入账户的旧流水时拒绝删除组合，什么都不改动', async (t) => {
  const world = freshWorld(t, {
    accounts: { ONE: A }, records: [{ _id: 'r1', portfolioId: A }],
    transactions: [tx(undefined, '2026-01-05', { quantity: 10, price: 100, portfolioId: A })]
  });
  const rejected = await call('DELETE', `/api/portfolios/${A}`);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.code, 'PORTFOLIO_HAS_UNMIGRATED_TRANSACTIONS');
  assert.deepEqual([world.transactions.length, world.records.length, await memberIds(A)], [1, 1, [ONE]]);
});

test('删除已入组的无流水账户后，组合成员没有悬空引用，汇总仍可读取', async (t) => {
  freshWorld(t, { accounts: { ONE: A, TWO: A }, transactions: [tx(ONE, '2026-01-05', { quantity: 10, price: 100 })] });
  await ok('DELETE', `/api/source-accounts/${TWO}`);
  assert.deepEqual(await memberIds(A), [ONE]);
  const read = await overview(A);
  assert.deepEqual([read.accountCount, read.positionCount], [1, 1]);
  assert.equal((await positions(A))[0].quantity, 10);
});

// ── 按当前成员汇总 ──

// 一户均价 100、卖出 5 份得 +250，另一户均价 200。混在一起重放的均价会是 150，与按户重放不同。
const twoLedgers = () => [
  tx(ONE, '2026-01-05', { quantity: 10, price: 100 }),
  tx(TWO, '2026-01-05', { quantity: 10, price: 200 }),
  tx(ONE, '2026-01-07', { action: 'sell', quantity: 5, price: 150 }),
  tx(TWO, '2026-01-06', { ...XEQ, quantity: 10, price: 25 }),
  // 旧字段仍指向组合 A 的未分配账户流水，不得影响 A 的任何读数
  tx(FREE, '2026-01-05', { quantity: 999, price: 1, portfolioId: A })
];

test('两个账户的持仓、现金、统计与流水：按户重放后相加，成本不跨账户摊平', async (t) => {
  freshWorld(t, { accounts: { ONE: A, TWO: A }, transactions: twoLedgers() });

  const held = await positions(A);
  assert.deepEqual(held.map(item => item.symbol), ['VTI.US', 'XEQ.TO']);
  const [vti] = held;
  // 成本 5×100 + 10×200 = 2500；已实现 (150−100)×5 = 250；市值 15×120 = 1800
  assert.deepEqual([vti.quantity, vti.remainingCost, vti.realizedPnl, vti.marketValue, vti.unrealizedPnl], [15, 2500, 250, 1800, -700]);
  assert.ok(Math.abs(vti.avgCost - 166.6666667) < 1e-6);

  const read = await overview(A);
  assert.deepEqual(read.totals, [
    { currency: 'CAD', remainingCost: 250, marketValue: 300, unrealizedPnl: 50, unrealizedPct: 20, realizedPnl: 0 },
    { currency: 'USD', remainingCost: 2500, marketValue: 1800, unrealizedPnl: -700, unrealizedPct: -28, realizedPnl: 250 }
  ]);
  assert.deepEqual(read.cash.currencies.map(item => [item.currency, item.balance]), [['CAD', -250], ['USD', -2250]]);

  const stats = await ok('GET', `/api/portfolios/${A}/stats`);
  assert.deepEqual([stats[0].quantity, stats[0].totalCost, stats[0].realizedPnl], [15, 2500, 250]);

  const listed = await call('GET', `/api/portfolios/${A}/transactions`);
  assert.equal(listed.body.pagination.total, 4);
  assert.deepEqual([...new Set(listed.body.data.map(item => item.sourceAccountId))].sort(), [ONE, TWO]);
  assert.equal((await call('GET', `/api/transactions?portfolioId=${A}&symbol=xeq.to`)).body.pagination.total, 1);
  assert.equal((await call('GET', `/api/transactions?portfolioId=${B}`)).body.pagination.total, 0);
  assert.equal((await call('GET', '/api/transactions')).body.pagination.total, 5);
});

test('一户已清仓时，其已实现盈亏仍计入仍被持有的标的', async (t) => {
  freshWorld(t, {
    accounts: { ONE: A, TWO: A },
    transactions: [
      tx(ONE, '2026-01-05', { quantity: 10, price: 100 }), tx(ONE, '2026-01-06', { action: 'sell', quantity: 10, price: 130 }),
      tx(TWO, '2026-01-05', { quantity: 1, price: 110 })
    ]
  });
  const [vti] = await positions(A);
  assert.deepEqual([vti.quantity, vti.remainingCost, vti.realizedPnl], [1, 110, 300]);
});

test('成员调整后，原组合与目标组合的历史都按当前成员整段重算，组合配置不变', async (t) => {
  const at = (day, price) => ({ symbol: 'VTI.US', price, timestamp: new Date(`${day}T17:00:00Z`) });
  freshWorld(t, {
    accounts: { ONE: A, TWO: A }, transactions: twoLedgers().filter(item => item.symbol === 'VTI.US'),
    history: [at('2026-01-05', 100), at('2026-01-07', 150), at('2026-01-08', 160)]
  });
  const latest = async (id) => {
    const row = (await history(id)).at(-1);
    return row && [row.currency, row.quantity, row.remainingCost, row.marketValue];
  };
  const before = await ok('GET', `/api/portfolios/${A}`);
  assert.deepEqual(await latest(A), ['USD', 15, 2500, 2400]);
  assert.equal(await latest(B), undefined);

  assert.equal((await join(B, TWO, A)).status, 200);
  assert.deepEqual(await latest(A), ['USD', 5, 500, 800]);
  assert.deepEqual(await latest(B), ['USD', 10, 2000, 1600]);
  assert.ok((await history(A)).every(row => row.quantity <= 10), '转走账户的过去持仓也不再计入原组合');

  const after = await ok('GET', `/api/portfolios/${A}`);
  assert.deepEqual([after.currency, after.targets, after.rebalanceSettings], [before.currency, before.targets, before.rebalanceSettings]);
});

test('某账户某标的账本不成立：该标的与币种合计给空值，不按剩余账户少报，再平衡拒绝计算', async (t) => {
  freshWorld(t, {
    accounts: { ONE: A, TWO: A },
    transactions: [
      tx(ONE, '2026-01-05', { quantity: 10, price: 100 }),
      tx(TWO, '2026-01-06', { action: 'sell', quantity: 3, price: 100 }),
      tx(TWO, '2026-01-06', { ...XEQ, quantity: 10, price: 25 })
    ]
  });
  const [vti, xeq] = await positions(A);
  assert.deepEqual([vti.quantity, vti.remainingCost, vti.marketValue], [null, null, null]);
  assert.equal(xeq.marketValue, 300);
  const read = await overview(A);
  assert.deepEqual(read.issues.map(issue => [issue.accountId, issue.symbol, issue.code]), [[TWO, 'VTI.US', 'INSUFFICIENT_POSITION']]);
  assert.equal(read.totals.find(item => item.currency === 'USD').marketValue, null);
  const last = (await history(A)).filter(row => row.currency === 'USD').at(-1);
  assert.deepEqual([last.remainingCost, last.marketValue, last.unrealizedPnl], [null, null, null]);
  assert.equal((await ok('GET', `/api/portfolios/${A}/stats`))[0].totalCost, null);
  const check = await call('POST', `/api/portfolios/${A}/rebalance/check`, {});
  assert.equal(check.body.code, 'ACCOUNT_LEDGER_INVALID');
});

// ── 再平衡、组合健康、提醒 ──

test('多个账户持有同一标的：实际占比、阈值检查、建议与组合健康都用汇总读数', async (t) => {
  // VTI 合计 10 股 × 120 = 1200，XEQ 10 × 30 = 300 → 80% / 20%，目标各 50%
  freshWorld(t, {
    accounts: { ONE: A, TWO: A },
    transactions: [
      tx(ONE, '2026-01-05', { quantity: 4, price: 100 }), tx(TWO, '2026-01-05', { quantity: 6, price: 100 }),
      tx(TWO, '2026-01-05', { ...XEQ, currency: 'USD', quantity: 10, price: 25 })
    ]
  });
  const ratios = await ok('GET', `/api/portfolios/${A}/stats/actual-ratios`);
  assert.deepEqual(ratios.map(item => [item.symbol, item.ratio]), [['VTI.US', 80], ['XEQ.TO', 20]]);

  const check = await ok('POST', `/api/portfolios/${A}/rebalance/check`, {});
  assert.equal(check.needsRebalance, true);
  assert.deepEqual(check.details.map(item => Math.round(item.currentRatio)), [80, 20]);

  const suggested = await ok('POST', `/api/portfolios/${A}/rebalance/suggestions`, {});
  const sell = suggested.suggestions.find(item => item.action === 'sell');
  // 1500 的一半 = 750；卖出 450 / 120 = 3.75 股
  assert.deepEqual([sell.symbol, sell.quantity], ['VTI.US', 3.75]);

  const summary = await ok('GET', '/api/portfolios/summary');
  const a = summary.find(item => item._id === A);
  assert.deepEqual([a.stats.positionCount, a.stats.marketValueByCurrency], [2, { USD: 1500 }]);
  assert.deepEqual([a.stats.drift.needsRebalance, a.stats.drift.overThresholdCount], [true, 2]);
  assert.equal(summary.find(item => item._id === B).stats.positionCount, 0);
});

test('提醒引擎的组合级盈亏与偏离规则按当前成员评估', async (t) => {
  freshWorld(t, {
    accounts: { ONE: A, TWO: A },
    transactions: [
      tx(ONE, '2026-01-05', { quantity: 5, price: 100 }), tx(TWO, '2026-01-05', { quantity: 5, price: 60 }),
      tx(FREE, '2026-01-05', { quantity: 100, price: 1000, portfolioId: A })
    ]
  });
  t.mock.method(AlertRule, 'find', () => ({
    lean: async () => [
      { _id: 'rule-1', ruleType: 'gain_loss_pct', portfolioId: A, symbol: 'VTI.US', params: { pct: 40 }, cooldownDays: 0 },
      { _id: 'rule-2', ruleType: 'drift_exceed', portfolioId: A, name: '偏离', params: { drift: 5 }, cooldownDays: 0 }
    ]
  }));
  t.mock.method(AlertEvent, 'findOne', () => ({ sort: () => ({ lean: async () => null }) }));
  const events = [];
  t.mock.method(AlertEvent, 'create', async (doc) => { events.push(doc); return { _id: `event-${events.length}`, ...doc }; });
  const result = await alertEngine.evaluateAll({ now: new Date('2026-02-01T12:00:00Z') });
  assert.deepEqual([result.created, result.failed], [2, 0]);
  // 成本 800，市值 1200 → +50%
  assert.deepEqual([events[0].snapshot.pnlPct, events[0].snapshot.avgCost], [50, 80]);
});

// ── 家庭汇总取数 ──

/** 给成交配上等额的出入金，使各账户现金为 0：总额即持仓市值，便于核对归属口径（现金口径见 familyCash.api.test.js）。 */
const funded = transactions => transactions.flatMap((item) => {
  const amount = item.quantity * item.price * (item.action === 'sell' ? -1 : 1);
  return [item, tx(item.sourceAccountId, '2026-01-01', {
    symbol: undefined, assetType: undefined, market: undefined, quantity: undefined, price: undefined,
    currency: item.currency, action: amount < 0 ? 'cash_out' : 'cash_in', cashAmount: amount, cashCurrency: item.currency
  })];
});

test('家庭汇总覆盖全部券商账户，含未分配与归档组合；归属变化不改变总额，缺价时亦然', async (t) => {
  const world = freshWorld(t, {
    accounts: { ONE: A, TWO: B },
    transactions: funded([
      ...twoLedgers().slice(0, 4),
      tx(FREE, '2026-01-08', { ...XEQ, quantity: 2, price: 20 }),
      tx(ONE, '2026-01-04', { symbol: 'NOPRICE.SH', market: 'CN-SH', currency: 'CNY', quantity: 1, price: 9 })
    ])
  });
  world.portfolios[1].archived = true;
  const first = await ok('GET', '/api/family/summary');
  // USD (5 + 10)×120×7 = 12600，CAD (10 + 2)×30×5 = 1800；缺价的 CNY 列为缺项
  assert.equal(first.totalCny, 14400);
  assert.deepEqual(first.missing, [{
    accountId: ONE, portfolioId: A, currency: 'CNY', code: 'VALUE_MISSING', accountName: '合成账户 一', symbols: [{ symbol: 'NOPRICE.SH', reason: 'PRICE_MISSING' }], cashMissing: false
  }]);
  const byId = Object.fromEntries(first.portfolioContributions.map(item => [item.portfolioId, item]));
  assert.equal(byId[A].cnyValue, null, '含缺价持仓的组合不给折算值');
  assert.deepEqual([byId[B].cnyValue, byId[B].archived], [9900, true]);
  assert.deepEqual([byId.null.name, byId.null.cnyValue], ['未分配账户', 300]);

  assert.equal((await join(B, ONE, A)).status, 200);
  assert.equal((await leave(B, TWO)).status, 200);
  const second = await ok('GET', '/api/family/summary');
  assert.equal(second.totalCny, first.totalCny);
  assert.deepEqual(second.buckets, first.buckets);
});

test('最近交易显示当前归属与所属账户，不看流水上的旧组合字段', async (t) => {
  freshWorld(t, {
    accounts: { ONE: B },
    transactions: [
      tx(ONE, '2026-01-05', { quantity: 1, price: 100, portfolioId: A }),
      tx(FREE, '2026-01-05', { quantity: 1, price: 1, portfolioId: A })
    ]
  });
  const { recentTransactions } = await ok('GET', '/api/family/summary');
  assert.deepEqual(
    recentTransactions.map(item => [item.portfolioName, item.accountName]),
    [['合成组合 B', '合成账户 一'], [null, '券商账户 4827']]
  );
});

test('删除组合前后家庭总资产与分桶不变，成员改列未分配', async (t) => {
  freshWorld(t, { accounts: { ONE: A, TWO: B }, transactions: funded(twoLedgers()) });
  const before = await ok('GET', '/api/family/summary');
  await ok('DELETE', `/api/portfolios/${A}`);
  const after = await ok('GET', '/api/family/summary');
  assert.ok(before.totalCny > 0);
  assert.equal(after.totalCny, before.totalCny);
  assert.deepEqual(after.buckets, before.buckets);
  const valueOf = (summary, id) => summary.portfolioContributions.find(item => item.portfolioId === id)?.cnyValue;
  // FREE 持有 999 × 120 × 7；A 的成员 ONE 持有 5 × 120 × 7
  assert.equal(valueOf(before, null), 839160);
  assert.equal(valueOf(after, null), 839160 + 4200);
  assert.equal(valueOf(after, A), undefined);
});

test('缺汇率或整币种缺价时该币种给空值并说明原因，不显示为 0；全部缺项时总额为空值', async (t) => {
  const world = freshWorld(t, {
    accounts: { ONE: A },
    transactions: funded([
      tx(ONE, '2026-01-05', { quantity: 5, price: 100 }),
      tx(FREE, '2026-01-06', { symbol: 'NOPRICE.SH', market: 'CN-SH', currency: 'CNY', quantity: 1, price: 9 }),
      // 卖出超过持有：账本不成立
      tx(TWO, '2026-01-07', { ...XEQ, action: 'sell', quantity: 1, price: 20 })
    ])
  });
  fxRateService.getLatestRateQuotes.mock.mockImplementation(async () => quotesOf({ CAD: 5 }));
  const summary = await ok('GET', '/api/family/summary');
  assert.equal(summary.totalCny, null);
  assert.deepEqual(summary.buckets, {
    USD: { amount: 600, cnyValue: null, rate: null },
    CAD: { amount: null, cnyValue: null, rate: 5 },
    CNY: { amount: null, cnyValue: null, rate: 1 }
  });
  assert.deepEqual(
    summary.missing.map(item => [item.accountName, item.currency, item.code, item.symbols]).sort(),
    [
      ['券商账户 4827', 'CNY', 'VALUE_MISSING', [{ symbol: 'NOPRICE.SH', reason: 'PRICE_MISSING' }]],
      ['合成账户 一', 'USD', 'FX_RATE_MISSING', []],
      ['合成账户 二', 'CAD', 'VALUE_MISSING', [{ symbol: 'XEQ.TO', reason: 'LEDGER_INVALID' }]]
    ]
  );
  // 没有任何流水时是确定的 0，不是缺项
  world.transactions.splice(0);
  assert.equal((await ok('GET', '/api/family/summary')).totalCny, 0);
});

// ── 全部交易 ──

test('全部交易覆盖已分配与未分配账户；组合、账户、标的筛选取交集，组合按当前归属', async (t) => {
  freshWorld(t, {
    accounts: { ONE: A, TWO: B },
    transactions: [
      tx(ONE, '2026-01-05', { quantity: 1, price: 100, portfolioId: B }),
      tx(ONE, '2026-01-06', { ...XEQ, quantity: 2, price: 20 }),
      tx(TWO, '2026-01-07', { quantity: 3, price: 100 }),
      tx(FREE, '2026-01-08', { quantity: 4, price: 100 })
    ]
  });
  const list = async (params) => {
    const { status, body } = await call('GET', `/api/transactions?${new URLSearchParams(params)}`);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.pagination.total, body.data.length);
    return body.data.map(item => item.quantity).sort();
  };
  assert.deepEqual(await list({}), [1, 2, 3, 4]);
  assert.deepEqual(await list({ sourceAccountId: FREE }), [4], '未分配账户可单独筛选');
  assert.deepEqual(await list({ portfolioId: A }), [1, 2], '按账户当前归属，不看流水上的历史组合');
  assert.deepEqual(await list({ portfolioId: A, sourceAccountId: ONE, symbol: 'vti.us' }), [1]);
  assert.deepEqual(await list({ portfolioId: B, sourceAccountId: ONE }), [], '账户不属于该组合时没有结果');

  assert.equal((await join(B, ONE, A)).status, 200);
  assert.deepEqual(await list({ portfolioId: B, sourceAccountId: ONE }), [1, 2]);
  assert.deepEqual(await list({ portfolioId: A }), []);

  const invalid = await call('GET', '/api/transactions?sourceAccountId=nope');
  assert.equal(invalid.status, 400);
});

test('组合概览给出最近一次调仓时间：取已调仓记录中 executedAt 最新者，没有则为空', async (t) => {
  const record = (fields) => ({ portfolioId: A, status: 'EXECUTED', timestamp: new Date('2026-01-01'), executedAt: null, ...fields });
  const records = [
    // 建议生成较晚，但标记较早
    record({ timestamp: new Date('2026-03-01'), executedAt: new Date('2026-03-02') }),
    record({ timestamp: new Date('2026-02-01'), executedAt: new Date('2026-04-05') }),
    record({ status: 'PENDING', timestamp: new Date('2026-05-01') })
  ];
  freshWorld(t, { records });
  RebalanceRecord.findOne.mock.mockImplementation(filter => ({
    sort: order => ({
      lean: async () => records.filter(doc => matches(doc, filter))
        .sort((a, b) => Object.entries(order).map(([key, dir]) => dir * (a[key] - b[key])).find(Boolean) || 0)[0] ?? null
    })
  }));
  assert.equal((await overview(A)).lastExecutedAt, '2026-04-05T00:00:00.000Z');
  assert.equal((await overview(B)).lastExecutedAt, null);
});

test('同一账户同一标的出现两种币种时不并成一个币种：两个币种都报账本问题、数值缺失', async (t) => {
  freshWorld(t, {
    accounts: { ONE: A },
    transactions: [
      tx(ONE, '2026-01-05', { quantity: 4, price: 100 }),
      tx(ONE, '2026-01-06', { quantity: 6, price: 130, currency: 'CAD' }),
      tx(ONE, '2026-01-07', { ...XEQ, quantity: 1, price: 25 })
    ]
  });
  const view = await ok('GET', `/api/source-accounts/${ONE}/positions`);
  assert.deepEqual(view.issues.map(item => [item.symbol, item.currency, item.code]),
    [['VTI.US', 'CAD', 'MIXED_CURRENCY'], ['VTI.US', 'USD', 'MIXED_CURRENCY']]);
  assert.deepEqual(view.positions.map(item => item.symbol), ['XEQ.TO']);
  const overview = await ok('GET', `/api/portfolios/${A}/overview`);
  assert.deepEqual(overview.totals.map(item => [item.currency, item.marketValue]), [['CAD', null], ['USD', null]]);
});
