#!/usr/bin/env node
// server/scripts/verify-account-import.cjs
//
// TASK-119：在真实 MongoDB 上验证账户导入的整批一致性（集成测试用内存替身，证明不了锁、条件更新与进程崩溃）：
// 同进程 / 跨进程并发确认、两账户对向配对划转、确认过程各阶段被 SIGKILL 后的恢复、旧形状批次的回收。
//
// 不读取任何 .env：必须显式给出一次性实例的地址；数据写入随机命名的临时库，结束即删除。全部为合成数据。
// 运行：VERIFY_MONGO_URI=mongodb://127.0.0.1:27119 node server/scripts/verify-account-import.cjs

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const mongoose = require('mongoose');
mongoose.set('strictQuery', true);

const Asset = require('@portomind/shared/models/asset');
const ImportBatch = require('@portomind/shared/models/importBatch');
const LedgerLock = require('@portomind/shared/models/ledgerLock');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');
const TransferLeg = require('@portomind/shared/models/transferLeg');
const accounts = require('@portomind/shared/services/brokerageAccount.service');
const transactions = require('@portomind/shared/services/transaction.service');
const { previewImport, commitImport } = require('@portomind/shared/services/transactionImport');
const { readAccountLedgers, replayAccount } = require('@portomind/shared/services/transaction/accountLedger');

const HEADER = 'activity_type,trade_date,external_id,account_number,symbol,market,quantity,unit_price,cash_currency,commission';
const settledCodes = results => results.map(item => (item.status === 'fulfilled' ? 'ok' : item.reason.code || String(item.reason)));
const count = (codes, code) => codes.filter(item => item === code).length;

let serial = 0;
async function newAccount() {
  serial += 1;
  const number = `SYN-${process.pid}-${String(serial).padStart(4, '0')}`;
  const { id } = await accounts.createBrokerageAccount({ broker: 'other', alias: `合成账户 ${serial}`, accountNumber: number });
  return { id, number };
}

function report(account, rows) {
  const base = {
    activity_type: 'buy', trade_date: '2026-01-05', account_number: account.number, symbol: 'SYNA', market: 'US',
    quantity: '10', unit_price: '100', cash_currency: 'USD', commission: '0'
  };
  const line = row => HEADER.split(',').map(key => ({ ...base, ...row })[key] ?? '').join(',');
  return { format: 'standard', file: { name: 'synthetic.csv', content: [HEADER, ...rows.map(line)].join('\n') } };
}

/** 预览并返回可直接确认的请求体。 */
async function previewed(account, rows, { update = [] } = {}) {
  const input = report(account, rows);
  let preview = await previewImport(account.id, input);
  if (update.length) {
    input.resolutions = Object.fromEntries(preview.rows
      .filter(row => update.includes(row.candidate.externalId)).map(row => [row.rowKey, { action: 'update' }]));
    preview = await previewImport(account.id, input);
  }
  assert.equal(preview.blocking, false, JSON.stringify(preview.blockingReasons));
  return { ...input, previewToken: preview.previewToken, ledgerFingerprint: preview.ledgerFingerprint };
}

const importRows = async (account, rows, options) => commitImport(account.id, await previewed(account, rows, options));

async function ledgerOf(account) {
  const rows = (await readAccountLedgers([account.id])).get(account.id);
  const replayed = replayAccount(rows);
  assert.deepEqual(replayed.issues, [], '账本必须可重放');
  return { rows, quantity: replayed.positions.find(item => item.symbol === 'SYNA.US')?.quantity ?? 0 };
}

async function assertNothingLeft() {
  assert.equal(await Transaction.countDocuments({ status: 'pending' }), 0, '无 pending 残留');
  assert.equal(await TransferLeg.countDocuments({ status: { $in: ['pending', 'consuming'] } }), 0, '无中间态暂存');
  assert.equal(await ImportBatch.countDocuments({ status: 'committing' }), 0, '无未结束批次');
  assert.equal(await LedgerLock.countDocuments({}), 0, '全部锁已释放');
}

// ── 子进程 ──

const die = () => { process.kill(process.pid, 'SIGKILL'); return new Promise(() => {}); };

