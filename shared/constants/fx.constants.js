// 汇率常量：币种、来源、同日取值优先级。服务端与采集共用；client 不自行取值。

const FX_CURRENCIES = Object.freeze(['USD', 'CAD', 'HKD']);

const FX_SOURCES = Object.freeze({
  VALET: 'valet',
  ER_API: 'er-api',
  H10: 'h10',
  MANUAL: 'manual'
});

// 同日取值优先级（高 → 低）：Valet -> er-api（备份）-> H.10 -> 人工录入。
const FX_SOURCE_PRIORITY = Object.freeze([FX_SOURCES.VALET, FX_SOURCES.ER_API, FX_SOURCES.H10, FX_SOURCES.MANUAL]);

const FX_SOURCE_LABELS = Object.freeze({
  valet: 'Valet',
  'er-api': 'er-api（备份）',
  h10: 'H.10',
  manual: '人工录入'
});

// 报价日期依据：quote = 来自供应商/用户的实际报价日；sync = 仅知同步日期（存量 er-api），不参与同日取值。
const FX_DATE_BASIS = Object.freeze({ QUOTE: 'quote', SYNC: 'sync' });

// 供应商批次日期按多伦多日历日归档。
const FX_BATCH_TIMEZONE = 'America/Toronto';
// 加拿大央行 Valet 约 16:30（多伦多）发布当日均价；此前缺当日报价不算漏采或应到未到。
const VALET_EXPECTED_BY = '16:30';
// 统一参考汇率有效性状态（#254，Spec #253）。
const FX_RATE_STATUS = Object.freeze({
  CURRENT: 'current',
  CARRIED: 'carried',
  OVERDUE: 'overdue',
  MISSING: 'missing'
});
// 折算方向：1 外币 = rateToCny CNY。
const FX_RATE_DIRECTION = Object.freeze({ TO_CNY: 'toCny' });

module.exports = {
  FX_CURRENCIES, FX_SOURCES, FX_SOURCE_PRIORITY, FX_SOURCE_LABELS, FX_DATE_BASIS, FX_BATCH_TIMEZONE,
  VALET_EXPECTED_BY, FX_RATE_STATUS, FX_RATE_DIRECTION
};
