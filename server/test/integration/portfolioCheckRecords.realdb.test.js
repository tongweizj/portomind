// #262：操作建议 · 检查记录真实 MongoDB 持久化与接口契约。
// 验证手动检查保存快照、倒序列表、详情只读快照不随行情/配置变化、日终样本来源与复查状态显示、
// 手动检查不写 RB-12（AlertEvent）/ 旧买卖建议（RebalanceRecord）/ 交易流水。
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.LOG_DIR = '/tmp/portomind-portfolio-check-records-realdb-logs';

const { resolveTestDbUri } = require('../helpers/realDbConfig.cjs');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { stubLatestRates } = require('../helpers/fxQuotes');
const app = require('../../app');
const Portfolio = require('@portomind/shared/models/portfolio');
const PortfolioCheckRecord = require('@portomind/shared/models/portfolioCheckRecord');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');
const Asset = require('@portomind/shared/models/asset');
const Price = require('@portomind/shared/models/price');
const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');
const AlertEvent = require('@portomind/shared/models/alertEvent');
const { updateStrategy } = require('@portomind/shared/services/portfolio/strategy');

const VTI = 'T262VTI.US';
const BND = 'T262BND.TO';
const PORTFOLIO_NAME = '验收-检查记录-262';

let server;
let baseUrl;
let portfolioId;
let accountId;
const createdAssetIds = [];

