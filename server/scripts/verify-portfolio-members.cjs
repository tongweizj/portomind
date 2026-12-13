#!/usr/bin/env node
// server/scripts/verify-portfolio-members.cjs
//
// TASK-120：在真实 MongoDB 上验证组合成员归属与「标记为已调仓」的条件更新（集成测试用内存替身，证明不了原子性）：
// 并发转入不同组合、转入与移出并发、转入与删除组合并发、并发标记与取消标记。
//
// 不读取任何 .env：必须显式给出一次性实例的地址；数据写入随机命名的临时库，结束即删除。
// 运行：VERIFY_MONGO_URI=mongodb://127.0.0.1:27120 npm run verify:portfolio-members --workspace server

const assert = require('node:assert/strict');
const mongoose = require('mongoose');
mongoose.set('strictQuery', true);

const Asset = require('@portomind/shared/models/asset');
const Portfolio = require('@portomind/shared/models/portfolio');
const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');
const accounts = require('@portomind/shared/services/brokerageAccount.service');
const portfolioService = require('@portomind/shared/services/portfolio');
const { recorder } = require('@portomind/shared/services/rebalance');
const transactions = require('@portomind/shared/services/transaction.service');

const BUY = { symbol: 'SYNA.US', action: 'buy', quantity: 10, price: 100, date: '2026-01-05' };

const newPortfolio = async name => String((await Portfolio.create({ name: `合成组合 ${name}`, currency: 'USD' }))._id);
const newAccount = async (fields = {}) => String((await SourceAccount.create({ alias: '合成账户', ...fields }))._id);
const ownerOf = async id => String((await SourceAccount.findById(id).lean()).portfolioId ?? '');
const codesOf = results => results.map(item => (item.status === 'fulfilled' ? 'ok' : item.reason.code || String(item.reason)));
const count = (codes, code) => codes.filter(item => item === code).length;

async function concurrentTransfers() {
  for (let round = 0; round < 30; round += 1) {
    const source = round % 2 ? await newPortfolio('来源') : null;
    const targets = await Promise.all(Array.from({ length: 6 }, (_, index) => newPortfolio(`目标 ${index}`)));
    const id = await newAccount({ portfolioId: source });
    await transactions.createAccountTransaction(id, BUY);
    const codes = codesOf(await Promise.allSettled(targets.map(target => portfolioService.assignAccount(target, id, { fromPortfolioId: source }))));
    assert.equal(count(codes, 'ok'), 1, codes.join());
    assert.equal(count(codes, 'ACCOUNT_MEMBERSHIP_CHANGED'), 5, codes.join());
    assert.equal(await ownerOf(id), targets[codes.indexOf('ok')], '归属就是成功的那一个');
    const holders = [];
    for (const target of [...targets, source].filter(Boolean)) {
      if ((await portfolioService.getOverview(target)).positionCount) holders.push(target);
    }
    assert.deepEqual(holders, [await ownerOf(id)], '持仓只计入一个组合');
  }
  console.log('PASS 6 个组合并发转入同一账户 30 轮（未分配与已归属各半）：恰好一个成功，持仓只计入一处');
}

async function repeatedSubmit() {
  const target = await newPortfolio('重复');
  const id = await newAccount();
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => portfolioService.assignAccount(target, id, { fromPortfolioId: null })));
  assert.deepEqual(codesOf(results), Array(8).fill('ok'));
  assert.equal((await portfolioService.getOverview(target)).accountCount, 1);
  console.log('PASS 同一确认并发重复提交 8 次：都成功且成员只有一个');
}

async function transferVersusRemove() {
  for (let round = 0; round < 40; round += 1) {
    const [from, to] = [await newPortfolio('甲'), await newPortfolio('乙')];
    const id = await newAccount({ portfolioId: from });
    const runs = [() => portfolioService.assignAccount(to, id, { fromPortfolioId: from }), () => portfolioService.removeAccount(from, id)];
    const codes = codesOf(await Promise.allSettled((round % 2 ? runs : runs.reverse()).map(run => run())));
    assert.equal(count(codes, 'ok'), 1, codes.join());
    assert.equal(count(codes, 'ACCOUNT_MEMBERSHIP_CHANGED'), 1, codes.join());
    assert.ok(['', to].includes(await ownerOf(id)));
  }
  console.log('PASS 转入与移出并发 40 轮：恰好一方成功，失败方得到归属已变');
}

