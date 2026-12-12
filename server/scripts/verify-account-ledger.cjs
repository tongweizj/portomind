#!/usr/bin/env node
// server/scripts/verify-account-ledger.cjs
//
// TASK-118：在真实 MongoDB 上验证账户账本的互斥（集成测试用内存替身，证明不了锁的原子性）：
// 并发超卖、写入与删除账户并发、对向划转删除、跨进程互斥、持有者被 SIGKILL 后的接管，以及导入与手工写入并发。
//
// 不读取任何 .env：必须显式给出一次性实例的地址；数据写入随机命名的临时库，结束即删除。
// 运行：VERIFY_MONGO_URI=mongodb://127.0.0.1:27118 node server/scripts/verify-account-ledger.cjs

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const mongoose = require('mongoose');
mongoose.set('strictQuery', true);

const Asset = require('@portomind/shared/models/asset');
const ImportBatch = require('@portomind/shared/models/importBatch');
const LedgerLock = require('@portomind/shared/models/ledgerLock');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');
const accounts = require('@portomind/shared/services/brokerageAccount.service');
const transactions = require('@portomind/shared/services/transaction.service');
const transactionImport = require('@portomind/shared/services/transactionImport');
const { acquireAccountLock, withAccountLock } = require('@portomind/shared/services/transaction/accountLock');
const { getAccountCash, readAccountLedgers, replayAccount } = require('@portomind/shared/services/transaction/accountLedger');

const SYMBOL = 'SYNA.US';
const VTI = { symbol: SYMBOL, assetType: 'etf', market: 'US', currency: 'USD', fee: 0 };
const BUY = { symbol: SYMBOL, action: 'buy', quantity: 10, price: 100, date: '2026-01-05' };
const SELL = { ...BUY, action: 'sell', date: '2026-01-06' };
const RETRYABLE = ['ACCOUNT_LEDGER_BUSY', 'IMPORT_IN_PROGRESS'];

let serial = 0;
async function newAccount(fields = {}) {
  serial += 1;
  const account = await SourceAccount.create({ alias: `合成账户 ${serial}`, ...fields });
  return String(account._id);
}

async function quantityOf(accountId) {
  const replayed = replayAccount((await readAccountLedgers([accountId])).get(accountId));
  assert.deepEqual(replayed.issues, [], '账本必须可重放');
  return replayed.positions[0]?.quantity ?? 0;
}

const settledCodes = results => results.map(item => (item.status === 'fulfilled' ? 'ok' : item.reason.code || String(item.reason)));
const count = (codes, code) => codes.filter(item => item === code).length;

// ── 子进程角色 ──

async function child(role) {
  await mongoose.connect(process.env.VERIFY_MONGO_URI, { dbName: process.env.VERIFY_DB });
  const { accountId, batchId } = process.env;
  if (role === 'seller') {
    process.send('ready');
    await new Promise(resolve => { process.once('message', resolve); });
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => transactions.createAccountTransaction(accountId, { ...SELL, quantity: 3 })));
    process.send(settledCodes(results), () => process.exit(0));
  } else {
    // holder：取得锁后停住，等待父进程 SIGKILL
    await acquireAccountLock([accountId], batchId ? { kind: 'import', importBatchId: batchId } : {});
    process.send('locked');
    setInterval(() => {}, 1000);
  }
}

function spawn(role, env) {
  const processHandle = fork(__filename, [], { env: { ...process.env, ...env, VERIFY_ROLE: role, VERIFY_DB: mongoose.connection.db.databaseName } });
  const next = () => new Promise((resolve, reject) => {
    processHandle.once('message', resolve);
    processHandle.once('error', reject);
  });
  return { processHandle, next };
}

async function killHolder(env) {
  const holder = spawn('holder', env);
  assert.equal(await holder.next(), 'locked');
  const exited = new Promise(resolve => { holder.processHandle.once('exit', resolve); });
  holder.processHandle.kill('SIGKILL');
  await exited;
}

/** 崩溃后的租约自然过期需要 1 分钟；直接把到期时间拨到过去，其余行为不变。 */
const expireLeases = () => LedgerLock.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1) } });

