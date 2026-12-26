# 前端开发文档（CLIENT_DEV）

> 受众：**开发者**（新增页面 / 改数据层 / 接设计稿）。
> 覆盖：`client/` 的**目录结构、路由与 `ROUTES` 常量、状态与数据层（TanStack Query）、service 层、组件清单、设计 token**，以及新增页面时应遵循的动作。
> 不覆盖：界面**怎么用**（→ [CLIENT.md](../manual/CLIENT.md)）、业务口径（→ [CLIENT.md §5](../manual/CLIENT.md)）、后端接口契约（→ [API_CONTRACT.md](./API_CONTRACT.md)）、部署与构建（→ [DEPLOYMENT.md](../ops/DEPLOYMENT.md)）。
> 本文件落在 `docs/handbook/technical/`，与 [API_CONTRACT.md](./API_CONTRACT.md)、[DATA_MODEL.md](./DATA_MODEL.md) 同属「开发视角的技术文档」。

> **权威性声明**：本文件是 `client/src` 的**派生视图**。路由以 `router.jsx` 为准、默认值以代码为准；冲突时改本文件而不是相信记忆。

---

## 1. 目录结构

```text
client/src/
├── router.jsx              # 全部路由声明（单文件，无懒加载）
├── main.jsx                # 挂载 + QueryClient 默认配置
├── constants/
│   ├── routes.js           # ROUTE_PATTERNS（path 模式）+ ROUTES（生成函数）
│   ├── enums.js            # 枚举 ↔ 中文标签（口径单一来源）
│   ├── logTabs.js          # 运维中心 tab、资产数据 / 提醒子视图（`?tab=` / `?view=`）与提醒 URL 参数 helper 唯一定义
│   ├── opsCenter.js        # 运维中心查询默认值、批量上限、采集记录类型文案
│   └── design-tokens.js    # 颜色 / 圆角 / 字体 / 布局尺寸
├── hooks/                  # TanStack Query 封装（useAlerts / useFamily / usePortfolio / usePortfolios / useUsers / 运维中心 hooks，见 §3.2；会话在 components/auth/AuthProvider 的 ['session']）
├── services/               # axios 实例 + 各领域 service（auth / user / alert / asset / …）
├── components/             # 跨页面复用组件
│   ├── layout/             # AppLayout / Sidebar（含底部用户区）/ UserMenu（账户与登出唯一入口）/ NotificationBell（未读铃铛）
│   ├── auth/               # AuthProvider / authContext / RequireAuth / ForcedChangeScreen / ForbiddenUsersScreen
│   ├── users/              # 用户管理弹窗（CreateUserModal / ResetPasswordModal）
│   ├── portfolio/          # 组合详情 Tab 子组件（KpiCards / PositionOverview / Rebalance / …）
│   ├── CronStatus/         # 运维中心「任务运行看板」（CronBoard + 五张任务卡）
│   ├── OpsCenter/          # 运维中心「资产数据」tab（资产总表 / 采集记录 / 补采控件），见 §5.5
│   ├── RawLog/             # 运维中心「服务器日志 / 任务日志」tab（RawLogView）
│   ├── Reminders/          # 运维中心「提醒」tab 的待处理提醒（PendingAlerts / AlertEventCard）与家庭资产提醒（HouseholdAlerts）
│   ├── ButtonGroup/ DataState/ PortfolioCard/ TransactionTable/
│   └── Household/          # 家庭总览区块、资产日历账户行 / 估值依据与年度比较，见 §5.4
├── pages/                  # 页面（按域分目录；pages/Reminders 是运维中心「提醒」tab 的子视图编排）
└── utils/
    └── priceDisplay.js     # 价格展示口径（formatCny / formatMoney / 距今文案）
```

**依赖方向**：`pages` → `components` → `services` → `api.client.js`。`components` 不直接 import `pages`；`services` 不含 React 代码。

---

## 2. 路由

### 2.1 路由职责划分

路由全部声明在 `router.jsx` 一个文件里，全部嵌套于 `<AppLayout />`（共享 Sidebar + 顶栏 + `<Outlet/>`）。**没有**按模块拆分的子路由，也**没有**懒加载。

路径模式集中在 `constants/routes.js`，并区分两套导出：

| 导出 | 用途 | 特点 |
|---|---|---|
| `ROUTE_PATTERNS` | 注册路由用（`<Route path={...} />`） | 含 `:param` 占位符 |
| `ROUTES` | 生成跳转地址用（`navigate(ROUTES.X(id))`） | 带参数的是同名函数，静态路径是字符串 |

**新增页面必须两边都加**：`ROUTE_PATTERNS` 缺了路由不匹配，`ROUTES` 缺了跳转无处可去。页面里不手写路径字符串；`client/test/routes.test.js` 校验每个 `ROUTES` 结果都能命中某个模板。

### 2.2 路由表

