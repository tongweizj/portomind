"use strict";
// #235（Spec #232）缺项定位与补齐后重算：GET /api/family/day 的缺项带影响与核对入口；经已有写入接口补齐后，
// 同一日期重新查询得到新金额与新依据。真实 Express + 认证闸门 + 一次性 mongod；样本见 helpers/householdDaySample.js。
process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-family-day-logs');
process.env.SCHEDULER_TIMEZONE = 'America/Toronto';
process.env.MARKET_TIMEZONE = 'America/Toronto';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const app = require('../../app');
const { startMongod, available } = require('../../../cron-worker/test/helpers/disposableMongod');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { IDS, SAMPLE_DATE, seedHouseholdDaySample, fxRow } = require('../helpers/householdDaySample');
const Asset = require('@portomind/shared/models/asset');
const FxRate = require('@portomind/shared/models/fxRate');
const Price = require('@portomind/shared/models/price');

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
beforeEach(async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T15:00:00Z') });
  await Promise.all(Object.values(mongoose.connection.collections).map(collection => collection.deleteMany({})));
  await seedHouseholdDaySample();
});

async function call(method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body)
  });
  const payload = await response.json();
  assert.ok(response.ok, JSON.stringify(payload));
  return payload.data;
}
const day = date => call('GET', `/api/family/day?date=${date}`);
const enterPrice = async (symbol, date, price) => {
  const asset = await Asset.findOne({ symbol }).lean();
  return call('POST', `/api/assets/${asset._id}/manual-prices`, { date, price, expectedPrice: null });
};
const accountOf = (data, id) => data.valuation.accounts.find(item => item.accountId === id);
const holdingOf = (data, id, symbol) => accountOf(data, id).holdings.find(item => item.symbol === symbol);
const rowOf = (data, id, currency) => accountOf(data, id).byCurrency.find(item => item.currency === currency);
const rateOf = row => [row.rate, row.rateDate, row.rateSource, row.rateStatus];
const fixesOf = data => data.valuation.gaps.map(gap => [gap.code, gap.accountId, gap.impact, gap.fix]);
const price = (symbol, date) => ({ kind: 'price', symbol, date });

test('缺价日：已知金额保留，缺项带影响范围与核对入口', async () => {
  // 补齐 10-14 同日汇率，隔离缺价缺项（参考汇率有效性由专门用例覆盖）
  await FxRate.insertMany([fxRow('CAD', '2026-10-14', 5.99), fxRow('USD', '2026-10-14', 7.99)]);
  const data = await day('2026-10-14');
  assert.deepEqual([data.valuation.totalCny, data.valuation.incomplete], [69484, true]);
  // 汇率的提示见下一条
  assert.deepEqual(fixesOf(data).filter(([code]) => !code.startsWith('FX_')), [
    ['PRICE_OVERDUE', IDS.tfsa, 'unit', price('VTI.US', '2026-10-14')],
    // 只是提示：沿用价照常计入
    ['PRICE_CALENDAR_UNCONFIRMED', IDS.tfsa, 'none', { kind: 'calendar', date: '2026-10-14' }],
    ['PRICE_OVERDUE', IDS.usd, 'unit', price('AAPL.US', '2026-10-14')]
  ]);
});

test('经手工价格接口逐个补齐后，同一日期的金额与报价依据一起更新；仍有缺项时仍不完整', async () => {
  await FxRate.insertMany([fxRow('CAD', '2026-10-14', 5.99), fxRow('USD', '2026-10-14', 7.99)]);
  await enterPrice('VTI.US', '2026-10-14', 320);
  const partly = await day('2026-10-14');
  const vti = holdingOf(partly, IDS.tfsa, 'VTI.US');
  assert.deepEqual([partly.date, vti.price, vti.priceDate, vti.priceSource, vti.priceStatus], ['2026-10-14', 320, '2026-10-14', 'MANUAL', 'current']);
  // (10 × 320 + 2000) × 7.99 = 41,548.00
  assert.deepEqual([accountOf(partly, IDS.tfsa).cnyValue, partly.valuation.totalCny, partly.valuation.incomplete], [105042, 111032, true]);

  await enterPrice('AAPL.US', '2026-10-14', 260);
  const full = await day('2026-10-14');
  // (5 × 260 + 1500) × 7.99 = 22,372.00
  assert.deepEqual([full.valuation.totalCny, full.valuation.incomplete], [133404, false]);
});

