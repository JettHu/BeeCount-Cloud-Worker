# BeeCount Cloud Worker 1.11.0 升级说明

> 升级日期：2026-12-01
> 基线：BeeCount Cloud 1.9.0 Worker 移植版 → 官方 1.11.0
> 部署：`https://<worker>.<subdomain>.workers.dev`（或你自己的自定义域名）
> D1：`beecount-cloud`（`<D1_DATABASE_ID>`）

## 1. 结论

Worker 已升级到 **1.11.0**，实现了 1.10.0 / 1.10.1 / 1.11.0 中适合 D1 + Workers 的主要功能：

- 跨账本移动账单（App / API）
- 通知中心：分类缺父级、设备连续同步失败
- 分类缺父级的数据清理
- App 版本兼容门控（`/version`、426、设备版本刷新）
- 同步逐项回执与 `operation_id` 幂等
- 交易移动后的旧设备复活保护
- Web 通知中心、数据清理 `can_clean`

未实现的部分集中在下表，主要是依赖官方 Python 调度器、真实备份子系统或 Postgres 的功能。

## 2. 已实现

| 功能 | 来源版本 | 实现位置 | 说明 |
|---|---|---|---|
| 跨账本移动账单 | 1.10.0 | `src/routes/write.ts` | `POST /api/v1/write/ledgers/:id/transactions/batch/move/prepare` 与 `/batch/move`；两账本必须同一所有者、私有、同币种；revision 防并发；`Idempotency-Key` 回执 |
| 移动后旧设备保护 | 1.10.0 | `src/lib/push.ts` | 源账本写 retirement；旧设备重放源交易时返回 `transaction_moved` 冲突，不复活 |
| 通知中心 | 1.10.0 / 1.10.1 | `src/routes/notifications.ts`、`src/services/notifications.ts` | `GET /api/v1/notifications`、`POST /api/v1/notifications/read`；已读状态持久化 |
| 分类缺父级提醒 | 1.10.0 | `src/services/category-orphans.ts` | 同一批异常稳定 ID；父分类确认删除且无引用才可清理 |
| 设备同步失败提醒 | 1.10.1 | `src/services/sync-health.ts` | push 连续失败 ≥3 次生成通知；成功一次清零 |
| 分类缺父级清理 | 1.10.0 | `src/routes/admin.ts` | 扫描返回 `category_missing_parent`，带 `can_clean`；清理前复核 revision 和引用 |
| App 版本兼容 | 1.11.0 | `src/version.ts`、`src/routes/sync.ts` | `/version` 返回 `min_app_version=4.0.0`、`recommended_app_version=4.1.0`；同步接口读 `X-BeeCount-App-Version`，低于最低版本返回 426 |
| 逐项同步回执 | 1.11.0 | `src/lib/push.ts` | `return_results=true` 返回每项 `accepted/conflict/rejected`；`operation_id` 持久化在 `sync_operation_receipts`，重试不重复写入 |
| `restore_after_change_id` | 1.11.0 | `src/lib/push.ts` | 恢复删除项时必须匹配当前 tombstone，否则 `restore_version_mismatch` |
| Web 通知中心 | 1.10.0 / 1.11.0 | `frontend/apps/web/src/components/NotificationCenter.tsx` | 顶栏铃铛、未读角标、分类/设备通知卡片、全部已读 |
| Web 数据清理增强 | 1.10.0 | `AdminDataCleanupPage.tsx` | 只允许勾选 `can_clean !== false` 的记录 |

数据库新增（`migrations/0005_upgrade_1_11.sql`，只增不改）：

- `transaction_move_receipts`
- `transaction_move_retirements`
- `user_notification_reads`
- `device_sync_failures`
- `sync_operation_receipts`

## 3. 部分实现 / 未实现

