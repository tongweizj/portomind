#!/usr/bin/env node
// server/scripts/verify-mongoose-upgrade.cjs
//
// #163：Mongoose 升级的旧数据回归。两个阶段可由不同版本的代码分别执行：
//   seed  用当前检出的代码写入合成夹具（含缺字段的旧形状文档），记录原始文档、索引与读取结果快照；
//   check 读取同一数据库并与快照比较，再建索引、重跑写入、让两个进程争用同一任务锁。
// 升级验证：旧版本检出里 seed → 新版本里 check；回退验证：反过来。把本文件复制到另一检出的同一路径即可运行。
//
// 不读取任何 .env：必须显式给出一次性实例地址。check 阶段会写库；数据库由 VERIFY_DB 指定且必须是一次性的。
// 运行：VERIFY_MONGO_URI=mongodb://127.0.0.1:27119 VERIFY_DB=upgrade_check VERIFY_SNAPSHOT=/tmp/snap.json \
//       node server/scripts/verify-mongoose-upgrade.cjs seed|check

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const mongoose = require('mongoose');
mongoose.set('strictQuery', true);

const { EJSON } = mongoose.mongo.BSON;
const shared = path.dirname(require.resolve('@portomind/shared/package.json'));
const use = (name) => require(`@portomind/shared/${name}`);
const models = Object.fromEntries(fs.readdirSync(path.join(shared, 'models'))
  .filter(file => file.endsWith('.js') && !['index.js', 'ledgerWriteGuard.js'].includes(file))
  .map(file => use(`models/${file.slice(0, -3)}`))
  .map(Model => [Model.modelName, Model]));

const accounts = use('services/brokerageAccount.service');
const transactions = use('services/transaction.service');
const { previewImport, commitImport } = use('services/transactionImport');
const ledger = use('services/transaction/accountLedger');
const members = use('services/portfolio/members');
const assets = use('services/asset.service');
const priceStore = use('services/priceStorage.service');
const prices = use('services/price.service');
const fx = use('services/fxRate.service');
const marketDays = use('services/marketDayStatus.service');
const users = use('services/user.service');
const sessions = use('services/session.service');
const records = use('services/taskRecords.service');
const { runTrackedTask } = use('services/taskRunner');

const HEADER = 'activity_type,trade_date,external_id,account_number,symbol,market,quantity,unit_price,cash_currency,commission';
const ACCOUNT_NUMBER = 'SYN-UPGRADE-0001';
const CSV = [HEADER,
  `buy,2026-01-05,U-1,${ACCOUNT_NUMBER},SYNA,US,10,100,USD,1`,
  `buy,2026-01-06,,${ACCOUNT_NUMBER},SYNA,US,5,110,USD,0`].join('\n');
const REPORT = { format: 'standard', file: { name: 'synthetic.csv', content: CSV } };
// 多伦多当地 2026-03-07 23:59:59 与 2026-03-08 00:00（夏令时切换日两侧）
const BEFORE_MIDNIGHT = '2026-03-08T04:59:59.999Z';
const AT_MIDNIGHT = '2026-03-08T05:00:00.000Z';
const price = (timestamp, value) => ({ symbol: 'SYNA.US', market: 'US', currency: 'USD', price: value, timestamp });
const marketDay = (date) => ({ exchange: 'NYSE', date, status: 'OPEN', reason: 'REGULAR', source: 'RULE' });

