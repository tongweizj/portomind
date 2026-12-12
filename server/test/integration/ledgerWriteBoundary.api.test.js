// TASK-123（#123，Spec #115 M2）：迁移期间的写入边界。
// 边界状态由内存替身给出；落库后的数据库级拦截、跨进程与重启行为见 server/scripts/verify-ledger-migration.cjs。

process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-ledger-boundary-logs');

const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { installImportWorld } = require('../helpers/importWorld');
const LedgerWriteBoundary = require('@portomind/shared/models/ledgerWriteBoundary');
const AlertEvent = require('@portomind/shared/models/alertEvent');
const ImportBatch = require('@portomind/shared/models/importBatch');
const Portfolio = require('@portomind/shared/models/portfolio');
const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');
const TransferLeg = require('@portomind/shared/models/transferLeg');
const { acquireAccountLock } = require('@portomind/shared/services/transaction/accountLock');
const { evaluateAll } = require('@portomind/shared/services/alertEngine.service');

const PORTFOLIO = '64b000000000000000000f11';
const ACCOUNT = '64b000000000000000000f21';
const BUY = { symbol: 'VTI.US', action: 'buy', quantity: 1, price: 10, date: '2026-01-05' };
const FROZEN = { code: 'LEDGER_WRITE_FROZEN', status: 423 };

let server;
let baseUrl;
test.before(async () => {
  installAdminSession();
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  uninstallSessionStub();
  await new Promise(resolve => server.close(resolve));
});

async function call(method, pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: { cookie: authHeaders().cookie, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

/** 内存账本 + 可变的边界状态（覆盖 importWorld 默认的「开放」）。 */
function world(t, state) {
  const data = installImportWorld(t, {
    portfolios: [{ _id: PORTFOLIO, name: '合成组合', currency: 'USD' }],
    assets: [{ _id: '64b000000000000000000f31', symbol: 'VTI.US', type: 'etf', market: 'US', currency: 'USD', active: true }],
    sourceAccounts: [{ _id: ACCOUNT, broker: 'questrade', accountKeyHash: 'hash', alias: '合成账户', portfolioId: PORTFOLIO }]
  });
  const boundary = { state };
  t.mock.method(LedgerWriteBoundary, 'findById', () => ({ lean: async () => ({ _id: 'ledger', ...boundary }) }));
  return { ...data, boundary };
}

test('冻结期间录入流水返回 423 与稳定错误码，账本不变；开放后恢复', async (t) => {
  const data = world(t, 'frozen');
  const refused = await call('POST', `/api/source-accounts/${ACCOUNT}/transactions`, BUY);
  assert.equal(refused.status, 423);
  assert.equal(refused.body.code, 'LEDGER_WRITE_FROZEN');
  assert.match(refused.body.message, /迁移/);
  assert.equal(data.transactions.length, 0);
  assert.equal(data.ledgerLocks.length, 0, '被拒绝的写入不占用账户锁');

  assert.equal((await call('GET', `/api/source-accounts/${ACCOUNT}/transactions`)).status, 200, '读取不受影响');
  data.boundary.state = 'open';
  assert.equal((await call('POST', `/api/source-accounts/${ACCOUNT}/transactions`, BUY)).status, 201);
});

test('收尾阶段（draining）不再放行新的账户写入，已取得锁的写入可以完成', async (t) => {
  const { boundary } = world(t, 'open');
  const lock = await acquireAccountLock([ACCOUNT]);
  boundary.state = 'draining';
  await lock.confirm();
  await lock.release();
  await assert.rejects(acquireAccountLock([ACCOUNT]), FROZEN);
});

test('冻结期间每个受保护集合的写入都在到达数据库之前被拒绝', async (t) => {
  t.mock.method(LedgerWriteBoundary, 'findById', () => ({ lean: async () => ({ _id: 'ledger', state: 'frozen' }) }));
  const id = { _id: PORTFOLIO };
  const writes = {
    '新建组合': () => new Portfolio({ name: '合成' }).save(),
    '编辑组合': () => Portfolio.findByIdAndUpdate(PORTFOLIO, { name: 'x' }),
    '删除组合': () => Portfolio.findByIdAndDelete(PORTFOLIO),
    '新建账户': () => SourceAccount.create({ alias: '合成' }),
    '改归属': () => SourceAccount.updateMany(id, { $set: { portfolioId: null } }),
    '删除账户': () => SourceAccount.deleteOne(id),
    '整批写流水': () => Transaction.insertMany([{ action: 'buy', symbol: 'A', assetType: 'etf', market: 'US', currency: 'USD', quantity: 1, price: 1 }]),
    '改流水': () => Transaction.updateOne(id, { $set: { notes: 'x' } }),
    '删流水': () => Transaction.deleteMany(id),
    '导入批次': () => ImportBatch.updateOne(id, { $set: { status: 'committed' } }),
    '放弃暂存划转': () => TransferLeg.updateOne(id, { $set: { status: 'discarded' } }),
    '再平衡建议': () => new RebalanceRecord({ portfolioId: PORTFOLIO, mode: 'AUTO', suggestions: [] }).save(),
    '标记已调仓': () => RebalanceRecord.findOneAndUpdate(id, { $set: { status: 'EXECUTED' } }),
    '提醒事件': () => AlertEvent.create({ title: 'x' })
  };
  for (const [name, write] of Object.entries(writes)) await assert.rejects(async () => write(), FROZEN, name);
  await assert.rejects(evaluateAll(), FROZEN, '提醒评估整批不执行');
});

test('读不到边界状态时拒绝写入', async (t) => {
  t.mock.method(LedgerWriteBoundary, 'findById', () => ({ lean: async () => { throw new Error('synthetic outage'); } }));
  await assert.rejects(async () => Transaction.deleteMany({ _id: PORTFOLIO }), /synthetic outage/);
});
