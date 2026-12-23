// 家庭资产日历估值的固定样本（#234；#235 在同一组数据上验收「补齐后重算」）。合成数据，集成测试与浏览器走查共用。
// 样本日 2026-10-12：加拿大感恩节（加股休市、Valet 停发），美股照常开市。
//
//   券商账户        持仓 / 现金                              采用（10-12 日终）                    人民币
//   TFSA（长钱）    XIU.TO 100 股，CAD 6,500                 40（10-09 沿用），CAD 5.20（10-09）   10,500 × 5.20 = 54,600.00
//                   VTI.US 10 股，USD 2,000                  312（10-12），USD 7.12（10-12）        5,120 × 7.12 = 36,454.40
//   RRSP（长钱）    CAD 1,000                                CAD 5.20                               5,200.00
//   美元户（未分配）AAPL.US 5 股，USD 1,500                  250（10-12），USD 7.12                 2,750 × 7.12 = 19,580.00
//   长钱小计 96,254.40；家庭总额 115,834.40。
// 10-13 的价格与汇率用来证明不会取到下一日的数据。
const Asset = require('@portomind/shared/models/asset');
const FxRate = require('@portomind/shared/models/fxRate');
const MarketDayStatus = require('@portomind/shared/models/marketDayStatus');
const Portfolio = require('@portomind/shared/models/portfolio');
const Price = require('@portomind/shared/models/price');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');
const { dateBounds } = require('@portomind/shared/utils/marketTime');

const IDS = Object.freeze({
  portfolio: '64b000000000000000000c01',
  tfsa: '64b000000000000000000d01',
  rrsp: '64b000000000000000000d02',
  usd: '64b000000000000000000d03'
});
const SAMPLE_DATE = '2026-10-12';

const ASSETS = { 'XIU.TO': ['CA', 'CAD'], 'VTI.US': ['US', 'USD'], 'AAPL.US': ['US', 'USD'] };

/** 价格行：存储桶为 MARKET_TIMEZONE 的业务日零点（与 priceStorage 一致）。 */
const priceRow = (symbol, date, price) => ({
  symbol, market: ASSETS[symbol][0], currency: ASSETS[symbol][1], price, timestamp: dateBounds(date).start, source: 'HISTORY'
});
const fxRow = (currency, date, rateToCny, source = 'valet') => ({
  currency, rateToCny, source, date: new Date(`${date}T00:00:00.000Z`), dateBasis: 'quote'
});
const marketDayRow = (date, status, reason) => ({ market: 'CA', exchange: 'TSX', date, status, reason, source: 'MANUAL' });

async function seedHouseholdDaySample() {
  await Portfolio.create({ _id: IDS.portfolio, name: '长钱', currency: 'CAD' });
  await Asset.create(Object.entries(ASSETS).map(([symbol, [market, currency]]) =>
    ({ symbol, name: symbol, type: 'etf', market, currency, active: true })));
  await SourceAccount.create([
    { _id: IDS.tfsa, alias: 'TFSA', portfolioId: IDS.portfolio },
    { _id: IDS.rrsp, alias: 'RRSP', portfolioId: IDS.portfolio },
    { _id: IDS.usd, alias: '美元户', portfolioId: null }
  ]);
  let sequence = 0;
  const day = date => new Date(`${date}T00:00:00.000Z`);
  const cashIn = (sourceAccountId, currency, amount) => ({
    sourceAccountId, action: 'cash_in', currency, cashCurrency: currency, cashAmount: amount,
    date: day('2026-09-01'), dateKind: 'date', sequence: sequence++
  });
  const buy = (sourceAccountId, symbol, quantity, price) => ({
    sourceAccountId, action: 'buy', symbol, assetType: 'etf', market: ASSETS[symbol][0], currency: ASSETS[symbol][1],
    quantity, price, fee: 0, date: day('2026-09-02'), dateKind: 'date', settlementDate: day('2026-09-04'), sequence: sequence++
  });
  await Transaction.insertMany([
    cashIn(IDS.tfsa, 'CAD', 10000), buy(IDS.tfsa, 'XIU.TO', 100, 35),
    cashIn(IDS.tfsa, 'USD', 5000), buy(IDS.tfsa, 'VTI.US', 10, 300),
    cashIn(IDS.rrsp, 'CAD', 1000),
    cashIn(IDS.usd, 'USD', 2000), buy(IDS.usd, 'AAPL.US', 5, 100)
  ]);
  await Price.insertMany([
    priceRow('XIU.TO', '2026-10-09', 40), priceRow('XIU.TO', '2026-10-13', 41),
    priceRow('VTI.US', '2026-10-09', 310), priceRow('VTI.US', '2026-10-12', 312), priceRow('VTI.US', '2026-10-13', 999),
    priceRow('AAPL.US', '2026-10-12', 250), priceRow('AAPL.US', '2026-10-13', 999)
  ]);
  await FxRate.insertMany([
    fxRow('USD', '2026-10-09', 7.1), fxRow('USD', '2026-10-12', 7.12, 'er-api'), fxRow('USD', '2026-10-13', 7.99),
    fxRow('CAD', '2026-10-09', 5.2), fxRow('CAD', '2026-10-13', 5.99)
  ]);
  await MarketDayStatus.insertMany([
    marketDayRow('2026-10-08', 'OPEN', 'REGULAR'), marketDayRow('2026-10-09', 'OPEN', 'REGULAR'),
    marketDayRow('2026-10-10', 'CLOSED', 'WEEKEND'), marketDayRow('2026-10-11', 'CLOSED', 'WEEKEND'),
    marketDayRow('2026-10-12', 'CLOSED', 'HOLIDAY'), marketDayRow('2026-10-13', 'OPEN', 'REGULAR')
  ]);
}

module.exports = { IDS, SAMPLE_DATE, seedHouseholdDaySample, priceRow, fxRow };
