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

仍有一些官方 Python 调度器/备份子系统相关的细节没有逐字对齐，见第 3 节。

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
| 云端周期规则（基础） | `mcp_state_records` + `recurring_executions`；`GET/POST /api/v1/ledgers/:id/recurring-rules`；每 5 分钟 Cron 生成到期交易；支持周期标签、暂停/恢复/删除、Web 预览 |
| Web 静态路径安全 | Workers ASSETS 托管，不读本地文件系统，不受官方 Python 路径穿越问题影响 |
| Cron | 由于当前 Cloudflare 账号免费档已有其他 4 条 cron，只保留一条 `*/5 * * * *`；每日清理合并到 UTC 19:00（北京时间 03:00）的首个 tick |

数据库迁移：

- `0006_account_billing_day_rule.sql`：`ALTER TABLE user_accounts ADD COLUMN billing_day_rule TEXT`
- `0007_recurring_rules.sql`：`mcp_state_records`、`recurring_executions`

均为新增/加列，不改旧数据。

## 3. 仍有限制 / 未完全对齐

| 功能 | 状态 | 说明 |
|---|---|---|
| 周期规则 App 4.2 迁移交接 | 部分 | Web/新规则可用；官方 `migrate/local_transactions/consumed_through/reviewed_mapping` 的本地规则接管与逐笔核对未实现，App 4.2 的“把本地周期规则交给 Cloud”不保证可用；`/version` 的 capabilities 仍只声明 `transaction_move_v1`，未声明 `recurring_rules_v1` |
| 周期规则 DST 策略 | 部分 | 本地时间到 UTC 做了 IANA 时区换算，DST 不存在的本地时间会跳过；官方 `dst_policy=skip/first/second` 的完整歧义选择未逐字实现 |
| 周期规则并发/操作回执 | 部分 | 用 `recurring_executions` 唯一键 + 固定交易 syncId 防重；未复用官方 `MCPWriteOperation` 的完整操作状态机 |
| 备份异常通知 | 未实现 | Worker 备份计划/运行记录仍是占位实现，没有真实调度数据可生成 `backup_schedule_issue` |
| `changed_fields` 完整 winner | 部分 | LWW conflict 返回 `winner`；官方对部分字段编辑的完整 materialized winner 未完全对齐 |
| 附件 GC（0027） | 不需要/未实现 | 附件按 user+sha256 共享，Worker 没有自动删附件流程，不存在官方“分批上传暂缺附件被 GC”的问题 |
| WS relay（0026） | 不需要 | 每用户一个 Durable Object |
| PostgreSQL 空库迁移修复 | 不适用 | D1/SQLite |
| MCP 其余 1.12 参数 | 部分 | 只补了 `list_transactions` 的一级分类筛选与账户 `billing_day_rule`；官方 1.12 其他 MCP 字段未全部逐项对齐 |
| 旧 App 版本提示 | 已实现 | 最低 4.0.0、推荐 4.2.0；4.1.1 仍允许同步 |

## 4. 数据安全

升级前已全量导出：

```bash
cd ~/dev/BeeCount-Cloud-Worker
npx wrangler d1 export beecount-cloud --remote \
  --output backups/d1-<日期>-before-1.12.sql
```

- 备份：`backups/d1-<日期>-before-1.12.sql`（未入库）
- 迁移前：users 1、user_profiles 1、ledgers 1、read_tx 248、sync_changes 1127、user_categories 63、attachments 135、devices 7
- 迁移 `0006`/`0007` 只加列/新表，不删除、不重写账号或业务数据
- 部署后：users 1、user_profiles 1、ledgers 1、read_tx 248、sync_changes 1127、user_categories 63、attachments 135；devices 由 7 变 8 是正常新设备登记
- 账号表、refresh_tokens、user_profiles 未动，现有登录和账号信息保留

## 5. 部署步骤

```bash
cd ~/dev/BeeCount-Cloud-Worker
npm test && npm run typecheck
bash scripts/db-migrate.sh --remote
bash scripts/build-frontend.sh
npx wrangler deploy
```

> D1 API 走本机代理会 `fetch failed`；wrangler 命令加：
> `HTTPS_PROXY= HTTP_PROXY= ALL_PROXY= npx wrangler ...`

验证：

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
