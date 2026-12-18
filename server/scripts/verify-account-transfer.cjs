#!/usr/bin/env node
// server/scripts/verify-account-transfer.cjs
//
// TASK-121：在真实 MongoDB 上验证账户划转与成对删除「不留单边、不重复」（集成测试用内存替身，证明不了这些）：
// 同一请求并发与跨进程重试、对向划转与并发卖出、进程在各写库阶段被 SIGKILL 后重试、多文档语句只执行了一半，
// 以及（给出 VERIFY_MONGOD 时）写入途中 mongod 被 SIGKILL 再重启。
//
// 不读取任何 .env：必须显式给出一次性实例的地址；数据写入随机命名的临时库，结束即删除。全部为合成数据。
// 运行：VERIFY_MONGO_URI=mongodb://127.0.0.1:27121 [VERIFY_MONGOD=/usr/bin/mongod] node server/scripts/verify-account-transfer.cjs
// VERIFY_MONGOD：脚本用它在系统临时目录另起一个自己的实例（端口 VERIFY_MONGOD_PORT，默认 27129），不会动 VERIFY_MONGO_URI 那个。

const assert = require('node:assert/strict');
const { fork, spawn: spawnProcess } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
mongoose.set('strictQuery', true);

const Asset = require('@portomind/shared/models/asset');
const ImportBatch = require('@portomind/shared/models/importBatch');
const LedgerLock = require('@portomind/shared/models/ledgerLock');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');
const TransferLeg = require('@portomind/shared/models/transferLeg');
const transactions = require('@portomind/shared/services/transaction.service');
const { previewAccountTransfer, createAccountTransfer } = require('@portomind/shared/services/transaction/accountTransfer');
const { readAccountLedgers, replayAccount } = require('@portomind/shared/services/transaction/accountLedger');

const SYMBOL = 'SYNA.US';
const BUY = { symbol: SYMBOL, action: 'buy', quantity: 10, price: 100, date: '2026-01-05' };
const RETRYABLE = ['ACCOUNT_LEDGER_BUSY', 'IMPORT_IN_PROGRESS'];
const pause = ms => new Promise(resolve => { setTimeout(resolve, ms); });
const codeOf = item => (item.status === 'fulfilled' ? 'ok' : item.reason.code || String(item.reason));
const settle = async runs => (await Promise.allSettled(runs)).map(item => ({ ...item, code: codeOf(item) }));
const count = (results, code) => results.filter(item => item.code === code).length;

let serial = 0;
async function newAccount(quantity = 10) {
  serial += 1;
  const id = String((await SourceAccount.create({ alias: `合成账户 ${serial}` }))._id);
  if (quantity) await transactions.createAccountTransaction(id, { ...BUY, quantity });
  return id;
}
const newPair = async () => [await newAccount(), await newAccount(0)];

/** 预览后可直接确认、也可原样重试的请求。 */
async function prepared(from, to, quantity = 4) {
  serial += 1;
  const input = { counterpartAccountId: to, symbol: SYMBOL, quantity, date: '2026-03-02' };
  return { ...input, requestId: `verify-${process.pid}-${serial}`, previewToken: (await previewAccountTransfer(from, input)).previewToken };
}

const visibleLegs = ids => Transaction.find({ sourceAccountId: { $in: ids }, action: /^transfer_/, status: { $ne: 'pending' } }).lean();

/** 两个账户的账本都可重放，划转两端成对且互指，且恰好 pairs 对。 */
async function assertPairs(ids, pairs, label) {
  const legs = await visibleLegs(ids);
  const groups = new Map();
  for (const leg of legs) groups.set(leg.pairGroupId, [...(groups.get(leg.pairGroupId) || []), leg]);
  for (const group of groups.values()) {
    assert.deepEqual(group.map(leg => leg.action).sort(), ['transfer_in', 'transfer_out'], `${label}：有单边`);
    assert.equal(String(group[0].transfer.counterpartSourceAccountId), String(group[1].sourceAccountId));
  }
  assert.equal(groups.size, pairs, `${label}：应有 ${pairs} 对，实为 ${groups.size}`);
  const ledgers = await readAccountLedgers(ids);
  for (const id of ids) assert.deepEqual(replayAccount(ledgers.get(id)).issues, [], label);
}

