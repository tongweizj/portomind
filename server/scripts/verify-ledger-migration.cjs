#!/usr/bin/env node
// 账本迁移的端到端验证（#123）：自启一次性 mongod（系统临时目录、随机端口、启用鉴权），写入旧形态的合成账本，
// 走完真实的核验命令 → 预演 → 冻结 → 迁移 → 核对 → 放行 → 重跑 → 回退，并在每一步写入之后 SIGKILL 再续跑或回退。
// 不读取 .env，不连接任何已有数据库；结束后删除实例与数据。需要本机可执行 mongod（或以 MONGOD_BIN 指定）。
//
// 用法：node server/scripts/verify-ledger-migration.cjs   （约 4 分钟，其中 1 分钟在等真实的租约过期）
// 退出码：0 = 全部 PASS；1 = 有 FAIL 或异常。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { fork, spawn, spawnSync } = require('node:child_process');
const mongoose = require('mongoose');

const { MongoClient, ObjectId } = mongoose.mongo;
const { EJSON } = mongoose.mongo.BSON;
const AUDIT = path.join(__dirname, 'audit-brokerage-accounts.cjs');
const MIGRATE = path.join(__dirname, 'migrate-account-ledger.cjs');
const PASSWORD = 'synthetic-only';
const BUSINESS = ['portfolios', 'sourceaccounts', 'transactions', 'importbatches', 'transferlegs'];
const SNAPSHOT_AT = '2025-06-01T00:00:00Z';

// ───────────────────────── 子进程角色 ─────────────────────────

async function child(role) {
  mongoose.set('strictQuery', true);
  const { VERIFY_URI: uri, KILL_AT: killAt, MAPPING_FILE: mappingFile, ACCOUNT_ID: accountId } = process.env;
  if (role === 'app') {
    // 与 server.js 同样的装配；另备一个会话供 HTTP 调用
    const app = require('../app');
    await mongoose.connect(uri);
    const User = require('@portomind/shared/models/user');
    const { createSession, SESSION_COOKIE_NAME } = require('@portomind/shared/services/session.service');
    const user = await User.findOneAndUpdate({ username: 'synthetic' }, { $set: { passwordHash: 'x', role: 'admin' } }, { upsert: true, returnDocument: 'after' });
    const cookie = `${SESSION_COOKIE_NAME}=${await createSession({ userId: user._id })}`;
    const server = app.listen(0, '127.0.0.1', () => process.send({ port: server.address().port, cookie }));
    process.on('message', async (message) => {
      if (message !== 'cron') return;
      const { runRebalanceCheck } = require('@portomind/cron-worker/src/schedulers/rebalanceScheduler');
      const { evaluateAllTracked } = require('@portomind/cron-worker/src/schedulers/alertScheduler');
      process.send([await runRebalanceCheck(), await evaluateAllTracked()].map(item => item.reason || item.status || 'RAN'));
    });
    return;
  }
  if (role === 'holder') {
    // 持有账户锁、正在整批写入的进程：占锁 → 等通知 → 写一笔 → 释放
    await mongoose.connect(uri);
    const { withAccountLock } = require('@portomind/shared/services/transaction/accountLock');
    const Transaction = require('@portomind/shared/models/transaction');
    await withAccountLock([accountId], async (lock) => {
      process.send('locked');
      await new Promise(resolve => { process.once('message', resolve); });
      await lock.confirm();
      await Transaction.create({ sourceAccountId: accountId, action: 'buy', symbol: 'SYN.TO', assetType: 'stock', market: 'CA', currency: 'CAD', quantity: 1, price: 1, date: new Date('2025-01-30') });
    });
    process.send('written');
    await mongoose.disconnect();
    process.disconnect();
    return;
  }
  // fault：第 KILL_AT 次写入落库后立刻 SIGKILL 自己；写入次数不足时正常完成并报告
  const migration = require('@portomind/shared/services/ledgerMigration');
  const { db } = await migration.openMigrationDatabase(uri);
  let writes = 0;
  const onWrite = () => {
    writes += 1;
    if (writes === Number(killAt)) process.kill(process.pid, 'SIGKILL');
  };
  if (role === 'apply') {
    const mapping = JSON.parse(fs.readFileSync(mappingFile, 'utf8'));
    await migration.applyMigration({ db, mapping, mappingVersion: mapping.mappingVersion, onWrite, batchSize: 1 });
  } else await migration.rollbackMigration({ db, execute: true, keepNewer: true, onWrite, batchSize: 1 });
  await mongoose.disconnect();
  process.disconnect();
}

// ───────────────────────── 合成账本（旧形态） ─────────────────────────

const oid = n => new ObjectId(String(n).padStart(24, '0'));
const P = [1, 2, 3, 4, 5].map(n => oid(`a${n}`));
const A = [1, 2, 3, 4].map(n => oid(`b${n}`));
const T = n => oid(`c${String(n).padStart(2, '0')}`);
const [DONE_BATCH, ROLLED_BACK] = [oid('d1'), oid('d2')];
const LEG = oid('e1');

/**
 * 组合 1：来源账户 1 + 无来源；组合 2：全无来源（资料待补）；组合 3、4 经用户确认是同一实际账户（账户 2、3）；
 * 组合 5：空组合，有目标配置；账户 4：没有流水的有效来源账户。旧形态：流水带 portfolioId，账户没有 portfolioId 字段。
 */