async function seed() {
  await Promise.all(Object.values(models).map(Model => Model.init()));
  const asset = await assets.createAsset({ symbol: 'SYNA', name: '合成标的', type: 'etf', market: 'US', currency: 'USD' });
  const portfolio = await models.Portfolio.create({ name: '合成组合', targets: [{ symbol: 'SYNA.US', targetRatio: 100 }] });
  const account = await accounts.createBrokerageAccount({ broker: 'other', alias: '合成账户', accountNumber: ACCOUNT_NUMBER });
  await members.assignAccount(String(portfolio._id), account.id, { fromPortfolioId: null });
  const preview = await previewImport(account.id, REPORT);
  assert.equal(preview.blocking, false, JSON.stringify(preview.blockingReasons));
  await commitImport(account.id, { ...REPORT, previewToken: preview.previewToken, ledgerFingerprint: preview.ledgerFingerprint });
  await transactions.createAccountTransaction(account.id,
    { action: 'cash_in', currency: 'USD', amount: 5000, date: '2026-01-02', notes: '' });

  await priceStore.saveLatest(price(BEFORE_MIDNIGHT, 100), { now: new Date(AT_MIDNIGHT) });
  await priceStore.saveLatest(price(AT_MIDNIGHT, 101), { now: new Date(AT_MIDNIGHT) });
  await priceStore.writePrice(price('2026-03-09', 102), { source: 'MANUAL', operator: { id: 'u1', username: 'synthetic' } });
  await priceStore.writePrice(price('2026-03-09', 103), { source: 'HISTORY' });
  await fx.upsertQuote({ currency: 'USD', date: '2026-03-09', source: 'manual', rateToCny: 7.1 });
  await models.Valuation.create({ indexCode: 'SYNIDX', metric: 'pe', value: 12, percentile: 50, date: new Date(AT_MIDNIGHT) });
  await marketDays.insertMissing('US', [marketDay('2026-03-09')]);

  const user = await users.createUser({ username: 'synthetic', password: 'synthetic-password-1', role: 'admin' });
  await sessions.createSession({ userId: user.id });
  await runTrackedTask({ taskName: 'syntheticTask', runKey: '2026-03-09', trigger: 'SCHEDULED',
    execute: async () => ({ totalCount: 1, successCount: 1, result: { empty: {}, none: null, list: [] } }) });
  const rule = await models.AlertRule.create({ scope: 'asset', symbol: 'SYNA.US', name: '合成规则', ruleType: 'signal', direction: 'hold', params: {} });
  await models.AlertEvent.create({ ruleId: rule._id, ruleType: 'signal', scope: 'asset', title: '合成提醒', message: '合成', snapshot: {} });
  await models.RebalanceRecord.create({ portfolioId: portfolio._id, mode: 'MANUAL', suggestions: [], feeModel: {} });
  await models.HistoryRefetchJob.create({ assetId: asset.id ?? String(asset._id), symbol: 'SYNA.US', market: 'US', from: '2026-01-01',
    to: '2026-03-09', startVerified: false, nextAttemptAt: new Date(AT_MIDNIGHT), segments: [{ from: '2026-01-01', to: '2026-03-09', reasons: {} }] });

  // 早期版本写下的缺字段文档：绕过模型直接写入
  const db = mongoose.connection.db;
  const at = new Date('2025-01-01T00:00:00.000Z');
  await db.collection('assets').insertOne({ symbol: 'OLD.US', name: '旧标的', type: 'etf', market: 'US', currency: 'USD', createdAt: at });
  await db.collection('prices').insertOne({ symbol: 'OLD.US', price: 9, timestamp: at });
  await db.collection('portfolios').insertOne({ name: '旧组合', createdAt: at });
  await db.collection('transactions').insertOne({ portfolioId: portfolio._id, symbol: 'OLD.US', market: 'US', assetType: 'etf',
    currency: 'USD', action: 'buy', quantity: 1, price: 9, fee: null, date: at });
  await db.collection('taskruns').insertOne({ taskName: 'legacyTask', runKey: '2025-01-01', status: 'SUCCEEDED', startedAt: at });
  return { accountId: account.id };
}

async function rawData() {
  const db = mongoose.connection.db;
  const names = (await db.listCollections().toArray()).map(item => item.name).sort();
  const documents = {};
  const indexes = {};
  for (const name of names) {
    documents[name] = EJSON.stringify(await db.collection(name).find().sort({ _id: 1 }).toArray(), { relaxed: false });
    indexes[name] = (await db.collection(name).indexes())
      .map(index => EJSON.stringify(Object.fromEntries(Object.entries(index).sort()), { relaxed: false })).sort();
  }
  return { documents, indexes };
}

/** 页面与任务实际使用的读取路径；结果按 JSON 响应的形状比较。 */
async function readResults({ accountId }) {
  const hydrated = {};
  const lean = {};
  for (const name of Object.keys(models).sort()) {
    hydrated[name] = (await models[name].find().sort({ _id: 1 })).map(doc => doc.toJSON());
    lean[name] = await models[name].find().sort({ _id: 1 }).lean();
  }
  return JSON.parse(JSON.stringify({
    hydrated,
    lean,
    accounts: await accounts.listBrokerageAccounts(),
    positions: await ledger.getAccountPositions(accountId),
    cash: await ledger.getAccountCash(accountId),
    transactions: await transactions.getAccountTransactions(accountId, {}),
    latest: await prices.getLatestByAsset('SYNA.US'),
    day: await prices.getPricesByDate('2026-03-07'),
    history: await prices.getPriceHistory('SYNA.US', {}),
    differences: await priceStore.listPendingDifferences('SYNA.US'),
    rates: await fx.getRatesForDate('USD', '2026-03-09'),
    missingRate: await fx.getRatesForDate('CAD', '2026-03-09'),
    calendar: await marketDays.listRange({ markets: ['US'], from: '2026-01-01', to: '2026-12-31' }),
    records: await records.listTaskRecords({}),
    users: await users.listUsers()
  }));
}

