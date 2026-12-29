# BeeCount Cloud Worker 1.13.0 升级说明

> 基线：Worker 1.12.0 → 官方 1.13.0

## 1. 结论

Worker 已升级到 **1.13.0-worker.0**，前端源码与官方 1.13.0 对齐，并补齐本版后端能力：

- Web 1.13 控制台：沉浸式年度报告/年度邀请、意大利语界面、统一账户体系（4 组 14 类）、不计入总资产开关、预算周期支出预留、全量币种选择等。
- 账户 `exclude_from_total`：新增 D1 列（迁移 `0010`），覆盖同步 push/pull/full、Web 写/读、Workspace 账户与净值历史、共享账本隐私脱敏与 MCP 账户读取。
- 预算周期支出预留：`GET /read/ledgers/:id/budgets/usage` 支持 `include_recurring`、`time_zone`、`tz_offset_minutes`，按周期规则返回 `period_start` / `period_end` / `recurring_reserve` / `recurring_reserve_items`。
- 年度报告与提醒：`GET /read/ledgers/:id/annual-story`（含 `preview` 摘要）、`POST /profile/annual-reminder`（claim/hide/view/mute/enable/undo/status），迁移 `0011` 新增 `annual_reminders`。
- 分类完整性：`/sync/push` 拒绝空名称、非法 kind/level、非法/歧义父级分类；Material 图标缺失时按名称补默认图标；Web/MCP 写入同样补齐默认图标。
- 安全与隐私：共享账本邀请码 preview/accept 增加 user+IP 滑动窗口限流与失败锁定（迁移 `0012`），非 Owner 成员读取共享资源/`sync/full`/共享事件时脱敏 `initial_balance` / `initialBalance`，禁止非 Owner 写交易时引用非 Owner 账户/分类 ID。
- 其他：分类/账户币种大写规范化、资产↔负债账户类型切换拒绝、MCP search 同秒并列交易 `sync_id` 次级排序、AI 文本解析上下文过滤隐藏/不计入总资产账户。

## 2. 数据库迁移

- `0010_account_exclude_from_total.sql`：`ALTER TABLE user_accounts ADD COLUMN exclude_from_total INTEGER NOT NULL DEFAULT 0`
- `0011_annual_reminders.sql`：新增 `annual_reminders` 表
- `0012_invite_rate_limits.sql`：新增 `invite_rate_events`、`invite_rate_lockouts` 表及索引

均只新增列/表，不修改或删除既有数据。

## 3. 部署步骤

```bash
npm ci
npm test && npm run typecheck
bash scripts/db-migrate.sh --remote
bash scripts/build-frontend.sh
npx wrangler deploy
```

验证：

```bash
curl -s https://<worker>.<subdomain>.workers.dev/healthz
curl -s https://<worker>.<subdomain>.workers.dev/ready
curl -s https://<worker>.<subdomain>.workers.dev/api/v1/version
```

期望 `version=1.13.0-worker.0`、`min_app_version=4.0.0`、`recommended_app_version=4.3.0`。
