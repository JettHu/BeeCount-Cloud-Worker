# BeeCount Cloud Worker 1.12.0 升级说明

> 升级日期：2026-12-21
> 基线：Worker 1.11.0 → 官方 1.12.0
> 部署：`https://<worker>.<subdomain>.workers.dev`（或你自己的自定义域名）
> D1：`beecount-cloud`（`<D1_DATABASE_ID>`）

## 1. 结论

Worker 已升级到 **1.12.0-worker.0**，并补上了上一版标注为“未实现”的大部分可移植内容：

- 官方 1.12 **Web 控制台源码已整体对齐**（信用卡本期账单、交易时间到秒、分类排序/一级分类展示、周期账单页）
- 新增 **基础版云端周期规则**：Web/API 创建、预览、改期、暂停/恢复/删除，每 5 分钟 Cron 生成到期交易并同步到 App
- 账户 `billing_day_rule` 字段、`recording_category_sort`、一级分类汇总/筛选、金额尾差修复
- 设备同步失败 push/pull 双向计数、设备同步健康接口、逐项回执的 LWW conflict winner
- MCP `list_transactions` 增加 `category_id` / `include_children` / `direct_only`

第二轮继续补齐后，App 4.2 周期规则迁移交接、完整 DST 策略、执行状态机、`changed_fields` 完整事件与回执 winner、旧客户端同步保护，以及基于内置 Cloudflare R2 的备份计划/运行记录/`backup_schedule_issue` 通知均已实现；剩余差异见第 3 节。

## 2. 已实现

| 功能 | 实现 |
|---|---|
| `/version` 版本策略 | `version=1.12.0-worker.0`、`min_app_version=4.0.0`、`recommended_app_version=4.2.0`；min/recommended 按官方 1.12 写死，不读 env |
| 信用卡账单日归属 | `user_accounts.billing_day_rule`（迁移 `0006`）；账户写/读/同步/快照均支持 `next_cycle`/`current_cycle`/null |
| Web 1.12 | 官方 1.12 `frontend/` 源码已对齐；保留本项目的错误边界、AppShell、PAT 页等自定义修复 |
| 信用卡本期账单 Web | 使用已实现的账户余额、`billing_day_rule`、工作区交易筛选；`creditCardStatement` 计算在前端完成 |
| Web 交易时间到秒 | 1.12 前端已带 `useShowTransactionTime` / `transactionTime`；后端存完整 ISO 时间 |
| 分类排序偏好 | `PATCH /profile/me` 支持 `recording_category_sort`；旧客户端 appearance 快照不覆盖已有排序键；Web 1.12 分类 UI 已可用 |
| 一级分类直接记账 / 汇总 | 写接口允许一级分类；`/read/workspace/analytics` 返回 `category_id`、`direct_total`、`direct_tx_count`、`sub_categories` |
| 一级分类筛选 | `/read/workspace/transactions`（含 CSV）支持 `include_children`（默认 true）/ `direct_only` |
| 金额尾差 | 账本汇总、账户余额、分析汇总按两位小数 half-up 舍入 |
| 设备同步失败通知 | push + pull 连续失败 ≥3 次计数；`GET /devices/:id/sync-health` 返回详情 |
| 逐项同步回执 | `return_results`、`operation_id` 持久化、`restore_after_change_id`；LWW 冲突返回 `winner` |
| MCP 1.12 参数 | `list_transactions` 增加 `category_id` / `include_children` / `direct_only`；账户返回 `billing_day_rule` |
| MCP 筛选参数补齐 | `list_transactions` 支持 `min_amount`/`max_amount`/`category_ids`/`include_excluded`/`account_id`/`tag_id`/`time_zone`/`cursor`，并兼容旧返回字段（同时返回 `items`/`total`/`has_more`/`next_cursor` 与 `transactions`/`count`）；分类/账户改为官方精确匹配语义；`list_categories` 支持 `kind`，`list_accounts` 支持 `account_type`，`get_analytics_summary` 支持 `tz_offset_minutes` |
| 云端周期规则 | `mcp_state_records` + `recurring_executions`；`GET/POST /api/v1/ledgers/:id/recurring-rules`；每 5 分钟 Cron 生成到期交易；支持周期标签、暂停/恢复/删除、Web 预览；完整 `dst_policy=skip/first/second`；执行中 `executing` 状态 + 版本守卫 + 5 分钟过期恢复 |
| App 4.2 周期规则接管 | `migrate` / `local_transactions` / `reviewed_mapping` / `consumed_through` / `last_generated_date` / `distinct` / `automatic`；`recurring_handoff` 持久回执与 `mcp_source_references` 历史映射；`HISTORY_CONFLICT` / `SIMILAR_RULE` / `REVISION_CONFLICT` / `OCCURRENCE_PENDING`；`/version` 声明 `recurring_rules_v1` |
| 旧客户端同步保护 | 有 Cloud 周期规则或交接回执的账本：旧协议上传流水/快照返回 426；`X-BeeCount-Recurring: cloud-v1` 下未核对的 `localRecurringOrigin` 流水返回 409；已删除的周期流水返回 `HISTORY_CONFLICT`，过期 `restoredSnapshot` 返回 `restore_deleted_transaction` |
| `changed_fields` 完整同步事件 | 部分字段更新与现有行 materialize 合并后写入完整事件；`return_results` 返回 materialized `winner`（含 LWW 冲突） |
| 备份计划与运行记录 | `backup_schedules` / `backup_runs`；内置 R2 远端（`remote_id=1`）；`/admin/backup/schedules` CRUD、`run-now`、`/admin/backup/runs` 查询；每 5 分钟 Cron 按 `cron_expr`（Asia/Shanghai）触发，R2 快照沿用 `backups/<ledger>/<id>.json` 可被 `/admin/backups/restore` 恢复；按 `retention_days` 清理本计划旧产物 |
| 备份异常通知 | 管理员通知中心 `backup_schedule_issue`：最近一次 `partial`、连续 2 次失败或超过计划时间 1 小时未成功执行（`overdue`），已读状态持久化 |
| Web 静态路径安全 | Workers ASSETS 托管，不读本地文件系统，不受官方 Python 路径穿越问题影响 |
| Cron | 由于当前 Cloudflare 账号免费档已有其他 4 条 cron，只保留一条 `*/5 * * * *`；每日清理合并到 UTC 19:00（北京时间 03:00）的首个 tick |

