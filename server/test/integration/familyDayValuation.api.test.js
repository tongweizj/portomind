"use strict";
// #234（Spec #232）家庭资产日历按日估值：GET /api/family/day 的 valuation。真实 Express + 认证闸门 + 一次性 mongod；
// 固定样本见 helpers/householdDaySample.js，期望值手工复算。
process.env.LOG_DIR = require('node:path').join(require('node:os').tmpdir(), 'portomind-family-day-logs');
process.env.SCHEDULER_TIMEZONE = 'America/Toronto';
process.env.MARKET_TIMEZONE = 'America/Toronto';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const app = require('../../app');
const { startMongod, available } = require('../../../cron-worker/test/helpers/disposableMongod');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');
const { IDS, SAMPLE_DATE, seedHouseholdDaySample, priceRow, fxRow } = require('../helpers/householdDaySample');
const FxRate = require('@portomind/shared/models/fxRate');
const MarketDayStatus = require('@portomind/shared/models/marketDayStatus');
const Price = require('@portomind/shared/models/price');
const SourceAccount = require('@portomind/shared/models/sourceAccount');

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
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map(collection => collection.deleteMany({})));
  process.env.SCHEDULER_TIMEZONE = 'America/Toronto';
  await seedHouseholdDaySample();
});

async function day(date) {
  const response = await fetch(`${base}/api/family/day?date=${date}`, { headers: authHeaders() });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.data;
}
const clock = (t, iso = '2026-12-15T15:00:00Z') => t.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });
const accountOf = (data, id) => data.valuation.accounts.find(item => item.accountId === id);
const holdingOf = (data, id, symbol) => accountOf(data, id).holdings.find(item => item.symbol === symbol);
const currencyOf = (data, id, currency) => accountOf(data, id).byCurrency.find(item => item.currency === currency);
const quoteOf = holding => [holding.price, holding.priceDate, holding.priceStatus];
const rateOf = row => [row.rate, row.rateDate, row.rateSource, row.rateStatus];
const gapsOf = data => data.valuation.gaps.map(gap => [gap.code, gap.accountId, gap.symbol ?? null, gap.currency ?? null]);
const dropPrice = (symbol, date) => Price.deleteMany({ symbol, timestamp: priceRow(symbol, date, 1).timestamp });

test('美股开市、加股休市：逐户与家庭人民币金额按当日适用收盘价和参考汇率复算', async (t) => {
  clock(t);
  const data = await day(SAMPLE_DATE);

  assert.deepEqual([data.valuation.totalCny, data.valuation.incomplete], [115834.4, false]);
  // 10-12 为 Valet 计划停发日（感恩节）：最近发布日 10-09 的 CAD 报价仍有效，沿用并保留原报价日
  assert.deepEqual(gapsOf(data), []);
  assert.equal(currencyOf(data, IDS.tfsa, 'CAD').rateStatus, 'carried');
  assert.deepEqual([IDS.tfsa, IDS.rrsp, IDS.usd].map(id => accountOf(data, id).cnyValue), [91054.4, 5200, 19580]);
  assert.deepEqual(data.valuation.portfolios.map(item => [item.portfolioId, item.cnyValue]),
    [[IDS.portfolio, 96254.4], [null, 19580]]);

  // 加股休市沿用 10-09 收盘价，美股用当日收盘价；次日价格与汇率不参与
  assert.deepEqual(quoteOf(holdingOf(data, IDS.tfsa, 'XIU.TO')), [40, '2026-10-09', 'carried']);
  assert.deepEqual(quoteOf(holdingOf(data, IDS.tfsa, 'VTI.US')), [312, '2026-10-12', 'current']);
  assert.deepEqual(rateOf(currencyOf(data, IDS.tfsa, 'USD')), [7.12, '2026-10-12', 'er-api', 'current']);
  assert.deepEqual(rateOf(currencyOf(data, IDS.tfsa, 'CAD')), [5.2, '2026-10-09', 'valet', 'carried']);

  // 依据可复算：份额 × 单价 + 现金，再乘汇率
  const usd = currencyOf(data, IDS.tfsa, 'USD');
  assert.deepEqual([holdingOf(data, IDS.tfsa, 'VTI.US').quantity, holdingOf(data, IDS.tfsa, 'VTI.US').marketValue, usd.holdingsValue, usd.cash, usd.amount, usd.cnyValue],
    [10, 3120, 3120, 2000, 5120, 36454.4]);
});