/** 同样的写入重跑一遍：除任务跳过事件外不得改变任何文档。 */
async function rerunWrites({ accountId }) {
  const preview = await previewImport(accountId, REPORT);
  if (!preview.blocking) {
    await commitImport(accountId, { ...REPORT, previewToken: preview.previewToken, ledgerFingerprint: preview.ledgerFingerprint });
  }
  const daily = await priceStore.saveLatest(price(BEFORE_MIDNIGHT, 100), { now: new Date(AT_MIDNIGHT) });
  assert.equal(daily.outcome, 'unchanged');
  assert.equal(daily.businessDay, '2026-03-07');
  const history = await priceStore.writePrice(price('2026-03-09', 103), { source: 'HISTORY' });
  assert.deepEqual([history.outcome, history.reason !== undefined], ['retained', true], '手工价受保护');
  assert.equal((await marketDays.insertMissing('US', [marketDay('2026-03-09')])).inserted, 0);
  await assert.rejects(users.createUser({ username: 'synthetic', password: 'synthetic-password-1' }), { code: 'USERNAME_TAKEN' });
  await assert.rejects(assets.createAsset({ symbol: 'SYNA', name: 'x', type: 'etf', market: 'US', currency: 'USD' }), { status: 409 });
  await assert.rejects(models.Price.collection.insertOne({ symbol: 'SYNA.US', price: 1, timestamp: new Date('2026-03-09T04:00:00.000Z') }), { code: 11000 });
  const again = await runTrackedTask({ taskName: 'syntheticTask', runKey: '2026-03-09', trigger: 'SCHEDULED',
    execute: async () => assert.fail('同一 runKey 不得重跑') });
  assert.deepEqual([again.status, again.reason], ['SKIPPED', 'DUPLICATE_RUN_KEY']);
}

/** server 与 worker 各一个进程，经各自的连接入口争用同一把任务锁。 */
async function child() {
  const uri = process.env.VERIFY_MONGO_URI;
  const dbName = process.env.VERIFY_DB;
  if (process.env.VERIFY_ROLE === 'cron-worker') {
    const target = new URL(uri);
    target.pathname = `/${dbName}`;
    await require('../../cron-worker/src/config/database').connect(target.href);
  } else {
    await require('@portomind/shared/models').mongoose.connect(uri, { dbName });
  }
  let release;
  const released = new Promise(resolve => { release = resolve; });
  process.once('message', () => release());
  const result = await runTrackedTask({ taskName: 'sharedLockTask', runKey: process.env.VERIFY_ROLE, lockKey: 'sharedLock',
    trigger: 'MANUAL', execute: async () => { process.send('RUNNING'); await released; return { totalCount: 0 }; } });
  process.send(result.status, async () => { await mongoose.disconnect(); process.exit(0); });
}

async function lockAcrossProcesses() {
  const start = (role) => {
    const handle = fork(__filename, ['child'], { env: { ...process.env, VERIFY_ROLE: role } });
    const next = () => new Promise((resolve, reject) => { handle.once('message', resolve); handle.once('error', reject); });
    return { handle, next };
  };
  const server = start('server');
  assert.equal(await server.next(), 'RUNNING');
  assert.equal(await start('cron-worker').next(), 'SKIPPED');
  const done = server.next();
  server.handle.send('release');
  assert.equal(await done, 'SUCCEEDED');
}

/** 冻结后每个受保护的写入口都必须被中间件拒绝。 */
async function frozenLedger() {
  const { LedgerWriteBoundary: Boundary, Transaction, Portfolio } = models;
  await Boundary.create({ _id: Boundary.BOUNDARY_ID, state: 'frozen' });
  const doc = await Transaction.findOne({ sourceAccountId: { $exists: true } });
  const id = doc._id;
  const writes = {
    save: () => new Portfolio({ name: 'x' }).save(),
    create: () => Portfolio.create({ name: 'x' }),
    insertMany: () => Transaction.insertMany([doc.toObject()]),
    updateOne: () => Transaction.updateOne({ _id: id }, { $set: { notes: 'x' } }),
    updateMany: () => Transaction.updateMany({ _id: id }, { $set: { notes: 'x' } }),
    replaceOne: () => Transaction.replaceOne({ _id: id }, doc.toObject()),
    findByIdAndUpdate: () => Transaction.findByIdAndUpdate(id, { $set: { notes: 'x' } }),
    findOneAndReplace: () => Transaction.findOneAndReplace({ _id: id }, doc.toObject()),
    findByIdAndDelete: () => Transaction.findByIdAndDelete(id),
    deleteOne: () => Transaction.deleteOne({ _id: id }),
    deleteMany: () => Transaction.deleteMany({ _id: id })
  };
  const before = await rawData();
  // Mongoose 6 的 document.deleteOne() 不触发查询中间件（应用代码没有这种调用）
  if (!mongoose.version.startsWith('6.')) writes.documentDeleteOne = () => doc.deleteOne();
  for (const [name, write] of Object.entries(writes)) {
    await assert.rejects(async () => write(), { code: 'LEDGER_WRITE_FROZEN' }, name);
  }
  assert.deepEqual(await rawData(), before);
  await Boundary.deleteOne({ _id: Boundary.BOUNDARY_ID });
}

