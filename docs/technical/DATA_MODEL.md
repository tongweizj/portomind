# 数据模型参考（DATA_MODEL）

> 受众：**开发者**（改模型 / 写查询）、**排障者**（判断某个字段为什么是 null、为什么重复写不进去）。
> 覆盖：`shared/models/` 下全部模型的**字段、枚举、默认值、索引、写入约束**，以及跨模型引用关系。
> 不覆盖：业务流程与口径（→ [handbook/product/lines/](../product/lines)）、HTTP 接口（→ [API_CONTRACT.md](./API_CONTRACT.md)）、连接串与备份（→ [DEPLOYMENT.md](../ops/DEPLOYMENT.md)）。
> 本文件落在 `docs/handbook/technical/`，与 [API_CONTRACT.md](./API_CONTRACT.md)、[CRON_WORKER_DEV.md](./CRON_WORKER_DEV.md) 同属「开发视角的技术文档」。

> **权威性声明**：本文件是 `shared/models/*.js` 的**派生视图**，不是定义。字段冲突时以代码为准，并回来修本文件。改模型必须同步改这里（`DOCS.md §3.2`：配置与行为描述必须与代码对账）。

---

## 1. 使用约定

**唯一实现**：模型只在 `shared/models/` 定义一份，`server` 与 `cron-worker` 引用同一份——字段与索引不存在第二处定义。

**跨包引用必须带包名**（不要写相对路径穿越 workspace）：

```js
const Asset = require('@portomind/shared/models/asset');
```

**`shared/models/index.js` 不是模型注册表**——它只导出 `db.mongoose` 与 `strictQuery` 设置，不含任何模型。逐个 model 单独 require。

**`strict` 未显式关闭** → mongoose 默认 `strict: true`：**写入未在 schema 中声明的字段会被静默丢弃，不报错**。这是本系统最容易踩的坑，见 §5。

---

## 2. 模型总览

| 模型 | 集合职责 | 关键唯一索引 | 归属产品线 |
|---|---|---|---|
| **Asset** | 标的（资产）主数据 | `symbol` | [PL-1](../product/lines/PL-1-ledger.md) |
| **Transaction** | 交易流水（唯一事实来源） | 无（账户、组合各两条复合查询索引） | [PL-1](../product/lines/PL-1-ledger.md) |
| **Price** | 标的日价格 | `{symbol, timestamp}` | [PL-2](../product/lines/PL-2-market-data.md) |
| **PriceDifference** | 待管理员处理的价格差异（#140） | `{symbol, businessDay}`（仅 `PENDING` 部分唯一） | PL-2 市场数据 |
| **HistoryRefetchJob** | 单资产全历史重抓待办与分段检查点（#142） | `activeKey`（仅活动任务部分唯一） | PL-2 市场数据 |
| **Valuation** | 指数估值分位 | `{indexCode, metric, date}` | [PL-2](../product/lines/PL-2-market-data.md) |
| **Portfolio** | 组合（记账单元 + 目标配置） | 无 | [PL-3](../product/lines/PL-3-portfolio.md) |
| **RebalanceRecord** | 再平衡建议与执行记录（旧流程） | 无 | [PL-4](../product/lines/PL-4-rebalancing.md) |
| **PortfolioCheckRecord** | 操作建议·检查记录（手动 / 日终，不可变快照） | 无（按组合+时间查询） | [PL-4](../product/lines/PL-4-rebalancing.md) |
| **AlertRule** | 提醒规则（含外部信号登记） | 无（三条查询索引） | [PL-5](../product/lines/PL-5-alerting.md) |
| **AlertEvent** | 提醒事件（审计，不可删） | 无（三条查询索引） | [PL-5](../product/lines/PL-5-alerting.md) |
| **FxRate** | 外币兑 CNY 汇率 | `{currency, date, source}` | [PL-6](../product/lines/PL-6-household.md) |
| **MarketDayStatus** | 各市场逐日开休市状态与来源（TASK-129；沪深分别保存） | `{market, date}` | PL-2 市场数据 |
| **TaskRun** | 定时任务运行记录 | `{taskName, runKey}`；活跃 `lockKey` 部分唯一 | [PL-0](../product/lines/PL-0-platform-foundation.md) |
| **User** | 登录账号（单租户多账号；`admin`/`member`） | `username` | [PL-0](../product/lines/PL-0-platform-foundation.md)（认证内核） |
| **Session** | 服务端会话（绝对 7 天 TTL，存 Mongo） | `sid` | [PL-0](../product/lines/PL-0-platform-foundation.md)（认证内核） |
| **SourceAccount** | 券商账户（TASK-094 的来源账户，TASK-117 起为账户身份） | `{broker, accountKeyHash}`（部分唯一） | [PL-1](../product/lines/PL-1-ledger.md) |
| **ImportBatch** | 导入整批提交的状态与补偿记录（非长期历史） | 无（互斥由 LedgerLock 承担） | [PL-1](../product/lines/PL-1-ledger.md) |
| **ImportSession** | 可续办的导入批次：原文件、用户决议、确认范围与逐行状态（TASK-183） | 无 | [PL-1](../product/lines/PL-1-ledger.md) |
| **TransferLeg** | 证券划转先到一端的服务端暂存（TASK-099，不进账本） | 无 | [PL-1](../product/lines/PL-1-ledger.md) |
| **BrokerSymbolMapping** | 已核实的券商代码映射（#184）：券商 + 报表格式 + 报表代码键 → 资产代码，附核实依据；不属于账本 | 无 | [PL-1](../product/lines/PL-1-ledger.md) |
| **LedgerLock** | 账户账本写入锁的租约（TASK-118，非业务数据） | `_id` 即锁键 | [PL-1](../product/lines/PL-1-ledger.md) |
| **LedgerWriteBoundary** | 账本写入边界：开放 / 冻结（TASK-123，非业务数据） | `_id` 恒为 `ledger` | [PL-1](../product/lines/PL-1-ledger.md) |

---

## 3. 引用关系

```text
Asset ──symbol──┬──> Transaction（快照：assetType/market/currency 冗余落库）
                ├──> Price（symbol 大写）
                └──> AlertRule.symbol

SourceAccount ──_id──> Transaction.sourceAccountId（账本归属）

Portfolio ──_id──┬──> SourceAccount.portfolioId（当前归属，可空）
                 ├──> Transaction.portfolioId（历史字段，可空）
                 ├──> RebalanceRecord.portfolioId（旧建议流程）
                 ├──> PortfolioCheckRecord.portfolioId（新检查历史）
                 ├──> AlertRule.portfolioId（可空）
                 └──> AlertEvent.portfolioId（可空，冗余便于筛选）

RebalanceRecord ──executedTransactionIds[]──> Transaction（仅停用系统执行前的历史记录）
                └─sourceRecordId────────────> RebalanceRecord（仅历史：重做的来源记录）

AlertRule ──_id──> AlertEvent.ruleId（**可空**：再平衡通知没有对应规则）
```

**三条必须知道的引用事实**：

1. **Asset 与 Transaction 不靠外键约束，靠 `symbol` 字符串匹配**（MongoDB 无外键）。改资产代码不会级联改交易，反之亦然——**symbol 写法不一致会让下游静默查不到**（见 §5.1）。
2. **`AlertEvent.ruleId` 可空**：`ruleId = null` 表示该事件由再平衡巡检直投（`RB-12`），不受 `AlertRule.active`/`cooldownDays` 管控。
3. **`Transaction` 冗余存了 `assetType`/`market`/`currency`**：这是**有意的快照**，不是规范化失误——历史交易必须按当时的市场/币种结算，资产主数据后续变更不得回溯影响已发生交易。

---

## 4. 逐模型字段

> 格式：`字段: 类型[约束] = 默认值`。`required` 即必填。`ObjectId` 均带 `ref`。

### 4.1 Asset（`shared/models/asset.js`）

| 字段 | 定义 |
|---|---|
| `symbol` | String，required，**unique**，trim，uppercase，1–32 字符，正则 `/^[A-Z0-9][A-Z0-9._-]*$/` |
| `name` | String，required，trim，≤120 |
| `market` | String，required，enum `US`/`CA`/`CN-SH`/`CN-SZ`/`CN-FUND`/`HK` |
| `currency` | String，required，enum `USD`/`CAD`/`CNY`/`HKD` |
| `type` | String，required，enum `stock`/`etf`/`fund`/`bond`/`cash` |
| `assetClass` | String，enum `equity`/`bond`/`gold`/`cash` **或 `null`**，= `null`（未分类） |
| `tags[]` | [String]，每项 trim、≤40，= `[]` |
| `launchDate` | 上市 / 成立日期，Date，可空。日期写入按 UTC 正午存储，使现有各市场本地日期相同。**不填会被价格完整性检查跳过**（`SKIPPED_NO_LAUNCH_DATE`） |
| `active` | Boolean，= `true`。false = 不可用于交易与行情同步 |
| `watchlist` | Boolean，= `false`。**仅展示偏好，不代表可用于业务** |
| `historyImport.firstKey` / `launchKey` | String，仅服务端写入（#143）。尚未换成重抓任务的首次导入 / 上市日期重新评估意图，登记后清除；`active=false` 时保留。本功能上线前的资产没有 `firstKey`，不会自动导入 |
| `createdAt` | Date，= now，**immutable** |