// ── 场景 ──

async function concurrentOversell() {
  for (let round = 0; round < 10; round += 1) {
    const id = await newAccount();
    await transactions.createAccountTransaction(id, BUY);
    const codes = settledCodes(await Promise.allSettled(
      Array.from({ length: 8 }, () => transactions.createAccountTransaction(id, { ...SELL, quantity: 3 }))
    ));
    assert.equal(count(codes, 'ok'), 3, codes.join());
    assert.equal(count(codes, 'INSUFFICIENT_POSITION'), 5, codes.join());
    assert.equal(await quantityOf(id), 1);
  }
  console.log('PASS 并发超卖：10 份持仓被 8 个并发「卖 3 份」争抢，每轮恰好成交 3 笔（10 轮）');
}

async function crossProcessOversell() {
  const accountId = await newAccount();
  await transactions.createAccountTransaction(accountId, { ...BUY, quantity: 20 });
  const sellers = [spawn('seller', { accountId }), spawn('seller', { accountId }), spawn('seller', { accountId })];
  await Promise.all(sellers.map(item => item.next()));
  const results = sellers.map(item => item.next());
  sellers.forEach(item => item.processHandle.send('go'));
  const codes = (await Promise.all(results)).flat();
  assert.equal(count(codes, 'ok'), 6, codes.join());
  assert.equal(await quantityOf(accountId), 2);
  console.log('PASS 跨进程超卖：3 个进程共 15 个并发卖出，20 份恰好成交 6 笔');
}

async function editVersusSell() {
  for (let round = 0; round < 20; round += 1) {
    const id = await newAccount();
    const buy = await transactions.createAccountTransaction(id, BUY);
    const codes = settledCodes(await Promise.allSettled([
      transactions.updateAccountTransaction(id, buy._id, { quantity: 5 }),
      transactions.createAccountTransaction(id, { ...SELL, quantity: 8 }),
      transactions.deleteAccountTransaction(id, buy._id)
    ]));
    assert.equal(count(codes, 'ok') >= 1, true, codes.join());
    await quantityOf(id);
  }
  console.log('PASS 缩减买入、卖出、删除买入并发 20 轮，账本始终可重放');
}

async function writeVersusDelete() {
  const outcomes = { written: 0, deleted: 0 };
  for (let round = 0; round < 60; round += 1) {
    const id = await newAccount();
    const write = () => transactions.createAccountTransaction(id, BUY);
    const remove = () => accounts.deleteBrokerageAccount(id);
    const codes = settledCodes(await Promise.allSettled((round % 2 ? [write, remove] : [remove, write]).map(run => run())));
    const exists = Boolean(await SourceAccount.exists({ _id: id }));
    const rows = await Transaction.countDocuments({ sourceAccountId: id });
    assert.equal(count(codes, 'ok'), 1, codes.join());
    assert.equal(exists, rows === 1, '账户与流水同在或同不在，没有孤儿流水');
    outcomes[exists ? 'written' : 'deleted'] += 1;
    if (exists) assert.ok(codes.includes('SOURCE_ACCOUNT_HAS_TRANSACTIONS'), codes.join());
    else assert.ok(codes.includes('SOURCE_ACCOUNT_NOT_FOUND'), codes.join());
  }
  assert.ok(outcomes.written && outcomes.deleted, `两种先后都应出现：${JSON.stringify(outcomes)}`);
  console.log(`PASS 写入与删除账户并发 60 轮：恰好一方成功，无孤儿流水 ${JSON.stringify(outcomes)}`);
}

