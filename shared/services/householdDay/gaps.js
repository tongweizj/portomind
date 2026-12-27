// 估值缺项与提示（#235，Spec #232）：按报价状态与账本缺项决定代码、说明、影响范围与核对入口。纯函数；页面把 fix 映射到已有页面。
//   impact：unit    该账户该币种的持仓与现金未计入
//           account 账户账本无法核对，整户估值不完整（可核对部分仍计入）
//           none    只是提示，金额照常计入
//   fix：   price { symbol（价格存储键）, date（应补的业务日） } | fx { currency, date（所选日） }
//           | calendar { date（待核对的日期） } | ledger（账户由缺项的 accountId 给出）

const { toStorageSymbol } = require('../../utils/symbol');
const { FX_RATE_STATUS } = require('../../constants/fx.constants');

const priceFix = (holding, date) => ({ kind: 'price', symbol: toStorageSymbol(holding.symbol, holding.market), date });
const fxFix = (currency, date) => ({ kind: 'fx', currency, date });
const ledgerFix = { kind: 'ledger' };

// priceStatus → 缺项；current / carried 是确定的读数，不在表里
const PRICE_GAPS = {
  missing: (holding, day) => ({
    code: 'PRICE_MISSING', message: `${holding.symbol} 没有可用的收盘价`,
    impact: 'unit', fix: priceFix(holding, holding.fillDate || day.date)
  }),
  overdue: holding => ({
    code: 'PRICE_OVERDUE', message: `${holding.symbol} 应有 ${holding.expectedDate} 的收盘价，尚未取得`,
    impact: 'unit', fix: priceFix(holding, holding.expectedDate)
  }),
  unconfirmed: holding => ({
    code: 'PRICE_CALENDAR_UNCONFIRMED', message: `${holding.symbol} 沿用 ${holding.priceDate} 报价，其后开休市状态待核对`,
    impact: 'none', fix: { kind: 'calendar', date: holding.unconfirmedDate }
  }),
  awaiting: holding => ({
    code: 'PRICE_AWAITING', message: `${holding.symbol} 暂沿用 ${holding.priceDate} 报价，${holding.pendingDate} 的收盘价尚未到采集时点`,
    impact: 'none', fix: priceFix(holding, holding.pendingDate)
  })
};

// 仅供参考的最近报价（可能是过期报价或仅同步日期的旧记录）；过期/缺失均不采用。
function referenceNote(currency, quote) {
  const ref = quote.referenceQuote;
  if (!ref) return '';
  const label = ref.sourceLabel || ref.source || '未知来源';
  const basis = ref.dateBasis === 'sync' ? '，仅同步日期' : '';
  return `；最近 ${ref.date} 的 ${ref.rateToCny}（${label}${basis}）仅供参考，未采用`;
}

// rateStatus → 缺项（#254：说明所需报价日与仅供参考的最近报价）
const RATE_GAPS = {
  [FX_RATE_STATUS.MISSING]: (currency, quote) => ({
    code: 'FX_RATE_MISSING',
    message: `缺少 ${currency} 对人民币参考汇率（应有 ${quote.requiredDate} 的报价${referenceNote(currency, quote)}）`, impact: 'unit'
  }),
  [FX_RATE_STATUS.OVERDUE]: (currency, quote) => ({
    code: 'FX_RATE_OVERDUE',
    message: `应有 ${quote.requiredDate} 的 ${currency} 参考汇率，尚未取得${referenceNote(currency, quote)}`, impact: 'unit'
  }),
  // 向后兼容旧数据；新判断不再产生 unconfirmed。
  unconfirmed: (currency, quote) => ({
    code: 'FX_RATE_UNCONFIRMED', message: `${currency} 参考汇率沿用 ${quote.rateDate} 报价，其间的工作日是否停发无法确认`, impact: 'none'
  })
};

// 账本读数里金额照常给出、但估值也须交代的缺项
const LEDGER_NOTICE_CODES = new Set(['OPENING_SETTLEMENT_UNCONFIRMED', 'SETTLEMENT_UNKNOWN', 'COST_UNKNOWN']);

const priceGap = (holding, day) => PRICE_GAPS[holding.priceStatus]?.(holding, day) ?? null;

function rateGap(currency, quote, day) {
  const gap = RATE_GAPS[quote.rateStatus]?.(currency, quote);
  return gap ? { ...gap, fix: fxFix(currency, quote.requiredDate || day.date) } : null;
}

/** 结算与成本待核对：现金无法给出的币种按未计入说明，其余照常计入。 */
function ledgerNotices(reading) {
  return reading.gaps.filter(item => LEDGER_NOTICE_CODES.has(item.code)).map(({ code, message, symbol, currency }) => {
    const uncounted = !symbol && reading.cash.some(row => row.currency === currency && row.balance === null);
    return { code, message, ...(symbol && { symbol }), currency, impact: uncounted ? 'unit' : 'none', fix: ledgerFix };
  });
}

module.exports = { priceGap, rateGap, ledgerNotices, ledgerFix };
