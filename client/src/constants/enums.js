/**
 * 枚举值集中管理
 */
export const ACTION_TYPE = Object.freeze({
  BUY: 'BUY',
  SELL: 'SELL',
});

/**
 * 交易类型（TASK-044 R8）。
 * 取值必须与 shared/constants/transaction.constants.js 的 TRANSACTION_ACTIONS 同步（同 ASSET_* 双份规则）。
 * 两处使用点（组合内交易 Tab、「全部交易」聚合页）共用本表，杜绝再次出现「分红显示为卖出」的二元判断。
 * TASK-097：税款 / 利息 / 现金划入划出 / 独立费用为纯现金流水（目前仅经导入写入，不进持仓）。
 * TASK-101：换汇（fx）两端各一条，按组号成对入账，同样仅经导入写入。
 */
export const TRANSACTION_ACTIONS = Object.freeze([
  { value: 'buy', label: '买入' },
  { value: 'sell', label: '卖出' },
  { value: 'div_cash', label: '现金分红' },
  { value: 'div_reinvest', label: '分红再投' },
  // TASK-098：拆股 / 合股（仅经流水导入写入；quantity 为带符号份额变动，无单价）
  { value: 'split', label: '拆股' },
  { value: 'tax', label: '税款' },
  { value: 'interest', label: '利息' },
  { value: 'cash_in', label: '现金划入' },
  { value: 'cash_out', label: '现金划出' },
  { value: 'fee', label: '独立费用' },
  { value: 'fx', label: '换汇' },
  // TASK-099：证券划转两端（仅由流水导入写入，手动录入不提供）
  { value: 'transfer_out', label: '证券转出' },
  { value: 'transfer_in', label: '证券转入' },
]);

/**
 * 交易类型 → 中文标签的唯一派生（TASK-048 AC4）。
 *
 * 唯一权威来源是上面的 TRANSACTION_ACTIONS。任何展示点都必须引用本导出，
 * **不得**在各自模块内重新用 `Object.fromEntries` 就地派生此表 ——
 * TASK-044 的 Bug-1 / M-3 正是因为同一口径被多处就地派生，导致分红被二元映射误显。
 */
export const TRANSACTION_ACTION_LABELS = Object.freeze(
  Object.fromEntries(TRANSACTION_ACTIONS.map(({ value, label }) => [value, label]))
);

/**
 * 手工入金 / 出金：无标的，只填币种、金额、日期与备注。必须与 shared/constants/transaction.constants.js 的 CASH_MOVEMENT_ACTIONS 同步。
 */
export const CASH_MOVEMENT_ACTIONS = Object.freeze(['cash_in', 'cash_out']);

/**
 * 手动录入 / 编辑开放的动作。必须与 shared/constants/transaction.constants.js 的 MANUAL_ACTIONS 同步。
 * 其余动作（税款等现金类、换汇、划转、拆股）经导入或账户内「证券划转」写入：界面不提供「编辑」（Human 决定 10），可删除后重新录入。
 */
export const MANUAL_TRANSACTION_ACTIONS = Object.freeze(['buy', 'sell', 'div_cash', 'div_reinvest', ...CASH_MOVEMENT_ACTIONS]);

/**
 * 成对入账的动作：删除一端时服务端两端一起删除（Human 决定 10），界面先确认。
 * 必须与 shared/constants/transaction.constants.js 的 PAIRED_ACTIONS + TRANSFER_ACTIONS 同步。
 */
export const PAIRED_LEG_ACTIONS = Object.freeze(['fx', 'transfer_out', 'transfer_in']);

/** 划转承接成本的来源（取值见服务端 Transaction.carryCostSource）；导入配对与账户内划转共用。 */
export const TRANSFER_COST_SOURCE_LABELS = Object.freeze({
  carried: '承接转出成本', report: '报表给出', fx: '按换算依据折算', user: '用户补填', unconverted: '未换算',
});

/**
 * 流水导入来源券商（TASK-094）。取值必须与 shared/constants/import.constants.js 的
 * SOURCE_BROKERS 同步（同 ASSET_* 双份规则）：改一处必须改另一处。
 */
export const SOURCE_BROKERS = Object.freeze([
  { value: 'wealthsimple', label: 'Wealthsimple' },
  { value: 'questrade', label: 'Questrade' },
  { value: 'other', label: '其他券商' },
]);

/** 券商 → 展示名的唯一派生；权威来源是上面的 SOURCE_BROKERS。 */
export const SOURCE_BROKER_LABELS = Object.freeze(
  Object.fromEntries(SOURCE_BROKERS.map(({ value, label }) => [value, label]))
);