数据库迁移：

- `0006_account_billing_day_rule.sql`：`ALTER TABLE user_accounts ADD COLUMN billing_day_rule TEXT`
- `0007_recurring_rules.sql`：`mcp_state_records`、`recurring_executions`
- `0008_recurring_handoff.sql`：`mcp_source_references`（只新增表与索引，不改旧表）
- `0009_backup_schedules.sql`：`backup_schedules`、`backup_runs`（只新增表与索引，不改旧表）

均为新增/加列，不改旧数据。

## 3. 仍有限制 / 未完全对齐

| 功能 | 状态 | 说明 |
|---|---|---|
| 周期规则 App 4.2 迁移交接 | 已实现 | `migrate`、`local_transactions`、`reviewed_mapping`、`consumed_through`、`last_generated_date`、`distinct`、`automatic`；`recurring_handoff` 回执重放、`mcp_source_references` 历史映射、`SIMILAR_RULE`/`HISTORY_CONFLICT`；`/version` capabilities 增加 `recurring_rules_v1` |
| 周期规则 DST 策略 | 已实现 | `dst_policy=skip/first/second`；DST 缺失时刻跳过，重复时刻按策略取第一个或第二个；歧义的 `starts_at` 按官方要求拒绝 |
| 周期规则并发/操作回执 | 已实现（Worker 等价） | `executing` 状态 + 版本守卫 + 固定交易 syncId + `recurring_executions` 唯一键；5 分钟过期 claim 可恢复；执行中更新返回 `409 OCCURRENCE_PENDING`。未另建 `mcp_write_operations` 表 |
| `changed_fields` 完整 winner | 已实现 | 部分字段更新与现有交易/账本 materialize 合并后写入完整事件；`return_results` 返回 materialized `winner` |
| 旧客户端同步保护 | 已实现 | 受保护账本旧协议金融变更返回 426；未核对的本地周期流水返回 409；删除的周期流水不可由 `restoredSnapshot` 复活，且不丢弃同批其他变更 |
| 备份异常通知 | 已实现（R2 内置目标） | 备份目标固定为 Workers 绑定的 R2 bucket（`remote_id=1`，管理端 remote 为只读内置项），不支持官方 rclone 外部远端；备份为账本 JSON 快照而非整库 SQLite；恢复走 `/admin/backups/restore` 的 R2 artifact id，`prepare-restore` 仍不可用 |
| 附件 GC（0027） | 不需要/未实现 | 附件按 user+sha256 共享，Worker 没有自动删附件流程，不存在官方“分批上传暂缺附件被 GC”的问题 |
| WS relay（0026） | 不需要 | 每用户一个 Durable Object |
| PostgreSQL 空库迁移修复 | 不适用 | D1/SQLite |
| MCP 筛选参数 | 已实现 | `list_transactions` 已补齐 `min_amount`/`max_amount`/`category_ids`/`include_excluded`/`account_id`/`tag_id`/`time_zone`/`cursor` 与一级分类展开/精确名称匹配；`list_categories` 支持 `kind`，`list_accounts` 支持 `account_type`，`get_analytics_summary` 支持 `tz_offset_minutes`；MCP 写工具/附件上传范围保持现状 |
| 旧 App 版本提示 | 已实现 | 最低 4.0.0、推荐 4.2.0；4.1.1 仍允许同步 |