| 路径 | 页面 | 说明 |
|---|---|---|
| `/login` | `Login` | **不套 `AppLayout`**（无侧栏/顶栏）；未登录守卫的落点；已登录访问 → redirect `/`；成功落 `safeNext(next)` 或 `/`（`D10`），`mustChangePassword` → `/account` |
| `/account` | `Account` | 账户页（身份只读 + 改用户名 + 改密码；强制改密态隐藏改用户名卡）；入口唯一来源＝侧栏底部用户区 `UserMenu`「账户设置」 |
| `/account/users` | `AccountUsers` | **独立页面**「系统设置」（`D13`，不是 `/account` 的页内 Tab）；仅 admin 渲染入口，member 直访显示 403 屏 |
| `/` | `Dashboard` | Dashboard：待处理提醒入口卡片（事件列表 / 筛选 / 已读已集中在运维中心「提醒」tab，#247）+ 组合健康表 |
| `/family` | `FamilyOverview` | **家庭总览**（「家庭投资」默认页，TASK-122）：总资产 / 缺项说明 / 币种分桶 / 组合占比 / 最近交易 / 最近再平衡 / 汇率面板〔默认收起〕 |
| `/family/calendar?date=&view=&year=` | `FamilyCalendar` | **家庭资产日历**（#233 / #244）：两个页签「按日查看 / 年度比较」（`view=day\|year`）。按日查看按家庭日期核对当日流水、逐户持仓与原币现金，查看当日人民币估值（`components/Household/DayValuationCard`）与逐户「估值依据」（#234，`components/Household/DayValuationBasis` 复用 `ValuationBasisDialog`）；无 `date` 时默认打开最近一个已结束的家庭日（`date=latest-finished`，读数返回后把真实日期写回地址栏，#242）；入口在家庭总览与侧栏「资产日历」；缺项与「照常计入的待核实提示」（沿用报价未能确认、结算 / 成本待核对）分开列出，逐条给出类型、影响与核对入口（#235：价格历史 `?date=`、家庭总览汇率面板 `?fxCurrency=&fxDate=`、交易日历 `?year=&month=`、账户账本），补齐后浏览器返回即按原日期重算。年度比较（#245，`view=year&year=YYYY`）：期初 / 期末分别取上一年与所选年最后一个估值数据齐全的日终日期（本年至今截止最近已结束家庭日），只比较两端共同覆盖账户并逐户给出人民币金额与差额；年内新增 / 移出账户单列金额、不进差额；当前年份取家庭日读数的 `today`，读数未加载前保持加载态、不按本机时钟发请求；点实际比较日期可下钻回按日查看对应日期 |
| `/alerts/rules` | — | **旧书签兼容重定向** → `/logs?tab=alerts&view=rules`（`ROUTES.ALERT_RULES` 保留） |
| `/portfolios` | `Portfolio/List` | 组合卡片列表（新建、显示已归档） |
| `/portfolios/new` | `Portfolio/PortfolioForm` | 新增组合（含目标配置，内联实现） |
| `/portfolios/edit/:id` | `Portfolio/PortfolioForm` | 编辑组合 |
| `/portfolios/view/:id/:tab?` | `Portfolio/Detail` | 组合详情（省略或非法 tab 时 redirect 到默认 Tab `PORTFOLIO_DEFAULT_TAB`） |
| `/portfolios/transactions` | `Transaction/TransactionList` | 「全部交易」：全部券商账户（含未分配）的流水，组合 / 账户 / 标的筛选取交集，服务端分页（**只读**） |
| `/portfolios/:id/transactions/new`、`/portfolios/:id/transactions/edit/:txId` | `Transaction/RetiredPortfolioTransaction` | 已停写（TASK-118），只给出去券商账户操作的引导 |
| `/brokerage-accounts/:id/transactions/import` | `Transaction/ImportTransactions` | 导入流水（账户由路由锁定，资料待补时引导补齐）；旧 `/portfolios/:id/transactions/import` 只显示引导 |
| `/brokerage-accounts` | `BrokerageAccount/BrokerageAccountList` | 券商账户列表（掩码标识、资料待补标注） |
| `/brokerage-accounts/new`、`/brokerage-accounts/:id/edit` | `BrokerageAccount/BrokerageAccountForm` | 新建 / 编辑 / 补齐资料；重复账户给出打开入口 |
| `/brokerage-accounts/:id` | `BrokerageAccount/BrokerageAccountDetail` | 券商账户详情：资料与删除入口；流水（增删改）/ 持仓 / 现金三个页签 |
| `/brokerage-accounts/:id/transactions/new`、`/brokerage-accounts/:id/transactions/edit/:txId` | `BrokerageAccount/AccountTransactionForm` | 新增 / 编辑流水（账户由路径锁定，编辑只提交改动字段） |
| `/instruments` | `Asset/AssetList` | 标的列表（从「今日行情」屏底进入，**不占顶层导航**） |
| `/instruments/new`、`/instruments/edit/:id` | `Asset/AssetForm` | 标的表单 |
| `/instruments/:id` | `Asset/AssetDetail` | 标的详情：属性 + 价格表现面板（纯客户端聚合） |
| `/assets`、`/assets/new` | — | **旧路由兼容 redirect** → `/instruments*` |
| `/assets/edit/:id` | — | 旧路由兼容 redirect，由 `LegacyAssetEditRedirect` 内联组件保留 `id` |
| `/prices` | `Prices/Today` | 今日 / 指定日价格 |
| `/prices/:symbol/history` | `Prices/History` | 价格历史 |
| `/logs` | `LogViewer` | **运维中心**：tab 编排（`?tab=board\|assets\|server\|task\|alerts`，非法值回落 `board`；顺序：任务运行看板 / 资产数据 / 服务器日志 / 任务日志 / 提醒）；资产数据 tab 内子视图 `?view=table\|records`（非法值回落 `table`）；提醒 tab 内子视图 `?view=pending\|rules\|assets`（默认 `pending`，非法值回落）。不新增 `/logs/*` 子路由 |
| `/instruments/incomplete` | — | **已退休页面的兼容 redirect** → `/logs?tab=assets`（TASK-073；路径保留在 `ROUTE_PATTERNS.ASSET_INTEGRITY`） |
| `*` | — | 通配 redirect → `/portfolios` |