/** 确认过程中的中断点：在对应的写库语句前 / 后杀掉本进程。 */
const CRASH_POINTS = {
  'new-rows-written': () => wrap(Transaction, 'insertMany', () => true, 'after'),
  'old-row-updated': () => wrap(Transaction, 'updateOne', () => true, 'after'),
  'before-flip': () => wrap(Transaction, 'updateMany', () => true, 'before'),
  'flipped-phase-missing': () => wrap(Transaction, 'updateMany', () => true, 'after'),
  'phase-written': () => wrap(ImportBatch, 'updateOne', (filter, update) => update.$set?.phase === 'flipped', 'after'),
  'legs-finished': () => wrap(ImportBatch, 'updateOne', (filter, update) => update.$set?.status === 'committed', 'before')
};

function wrap(Model, method, when, moment) {
  const original = Model[method].bind(Model);
  Model[method] = async (...args) => {
    if (!when(...args)) return original(...args);
    if (moment === 'before') return die();
    await original(...args);
    return die();
  };
}

async function child() {
  await mongoose.connect(process.env.VERIFY_MONGO_URI, { dbName: process.env.VERIFY_DB });
  const { accountId, body } = JSON.parse(process.env.VERIFY_JOB);
  if (process.env.VERIFY_CRASH) CRASH_POINTS[process.env.VERIFY_CRASH]();
  process.send('ready');
  await new Promise(resolve => { process.once('message', resolve); });
  const [code] = settledCodes(await Promise.allSettled([commitImport(accountId, body)]));
  process.send(code, () => process.exit(0));
}

async function spawn(job, crash = '') {
  const handle = fork(__filename, [], {
    env: { ...process.env, VERIFY_ROLE: 'child', VERIFY_DB: mongoose.connection.db.databaseName, VERIFY_JOB: JSON.stringify(job), VERIFY_CRASH: crash }
  });
  const message = () => new Promise((resolve, reject) => {
    handle.once('message', resolve);
    handle.once('error', reject);
  });
  const exited = new Promise(resolve => { handle.once('exit', (code, signal) => resolve(signal)); });
  assert.equal(await message(), 'ready');
  return { go: () => { const result = message(); handle.send('go'); return result; }, exited };
}

// ── 场景 ──

async function concurrentConfirm() {
  for (let round = 0; round < 10; round += 1) {
    const [account, other] = [await newAccount(), await newAccount()];
    const body = await previewed(account, [{ external_id: 'C-1' }, { trade_date: '2026-01-06' }]);
    // 同编号在另一账户同时确认：互不阻塞、互不认领
    const otherBody = await previewed(other, [{ external_id: 'C-1', quantity: '7' }]);
    const [otherResult, ...same] = await Promise.allSettled([
      commitImport(other.id, otherBody), ...Array.from({ length: 6 }, () => commitImport(account.id, body))
    ]);
    const codes = settledCodes(same);
    assert.equal(count(codes, 'ok'), 1, codes.join());
    assert.equal(count(codes, 'PREVIEW_STALE') + count(codes, 'IMPORT_IN_PROGRESS'), 5, codes.join());
    assert.equal(otherResult.status, 'fulfilled', String(otherResult.reason));
    assert.deepEqual([(await ledgerOf(account)).rows.length, (await ledgerOf(other)).quantity], [2, 7]);
  }
  await assertNothingLeft();
  console.log('PASS 同一预览 6 个并发确认：恰好入账一次，另一账户同编号照常入账（10 轮）');
}

async function crossProcessConfirm() {
  for (let round = 0; round < 3; round += 1) {
    const account = await newAccount();
    // 两份内容不同、都含 X-1 的报表，由 4 个进程同时确认
    const first = await previewed(account, [{ external_id: 'X-1' }]);
    const second = await previewed(account, [{ external_id: 'X-1' }, { external_id: 'X-2', trade_date: '2026-01-06' }]);
    const workers = await Promise.all([first, second, first, second].map(body => spawn({ accountId: account.id, body })));
    const codes = await Promise.all(workers.map(worker => worker.go()));
    assert.equal(count(codes, 'ok'), 1, codes.join());
    const { rows } = await ledgerOf(account);
    assert.equal(rows.filter(tx => tx.source.externalId === 'X-1').length, 1);
  }
  await assertNothingLeft();
  console.log('PASS 4 个进程同时确认含同一成交的两份报表：只有一份入账，同编号只有一条（3 轮）');
}