## 4. 数据安全

升级前已全量导出：

```bash
cd ~/dev/BeeCount-Cloud-Worker
npx wrangler d1 export beecount-cloud --remote \
  --output backups/d1-20261221-before-1.12.sql
```

- 备份：`backups/d1-20261221-before-1.12.sql`（约 2.6 MB，2460 条 INSERT，未入库）
- 迁移前：users 1、user_profiles 1、ledgers 1、read_tx 248、sync_changes 1127、user_categories 63、attachments 135、devices 7
- 迁移 `0006`/`0007` 只加列/新表，不删除、不重写账号或业务数据
- 部署后：users 1、user_profiles 1、ledgers 1、read_tx 248、sync_changes 1127、user_categories 63、attachments 135；devices 由 7 变 8 是正常新设备登记
- 账号表、refresh_tokens、user_profiles 未动，现有登录和账号信息保留

## 5. 部署步骤

本轮（第二轮补齐）新增迁移 `0008_recurring_handoff.sql`（`mcp_source_references`）与 `0009_backup_schedules.sql`（`backup_schedules`、`backup_runs`），均只新增表；部署前后业务行数一致，账号与业务数据不受迁移影响。MCP 筛选参数补齐无新增迁移。


```bash
cd ~/dev/BeeCount-Cloud-Worker
npm test && npm run typecheck
bash scripts/db-migrate.sh --remote
bash scripts/build-frontend.sh
npx wrangler deploy
```

> D1 API 走本机代理会 `fetch failed`；wrangler 命令加：
> `HTTPS_PROXY= HTTP_PROXY= ALL_PROXY= npx wrangler ...`

验证（期望 `/api/v1/version` 的 capabilities 含 `transaction_move_v1` 与 `recurring_rules_v1`）：

```bash
curl -s https://<worker>.<subdomain>.workers.dev/healthz
curl -s https://<worker>.<subdomain>.workers.dev/ready
curl -s https://<worker>.<subdomain>.workers.dev/api/v1/version
```

期望 `version=1.12.0-worker.0`、`min_app_version=4.0.0`、`recommended_app_version=4.2.0`。App 4.1.1 仍可同步。

## 6. 回滚

1. `npx wrangler rollback` 回退 Worker 版本；
2. 新列为 null 可被旧代码忽略，新表不影响旧代码；
3. 如必须回滚数据，使用备份导入新库验证后再切换，不要直接覆盖生产库。