家庭级汇总只在 `/family` 展示（`GET /api/family/summary` 的唯一页面消费者），Dashboard 与组合列表不重复。`/family` 也是 TASK-050 前「家庭视图」的旧书签地址。

> **账号与访问控制（TASK-058 U2/U3，2026-10-27 已实施）**：`/login`（不套 `AppLayout`）、`/account`、`/account/users`（独立页，仅 admin）；`AuthProvider`（`queryKey: ['session']`）提供会话；`RequireAuth` 做未登录守卫（→ `/login?next=<原路径>`，`next` 经 `utils/safeNext.js` 净化）；`AppLayout` 在 `mustChangePassword=true` 时把 `/account` 以外的页面替换为「需要修改密码后才能继续」屏；axios 401 拦截 → 清业务缓存 → 跳登录（排除 `/auth/login`、`/auth/session`、`/auth/logout`，否则密码错误会被误判为会话失效）。侧栏主导航不含账户入口；侧栏底部用户区放置 UserMenu（账户设置 / 系统设置（仅 admin）/ 提醒规则 / 退出登录的唯一入口）与 NotificationBell（未读铃铛，默认进入待处理提醒），顶栏只保留页面标题与搜索。契约见 [API_CONTRACT](./API_CONTRACT.md)「认证与错误码」与 FS-authentication。

### 2.3 组合详情 Tab

`pages/Portfolio/Detail.jsx` 内定义，**4 个 Tab，默认 `positions`**：

| key | 标签 | 组件（均在 `components/portfolio/`） |
|---|---|---|
| `positions` | 持仓概览 | `PositionOverview` |
| `position-history` | 持仓历史 | `PositionHistory` |
| `rebalance` | 再平衡 | `Rebalance`（内部 3 个子 Tab） |
| `transactions` | 交易记录 | `Transactions` |

Tab 由 URL 参数驱动（`NavLink`），**不是**组件内 `useState` —— 唯一例外是 `Rebalance.jsx` 的子 Tab（内部 state，不读 URL，见 §8.2）。

### 2.4 三条路由约束（违反会静默出错）

1. **字面量路由与动态路由按具体程度匹配**，与声明顺序无关：`/portfolios/transactions`（2 段字面量）优先于任何 2 段 `:id` 模式。当前没有 `/portfolios/:id` 直连页；若将来新增，`id` 取值不能是 `transactions` / `new`。
2. **写操作一律带组合 id**：不存在「未指定组合」的写入路径（`/transactions` 旧路由族已删除且不做重定向）。
3. **redirect 必须用 `replace`**：现有一律 `<Navigate ... replace />`，避免历史栈被打回。

---

## 3. 状态与数据层

### 3.1 QueryClient 默认配置（`main.jsx`）

```js
defaultOptions: { queries: { retry: 1, staleTime: 1000 * 60 } }
```

各 hook 会**就地覆盖** `staleTime`（见下表），不要假设全局值生效。

### 3.2 hooks 清单（`hooks/`）

文件：`useAlerts.js` / `useFamily.js` / `usePortfolio.js` / `usePortfolios.js` / `useUsers.js`，以及运维中心 hooks（见本节末）。