async function oppositeTransferDeletes() {
  for (let round = 0; round < 20; round += 1) {
    const [left, right] = [await newAccount(), await newAccount()];
    const batch = new mongoose.Types.ObjectId();
    const legs = [];
    const transfer = (from, to, group) => {
      const pair = { ...VTI, quantity: 2, price: 100, date: new Date('2026-01-05'), pairGroupId: group, source: { kind: 'import', importBatchId: batch } };
      legs.push({ ...pair, sourceAccountId: from, action: 'transfer_out' }, { ...pair, sourceAccountId: to, action: 'transfer_in', carryCost: 200 });
    };
    transfer(left, right, 'A');
    transfer(right, left, 'B');
    await transactions.createAccountTransaction(left, { ...BUY, date: '2026-01-01' });
    await transactions.createAccountTransaction(right, { ...BUY, date: '2026-01-01' });
    const docs = await Transaction.insertMany(legs);
    // 各从一侧发起，取锁请求方向相反；两端各删两次
    const codes = settledCodes(await Promise.allSettled([
      transactions.deleteAccountTransaction(left, docs[0]._id),
      transactions.deleteAccountTransaction(right, docs[2]._id),
      transactions.deleteAccountTransaction(right, docs[1]._id),
      transactions.deleteAccountTransaction(left, docs[3]._id)
    ]));
    // TASK-121：同一对从另一端重复删除是幂等的，可能成功，也可能因恰好刚删完而 404
    assert.ok(count(codes, 'ok') >= 2 && codes.every(code => ['ok', 'TRANSACTION_NOT_FOUND'].includes(code)), codes.join());
    assert.equal(await Transaction.countDocuments({ pairGroupId: { $in: ['A', 'B'] }, sourceAccountId: { $in: [left, right] } }), 0);
    assert.deepEqual([await quantityOf(left), await quantityOf(right)], [10, 10]);
  }
  console.log('PASS 两账户对向删除成对划转 20 轮：无死锁、无单边，两侧账本成立');
}

async function crashedHolder() {
  const accountId = await newAccount();
  await killHolder({ accountId });
  await assert.rejects(transactions.createAccountTransaction(accountId, BUY), error => error.code === 'ACCOUNT_LEDGER_BUSY');
  await expireLeases();
  const codes = settledCodes(await Promise.allSettled(Array.from({ length: 6 }, () => transactions.createAccountTransaction(accountId, BUY))));
  assert.equal(count(codes, 'ok'), 6, codes.join());
  assert.equal(await LedgerLock.countDocuments({}), 0);
  console.log('PASS 持有者进程被 SIGKILL：租约到期前拒绝写入，到期后由并发写入者依次接管并释放');
}

async function crashedImport() {
  const accountId = await newAccount();
  const own = await transactions.createAccountTransaction(accountId, BUY);
  const batch = await ImportBatch.create({
    sourceAccountId: accountId, status: 'committing',
    updates: [{ transactionId: own._id, before: { quantity: 10 }, unset: [] }]
  });
  // 崩溃现场：旧流水已改写、新行仍 pending、账户锁以批次名义持有
  await Transaction.updateOne({ _id: own._id }, { $set: { quantity: 99 } });
  await Transaction.create({ ...VTI, sourceAccountId: accountId, action: 'buy', quantity: 50, price: 1, date: new Date('2026-01-05'), status: 'pending', source: { kind: 'import', importBatchId: batch._id } });
  await killHolder({ accountId, batchId: String(batch._id) });
  await expireLeases();
  const codes = settledCodes(await Promise.allSettled([
    ...Array.from({ length: 5 }, () => transactions.createAccountTransaction(accountId, { ...SELL, quantity: 4 })),
    accounts.deleteBrokerageAccount(accountId)
  ]));
  assert.equal(count(codes, 'ok'), 2, codes.join());
  assert.equal(await quantityOf(accountId), 2);
  assert.equal(await Transaction.countDocuments({ sourceAccountId: accountId, status: 'pending' }), 0);
  const recovered = await ImportBatch.findById(batch._id).lean();
  assert.equal(recovered.status, 'rolled_back');
  console.log('PASS 导入进程被 SIGKILL：接管者先回滚半成品（10 份而非 99 份可卖），再写入');
}