async function quantityOf(id) {
  return replayAccount((await readAccountLedgers([id])).get(id)).positions[0]?.quantity ?? 0;
}

async function assertNothingLeft() {
  assert.equal(await Transaction.countDocuments({ status: 'pending' }), 0, '无 pending 残留');
  assert.equal(await ImportBatch.countDocuments({ status: 'committing' }), 0, '无未结束批次');
  assert.equal(await LedgerLock.countDocuments({}), 0, '全部锁已释放');
}

/** 崩溃后的租约自然过期需要 1 分钟；直接把到期时间拨到过去，其余行为不变。 */
const expireLeases = () => LedgerLock.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1) } });

// ── 子进程 ──

const die = () => { process.kill(process.pid, 'SIGKILL'); return new Promise(() => {}); };

function wrap(Model, method, when, moment) {
  const original = Model[method].bind(Model);
  Model[method] = async (...args) => {
    if (!when(...args)) return original(...args);
    if (moment === 'before') return die();
    await original(...args);
    return die();
  };
}

/** 多文档语句只影响了第一条就中断：等同 mongod 在语句执行途中崩溃。 */
function halve(method, single) {
  const one = Transaction[single].bind(Transaction);
  Transaction[method] = async (filter, update) => {
    await (update ? one(filter, update) : one(filter));
    return die();
  };
}

const isCommitted = (filter, update) => update.$set?.status === 'committed';
const CRASH_POINTS = {
  transfer: {
    'before-journal': [() => wrap(ImportBatch, 'create', () => true, 'before'), false],
    'journal-written': [() => wrap(ImportBatch, 'create', () => true, 'after'), false],
    'one-leg-written': [() => {
      const insert = Transaction.insertMany.bind(Transaction);
      Transaction.insertMany = async (docs) => { await insert(docs.slice(0, 1)); return die(); };
    }, false],
    'both-legs-written': [() => wrap(Transaction, 'insertMany', () => true, 'after'), false],
    'before-flip': [() => wrap(Transaction, 'updateMany', () => true, 'before'), false],
    'one-leg-flipped': [() => halve('updateMany', 'updateOne'), true],
    'flipped-phase-missing': [() => wrap(Transaction, 'updateMany', () => true, 'after'), true],
    'phase-written': [() => wrap(ImportBatch, 'updateOne', (filter, update) => update.$set?.phase === 'flipped', 'after'), true],
    'before-finish': [() => wrap(ImportBatch, 'updateOne', isCommitted, 'before'), true],
    'finished-lock-held': [() => wrap(ImportBatch, 'updateOne', isCommitted, 'after'), true]
  },
  remove: {
    'before-journal': [() => wrap(ImportBatch, 'create', () => true, 'before')],
    'journal-written': [() => wrap(ImportBatch, 'create', () => true, 'after')],
    'one-leg-deleted': [() => halve('deleteMany', 'deleteOne')],
    'both-legs-deleted': [() => wrap(Transaction, 'deleteMany', () => true, 'after')],
    'finished-lock-held': [() => wrap(ImportBatch, 'updateOne', isCommitted, 'after')]
  }
};

const OPERATIONS = {
  transfer: ({ from, request }) => createAccountTransfer(from, request),
  remove: ({ accountId, id }) => transactions.deleteAccountTransaction(accountId, id)
};

async function child() {
  await mongoose.connect(process.env.VERIFY_MONGO_URI, { dbName: process.env.VERIFY_DB });
  const { operation, args, crash } = JSON.parse(process.env.VERIFY_JOB);
  if (crash) CRASH_POINTS[operation][crash][0]();
  process.send('ready');
  await new Promise(resolve => { process.once('message', resolve); });
  const [{ code }] = await settle([OPERATIONS[operation](args)]);
  process.send(code, () => process.exit(0));
}

