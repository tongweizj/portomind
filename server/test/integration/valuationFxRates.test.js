// server/test/integration/valuationFxRates.test.js
// TASK-177：家庭估值取汇率 = 交易日历同一笔报价（同日 Valet → er-api → H.10 → 人工；仅同步日期的旧记录不参与）。
// 固定时钟（computeFamilySummary 的 now）+ 内存 FxRate；业务路径（取值、折算、汇总）走真实代码。
// 覆盖 US-007/AC-05、AC-19~23 的估值接入；每例断言金额，并断言保留的币种/汇率/实际报价日期/来源。
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.LOG_DIR = '/tmp/portomind-valuation-fx-test-logs';

const Portfolio = require('@portomind/shared/models/portfolio');
const Transaction = require('@portomind/shared/models/transaction');
const RebalanceRecord = require('@portomind/shared/models/rebalanceRecord');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const marketData = require('@portomind/shared/services/marketData.service');
const fxRateService = require('@portomind/shared/services/fxRate.service');
const { computeFamilySummary } = require('@portomind/shared/services/familySummary.service');
const { useFxStore } = require('../helpers/fxStore');

const MONDAY_NOON = new Date('2026-12-14T17:00:00Z');
const day = value => new Date(`${value}T00:00:00.000Z`);
const quote = (currency, date, source, rateToCny) => ({ currency, date: day(date), source, rateToCny, dateBasis: 'quote' });

/** 单户：持有 `quantity` 份 `symbol`（分红再投取得，现金变动为 0 = 有依据的零现金），现价 `price`。金额 = quantity × price（原币）。 */
function holdOne(t, { symbol, currency, quantity, price }) {
  const accountId = '64b0000000000000000000d2';
  const query = rows => ({ sort: () => query(rows), limit: () => query(rows), lean: async () => rows });
  t.mock.method(Portfolio, 'find', () => query([]));
  t.mock.method(SourceAccount, 'find', () => query([{ _id: accountId, alias: '合成账户', portfolioId: null }]));
  t.mock.method(Transaction, 'find', filter => query(filter.sourceAccountId
    ? [{ sourceAccountId: accountId, symbol, currency, action: 'div_reinvest', cashAmount: 0, cashCurrency: currency, quantity, price, date: new Date('2026-01-05') }]
    : []));
  t.mock.method(RebalanceRecord, 'find', () => query([]));
  t.mock.method(marketData, 'getLatestPriceDetails', async () => ({ [symbol]: { price, stale: false } }));
}

const cad4000 = t => holdOne(t, { symbol: 'XIU.TO', currency: 'CAD', quantity: 100, price: 40 });

test('同日来源切换：先只有 er-api 备份 5.20 得 ¥20,800，同日 Valet 5.25 入库后重算得 ¥21,000，并记下实际来源', async (t) => {
  const store = useFxStore(t, [quote('CAD', '2026-12-14', 'er-api', 5.2)]);
  cad4000(t);

  const before = await computeFamilySummary({ now: MONDAY_NOON });
  assert.equal(before.totalCny, 20800);
  assert.deepEqual(
    (({ currency, rateToCny, date, source }) => ({ currency, rateToCny, date, source }))(before.fxRateQuotes.CAD),
    { currency: 'CAD', rateToCny: 5.2, date: '2026-12-14', source: 'er-api' }
  );

  store.push(quote('CAD', '2026-12-14', 'valet', 5.25));
  const after = await computeFamilySummary({ now: MONDAY_NOON });
  assert.equal(after.totalCny, 21000);
  assert.equal(after.fxRateQuotes.CAD.source, 'valet');
  assert.equal(after.fxRateQuotes.CAD.rateToCny, 5.25);
  assert.equal(after.fxRates.CAD, 5.25, '汇总里的折算汇率与记录的报价是同一笔');
});

test('同日仅 H.10 5.20 与人工并存取 H.10 得 ¥20,800；仅人工 5.10 得 ¥20,400', async (t) => {
  const store = useFxStore(t, [quote('CAD', '2026-12-14', 'h10', 5.2), quote('CAD', '2026-12-14', 'manual', 5.3)]);
  cad4000(t);
  const both = await computeFamilySummary({ now: MONDAY_NOON });
  assert.equal(both.totalCny, 20800);
  assert.equal(both.fxRateQuotes.CAD.source, 'h10');

  store.length = 0;
  store.push(quote('CAD', '2026-12-14', 'manual', 5.1));
  const manualOnly = await computeFamilySummary({ now: MONDAY_NOON });
  assert.equal(manualOnly.totalCny, 20400);
  assert.equal(manualOnly.fxRateQuotes.CAD.source, 'manual');
});

test('较新的人工报价：今天人工 5.30 优先于昨天 Valet/H.10，得 ¥21,200', async (t) => {
  useFxStore(t, [quote('CAD', '2026-12-13', 'valet', 5.25), quote('CAD', '2026-12-13', 'h10', 5.2), quote('CAD', '2026-12-14', 'manual', 5.3)]);
  cad4000(t);
  const result = await computeFamilySummary({ now: MONDAY_NOON });
  assert.equal(result.totalCny, 21200);
  assert.deepEqual([result.fxRateQuotes.CAD.date, result.fxRateQuotes.CAD.source], ['2026-12-14', 'manual']);
});

