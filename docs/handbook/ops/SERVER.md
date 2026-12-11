# server 使用手册

> **server（API 进程）的单一归属文档**：进程是什么、如何运行、端口与日志、手动 API 端点、专属排障。
>
> server 是纯后端，**没有界面、不注册任何定时任务**。界面操作见 [client 使用手册](../manual/CLIENT.md)；
> 定时任务与数据质量程序见 [cron-worker 使用手册](./CRON_WORKER.md)；安装/生产部署见 [系统部署手册](./DEPLOYMENT.md)。

---

## 1. 这是什么

`server` 是 PortoMind 的 **Express API 进程**，监听端口（默认 `8080`），对前端与手动运维提供 HTTP 接口。

关键事实：

- **不持有任何调度**：没有 `SCHEDULER_ENABLED`，也没有 `*_CRON`（见 [cron-worker 总览](./CRON_WORKER.md) §1）。所有自动任务都由 cron-worker 触发。
- **不连券商、不自动交易**：再平衡只生成建议，执行需人工确认。
- **认证/授权已实现（TASK-058 U1）**：全部业务端点要求会话 cookie；`admin`/`member` 两角色，`/api/users/*` 仅 admin。前端登录页/账户页（U2/U3）未上线前 **U1 不得单独发布**（否则全站 401）。CORS 为白名单 + `credentials:true`。安全边界见 [系统部署手册](./DEPLOYMENT.md) §「安全边界」。

---

## 2. 运行

### 2.1 本地开发

```bash
npm run dev:server        # 仓库根执行；等价 nodemon/server 热重载
```

后端地址：`http://localhost:8080`。后端成功连接 MongoDB 后，数据页面才可工作。安装/依赖/
环境变量/基线数据见 [系统部署手册](./DEPLOYMENT.md) §「本地开发搭建」。

### 2.2 生产

```bash
cd server
npm ci --omit=dev
pm2 start server.js --name portomind-api --instances 1
pm2 save
```

生产保活、Nginx 转发、`cron-worker` 的 PM2 配置见 [系统部署手册](./DEPLOYMENT.md) §「生产部署」。

### 2.3 快速健康检查

```bash
curl http://localhost:8080/api/assets
curl http://localhost:8080/api/portfolios
curl http://localhost:8080/api/transactions
curl "http://localhost:8080/api/prices/date/$(date +%F)?page=1&pageSize=20"
```

---

## 3. 环境变量

完整变量表见 [系统部署手册](./DEPLOYMENT.md) §「环境变量」。本进程**必需** `MONGO_URI`；
与 cron-worker **必须共享同一 `MONGO_URI` 与同一 `logs/` 目录**（后者供 `GET /api/logs/tasks` 读取 worker 任务日志）。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `MONGO_URI` | —（**必需**） | MongoDB 连接串，须与 cron-worker 同一库 |
| `PORT` | `8080` | 监听端口 |
| `SCHEDULER_TIMEZONE` | `America/Toronto` | 只读/查询类端点解析“当天”所用时区（`GET /api/cron/status` 的目标市场日、`GET /api/logs` 的默认日期），需与 worker 一致 |
| `MARKET_TIMEZONE` | `America/Toronto` | 价格归桶时区（改动前务必评估既有数据） |
| `LOG_DIR` | 仓库根 `logs/` | 可选；默认与 cron-worker 共用 |
| `CORS_ORIGINS` | 开发默认见 `app.js` | **白名单**（逗号分隔）+ `credentials:true`；`NODE_ENV=production` 未配置时启动 fail-fast（TASK-058） |
| `SESSION_TTL_DAYS` | `7` | 会话绝对过期天数（不做滑动续期；TTL 索引在 `sessions.createdAt`） |
| `COOKIE_SECURE` | 生产 `true` / 其他 `false` | 会话 cookie 是否要求 HTTPS（局域网 HTTP 调试可显式设 `false`） |
| `NODE_ENV` | 未设置 | 生产**必须**显式 `production`：否则 CORS fail-fast 与 Secure cookie 默认不生效（启动会打 `NODE_ENV_NOT_SET` warn） |
| `TRUST_PROXY` | 未设置 | 经 Nginx 等可信反代时设 `1`（让 `req.ip` 取 `X-Forwarded-For`，登录限速与审计才准确）；直连不要设 |

