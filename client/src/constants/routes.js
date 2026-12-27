// 前端路径的唯一定义处：
//   - ROUTE_PATTERNS：`router.jsx` 注册用的模板（含 `:id` 占位）
//   - ROUTES：页面跳转用的路径与生成器；页面里不要再手写路径字符串
import { DEFAULT_REMINDER_VIEW, LOG_TAB_ALERTS, LOG_TAB_PARAM, REMINDER_VIEW_PARAM } from './logTabs.js';

// 组合详情未指定 Tab（或 Tab 名无法识别）时落到的默认 Tab
export const PORTFOLIO_DEFAULT_TAB = 'positions';

export const ROUTE_PATTERNS = Object.freeze({
  DASHBOARD: '/',
  // TASK-058 U2/U3：认证与账户（/login 不套 AppLayout；/account/users 是独立管理页）
  LOGIN: '/login',
  ACCOUNT: '/account',
  ACCOUNT_USERS: '/account/users',
  ASSET_LIST: '/instruments',
  ASSET_INTEGRITY: '/instruments/incomplete',
  ASSET_NEW: '/instruments/new',
  ASSET_EDIT: '/instruments/edit/:id',
  ASSET_DETAIL: '/instruments/:id',
  // TASK-122：「家庭投资」默认页。/family 是 TASK-050 前的旧书签地址，恢复为同一用途
  FAMILY_OVERVIEW: '/family',
  // #233 家庭资产日历；所选日期在查询参数 date 里，刷新保留
  FAMILY_CALENDAR: '/family/calendar',
  ALERT_RULES: '/alerts/rules',
  LOGS: '/logs',
  // 行情数据：今日行情 / 单标的价格历史
  PRICES: '/prices',
  PRICE_HISTORY: '/prices/:symbol/history',
  // TASK-128：行情数据 → 交易日历
  TRADING_CALENDAR: '/prices/calendar',
  PORTFOLIO_LIST: '/portfolios',
  PORTFOLIO_NEW: '/portfolios/new',
  // ⚠️ 路由歧义约束（TASK-044 / FS §4.2 / AC4）：
  // `/portfolios/transactions` 是 2 段**字面量**路由，`PORTFOLIO_TX_NEW|EDIT|IMPORT` 都是
  // `/portfolios/:id/transactions/*`（≥4 段）动态路由，当前不冲突（React Router v6 中静态段
  // 优先级高于动态段）。但将来**若新增 2 段 `/portfolios/:id` 直连页**，本聚合页会被 `:id`
  // 吞掉 —— 届时必须改用其它字面量或加精确匹配，勿直接加 `:id` 两段路由。
  PORTFOLIO_TX_ALL: '/portfolios/transactions',
  // NEW / EDIT / IMPORT 已停写（TASK-118 / TASK-119），仅为旧书签保留，页面给出去券商账户的引导
  PORTFOLIO_TX_NEW: '/portfolios/:id/transactions/new',
  PORTFOLIO_TX_EDIT: '/portfolios/:id/transactions/edit/:txId',
  PORTFOLIO_TX_IMPORT: '/portfolios/:id/transactions/import',
  // 组合详情：`:tab` 可省略，省略时由 Detail 页落到默认 Tab
  PORTFOLIO_TAB: '/portfolios/view/:id/:tab?',
  // #262：检查记录详情（在操作建议 Tab 下）
  PORTFOLIO_CHECK_RECORD: '/portfolios/view/:id/rebalance/records/:recordId',
  PORTFOLIO_EDIT: '/portfolios/edit/:id',
  // TASK-117：券商账户（与 /account 登录账户设置无关）
  BROKERAGE_ACCOUNT_LIST: '/brokerage-accounts',
  BROKERAGE_ACCOUNT_NEW: '/brokerage-accounts/new',
  BROKERAGE_ACCOUNT_DETAIL: '/brokerage-accounts/:id',
  BROKERAGE_ACCOUNT_EDIT: '/brokerage-accounts/:id/edit',
  // TASK-118：流水写入只在账户内进行，路径即写入目标
  BROKERAGE_ACCOUNT_TX_NEW: '/brokerage-accounts/:id/transactions/new',
  BROKERAGE_ACCOUNT_TX_EDIT: '/brokerage-accounts/:id/transactions/edit/:txId',
  BROKERAGE_ACCOUNT_TX_IMPORT: '/brokerage-accounts/:id/transactions/import',
  // TASK-121：从该账户转出，只选对方账户
  BROKERAGE_ACCOUNT_TRANSFER_NEW: '/brokerage-accounts/:id/transfers/new'
});