function ledger() {
  const stamps = { createdAt: new Date('2025-02-01T00:00:00Z'), updatedAt: new Date('2025-02-01T00:00:00Z') };
  const tx = (n, p, a, extra = {}) => ({
    _id: T(n), portfolioId: P[p - 1], ...(a ? { sourceAccountId: A[a - 1] } : {}), action: 'buy', symbol: 'SYN.TO', assetType: 'stock', market: 'CA',
    currency: 'CAD', quantity: 10, price: 2.5, fee: 0.5, date: new Date(Date.UTC(2025, 0, n)), ...stamps, ...extra
  });
  const imported = (row, extra = {}) => ({
    kind: 'import', format: 'standard', fileName: 'synthetic.csv', rowNumber: row, rowNumberKind: 'file', externalId: `SYN-${row}`, importBatchId: DONE_BATCH, rawHash: `hash-${row}`, ...extra
  });
  const cash = (extra) => ({ symbol: undefined, assetType: undefined, market: undefined, quantity: undefined, price: undefined, fee: 0, ...extra });
  const clean = doc => Object.fromEntries(Object.entries(doc).filter(([, value]) => value !== undefined));
  return {
    portfolios: P.map((_id, index) => ({
      _id, name: `合成组合 ${index + 1}`, currency: 'CAD', archived: index === 3, targets: index === 4 ? [{ symbol: 'SYN.TO', targetRatio: 60, level: 'asset' }] : [],
      rebalanceSettings: { absoluteDeviation: 5, relativeDeviation: 10, timeInterval: 60, rebalanceSchedule: 'daily' }, createdAt: stamps.createdAt
    })),
    sourceaccounts: [
      { _id: A[0], broker: 'questrade', accountKeyHash: '1'.repeat(64), accountKeyLast4: '9001', alias: '合成账户 1', portfolioIds: [P[0]], ...stamps },
      { _id: A[1], broker: 'questrade', alias: '合成账户 2', portfolioIds: [P[2]], ...stamps },
      { _id: A[2], broker: 'questrade', accountKeyHash: '3'.repeat(64), accountKeyLast4: '9003', alias: '合成账户 3', portfolioIds: [P[3]], ...stamps },
      { _id: A[3], broker: 'wealthsimple', accountKeyHash: '4'.repeat(64), accountKeyLast4: '9004', alias: '合成账户 4', portfolioIds: [], ...stamps }
    ],
    transactions: [
      tx(1, 1, 1, { source: imported(1), status: 'committed', sequence: 1, cashAmount: -25.5, cashCurrency: 'CAD', cashAmountSource: 'broker', settlementDate: new Date('2025-01-03'), settlementStatus: 'known' }),
      tx(2, 1, null, { notes: '手工备注', action: 'sell', quantity: 3, price: 4 }),
      tx(3, 1, null, cash({ action: 'interest', cashAmount: 1.23, currency: 'CAD' })),
      tx(4, 2, null, { symbol: 'VTX.US', market: 'US', currency: 'USD', quantity: 4.125, price: 80.1 }),
      tx(5, 2, null, { symbol: 'VTX.US', market: 'US', currency: 'USD', quantity: 1, price: 90 }),
      tx(6, 3, 2), tx(7, 4, 3, { quantity: 20 }), tx(8, 4, null, { quantity: 5, price: 3 }),
      tx(9, 1, 1, { action: 'transfer_out', quantity: 2, pairGroupId: 'pair-1', source: imported(9), status: 'committed', transfer: { direction: 'out', counterpartPortfolioId: P[3], counterpartSourceAccountId: A[2] } }),
      tx(10, 4, 3, { action: 'transfer_in', quantity: 2, pairGroupId: 'pair-1', carryCost: 5.1, carryCostCurrency: 'CAD', carryCostSource: 'carried', date: new Date(Date.UTC(2025, 0, 9)), source: imported(10), status: 'committed', transfer: { direction: 'in', counterpartPortfolioId: P[0], counterpartSourceAccountId: A[0] } }),
      tx(11, 1, 1, cash({ action: 'fx', pairGroupId: 'fx-1', cashAmount: -100, currency: 'CAD', cashCurrency: 'CAD', source: imported(11), status: 'committed' })),
      tx(12, 1, 1, cash({ action: 'fx', pairGroupId: 'fx-1', cashAmount: 72.5, currency: 'USD', cashCurrency: 'USD', source: imported(12), status: 'committed' }))
    ].map(clean),
    importbatches: [
      { _id: DONE_BATCH, portfolioId: P[0], sourceAccountId: A[0], status: 'committed', updates: [{ transactionId: T(1), before: { 'source.externalId': 'old' }, unset: [] }], ...stamps },
      { _id: ROLLED_BACK, portfolioId: P[1], status: 'rolled_back', ...stamps }
    ],
    transferlegs: [{ _id: LEG, portfolioId: P[1], direction: 'out', symbol: 'VTX.US', assetType: 'stock', market: 'US', currency: 'USD', quantity: 1, date: new Date('2025-01-20'), status: 'staged', ...stamps }],
    prices: [
      { symbol: 'SYN.TO', price: 3, timestamp: new Date('2025-01-15T21:00:00Z') }, { symbol: 'SYN.TO', price: 4, timestamp: new Date('2025-02-15T21:00:00Z') },
      { symbol: 'VTX.US', price: 100, timestamp: new Date('2025-02-15T21:00:00Z') }
    ],
    assets: [
      { _id: oid('f1'), symbol: 'SYN.TO', name: '合成标的', type: 'stock', market: 'CA', currency: 'CAD', active: true },
      { _id: oid('f2'), symbol: 'VTX.US', name: '合成标的 2', type: 'stock', market: 'US', currency: 'USD', active: true }
    ],
    fxrates: [{ currency: 'CAD', rateToCny: 5, date: new Date('2025-02-01') }, { currency: 'USD', rateToCny: 7, date: new Date('2025-02-01') }],
    rebalancerecords: [{ _id: oid('f9'), portfolioId: P[0], mode: 'MANUAL', suggestions: [], status: 'PENDING', timestamp: stamps.createdAt, ...stamps }]
  };
}

// ───────────────────────── 工具 ─────────────────────────