test('缺参考汇率：经汇率录入接口按所选历史日期补录后，该日折算更新', async () => {
  await FxRate.deleteMany({ currency: 'CAD' });
  const before = await day(SAMPLE_DATE);
  // 10-12 感恩节（Valet 停发）：缺项指向最近已到截止点的发布日 10-09
  assert.deepEqual(before.valuation.gaps.find(gap => gap.accountId === IDS.rrsp).fix, { kind: 'fx', currency: 'CAD', date: '2026-10-09' });
  assert.equal(accountOf(before, IDS.rrsp).cnyValue, null);

  await call('PUT', '/api/family/fx/rates/CAD', { rateToCny: 5.25, date: SAMPLE_DATE });
  const after = await day(SAMPLE_DATE);
  const cad = rowOf(after, IDS.rrsp, 'CAD');
  assert.deepEqual([cad.rate, cad.rateDate, cad.rateSource, cad.cnyValue, after.date], [5.25, SAMPLE_DATE, 'manual', 5250, SAMPLE_DATE]);
});

test('完全没有报价：补录日期指向所选日之前最后一个应有收盘的日期', async () => {
  await Price.deleteMany({ symbol: 'AAPL.US' });
  const sunday = await day('2026-10-11');
  assert.deepEqual(sunday.valuation.gaps.find(gap => gap.code === 'PRICE_MISSING').fix, price('AAPL.US', '2026-10-09'));
  await enterPrice('AAPL.US', '2026-10-09', 240);
  const filled = await day('2026-10-11');
  assert.equal(holdingOf(filled, IDS.usd, 'AAPL.US').price, 240);
  assert.equal(filled.valuation.gaps.some(gap => gap.accountId === IDS.usd), false);
});

test('计划停发日的沿用是确定读数（不再标作待核实），并保留原报价日', async () => {
  const data = await day(SAMPLE_DATE);
  assert.deepEqual(fixesOf(data), []);
  assert.deepEqual(rateOf(rowOf(data, IDS.tfsa, 'CAD')), [5.2, '2026-10-09', 'valet', 'carried']);
  assert.deepEqual(rateOf(rowOf(data, IDS.rrsp, 'CAD')), [5.2, '2026-10-09', 'valet', 'carried']);
});

test('结算待核对与成本待核对进入估值缺项：说明影响并指向账本', async () => {
  const Transaction = require('@portomind/shared/models/transaction');
  const SourceAccount = require('@portomind/shared/models/sourceAccount');
  await Transaction.updateOne({ sourceAccountId: IDS.usd, action: 'buy' }, { $unset: { settlementDate: 1 } });
  await SourceAccount.updateOne({ _id: IDS.rrsp }, {
    $set: {
      opening: {
        state: 'active', revision: 1, statementDate: '2026-09-30', positionsComplete: true, cashComplete: true,
        positions: [{ symbol: 'VTI.US', assetType: 'etf', market: 'US', currency: 'USD', quantity: 1, cost: { amount: null, currency: null } }],
        cash: [{ currency: 'CAD', amount: 1000 }]
      }
    }
  });
  await Transaction.create({
    sourceAccountId: IDS.rrsp, action: 'buy', symbol: 'XIU.TO', assetType: 'etf', market: 'CA', currency: 'CAD',
    quantity: 1, price: 40, fee: 0, date: new Date('2026-09-29T00:00:00Z'), dateKind: 'date', sequence: 99
  });
  const data = await day(SAMPLE_DATE);
  const found = code => data.valuation.gaps.filter(gap => gap.code === code)
    .map(gap => [gap.accountId, gap.symbol ?? gap.currency, gap.impact, gap.fix.kind]);
  assert.deepEqual(found('SETTLEMENT_UNKNOWN'), [[IDS.usd, 'USD', 'none', 'ledger']]);
  assert.deepEqual(found('OPENING_SETTLEMENT_UNCONFIRMED'), [[IDS.rrsp, 'CAD', 'none', 'ledger']]);
  assert.deepEqual(found('COST_UNKNOWN'), [[IDS.rrsp, 'VTI.US', 'none', 'ledger']]);
});

test('账本缺项指向账户账本', async () => {
  const data = await day('2026-08-01');
  assert.deepEqual(fixesOf(data).filter(([, id]) => id === IDS.rrsp), [['LEDGER_UNVERIFIED', IDS.rrsp, 'account', { kind: 'ledger' }]]);
});