test('仅有同步日期的旧 er-api 不参与采用：沿用昨天 Valet 5.25 得 ¥21,000，旧记录仍留库', async (t) => {
  const store = useFxStore(t, [
    { currency: 'CAD', date: day('2026-12-14'), source: 'er-api', rateToCny: 5.2 }, // 存量：无 dateBasis → 日期是同步日
    quote('CAD', '2026-12-13', 'valet', 5.25)
  ]);
  cad4000(t);
  const result = await computeFamilySummary({ now: MONDAY_NOON });
  assert.equal(result.totalCny, 21000);
  assert.deepEqual([result.fxRateQuotes.CAD.date, result.fxRateQuotes.CAD.source, result.fxRateQuotes.CAD.dateBasis], ['2026-12-13', 'valet', 'quote']);
  assert.equal(store.length, 2);
  assert.ok(store.some(doc => doc.source === 'er-api' && doc.rateToCny === 5.2), '旧记录原样保留');
});

test('周末回退：周六、周日、周一都没有美元报价，取周五 Valet 7.10，1,000 美元折 ¥7,100', async (t) => {
  useFxStore(t, [quote('USD', '2026-12-11', 'valet', 7.1)]);
  holdOne(t, { symbol: 'VOO', currency: 'USD', quantity: 2, price: 500 });
  for (const now of ['2026-12-12T17:00:00Z', '2026-12-13T17:00:00Z', '2026-12-14T17:00:00Z']) {
    const result = await computeFamilySummary({ now: new Date(now) });
    assert.equal(result.totalCny, 7100, now);
    assert.deepEqual([result.fxRateQuotes.USD.date, result.fxRateQuotes.USD.rateToCny], ['2026-12-11', 7.1], now);
  }
});

test('查询时点之后的报价不参与：10:00 查询看不到当天稍后入库的 Valet', async (t) => {
  useFxStore(t, [quote('CAD', '2026-12-13', 'valet', 5.25), quote('CAD', '2026-12-15', 'valet', 5.4)]);
  cad4000(t);
  const result = await computeFamilySummary({ now: MONDAY_NOON });
  assert.equal(result.totalCny, 21000);
  assert.equal(result.fxRateQuotes.CAD.date, '2026-12-13');
});

test('只剩同步日期记录不能充当有效报价：折算不计入并保留仅供参考的 sync 记录；人民币不查汇率、缺汇率的币种不列出', async (t) => {
  useFxStore(t, [{ currency: 'CAD', date: day('2026-12-13'), source: 'er-api', rateToCny: 5.2 }]);
  cad4000(t);
  const result = await computeFamilySummary({ now: MONDAY_NOON });
  assert.equal(result.totalCny, null);
  assert.deepEqual(result.missing.map(item => [item.currency, item.code]), [['CAD', 'FX_RATE_MISSING']]);
  assert.equal(result.fxRateQuotes.CAD.rateStatus, 'missing');
  assert.equal(result.fxRateQuotes.CAD.rateToCny, null);
  // 周一当地 12:00（16:30 截止前）：missing.requiredDate 取最近已到截止点的发布日 12-11（周五）
  assert.deepEqual(
    [result.fxRateQuotes.CAD.requiredDate, result.fxRateQuotes.CAD.referenceQuote.date, result.fxRateQuotes.CAD.referenceQuote.dateBasis],
    ['2026-12-11', '2026-12-13', 'sync']
  );
  assert.equal(result.fxRateQuotes.USD, undefined);
  assert.equal(result.fxRateQuotes.CNY, undefined);
});

test('getLatestRateQuotes 同日报价与 getRateAsOf 同一笔（日历与估值不分叉），并带统一有效性字段', async (t) => {
  useFxStore(t, [
    quote('USD', '2026-12-11', 'er-api', 7.0), quote('USD', '2026-12-11', 'valet', 7.1),
    quote('USD', '2026-12-10', 'manual', 6.9)
  ]);
  const asOf = await fxRateService.getRateAsOf('USD', MONDAY_NOON);
  const latest = (await fxRateService.getLatestRateQuotes(MONDAY_NOON)).USD;
  const core = ({ currency, date, rateToCny, source, sourceLabel, isBackup, dateBasis }) =>
    ({ currency, date, rateToCny, source, sourceLabel, isBackup, dateBasis });
  assert.deepEqual(core(latest), core(asOf));
  assert.equal(latest.rateStatus, 'carried');
  assert.equal(latest.requiredDate, '2026-12-14');
  assert.equal(latest.rateDirection, 'toCny');
  assert.equal(latest.referenceQuote, null);
  assert.equal((await fxRateService.getLatestRates(MONDAY_NOON)).USD, 7.1);
});