let failed = 0;
async function scenario(name, run) {
  try {
    await run();
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}\n      ${String(error.stack).split('\n').slice(0, 12).join('\n      ')}`);
  }
}

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer().once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

const root = process.env.VERIFY_ROLE ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'pm-ledger-migration-'));
let host;
let admin;
let mongod;
const uriOf = (user, name) => `mongodb://${user}:${PASSWORD}@${host}/${name}?authSource=admin`;
let outputs = 0;

async function startMongod(port, dbPath) {
  mongod = spawn(process.env.MONGOD_BIN || 'mongod', ['--dbpath', dbPath, '--port', String(port), '--bind_ip', '127.0.0.1', '--auth'], { stdio: 'ignore' });
  mongod.exited = new Promise(resolve => { mongod.once('exit', resolve); mongod.once('error', resolve); });
}

async function stopMongod(signal = 'SIGTERM') {
  mongod.kill(signal);
  await mongod.exited;
}

async function seed(name, change = () => {}) {
  const db = admin.db(name);
  await db.dropDatabase();
  const data = ledger();
  change(data);
  // 旧部署中的组合集合带有自己的校验器：放行后须恢复原样
  await db.createCollection('portfolios', { validator: { name: { $type: 'string' } }, validationLevel: 'moderate' });
  for (const [collection, docs] of Object.entries(data)) if (docs.length) await db.collection(collection).insertMany(docs);
  await db.collection('sourceaccounts').createIndex({ broker: 1, accountKeyHash: 1 }, { name: 'source_account_identity_unique', unique: true, partialFilterExpression: { accountKeyHash: { $type: 'string' } } });
  return db;
}

/** 运行真实命令行；返回退出码、输出与产出目录。 */
function cli(script, args, name, { user = 'operator' } = {}) {
  outputs += 1;
  const uriFile = path.join(root, `uri-${outputs}`);
  fs.writeFileSync(uriFile, uriOf(user, name), { mode: 0o600 });
  const out = path.join(root, `out-${outputs}`);
  const result = spawnSync(process.execPath, [script, ...args.map(arg => (arg === '<out>' ? out : arg)), '--uri-file', uriFile], { encoding: 'utf8', cwd: root });
  return { status: result.status, text: result.stdout + result.stderr, out, read: file => JSON.parse(fs.readFileSync(path.join(out, file), 'utf8')) };
}

const migrate = (name, command, args = [], options) => cli(MIGRATE, [command, ...args], name, options);
const ok = (result, status = 0) => { assert.equal(result.status, status, result.text); return result; };

function audit(name) {
  const base = ['--out', '<out>', '--deployment', 'synthetic', '--data-version', 'synthetic', '--snapshot', 'throwaway', '--snapshot-at', SNAPSHOT_AT];
  const first = cli(AUDIT, base, name, { user: 'reader' });
  assert.ok([0, 2].includes(first.status), first.text);
  const decisions = first.read('decisions.template.json');
  Object.assign(decisions, {
    confirmedBy: 'synthetic-owner', confirmedAt: '2025-06-01T12:00:00Z', flags: [{ portfolioIds: [String(P[2]), String(P[3])], sourceAccountIds: [], note: '实为同一账户' }]
  });
  const file = path.join(root, `decisions-${outputs}.json`);
  const save = () => fs.writeFileSync(file, JSON.stringify(decisions), { mode: 0o600 });
  save();
  const flagged = cli(AUDIT, [...base, '--decisions', file], name, { user: 'reader' }).read('decisions.template.json');
  Object.assign(decisions, { exceptions: flagged.exceptions, findings: flagged.findings });
  assert.equal(decisions.exceptions.length, 1);
  decisions.exceptions[0].accounts = [{
    key: 'one', action: 'reuse', sourceAccountId: String(A[1]), mergeSourceAccountIds: [String(A[2])], targetPortfolioId: String(P[2]),
    scopes: decisions.exceptions[0].context.scopes.map(({ scopeId }) => ({ scopeId }))
  }];
  decisions.findings.forEach(item => { item.action = 'accept'; });
  save();
  const final = cli(AUDIT, [...base, '--decisions', file], name, { user: 'reader' });
  assert.equal(final.status, 0, final.text);
  return { file: path.join(final.out, 'account-mapping.json'), mapping: final.read('account-mapping.json') };
}

/** 五个业务集合的全部内容。normalize 抹去新建账户的建档时间（每次迁移不同）。 */
async function contents(db, { normalize = false } = {}) {
  const all = {};
  for (const name of BUSINESS) {
    all[name] = (await db.collection(name).find({}).sort({ _id: 1 }).toArray()).map(doc => {
      const plain = EJSON.serialize(doc, { relaxed: false });
      return normalize && doc.temporaryName ? { ...plain, createdAt: null, updatedAt: null } : plain;
    });
  }
  return all;
}

async function writeCounts() {
  const { insert, update, delete: remove } = (await admin.db('admin').command({ serverStatus: 1 })).opcounters;
  return [insert, update, remove].map(Number).join();
}

const expireLease = db => db.collection('ledgerlocks').updateMany({}, { $set: { expiresAt: new Date(0) } });
const boundaryOf = db => db.collection('ledgerwriteboundaries').findOne({ _id: 'ledger' });
const validatorOf = async (db, name) => (await db.listCollections({ name }).toArray())[0].options;

function forkRole(role, name, env = {}, user = 'operator') {
  const handle = fork(__filename, [], {
    cwd: root, env: { PATH: process.env.PATH, LOG_DIR: path.join(root, 'logs'), VERIFY_ROLE: role, VERIFY_URI: uriOf(user, name), ...env }, stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  });
  handle.next = () => new Promise((resolve, reject) => { handle.once('message', resolve); handle.once('error', reject); });
  handle.done = new Promise(resolve => { handle.once('exit', (code, signal) => resolve(signal || code)); });
  return handle;
}

async function startApp(name) {
  const handle = forkRole('app', name, {}, 'app');
  const { port, cookie } = await handle.next();
  const call = async (method, pathname, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${pathname}`, { method, headers: { cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const payload = await response.json();
    return { status: response.status, code: payload.code, message: payload.message, data: payload.data };
  };
  return {
    call,
    cron: () => { const next = handle.next(); handle.send('cron'); return next; },
    stop: async () => { handle.kill('SIGKILL'); await handle.done; }
  };
}

const BUY = { symbol: 'SYN.TO', action: 'buy', quantity: 1, price: 2, date: '2025-03-01' };

/** 每一类写入入口，冻结期间都应得到 423（读取不受影响）。 */
async function assertAllWritersBlocked(app, db, label) {
  const before = await contents(db);
  const rebalances = await db.collection('rebalancerecords').find({}).toArray();
  const preview = await app.call('POST', `/source-accounts/${A[3]}/import/preview`, {});
  assert.notEqual(preview.code, 'LEDGER_WRITE_FROZEN', '预览只读，不拦截');
  const writes = [
    ['录入流水', 'POST', `/source-accounts/${A[3]}/transactions`, BUY],
    ['编辑流水', 'PUT', `/source-accounts/${A[0]}/transactions/${T(1)}`, { notes: 'x' }],
    ['删除流水', 'DELETE', `/source-accounts/${A[0]}/transactions/${T(1)}`],
    ['放弃暂存划转', 'DELETE', `/transactions/import/transfers/${LEG}`],
    ['新建账户', 'POST', '/source-accounts', { broker: 'questrade', alias: '新账户', accountNumber: '55667788' }],
    ['编辑账户', 'PATCH', `/source-accounts/${A[3]}`, { alias: '改名' }],
    ['删除账户', 'DELETE', `/source-accounts/${A[3]}`],
    ['转入组合', 'PUT', `/portfolios/${P[4]}/accounts/${A[3]}`, { fromPortfolioId: null }],
    ['新建组合', 'POST', '/portfolios', { name: '新组合', currency: 'CAD' }],
    ['编辑组合', 'PUT', `/portfolios/${P[4]}`, { name: '改名' }],
    ['再平衡设置', 'PUT', `/portfolios/${P[4]}/rebalance-settings`, { absoluteDeviation: 6, relativeDeviation: 10, timeInterval: 60, rebalanceSchedule: 'daily' }],
    ['删除组合', 'DELETE', `/portfolios/${P[4]}`],
    ['标记已调仓', 'POST', `/rebalance/${oid('f9')}/mark-adjusted`],
    ['手动提醒评估', 'POST', '/alerts/evaluate', {}]
  ];
  for (const [name, method, pathname, body] of writes) {
    const result = await app.call(method, pathname, body);
    assert.equal(result.code, 'LEDGER_WRITE_FROZEN', `${label}：${name} → ${result.status} ${result.code} ${result.message}`);
    assert.equal(result.status, 423);
  }
  assert.equal((await app.call('POST', '/transactions', BUY)).code, 'PORTFOLIO_WRITE_RETIRED', '旧组合入口');
  assert.deepEqual(await app.cron(), ['LEDGER_WRITE_FROZEN', 'LEDGER_WRITE_FROZEN'], '后台任务整轮跳过');
  assert.equal((await app.call('GET', '/source-accounts')).status, 200);
  assert.deepEqual(await contents(db), before, `${label}：账本未变`);
  assert.deepEqual(await db.collection('rebalancerecords').find({}).toArray(), rebalances);
  assert.equal(await db.collection('alertevents').countDocuments(), 0);
}

// ───────────────────────── 场景 ─────────────────────────

async function main() {
  const dbPath = path.join(root, 'db');
  fs.mkdirSync(dbPath);
  const port = await freePort();
  host = `127.0.0.1:${port}`;
  await startMongod(port, dbPath);
  const bootstrap = await MongoClient.connect(`mongodb://${host}/admin`, { serverSelectionTimeoutMS: 20000 });
  await bootstrap.db('admin').command({ createUser: 'root', pwd: PASSWORD, roles: ['root'] });
  await bootstrap.close();
  admin = await MongoClient.connect(uriOf('root', 'admin'));
  const anyDb = roles => roles.map(role => ({ role, db: 'admin' }));
  await admin.db('admin').command({ createUser: 'reader', pwd: PASSWORD, roles: anyDb(['readAnyDatabase']) });
  await admin.db('admin').command({ createUser: 'app', pwd: PASSWORD, roles: anyDb(['readWriteAnyDatabase']) });
  await admin.db('admin').command({ createUser: 'operator', pwd: PASSWORD, roles: anyDb(['readWriteAnyDatabase', 'dbAdminAnyDatabase']) });

  const main = await seed('main');
  const original = await contents(main);
  const { file, mapping } = audit('main');
  const version = mapping.mappingVersion;
  const apply = ['--mapping', file, '--mapping-version', version, '--out', '<out>', '--execute'];
  const freeze = ['--backup', 'synthetic-backup', '--execute'];
  let reference;
  let pendingAccount;

  await scenario('预演只读：报告快照、映射版本、数量与对应关系，目标库零写入（只读账号）', async () => {
    const hash = async () => JSON.stringify([(await main.command({ dbHash: 1 })).md5, await writeCounts(), (await main.listCollections().toArray()).map(item => item.name).sort()]);
    const before = await hash();
    const result = ok(migrate('main', 'plan', ['--mapping', file, '--out', '<out>'], { user: 'reader' }));
    assert.equal(await hash(), before);
    const { transactions } = result.read('correspondence.json');
    assert.equal(transactions.length, 12);
    assert.equal(new Set(transactions.map(item => item.transactionId)).size, 12);
    const report = fs.readFileSync(path.join(result.out, 'migration-report.md'), 'utf8');
    assert.ok(report.includes(version) && report.includes(mapping.snapshot.fingerprint) && report.includes('新建待补账户'));
    assert.ok(!report.includes('合成组合') && !report.includes(String(P[0])), '摘要报告不含名称与记录 id');
    ok(cli(MIGRATE, ['--mapping', file, '--out', '<out>'], 'main', { user: 'reader' }));
  });

  await scenario('执行须同时给出 --execute、显式连接串与相符的映射版本，且须先冻结', async () => {
    const before = await contents(main);
    assert.match(ok(migrate('main', 'apply', apply.slice(0, -1)), 1).text, /--execute/);
    assert.match(ok(migrate('main', 'apply', ['--mapping', file, '--mapping-version', 'v1-0000000000000000', '--out', '<out>', '--execute']), 1).text, /MAPPING_VERSION_MISMATCH/);
    const noUri = spawnSync(process.execPath, [MIGRATE, 'apply', ...apply.map(arg => (arg === '<out>' ? path.join(root, 'none') : arg))], { encoding: 'utf8', cwd: root, env: { ...process.env, MONGO_URI: uriOf('operator', 'main') } });
    assert.equal(noUri.status, 1);
    assert.match(noUri.stderr, /--uri/);
    assert.match(ok(migrate('main', 'apply', apply), 1).text, /LEDGER_OPEN/);
    assert.deepEqual(await contents(main), before);
  });

  let app = await startApp('main');
  await scenario('冻结后全部写入入口被拒绝；重启应用与强制重启 mongod 后仍然有效；旧进程的新增与修改由数据库拒绝', async () => {
    ok(migrate('main', 'freeze', freeze));
    await assertAllWritersBlocked(app, main, '冻结后');
    await app.stop();
    await stopMongod('SIGKILL');
    await startMongod(port, dbPath);
    // 强制终止后的恢复需要片刻：重试到就绪
    for (let attempt = 0; ; attempt += 1) {
      try {
        await admin.db('admin').command({ ping: 1 });
        break;
      } catch (error) {
        if (attempt >= 100) throw error;
        await new Promise(resolve => { setTimeout(resolve, 200); });
      }
    }
    app = await startApp('main');
    await assertAllWritersBlocked(app, main, '重启后');
    // 不认识边界文档的旧进程：直接以应用账号写库
    const legacy = await MongoClient.connect(uriOf('app', 'main'));
    for (const name of [...BUSINESS, 'rebalancerecords', 'alertevents']) {
      await assert.rejects(legacy.db('main').collection(name).insertOne({ portfolioId: P[0] }), { code: 121 }, name);
    }
    await assert.rejects(legacy.db('main').collection('transactions').updateOne({ _id: T(1) }, { $set: { notes: 'x' } }), { code: 121 });
    await legacy.close();
    ok(migrate('main', 'freeze', freeze), 0);
  });

  let verifiedTotal;
  await scenario('迁移：一个账户承接全部旧流水、无来源一并归入、合并账户、资料待补、空组合与历史保留', async () => {
    const result = ok(migrate('main', 'apply', apply));
    assert.deepEqual(result.read('verification.json').checks.filter(item => !item.ok), []);
    verifiedTotal = result.read('verification.json').familyTotals.find(item => item.currency === 'CNY 合计').amount;
    reference = await contents(main, { normalize: true });
    const accounts = await main.collection('sourceaccounts').find({}).toArray();
    assert.equal(accounts.length, 4, '4 个原账户 − 1 个被合并 + 1 个新建');
    const pending = accounts.find(doc => doc.temporaryName);
    pendingAccount = String(pending._id);
    const countOf = id => main.collection('transactions').countDocuments({ sourceAccountId: id });
    assert.deepEqual([await countOf(A[0]), await countOf(pending._id), await countOf(A[1])], [6, 2, 4]);
    assert.equal(await main.collection('transactions').countDocuments({ sourceAccountId: null }), 0);
    // 旧流水除归属外逐字不变
    const strip = docs => docs.map(({ sourceAccountId: _a, transfer, ...doc }) => ({ ...doc, transfer: transfer && { ...transfer, counterpartSourceAccountId: null } }));
    assert.deepEqual(strip(reference.transactions), strip(original.transactions));
    assert.deepEqual(reference.portfolios, original.portfolios);
    assert.deepEqual(reference.importbatches, original.importbatches);
    const [leg] = await main.collection('transferlegs').find({}).toArray();
    assert.deepEqual([leg.status, String(leg.sourceAccountId)], ['staged', pendingAccount]);
    const merged = accounts.find(doc => String(doc._id) === String(A[1]));
    assert.deepEqual([merged.accountKeyLast4, String(merged.portfolioId)], ['9003', String(P[2])]);
  });

  await scenario('迁移后应用按账户读数正确（手算预期），放行前仍不可写', async () => {
    // 手算：组合 1 = 10 − 3 − 2 = 5 股；组合 3 = 10 + 20 + 5 + 2 = 37 股；组合 2 = 5.125 股
    const quantityOf = async id => (await app.call('GET', `/portfolios/${id}/stats/positions`)).data.map(item => [item.symbol, item.quantity]);
    assert.deepEqual(await quantityOf(P[0]), [['SYN.TO', 5]]);
    assert.deepEqual(await quantityOf(P[2]), [['SYN.TO', 37]]);
    assert.deepEqual(await quantityOf(P[1]), [['VTX.US', 5.125]]);
    assert.deepEqual(await quantityOf(P[3]), []);
    // 持仓：42 股 × 4 加元 × 5 + 5.125 × 100 美元 × 7 = 4427.5
    // 现金：加元 −204.27（早期手工成交按份额 × 价格推算）× 5；美元 −348.91 × 7 → 合计 963.78
    const { totalCny } = (await app.call('GET', '/family/summary')).data;
    assert.equal(totalCny, 963.78);
    assert.equal(verifiedTotal, totalCny, '迁移核对的家庭总额与界面一致');
    const account = (await app.call('GET', `/source-accounts/${pendingAccount}`)).data;
    assert.equal(account.profileStatus, 'pending');
    assert.match(account.alias, /^券商账户 \d{4}$/);
    await assertAllWritersBlocked(app, main, '迁移后、放行前');
  });

  await scenario('核对通过才放行；放行后写入恢复、原有集合校验器恢复', async () => {
    ok(migrate('main', 'verify', ['--out', '<out>'], { user: 'reader' }));
    ok(migrate('main', 'release', ['--out', '<out>', '--execute']));
    assert.equal((await app.call('POST', `/source-accounts/${A[3]}/transactions`, BUY)).status, 201);
    const { validator, validationLevel } = await validatorOf(main, 'portfolios');
    assert.deepEqual([validator, validationLevel], [{ name: { $type: 'string' } }, 'moderate']);
    assert.deepEqual((await validatorOf(main, 'transactions')).validator ?? {}, {});
    assert.equal(migrate('main', 'status', [], { user: 'reader' }).text.includes('"state": "completed"'), true);
  });

  await scenario('用户补齐资料、改归属后，同一映射重跑不写入任何业务数据', async () => {
    assert.equal((await app.call('PATCH', `/source-accounts/${pendingAccount}`, { broker: 'other', alias: '用户确认的名称', accountNumber: '1122334455' })).status, 200);
    assert.equal((await app.call('PUT', `/portfolios/${P[4]}/accounts/${A[0]}`, { fromPortfolioId: String(P[0]) })).status, 200);
    const before = await contents(main);
    const result = ok(migrate('main', 'apply', apply));
    assert.match(result.text, /already_applied[\s\S]*写入业务记录 0 条/);
    assert.deepEqual(await contents(main), before);
    assert.match(ok(migrate('main', 'plan', ['--mapping', file, '--out', '<out>'], { user: 'reader' })).text, /already_applied/);
  });

  await scenario('放行后回退：默认拒绝并列出新改动；确认后只撤销迁移归属，新增、修改、删除都保留', async () => {
    assert.equal((await app.call('POST', `/source-accounts/${pendingAccount}/transactions`, { ...BUY, symbol: 'VTX.US' })).status, 201);
    assert.equal((await app.call('PUT', `/source-accounts/${A[0]}/transactions/${T(2)}`, { notes: '放行后改的备注' })).status, 200);
    assert.equal((await app.call('DELETE', `/source-accounts/${A[1]}/transactions/${T(8)}`)).status, 200);
    assert.match(ok(migrate('main', 'rollback', ['--out', '<out>', '--execute']), 1).text, /LEDGER_OPEN/);
    ok(migrate('main', 'freeze', freeze));
    const before = await contents(main);
    const preview = ok(migrate('main', 'rollback', ['--out', '<out>'], { user: 'reader' }), 2);
    assert.deepEqual(preview.read('newer-changes.json').map(item => `${item.kind}:${item.collection}`).sort(),
      ['added:transactions', 'added:transactions', 'modified:sourceaccounts', 'modified:sourceaccounts', 'modified:transactions', 'removed:transactions'].sort());
    assert.match(ok(migrate('main', 'rollback', ['--out', '<out>', '--execute']), 2).text, /NEWER_CHANGES/);
    assert.deepEqual(await contents(main), before, '拒绝时没有写入');

    ok(migrate('main', 'rollback', ['--out', '<out>', '--execute', '--keep-newer']));
    const after = await contents(main);
    const find = (list, id) => list.find(doc => doc._id.$oid === String(id));
    const originals = new Map(original.transactions.map(doc => [doc._id.$oid, doc]));
    const added = after.transactions.filter(doc => !originals.has(doc._id.$oid));
    assert.deepEqual(added, before.transactions.filter(doc => !originals.has(doc._id.$oid)), '新流水原样保留');
    assert.equal(added.length, 2);
    assert.equal(find(after.transactions, T(8)), undefined, '用户删除的流水不复活');
    const edited = find(after.transactions, T(2));
    assert.deepEqual([edited.notes, edited.sourceAccountId], ['放行后改的备注', undefined]);
    for (const n of [1, 3, 4, 5, 6, 7, 9, 10, 11, 12]) assert.deepEqual(find(after.transactions, T(n)), originals.get(String(T(n))), `流水 ${n} 恢复原样`);
    assert.equal(find(after.sourceaccounts, pendingAccount).alias, '用户确认的名称');
    assert.equal(find(after.sourceaccounts, A[0]).portfolioId.$oid, String(P[4]), '放行后改的归属保留');
    assert.deepEqual(find(after.sourceaccounts, A[2]), find(original.sourceaccounts, A[2]), '被合并的账户恢复');
    ok(migrate('main', 'release', ['--out', '<out>', '--execute']));
    assert.equal((await app.call('POST', `/source-accounts/${A[3]}/transactions`, BUY)).status, 201);
  });
  await app.stop();

  const frozen = async (name, change) => {
    const db = await seed(name, change);
    ok(migrate(name, 'freeze', freeze));
    return db;
  };
  /** 在第 n 次写入后杀死；写入次数不足 n 时进程正常结束，返回 false。 */
  const killAt = async (role, name, n) => {
    const outcome = await forkRole(role, name, { KILL_AT: String(n), MAPPING_FILE: file }).done;
    if (outcome === 0) return false;
    assert.equal(outcome, 'SIGKILL');
    return true;
  };

  let applyPoints = 0;
  await scenario('迁移在每一次写入之后被 SIGKILL：续跑结果与一次完成相同，冻结全程有效', async () => {
    const points = [];
    for (let n = 1; ; n += 1) {
      const db = await frozen('kill_apply');
      if (!await killAt('apply', 'kill_apply', n)) break;
      points.push(n);
      assert.equal((await boundaryOf(db)).state, 'frozen');
      await expireLease(db);
      assert.match(ok(migrate('kill_apply', 'release', ['--out', '<out>', '--execute']), 1).text, /MIGRATION_IN_PROGRESS/, '未完成不能放行');
      ok(migrate('kill_apply', 'apply', apply));
      assert.deepEqual(await contents(db, { normalize: true }), reference, `第 ${n} 次写入后中断`);
      assert.equal(await db.collection('ledgermigrations').countDocuments(), 1);
    }
    assert.ok(points.length >= 12, `中断点 ${points.length} 个`);
    applyPoints = points.length;
  });
  console.log(`      迁移中断点 ${applyPoints} 个`);

  await scenario('迁移中断后改为回退：恢复到与快照逐字相同，随后可重新迁移', async () => {
    for (const n of [1, 2, Math.ceil(applyPoints / 2), applyPoints]) {
      const db = await frozen('kill_back');
      assert.ok(await killAt('apply', 'kill_back', n));
      await expireLease(db);
      ok(migrate('kill_back', 'rollback', ['--out', '<out>', '--execute']));
      assert.deepEqual(await contents(db), original, `第 ${n} 次写入后回退`);
      ok(migrate('kill_back', 'apply', apply));
      assert.deepEqual(await contents(db, { normalize: true }), reference);
    }
  });

  await scenario('回退在每一次写入之后被 SIGKILL：续跑后恢复为原账本，放行后可再用', async () => {
    let n = 1;
    for (; ; n += 1) {
      const db = await frozen('kill_rollback');
      ok(migrate('kill_rollback', 'apply', apply));
      if (!await killAt('rollback', 'kill_rollback', n)) break;
      await expireLease(db);
      assert.match(ok(migrate('kill_rollback', 'apply', apply), 1).text, /MIGRATION_IN_PROGRESS/);
      ok(migrate('kill_rollback', 'rollback', ['--out', '<out>', '--execute']));
      assert.deepEqual(await contents(db), original, `第 ${n} 次撤销后中断`);
      ok(migrate('kill_rollback', 'release', ['--out', '<out>', '--execute']));
    }
    assert.ok(n > 10, `中断点 ${n - 1} 个`);
  });

  await scenario('快照与冻结之间的新增、修改、删除、暂存划转变化被定位，拒绝迁移；重新核验后可继续', async () => {
    const db = await seed('drift');
    const now = new Date();
    await db.collection('transactions').insertOne({ ...ledger().transactions[3], _id: T(90), createdAt: now, updatedAt: now });
    await db.collection('transactions').updateOne({ _id: T(6) }, { $set: { quantity: 11, updatedAt: now } });
    await db.collection('transactions').deleteOne({ _id: T(3) });
    await db.collection('transferlegs').updateOne({ _id: LEG }, { $set: { quantity: 2, updatedAt: now } });
    await db.collection('portfolios').updateOne({ _id: P[0] }, { $set: { name: '改名' } });
    ok(migrate('drift', 'freeze', freeze));
    const before = await contents(db);
    const result = ok(migrate('drift', 'apply', apply), 2);
    const located = result.read('details.json').drifts.map(item => `${item.kind}:${item.collection}:${item.ids.join()}`).sort();
    assert.deepEqual(located, [
      `added:transactions:${T(90)}`, `removed:transactions:${T(3)}`, `modified:transactions:${T(6)}`, `modified:transferlegs:${LEG}`, `modified:portfolios:${P[0]}`
    ].sort());
    assert.deepEqual(await contents(db), before);
    assert.equal(await db.collection('ledgermigrations').countDocuments(), 0);
    ok(migrate('drift', 'plan', ['--mapping', file, '--out', '<out>'], { user: 'reader' }), 2);
    const renewed = audit('drift');
    assert.notEqual(renewed.mapping.mappingVersion, version);
    ok(migrate('drift', 'apply', ['--mapping', renewed.file, '--mapping-version', renewed.mapping.mappingVersion, '--out', '<out>', '--execute']));
    ok(migrate('drift', 'release', ['--out', '<out>', '--execute']));
  });

  await scenario('有待处理事项的映射拒绝执行', async () => {
    const db = await seed('blocked', (data) => { data.transactions.push({ ...data.transactions[0], _id: T(91), status: 'pending' }); });
    const base = ['--out', '<out>', '--deployment', 'synthetic', '--data-version', 'synthetic', '--snapshot', 'throwaway', '--snapshot-at', SNAPSHOT_AT];
    const audited = cli(AUDIT, base, 'blocked', { user: 'reader' });
    const pending = path.join(audited.out, 'account-mapping.json');
    const result = ok(migrate('blocked', 'apply', ['--mapping', pending, '--mapping-version', audited.read('account-mapping.json').mappingVersion, '--out', '<out>', '--execute']), 2);
    assert.match(result.text, /MAPPING_BLOCKED/);
    assert.ok(result.read('details.json').blockers.length > 0);
    assert.match(ok(migrate('blocked', 'freeze', freeze), 2).text, /WRITERS_ACTIVE/);
    assert.equal((await boundaryOf(db)).state, 'open', '有未收尾的写入时不冻结');
  });

  await scenario('冻结等待在途写入结束；挂住的写入者使冻结失败并恢复开放', async () => {
    const db = await seed('drain');
    const migration = require('@portomind/shared/services/ledgerMigration');
    const target = await migration.openMigrationDatabase(uriOf('operator', 'drain'));
    try {
      const holder = forkRole('holder', 'drain', { ACCOUNT_ID: String(A[3]) }, 'app');
      assert.equal(await holder.next(), 'locked');
      const freezing = migration.freezeLedger({ db: target.db, backup: 'b' });
      const deadline = Date.now() + 5000;
      while ((await boundaryOf(db))?.state !== 'draining' && Date.now() < deadline) await new Promise(resolve => { setTimeout(resolve, 20); });
      const written = holder.next();
      holder.send('go');
      assert.equal(await written, 'written', '持锁的写入在收尾阶段完成');
      assert.equal((await freezing).state, 'frozen');
      assert.equal(await db.collection('transactions').countDocuments({ sourceAccountId: A[3] }), 1);
      await migration.releaseLedger({ db: target.db });

      const stuck = forkRole('holder', 'drain', { ACCOUNT_ID: String(A[3]) }, 'app');
      assert.equal(await stuck.next(), 'locked');
      await assert.rejects(migration.freezeLedger({ db: target.db, backup: 'b', drainMs: 500 }), { code: 'WRITERS_ACTIVE' });
      assert.equal((await boundaryOf(db)).state, 'open');
      stuck.kill('SIGKILL');
      await stuck.done;
    } finally {
      await target.close();
    }
  });

  await scenario('冻结中断在半途：重跑补齐，放行后恢复原有校验器', async () => {
    const db = await frozen('half');
    for (const name of ['portfolios', 'transactions']) await db.command({ collMod: name, validator: {} });
    await db.command({ collMod: 'portfolios', validator: { name: { $type: 'string' } }, validationLevel: 'moderate' });
    assert.match(ok(migrate('half', 'apply', apply), 1).text, /LEDGER_OPEN/, '拦截不完整时不迁移');
    ok(migrate('half', 'freeze', freeze));
    ok(migrate('half', 'apply', apply));
    ok(migrate('half', 'release', ['--out', '<out>', '--execute']));
    assert.deepEqual((await validatorOf(db, 'portfolios')).validator, { name: { $type: 'string' } });
  });

  await scenario('冻结期间旧进程删除了流水：核对失败、不放行；回退也先拒绝并提示该删除', async () => {
    const db = await frozen('tampered');
    ok(migrate('tampered', 'apply', apply));
    await db.collection('transactions').deleteOne({ _id: T(5) });
    const refused = ok(migrate('tampered', 'release', ['--out', '<out>', '--execute']), 2);
    assert.match(refused.text, /RECONCILE_FAILED/);
    assert.ok(refused.read('verification.json').checks.some(item => item.code === 'TRANSACTION_COVERAGE' && !item.ok && item.differences[0].id === String(T(5))));
    assert.equal((await boundaryOf(db)).state, 'frozen');
    assert.match(ok(migrate('tampered', 'rollback', ['--out', '<out>', '--execute']), 2).text, /NEWER_CHANGES/);
  });

  const release = ['--out', '<out>', '--execute'];
  /** 旧进程绕过拦截删除后：放行须拒绝并指出记录；操作者明确接受缺失才放行。 */
  const assertDeletionBlocksRelease = async (name, db, collection, _id) => {
    await db.collection(collection).deleteOne({ _id });
    const refused = ok(migrate(name, 'release', release), 2);
    assert.match(refused.text, /FROZEN_DATA_MISSING/);
    assert.deepEqual(refused.read('details.json').error.details, [{ collection, ids: [String(_id)] }]);
    assert.equal((await boundaryOf(db)).state, 'frozen');
    ok(migrate(name, 'release', [...release, '--accept-missing']));
    assert.equal((await boundaryOf(db)).state, 'open');
  };

  await scenario('任何状态放行前都核对冻结后的删除：未迁移、已回退、放行后重新冻结', async () => {
    await assertDeletionBlocksRelease('unmigrated', await frozen('unmigrated'), 'transactions', T(5));

    const rolled = await frozen('rolled');
    ok(migrate('rolled', 'apply', apply));
    ok(migrate('rolled', 'rollback', ['--out', '<out>', '--execute']));
    await assertDeletionBlocksRelease('rolled', rolled, 'rebalancerecords', oid('f9'));

    const completed = await frozen('completed');
    ok(migrate('completed', 'apply', apply));
    ok(migrate('completed', 'release', release));
    ok(migrate('completed', 'freeze', freeze));
    await assertDeletionBlocksRelease('completed', completed, 'transactions', T(5));
  });

  await scenario('冻结中断在复核之前：重跑仍检查在途写入', async () => {
    const db = await frozen('unchecked');
    // 模拟：两层拦截已就位、进程在复核在途写入之前被终止
    await db.collection('ledgerwriteboundaries').updateOne({ _id: 'ledger' }, { $unset: { sealedAt: '' } });
    await db.collection('ledgerwriteboundaries').deleteMany({ _id: /^seal:/ });
    await db.collection('transactions').insertOne({ _id: T(92), status: 'pending' }, { bypassDocumentValidation: true });
    assert.match(ok(migrate('unchecked', 'freeze', freeze), 2).text, /WRITERS_ACTIVE/);
    assert.equal((await boundaryOf(db)).state, 'open');
  });

  await scenario('迁移中断期间有记录被改动：续跑停止并指出记录，不覆盖', async () => {
    const db = await frozen('foreign');
    assert.ok(await killAt('apply', 'foreign', 4));
    await expireLease(db);
    await db.collection('transactions').updateOne({ _id: T(8) }, { $set: { notes: '外来改动' } }, { bypassDocumentValidation: true });
    const result = ok(migrate('foreign', 'apply', apply), 1);
    assert.match(result.text, /FOREIGN_CHANGE/);
    assert.deepEqual(result.read('details.json').error.details, [{ collection: 'transactions', ids: [String(T(8))] }]);
    assert.equal((await db.collection('transactions').findOne({ _id: T(8) })).notes, '外来改动');
  });

  await scenario('备份恢复：迁移中断后删除整库再 mongorestore，得到开放且逐字相同的原账本', async () => {
    const db = await seed('restore');
    const dump = path.join(root, 'dump');
    const tool = (name, args) => {
      const result = spawnSync(name, args, { encoding: 'utf8' });
      assert.equal(result.status, 0, result.error?.message || result.stderr);
    };
    tool('mongodump', [`--uri=${uriOf('root', 'restore')}`, `--out=${dump}`]);
    ok(migrate('restore', 'freeze', freeze));
    assert.ok(await killAt('apply', 'restore', 6));
    await db.dropDatabase();
    tool('mongorestore', [`--uri=${uriOf('root', 'restore')}`, path.join(dump, 'restore')]);
    assert.deepEqual(await contents(db), original);
    assert.equal(await boundaryOf(db), null);
    assert.equal(await db.collection('ledgermigrations').countDocuments(), 0);
  });

  await scenario('被杀掉后直接重跑同一命令：等上一进程的租约到期后自行续跑（真实等待约 1 分钟）', async () => {
    const db = await frozen('lease');
    assert.ok(await killAt('apply', 'lease', 5));
    const started = Date.now();
    ok(migrate('lease', 'apply', apply));
    assert.ok(Date.now() - started > 30_000, '确实等待了租约');
    assert.deepEqual(await contents(db, { normalize: true }), reference);
  });
}

if (process.env.VERIFY_ROLE) {
  child(process.env.VERIFY_ROLE).catch(error => { console.error(error); process.exit(1); });
} else {
  main().catch(error => {
    failed += 1;
    console.error(`验证异常：${error.stack}`);
  }).finally(async () => {
    await admin?.close();
    if (mongod) await stopMongod();
    fs.rmSync(root, { recursive: true, force: true });
    console.log(failed ? `${failed} 项失败` : '全部通过');
    process.exitCode = failed ? 1 : 0;
  });
}