async function oppositeTransfers() {
  const tally = {};
  for (let round = 0; round < 15; round += 1) {
    const [left, right] = [await newAccount(), await newAccount()];
    await importRows(left, [{ external_id: 'L-0', trade_date: '2026-01-01' }, { activity_type: 'transfer_out', quantity: '-2', unit_price: '' }]);
    await importRows(right, [{ external_id: 'R-0', trade_date: '2026-01-01' }, { activity_type: 'transfer_out', trade_date: '2026-01-20', quantity: '-3', unit_price: '' }]);
    // 双方同时确认对方转出的另一端：各自都要锁两个账户
    const intoRight = await previewed(right, [{ activity_type: 'transfer_in', quantity: '2', unit_price: '' }]);
    const intoLeft = await previewed(left, [{ activity_type: 'transfer_in', trade_date: '2026-01-20', quantity: '3', unit_price: '' }]);
    const codes = settledCodes(await Promise.allSettled([commitImport(right.id, intoRight), commitImport(left.id, intoLeft)]));
    assert.ok(count(codes, 'ok') >= 1, codes.join());
    const all = [...(await ledgerOf(left)).rows, ...(await ledgerOf(right)).rows].filter(tx => tx.action.startsWith('transfer_'));
    assert.equal(all.length, count(codes, 'ok') * 2, '每次成功恰好写入两端');
    const groups = new Map();
    for (const tx of all) groups.set(tx.pairGroupId, [...(groups.get(tx.pairGroupId) || []), tx.action]);
    assert.ok([...groups.values()].every(legs => legs.sort().join() === 'transfer_in,transfer_out'), '无单边划转');
    const key = [...codes].sort().join('/');
    tally[key] = (tally[key] || 0) + 1;
    await TransferLeg.deleteMany({ status: 'staged' });
  }
  await assertNothingLeft();
  console.log(`PASS 两账户对向确认划转 15 轮：无死锁、无单边 ${JSON.stringify(tally)}`);
}

/**
 * 一批同时包含新增、更新旧流水、与另一账户暂存端配对、暂存先到一端；在 point 处 SIGKILL，再由新的确认恢复。
 * 翻转前中断须完全回滚，翻转后中断须完全补完；重新导入同一报表后结果与从未中断一致。
 */
