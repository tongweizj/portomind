// 估值缺项的定位（#235，Spec #232）：每个缺项带影响范围与核对入口。纯函数；页面把 fix 映射到已有页面。
//   impact：unit    该账户该币种的持仓与现金未计入
//           account 账户账本无法核对，整户估值不完整（可核对部分仍计入）
//           none    只是提示，沿用值照常计入
//   fix：   price { symbol（价格存储键）, date（应补的业务日） } | fx { currency, date（所选日） }
//           | calendar { date（待核对的日期） } | ledger（账户由缺项的 accountId 给出）

const { toStorageSymbol } = require('../../utils/symbol');

const priceFix = (holding, day) => ({
  kind: 'price',
  symbol: toStorageSymbol(holding.symbol, holding.market),
  date: holding.expectedDate || holding.fillDate || day.date
});

function priceGapLocation(holding, day) {
  if (holding.priceStatus === 'unconfirmed') {
    return { impact: 'none', fix: { kind: 'calendar', date: holding.unconfirmedDate } };
  }
  return { impact: 'unit', fix: priceFix(holding, day) };
}

const rateGapLocation = (currency, day) => ({ impact: 'unit', fix: { kind: 'fx', currency, date: day.date } });
const ledgerGapLocation = impact => ({ impact, fix: { kind: 'ledger' } });

module.exports = { priceGapLocation, rateGapLocation, ledgerGapLocation };