async function main() {
  const [phase] = process.argv.slice(2);
  const { VERIFY_MONGO_URI: uri, VERIFY_DB: dbName, VERIFY_SNAPSHOT: file } = process.env;
  if (!uri || !dbName) throw new Error('VERIFY_MONGO_URI 与 VERIFY_DB 必填（一次性实例，勿指向业务库）');
  if (phase === 'child') return child();
  if (!['seed', 'check'].includes(phase) || !file) throw new Error('用法：VERIFY_SNAPSHOT=<文件> ... seed|check');

  const driverVersion = require(require.resolve('mongodb/package.json', { paths: [path.dirname(require.resolve('mongoose'))] })).version;
  const warnings = [];
  process.on('warning', warning => warnings.push(warning.message));
  const auto = phase === 'seed';
  await mongoose.connect(uri, { dbName, autoIndex: auto, autoCreate: auto });
  try {
    const { version: serverVersion } = await mongoose.connection.db.admin().serverInfo();
    const { featureCompatibilityVersion: fcv } = await mongoose.connection.db.admin()
      .command({ getParameter: 1, featureCompatibilityVersion: 1 });
    console.log(`mongoose ${mongoose.version}, driver ${driverVersion}, server ${serverVersion}, FCV ${fcv.version}`);

    if (phase === 'seed') {
      for (const { name } of await mongoose.connection.db.listCollections().toArray()) {
        assert.equal(await mongoose.connection.db.collection(name).countDocuments(), 0, '目标库必须为空');
      }
      const context = await seed();
      const snapshot = { context, ...(await rawData()), reads: await readResults(context) };
      fs.writeFileSync(file, JSON.stringify(snapshot));
      console.log(`PASS seed：${Object.keys(snapshot.documents).length} 个集合`);
    } else {
      const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepEqual(await rawData(), { documents: snapshot.documents, indexes: snapshot.indexes });
      console.log('PASS 原始文档与索引定义与快照一致');
      assert.deepEqual(await readResults(snapshot.context), snapshot.reads);
      console.log('PASS 读取结果与快照一致');
      for (const [name, Model] of Object.entries(models)) {
        if (!Model.schema.indexes().length && !Object.values(Model.schema.paths).some(type => type.options.index || type.options.unique)) continue;
        const { toDrop, toCreate } = await Model.diffIndexes();
        assert.deepEqual({ name, toDrop, toCreate }, { name, toDrop: [], toCreate: [] });
      }
      await Promise.all(Object.values(models).map(Model => Model.init()));
      await Promise.all(Object.values(models).filter(Model => Model.schema.options.autoIndex !== false).map(Model => Model.createIndexes()));
      assert.deepEqual((await rawData()).indexes, snapshot.indexes);
      console.log('PASS diffIndexes 为空，建索引后定义不变');
      await rerunWrites(snapshot.context);
      const after = await rawData();
      for (const name of Object.keys(snapshot.documents).filter(item => item !== 'taskskips')) {
        assert.equal(after.documents[name], snapshot.documents[name], `${name} 在重跑后发生变化`);
      }
      console.log('PASS 重跑写入：唯一约束、防重与价格保护生效，数据无变化');
      await lockAcrossProcesses();
      console.log('PASS server 与 cron-worker 两个进程争用同一任务锁');
      await frozenLedger();
      console.log('PASS 账本冻结时全部受保护的写入口被拒绝');
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(warnings.filter(message => /mongoose|mongo/i.test(message)), [], '不得出现 Mongoose / 驱动告警');
    console.log('PASS 无 Mongoose / 驱动告警');
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error('FAIL', error);
  process.exit(1);
});