- 索引：`{symbol: 1}` unique（由 `unique: true` 隐式建立，无显式 `index()`）。
- `assetClass` 的 enum 必须显式包含 `null`，否则「未分类」写不进去。
- `type`（证券类型）与 `assetClass`（大类）**正交**：黄金 ETF 是 `type=etf` + `assetClass=gold`。

### 4.2 Portfolio（`shared/models/portfolio.js`）

| 字段 | 定义 |
|---|---|
| `name` | String，required |
| `description` | String |
| `type` | String，enum `活钱`/`稳健`/`长期`，= `稳健` |
| `currency` | String，enum `CNY`/`CAD`/`USD`，= `CAD` |
| `accountType` | String，enum `tiantian`/`xueqiu`/`tfsa`/`rrsp`/`resp`/`taxable`/`other`，= `other` |
| `archived` | Boolean，= `false`。**归档 ≠ 删除**：数据全留，默认列表与 AUTO 调度排除 |
| `targets[]` | `{symbol: String required trim, targetRatio: Number required 0–100, level: String enum asset/asset_class = asset}`。**当前生效目标**（由策略设置同步写入）；旧组合直接以此为唯一目标来源 |
| `strategy` | 子文档（`_id: false`，可缺省）：`{activeLevel: 'asset_class'\|'asset'\|null, assetClassTargets:[{symbol,targetRatio}], assetTargets:[{symbol,targetRatio}]}`。两组目标草稿各自保留已填值；`activeLevel` 指定最多一组生效。旧文档无该字段时由 `targets` 推导（无目标时默认 `asset_class`） |
| `rebalanceSettings` | 子文档，`_id: false`，见下 |
| `createdAt` | Date，= now（**无 `updatedAt`**：本 schema 未启用 timestamps） |

`rebalanceSettings` 子文档：

| 字段 | 定义 |
|---|---|
| `absoluteDeviation` | Number，= `5`（绝对偏离阈值，%） |
| `absoluteDeviationEnabled` | Boolean，= `true`（绝对偏离条件是否启用） |
| `relativeDeviation` | Number，= `10`（相对偏离阈值，%） |
| `relativeDeviationEnabled` | Boolean，= `false`（相对偏离条件是否启用；新组合默认关闭） |
| `timeInterval` | Number，= `60`（时间间隔阈值，天） |
| `timeIntervalEnabled` | Boolean，= `true`（定期复查条件是否启用） |
| `rebalanceSchedule` | String，required，enum `daily`/`weekly`/`monthly`，= `daily` |

- **无索引**（组合数量级为个位数，全表扫可接受）。
- `type`（风险定位）与 `accountType`（真实载体）**正交**，不要合并。
- `targets` 混合模式禁止：存在任一 `level='asset_class'` 则必须全部为 `asset_class`（由 `validateTargets.normalizeTargets` 校验；故 schema 内**不做 uppercase**，大小写按 level 在业务层规范化）。
- 策略设置（#260）通过 `shared/services/portfolio/strategy.js` 一次 `$set` 写入 `targets`、`strategy` 与 `rebalanceSettings`：生效组非空须合计 100%，全 0% / 空配置写为 `targets: []`；未生效组草稿保留。编辑组合基础资料只更新基本字段，不触碰目标与策略。
- 存量文档缺少 `*Enabled` 开关字段时，读取侧按旧口径「对应阈值字段非 `null` 即启用」；完全没有阈值字段时使用新默认值（相对偏离关闭）。`Portfolio` 未启用 mongoose `timestamps`，但 `rebalanceSettings` 有默认值工厂，存量文档缺该字段时读取会得到默认值——注意这与「已落库的旧值」无法区分。

### 4.3 Transaction（`shared/models/transaction.js`）

| 字段 | 定义 |
|---|---|
| `sourceAccountId` | ObjectId → SourceAccount。**账本归属的唯一键**（TASK-118）：持仓、可售份额与现金都以它为界。迁移前的旧流水没有此字段，不能在账户中维护 |
| `portfolioId` | ObjectId → Portfolio，可选，`index: true`。历史字段（原组合，供追溯）：手工录入不再写入；当前归属见 `SourceAccount.portfolioId` |
| `assetType` | String，enum 同 Asset.type；持仓类动作或有标的时 required |
| `symbol` | String，trim，**uppercase**；持仓类动作（`buy`/`sell`/`div_reinvest`/`split`）required，现金类可空（利息、划转、独立费用） |
| `market` | String，enum 同 Asset.market；持仓类动作或有标的时 required |
| `currency` | String，required，enum 同 Asset.currency。有标的为资产币种快照；无标的的现金流水为现金币种 |
| `action` | String，required，enum 见 `shared/constants/transaction.constants.js`：持仓类 `buy`/`sell`/`div_reinvest`/`split`/`transfer_out`/`transfer_in`（`split` 拆股，TASK-098；`transfer_*` 证券划转两端，TASK-099；`split` 仅经流水导入写入，`transfer_*` 经导入或账户内「证券划转」写入，TASK-121）；现金类 `div_cash`/`tax`/`interest`/`cash_in`/`cash_out`/`fee`（TASK-097）、`fx`（TASK-101 换汇，每端一条，两端同 `pairGroupId`）；现金类与 `fx` 及无数量的分红目前仅经导入写入 |
| `quantity` | Number，> 0（`split`：带符号份额变动，拆股为正、合股为负，非零）；持仓类动作 required，现金类可空 |
| `price` | Number，`min: Number.EPSILON`（> 0）；持仓类动作 required（`split` 除外，拆股不记单价），现金类可空 |
| `splitRatio` | Number，可选，> 0（TASK-098）：拆股比例 = 新份额 / 旧份额（1 拆 2 为 2，10 合 1 为 0.1）；已知时重放核对 `拆股前份额 ×(splitRatio−1) = quantity` |
| `fee` | Number，= `0`，min 0。买入计入成本、卖出从净得扣除 |
| `date` | Date，required，= now。**业务日期**，决定持仓重放的顺序。重放顺序 `(当地交易日, orderRank, date, 导入批次, sequence, _id)`（当地交易日：带时刻流水按其 `timeZone`（缺省 `MARKET_TIMEZONE`）取日历日，仅日期流水取存储的 UTC 日期；`positionCalculator.localTradeDay`）（`positionCalculator.compareTransactions`，预览 / 确认后重放 / 编辑共用；同一时刻手动流水在导入流水之前，字符串按码位比较） |
| `notes` | String，trim，≤500 |
| `source` | 子文档，可选：`{kind:'import', format:'standard'\|'wealthsimple'\|'questrade', fileName, rowNumber, rowNumberKind:'original'\|'file', externalId(券商原成交编号，无则 null，从不合成), importBatchId, rawHash}`；账户内直接发起的划转为 `{kind:'manual', importBatchId}`（TASK-121） |
| `dateKind` | `datetime`（保留明确时刻，含午夜）/ `date`（仅日期，存当日 UTC 零点，同手动录入）；手动录入为空 |
| `timeZone` / `timeZoneSource` | 成交时刻所用 IANA 时区；来源 `report`（报表自带）/ `user`（报表有时间无时区，用户确认北京或多伦多，TASK-096）。仅日期精度不记录 |
| `settlementDate` / `settlementStatus` | 券商结算日（独立于成交日）；`known` / `unknown`（报表未提供，`settlementDate` 留空，不以成交日代替） |
| `cashAmount` / `cashCurrency` / `cashAmountSource` | 带符号现金净额（流入正、流出负）、实际现金币种（可与资产 `currency` 不同）、来源（`broker` 券商给出，保留分币差异 / `derived` 由数量 × 单价 ± 佣金推算）。现金类流水的金额即 `cashAmount` |
| `cashFxRate` | TASK-100：跨币种成交的报表汇率（1 资产币种 = `cashFxRate` 现金币种，如 Wealthsimple 美股以 CAD 结算）。`price` / `fee` / `grossAmount` 已按它换回资产币种（持仓成本保留资产币种），`cashAmount` 保持券商现金净额；同币种成交留空 |
| `fundingReasonStatus` | #173：现金流水的资金原因待补充（补助、供款冲正、费用返还等），取值 `unconfirmed`。用户补录原因后清除（#175） |
| `fundingReason` / `fundingReasonRecordedAt` / `fundingReasonRecordedBy` | #175：用户补录的资金原因（自由文本，≤200 字）、记录时间与操作人（用户名）。只作提示，不参与现金、持仓与汇总；重新导入与导入更新不覆盖 |
| `feeSource` | `broker`/`derived`/`user`/`confirmed_zero`（佣金缺失不按 0 处理，需推算、补填或明确确认） |
| `grossAmount` | 数量 × 单价（无编号成交匹配字段，不含佣金与净额） |
| `pairGroupId` / `sequence` | 成对流水组号（TASK-101 换汇两端：报表 `pair_group` 原值，或建议 / 用户指定配对生成的 `fx-<hash>`；两端共同入账，单端不入账）；同一报表内原行顺序（时间正序），同一时刻同批次按此重放 |
| `orderRank` | Number，可选（TASK-096）：用户确认的同日先后，仅在同一当地交易日内生效（默认 0；确认「之前」为负、「之后」为正）。编辑改动成交日时清除 |
| `carryCost` / `carryCostCurrency` / `carryCostSource` / `transferFxRate` | TASK-099，仅 `transfer_in`：承接成本（转入资产原币种，重放时代替 `qty×price`）；来源 `report`（报表划转成本）/`carried`（同币种承接转出端移动平均成本）/`fx`（转出成本 × 换算依据）/`user`（用户补填）/`unconverted`（成本未知，#224）；换算依据 = 1 单位转出资产币种折合的转入资产币种 |
| `costUnconverted` | #224：划转端成本未知时为 `true`（来自非资产币种成本的结单期初，未换算）。两端都没有单价快照 `price`；`transfer_in` 另无 `carryCost`，`carryCostSource:'unconverted'` |
| `transfer` | TASK-099：`{direction:'out'\|'in', counterpartSourceAccountId, stagedLegId?}`（`counterpartPortfolioId` 仅见于 TASK-119 之前的流水）。两端以同一 `pairGroupId` 关联、同一 `source.importBatchId` 共同入账；`price` 为每单位成本快照（转出 = 转出前均价，转入 = 承接成本 / 份额），不参与重放 |
| `status` | `pending`/`committed`，仅导入写入。`pending` 行对全部读取方不可见（统一经 `shared/services/transaction/visibility.js`），手动录入与旧数据无此字段 |
| `createdAt` / `updatedAt` | 由 `timestamps: true` 自动维护 |