async function spawn(job) {
  const handle = fork(__filename, [], {
    env: { ...process.env, VERIFY_ROLE: 'child', VERIFY_DB: mongoose.connection.db.databaseName, VERIFY_JOB: JSON.stringify(job) }
  });
  const message = () => new Promise((resolve, reject) => {
    handle.once('message', resolve);
    handle.once('error', reject);
  });
  const exited = new Promise(resolve => { handle.once('exit', (code, signal) => resolve(signal)); });
  assert.equal(await message(), 'ready');
  return { go: () => { const result = message(); handle.send('go'); return result; }, exited };
}

async function crashed(job) {
  const worker = await spawn(job);
  worker.go().catch(() => {});
  assert.equal(await worker.exited, 'SIGKILL', JSON.stringify(job));
}

// ── 场景 ──

async function concurrentConfirm() {
  for (let round = 0; round < 10; round += 1) {
    const [from, to] = await newPair();
    const request = await prepared(from, to);
    const other = await prepared(from, to);
    // 同一请求重复 6 次，另一窗口基于同一账本的不同请求 2 次
    const results = await settle([request, request, request, other, request, request, other, request].map(item => createAccountTransfer(from, item)));
    assert.ok(results.every(item => ['ok', 'PREVIEW_STALE'].includes(item.code)), results.map(item => item.code).join());
    const ids = new Set(results.filter(item => item.code === 'ok').map(item => item.value.id));
    assert.equal(ids.size, 1, '所有成功响应指向同一次入账');
    assert.equal(results.filter(item => item.value?.replayed === false).length, 1);
    await assertPairs([from, to], 1, '并发确认');
    assert.deepEqual([await quantityOf(from), await quantityOf(to)], [6, 4]);
  }
  await assertNothingLeft();
  console.log('PASS 同一请求 6 个并发确认 + 另一窗口 2 个：恰好一对，重复请求返回首次结果（10 轮）');
}

async function crossProcessRetry() {
  for (let round = 0; round < 3; round += 1) {
    const [from, to] = await newPair();
    const request = await prepared(from, to);
    const workers = await Promise.all(Array.from({ length: 4 }, () => spawn({ operation: 'transfer', args: { from, request } })));
    const codes = await Promise.all(workers.map(worker => worker.go()));
    assert.deepEqual(codes, ['ok', 'ok', 'ok', 'ok']);
    await assertPairs([from, to], 1, '跨进程');
  }
  await assertNothingLeft();
  console.log('PASS 4 个进程同时提交同一请求：全部成功且只有一对（3 轮）');
}

async function opposing() {
  for (let round = 0; round < 15; round += 1) {
    const [left, right] = [await newAccount(), await newAccount()];
    const results = await settle([
      createAccountTransfer(left, await prepared(left, right, 8)),
      createAccountTransfer(right, await prepared(right, left, 8)),
      transactions.createAccountTransaction(left, { ...BUY, action: 'sell', quantity: 8, date: '2026-03-02' })
    ]);
    const [, , sold] = results;
    const transfers = count(results.slice(0, 2), 'ok');
    assert.ok(results.every(item => ['ok', 'PREVIEW_STALE', 'TRANSFER_INSUFFICIENT_POSITION', 'INSUFFICIENT_POSITION'].includes(item.code)), results.map(item => item.code).join());
    await assertPairs([left, right], transfers, '对向划转');
    assert.equal(await quantityOf(left) + await quantityOf(right), 20 - (sold.code === 'ok' ? 8 : 0), '份额守恒');
  }
  await assertNothingLeft();
  console.log('PASS 两账户对向划转并与卖出争抢同一份持仓 15 轮：无死锁、无超卖、份额守恒');
}