export const ASSET_TYPES = Object.freeze([
  { value: 'stock', label: '股票' },
  { value: 'etf', label: 'ETF' },
  { value: 'fund', label: '基金' },
  { value: 'bond', label: '债券' },
  { value: 'cash', label: '现金' },
]);

// 大类（AS-09）：与证券类型正交（黄金 ETF type=etf、assetClass=gold）。
// 资产可留空 = 未分类（null），需逐条补齐以支撑大类目标配置层（CM-08）。
export const ASSET_CLASSES = Object.freeze([
  { value: 'equity', label: '股票类' },
  { value: 'bond', label: '债券类' },
  { value: 'gold', label: '黄金类' },
  { value: 'cash', label: '现金类' },
]);

export const ASSET_MARKETS = Object.freeze([
  { value: 'US', label: '美股' },
  { value: 'CA', label: '加股' },
  { value: 'CN-SH', label: '上海' },
  { value: 'CN-SZ', label: '深圳' },
  { value: 'CN-FUND', label: '中国基金' },
  { value: 'HK', label: '港股' },
]);

export const ASSET_CURRENCIES = Object.freeze([
  { value: 'USD', label: '美元' },
  { value: 'CAD', label: '加元' },
  { value: 'CNY', label: '人民币' },
  { value: 'HKD', label: '港币' },
]);

/** 市场 → 中文名的唯一派生；权威来源是上面的 ASSET_MARKETS。 */
export const MARKET_LABELS = Object.freeze(
  Object.fromEntries(ASSET_MARKETS.map(({ value, label }) => [value, label]))
);

/**
 * 币种 → 中文名的唯一派生（TASK-050 W1）。
 * 权威来源是上面的 ASSET_CURRENCIES；分桶卡与汇率面板共用，不得就地再写一份表。
 */
export const CURRENCY_LABELS = Object.freeze(
  Object.fromEntries(ASSET_CURRENCIES.map(({ value, label }) => [value, label]))
);

/**
 * 再平衡记录状态（TASK-050 W1，OD-2）。
 * 取值来自 shared/models/rebalanceRecord.js 的 status 枚举。
 */
export const REBALANCE_STATUSES = Object.freeze([
  { value: 'PENDING', label: '待确认' },
  { value: 'EXECUTED', label: '已调仓' },
  { value: 'REVOKED', label: '已撤销' },
]);

/** 再平衡状态 → 中文标签的唯一派生。组合详情历史表与首页最近再平衡共用（禁止就地重写）。 */
export const REBALANCE_STATUS_LABELS = Object.freeze(
  Object.fromEntries(REBALANCE_STATUSES.map(({ value, label }) => [value, label]))
);

/** 再平衡触发方式（shared/models/rebalanceRecord.js 的 mode 枚举）→ 中文标签。 */
export const REBALANCE_MODE_LABELS = Object.freeze({ AUTO: '自动', MANUAL: '手动' });

/** 组合基础资料：风险定位（与账户载体正交，来源 shared/models/portfolio.js 的 type 枚举）。 */
export const PORTFOLIO_TYPES = Object.freeze(['活钱', '稳健', '长期']);

/** 组合基础币种（来源 shared/models/portfolio.js 的 currency 枚举）。 */
export const PORTFOLIO_CURRENCIES = Object.freeze(['CNY', 'CAD', 'USD']);

/**
 * 组合账户类型（账户载体）。与组合类型（风险定位：活钱/稳健/长期）正交。
 * 后端枚举见 shared/models/portfolio.js 的 accountType。
 */
export const PORTFOLIO_ACCOUNT_TYPES = Object.freeze([
  { value: 'tiantian', label: '天天基金' },
  { value: 'xueqiu', label: '雪球' },
  { value: 'tfsa', label: 'TFSA' },
  { value: 'rrsp', label: 'RRSP' },
  { value: 'resp', label: 'RESP' },
  { value: 'taxable', label: '应税账户' },
  { value: 'other', label: '其他' },
]);

/**
 * 用户角色（TASK-058 U3）。取值来自 shared/models/user.js 的 role 枚举（admin | member）。
 * 展示口径的唯一权威：顶栏头像下拉身份行、账户页、系统设置页共用本表，不得就地另写一份中文映射。
 */
export const USER_ROLES = Object.freeze([
  { value: 'admin', label: '管理员' },
  { value: 'member', label: '成员' },
]);

/** 用户角色 → 中文标签的唯一派生（禁止就地重写，参照 TRANSACTION_ACTION_LABELS 的既有约定）。 */
export const USER_ROLE_LABELS = Object.freeze(
  Object.fromEntries(USER_ROLES.map(({ value, label }) => [value, label]))
);