| 功能 | 状态 | 原因 / 行为 |
|---|---|---|
| 云端周期账单（recurring rules） | **未实现** | 官方依赖 `mcp_state_records` + APScheduler + App 4.1 双端交接；本 Worker 的 MCP 是无状态实现，没有该表和调度器。`/version` 的 `capabilities` 不声明 `recurring_rules_v1`，App 应继续使用本地周期规则；不会出现“云端接管后重复记账” |
| 周期账单 Web 页面 | **未实现** | 随云端周期规则一起不提供 |
| 备份异常通知 | **未实现** | Worker 的备份页面/接口是占位实现（无真实计划、运行记录、rclone），无法产生官方 `backup_schedule_issue`；通知中心只返回分类和设备两类 |
| 设备同步失败（pull 方向） | **部分实现** | 只记录 push 连续失败；pull 成功会清零，但 pull 的服务端异常暂不计入。官方 push/pull 双向计数 |
| 同步 `changed_fields` winner | **部分实现** | 接受并返回逐项 `status/change_id`，但不回传完整 winner payload；老客户端不受影响 |
| 附件 GC（0027） | **未实现** | 官方为“设备分批上传、附件暂缺”增加 pending GC；Worker 的附件按用户 + sha256 共享，不复制到账本，现有清理逻辑已覆盖，暂不需要该表 |
| WS relay（0026） | **不需要** | 每个用户一个 Durable Object，天然按用户寻址；官方多进程 relay 在 Workers 架构下冗余 |
| PostgreSQL 空库迁移修复 | **不适用** | D1/SQLite |
| DB 提交顺序发布保证 | **部分实现** | D1 单库写入 + `reserveChangeIds` 保证 change id 单调；跨 Worker 实例的严格提交顺序由 D1 串行化近似，不等同官方 Postgres 行锁 |
| 移动附件复制 | **行为不同** | Worker 附件按 `user_id + sha256` 共享，移动时直接复用同一附件 ID；返回 `attachment_ids: {}`。附件不复制、不删除，不会丢文件 |
| 移动 Web UI | **未提供** | 官方 1.11.0 Web 也没有跨账本移动入口；App 4.1 可通过 API 使用 |
| 备份计划 `cron_effective_at` | **未实现** | 没有真实备份调度器 |

## 4. 数据安全

升级前已执行：

```bash
cd ~/dev/BeeCount-Cloud-Worker
npx wrangler d1 export beecount-cloud --remote \
  --output backups/d1-20261201-before-1.11.sql
```

- 备份文件：`backups/d1-20261201-before-1.11.sql`（约 1.8 MB，1267 条 INSERT）
- 迁移前关键行数：users 1、ledgers 1、ledger_members 1、read_tx 141、sync_changes 839、user_categories 63、attachments 66
- 迁移 `0005` 只有 `CREATE TABLE` / `CREATE INDEX`，不改旧表、不删数据
- 部署后复查上述行数应保持一致；另抽查 1.9.0 已用接口（健康检查、登录、读交易、同步）

## 5. 部署步骤

```bash
cd ~/dev/BeeCount-Cloud-Worker
npm test && npm run typecheck
bash scripts/db-migrate.sh --remote
bash scripts/build-frontend.sh
npx wrangler deploy
```

> Cloudflare D1 API 走本机代理会 `fetch failed`；执行 wrangler 命令时使用：
> `HTTPS_PROXY= HTTP_PROXY= ALL_PROXY= npx wrangler ...`。

部署后验证：

```bash
curl -s https://<worker>.<subdomain>.workers.dev/healthz
curl -s https://<worker>.<subdomain>.workers.dev/api/v1/version
```

期望 `/api/v1/version` 返回 `version: "1.11.0-worker.0"`、`min_app_version: "4.0.0"`、`recommended_app_version: "4.1.0"`、`capabilities: ["transaction_move_v1"]`。

## 6. 回滚

如果部署后出现异常：

1. `npx wrangler rollback` 回退 Worker 版本（或重新部署上一个 git 提交）；
2. 新增表不影响旧代码，可保留；
3. 如必须回滚数据，使用 `backups/d1-20261201-before-1.11.sql` 导入到**新库**验证后再切换，不要直接覆盖生产库。

## 7. 已知兼容性

- App 4.0.x 仍可同步；App 4.1.0 可使用跨账本移动、逐项回执、版本提示。
- 低于 4.0.0 的 App 在 push/pull 时会收到 HTTP 426；如需临时放宽，在 `wrangler.jsonc` 设置 `MIN_APP_VERSION`（例如 `3.0.0`）后重新部署。
- 云端周期账单未实现，App 4.1 选择“Cloud 管理周期账单”时应回退本地；`capabilities` 已明确不声明该能力。