test('参考汇率与交易日历同一笔', async (t) => {
  clock(t);
  const data = await day(SAMPLE_DATE);
  const response = await fetch(`${base}/api/trading-calendar?year=2026&month=10`, { headers: authHeaders() });
  const calendar = (await response.json()).data.rows.find(row => row.date === SAMPLE_DATE);
  assert.equal(currencyOf(data, IDS.tfsa, 'USD').rate, calendar.rates.USD.rateToCny);
  assert.equal(currencyOf(data, IDS.tfsa, 'USD').rateSource, calendar.rates.USD.source);
});

test('应到未到：不计入总额、不按零，保留其余金额并指出账户、标的与币种', async (t) => {
  clock(t);
  await dropPrice('XIU.TO', '2026-10-13'); // 10-13 加股开市
  await dropPrice('VTI.US', '2026-10-13');
  await Price.create(priceRow('VTI.US', '2026-10-13', 320));
  const data = await day('2026-10-13');

  const xiu = holdingOf(data, IDS.tfsa, 'XIU.TO');
  assert.deepEqual([xiu.price, xiu.marketValue, xiu.priceStatus, xiu.expectedDate, xiu.lastQuote.price, xiu.lastQuote.date],
    [null, null, 'overdue', '2026-10-13', 40, '2026-10-09']);
  const tfsa = accountOf(data, IDS.tfsa);
  // USD：(10 × 320 + 2000) × 7.99 = 41,548.00
  assert.deepEqual([tfsa.cnyValue, tfsa.valuedCnyValue, tfsa.incomplete], [null, 41548, true]);
  assert.equal(currencyOf(data, IDS.tfsa, 'CAD').amount, null);
  assert.ok(gapsOf(data).some(gap => JSON.stringify(gap) === JSON.stringify(['PRICE_OVERDUE', IDS.tfsa, 'XIU.TO', 'CAD'])));
  assert.equal(data.valuation.incomplete, true);
  assert.ok(data.valuation.totalCny > 0);
});

test('完全没有价格或汇率：缺项逐项列出', async (t) => {
  clock(t);
  await Price.deleteMany({ symbol: 'AAPL.US' });
  await FxRate.deleteMany({ currency: 'CAD' });
  const data = await day(SAMPLE_DATE);
  assert.deepEqual(quoteOf(holdingOf(data, IDS.usd, 'AAPL.US')), [null, null, 'missing']);
  assert.deepEqual(rateOf(currencyOf(data, IDS.rrsp, 'CAD')), [null, null, null, 'missing']);
  assert.deepEqual(gapsOf(data).sort(), [
    ['FX_RATE_MISSING', IDS.rrsp, null, 'CAD'],
    ['FX_RATE_MISSING', IDS.tfsa, null, 'CAD'],
    ['PRICE_MISSING', IDS.usd, 'AAPL.US', 'USD']
  ].sort());
  assert.deepEqual([data.valuation.totalCny, accountOf(data, IDS.rrsp).cnyValue, accountOf(data, IDS.usd).cnyValue], [36454.4, null, null]);
});

test('汇率超过两个工作日没有新报价视为应到未到', async (t) => {
  clock(t);
  await FxRate.deleteMany({ currency: 'CAD' });
  await FxRate.create(fxRow('CAD', '2026-10-06', 5.1)); // 到 10-12 之间缺 10-07 / 08 / 09 / 12
  const data = await day(SAMPLE_DATE);
  const cad = currencyOf(data, IDS.rrsp, 'CAD');
  assert.deepEqual([cad.rate, cad.rateStatus, cad.lastRate.rate, cad.lastRate.date, cad.cnyValue], [null, 'overdue', 5.1, '2026-10-06', null]);
  assert.ok(gapsOf(data).some(gap => gap[0] === 'FX_RATE_OVERDUE' && gap[3] === 'CAD'));
});

test('开休市状态未确认（加股无日状态记录）：沿用最近报价并注明待核对，周末不算缺', async (t) => {
  clock(t);
  await MarketDayStatus.deleteMany({});
  const holiday = await day(SAMPLE_DATE);
  assert.deepEqual(quoteOf(holdingOf(holiday, IDS.tfsa, 'XIU.TO')), [40, '2026-10-09', 'unconfirmed']);
  assert.deepEqual([holiday.valuation.totalCny, holiday.valuation.incomplete], [115834.4, false]);
  assert.deepEqual(gapsOf(holiday).filter(([code]) => code.startsWith('PRICE')), [['PRICE_CALENDAR_UNCONFIRMED', IDS.tfsa, 'XIU.TO', 'CAD']]);
  // 10-11 为周日：不需要日状态记录也能确认是沿用
  const sunday = await day('2026-10-11');
  assert.equal(holdingOf(sunday, IDS.tfsa, 'XIU.TO').priceStatus, 'carried');
  // 只跨过周末的汇率沿用是确定的，不提示
  assert.deepEqual([currencyOf(sunday, IDS.rrsp, 'CAD').rateStatus, gapsOf(sunday).filter(([code]) => code.startsWith('FX_'))], ['carried', []]);

  // 连续多个工作日无法确认且无新报价时，不再沿用
  const later = await day('2026-10-30');
  assert.deepEqual(quoteOf(holdingOf(later, IDS.tfsa, 'XIU.TO')), [null, null, 'overdue']);
});

