// server/test/integration/rebalanceMark.api.test.js
//
// TASK-120（2026-12-10 用户决定）：再平衡不再写入流水。记录只有「标记为已调仓 / 取消标记」两种状态变更，
// 旧的执行、撤销、重新执行入口恒为停用错误。并发标记在真实 MongoDB 上的证明见 scripts/verify-portfolio-members.cjs。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-rebalance-mark-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld, matches } = require('../helpers/importWorld');
const AlertEvent = require('@portomind/shared/models/alertEvent');
const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');
const Transaction = require('@portomind/shared/models/transaction');
const marketData = require('@portomind/shared/services/marketData.service');

const PORTFOLIO = '64b000000000000000000c01';
const ACCOUNT = '64b000000000000000000c02';
const PENDING = '64b000000000000000000c11';
const HISTORICAL = '64b000000000000000000c12';
const REVOKED = '64b000000000000000000c13';
const MISSING = '64b000000000000000000cff';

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
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: { cookie: authHeaders().cookie, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

function freshWorld(t) {
  const world = installImportWorld(t, {
    portfolios: [{
      _id: PORTFOLIO, name: '合成组合', currency: 'USD', targets: [{ symbol: 'VTI.US', targetRatio: 100, level: 'asset' }],
      rebalanceSettings: { absoluteDeviation: 5, relativeDeviation: 10, timeInterval: 30 }
    }],
    sourceAccounts: [{ _id: ACCOUNT, alias: '合成账户', portfolioId: PORTFOLIO }],
    transactions: [{
      _id: '64b000000000000000000c21', sourceAccountId: ACCOUNT, symbol: 'VTI.US', assetType: 'etf', market: 'US', currency: 'USD',
      action: 'buy', quantity: 10, price: 100, date: new Date('2026-01-05')
    }]
  });
  const suggestions = [{ symbol: 'VTI.US', action: 'sell', quantity: 1, price: 100 }];
  const records = [
    { _id: PENDING, portfolioId: PORTFOLIO, mode: 'AUTO', status: 'PENDING', executedAt: null, executedTransactionIds: [], suggestions },
    {
      _id: HISTORICAL, portfolioId: PORTFOLIO, mode: 'MANUAL', status: 'EXECUTED', executedAt: new Date('2020-01-01'),
      executedTransactionIds: ['64b000000000000000000c21'], suggestions
    },
    { _id: REVOKED, portfolioId: PORTFOLIO, mode: 'MANUAL', status: 'REVOKED', executedTransactionIds: [], suggestions }
  ];
  const chain = compute => ({ sort: () => chain(compute), skip: () => chain(compute), limit: () => chain(compute), lean: async () => structuredClone(compute()) });
  const find = filter => records.filter(doc => matches(doc, filter));
  t.mock.method(RebalanceRecord, 'findById', id => chain(() => find({ _id: id })[0] ?? null));
  t.mock.method(RebalanceRecord, 'find', filter => chain(() => find(filter)));
  t.mock.method(RebalanceRecord, 'countDocuments', async filter => find(filter).length);
  t.mock.method(RebalanceRecord, 'findOne', filter => chain(() =>
    find(filter).sort((left, right) => right.executedAt - left.executedAt)[0] ?? null));
  t.mock.method(RebalanceRecord, 'findOneAndUpdate', (filter, update) => chain(() => {
    const doc = find(filter)[0];
    return doc ? Object.assign(doc, update.$set) : null;
  }));
  t.mock.method(RebalanceRecord, 'aggregate', async () => [
    { _id: PORTFOLIO, timestamps: find({ status: 'PENDING' }).map(item => item.timestamp) }
  ]);
  t.mock.method(AlertEvent, 'aggregate', async () => []);
  t.mock.method(marketData, 'getLatestPrices', async () => ({ 'VTI.US': 120 }));
  t.mock.method(marketData, 'getLatestPriceDetails', async () => ({ 'VTI.US': { price: 120, stale: false } }));
  // 任何写流水的尝试都算失败
  for (const method of ['create', 'insertMany', 'updateOne', 'updateMany', 'findOneAndUpdate', 'deleteMany']) {
    t.mock.method(Transaction, method, async () => assert.fail(`不得写流水：${method}`));
  }
  return { ...world, records };
}

const mark = id => call('POST', `/api/rebalance/${id}/mark-adjusted`);
const unmark = id => call('POST', `/api/rebalance/${id}/unmark-adjusted`);

test('标记为已调仓只改记录状态，不写流水；重复与并发标记只成功一次', async (t) => {
  const world = freshWorld(t);
  const results = await Promise.all([mark(PENDING), mark(PENDING), mark(PENDING)]);
  assert.deepEqual(results.map(item => item.status).sort(), [200, 409, 409]);
  assert.equal(results.find(item => item.status === 409).body.code, 'REBALANCE_RECORD_NOT_PENDING');
  const marked = results.find(item => item.status === 200).body.data;
  assert.equal(marked.status, 'EXECUTED');
  assert.ok(Date.now() - new Date(marked.executedAt) < 60000);
  assert.deepEqual(marked.executedTransactionIds, []);
  assert.equal(world.transactions.length, 1);
});

test('间隔规则：标记后重新计时，取消标记后恢复为到期', async (t) => {
  freshWorld(t);
  const due = async () => {
    const check = await call('POST', `/api/portfolios/${PORTFOLIO}/rebalance/check`, {});
    assert.equal(check.status, 200, JSON.stringify(check.body));
    const [summary] = (await call('GET', '/api/portfolios/summary')).body.data;
    assert.equal(summary.stats.drift.dueByTime, check.body.data.triggeredThresholds.includes('timeInterval'), '组合健康与阈值检查同口径');
    return [summary.stats.drift.dueByTime, String(summary.stats.lastExecutedAt).slice(0, 4)];
  };
  assert.deepEqual(await due(), [true, '2020']);
  await mark(PENDING);
  assert.deepEqual(await due(), [false, String(new Date().getUTCFullYear())]);
  const cleared = await unmark(PENDING);
  assert.deepEqual([cleared.status, cleared.body.data.status, cleared.body.data.executedAt], [200, 'PENDING', null]);
  assert.deepEqual(await due(), [true, '2020']);
});

test('标记为已调仓后，在那之前生成的其他待确认建议不能再标记；取消标记后恢复', async (t) => {
  const world = freshWorld(t);
  const OLDER = '64b000000000000000000c14';
  world.records[0].timestamp = new Date('2026-01-10');
  world.records.push({ ...structuredClone(world.records[0]), _id: OLDER, timestamp: new Date('2026-01-08') });

  assert.equal((await mark(PENDING)).status, 200);
  const stale = await mark(OLDER);
  assert.deepEqual([stale.status, stale.body.code], [409, 'REBALANCE_RECORD_SUPERSEDED']);
  assert.equal(world.records.at(-1).status, 'PENDING');
  const [summary] = (await call('GET', '/api/portfolios/summary')).body.data;
  assert.equal(summary.stats.pendingRebalanceCount, 0, '失效的建议不再算待确认');
  const superseded = async () => {
    const history = await call('GET', `/api/portfolios/${PORTFOLIO}/rebalance/history`);
    return Object.fromEntries(history.body.data.map(item => [item._id, item.superseded]));
  };
  assert.deepEqual(await superseded(), { [PENDING]: false, [OLDER]: true, [HISTORICAL]: false, [REVOKED]: false });

  await unmark(PENDING);
  assert.equal((await superseded())[OLDER], false);
  assert.equal((await mark(OLDER)).status, 200);
});

test('历史上已入账的执行记录不可取消标记，原样保留可查看', async (t) => {
  const world = freshWorld(t);
  const before = structuredClone(world.records[1]);
  const rejected = await unmark(HISTORICAL);
  assert.deepEqual([rejected.status, rejected.body.code], [409, 'REBALANCE_RECORD_HAS_TRADES']);
  assert.deepEqual(world.records[1], before);
  const history = await call('GET', `/api/portfolios/${PORTFOLIO}/rebalance/history`);
  assert.deepEqual(history.body.data.find(item => item._id === HISTORICAL).executedTransactionIds, before.executedTransactionIds);
});

test('不符合状态、不存在或 id 无效的记录不能标记或取消', async (t) => {
  freshWorld(t);
  assert.equal((await mark(REVOKED)).body.code, 'REBALANCE_RECORD_NOT_PENDING');
  assert.equal((await unmark(PENDING)).body.code, 'REBALANCE_RECORD_NOT_MARKED');
  for (const run of [mark, unmark]) {
    assert.deepEqual([(await run(MISSING)).status, (await run('x')).status], [404, 400]);
  }
});

test('旧的执行、撤销、重新执行接口恒为停用错误，记录与流水都不变', async (t) => {
  const world = freshWorld(t);
  const before = structuredClone([world.records, world.transactions]);
  for (const path of [
    `/api/portfolios/${PORTFOLIO}/rebalance/execute`, `/api/rebalance/${HISTORICAL}/revoke`, `/api/rebalance/${REVOKED}/reexecute`
  ]) {
    const response = await call('POST', path, { recordId: PENDING, suggestions: world.records[0].suggestions, mode: 'MANUAL' });
    assert.deepEqual([response.status, response.body.code], [410, 'REBALANCE_EXECUTION_RETIRED'], path);
  }
  assert.deepEqual([world.records, world.transactions], before);
});