async function crashDuringTransfer(point) {
  const flipped = CRASH_POINTS.transfer[point][1];
  const [from, to] = await newPair();
  const request = await prepared(from, to);
  await crashed({ operation: 'transfer', args: { from, request }, crash: point });
  // 租约到期前两个账户都不能写入，重试也只得到「占用」
  const busy = await settle([createAccountTransfer(from, request), transactions.createAccountTransaction(to, BUY)]);
  assert.ok(busy.every(item => RETRYABLE.includes(item.code)), busy.map(item => item.code).join());
  await expireLeases();
  // 3 个重试与对方账户的手工写入同时接管
  const results = await settle([
    createAccountTransfer(from, request), transactions.createAccountTransaction(to, { ...BUY, quantity: 1 }),
    createAccountTransfer(from, request), createAccountTransfer(from, request)
  ]);
  assert.ok(results.every(item => item.code === 'ok' || RETRYABLE.includes(item.code)), `${point}: ${results.map(item => item.code).join()}`);
  const final = await createAccountTransfer(from, request);
  assert.equal(final.replayed, true);
  const fresh = results.filter(item => item.value?.replayed === false).length;
  assert.equal(fresh, flipped ? 0 : 1, `${point}：${flipped ? '应补完首次入账' : '应回滚后由重试入账'}`);
  await assertPairs([from, to], 1, point);
  assert.equal(await quantityOf(from), 6);
  await assertNothingLeft();
  console.log(`PASS 划转在「${point}」崩溃：${flipped ? '向前补完' : '回滚后重试入账'}，恰好一对`);
}

async function crashDuringDelete(point, retryFrom) {
  const [from, to] = await newPair();
  const { transactions: [out, inn] } = await createAccountTransfer(from, await prepared(from, to));
  const target = retryFrom === 'sender' ? { accountId: from, id: String(out._id) } : { accountId: to, id: String(inn._id) };
  await crashed({ operation: 'remove', args: { accountId: from, id: String(out._id) }, crash: point });
  await expireLeases();
  const results = await settle([OPERATIONS.remove(target), OPERATIONS.remove(target)]);
  assert.ok(results.every(item => item.code === 'ok' || RETRYABLE.includes(item.code)), `${point}: ${results.map(item => item.code).join()}`);
  assert.deepEqual((await OPERATIONS.remove(target)).deletedIds.sort(), [String(out._id), String(inn._id)].sort());
  await assertPairs([from, to], 0, point);
  assert.equal(await quantityOf(from), 10);
  await assertNothingLeft();
}

async function crashDuringDeletes() {
  for (const point of Object.keys(CRASH_POINTS.remove)) {
    for (const side of ['sender', 'receiver']) await crashDuringDelete(point, side);
    console.log(`PASS 成对删除在「${point}」崩溃：从转出或转入账户重试都删完两端`);
  }
  // 不重试，只由对方账户的无关写入触发恢复
  const [from, to] = await newPair();
  const { transactions: [out] } = await createAccountTransfer(from, await prepared(from, to));
  await crashed({ operation: 'remove', args: { accountId: from, id: String(out._id) }, crash: 'one-leg-deleted' });
  assert.equal((await visibleLegs([from, to])).length, 1, '崩溃现场确有单边');
  await expireLeases();
  await transactions.createAccountTransaction(to, BUY);
  await assertPairs([from, to], 0, '无关写入');
  await expireLeases();
  await transactions.createAccountTransaction(from, BUY);
  await assertNothingLeft();
  console.log('PASS 成对删除崩溃后不重试：任一账户的下一次写入先补完删除');
}

// ── mongod 崩溃 ──

async function startMongod(dbPath, port) {
  const handle = spawnProcess(process.env.VERIFY_MONGOD, ['--dbpath', dbPath, '--port', String(port), '--bind_ip', '127.0.0.1'], { stdio: 'ignore' });
  const exited = new Promise(resolve => { handle.once('exit', resolve); });
  return { kill: async () => { handle.kill('SIGKILL'); await exited; } };
}

/** 重启后连接池里可能还有断开的连接：只重试脚本自己的幂等步骤，被验证的服务调用一律不重试。 */
async function reconnected(step) {
  for (let attempt = 1; ; attempt += 1) {
    try { return await step(); } catch (error) {
      // 驱动 7 可能把已断开连接上的套接字错误原样抛出（code=EPIPE），不带 Mongo* 名称
      const dropped = /^Mongo(Network|ServerSelection|PoolCleared)/.test(error.name) || ['EPIPE', 'ECONNRESET'].includes(error.code);
      if (!dropped || attempt === 20) throw error;
      await pause(100);
    }
  }
}