test('尚未结束的家庭日：盘中只用已收盘的价格；收盘后未到采集时点暂沿用', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-12T15:00:00Z') }); // 多伦多 11:00
  const morning = await day(SAMPLE_DATE);
  assert.equal(morning.finished, false);
  assert.deepEqual(quoteOf(holdingOf(morning, IDS.tfsa, 'VTI.US')), [310, '2026-10-09', 'carried']);

  t.mock.timers.setTime(new Date('2026-10-12T22:00:00Z').getTime()); // 18:00，美股已收盘
  await dropPrice('VTI.US', '2026-10-12');
  const evening = await day(SAMPLE_DATE);
  assert.deepEqual(quoteOf(holdingOf(evening, IDS.tfsa, 'VTI.US')), [310, '2026-10-09', 'awaiting']);
  assert.equal(evening.valuation.incomplete, false);
  assert.deepEqual(gapsOf(evening).filter(([code]) => code === 'PRICE_AWAITING'), [['PRICE_AWAITING', IDS.tfsa, 'VTI.US', 'USD']]);
  assert.deepEqual(quoteOf(holdingOf(evening, IDS.usd, 'AAPL.US')), [250, '2026-10-12', 'current']);
});

test('收盘归实际发生的家庭日：上海家庭时区下，美股 10-12 收盘属于 10-13', async (t) => {
  clock(t);
  process.env.SCHEDULER_TIMEZONE = 'Asia/Shanghai';
  const monday = await day('2026-10-12');
  assert.deepEqual(quoteOf(holdingOf(monday, IDS.tfsa, 'VTI.US')), [310, '2026-10-09', 'carried']);
  const tuesday = await day('2026-10-13');
  assert.deepEqual(quoteOf(holdingOf(tuesday, IDS.tfsa, 'VTI.US')), [312, '2026-10-12', 'current']);
});

test('账本没有依据的账户不按 0 计：保留其他账户金额；全部未知时总额为 null', async (t) => {
  clock(t);
  const EMPTY = '64b000000000000000000d04';
  await SourceAccount.create({ _id: EMPTY, alias: '空账户', portfolioId: null });
  const data = await day(SAMPLE_DATE);
  assert.deepEqual([accountOf(data, EMPTY).cnyValue, accountOf(data, EMPTY).incomplete], [null, true]);
  assert.deepEqual([data.valuation.totalCny, data.valuation.incomplete], [115834.4, true]);
  assert.deepEqual(gapsOf(data).filter(([, id]) => id === EMPTY), [['LEDGER_UNVERIFIED', EMPTY, null, null]]);
  assert.equal(data.valuation.portfolios.find(item => item.portfolioId === null).cnyValue, null);

  const before = await day('2026-08-01'); // 所有账户都还没有流水
  assert.deepEqual([before.valuation.totalCny, before.valuation.incomplete], [null, true]);
});

test('仅有同步日期的 er-api 记录不能参与估值：当天与历史日均缺汇率，sync 仅作参考', async (t) => {
  clock(t, '2026-10-12T22:00:00Z');
  await FxRate.deleteMany({ currency: 'CAD' });
  await FxRate.create({ currency: 'CAD', rateToCny: 5.3, date: new Date('2026-10-12T00:00:00Z'), source: 'er-api', dateBasis: 'sync' });
  const today = currencyOf(await day(SAMPLE_DATE), IDS.rrsp, 'CAD');
  assert.deepEqual([today.rate, today.rateBasis, today.rateStatus, today.cnyValue], [null, null, 'missing', null]);
  // 10-12 感恩节（Valet 停发）：missing.requiredDate 取最近已到截止点的发布日 10-09
  assert.deepEqual(
    [today.requiredDate, today.referenceQuote.date, today.referenceQuote.rateToCny, today.referenceQuote.dateBasis],
    ['2026-10-09', '2026-10-12', 5.3, 'sync']
  );
  const past = currencyOf(await day('2026-10-09'), IDS.rrsp, 'CAD');
  assert.deepEqual([past.rate, past.rateStatus, past.referenceQuote], [null, 'missing', null]);
});