> 认证写端点只接受 `application/json`：非 JSON（含表单编码）→ `415 UNSUPPORTED_MEDIA_TYPE`；`server` 不挂 `urlencoded` 解析器（FS §8 CSRF 约束）。

> 认证相关：除 `/api/auth/login`、`/api/auth/logout`、`/api/auth/session` 外，**全部 `/api/*` 端点要求会话 cookie `pm_sid`**；`/api/users/*` 额外要求 `admin`。会话存 Mongo，服务重启不掉线；`USER`/`SESSION` 模型见 [DATA_MODEL](../technical/DATA_MODEL.md)。

---

## 4. 日志

- 通用日志：`logs/app-*.log`；任务日志由 cron-worker 写入 `logs/task-*.log`（两进程共用目录，文件名不冲突）。
- 日志脱敏：请求日志不记录请求头；URL/日志中的 token / API key / 密码 / 敏感键统一替换为 `[REDACTED]`。
- 可通过 `GET /api/logs/tasks` 在界面查看后台任务日志（需与 cron-worker 共享 `logs/`）。

---

## 5. 手动 API 端点

这些端点中，除标注「只读」的 `GET /api/cron/status`、`GET /api/ops-center/assets`、`GET /api/ops-center/task-runs` 与 `GET /api/ops-center/task-runs/:id` 外，其余提供**手动触发**能力，与 cron-worker 的定时任务**共用同一业务引擎**（`@portomind/shared`），
结果口径一致。自动触发由 cron-worker 负责（见 [cron-worker 总览](./CRON_WORKER.md) §2）。