async function databaseCrash() {
  const port = Number(process.env.VERIFY_MONGOD_PORT || 27129);
  assert.notEqual(port, 27017);
  const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'portomind-transfer-mongod-'));
  let mongod = await startMongod(dbPath, port);
  try {
    await mongoose.connect(`mongodb://127.0.0.1:${port}`, { dbName: 'transfer_crash', serverSelectionTimeoutMS: 20_000 });
    await prepareDatabase();
    const rounds = 24;
    const tally = { replayed: 0, retried: 0, deleted: 0, interrupted: 0 };
    for (let round = 0; round < rounds; round += 1) {
      const jobs = [];
      for (let index = 0; index < 12; index += 1) {
        const [from, to] = await newPair();
        const request = await prepared(from, to);
        const job = { from, to, request, remove: null };
        if (index % 2) job.remove = String((await createAccountTransfer(from, request)).transactions[0]._id);
        jobs.push(job);
      }
      // mongod 默认约 100ms 才把日志刷盘，已应答的写入也可能整笔丢失；先落盘，使崩溃只影响下面的写入
      await mongoose.connection.db.admin().command({ fsync: 1 });
      const running = settle(jobs.map(job => (job.remove
        ? transactions.deleteAccountTransaction(job.from, job.remove)
        : createAccountTransfer(job.from, job.request))));
      await pause(2 + (round % 8) * 12);
      await mongod.kill();
      mongod = await startMongod(dbPath, port);
      tally.interrupted += (await running).filter(item => item.code !== 'ok').length;
      await reconnected(expireLeases);
      for (const { from, to, request, remove } of jobs) {
        if (remove) {
          await transactions.deleteAccountTransaction(from, remove);
          tally.deleted += 1;
        } else {
          const { replayed } = await createAccountTransfer(from, request);
          tally[replayed ? 'replayed' : 'retried'] += 1;
        }
        await assertPairs([from, to], remove ? 0 : 1, 'mongod 崩溃');
      }
      // 每个账户再写一次，收尾对端遗留的过期锁
      for (const { from, to } of jobs) for (const id of [from, to]) await transactions.createAccountTransaction(id, { ...BUY, quantity: 1 });
      await assertNothingLeft();
    }
    assert.ok(tally.interrupted > 0, '崩溃须确实打断了写入');
    console.log(`PASS 写入途中 mongod 被 SIGKILL 并重启 ${rounds} 轮：重试后每笔划转恰好一对、每笔删除两端皆无 ${JSON.stringify(tally)}`);
  } finally {
    await mongoose.disconnect().catch(() => {});
    await mongod.kill();
    fs.rmSync(dbPath, { recursive: true, force: true });
  }
}

async function prepareDatabase() {
  await Promise.all([ImportBatch, SourceAccount, Transaction, TransferLeg].map(Model => Model.init()));
  await Asset.create({ symbol: SYMBOL, name: '合成标的', type: 'etf', market: 'US', currency: 'USD', active: true });
}

async function main() {
  if (!process.env.VERIFY_MONGO_URI) throw new Error('VERIFY_MONGO_URI is required（一次性实例，勿指向业务库）');
  await mongoose.connect(process.env.VERIFY_MONGO_URI, { dbName: `portomind_transfer_verify_${process.pid}_${Date.now()}` });
  try {
    await prepareDatabase();
    await concurrentConfirm();
    await crossProcessRetry();
    await opposing();
    for (const point of Object.keys(CRASH_POINTS.transfer)) await crashDuringTransfer(point);
    await crashDuringDeletes();
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
  if (process.env.VERIFY_MONGOD) await databaseCrash();
  else console.log('SKIP mongod 崩溃：未给出 VERIFY_MONGOD');
}

(process.env.VERIFY_ROLE ? child() : main()).catch((error) => {
  console.error('FAIL', error);
  process.exit(1);
});
