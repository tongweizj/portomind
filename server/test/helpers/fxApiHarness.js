// 汇率有效性 API 测试夹具（#253 / #254~#257）：真实 Express + 认证闸门 + 一次性隔离 mongod，
// 以及固定样本账本 / 报价种子。调用方先设置 LOG_DIR、SCHEDULER_TIMEZONE、MARKET_TIMEZONE 再引入本模块。
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const app = require('../../app');
const { startMongod, available } = require('../../../cron-worker/test/helpers/disposableMongod');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('./auth');
const FxRate = require('@portomind/shared/models/fxRate');
const Portfolio = require('@portomind/shared/models/portfolio');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');

const dayStart = date => new Date(`${date}T00:00:00.000Z`);

const quoteDoc = (currency, date, source, rateToCny, extra = {}) => ({
  currency, date: dayStart(date), source, rateToCny, dateBasis: 'quote', ...extra
});
const syncQuoteDoc = (currency, date, source, rateToCny) => ({
  currency, date: dayStart(date), source, rateToCny, dateBasis: 'sync'
});
const seedQuotes = rows => FxRate.insertMany(rows.map(([currency, date, source, rateToCny]) => quoteDoc(currency, date, source, rateToCny)));

/** 固定样本账本：每户若干原币现金入账（同一天入账，排序由 sequence 保持）。 */
async function seedCashLedger({ portfolioId, portfolioName = '长钱', day, accounts = [] }) {
  await Portfolio.create({ _id: portfolioId, name: portfolioName, currency: 'CAD' });
  const date = dayStart(day);
  let sequence = 0;
  for (const { id, alias, portfolioId: memberOf = portfolioId, cash = [] } of accounts) {
    await SourceAccount.create({ _id: id, alias, portfolioId: memberOf });
    if (cash.length) {
      await Transaction.insertMany(cash.map(([currency, cashAmount]) => ({
        sourceAccountId: id, action: 'cash_in', currency, cashCurrency: currency,
        cashAmount, date, dateKind: 'date', sequence: sequence++
      })));
    }
  }
}

/** 注册 before/after 钩子启动真实 Express + 认证 stub + 一次性 mongod；返回 { get, clear }。 */
function useMongodApi({ before, after }) {
  let server;
  let base;
  let mongod;
  before(async () => {
    assert.ok(available, '本用例需要本机 mongod（或 MONGOD_BIN）');
    installAdminSession();
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    mongod = await startMongod();
    await mongoose.connect(mongod.uri);
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  });
  after(async () => {
    uninstallSessionStub();
    server.close();
    await mongoose.disconnect();
    await mongod?.stop();
  });
  const clear = () => Promise.all(Object.values(mongoose.connection.collections)
    .map(collection => collection.deleteMany({})));
  async function get(path) {
    const response = await fetch(`${base}${path}`, { headers: authHeaders() });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.data;
  }
  return { get, clear };
}

const clock = (t, iso) => t.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });

module.exports = { quoteDoc, syncQuoteDoc, seedQuotes, seedCashLedger, useMongodApi, clock };