async function importVersusManual() {
  const tally = {};
  for (let round = 0; round < 15; round += 1) {
    const { id } = await accounts.createBrokerageAccount({ broker: 'other', alias: `合成导入账户 ${round}`, accountNumber: `SYN-IMPORT-${round}` });
    const body = {
      format: 'standard',
      file: {
        name: 'synthetic.csv',
        content: ['activity_type,trade_date,symbol,market,quantity,unit_price,cash_currency,commission,external_id',
          `buy,2026-01-05,SYNA,US,10,100,USD,0,R-${round}`].join('\n')
      }
    };
    const preview = await transactionImport.previewImport(id, body);
    const commit = () => transactionImport.commitImport(id, {
      ...body, previewToken: preview.previewToken, ledgerFingerprint: preview.ledgerFingerprint, confirmedAccountId: id
    });
    const remove = async () => {
      // 让删除落在确认过程的不同阶段
      await new Promise(resolve => { setTimeout(resolve, round * 3); });
      return accounts.deleteBrokerageAccount(id);
    };
    const codes = settledCodes(await Promise.allSettled([commit(), remove()]));
    const exists = Boolean(await SourceAccount.exists({ _id: id }));
    const rows = await Transaction.countDocuments({ sourceAccountId: id });
    assert.equal(count(codes, 'ok'), 1, codes.join());
    assert.equal(exists, rows === 1, `无孤儿流水：${codes.join()}`);
    tally[codes.join('/')] = (tally[codes.join('/')] || 0) + 1;
    assert.ok(exists || codes[0] !== 'ok');
  }
  assert.equal(await Transaction.countDocuments({ status: 'pending' }), 0);
  assert.equal(await ImportBatch.countDocuments({ status: 'committing' }), 0);
  console.log(`PASS 导入确认与删除账户并发 15 轮：恰好一方成功，无孤儿与残留 ${JSON.stringify(tally)}`);
}

async function lockExcludes() {
  const id = await newAccount();
  let inside = 0;
  let peak = 0;
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => withAccountLock([id], async (lock) => {
    inside += 1;
    peak = Math.max(peak, inside);
    await new Promise(resolve => { setTimeout(resolve, 5); });
    await lock.confirm();
    inside -= 1;
  })));
  const codes = settledCodes(results);
  assert.equal(peak, 1);
  assert.ok(codes.every(code => code === 'ok' || RETRYABLE.includes(code)), codes.join());
  console.log('PASS 12 个并发持锁者任一时刻只有 1 个在锁内');
}

async function manualCash() {
  const id = await newAccount();
  const balance = async () => (await getAccountCash(id)).currencies.map(row => [row.currency, row.balance]);
  const entry = await transactions.createAccountTransaction(id, { action: 'cash_in', currency: 'USD', amount: 1000, date: '2026-01-02' });
  await transactions.createAccountTransaction(id, BUY);
  assert.deepEqual(await balance(), [['USD', 0]]);
  await transactions.updateAccountTransaction(id, String(entry._id), { action: 'cash_out', amount: 40, notes: '合成备注' });
  assert.deepEqual(await balance(), [['USD', -1040]]);
  await transactions.deleteAccountTransaction(id, String(entry._id));
  assert.deepEqual(await balance(), [['USD', -1000]]);
  console.log('PASS 手工入金 / 出金经真实模型校验：新增、改为出金、删除后现金余额随之变化');
}

async function main() {
  if (!process.env.VERIFY_MONGO_URI) throw new Error('VERIFY_MONGO_URI is required（一次性实例，勿指向业务库）');
  await mongoose.connect(process.env.VERIFY_MONGO_URI, { dbName: `portomind_ledger_verify_${process.pid}_${Date.now()}` });
  try {
    await Promise.all([ImportBatch, SourceAccount, Transaction].map(Model => Model.init()));
    await Asset.create({ symbol: SYMBOL, name: '合成标的', type: 'etf', market: 'US', currency: 'USD', active: true });
    for (const scenario of [
      lockExcludes, concurrentOversell, crossProcessOversell, editVersusSell, writeVersusDelete,
      oppositeTransferDeletes, crashedHolder, crashedImport, importVersusManual, manualCash
    ]) await scenario();
    assert.equal(await LedgerLock.countDocuments({}), 0, '全部锁已释放');
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}

(process.env.VERIFY_ROLE ? child(process.env.VERIFY_ROLE) : main()).catch((error) => {
  console.error('FAIL', error);
  process.exit(1);
});