| Hook | queryKey | staleTime / 轮询 | 参数 |
|---|---|---|---|
| `usePortfolio(id)` | `['portfolio', id]` | 60s | `enabled: Boolean(id)` |
| `usePortfolioOverview(id)` / `usePortfolioMembers(id)` | `['portfolio-overview', id]` / 由 `['source-accounts']` 筛出 | 0 / 60s | 成员与汇总概览（TASK-120）；流水或归属变化后统一调用 `invalidateLedgerReadings` |
| `usePortfolios({includeArchived})` | `['portfolios-summary', {includeArchived}]` | 60s | 默认 `includeArchived: false` |
| `useFamilySummary()` | `['family-summary']` | 0 | 总额随流水、归属、账户名与行情变化，进入页面即重读 |
| `useFamilyDay(date)` | `['family-day', date]` | 0 | 按日期分键且不沿用上一日期数据；页面只呈现 `data.date` 与所选日期一致的响应（#233）；响应带家庭时区 `today` 供年度页取当前年 |
| `useAnnualComparison(year)` | `['family-annual-comparison', year]` | 0 | 按年份查年度比较（#245）；`year` 非整数（如家庭日读数未加载）时不发请求 |
| `useFxRates()` | `['fx-rates']` | 60s | — |
| `useAlertRules(params)` | `['alert-rules', params]` | 60s | 参数对象进 key |
| `useAlertEvents(params)` | `['alert-events', query]` | **30s** | `enabled` 被单独摘出，不进 key |
| `useUnreadAlertCount()` | `['alert-unread-count']` | **`refetchInterval: 5000`** | 全局 5s 轮询；可选 `{ enabled }`（强制改密期间 AppLayout 传 `false`，避免必然 403 的请求） |
| `useUsers({ enabled })` | `['users']` | 60s | admin 用户列表；`enabled` 由页面按 `isAdmin` 控制（非 admin 不请求） |
| `useBrokerageAccounts()` / `useBrokerageAccount(id)` | `['source-accounts']` / `['source-accounts', id]` | 60s / 默认 | 券商账户列表（交易表来源列、现金核对共用）/ 详情（含流水数）；写操作 `useSaveBrokerageAccount` / `useDeleteBrokerageAccount` |
| `useAccountTransactions` / `useAccountPositions` / `useAccountCash` | `['source-accounts', id, 'transactions' \| 'positions' \| 'cash']` | 0 | 账户账本（TASK-118）；写操作 `useSaveAccountTransaction` / `useDeleteAccountTransaction` 按 `['source-accounts']` 前缀整体失效 |

mutation hooks：`useUpsertFxRate` / `useSyncFxRates` / `useCreateAlertRule` / `useUpdateAlertRule` / `useDeleteAlertRule` / `useMarkAlertEventRead` / `useEvaluateAlerts`，各自内部负责失效相关 key（见 §3.4）。

运维中心 hooks（TASK-063/068–075）：

| Hook | queryKey / 行为 |
|---|---|
| `useCronStatus()` | 看板快照；固定 key，首读一次 + 手动 `refetch`，`refetchInterval: false` |
| `useOpsCenterAssets(params)` | `['ops-center-assets', params]`，30s；筛选/排序/分页全部作为服务端参数 |
| `useTaskRecords(params)` | `['ops-center-task-records', params]`，15s；采集记录列表 |
| `useOpsTaskRun(runId)` | `['ops-center-task-run', runId]`；仅 `RUNNING` 时 1.5s 轮询 |
| `useOpsTaskStart(fn)` | 启动异步任务（202 + runId）→ 轮询 `useOpsTaskRun` → 终态失效 `['ops-center-assets']`；`useIntegrityRefresh` / `usePriceSync` 是它的薄封装 |
| `useAssetBackfill()` / `useBatchBackfill()` | 单资产补采（同步等待）/ 批量补缺失（预览 + 异步执行）mutation |
| `useBackfillRange()` | 补采年份/区间的表单状态（无请求） |

运维中心的写入口只允许这四类白名单任务（今日同步、单资产补采、批量补缺失、完整性刷新），由 `client/scripts/verify-task-068.cjs` 的静态断言守护；新增 mutation 必须先修订 Spec #66。

**返回形状统一**为 `{ data, isLoading, isError, refetch }` —— 不返回 `error` 对象。错误信息取 `getApiErrorMessage(error)` 或由页面自行 `catch`。

### 3.3 未走 Query 的页面（现状，非缺陷）

只有 Dashboard、组合列表、组合详情头部、提醒规则、家庭总览、资产日历、交易写操作页走了 Query。**资产 / 价格 / 持仓 / 再平衡页面，以及运维中心的服务器日志 / 任务日志 tab（`RawLogView`）仍是「service 直调 + 组件内 `useState`/`useEffect`」**；运维中心的看板、资产数据与提醒 tab 已走 Query。

这不是遗漏，是分阶段迁移的中间状态：
- **新页面必须直接用 Query hooks**，不要再新增 `useEffect` 取数；
- 存量页面**不要求**为迁移而迁移（低频、命令式分页筛选页的迁移收益低于回归风险）；
- 已迁移的页面不得退回 `useEffect`。