async function call(method, pathname, body) {
  const headers = { cookie: authHeaders().cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${pathname}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

async function createFixture() {
  const now = Date.now();
  await Price.deleteMany({ symbol: { $in: [VTI, BND, 'T262MYSTERY.US'] } });
  await Asset.deleteMany({ symbol: { $in: [VTI, BND, 'T262MYSTERY.US'] } });
  const assets = await Asset.create([
    { symbol: VTI, name: 'T262 US Equity ETF', market: 'US', currency: 'USD', type: 'etf', assetClass: 'equity' },
    { symbol: BND, name: 'T262 CA Bond ETF', market: 'CA', currency: 'CAD', type: 'etf', assetClass: 'bond' },
    { symbol: 'T262MYSTERY.US', name: 'T262 未分类', market: 'US', currency: 'USD', type: 'etf', assetClass: null }
  ]);
  createdAssetIds.push(...assets.map(asset => asset._id));

  const prices = await Price.create([
    { symbol: VTI, price: 120, currency: 'USD', market: 'US', timestamp: new Date(now - 3600_000) },
    { symbol: BND, price: 60, currency: 'CAD', market: 'CA', timestamp: new Date(now - 3600_000) }
  ]);

  const portfolio = await new Portfolio({ name: PORTFOLIO_NAME, currency: 'CAD', type: '稳健' }).save();
  portfolioId = String(portfolio._id);
  await updateStrategy(portfolioId, {
    activeLevel: 'asset_class',
    assetClassTargets: [
      { symbol: 'equity', targetRatio: 50 }, { symbol: 'bond', targetRatio: 20 },
      { symbol: 'gold', targetRatio: 0 }, { symbol: 'cash', targetRatio: 30 }
    ],
    assetTargets: [],
    rules: {
      absolute: { enabled: true, value: 5 },
      relative: { enabled: false, value: 10 },
      interval: { enabled: true, value: 60 }
    }
  });

  const account = await SourceAccount.create({
    broker: 'questrade', accountKeyHash: 't262'.padEnd(64, '0'), alias: '验收账户 262', portfolioId
  });
  accountId = String(account._id);

  const day = new Date(now - 86400_000);
  await Transaction.create([
    {
      sourceAccountId: accountId, symbol: VTI, assetType: 'etf', market: 'US', currency: 'USD',
      action: 'buy', quantity: 10, price: 100, fee: 0, date: day
    },
    {
      sourceAccountId: accountId, symbol: BND, assetType: 'etf', market: 'CA', currency: 'CAD',
      action: 'buy', quantity: 20, price: 50, fee: 0, date: day
    },
    { sourceAccountId: accountId, action: 'cash_in', currency: 'USD', cashCurrency: 'USD', cashAmount: 2000, date: day },
    { sourceAccountId: accountId, action: 'cash_in', currency: 'CAD', cashCurrency: 'CAD', cashAmount: 2000, date: day }
  ]);
}

test.before(async () => {
  await mongoose.connect(resolveTestDbUri(), { serverSelectionTimeoutMS: 8000 });
  installAdminSession();
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  await createFixture();
});

test.after(async () => {
  uninstallSessionStub();
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  if (portfolioId) await PortfolioCheckRecord.deleteMany({ portfolioId });
  if (accountId) await Transaction.deleteMany({ sourceAccountId: accountId });
  if (accountId) await SourceAccount.deleteOne({ _id: accountId });
  if (portfolioId) await Portfolio.deleteOne({ _id: portfolioId });
  await Price.deleteMany({ symbol: { $in: [VTI, BND, 'T262MYSTERY.US'] } });
  if (createdAssetIds.length) await Asset.deleteMany({ _id: { $in: createdAssetIds } });
  await mongoose.disconnect();
});

test('手动检查：保存快照并只新增一条检查记录；不写 RB-12 / 买卖建议 / 流水', async (t) => {
  stubLatestRates(t, { USD: 7, CAD: 5 });
  const countsBefore = {
    checks: await PortfolioCheckRecord.countDocuments({ portfolioId }),
    events: await AlertEvent.countDocuments({ portfolioId }),
    rebalance: await RebalanceRecord.countDocuments({ portfolioId }),
    transactions: await Transaction.countDocuments({ sourceAccountId: accountId })
  };

  const created = await call('POST', `/api/portfolios/${portfolioId}/check-records`);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const record = created.body.data;
  assert.equal(record.source, 'MANUAL');
  assert.equal(record.title, '手动检查配置偏离');
  assert.equal(record.reviewed, false);
  assert.equal(record.reviewedAt, null);
  assert.equal(record.timeZone, 'America/Toronto');
  assert.ok(Array.isArray(record.reasonSummary) || typeof record.reasonSummary === 'string');
  assert.match(record.reasonSummary, /股票类.*低配/);
  assert.equal(record.snapshot.total, 5280);
  assert.deepEqual(record.snapshot.rows.map(row => [row.symbol, row.target, row.actual]), [
    ['equity', 50, 31.8182],
    ['bond', 20, 22.7273],
    ['cash', 30, 45.4545]
  ]);
  assert.deepEqual(record.snapshot.rows.map(row => row.hits), [['absolute'], [], ['absolute']]);
  assert.equal(record.snapshot.triggers.length, 2);
  assert.equal(record.snapshot.verdict, '存在超阈项目');
  assert.equal(record.snapshot.hasTargets, true);
  assert.equal(record.snapshot.currency, 'CAD');
  assert.deepEqual(record.snapshot.review, { label: '每 60 天', note: '定期复查已开启' });

  const countsAfter = {
    checks: await PortfolioCheckRecord.countDocuments({ portfolioId }),
    events: await AlertEvent.countDocuments({ portfolioId }),
    rebalance: await RebalanceRecord.countDocuments({ portfolioId }),
    transactions: await Transaction.countDocuments({ sourceAccountId: accountId })
  };
  assert.equal(countsAfter.checks, countsBefore.checks + 1);
  assert.equal(countsAfter.events, countsBefore.events);
  assert.equal(countsAfter.rebalance, countsBefore.rebalance);
  assert.equal(countsAfter.transactions, countsBefore.transactions);
});

test('列表倒序 + 日终样本来源与复查状态；详情回读快照不随行情/配置变化', async (t) => {
  stubLatestRates(t, { USD: 7, CAD: 5 });
  // 已有上一测试创建的手动记录；补充一条更早的日终样本（已复查）
  const [manualBefore] = (await PortfolioCheckRecord.find({ portfolioId }).sort({ checkedAt: -1, _id: -1 }).limit(1).lean());
  const dailyCheckedAt = new Date(Date.now() - 3600_000);
  const daily = await PortfolioCheckRecord.create({
    portfolioId,
    source: 'DAILY',
    checkedAt: dailyCheckedAt,
    timeZone: 'America/Toronto',
    title: '股票类和现金类超出偏离阈值',
    verdict: '存在超阈项目',
    reviewedAt: new Date(dailyCheckedAt.getTime() + 60_000),
    snapshot: { ...manualBefore.snapshot, source: 'DAILY' }
  });
  const detailBefore = await call('GET', `/api/portfolios/${portfolioId}/check-records/${manualBefore._id}`);
  assert.equal(detailBefore.status, 200);
  const originalSnapshot = structuredClone(detailBefore.body.data.snapshot);

  // 改变报价（VTI 从 120 → 200）与策略目标（equity 10 / bond 10 / cash 80）
  await Price.create({
    symbol: VTI, price: 200, currency: 'USD', market: 'US', timestamp: new Date(Date.now() - 1000)
  });
  await updateStrategy(portfolioId, {
    activeLevel: 'asset_class',
    assetClassTargets: [
      { symbol: 'equity', targetRatio: 10 }, { symbol: 'bond', targetRatio: 10 },
      { symbol: 'gold', targetRatio: 0 }, { symbol: 'cash', targetRatio: 80 }
    ],
    assetTargets: [],
    rules: {
      absolute: { enabled: true, value: 5 },
      relative: { enabled: false, value: 10 },
      interval: { enabled: true, value: 60 }
    }
  });
  const second = await call('POST', `/api/portfolios/${portfolioId}/check-records`);
  assert.equal(second.status, 201);
  assert.notEqual(second.body.data.snapshot.total, originalSnapshot.total);

  // 旧记录详情保持首次保存值
  const detailAfter = await call('GET', `/api/portfolios/${portfolioId}/check-records/${manualBefore._id}`);
  assert.equal(detailAfter.status, 200);
  assert.deepEqual(detailAfter.body.data.snapshot, originalSnapshot);

  const list = await call('GET', `/api/portfolios/${portfolioId}/check-records?page=1&pageSize=20`);
  assert.equal(list.status, 200);
  assert.equal(list.body.data.length, 3);
  assert.equal(list.body.data[0].id, second.body.data.id);
  assert.equal(list.body.data[0].source, 'MANUAL');
  assert.equal(list.body.data[1].id, String(manualBefore._id));
  const dailyRow = list.body.data.find(item => item.id === String(daily._id));
  assert.equal(dailyRow.source, 'DAILY');
  assert.equal(dailyRow.reviewed, true);
  assert.ok(dailyRow.reviewedAt);
  assert.ok(dailyRow.reasonSummary.includes('股票类'));

  const summary = await call('GET', `/api/portfolios/${portfolioId}/check-records/summary`);
  assert.equal(summary.status, 200);
  assert.equal(summary.body.data.timeZone, 'America/Toronto');
  assert.equal(summary.body.data.targetConfig.label, '按资产大类');
  assert.equal(summary.body.data.targetConfig.note, '3 项 · 合计 100%');
  assert.deepEqual(summary.body.data.review, { label: '每 60 天', note: '定期复查已开启' });
  assert.equal(summary.body.data.latestReminder.id, String(daily._id));
  assert.equal(summary.body.data.latestReminder.title, '股票类和现金类超出偏离阈值');
});

test('非法/不存在的组合与检查记录返回 400/404', async () => {
  const badPortfolio = await call('GET', '/api/portfolios/not-an-id/check-records');
  assert.equal(badPortfolio.status, 400);
  const missingPortfolio = await call('GET', '/api/portfolios/64b0000000000000000009ff/check-records');
  assert.equal(missingPortfolio.status, 404);
  const badRecord = await call('GET', `/api/portfolios/${portfolioId}/check-records/not-an-id`);
  assert.equal(badRecord.status, 400);
  const missingRecord = await call('GET', `/api/portfolios/${portfolioId}/check-records/64b0000000000000000008ff`);
  assert.equal(missingRecord.status, 404);
});
