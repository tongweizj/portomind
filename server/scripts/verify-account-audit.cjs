#!/usr/bin/env node
// 存量核验命令的端到端验证（#116）：自启一次性 mongod（系统临时目录、随机端口、启用鉴权），写入合成数据，
// 以仅有 read 角色的账号运行真实命令，核对产出并证明目标库没有任何写入。结束后删除实例与数据。
// 不读取 .env，不连接任何已有数据库。需要本机可执行 mongod（或以 MONGOD_BIN 指定）。
//
// 用法：node server/scripts/verify-account-audit.cjs
// 退出码：0 = 全部 PASS；1 = 有 FAIL 或异常。

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const mongoose = require('mongoose');
const { parseAccountMapping } = require('@portomind/shared/services/accountAudit/mappingSchema');

const { MongoClient, ObjectId } = mongoose.mongo;
const SCRIPT = path.join(__dirname, 'audit-brokerage-accounts.cjs');
const DATABASE = 'account_audit_synthetic';
const PASSWORD = 'synthetic-only';

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer().once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

async function seed(db) {
  const [p1, p2, p3, p4, p5] = Array.from({ length: 5 }, () => new ObjectId());
  const [a1, a2, a3] = Array.from({ length: 3 }, () => new ObjectId());
  const batch = new ObjectId();
  const tx = (portfolioId, sourceAccountId, day, extra = {}) => ({
    portfolioId, ...(sourceAccountId ? { sourceAccountId } : {}), action: 'buy', symbol: 'SYN.TO', assetType: 'stock', market: 'CA', currency: 'CAD', quantity: 1, price: 1, fee: 0, date: new Date(Date.UTC(2025, 0, day)), ...extra
  });
  await db.collection('portfolios').insertMany([p1, p2, p3, p4, p5].map((_id, index) => ({ _id, name: `合成组合 ${index + 1}`, currency: 'CAD' })));
  await db.collection('sourceaccounts').insertMany([a1, a2, a3].map((_id, index) => ({
    _id, broker: 'questrade', alias: `合成账户 ${index + 1}`, accountKeyHash: String(index).repeat(64), accountKeyLast4: `000${index}`, portfolioIds: []
  })));
  await db.collection('transactions').insertMany([
    tx(p1, a1, 1), tx(p1, null, 2), // 正常：有来源 + 无来源
    tx(p2, null, 3), // 正常：全无来源
    tx(p3, a2, 4), tx(p4, a2, 5), tx(p4, null, 6), // 例外：共享来源账户
    tx(p1, a1, 7, { action: 'transfer_out', pairGroupId: 'g', source: { importBatchId: batch } }), // 残缺配对
    tx(p1, a1, 8, { status: 'pending', source: { importBatchId: batch } }) // 未入账残留
  ]);
  await db.collection('importbatches').insertOne({ _id: batch, portfolioId: p1, sourceAccountId: a1, status: 'committing' });
  await db.collection('transferlegs').insertOne({ portfolioId: p1, sourceAccountId: a1, direction: 'out', symbol: 'SYN.TO', status: 'staged' });
  return { a2: String(a2), p3: String(p3) };
}