> ⚠️ 自 TASK-058 U1 起，下表端点均需先登录（会话 cookie `pm_sid`）；直接用 `curl` 调试时先 `POST /api/auth/login` 取 cookie（详见 [DEPLOYMENT §9](./DEPLOYMENT.md) 与 [API 契约](../technical/API_CONTRACT.md)「认证与错误码」）。

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/api/cron/status` | **只读**聚合查询：5 个定时任务的最近一次运行（运行态）+ 数据态派生指标（价格完成度 / 完整性缺口 / 提醒 / 汇率 / 再平衡）。**不触发任务、不写库**；详情用 `?detail=rebalance&date=&portfolioId=`（同一端点，不新增第二条路由） |
| `GET` | `/api/ops-center/assets` | **只读**运维中心资产总表：今日价格、历史完整度、基础信息、有效性；服务端筛选 / 搜索 / 排序 / 分页 |
| `POST` | `/api/ops-center/integrity-check` | 异步刷新价格完整性检查（`price-integrity-check`）：空 Body，成功 `202 + runId`，已有运行 `409 TASK_ALREADY_RUNNING`；手动刷新固定 `repair:false` |
| `POST` | `/api/ops-center/price-sync` | 异步同步今日价格（`daily-price-sync`）：空 Body/`{}` = 全部 active，`{marketGroup:'CN'\|'US_CA'}` 指定市场组；成功 `202 + runId`，非法组 `400`，已有运行 `409` |
| `POST` | `/api/ops-center/assets/<id>/price-backfill` | 同步补采单资产历史：Body `{from?,to?}` 或 `{year}`，默认当前年份；返回 `200 + 摘要`，非法区间 `400`，资产不存在 `404`，同资产运行中 `409` |
| `POST` | `/api/ops-center/price-backfill` | 批量补缺失：Body `{assetIds,from?,to?,year?,preview?}`；`preview:true` 返回 `200` 预估，否则 `202 + runId`；非法选择/区间 `400`，已有批量运行 `409` |
| `GET` | `/api/ops-center/task-runs` | **只读**采集记录列表（TaskRun + 跳过事件）：按 `taskName`/`assetId`/`from`/`to` 筛选、服务端分页；不读取服务器原始日志 |
| `GET` | `/api/ops-center/task-runs/<id>` | **只读**任务运行详情：状态、`stale`、进度、计数、失败、`result` 与逐资产明细 `assetResults`；不返回内部 `lockKey` |
| `POST` | `/api/alerts/evaluate` | 手动跑一次提醒规则评估（界面「立即评估」按钮同效） |
| `POST` | `/api/family/fx/sync` | 手动同步汇率（USD/CAD/HKD → CNY）。采集源以 CNY 为 base，入库前取倒数转成 `rateToCny` =「1 外币 = X CNY」 |
| `PUT` | `/api/family/fx/rates/<CUR>` | 手动录入汇率，如 `PUT /api/family/fx/rates/USD` body `{"rateToCny":7.2}`（数据以 `manual` 标记） |
| `PUT` | `/api/valuations/<CODE>/<METRIC>` | 手动录入估值分位，如 `PUT /api/valuations/000300/pe` body `{"value":12.5,"percentile":25}` |
| `POST` | `/api/rebalance/<recordId>/mark-adjusted`、`/unmark-adjusted` | 把再平衡建议标记 / 取消标记为已调仓（只改状态，**不写交易流水**） |
| `GET` | `/api/logs/tasks` | 读取后台任务日志（需与 cron-worker 共享 `logs/`） |

示例：

```bash
curl -X POST http://localhost:8080/api/alerts/evaluate
curl -X POST http://localhost:8080/api/family/fx/sync
curl -X PUT http://localhost:8080/api/family/fx/rates/USD -H 'Content-Type: application/json' -d '{"rateToCny":7.2}'
curl -X PUT http://localhost:8080/api/valuations/000300/pe -H 'Content-Type: application/json' -d '{"value":12.5,"percentile":25}'
curl http://localhost:8080/api/cron/status
curl 'http://localhost:8080/api/cron/status?detail=rebalance&date=2026-10-26'
curl -X POST http://localhost:8080/api/ops-center/integrity-check -H 'Content-Type: application/json' -d '{}'
curl -X POST http://localhost:8080/api/ops-center/price-sync -H 'Content-Type: application/json' -d '{"marketGroup":"CN"}'
curl -X POST http://localhost:8080/api/ops-center/assets/<assetId>/price-backfill -H 'Content-Type: application/json' -d '{"year":2026}'
curl -X POST http://localhost:8080/api/ops-center/price-backfill -H 'Content-Type: application/json' -d '{"assetIds":["<id1>","<id2>"],"year":2026,"preview":true}'
curl 'http://localhost:8080/api/ops-center/task-runs?taskName=daily-price-sync&from=2026-11-01&page=1&pageSize=20'
curl http://localhost:8080/api/ops-center/task-runs/<runId>
```

> 估值分位（`valuation_percentile` 规则）必须先有数据，家庭视图没有录入入口，只能走本 API。

> `GET /api/cron/status` 的「目标市场日」按市场组计算。规则见 [API 契约](../technical/API_CONTRACT.md#接口清单)。看板与 Worker 共用 `shared/config/priceSync.js` 的默认时点。若自定义 Worker 的价格 cron，同步核对这份配置中的看板时点。分组调度配置见[调度运维手册 §2](./CRON_WORKER_OPS.md#2-配置环境变量)。

完整的请求/响应契约见 [API 契约](../technical/API_CONTRACT.md)。

---

## 6. 排障

| 现象 | 原因与处理 |
|---|---|
| 启动报端口占用 | 另一进程占了 `PORT`；改 `PORT` 或释放占用 |
| 数据页空白 / 接口 500 | 多半是 `MONGO_URI` 连不上或库未初始化；先 `npm run verify`（见 [系统部署手册](./DEPLOYMENT.md) §「验证与测试命令」） |
| CORS 报错 | CORS 已收敛为白名单（`CORS_ORIGINS`，TASK-058）：确认前端来源在名单内；`NODE_ENV=production` 未配 `CORS_ORIGINS` 时进程会启动失败。另检查 `VITE_API_URL` 是否带 `/api` 前缀、Nginx 是否透传 `/api/` |
| 前端 401 一片 | 检查是否已带会话 cookie（`pm_sid`）以及 `U2` 登录页是否上线；U1 单独部署会导致全站 401 |
| 看不到后台任务日志 | `server` 与 `cron-worker` 必须共享同一 `logs/` 目录 |
| API 暴露到公网 | 危险。确保反向代理/防火墙不对外暴露；认证见 [系统部署手册](./DEPLOYMENT.md) §「安全边界」 |

---

## 相关文档

- [client 使用手册](../manual/CLIENT.md) — 界面业务操作
- [cron-worker 总览](./CRON_WORKER.md) — 入口；运维 / 产品介绍 / 开发三视角见其导航
- [系统部署手册](./DEPLOYMENT.md) — 安装/启动/生产部署/环境变量/安全边界/备份
- [API 契约](../technical/API_CONTRACT.md) — REST API 详细定义