- 索引：`{sourceAccountId: 1, date: -1, _id: -1}`（账户内倒序列表）、`{sourceAccountId: 1, symbol: 1, date: 1, _id: 1}`（账户内单标的重放）（TASK-118）；`{portfolioId: 1, date: -1, _id: -1}`（组合内倒序列表）、`{portfolioId: 1, symbol: 1, date: 1, _id: 1}`（组合内单标的重放）；TASK-094 新增部分索引 `{sourceAccountId, source.externalId}`（**非唯一**：判重在业务层按账户进行）、`{sourceAccountId, source.rawHash}`、`{source.importBatchId}`。
- **无唯一索引**：允许同一 `(portfolioId, symbol, date, action, quantity, price)` 重复落库。CSV 导入的幂等**不靠数据库约束**，靠业务层判重（当前实现有缺陷，见 §5.2）。
- `action` 语义：`div_reinvest` 转增持仓且成本含费；现金类（`div_cash`/`tax`/`interest`/`cash_in`/`cash_out`/`fee`/`fx`）不进持仓、不参与超卖重放，持仓计算直接跳过（现金余额核对见后续工单）。手工入金 / 出金（`cash_in` / `cash_out`）无 `source`，只有 `currency` = `cashCurrency`、带符号 `cashAmount`（无 `cashAmountSource`）、`date`、`notes`，可编辑、删除；带导入来源的同类流水只读。
- 划转语义（TASK-099）：`transfer_out` 按转出前均价减记数量与成本、不产生已实现盈亏、不得超过当时持仓；`transfer_in` 按 `carryCost` 增加数量与成本（缺 `carryCost` 报 `INVALID_CARRY_COST`，不猜成本）。划转流水不可编辑（`400 TRANSACTION_NOT_EDITABLE`，界面只对 `MANUAL_ACTIONS` 显示「编辑」，Human 决定 10）；删除划转或换汇的一端时，同批写入的同组号另一端一并删除（可跨账户，两端账户同时持锁并各自校验），不留单边。
- `split` 语义（TASK-098）：份额按 `quantity` 变动、总成本与已实现盈亏不变、单位成本按新份额重算；拆股前须有持仓（否则重放报 `SPLIT_NO_POSITION`），比例与份额变动冲突或拆后份额不为正报 `SPLIT_RATIO_CONFLICT`（均为 `400`，删除 / 编辑使之后拆股失去依据的流水同样被拒）。

### 4.4 Price（`shared/models/price.js`）

| 字段 | 定义 |
|---|---|
| `symbol` | String，required，trim，uppercase，≤32 |
| `name` | String，trim（冗余，便于展示） |
| `price` | Number，required，min 0 |
| `currency` | String，trim，uppercase |
| `market` | String，trim，uppercase |
| `timestamp` | Date，required，= now |
| `source` | String，enum `MANUAL`/`HISTORY`/`DAILY`，可缺省（= 来源不明的旧记录） |
| `locked` | Boolean，可缺省。锁定后自动写入不得改动 |
| `updatedAt` / `updatedBy` | 最后写入时间；手工写入的操作人 `{id, username}` |
| `corrections` | 可缺省。手工改写已有记录时追加 `{previousPrice, previousSource, at, by}`（原价、原来源、修改时间、操作者） |

- 索引：`{symbol: 1, timestamp: 1}` **unique**；`{timestamp: -1, symbol: 1}`（按日取全市场）。
- `timestamp` 是 **UTC Date**。**业务日** = 价格时刻在资产市场当地的日期；新记录的桶 = 该日期在 `MARKET_TIMEZONE` 的零点。旧记录可能是任意时刻或落在前一日桶，写入时按 `MARKET_TIMEZONE` 日区间识别并就地更新，不搬移。
- 价格口径：股票 / ETF 存交易当日**实际收盘价**（东财 `fqt=0`；Yahoo 按拆股事件还原），场外基金存**单位净值**，币种为资产原币种。
- **无 `change` / `prevClose` 字段**：涨跌幅全部由客户端派生（相邻两条对比），这是有意设计，不是缺字段。

**写入规则**（唯一实现 `shared/services/priceStorage.service`）：同一资产同一业务日只有一条有效价格，即读者所见的最新一条。

| 已存价格 | 日常同步 `DAILY` | 历史行情 `HISTORY` | 管理员 `MANUAL` |
|---|---|---|---|
| 无 | 写入 | 写入 | 写入 |
| `DAILY` | 覆盖 | 覆盖（须开关）；同值则升级为 `HISTORY` | 覆盖 |
| `HISTORY` | 保留 | 覆盖（须开关） | 覆盖 |
| `MANUAL` 或 `locked` | 保留 | 保留 | 覆盖 |
| 来源不明 / 同日多条 | 保留，记差异 | 保留，记差异 | 覆盖最新一条 |

- 开关 `PRICE_OVERWRITE_ENABLED`（默认 `false`）关闭时，历史价与已存自动价不同则保留并记差异。
- 尚未收盘当日的历史行情按 `DAILY` 对待。自动来值币种与资产原币种不符时不写入（含空白日期）。行情源未返回的日期不改动。
- 按记录 id 的 `PUT /api/prices/:id`（可改代码与日期）是唯一不经该实现的写入，只复用更正审计与差异关闭。
- 自动写入以读到的价格、来源、锁定状态做条件更新，冲突则重读后重新判定。
- 差异记录 `PriceDifference`（`shared/models/priceDifference.js`）：每个 `{symbol, businessDay}` 至多一条 `PENDING`，含新旧价、来源与原因；管理员处理后为 `ACCEPTED`（采用来价）或 `DISMISSED`（保留并锁定旧价）；当日之后有手工写入则为 `SUPERSEDED`。均记 `resolvedBy` / `resolvedAt`。
- 已保存的估值快照不随价格更新重算。
- **启用覆盖前**：在数据副本上运行 `server/scripts/inventory-prices.cjs`（只读，列出同日冲突、旧时间戳、休市日记录、旧代码写法）。归并策略为不物理合并、以最新一条为有效价格；在副本上确认后再设开关。

### 4.5 FxRate（`shared/models/fxRate.js`）

| 字段 | 定义 |
|---|---|
| `currency` | String，required，enum `USD`/`CAD`/`HKD`（**只有这三种**，CNY 不入库） |
| `rateToCny` | Number，required，`[0.000001, 100000]` |
| `date` | Date，required，**实际报价日期**（UTC 零点表示的日历日）：Valet 取观测日 `d`，er-api 取 `time_last_update_utc` 换算的多伦多批次日，H.10 / 人工取报价日 |
| `source` | String，enum `valet`/`er-api`/`h10`/`manual`，= `er-api` |
| `dateBasis` | String，enum `quote`/`sync`，= `quote`。`sync` 表示 `date` 仅是同步日期（存量 er-api），保留供核对，**不参与同日取值**；无该字段的存量记录按 er-api → `sync`、其余 → `quote` 解释 |
| `providerUpdatedAt` / `syncedAt` | Date，可空。供应商原始更新时间（er-api `time_last_update_utc`）/ 本系统同步时间 |
| `inputs` | Mixed，可空。参与折算的原始序列值，如 `{FXUSDCAD, FXCNYCAD}` |
| `note` | String，trim，≤200，= `''` |
| `createdAt` / `updatedAt` | `timestamps: true` |