### 3.4 失效传播（改 mutation 时必看）

跨页数据存在隐含依赖：一次写入可能影响多个 key。例如提醒相关 mutation 会同时失效 `alert-events` + `alert-unread-count` + `portfolios-summary`（因为组合卡上有未读数）。**新增 mutation 时先确认它影响了哪些已在别的页面被缓存的 key**，漏失效会表现为「操作成功但界面不变」。

---

## 4. Service 层（`services/`）

### 4.1 `api.js`（唯一 axios 实例）

| 项 | 值 |
|---|---|
| `baseURL` | `VITE_API_URL`（去尾部斜杠）→ 空则同源 `/api`。**推荐留空走 Vite proxy（同源）**；若填绝对地址则属跨源，必须同时满足 `withCredentials`（已固定）与 server `CORS_ORIGINS` 白名单含本页来源，否则会话 cookie 不会被保存/发送（登录后下一次请求 401） |
| `timeout` | 15000 ms |
| 默认头 | `Accept: application/json`；`withCredentials: true`（会话 cookie `pm_sid` 必须随请求发送：同源无副作用，绝对地址跨源模式必需） |
| 响应拦截器 | **成功时直接返回 `response.data`**（业务层拿到的就是服务端响应体 `{success, data}`，各 service 再取 `.data`；不要写 `res.data.data`） |
| 错误时挂载 | `error.apiMessage` / `error.traceId` / `error.status` / `error.code`（认证错误码，如 `INVALID_CREDENTIALS` / `PASSWORD_CHANGE_REQUIRED`） |
| 401 处置 | 业务端点 401 → `auth-session.bus.notifyUnauthorized()` → `AuthProvider` 清业务缓存并跳 `/login?next=…`；**排除** `/auth/login`、`/auth/session`、`/auth/logout`（密码错误/未登录查询本身是 401，不能当会话失效） |
| 403 强制改密 | `code === 'PASSWORD_CHANGE_REQUIRED'` → 让 `['session']` 失效重取，使前端闸门与服务端判定对齐 |

`getApiErrorMessage(error, fallback)` 统一拼接 message 与 traceId。

> ⚠️ **不要新建第二个 axios 实例**。所有请求走 `api`，否则拦截器（traceId、统一错误形状）会被绕过。

### 4.2 领域 service

`auth.service`（登录/登出/会话/改密/资料）/ `user.service`（管理员用户管理）/ `asset` / `portfolio`（含持仓概览与持仓历史）/ `price` / `transaction` / `rebalance` / `alert` / `family` / `brokerageAccount`（资源路径 `/source-accounts`）/ `log` / `cron-status` / `ops-center`（资产总表、四类白名单任务、task-run 详情与采集记录列表）各一个文件，每个只负责「拼 URL + 传参 + 返回 data」。基础设施两件不带 `.service` 后缀：`api.client.js`（axios 单实例）、`auth-session.bus.js`（拦截器 ↔ Provider 事件桥）。

**service 层不做业务计算、不做字段改名**——口径在 `shared/` 服务端实现（前后端共用同一份业务内核），前端二次计算会造成两套口径。

---

## 5. 组件清单

### 5.1 布局

| 组件 | 职责 |
|---|---|
| `layout/AppLayout` | 主框架：v1.3 外壳（Sidebar 218px + 顶栏 60px，页面标题 + 搜索；内容区最大宽 1280） + 强制改密闸门 + `<Outlet/>`；≤800px 侧栏收为顶部品牌栏 |
| `layout/UserMenu` | 侧栏底部用户区的账户菜单（向上展开）：身份行（用户名 + 角色同一行、角色弱化）+ 账户设置 + 系统设置（仅 admin）+ 提醒规则 + 退出登录（末位）；点击外部 / `Esc` 关闭；`aria-haspopup/expanded/controls` 齐全；强制改密态除「系统设置」disabled 外均可用（`D11`/`D12`/`D13`） |
| `layout/NotificationBell` | 侧栏底部用户区的未读铃铛：全局轮询未读数，点击进入待处理提醒（`ROUTES.REMINDERS()`）；强制改密态禁用轮询（#247） |
| `layout/Sidebar` | v1.3 固定浅灰侧栏：Dashboard / 家庭投资〔家庭总览 / 资产日历 / 组合列表 / 券商账户 / 全部交易〕/ 行情数据〔今日行情 / 交易日历〕/ 运维中心〔任务看板 / 资产数据 / 服务器日志 / 任务日志 / 提醒〕。分组常显、激活项蓝字浅蓝底；底部用户区 = UserMenu + NotificationBell + 版本号。**主侧栏导航不放账户入口**（`D12`：账户与登出唯一入口在 UserMenu） |

### 5.2 通用