/** 目标库内容摘要 + 集合与索引清单 + 实例级写操作计数。 */
async function fingerprint(client) {
  const db = client.db(DATABASE);
  const { md5, collections } = await db.command({ dbHash: 1 });
  const names = (await db.listCollections().toArray()).map(item => item.name).sort();
  const indexes = await Promise.all(names.map(name => db.collection(name).indexes()));
  const { insert, update, delete: remove } = (await client.db('admin').command({ serverStatus: 1 })).opcounters;
  return JSON.stringify({ md5, collections, names, indexes, writes: [insert, update, remove].map(Number) });
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-account-audit-'));
  const dbPath = path.join(root, 'db');
  fs.mkdirSync(dbPath);
  const port = await freePort();
  const mongod = spawn(process.env.MONGOD_BIN || 'mongod', ['--dbpath', dbPath, '--port', String(port), '--bind_ip', '127.0.0.1', '--auth'], { stdio: 'ignore' });
  const exited = new Promise(resolve => { mongod.once('exit', resolve); mongod.once('error', resolve); });
  const host = `127.0.0.1:${port}`;
  let admin;
  try {
    const bootstrap = await MongoClient.connect(`mongodb://${host}/admin`, { serverSelectionTimeoutMS: 20000 });
    await bootstrap.db('admin').command({ createUser: 'root', pwd: PASSWORD, roles: ['root'] });
    await bootstrap.close();
    admin = await MongoClient.connect(`mongodb://root:${PASSWORD}@${host}/admin`);
    const db = admin.db(DATABASE);
    await db.command({ createUser: 'auditor', pwd: PASSWORD, roles: [{ role: 'read', db: DATABASE }] });
    const ids = await seed(db);

    const uriFile = path.join(root, 'uri');
    fs.writeFileSync(uriFile, `mongodb://auditor:${PASSWORD}@${host}/${DATABASE}\n`, { mode: 0o600 });
    const run = (name, extra = []) => spawnSync(process.execPath, [
      SCRIPT, '--uri-file', uriFile, '--out', path.join(root, name), '--deployment', 'synthetic', '--data-version', 'synthetic', '--snapshot', 'throwaway', '--snapshot-at', '2025-02-01T00:00:00Z', ...extra
    ], { encoding: 'utf8' });
    const read = (name, file) => JSON.parse(fs.readFileSync(path.join(root, name, file), 'utf8'));

    const before = await fingerprint(admin);
    const first = run('run-1');
    console.log(first.stdout.trim());
    check('首次核验完成并提示有待处理事项', first.status === 2, first.stderr.trim());
    const mapping = parseAccountMapping(read('run-1', 'account-mapping.json'));
    check('7 笔已入账流水 = 映射 4 + 例外 3', [mapping.coverage.committedCount, mapping.coverage.mappedCount, mapping.coverage.exceptionCount].join() === '7,4,3');
    check('共享来源账户成为例外', mapping.exceptions.length === 1 && mapping.exceptions[0].reasons[0].code === 'SHARED_SOURCE_ACCOUNT');

    const decisions = read('run-1', 'decisions.template.json');
    Object.assign(decisions, { confirmedBy: 'synthetic-owner', confirmedAt: '2025-02-02T00:00:00Z' });
    decisions.exceptions[0].accounts = [{
      key: 'one', action: 'reuse', sourceAccountId: ids.a2, targetPortfolioId: ids.p3, scopes: decisions.exceptions[0].context.scopes.map(({ scopeId }) => ({ scopeId }))
    }];
    decisions.findings.forEach(item => { item.action = 'accept'; });
    const decisionsFile = path.join(root, 'decisions.json');
    fs.writeFileSync(decisionsFile, JSON.stringify(decisions), { mode: 0o600 });
    const second = run('run-2', ['--decisions', decisionsFile]);
    const confirmed = parseAccountMapping(read('run-2', 'account-mapping.json'));
    check('落实决议后例外清零，仅剩未收尾的导入', second.status === 2 && confirmed.exceptions.length === 0 && confirmed.coverage.mappedCount === 7
      && confirmed.findings.every(item => item.status !== 'needs_confirmation'), second.stderr.trim());
    run('run-3', ['--decisions', decisionsFile]);
    check('同一快照与决议重跑得到相同映射版本', read('run-3', 'account-mapping.json').mappingVersion === confirmed.mappingVersion);

    check('目标库零写入：内容摘要、集合、索引与写操作计数均未变化', await fingerprint(admin) === before);
    await db.collection('transactions').updateOne({}, { $set: { notes: '对照' } });
    check('对照：同一核对方法能发现一次写入', await fingerprint(admin) !== before);
  } finally {
    await admin?.close();
    mongod.kill('SIGTERM');
    await exited;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => {
  failed += 1;
  console.error(`验证异常：${error.message}`);
}).finally(() => { process.exitCode = failed ? 1 : 0; });