async function crashAt(point, flipped) {
  const [account, counterpart] = [await newAccount(), await newAccount()];
  await importRows(counterpart, [{ external_id: 'K-0', trade_date: '2026-01-01' }, { activity_type: 'transfer_out', quantity: '-4', unit_price: '' }]);
  await importRows(account, [{ external_id: 'N-0', trade_date: '2026-01-01' }]);
  const rows = [
    { external_id: 'N-0', trade_date: '2026-01-01', unit_price: '90' },
    { external_id: 'N-1', trade_date: '2026-01-03' },
    { activity_type: 'transfer_in', quantity: '4', unit_price: '' },
    { activity_type: 'transfer_out', trade_date: '2026-03-01', quantity: '-1', unit_price: '' }
  ];
  const body = await previewed(account, rows, { update: ['N-0'] });
  const worker = await spawn({ accountId: account.id, body }, point);
  worker.go().catch(() => {});
  assert.equal(await worker.exited, 'SIGKILL');

  // 租约到期前：两个账户都拒绝写入
  for (const locked of [account, counterpart]) {
    await assert.rejects(
      transactions.createAccountTransaction(locked.id, { symbol: 'SYNA.US', action: 'buy', quantity: 1, price: 1, date: '2026-01-02' }),
      error => error.code === 'IMPORT_IN_PROGRESS'
    );
  }
  // 崩溃后的租约自然过期需要 1 分钟；直接把到期时间拨到过去，其余行为不变
  await LedgerLock.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1) } });

  // 两个账户的写入者同时接管：恢复只执行一次
  const probe = await previewed(counterpart, [{ external_id: 'K-9', trade_date: '2026-02-01', quantity: '1' }]);
  const codes = settledCodes(await Promise.allSettled([
    commitImport(account.id, body), commitImport(counterpart.id, probe), commitImport(account.id, body)
  ]));
  const allowed = ['ok', 'PREVIEW_STALE', 'IMPORT_IN_PROGRESS', 'ACCOUNT_LEDGER_BUSY'];
  assert.ok(codes.every(code => allowed.includes(code)), codes.join());
  const [batch] = await ImportBatch.find({ sourceAccountId: account.id, previewToken: body.previewToken }).sort({ _id: 1 }).lean();
  assert.equal(batch.status, flipped ? 'committed' : 'rolled_back', `${point}: ${codes.join()}`);
  if (flipped) assert.equal(codes[0] === 'ok' || codes[2] === 'ok', false, codes.join());

  const again = await previewImport(account.id, report(account, rows));
  if (!again.rows.every(row => row.disposition === 'skip')) await importRows(account, rows, { update: ['N-0'] });
  const own = await ledgerOf(account);
  assert.deepEqual(own.rows.map(tx => `${tx.action}:${tx.source.externalId || ''}:${tx.action === 'buy' ? tx.price : ''}`).sort(),
    ['buy:N-0:90', 'buy:N-1:100', 'transfer_in::']);
  assert.equal(own.quantity, 24);
  const partner = await ledgerOf(counterpart);
  assert.equal(partner.rows.filter(tx => tx.action === 'transfer_out').length, 1);
  assert.equal(await TransferLeg.countDocuments({ sourceAccountId: counterpart.id, status: 'committed' }), 1);
  assert.equal(await TransferLeg.countDocuments({ sourceAccountId: account.id, status: 'staged' }), 1);
  await assertNothingLeft();
  await TransferLeg.deleteMany({ status: 'staged' });
  console.log(`PASS 确认在「${point}」被 SIGKILL：${flipped ? '向前补完' : '完整回滚'}，重新导入后各行恰好一条（并发接管 ${codes.join()}）`);
}

async function legacyLeftover() {
  const account = await newAccount();
  await importRows(account, [{ external_id: 'O-1' }]);
  // 按组合加锁时期（TASK-119 之前）的批次：没有账户锁记录，带组合锁键
  const batch = await ImportBatch.create({
    portfolioId: new mongoose.Types.ObjectId(), sourceAccountId: account.id, status: 'committing', lockKey: 'portfolio:legacy'
  });
  await Transaction.create({
    sourceAccountId: account.id, symbol: 'SYNA.US', assetType: 'etf', market: 'US', currency: 'USD', action: 'buy', quantity: 99, price: 1, fee: 0,
    date: new Date('2026-01-05'), status: 'pending', source: { kind: 'import', importBatchId: batch._id }
  });
  await importRows(account, [{ external_id: 'O-2', trade_date: '2026-01-06' }]);
  const recovered = await ImportBatch.findById(batch._id).lean();
  assert.deepEqual([recovered.status, recovered.lockKey], ['rolled_back', undefined]);
  assert.equal((await ledgerOf(account)).quantity, 20);
  await assertNothingLeft();
  console.log('PASS 旧形状的遗留批次：下一次确认先回滚其 pending 行并释放组合锁键');
}

async function main() {
  if (!process.env.VERIFY_MONGO_URI) throw new Error('VERIFY_MONGO_URI is required（一次性实例，勿指向业务库）');
  await mongoose.connect(process.env.VERIFY_MONGO_URI, { dbName: `portomind_import_verify_${process.pid}_${Date.now()}` });
  try {
    await Promise.all([ImportBatch, SourceAccount, Transaction, TransferLeg].map(Model => Model.init()));
    await Asset.create({ symbol: 'SYNA.US', name: '合成标的', type: 'etf', market: 'US', currency: 'USD', active: true });
    await concurrentConfirm();
    await crossProcessConfirm();
    await oppositeTransfers();
    for (const point of ['new-rows-written', 'old-row-updated', 'before-flip']) await crashAt(point, false);
    for (const point of ['flipped-phase-missing', 'phase-written', 'legs-finished']) await crashAt(point, true);
    await legacyLeftover();
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}

(process.env.VERIFY_ROLE ? child() : main()).catch((error) => {
  console.error('FAIL', error);
  process.exit(1);
});