| 组件 | 职责 |
|---|---|
| `DataState` | `LoadingState` / `EmptyState` / `ErrorState` 三态占位，全站复用 |
| `ButtonGroup` | 按 `type`（`default`/`primary`/`danger`）渲染按钮组 |
| `TransactionTable` | 交易表格**唯一实现**：中文表头 + `action`/`assetType` 中文映射 + 按币种格式化；可选组合列、操作列；日期自动截取 |
| `PortfolioCard` | 旧版组合卡片（保留组件）；v1.3 组合列表改用 `DataTable` 四列表格 |

### 5.3 业务（组合详情 Tab 子组件）

`components/portfolio/` 内含 `KpiCards` / `PortfolioHeader` / `PortfolioAccounts` / `PositionOverview` / `PositionHistory` / `Rebalance` / `RebalanceSuggester` / `RebalanceHistory` / `PortfolioRebalanceSettings` / `Transactions`（TASK-071 M7 从 `pages/Portfolio/` 迁入）。

它们是**组合详情的 Tab 子组件而非路由页面**，因此不再放在 `pages/`；`pages/Portfolio/` 只保留三个真实路由页面：`List.jsx` / `Detail.jsx` / `PortfolioForm.jsx`。判断标准：**与 `router.jsx` 一一对应、直接由 `<Route>` 渲染的才进 `pages/`**。

### 5.4 `components/Household/`（家庭总览与资产日历组件）

| 组件 | 职责 |
|---|---|
| `TotalAssetsCard` | 家庭总资产与各币种小计 |
| `AccountSummary` | 组合与券商账户概要（逐户资产，每户只计一次） |
| `MissingValues` | 未计入总额的（账户, 币种）及原因：缺价、账本不成立、缺汇率 |
| `CurrencyBuckets` | 币种分桶；缺汇率或无法估值显示「—」并就地说明 |
| `ContributionBar` | 组合贡献占比条，含未分配账户与归档组合的成员 |
| `RecentTransactions` | 最近交易，账户名进入所属券商账户 |
| `RecentRebalance` | 最近再平衡 |
| `NegativeCash` | 现金为负的（账户, 币种）提示，金额照常计入 |
| `FxPanel` | 汇率面板（**默认收起**，含手动改汇率与同步；缺汇率的币种显示「—」） |
| `DayAccount` | 资产日历逐户读数：当日流水、日终持仓、原币现金与账本缺项 |
| `DayValuationCard` | 资产日历当日人民币估值总额、组合小计与缺项 / 提示 |
| `DayValuationBasis` | 逐户估值依据（份额、采用单价、现金与汇率），复用 `ValuationBasisDialog` |
| `AnnualComparison` | 资产日历「年度比较」页签：选择年份、期初 / 期末 / 差额、共同账户表与新增 / 移出账户，点实际日期下钻回按日查看（#245） |

**家庭总览区块除 `FxPanel` 自取汇率外全部是纯 props 组件**：数据由 `FamilyOverview.jsx` 一次取到后下传，不要把取数逻辑改回各自组件内——那会产生多次重复请求与不一致的 loading 态；资产日历组件的数据来自 `useFamilyDay` / `useAnnualComparison` 的服务端响应。

`RECENT_LIMIT` 由后端 fixed 为 10（交易与再平衡都是），前端要 5 条请自己 `slice(0, 5)`。

### 5.5 运维中心（`/logs`）

| 组件 | 职责 |
|---|---|
| `pages/LogViewer` | 只做 tab 编排：五个 tab 顺序由 `constants/logTabs.js` 的 `LOG_TABS` 决定（任务运行看板 / 资产数据 / 服务器日志 / 任务日志 / 提醒）；只挂载当前 tab；切换顶级 tab 时清除 `?view=` |
| `pages/Reminders` | 提醒 tab 的子视图编排：待处理提醒 / 提醒规则 / 家庭资产提醒（`?view=pending\|rules\|assets`，默认 `pending`） |
| `components/Reminders/PendingAlerts` | 待处理提醒：未读 / 全部事件、组合筛选、已读 / 忽略与对象跳转（#247） |
| `components/Reminders/AlertEventCard` | 提醒事件卡片 |
| `components/Reminders/HouseholdAlerts` | 家庭资产提醒：当前家庭汇总的估值缺项、过期行情与负现金，链接到已有核对入口 |
| `pages/Alerts/AlertRules` | 提醒规则管理（在提醒 tab 的 rules 子视图挂载；`/alerts/rules` 仅兼容重定向） |
| `CronStatus/CronBoard` | 任务运行看板：总览条 + 五张任务卡；只读，「刷新」只重新读取 `GET /api/cron/status` |
| `OpsCenter/AssetDataTabs` | 资产数据 tab 的子视图编排（资产总表 / 采集记录），只挂载当前子视图 |
| `OpsCenter/AssetDataPanel` | 资产总表：服务端筛选/搜索/排序/分页；admin 可见今日同步、完整性刷新、批量选择与行内补采、资产编辑链接，member 只读 |
| `OpsCenter/AssetBackfillControl` | 行内单资产补采（年份/区间） |
| `OpsCenter/BatchBackfillControl` | 批量补缺失：预览 → 确认 → 进度 → 逐资产失败原因 |
| `OpsCenter/CollectionRecordsPanel` | 采集记录：列表、筛选、分页；展开 run 详情的 `assetResults`，批量补缺失可再展开子任务 |
| `RawLog/RawLogView` | 服务器日志 / 任务日志（原始日志查询，筛选状态由 `LogViewer` 持有） |