export const ROUTES = Object.freeze({
  DASHBOARD: ROUTE_PATTERNS.DASHBOARD,
  ALERT_RULES: ROUTE_PATTERNS.ALERT_RULES,
  LOGS: ROUTE_PATTERNS.LOGS,
  REMINDERS: (view = DEFAULT_REMINDER_VIEW, { portfolioId } = {}) => {
    const query = new URLSearchParams({ [LOG_TAB_PARAM]: LOG_TAB_ALERTS, [REMINDER_VIEW_PARAM]: view });
    if (portfolioId) query.set('portfolioId', portfolioId);
    return `${ROUTE_PATTERNS.LOGS}?${query}`;
  },
  PRICES: ROUTE_PATTERNS.PRICES,
  LOGIN: ROUTE_PATTERNS.LOGIN,
  ACCOUNT: ROUTE_PATTERNS.ACCOUNT,
  ACCOUNT_USERS: ROUTE_PATTERNS.ACCOUNT_USERS,
  FAMILY_OVERVIEW: ROUTE_PATTERNS.FAMILY_OVERVIEW,
  FAMILY_CALENDAR: (date) => (date ? `${ROUTE_PATTERNS.FAMILY_CALENDAR}?date=${encodeURIComponent(date)}` : ROUTE_PATTERNS.FAMILY_CALENDAR),
  TRADING_CALENDAR: ROUTE_PATTERNS.TRADING_CALENDAR,
  // #235 缺项核对入口：定位到日期所在月；汇率面板预填币种与报价日
  TRADING_CALENDAR_MONTH: date => `${ROUTE_PATTERNS.TRADING_CALENDAR}?year=${Number(date.slice(0, 4))}&month=${Number(date.slice(5, 7))}`,
  FAMILY_FX: (currency, date) => `${ROUTE_PATTERNS.FAMILY_OVERVIEW}?${new URLSearchParams({ fxCurrency: currency, fxDate: date })}`,
  // date（YYYY-MM-DD）预填补录业务日（#141）
  PRICE_HISTORY: (symbol, date) => `/prices/${encodeURIComponent(symbol)}/history${date ? `?date=${date}` : ''}`,
  PORTFOLIO_LIST: ROUTE_PATTERNS.PORTFOLIO_LIST,
  PORTFOLIO_NEW: ROUTE_PATTERNS.PORTFOLIO_NEW,
  // 「全部交易」：全部券商账户的流水（只读）
  PORTFOLIO_TX_ALL: ROUTE_PATTERNS.PORTFOLIO_TX_ALL,
  PORTFOLIO_TAB: (id, tab = PORTFOLIO_DEFAULT_TAB) => `/portfolios/view/${id}/${tab}`,
  // #260：策略设置独立页面，挂在组合详情路由下（非 Tab）；返回操作建议
  PORTFOLIO_STRATEGY: id => ROUTES.PORTFOLIO_TAB(id, 'rebalance-settings'),
  // #262：操作建议 · 检查记录详情
  PORTFOLIO_CHECK_RECORD: (id, recordId) => `/portfolios/view/${id}/rebalance/records/${recordId}`,
  PORTFOLIO_EDIT: id => `/portfolios/edit/${id}`,
  BROKERAGE_ACCOUNT_LIST: ROUTE_PATTERNS.BROKERAGE_ACCOUNT_LIST,
  BROKERAGE_ACCOUNT_NEW: ROUTE_PATTERNS.BROKERAGE_ACCOUNT_NEW,
  BROKERAGE_ACCOUNT_DETAIL: id => `/brokerage-accounts/${id}`,
  BROKERAGE_ACCOUNT_EDIT: id => `/brokerage-accounts/${id}/edit`,
  BROKERAGE_ACCOUNT_TX_NEW: id => `/brokerage-accounts/${id}/transactions/new`,
  BROKERAGE_ACCOUNT_TX_EDIT: (id, txId) => `/brokerage-accounts/${id}/transactions/edit/${txId}`,
  BROKERAGE_ACCOUNT_TX_IMPORT: id => `/brokerage-accounts/${id}/transactions/import`,
  BROKERAGE_ACCOUNT_TRANSFER_NEW: id => `/brokerage-accounts/${id}/transfers/new`,
  ASSET_LIST: ROUTE_PATTERNS.ASSET_LIST,
  ASSET_EDIT: id => `/instruments/edit/${id}`,
  ASSET_DETAIL: id => `/instruments/${id}`,
  // 新建标的；prefill 中非空的字段作为 query 预填（#111：导入预览「去添加」带 symbol / market / currency，
  // 以及回传导入页所需的 from=import、run、key）
  ASSET_NEW: (prefill = {}) => {
    const query = new URLSearchParams(Object.entries(prefill).filter(([, value]) => value != null && value !== '')).toString();
    return query ? `${ROUTE_PATTERNS.ASSET_NEW}?${query}` : ROUTE_PATTERNS.ASSET_NEW;
  }
});