- 索引：`{currency: 1, date: -1, source: 1}` **unique**（#133，原 `{currency, date}` unique 已由 `server/scripts/migrate-fx-rates.cjs` 迁移替换）。同日同币种各来源各存一条，同源重跑按 `(currency, date, source)` 幂等，修订只更新该来源。
- **同日取值优先级**：Valet → er-api（备份）→ H.10 → 人工录入（`shared/constants/fx.constants.js`）。统一入口 `shared/services/fxRate.service`：`getRateForDate` / `getRatesForDate` / `getRateAsOf`（交易日历 #128）；`getLatestRates` / `getLatestRateDocs`（家庭与券商账户估值）用同一规则，仅当某币种没有任何可信报价日期记录时才退回存量 `sync` 记录以保持估值可读。
- **采集**：`collectValetRange`（按日期范围，`FXUSDCAD÷FXCNYCAD`、`1÷FXCNYCAD`、`FXHKDCAD÷FXCNYCAD`，缺项与停发日分别返回）、`collectErApiBackup`、`collectDailyRates`。
- **迁移**：`node server/scripts/migrate-fx-rates.cjs --uri <含库名连接串> [--execute]`，不带 `--execute` 只盘点；幂等，不删除存量与人工记录。
- **部署顺序（先迁移再部署）**：新唯一索引 `(currency,date,source)` 与旧 `(currency,date)` 唯一索引不能共存于写入路径——旧索引仍在时，同日第二个来源的写入会 E11000。上线 #133 代码前先**停 cron-worker 的汇率写入**（停进程或暂不启动新版），对目标库执行 `--execute` 迁移，确认索引已换，再部署 server / 启动 cron-worker。若迁移前已部署，`upsertQuote` 遇到旧索引的重复键会抛出指向 `migrate-fx-rates.cjs` 的明确错误（而不是裸 E11000）。仓库内暂无 `docs/handbook/ops/DEPLOYMENT.md`，部署清单恢复后应链接本条。
- **手工报价被遮蔽**：人工录入优先级最低；`PUT /api/family/fx/rates/:currency` 写入手工报价时，若同日已有更高优先级来源，手工报价照常保留但**不被取值采用**，响应带 `shadowedBy`（遮蔽它的来源列表）。之后才到达的更高优先级来源同样会遮蔽它。
- **契约口径**：`rateToCny` 的语义是「**1 单位外币 = rateToCny 元人民币**」（如 1 USD ≈ 7.2 CNY）。全部折算代码按此口径乘算。
- ⚠️ 采集端当前违反上述契约，见 §5.3。

### 4.6 Valuation（`shared/models/valuation.js`）

| 字段 | 定义 |
|---|---|
| `indexCode` | String，required，trim，uppercase，≤12 |
| `indexName` | String，trim，≤60，= `''` |
| `metric` | String，required，enum `pe`/`pb` |
| `value` | Number，required，min 0 |
| `percentile` | Number，required，0–100 |
| `date` | Date，required |
| `source` | String，enum `manual`/`external`，= `manual` |
| `note` | String，trim，≤200，= `''` |
| `createdAt` / `updatedAt` | `timestamps: true` |

- 索引：`{indexCode: 1, metric: 1, date: -1}` **unique**。
- `percentile` 是**用户手填/外部抄录**的历史分位，不是本系统自算 —— 系统不持有历史估值序列，无法反推。
- 服务 `AlertRule.ruleType='valuation_percentile'` 的评估输入。

### 4.7 RebalanceRecord（`shared/models/rebalanceRecord.js`）

| 字段 | 定义 |
|---|---|
| `portfolioId` | ObjectId → Portfolio，required |
| `timestamp` | Date，= now（**与 `createdAt` 重复**，历史遗留字段，保留勿删） |
| `mode` | String，required，enum `AUTO`/`MANUAL` |
| `suggestions[]` | [Mixed]，required。元素格式由 `suggestionGenerator` 决定，**schema 不约束** |
| `status` | String，enum `PENDING`/`EXECUTED`/`REVOKED`，= `PENDING`。`EXECUTED` = 已调仓，TASK-120 起只由「标记为已调仓」写入，不产生流水；`REVOKED` 仅历史记录 |
| `triggeredThresholds[]` | [String]，= `[]`。命中的阈值类型（如 `absolute`/`relative`/`time`） |
| `thresholdDetails[]` | [Mixed]，= `[]`。逐标的 target/current/绝对偏离/相对偏离 |
| `warnings[]` | [String]，= `[]` |
| `feeModel` | Mixed，= `{}` |
| `cashBudget` | Number，= `0`，min 0 |
| `funding` | Mixed，= `{}` |
| `classMode` | Boolean，= `false`。true = 建议由大类目标摊分生成（CM-08） |
| `executedTransactionIds[]` | [ObjectId → Transaction]。仅历史：停用前系统执行写入的交易；非空的记录不可取消标记 |
| `reversalTransactionIds[]` | [ObjectId → Transaction]。仅历史：撤销时生成的反向交易 |
| `sourceRecordId` | ObjectId → RebalanceRecord，= `null`。仅历史：重做的来源 |
| `executedAt` / `revokedAt` | Date，= `null`。`executedAt` 为标记时间，时间间隔阈值以最近一条 `EXECUTED` 计，生成时间不晚于它的 `PENDING` 建议视为失效；`revokedAt` 仅历史 |
| `createdAt` / `updatedAt` | `timestamps: true` |

- **无索引**：按 `portfolioId + timestamp` 查历史，组合级数据量小。
- `suggestions` / `thresholdDetails` / `feeModel` / `funding` 全是 `Mixed`：**改动其内部结构不会触发 mongoose 校验，也不会报错**。改这些结构的成本全在调用方，务必同步改读取方。

### 4.8 AlertRule（`shared/models/alertRule.js`）

| 字段 | 定义 |
|---|---|
| `scope` | String，required，enum `asset`/`portfolio` |
| `portfolioId` | ObjectId → Portfolio，= `null` |
| `symbol` | String，trim，uppercase，= `''` |
| `name` | String，required，trim，≤120 |
| `ruleType` | String，required，enum `price_above`/`price_below`/`gain_loss_pct`/`drift_exceed`/`signal`/`high_52w`/`low_52w`/`valuation_percentile` |
| `params` | Mixed，= `{}`。按 `ruleType` 定形状，见下 |
| `direction` | String，enum `buy`/`sell`/`hold`，= `null`（`signal` 必填） |
| `reason` | String，trim，≤500，= `''`（`signal` 的理由摘录） |
| `validUntil` | Date，= `null`。过期后由评估引擎置 `active=false`（非物理删） |
| `cooldownDays` | Number，= `7`，0–365。0 = 仅同日幂等去重 |
| `active` | Boolean，= `true` |
| `createdAt` / `updatedAt` | `timestamps: true` |

`params` 按规则类型：

| ruleType | params 形状 | 触发条件 |
|---|---|---|
| `price_above` / `price_below` | `{threshold: Number}` | **严格**大于/小于（等于不触发） |
| `gain_loss_pct` | `{pct: Number}` | 正 = 浮盈超 pct%；负 = 浮亏超 \|pct\|% |
| `drift_exceed` | `{drift: Number}` | 组合偏离超阈值（复用 `thresholdChecker` 口径） |
| `signal` | 无（用 `direction` + `reason`） | 有效期内常显，不「触发」 |
| `high_52w` / `low_52w` | `{lookbackDays?: Number = 365}` | 严格突破区间极值 |
| `valuation_percentile` | `{indexCode, metric: pe\|pb, threshold: 0–100, direction: above\|below}` | 读 `Valuation` 判定 |

- 索引（均非唯一）：`{active:1, ruleType:1}`、`{portfolioId:1, active:1}`、`{symbol:1, active:1}`。
- **`ruleType` 全部是价格/估值类**，没有「数据陈旧」「任务连续失败」——数据质量类告警当前无法通过本模型表达（见 §5.4）。

### 4.9 AlertEvent（`shared/models/alertEvent.js`）

| 字段 | 定义 |
|---|---|
| `ruleId` | ObjectId → AlertRule，**= `null`**（null = 再平衡直投，无规则） |
| `portfolioId` | ObjectId → Portfolio，= `null`（冗余，便于筛选与跳转） |
| `symbol` | String，trim，uppercase，= `''` |
| `level` | String，enum `info`/`warning`/`action`，= `info` |
| `title` | String，required，trim，≤200 |
| `content` | String，trim，≤1000，= `''` |
| `snapshot` | Mixed，= `{}`。触发时的价格/成本/漂移快照 |
| `triggeredAt` | Date，= now |
| `status` | String，enum `unread`/`read`/`dismissed`，= `unread` |
| `createdAt` / `updatedAt` | `timestamps: true` |

- 索引（均非唯一）：`{status:1, triggeredAt:-1}`、`{ruleId:1, triggeredAt:-1}`、`{portfolioId:1, status:1}`。
- **事件不可删除**（审计要求），只能改 `status`。
- `snapshot` 是 `Mixed`：结构随规则类型变化，前端读取时必须做空值兜底。
- **无 TTL 索引**：事件表只增不减（见 §5.5）。

### 4.10 TaskRun（`shared/models/taskRun.js`）

