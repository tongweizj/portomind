# 存量账户核验操作说明

> 受众：**操作者**（对授权快照运行核验）与**账户所有者**（确认例外）。
> 背景：组合重构为券商账户后，旧流水须按核验过的映射迁移（Issue #115 M1、#116）。本命令只读，不做迁移。

## 1. 运行前

1. 取得账户所有者对目标数据的授权。**没有授权就不要运行**，存量核验保持待完成。
2. 用备份恢复出一份**静止的快照副本**，记下部署名称、数据版本和快照时点。核验期间数据有变化时命令会中止（`SNAPSHOT_CHANGED`）。
3. 在快照副本上建一个只有 `read` 角色的账号。
4. 准备仓库外、仅本人可读的目录，并把连接串（须含库名）写入其中的文件，例如 `/secure/audit/uri`，权限设为 `600`。

命令不读取任何 `.env` 或 `MONGO_URI`，目标库必须显式给出。

## 2. 运行

在仓库根执行：

```bash
node server/scripts/audit-brokerage-accounts.cjs \
  --uri-file /secure/audit/uri \
  --out /secure/audit/run-1 \
  --deployment home-prod \
  --data-version <应用提交号或版本> \
  --snapshot <备份或快照标识> \
  --snapshot-at 2026-12-10T02:00:00Z
```

- `--out` 须是仓库外的空目录或尚不存在的目录，每次运行用新目录。
- `--deployment`、`--snapshot` 等标签会写进摘要报告，不要填人名或账号。

| 退出码 | 含义 |
|---|---|
| `0` | 完成，没有待处理事项 |
| `2` | 完成，仍有例外、待确认问题或未收尾的导入 |
| `1` | 失败，没有产出映射 |

## 3. 产出

| 文件 | 内容 | 可识别数据 |
|---|---|---|
| `audit-report.md` | 汇总、代号（P-01 / A-01 / E-01）与末 4 位掩码 | 无 |
| `account-mapping.json` | 映射、例外、覆盖核对；迁移工具（#123）的输入 | **有** |
| `exception-evidence.json` | 例外与待确认问题涉及的逐笔流水 | **有** |
| `decisions.template.json` | 待填写的决议 | **有** |

仓库与 Issue 都是公开的：后三个文件不得提交、粘贴或上传。摘要报告仍含记录数与账户末 4 位，公开前也要先征得所有者同意。

代号在 `account-mapping.json` 的 `portfolios` 与 `sourceAccounts` 中对照到名称。

### 自动映射与例外的界线

只有「一个组合的流水至多引用一个来源账户，且没有任何反证」才自动映射：

- 有来源账户：沿用它，该组合的无来源流水一并归入。
- 全无来源：按所有者说明的「一个有流水的组合对应一个实际账户」新建待补账户。
- 没有流水的来源账户：保留身份与已设定的当前归属，没有设定的留为未分配。

其余情况都是例外，命令不会替用户选择：

| 原因代码 | 含义 |
|---|---|
| `SHARED_SOURCE_ACCOUNT` | 同一来源账户的流水分布在多个组合 |
| `MULTIPLE_ACCOUNTS_IN_PORTFOLIO` | 同一组合的流水来自多个来源账户 |
| `ORPHAN_PORTFOLIO` / `ORPHAN_SOURCE_ACCOUNT` | 流水缺组合，或引用的组合 / 账户已不存在 |
| `DUPLICATE_ACCOUNT_IDENTITY` | 两条账户记录的账户标识相同 |
| `POSSIBLE_DUPLICATE_ACCOUNT` | 末 4 位或别名相同，但不足以认定同一账户 |
| `UNPROVEN_ACCOUNT_LINK` | 账户与组合只有归属、批次或暂存记录上的关联，不能证明无来源流水属于它 |
| `CURRENT_PORTFOLIO_CONFLICT` | 账户当前归属的组合与其流水所在组合不同 |
| `BROKER_EVIDENCE_CONFLICT` / `SOURCE_EVIDENCE_CONFLICT` | 报表格式或导入批次与账户矛盾 |
| `SELF_TRANSFER` | 划转两端记在同一账户，可能实为两个账户 |
| `USER_FLAGGED` | 用户标记（见下节） |

## 4. 确认例外

由账户所有者决定，操作者可以代填。

1. 对照 `account-mapping.json` 逐条核对**自动映射**。发现数据看不出的问题时（例如两个组合其实是同一账户、一个组合其实含两个账户），在决议的 `flags` 中写明涉及的组合或来源账户 id 与原因，重跑后它们会成为例外。
2. 复制 `decisions.template.json` 为 `decisions.json`，填写 `confirmedBy` 与 `confirmedAt`（ISO 8601 UTC，以 `Z` 结尾）。
3. 对每条例外，参考 `exception-evidence.json` 填写 `accounts`。每个实际账户一项：

   ```json
   {
     "key": "main",
     "action": "reuse",
     "sourceAccountId": "<沿用的来源账户 id>",
     "mergeSourceAccountIds": [],
     "targetPortfolioId": null,
     "scopes": [{ "scopeId": "<context.scopes 中的 scopeId>" }]
   }
   ```

   - `action`：`reuse` 沿用现有来源账户；`create` 新建待补账户，此时不写 `sourceAccountId`。
   - `mergeSourceAccountIds`：确认为同一实际账户的其他来源账户。
   - `targetPortfolioId`：迁移后的归属组合，`null` 表示未分配。
   - 一个范围混有多个账户的流水时，用 `"transactionIds": [...]` 只取其中一部分。
   - 例外内的每笔流水须恰好分配一次，每个来源账户须恰好沿用或合并一次，否则命令拒绝整份决议。
4. 对 `findings`（残缺配对、对端不符、重复成交编号等），确认按原样迁移则填 `"action": "accept"` 并在 `note` 写明理由。需要更正的，先在原系统更正，再取新快照。
5. 暂不决定的条目保持 `accounts: []` 或 `action: null`，它会继续列为待确认。
6. 加上 `--decisions /secure/audit/decisions.json` 和新的 `--out` 目录重跑。新模板会保留已落实的决议。

快照变化后，内容未变的例外仍沿用原决议；内容变了的例外编号随之改变，旧决议列入 `staleExceptionIds`，须重新确认。

### 尚未入账的记录

| 处理 | 做法 |
|---|---|
| `settle_before_cutover` | 有进行中的导入：完成或回滚后重新取快照 |
| `continue_after_cutover` | 待配对划转保持暂存，切换后在目标账户继续配对 |
| `preview_again` | 已回滚的导入，切换后在账户下重新预览报表 |
| `decide_before_cutover` | 待配对划转判定不出账户：补入另一端或放弃后重新取快照 |

导入预览不落库，因此没有可清点的预览记录，切换后一律重新预览。

## 5. 完成的标准

退出码为 `0`，报告中覆盖核对为「通过」，并且所有者看过自动映射。把 `account-mapping.json` 与所用 `decisions.json` 留在受控环境，记下映射版本与快照指纹，供迁移使用，步骤见 [账本迁移操作说明](./LEDGER_MIGRATION.md)。

迁移工具须以 `shared/services/accountAudit/mappingSchema.js` 的 `parseAccountMapping` 读取映射，并在 `mappingBlockers` 非空时拒绝迁移。手工改动映射文件会使版本摘要不符而被拒绝，更正一律通过决议文件。

## 6. 验证本命令

```bash
node server/scripts/verify-account-audit.cjs
```

它自启一次性 `mongod`（需本机已安装），用合成数据和只读账号跑完核验、决议与重跑，并核对目标库零写入。不连接任何已有数据库。