async function transferVersusDeletePortfolio() {
  const tally = {};
  for (let round = 0; round < 80; round += 1) {
    const target = await newPortfolio('待删');
    const id = await newAccount();
    await transactions.createAccountTransaction(id, BUY);
    const assign = async () => {
      // 让转入落在删除过程的不同阶段
      await new Promise(resolve => { setTimeout(resolve, round % 8); });
      return portfolioService.assignAccount(target, id, { fromPortfolioId: null });
    };
    const codes = codesOf(await Promise.allSettled([assign(), portfolioService.deletePortfolioCascade(target)]));
    assert.equal(codes[1], 'ok', codes.join());
    assert.ok(['ok', 'PORTFOLIO_NOT_FOUND'].includes(codes[0]), codes.join());
    assert.equal(await ownerOf(id), '', '没有指向已删除组合的归属');
    assert.equal(await Transaction.countDocuments({ sourceAccountId: id }), 1, '流水保留');
    tally[codes[0]] = (tally[codes[0]] || 0) + 1;
  }
  console.log(`PASS 转入与删除组合并发 80 轮：无悬空归属，流水保留 ${JSON.stringify(tally)}`);
}

async function deleteEmptyMember() {
  const portfolio = await newPortfolio('删空账户');
  const id = await newAccount({ portfolioId: portfolio });
  await accounts.deleteBrokerageAccount(id);
  const overview = await portfolioService.getOverview(portfolio);
  assert.deepEqual([overview.accountCount, overview.positionCount, overview.totals], [0, 0, []]);
  console.log('PASS 删除没有流水的成员账户：组合无悬空引用，汇总可读');
}

async function concurrentMarks() {
  const portfolioId = await newPortfolio('调仓');
  const before = await Transaction.countDocuments({});
  for (let round = 0; round < 20; round += 1) {
    const record = await recorder.createRecord(portfolioId, 'MANUAL', [{ symbol: 'SYNA.US', action: 'sell', quantity: 1 }]);
    const marks = codesOf(await Promise.allSettled(Array.from({ length: 8 }, () => recorder.markAdjusted(record._id))));
    assert.deepEqual([count(marks, 'ok'), count(marks, 'REBALANCE_RECORD_NOT_PENDING')], [1, 7], marks.join());
    const unmarks = codesOf(await Promise.allSettled(Array.from({ length: 8 }, () => recorder.unmarkAdjusted(record._id))));
    assert.deepEqual([count(unmarks, 'ok'), count(unmarks, 'REBALANCE_RECORD_NOT_MARKED')], [1, 7], unmarks.join());
  }
  const historical = await RebalanceRecord.create({
    portfolioId, mode: 'MANUAL', suggestions: [], status: 'EXECUTED', executedAt: new Date(), executedTransactionIds: [new mongoose.Types.ObjectId()]
  });
  await assert.rejects(recorder.unmarkAdjusted(historical._id), error => error.code === 'REBALANCE_RECORD_HAS_TRADES');
  assert.equal(await Transaction.countDocuments({}), before, '标记不写流水');
  console.log('PASS 8 个并发标记 / 取消标记 20 轮：每次恰好一个成功，不写流水；有历史交易的记录不可取消');
}

async function main() {
  if (!process.env.VERIFY_MONGO_URI) throw new Error('VERIFY_MONGO_URI is required（一次性实例，勿指向业务库）');
  await mongoose.connect(process.env.VERIFY_MONGO_URI, { dbName: `portomind_members_verify_${process.pid}_${Date.now()}` });
  try {
    await Promise.all([SourceAccount, Transaction].map(Model => Model.init()));
    await Asset.create({ symbol: 'SYNA.US', name: '合成标的', type: 'etf', market: 'US', currency: 'USD', active: true });
    for (const scenario of [
      concurrentTransfers, repeatedSubmit, transferVersusRemove, transferVersusDeletePortfolio, deleteEmptyMember, concurrentMarks
    ]) await scenario();
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error('FAIL', error);
  process.exit(1);
});