| 字段 | 定义 |
|---|---|
| `taskName` | String，required，trim。**必须稳定**，是防重键的一半 |
| `runKey` | String，required，trim。防重键的另一半（通常含市场日/组合 id） |
| `trigger` | String，enum `SCHEDULED`/`MANUAL`，= `SCHEDULED` |
| `status` | String，enum `RUNNING`/`SUCCEEDED`/`PARTIAL`/`FAILED`，= `RUNNING` |
| `startedAt` | Date，required |
| `endedAt` | Date |
| `durationMs` | Number |
| `lockKey` | String，trim，= `undefined`（旧记录无该字段）。仅活跃（`status='RUNNING'`）时参与部分唯一索引；终态时由任务外壳 `$unset` 释放。**不进入 HTTP 契约** |
| `progress` | 子文档 `{completed:Number,total:Number,updatedAt:Date}`，= `undefined`。TASK-070 起带 `lockKey` 的活跃任务最多每 1 秒写一次心跳；旧记录无该字段。`updatedAt` 缺失时读侧以 `startedAt` 作为心跳 |
| `totalCount` / `successCount` / `failureCount` | Number，= `0` |
| `failures[]` | `{item, category, provider, retryable, message, status?, responseBody?}`，`_id: false`。行情请求有 HTTP 响应时可记录状态及最多 4096 字符的脱敏正文摘要。 |
| `result` | `Mixed`，可空。写侧形状见 [CRON_WORKER_DEV.md §5.5](./CRON_WORKER_DEV.md#55-result-字段与跳过观测task-057)；读侧缺失表示契约未就绪，不得折算为 0 |
| `createdAt` / `updatedAt` | `timestamps: true` |

- 索引：`{taskName: 1, runKey: 1}` **unique**（防重键）；`{startedAt: -1, taskName: 1}`（按时间倒序巡检）；`{lockKey: 1}` **unique partial**，`partialFilterExpression: {status:'RUNNING', lockKey:{$type:'string'}}`（`taskrun_active_lock_unique`，TASK-070 跨进程互斥）。
- **锁语义**：只约束活跃且带锁的任务；终态记录即使残留 `lockKey` 也不参与唯一约束，正常路径仍会 `$unset` 释放。旧记录没有 `lockKey`，无需迁移。stale 只由读侧按心跳判定，不自动释放；下一次触发才会条件恢复过期运行（置 `FAILED`、`runKey=interrupted:<id>`、释放锁）后创建新运行。`runKey` 的稳定契约以正常记录为准；`interrupted:*` 是恢复专用的审计改键，必须以 `runId` 关联原运行。
- **语义边界**：`successCount` 计的是「处理动作调用成功」，**不等于「有新数据入库」**——见 §5.6。
- 契约细节（runKey 构造、四态含义、退出码、result 形状）的唯一归属是 [CRON_WORKER_DEV.md §5](./CRON_WORKER_DEV.md)，此处不重复。

---

### 4.11 User（`shared/models/user.js`，TASK-058 U1）

| 字段 | 定义 |
|---|---|
| `username` | String，required，unique，**lowercase**，trim，3–32；`match: /^[a-z0-9][a-z0-9_.-]{2,31}$/`（ED-4：登录时同样先归一化） |
| `passwordHash` | String，required，**`select:false`**（只有登录校验/改密/重置显式 `select('+passwordHash')`）；bcryptjs cost 10 |
| `role` | String，enum `admin`/`member`，= `member` |
| `active` | Boolean，= `true`（用户只停用不删除，FS NG8） |
| `mustChangePassword` | Boolean，= `false`；首部署 seed / 管理员建号 / 重置密码后为 `true`，硬拦截业务端点（403 `PASSWORD_CHANGE_REQUIRED`） |
| `lastLoginAt` | Date，= `null`（登录成功更新；本期唯一审计字段） |
| `createdAt` / `updatedAt` | `timestamps: true` |

- 索引：`{username: 1}` **unique**。
- 不变量：任意时刻至少一个 `active=true && role='admin'`；停用/降级唯一 admin → `409 LAST_ADMIN_PROTECTED`；管理员不能停用自己（`409 CANNOT_DEACTIVATE_SELF`），不能重置自己密码（`409 SELF_RESET_FORBIDDEN`，D9）。
- 业务模型**零改动**：账号与数据归属无关，不加 `ownerId`/`tenantId`（FS NG2）。

### 4.12 Session（`shared/models/session.js`，TASK-058 U1）

| 字段 | 定义 |
|---|---|
| `sid` | String，required，unique（服务端生成 32 字节随机数 base64url，即 cookie `pm_sid`） |
| `userId` | ObjectId ref `User`，required，index |
| `createdAt` | Date，= `Date.now`，**`expires: SESSION_TTL_DAYS*86400`**（全仓首个 TTL 索引，绝对过期；ED-3） |
| `lastSeenAt` | Date，= `Date.now`（**仅审计，不续期**） |
| `ip` / `ua` | String，= `null`（ua 截断 200） |

- 索引：`{sid:1}` unique；`{userId:1}`；`{createdAt:1}` TTL（Mongo 清理，最长延迟约 60s）。
- 停用用户 / 重置密码 / 本人改密（保留当前会话）→ `Session.deleteMany({userId})` / `{userId, sid:{$ne:current}}`；登出删除当前 `sid`。
- Cookie：`httpOnly` + `SameSite=Lax` + `Path=/` + 生产 `Secure` + `maxAge=TTL`（`COOKIE_SECURE` 可覆盖）。

---

### 4.13 SourceAccount（`shared/models/sourceAccount.js`，TASK-094 / TASK-117）

界面一律称「券商账户」，身份是 `_id`。增删改查在 `shared/services/brokerageAccount.service.js`。

| 字段 | 定义 |
|---|---|
| `broker` | enum `wealthsimple`/`questrade`/`other`（与 client `SOURCE_BROKERS` 同步）。新建必填；仅迁移产生的待补账户可缺 |
| `accountKeyHash` | `sha256(broker + ':' + 规范化账号)`；**不存完整账号**。哈希含券商，换券商必须重填标识。待补账户为空 |
| `accountKeyLast4` | 账号末 4 位，仅展示 |
| `alias` | 用户确认过的账户名称，≤60，可改，**不参与身份识别**。新建必填；缺失 = 名称未确认 |
| `temporaryName` | 迁移写入的临时名称（如「券商账户 4827」），仅在 `alias` 缺失时显示；两者都缺时由 `_id` 稳定推出 |
| `accountType` | 账户类型（自由文本，≤60，可后补） |
| `portfolioId` | 当前归属组合，单值，`null` / 缺失 = 未分配。**归属的唯一事实**：加入、转入、移出都是对本字段的一次条件更新（`shared/services/portfolio/members.js`），账户因此至多属于一个组合；组合与家庭读数由它实时推导，没有副本 |
| `portfolioIds` | 旧导入流程留下的历史组合，不推断归属、不参与汇总 |
| `ledgerEpoch` | 「清空全部流水」（#190）写入的纪元，由请求键派生（重试幂等）；计入导入预览的账本指纹，清空前生成的预览一律作废 |
| `opening` | #185 结单期初（可空）：账户在结单日终的持仓与分币种现金，账本从结单日次日起重放。**不是流水**：不进 `Transaction`，没有已实现盈亏，也不是家庭外部出入金。字段：`state: 'active'\|'superseded'`、`revision`（更正递增）、`contentHash`（内容摘要，幂等判定）、`statementDate`（YYYY-MM-DD，期初日）、`evidence:{accountLast4, accountVerified, documentLabel, note}`（只存末 4 位；完整标识与本账户核对一致才 `accountVerified`）、`positions:[{symbol, assetType, market, currency, quantity\|null, cost:{amount\|null, currency\|null}}]`、`positionsComplete`（结单持仓清单已确认列全）、`cash:[{currency, amount\|null}]`、`cashComplete`、`corrections:[旧版本快照 + reason]`、`supersededAt`、`reconciliation`。**缺失一律 `null`，永不按 0 补齐**；覆盖范围（positions / cash 为 complete 或 partial、`fullyVerified`、缺项）由内容推导，不单独存。重放口径：成交日不晚于期初日的份额 / 成本已含在期初持仓；现金按现金日期（成交结算日，其余活动日）不晚于期初日的已含在期初现金；份额与带币种的剩余成本都已给出的持仓并入重放；成本币种与资产币种不同时按原口径保留、不换算，重放中的成本记为 `null`（见「跨币种持有与未换算成本」）。`superseded` 表示补齐的早期流水与期初一致后期初影响被流水取代（状态位，非加减，重试不累加）。`ledgerEpoch` 之外，`opening` 的 `revision:state:contentHash` 同样计入导入预览账本指纹 |

- 唯一索引：`{broker, accountKeyHash}`（`partialFilterExpression: accountKeyHash 为字符串`）。同账号跨批、跨组合识别为同一来源；新建、编辑、补齐资料都由它保证唯一。另有查询索引 `{portfolioId: 1}`。
- **资料待补**：缺 `broker`、`accountKeyHash` 或 `alias` 任一项即为待补，由 `isProfilePending` 推导，不落库。待补账户可读、可汇总、可编辑，补齐后才能导入（`409 SOURCE_ACCOUNT_PROFILE_PENDING`）。
- 删除仅限没有任何流水（含 `pending`）且没有暂存待配对划转的账户；判断与删除都在账户锁内完成。
- 现金核对（TASK-103，`shared/services/transactionImport/cashReconciliation.js`）：按 `sourceAccountId` 读取全部可见流水，按 `cashCurrency` 分币种、按现金日期（成交用 `settlementDate`，`settlementStatus='unknown'` 的成交单列；现金类无结算日用活动日）归入期间；换汇两端按 `(source.importBatchId, pairGroupId)` 分组。期初 / 期末余额由请求提供，不落库，无新字段。接口见 [API_CONTRACT](API_CONTRACT.md)。

### 4.14 ImportBatch（`shared/models/importBatch.js`，TASK-094）

账本批次的预写日志。TASK-121 起除导入外，也记录账户划转与成对删除，三类共用同一套写入与恢复。

| 字段 | 定义 |
|---|---|
| `kind` | `import`（缺省）/ `transfer` 账户内直接划转 / `deletion` 成对删除，以及整账户清空 / 删除账户（#190，`requestKey = clear:<mode>:<账户>:<scopeToken>`，`counts:{own,counterpart,staged,counterpartAccountIds}`） |
| `sourceAccountId` | 目标券商账户（划转为转出方） |
| `accountIds` | 本批写入前锁定的全部账户 |
| `requestKey` / `requestHash` | 仅 `transfer`：`<转出账户>:<requestId>` 与请求内容摘要，保证同一请求只入账一次；回滚时清除 `requestKey`，允许原样重试 |
| `deletes` | 仅 `deletion`：要一起删除的流水。日志落库即已决定删除，中断后只向前补完 |
| `portfolioId` / `lockKey` / `parentBatchId` | 历史字段：TASK-119 之前按组合加锁时写入，现行代码不再写入；回收旧批次时清除 `lockKey` |
| `status` | `committing` → `committed` 或 `rolled_back` |
| `previewToken` / `ledgerFingerprint` | 本次确认核对过的预览凭据 |
| `phase` | `flipped`：pending→committed 翻转已完成，之后的故障只向前补完，不回滚。翻转后、本字段落盘前中断的批次，以本批新流水已可见判定为已翻转 |
| `counts` / `updates` / `error` | 当次结果计数；更新类处置（TASK-095）改写前的原值 `[{transactionId, before, unset}]`（先写后改，回滚 / 崩溃回收时恢复）；失败原因 |

- 互斥只靠账户锁（§4.16）：一次确认同时持有本账户与全部划转对端账户的锁，期间其他导入、手工写入与删除账户返回 `409 IMPORT_IN_PROGRESS`；取得锁后先回收所涉账户遗留的 `committing` 批次，再写入。
- 索引：`{sourceAccountId, status}`（查找遗留批次）；`{requestKey}` 部分唯一索引（划转幂等）；`{deletes}` 部分索引（识别重复删除）；`{lockKey}` 部分唯一索引为历史保留。
- 整批写入：新行先以 `status:'pending'` 写入，单语句翻转为 `committed`；失败即删除本批 pending 行、按 `updates` 恢复旧流水并标 `rolled_back`；进程崩溃留下的批次由下一个取得账户锁的写入者回收（未翻转则回滚，已翻转则补完）。单机 MongoDB 无多文档事务，故采用应用层方案。
- 跨账户划转（TASK-099）：两端流水同属一次翻转，进程崩溃不会单边可见。mongod 在翻转或成对删除的语句执行途中崩溃时，可能暂时只剩一端可见；租约到期（最多 60 秒）后，任一账户的下一次写入或重试会补完（TASK-121）。批次各步写入都以 `j:true` 写关注（落盘日志后才应答）：mongod 默认约 100ms 才刷日志，否则它崩溃重启时进程先前已应答的写入可能丢失、之后的写入却落在重启后的实例上，恢复失去依据（TASK-121）。

### 4.14a ImportSession（`shared/models/importSession.js`，TASK-183 / Spec #182）

用户视角的「同一份原报表」。原文件只上传一次，关闭页面、超过单次确认上限或写入中断后凭批次号续办。与 ImportBatch（账本写入的预写日志）分工不同：本模型不参与账本事务，账本事实仍以 Transaction 为准，进度由重算预览得出。

| 字段 | 定义 |
|---|---|
| `sourceAccountId` / `format` / `fileName` / `fileHash` | 目标账户、格式、文件名与内容摘要 |
| `file` | `{encoding:'text'｜'base64', content}`：原文件 |
| `input` | 用户决议与映射：`resolutions`、`symbolMap`、`timeZone`、`partial`、`mapping`、`corrections` |
| `status` | `open` / `completed`（确认范围内全部写完且无待处理行）/ `closed` |
| `held` | 行身份（`rawHash#同内容序号`，不依赖行号）→ `{code, reason, rowNumber, since}`：此前因疑似重复待核对的行；缺乏新证据（用户决议）时不因账本变化自动改判为可新增（`HELD_FOR_REVIEW`），新批次沿用同账户未结束批次的 `held` |
| `approval` | 用户确认过的预览：`{previewToken, approvedAt, confirmedAccountId, total, rows:[{key, disposition, symbol, currency, assetId}]}`；分批写入只放行其中未变化的行，映射 / 资产 / 处置变化或新冒出的可写入行回到待核对（`RECHECK_REQUIRED`）。保存决议或调用 `invalidateApprovals`（期初更正、映射 / 资产变化的挂点）后清空 |
| `rows` / `lastError` | 最近一次预览的逐行状态快照（含已入账流水号）；最近一次写入失败原因 |
| `leaseToken` / `leaseUntil` | 同一批次的确认租约（5 分钟，过期可接管）：并发确认只有一个进行，另一个 `409 IMPORT_SESSION_BUSY` |

- 逐行状态 `status`：`written` 已入账、`duplicate` 同文件重复、`skipped`、`staged` 待配对、`needs_review` 待核对、`error`、`ready` 可写入、`approved_pending` 已确认待写入。
- 索引：`{sourceAccountId, status, updatedAt}`。

### 4.15 TransferLeg（`shared/models/transferLeg.js`，TASK-099）

证券划转先到的一端（Human 决定：服务端暂存）。只存在于本集合，对任何账本读取方不可见。

| 字段 | 定义 |
|---|---|
| `sourceAccountId` | 该端所在的券商账户；`portfolioId` 仅见于 TASK-119 之前的记录。没有 `sourceAccountId` 的旧记录仍列出但不参与配对，补上账户后恢复（TASK-121） |
| `direction` | `out` / `in` |
| `symbol` / `assetType` / `market` / `currency` | 资产快照（ADR-003 存储代码，资产原币种） |
| `mappedFrom` | 经代码映射（`symbolMap`，TASK-102）前的报表代码，可选；后到一端据此判断是否同一证券 |
| `quantity` / `date` / `dateKind` / `timeZone` / `timeZoneSource` / `settlementDate` / `settlementStatus` / `sequence` | 与导入流水同口径 |
| `pairGroup` | 报表配对组号（可选） |
| `transferCost` / `transferCostCurrency` / `transferFxRate` | 报表给出的转入成本与换算依据（转入端） |
| `crossCurrency` | #224：经跨币种声明的代码映射而来；与资产币种不同的 `transferCost` 不作为承接成本 |
| `source` | `{format, fileName, rowNumber, rowNumberKind, externalId, rawHash}`（重复导入识别用 `rawHash`） |
| `status` | `pending`（随批次写入中）→ `staged`（待核对）→ `consuming`（被某次确认占用）→ `committed`；或 `discarded`（用户放弃，需重新提供该端） |
| `stagedBatchId` / `consumedBatchId` / `transactionId` | 暂存批次 / 占用批次 / 共同入账后写入的账本流水 |

- 占用以条件更新 `staged → consuming` 实现，同一端只会被一次确认配对；失败回滚恢复为 `staged`。
- 索引：`{status, direction, date}`、`{stagedBatchId}`（部分）、`{consumedBatchId}`（部分）。

### 4.16 LedgerLock（`shared/models/ledgerLock.js`，TASK-118）

账户账本的互斥租约，只在持有期间存在，不是业务数据。

| 字段 | 定义 |
|---|---|
| `_id` | 锁键：`account:<账户 id>`；回收崩溃导入时为 `import-batch:<批次 id>` |
| `owner` | 持有者随机令牌，续期与释放都以它为条件 |
| `kind` | `manual` / `import` 等，决定占用时的错误码 |
| `importBatchId` | 以导入批次名义持有时填写；持有者崩溃后，接管者先回收该批次 |
| `expiresAt` | 租约到期时间（60 秒，每 15 秒心跳续期） |

- 手工增删改、导入确认、删除账户都先取得锁，再在锁内「读账本 → 校验 → 续期确认 → 写入」。多账户按键排序取锁，最多等待 3 秒，仍被占用返回 `409`。
- 持有者崩溃后最多 60 秒可被接管。**没有 TTL 索引**：过期记录上的 `importBatchId` 表示该导入尚未回收，自动删除会让半成品留在账本里。
- 入口：`shared/services/transaction/accountLock.js`。真实 MongoDB 验证见 [DEPLOYMENT](../ops/DEPLOYMENT.md)。

### 4.17 LedgerWriteBoundary（`shared/models/ledgerWriteBoundary.js`，TASK-123）

单文档，不存在即开放。只由迁移命令改写，操作见 [账本迁移](../ops/LEDGER_MIGRATION.md)。

| 字段 | 定义 |
|---|---|
| `state` | `open` / `draining`（等待在途写入结束）/ `frozen` |
| `backup` | 操作者登记的备份标识 |
| `frozenAt` / `openedAt` | 最近一次冻结 / 放行时间 |
| `fences[]` | 冻结前各集合原有的校验器选项，放行时恢复 |
| `sealedAt` | 冻结完整做完（含在途写入复核）的时间；为空表示没有做完 |

同一集合中另有 `_id: 'seal:<集合名>'` 的文档（`ids`）：冻结完成时各受保护集合的记录 id，放行前据此发现冻结期间的删除，放行时移除。

- `Transaction`、`TransferLeg`、`ImportBatch`、`SourceAccount`、`Portfolio`、`RebalanceRecord`、`AlertEvent` 挂有 `ledgerWriteGuard` 插件：每次写入前读取边界，冻结时抛 `423 LEDGER_WRITE_FROZEN`。**新增会写账本或其派生记录的模型须挂同一插件**，并加入 `shared/services/ledgerMigration/boundary.js` 的 `PROTECTED_COLLECTIONS`。
- 插件不覆盖 `Model.bulkWrite` 与 `Model.collection.*` 原生写入；这两条路径在冻结时由集合校验器拒绝（新增与修改），业务代码不要使用。

迁移另有两个由命令行以原生驱动写入的集合：`ledgermigrations`（每次迁移的阶段、所用映射、移除与新建的账户 id；应用仅在现金核对时经只读模型 `LedgerMigration` 读取合并关系）、`ledgermigrationbaselines`（迁移前五个业务集合的完整存档，供续跑、核对、回退与追溯；含可识别数据，不要删除）。

### 4.18 MarketDayStatus（`shared/models/marketDayStatus.js`，TASK-129）

逐日市场开休市状态，供交易日历（#128）与价格采集读取。`market` 为 `CN-SH` / `CN-SZ` / `HK` / `US` / `CA`（沪深分别保存），`date` 为该市场**当地日期**字符串。

| 字段 | 定义 |
|---|---|
| `market` + `date` | 唯一键 |
| `exchange` | `SSE` / `SZSE` / `HKEX` / `NYSE` / `TSX` |
| `status` | `OPEN` / `CLOSED`；「待核对」没有可信依据，**不入库** |
| `reason` | `REGULAR` / `WEEKEND` / `HOLIDAY` / `ANNOUNCED_CLOSURE` / `PRE_LAUNCH`（早于市场启用，如上交所 1990-12-19 前，不标交易日）/ `MANUAL` |
| `source` / `sourceRef` / `sourceCoverage` | `EXCHANGE_NOTICE` / `STATIC_TABLE` / `RULE` / `MARKET_LAUNCH` / `INDEX_QUOTE` / `MANUAL`；来源能证明的日期范围，用于区分「已核实休市」与资料缺口 |
| `manualOverride` | 人工修正标记；回填与日常任务只在键缺失时插入（`$setOnInsert`），永不覆盖已有记录 |
| `recordedBy` | `BACKFILL` / `DAILY_TASK` / `MANUAL` |

- 判定顺序与覆盖范围见 `shared/services/marketCalendarRules.js`、`shared/config/marketCalendar.js`：交易所公告 > 市场启用日 > 已复核覆盖范围内的常规规则 > 待核对。CN/HK 静态表 2024–2027 均已复核；新增年份先补表，核对交易所公告后再把 `RULE_COVERAGE` 中对应区间的 `reviewed` 设为 `true`。
- **CA 待复核**：`caHolidays` 缺 Family Day、Civic Holiday，且把 9/30 当休市，均未对照 TSX 官方日历核实，故 CA 的 `RULE_COVERAGE` 为 `reviewed:false`：不入库，采集回退既有规则（取日历核实后再改 `true`）。
- **公告为空与人工修正**：`MARKET_ANNOUNCEMENTS` 默认为空（不编造公告），因此已复核范围内的常规规则仍可能含**未公告的临时休市**（如恶劣天气、系统故障）；规则插入式写入的记录需人工修正。修正入口为 `marketCalendar.service.setManualMarketDay({ market, date, status, reason?, note? })`：唯一会覆盖既有记录的写入，置 `source=MANUAL`、`manualOverride=true`，此后回填与日常任务不再改动。目前仅有服务函数，尚无 CLI / 运维界面（后续项）。
- **日常任务回看窗口**：待核对日期不入库、游标不前进，`market-day-sync` 的补查起点不早于「当地今天 − `MARKET_DAY_SYNC_LOOKBACK_DAYS`（31）」，报告 `markets[m].from` 记录实际起点；窗口外缺口用历史回填入口。
- **两套开休市口径（后续项）**：价格采集（`isMarketOpenForCollection`）读入库状态（含人工修正）；`marketDay.service.isMarketOpenOn`（被 cronStatus / opsCenter / priceCoverage 用）仍按静态规则推算，两者可能分歧，行为暂不统一。
- `INDEX_QUOTE`：回填脚本默认按代表指数日线推断（有收盘价为交易日；首末行情之间无行情为休市，相邻行情间隔超过 21 天视为资料缺口），**不是交易所公告**。沪 上证指数、深 深证成指（东方财富）；港 恒生、美 标普 500、加 S&P/TSX（Yahoo）。优先级：公告 > 启用日 > 指数行情 > 常规规则；`--no-index` 关闭。日常任务 `market-day-sync` 用同一来源，每次扫描回看窗口（31 天）：行情未覆盖的工作日留待下次（假日在下一交易日行情出现后记休市），周末直接记休市；沪深在东方财富失败时改用 Yahoo（仅日常任务），仍失败的市场本轮跳过。
- 历史汇率：`npm run backfill:fx-rates --workspace cron-worker`（默认 1981-01-01 起，美联储 H.10；缺项自 2017-03-01 起按缺失区段查询 Valet），仅缺失时插入；`--json` 输出按币种的缺口报告（NO_SOURCE / NO_QUOTE / SOURCE_FAILED）。
- 读取入口 `shared/services/marketCalendar.service.js`（`listMarketDays` / `getMarketDay`）；回填 `npm run backfill:market-days --workspace cron-worker`；日常任务 `market-day-sync`。

### 4.19 HistoryRefetchJob（`shared/models/historyRefetchJob.js`，#142）

| 字段 | 定义 |
|---|---|
| `assetId` / `symbol` / `market` | 资产与其存储代码、市场；执行时不一致则任务 `FAILED` |
| `origin` / `requestedBy` | `MANUAL` / `AUTO` / `BATCH` 与提交人 |
| `intentKey` | 自动导入的意图标识（#143），部分唯一：一个意图至多一个任务 |
| `status` / `activeKey` | `QUEUED` / `RUNNING` / `SUCCEEDED` / `PARTIAL` / `FAILED`；`activeKey=assetId` 仅活动期间存在 |
| `from` / `to` / `startVerified` | 请求区间（市场当地业务日）与起点是否来自上市日期 |
| `segments[]` | 检查点：`from,to,status(PENDING/DONE/NO_DATA/FAILED),attempts,returned,inserted,updated,unchanged,retained,reasons,error` |
| `partial` / `pendingFull` | 分段未覆盖全部历史；执行中收到全历史请求时暂存的完整计划，本轮结束后重新排队 |
| `nextAttemptAt` / `leaseOwner` / `leaseExpiresAt` / `claimCount` | 领取与租约；租约过期可被重新领取 |
| `interruptions` | 上一个检查点之后租约过期的次数；达 3 次记 `FAILED` |
| `runId` / `coverage` / `error` / `finishedAt` | 最近一次执行的 TaskRun、覆盖结果、任务级错误 |

### 4.20 PortfolioCheckRecord（`shared/models/portfolioCheckRecord.js`，#262）

| 字段 | 定义 |
|---|---|
| `portfolioId` | ObjectId → Portfolio，required |
| `source` | String，required，enum `MANUAL`/`DAILY`（手动检查 / 日终巡检，日终生成由 #265 接入） |
| `checkedAt` | Date，required，= now（检查时点；展示按 `timeZone` 转为家庭时区日期/时间） |
| `timeZone` | String，required（保存检查时的家庭时区） |
| `title` | String，required，trim，≤200（手动检查为 `手动检查配置偏离`；日终由任务生成） |
| `verdict` | String，= `''`（`未设置目标配置` / `暂无法判断` / `未启用偏离阈值` / `存在超阈项目` / `未超阈`） |
| `reviewedAt` | Date，= `null`；#263 接入主动复查后写入；列表/详情据此显示 `已复查` 与日期，否则 `待复查` |
| `snapshot` | Mixed，required，**不可变检查快照**：`{source, checkedAt, timeZone, currency, level, hasTargets, rules, rows, triggers, total, missing, verdict, review, reviewDue}`。`rows` 为各配置项 `{symbol,name,market,currency,target,actual,delta,relative,hits,value}`；`triggers` 为 `{name,label,reading,rule,cause}`；`target`/`actual`/`delta`/`relative` 在缺项时为 `null`，不按 0 计算；`total` 为组合默认币种的已知估值 |
| `createdAt` / `updatedAt` | `timestamps: true` |

- 索引：`{ portfolioId: 1, checkedAt: -1, _id: -1 }`（倒序列表）。
- 旧 `RebalanceRecord`（买卖建议 / 已调仓）与新检查记录互不混用；#263 的新历史只取本集合。手动检查不写 `RebalanceRecord` / `AlertEvent` / `Transaction`，不生成 RB-12。

## 5. 已知契约缺口（改之前先读这一节）

> 以下均为**当前代码的真实状态**，不是待办清单。每条标注了影响面，避免被当成「已修」。

### 5.1 `symbol` 写法不统一（P0，影响跨表 join）

> **决策已定、迁移未完成**：[ADR-003](../../architecture/adr/ADR-003-symbol-suffix-contract.md)（`Accepted`，2026-11-17 Human 正式批准）已裁决目标格式为「按 `market` 派生大写后缀」（`001180.CN` / `VOO.US` / `600519.SS`），创建时由 market 自动派生、采集时按 `PROVIDER_SUFFIX` 去除/保留。**本段描述的是迁移前的当前代码状态；迁移完成（TASK-073 / TASK-075）后须更新为统一格式。**

`Asset.symbol` 与 `Price.symbol` 存的是裸代码（如 `000191`），而部分 `Transaction.symbol` / `Portfolio.targets[].symbol` 带市场后缀（如 `000191.cn`）。模型层两者都合法（`uppercase` 不会加/去后缀），**没有任何约束保证一致**。实测还有小写 `.cn` 与大写 `.CN` 并存（同一基金两套价格序列）。

后果：`suggestionGenerator` 按 `000191.CN` 查 `Price` 恒失败 → 相关组合的再平衡每日 `FAILED`。查任何「资产 ↔ 交易 ↔ 价格」关联时，**不要假设 symbol 可直接相等比较**。

### 5.2 导入判重不靠数据库

`Transaction` 无唯一索引，导入判重依赖业务层查询：预览 / 确认导入（TASK-094/095）在 `shared/services/transactionImport/matching.js` 中按 (券商账户, 方向) 以原成交编号或「时间戳 + 标的 + 数量 + 成交金额」匹配，同一报表行（账户 + 行号 + 内容）重新上传自动跳过，差异与歧义进入人工核对。旧版 `POST /api/transactions/import`（判重键漏取 `portfolioId`）已移除（Human 决定 9）。

**含义**：早期经旧版导入写入的数据可能有重复。核对重复须自行按 `(portfolioId, symbol, date, action, quantity, price)` 分组统计。

### 5.3 `FxRate.rateToCny` 方向与采集端不一致（High，已立项 TASK-051）

模型注释与全部折算代码的口径是「1 外币 = `rateToCny` CNY」。但采集端取的是「1 CNY = X 外币」的报价直接写入 → USD/CAD 被严重低估、HKD 被高估。

**含义**：读 `FxRate` 时不能假定 `rateToCny` 一定 > 1；家庭折算结果在修复前不可作为真值使用。修复方式（改采集端还是改口径）仍在裁决，**先不要在此基础上叠加新逻辑**。

### 5.4 数据质量类告警无法表达

`AlertRule.ruleType` 的 8 个枚举全是价格/估值类。**「某市场数据陈旧」「任务连续失败」这两类最需要的告警，当前没有模型承载**。要做只能新增 `ruleType`（或另建模型），不能靠现有枚举凑。

### 5.5 日志类集合无保留策略

`TaskRun` 与 `AlertEvent` 都没有 `expireAfterSeconds`。`AlertEvent` 还有「不可删除」的审计约定，两者叠加意味着**集合无限增长**。做聚合统计时必须带时间范围，不要写全表聚合。

### 5.6 `TaskRun.result` 与跳过观测（TASK-057 已落地）

- `TaskRun.result` 为**可选** `Mixed`（写侧契约见 [CRON_WORKER_DEV §5.5](./CRON_WORKER_DEV.md#55-result-字段与跳过观测task-057)；本节只说明读侧口径，不复制字段表）。
- `result` 缺失 / `null` = 「契约未就绪 / 结果未知」，读侧**不得**当成 `{}` 后渲染成 0 缺口或全部正常。
- `TaskRun.status` 仍只有 `RUNNING/SUCCEEDED/PARTIAL/FAILED`，**没有 `SKIPPED`**；防重跳过写独立 `taskskips` 事件，不改写正在运行的 TaskRun。
- `taskskips` 事件字段：`{taskName,runKey,trigger,reason: ALREADY_RUNNING|DUPLICATE_RUN_KEY,skippedAt,activeRunKey?}`；索引 `{taskName:1,skippedAt:-1}`，无 TTL。读侧按 taskName 取**最新一条**作为可选 `lastSkip`。
- TASK-070 起 `price-integrity-check` 的 `result.assets[]` 保存资产级历史摘要（`status/expected/actual/missing/ratio` 与最多 20 段 `missingRanges`），供运维中心历史完整度回读；不保存原始价格序列。`GAP` 只表示检测到缺失交易日，不推断停采/停牌/供应商异常。
- TASK-071 起 `daily-price-sync` 的 `result.assets[]` 保存逐资产 `status(fetched/skipped/failed)`、`priceDate`（按 `MARKET_TIMEZONE` 归桶）、`reason`（休市/失败分类）；同样不保存原始价格序列。
- TASK-072 起 `asset-history-backfill` 的 `result` 保存资产、区间、expected/missingBefore/missingAfter/fetched、有界缺失区间与补采失败区间；不保存原始价格序列。
- TASK-074 起 `asset-history-backfill-batch` 的父 `result` 保存逐资产状态与汇总计数；未成功资产带 `reason`/`message`，父 `failures[]` 透传子任务真实原因；子任务沿用单资产 result。
- 跨进程互斥使用独立 `lockKey` 部分唯一索引，不改四态枚举，也不把锁编码成新的 `runKey`；详见 §4.10 与 [CRON_WORKER_DEV.md §4](./CRON_WORKER_DEV.md#4-防重与跨进程互斥)。

**含义**：`SUCCEEDED` 仍只能读成「跑完且没有异常抛出」，不能读成「有数据更新」；数据是否到位必须看 `result` 的业务摘要 + `Price.timestamp` 等事实字段交叉验证。

### 5.7 `Mixed` 字段无 schema 校验

`RebalanceRecord.suggestions`、`AlertEvent.snapshot`、`AlertRule.params` 等 6 处是 `Mixed`：写错结构不会报错，读的时候才炸。改动这些结构必须**同一提交内改完全部读取方**。

---

## 6. 常用查询模式

按索引设计，以下写法才走索引；换写法会全表扫。

| 需求 | 写法要点 |
|---|---|
| 账户内交易列表（分页） | `find({sourceAccountId}).sort({date:-1, _id:-1})` —— 命中账户侧第一条复合索引，`_id` 参与排序以保证分页稳定 |
| 账户内单标的重放 | `find({sourceAccountId, symbol})` —— 命中账户侧第二条复合索引；同日顺序由重放函数确定 |
| 组合内流水与持仓 | 先取成员 `SourceAccount.find({portfolioId})`，再以 `sourceAccountId: {$in: 成员}` 查询；**不要**按 `Transaction.portfolioId` 查（历史字段） |
| 某日全市场行情 | `find({timestamp: {$gte, $lt}})` —— 命中 `{timestamp:-1, symbol:1}`；**必须用区间**，不能等值 |
| 单标的行情序列 | `find({symbol}).sort({timestamp:1})` |
| 汇率取最新 | `findOne({currency}).sort({date:-1})` —— 命中 unique 索引 |
| 任务防重 | 依赖 `{taskName, runKey}` unique 索引的 E11000，不要先查再写（有并发窗口） |
| 活跃任务互斥 | 依赖 `{lockKey:1}` partial unique 索引的 E11000；冲突后按 `lockKey + status:'RUNNING'` 查活跃运行。不要用普通查询做互斥 |
| 未读提醒数 | `countDocuments({status:'unread'})` —— 命中 `{status:1, triggeredAt:-1}` 前缀 |

---

## 7. 相关文档

- [API_CONTRACT.md](./API_CONTRACT.md) — 这些模型对外暴露成什么接口
- [CRON_WORKER_DEV.md](./CRON_WORKER_DEV.md) — `TaskRun` 契约（taskName / runKey / 四态 / 退出码）的唯一归属
- [CLIENT_DEV.md](./CLIENT_DEV.md) — 前端如何消费这些字段
- [DEPLOYMENT.md](../ops/DEPLOYMENT.md) — 连接、备份与迁移
- [PL-1](../product/lines/PL-1-ledger.md) / [PL-2](../product/lines/PL-2-market-data.md) / [PL-3](../product/lines/PL-3-portfolio.md) / [PL-4](../product/lines/PL-4-rebalancing.md) / [PL-5](../product/lines/PL-5-alerting.md) / [PL-6](../product/lines/PL-6-household.md) — 各模型对应的业务口径

## 跨币种持有与未换算成本（#224）

以 CAD 记账的账户持有 USD 标的时（如 Questrade RESP），口径如下：

- **映射声明**：`BrokerSymbolMapping.crossCurrency` 只能声明在币种与资产币种不同的键（`代码@CAD` → USD 资产）上。声明后，该标的的现金行（股息、税、利息）与划转行不再比较报表币种；没有报表汇率的买卖 / 拆股行仍按币种冲突留待核对。未声明的映射行为不变。本批显式 `symbolMap` 指向同一标的时声明同样有效。
- **期初**：结单成本带币种但不是资产币种时，份额照常并入重放，剩余成本为 `null`（未换算，不引用任何汇率）。之后该持仓的卖出 / 转出减记与已实现盈亏同为 `null`，界面显示「—」；清仓后剩余成本回到 0，已实现盈亏保持 `null`。成本缺失或没有币种的期初持仓仍不并入重放。
- **划转**：转出成本未知时两端照常成对写入，成本标记为未换算（`costUnconverted`）；用户补填的承接成本仍优先。经跨币种声明的 `TF6`，其记账币种的 `BOOK VALUE` 不作为资产币种成本使用：转出账本成本已知则直接承接，未知则未换算。缺一端、份额不一致仍不成对。
- **划转成本是写入时的快照**（与有数值的承接成本一致）：之后更正期初不会回写已入账的划转；要按新成本计算须删除这一对后重新导入。
