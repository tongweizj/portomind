// shared/config/marketCalendar.js
// 市场开休市状态入库（TASK-129）的市场定义、启用日与规则覆盖范围。
// 「覆盖范围」= 仓库内规则/静态表确实能证明当日状态的日期区间；区间外只有交易所公告能确认。
// 本文件不编造历史：没有可信依据的日期一律「待核对」。

// 入库市场键沿用项目市场标识；沪市 SSE 与深市 SZSE 分别保存。CN-FUND 查询时归并到沪市键。
const CALENDAR_MARKETS = Object.freeze({
  'CN-SH': Object.freeze({ exchange: 'SSE', timezone: 'Asia/Shanghai', staticTable: 'CN', launchDate: '1990-12-19' }),
  // 深市开业日仓库内无可信依据，保持 null（早期日期待核对），待人工确认后补。
  'CN-SZ': Object.freeze({ exchange: 'SZSE', timezone: 'Asia/Shanghai', staticTable: 'CN', launchDate: null }),
  HK: Object.freeze({ exchange: 'HKEX', timezone: 'Asia/Hong_Kong', staticTable: 'HK', launchDate: null }),
  US: Object.freeze({ exchange: 'NYSE', timezone: 'America/New_York', rule: 'US', launchDate: null }),
  CA: Object.freeze({ exchange: 'TSX', timezone: 'America/Toronto', rule: 'CA', launchDate: null })
});

const CALENDAR_MARKET_KEYS = Object.freeze(Object.keys(CALENDAR_MARKETS));

// 日常任务补查回看窗口（天，相对该市场当地今天）。待核对日期不入库、游标不前进，
// 不设上限会每天重扫整段缺口；窗口外的缺口交给历史回填入口。可用 options.lookbackDays 覆盖。
const MARKET_DAY_SYNC_LOOKBACK_DAYS = 31;

const DEFAULT_BACKFILL_FROM = '1980-01-01';

// 规则覆盖范围。reviewed=false 的区间不视为已确认（CLAUDE.md：2026 待复核条目）。
// US：节假日规则含六月节，纽交所 2022-06-20 才首次因此休市，故规则从 2022-01-01 起适用。
// CA：caHolidays 缺 Family Day、Civic Holiday，且把 9/30 当休市，均未对照 TSX 官方日历核实，
//     因此整体标为 reviewed:false（待核对，不入库；采集回退既有规则）。核实并修正规则表后再改 true。
// CN/HK：静态表 2024–2027 均已对照官方发布。
//     A 股 2027 依据国务院假日通知整理，并与上海期货交易所〔2026〕302号公告的 2027 年休市安排逐日核对一致
//     （上交所自身的 2027 年公告发布后可再补一次核对）。
const RULE_COVERAGE = Object.freeze({
  US: Object.freeze([
    Object.freeze({ from: '2022-01-01', to: '2026-12-31', reviewed: true, source: 'RULE', ref: 'shared/services/calendar.service.js usHolidays' })
  ]),
  CA: Object.freeze([
    Object.freeze({ from: '2024-01-01', to: '2026-12-31', reviewed: false, source: 'RULE', ref: 'shared/services/calendar.service.js caHolidays(待复核：缺 Family Day / Civic Holiday，9-30 未核实)' })
  ]),
  CN: Object.freeze([
    Object.freeze({ from: '2024-01-01', to: '2025-12-31', reviewed: true, source: 'STATIC_TABLE', ref: 'shared/config/markets.js CN_HOLIDAYS 2024-2025' }),
    Object.freeze({ from: '2026-01-01', to: '2026-12-31', reviewed: true, source: 'STATIC_TABLE', ref: 'shared/config/markets.js CN_HOLIDAYS 2026(上证公告〔2025〕45号)' }),
    Object.freeze({ from: '2027-01-01', to: '2027-12-31', reviewed: true, source: 'STATIC_TABLE', ref: 'shared/config/markets.js CN_HOLIDAYS 2027(国办发明电〔2026〕10号；与上期所〔2026〕302号公告核对一致)' })
  ]),
  HK: Object.freeze([
    Object.freeze({ from: '2024-01-01', to: '2025-12-31', reviewed: true, source: 'STATIC_TABLE', ref: 'shared/config/markets.js HK_HOLIDAYS 2024-2025' }),
    Object.freeze({ from: '2026-01-01', to: '2027-12-31', reviewed: true, source: 'STATIC_TABLE', ref: 'shared/config/markets.js HK_HOLIDAYS 2026-2027(香港政府公众假期)' })
  ])
});

// 交易所公告（临时休市等）。默认空：不得编造历史公告；测试通过参数注入固定样例。
// 条目：{ market, date, status: 'OPEN'|'CLOSED', reason, sourceRef }
const MARKET_ANNOUNCEMENTS = Object.freeze([]);

module.exports = {
  CALENDAR_MARKETS,
  CALENDAR_MARKET_KEYS,
  DEFAULT_BACKFILL_FROM,
  MARKET_DAY_SYNC_LOOKBACK_DAYS,
  RULE_COVERAGE,
  MARKET_ANNOUNCEMENTS
};