admin / member 的差异只在 UI 可见性（`useAuth().isAdmin`）；权限口径见 [client 使用手册 §3.7](../manual/CLIENT.md#37-运维中心)。

### 5.6 零引用文件（已于 TASK-071 删除）

原「零引用文件」清单中的 17 个文件已在 TASK-071（M1～M3）**全部删除**，仓库中不再存在，切勿按旧路径 import：

`components/AddTransactionForm.jsx`、`components/layout/Header.jsx`、`components/common/Header.jsx`、`components/common/ErrorAlert.jsx`、`components/common/Loading.jsx`、`components/layout/MainLayout.jsx`、`pages/Portfolio/Basic.jsx`、`pages/Portfolio/TargetAllocation.jsx`、`utils/formatters.js`、`utils/helpers.js`、`utils/chartConfig.js`、`utils/marketUtils.js`、`utils/symbolUtils.js`、`models/portfolio.js`、`models/transaction.js`、`hooks/useTransactions.js`、`shared/fetchers/IFetcher.js`。

替代物：错误/空/加载态用 `components/DataState`；组合基本视图用 `components/portfolio/PositionOverview`；目标配置用 `components/portfolio/Rebalance` + `PortfolioRebalanceSettings`；交易录入用 `pages/BrokerageAccount/AccountTransactionForm`。

> 原 `utils/formatters.js` 中的 `processETFData` 涨跌幅算法本身是错误的——该文件已删除，若日后需要类似逻辑请新写并附测试，不要从历史提交中恢复。

---

## 6. 设计系统

### 6.1 Design token（`constants/design-tokens.js`）

与 v1.3.0 原型 `docs/prototypes/v1.3-household-overview/tokens.css` 对齐，**只收当前实际用到的值**，不做完整 theme；CSS 变量同值维护在 `client/src/index.css`。

| 组 | 值 |
|---|---|
| 背景 | `bgPage #F5F5F7`、`bgCard #FFFFFF`、`sidebarBg #EEEEEF` |
| 边框 | `border #E4E4E7` |
| 文本 | `textPrimary #1D1D1F`、`textSecondary #464649`、`textMuted #636366`、`textInverse #FFFFFF` |
| 品牌 | `brand #0A6CE0`、`brandHover #085BBF`、`brandSurface #E4EDFC`、激活文字 `#174D96` |
| 状态 | **`up #C91E42`（A 股涨红）**、**`down #087653`（A 股跌绿）**、`warnText #875000`、`warnBg #FEF6E7`、`danger #992641` |
| 资产类型 | `stock #0284C7`、`etfOnshore #0E9F6E` |
| 圆角 | `sm 5px` / `md 6px` / `lg 11px` / `pill 999px` |
| 布局 | `sidebarWidth 218`、`topbarHeight 60`、`contentPaddingX 34`、`contentPaddingY 28`、`contentMaxWidth 1280` |
| 字体 | `sans` = Inter / Segoe UI / Microsoft YaHei / PingFang SC；`numeric` = Inter / Noto Sans SC |

**涨跌配色遵循 A 股约定（涨红跌绿），与欧美相反——不要「修正」它。**

### 6.2 双轨样式（现状，非目标）

| 轨 | 用在哪 | 定义在哪 |
|---|---|---|
| 内联 `style` + token | 布局、Dashboard、组合详情、家庭区块 | `design-tokens.js` |
| Tailwind 工具类 | 表单、列表、表格等业务页 | `index.css` |

**关键事实**：Tailwind 侧**没有接 token** —— `index.css` 只有 `@import "tailwindcss"`，`body` 用 `bg-gray-50` / `text-gray-800`，字体写死 `Inter`。即同一视觉语义在两套里的**取值不同源**（页面底 `#F6F8FA` vs `gray-50`，中文优先字体 vs 写死 Inter）。

**当前约定**：新代码优先用语义化 class（`text-up` / `text-down` / `bg-brand-surface` 一类，需先在 `@theme` 里映射），**不要求**为统一而重写存量页面。任何「全站换皮」类改动必须先落 `@theme` 映射，再分批迁移。

### 6.3 展示口径函数（`utils/priceDisplay.js`）

| 函数 | 口径 |
|---|---|
| `formatCny(n)` | 人民币 |
| `formatMoney(n, currency)` | 按币种格式化，`US$` / `CA$` 等 householdSymbol |
| 价格新鲜度 | 是否过期由服务端按交易日历判断（`stale` / `priceStale`），前端只做文案（`utils/priceFreshness.js`），不设过期阈值 |

> 行情页的单价用 `fmtPrice`（`$` / `C$`），与 household 口径**有意不同**，不要合并。

---

## 7. 新增页面的标准动作

1. **建页面**：`pages/<域>/<Name>.jsx`。
2. **注册路由**：`constants/routes.js` 加 `ROUTE_PATTERNS`，若有跳转需求再加 `ROUTES`；`router.jsx` 里挂到 `<Route element={<AppLayout/>}>` 内部（**否则没有 Sidebar**）。
3. **数据层**：优先在 `hooks/` 新增 Query hook（`queryKey` 用数组，参数对象进 key），**不要**在组件内写 `useEffect` 取数。若只是单页一次性读取，也至少用 `useQuery` 包一层以获得缓存与 `isLoading` 语义。
4. **service**：若接口尚不存在，先在 `services/<域>.service.js` 加函数，URL 与参数与 [API_CONTRACT.md](./API_CONTRACT.md) 对齐。
5. **导航**：v1.3 侧栏按原型分组常显，二级项用链接直达；新增日常入口需先评估侧栏长度。运维与排障能力统一挂在「运维中心」（`/logs`）内部，用 tab / query param 承载，不新增 `/logs/*` 子路由；账户类入口（账户设置 / 系统设置 / 提醒规则 / 退出登录）统一放在侧栏底部用户区 `UserMenu`，通知在紧邻的 `NotificationBell`，不占侧栏主导航项、不进顶栏。
6. **样式**：优先 token（内联）或已映射的语义 class；不要引入新的色值字面量。
7. **空态与错误态**：用 `DataState` 的 `EmptyState` / `ErrorState`，不要各写一套。

---

## 8. 已知偏差（改相关代码前先看）

### 8.1 认证：U1 后端 + U2/U3 前端均已于 2026-10-27 实施

**后端**（TASK-058 U1）：`User`/`Session` + 全站 `401` 闸门 + `admin`/`member` 角色 + `/api/auth/*` + `/api/users/*`；**前端**（U2/U3）：`AuthProvider`（`['session']`）、`RequireAuth`、`/login`、`/account`、`/account/users`、axios 401 拦截、强制改密闸门、侧栏底部用户区 `UserMenu`，侧栏假「退出登录」已删除。发布约束不变：**U1 与 U2 必须同批上线**（U1 单独上线 = 全站 401，此时唯一回滚手段是移除 `app.js` 的 `app.use('/api', requireAuth)` 一行）。安全语义：强制改密态下 `/api/auth/change-password` **仍要求 `currentPassword`**（服务端硬校验，前端表单已含该字段；首登者可填管理员给的初始密码）。

### 8.2 再平衡子 Tab 不读 URL

`components/portfolio/Rebalance.jsx` 的子 Tab 用组件内 `useState`，**不读 URL 参数**。后果：从 Dashboard 的事件卡跳 `/portfolios/view/:id/rebalance` 时，永远落在「最新建议」子 Tab，无法直达某条历史记录。

事件侧已在 `snapshot` 里写了 `recordId`，前端零引用——**缺的不是页面，是 `?record=` 锚点**。

### 8.3 `PortfolioHeader` 的「上次再平衡」恒为空

`PortfolioHeader` 读取 `portfolio.lastRebalanceAt`，但该字段在接口返回中**不存在** → Chip 恒显示「暂无」。真实数据需从 `RebalanceRecord` 或 summary 的 `lastExecutedAt` 取（后者当前也未回传）。

### 8.4 组合详情无「概览」Tab

4 个 Tab 都是明细视角，缺一个汇总视角（KPI + 目标 vs 实际 + 触发原因 + 最近再平衡）。IA 调整方案已批准但未实施，见 FS-portfolio-ia-cleanup。

---

## 9. 相关文档

- [API_CONTRACT.md](./API_CONTRACT.md) — 接口契约（本文件所有 service 的上游）
- [DATA_MODEL.md](./DATA_MODEL.md) — 字段与索引（前端读到的数据结构来源）
- [CLIENT.md](../manual/CLIENT.md) — 面向使用者的界面操作说明与业务口径
- [DEPLOYMENT.md](../ops/DEPLOYMENT.md) — 本地启动、构建、环境变量
- [PL-3](../product/lines/PL-3-portfolio.md) / [PL-5](../product/lines/PL-5-alerting.md) / [PL-6](../product/lines/PL-6-household.md) — 页面背后的产品判定
