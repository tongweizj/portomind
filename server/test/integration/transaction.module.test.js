const test = require('node:test');
const assert = require('node:assert/strict');

const Transaction = require('@portomind/shared/models/transaction');
const Portfolio = require('@portomind/shared/models/portfolio');
const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const transactionService = require('@portomind/shared/services/transaction.service');
const { calculatePositions } = require('@portomind/shared/services/transaction/positionCalculator');
const { deletePortfolioCascade } = require('@portomind/shared/services/portfolio/deletePortfolio');

const portfolioId = '64b000000000000000000010';
const transactionId = '64b000000000000000000011';
const original = {
  transactionFind: Transaction.find,
  transactionCount: Transaction.countDocuments,
  transactionDeleteMany: Transaction.deleteMany,
  portfolioFindById: Portfolio.findById,
  portfolioDelete: Portfolio.findByIdAndDelete,
  rebalanceDeleteMany: RebalanceRecord.deleteMany
};

test.afterEach(() => {
  Transaction.find = original.transactionFind;
  Transaction.countDocuments = original.transactionCount;
  Transaction.deleteMany = original.transactionDeleteMany;
  Portfolio.findById = original.portfolioFindById;
  Portfolio.findByIdAndDelete = original.portfolioDelete;
  RebalanceRecord.deleteMany = original.rebalanceDeleteMany;
});

function transaction(overrides = {}) {
  return {
    _id: overrides._id || transactionId,
    portfolioId,
    symbol: 'VTI',
    assetType: 'etf',
    market: 'US',
    currency: 'USD',
    action: 'buy',
    quantity: 10,
    price: 100,
    date: new Date('2026-01-01T12:00:00Z'),
    ...overrides
  };
}

test('移动平均成本规则正确处理买入和卖出', () => {
  const positions = calculatePositions([
    transaction({ _id: '1', quantity: 10, price: 100 }),
    transaction({ _id: '2', quantity: 10, price: 200, date: new Date('2026-01-02T12:00:00Z') }),
    transaction({ _id: '3', action: 'sell', quantity: 5, price: 180, date: new Date('2026-01-03T12:00:00Z') })
  ]);
  assert.equal(positions[0].quantity, 15);
  assert.equal(positions[0].totalCost, 2250);
  assert.equal(positions[0].avgCost, 150);
  assert.equal(positions[0].realizedPnl, 150);
});

test('修改或删除交易会按新账本重新计算持仓', () => {
  const buy = transaction({ _id: '1', quantity: 10 });
  const sell = transaction({ _id: '2', action: 'sell', quantity: 4, price: 120, date: new Date('2026-01-02T12:00:00Z') });
  assert.equal(calculatePositions([buy, sell])[0].quantity, 6);
  assert.equal(calculatePositions([buy, { ...sell, quantity: 2 }])[0].quantity, 8);
  assert.equal(calculatePositions([buy])[0].quantity, 10);
});

test('交易列表统一按日期和 id 倒序并执行分页；组合筛选按当前成员账户', async (t) => {
  const accountId = '64b000000000000000000012';
  t.mock.method(SourceAccount, 'find', (query) => {
    assert.deepEqual(query, { portfolioId });
    return { select: () => ({ lean: async () => [{ _id: accountId }] }) };
  });
  let sort;
  let skip;
  let limit;
  Transaction.countDocuments = async query => {
    // TASK-094：列表排除导入 pending 行
    assert.deepEqual(query, { sourceAccountId: { $in: [accountId] }, symbol: 'VTI', status: { $ne: 'pending' } });
    return 21;
  };
  Transaction.find = () => ({
    sort(value) { sort = value; return this; },
    skip(value) { skip = value; return this; },
    limit(value) { limit = value; return Promise.resolve([]); }
  });

  const result = await transactionService.getTransactions({
    portfolioId,
    symbol: 'vti',
    page: 2,
    pageSize: 10
  });
  assert.deepEqual(sort, { date: -1, _id: -1 });
  assert.equal(skip, 10);
  assert.equal(limit, 10);
  assert.equal(result.total, 21);
});

test('删除组合级联删除再平衡记录并释放成员，不删除任何流水', async (t) => {
  Portfolio.findById = async () => ({ _id: portfolioId, name: 'Core' });
  Transaction.deleteMany = async () => assert.fail('不得删除流水');
  t.mock.method(Transaction, 'countDocuments', async () => 0);
  t.mock.method(SourceAccount, 'updateMany', async () => ({ modifiedCount: 1 }));
  RebalanceRecord.deleteMany = async () => ({ deletedCount: 2 });
  Portfolio.findByIdAndDelete = async () => ({ _id: portfolioId });

  const result = await deletePortfolioCascade(portfolioId);
  assert.equal(result.deletedRebalanceRecords, 2);
});
