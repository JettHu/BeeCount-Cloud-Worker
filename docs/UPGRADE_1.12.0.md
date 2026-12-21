# BeeCount Cloud Worker 1.12.0 升级说明

> 升级日期：2026-12-21
> 基线：Worker 1.11.0 → 官方 1.12.0
> 部署：`https://<worker>.<subdomain>.workers.dev`（或你自己的自定义域名）
> D1：`beecount-cloud`（`<D1_DATABASE_ID>`）

## 1. 结论

Worker 已升级到 **1.12.0-worker.0**。这次官方 1.12.0 的核心变化是：

- 一级分类直接记账 / 一级分类汇总与直属筛选
- 信用卡本期账单与账单日归属偏好
- 分类排序偏好跨设备同步
- Web 交易时间到秒
- 账户余额/金额舍入修复
- Web 静态资源路径穿越修复
- `/version` 推荐 App 4.2.0

Worker 侧已实现 **数据/API 层** 的主要能力；Web 控制台只更新了版本号，官方 1.12 的大块前端页面（信用卡账单、交易时间到秒、分类排序 UI）未整体移植，见第 3 节。

## 2. 已实现

| 功能 | 实现 |
|---|---|
| `/version` 版本策略 | 返回 `version=1.12.0-worker.0`、`min_app_version=4.0.0`、`recommended_app_version=4.2.0`；最低/推荐版本按官方 1.12 写死，不再受 env 影响 |
| 信用卡账单日归属字段 | `user_accounts.billing_day_rule`（迁移 `0006`）；账户创建/修改/读取、手机同步、整本快照都支持 `next_cycle` / `current_cycle` / null |
| 分类排序偏好 | `PATCH /profile/me` 支持顶层 `recording_category_sort`（`custom`/`count`/`recent`）；旧客户端发 `appearance` 快照时保留已有排序键 |
| 一级分类直接记账 | 现有写接口本来就允许一级分类；补了读取侧父子分类解析 |
| 一级分类汇总 | `/read/workspace/analytics` 的 `category_ranks` 增加 `category_id`、`direct_total`、`direct_tx_count`、`sub_categories`，按一级分类汇总、二级单列 |
| 一级分类筛选 | `/read/workspace/transactions`（含 CSV）支持 `include_children`（默认 true）和 `direct_only`；按一级分类查默认带子分类 |
| 金额舍入 | 账本汇总、工作台账户余额、分析汇总按两位小数 half-up 舍入，消除 `368.03000000000003` 这类尾差和 `-0.0` |
| Web 静态路径安全 | Worker 静态资源由 Cloudflare ASSETS 托管，不读本地文件系统，不受官方 Python 路径穿越问题影响 |
| 版本号 | Worker / package / Web 构建版本统一到 1.12.0（Worker 后缀 `1.12.0-worker.0`） |

数据库迁移 `migrations/0006_account_billing_day_rule.sql`：

```sql
ALTER TABLE user_accounts ADD COLUMN billing_day_rule TEXT;
```

只加字段，不改旧数据。

## 3. 未实现 / 部分实现

| 功能 | 状态 | 说明 |
|---|---|---|
| 信用卡本期账单 Web 页面 | 未移植 | 后端已存 `billing_day_rule`，但 Web 的账单周期计算/展示组件仍是 1.11 版本；App 4.2 可读写该字段 |
| Web 交易时间到秒 | 未移植 | 后端本来存完整 ISO 时间；Web 页面仍按 1.11 的 `HH:mm` 展示 |
| 分类排序 Web 设置入口 | 部分 | 后端可保存并随 `appearance_json` 同步；Web 1.12 的分类排序 UI 未移植 |
| 一级分类 Web 汇总 UI | 部分 | 后端 `category_ranks` 已返回层级字段，Web 页面仍是 1.11 的平面排行展示 |
| 云端周期账单标签 | 未实现 | 1.11 起云端周期账单整体未实现（依赖 MCP 状态表 + APScheduler），1.12 的“周期账单标签”随之不可用；`/version` 不声明 `recurring_rules_v1` |
| 1.12 Web 大改 | 未整体移植 | 官方 1.12 前端 80+ 文件变更（信用卡、分类、时间、金额输入等），本次只同步版本号，避免引入未实现 API 的页面 |
| 月度/年度报告一级分类汇总 | 部分 | 分析接口已有一级分类字段；年度报告前端未同步 |
| MCP 工具 1.12 扩展 | 未移植 | 现有 MCP 读/写工具保持可用；官方 1.12 新增的一级分类/信用卡 MCP 参数未全部对齐 |

未实现功能的完整清单见本文件；`docs/UPGRADE_1.11.0.md` 保留上一版说明。

## 4. 数据安全

升级前已全量导出：

```bash
cd ~/dev/BeeCount-Cloud-Worker
npx wrangler d1 export beecount-cloud --remote \
  --output backups/d1-20261221-before-1.12.sql
```

- 备份：`backups/d1-<日期>-before-1.12.sql`（未入库）
- 迁移前：users 1、user_profiles 1、ledgers 1、read_tx 248、sync_changes 1127、user_categories 63、attachments 135、devices 7
- 迁移 `0006` 只新增 `billing_day_rule` 字段，不删除、不重写任何账号/账本/交易
- 账号表 `users`、`refresh_tokens`、`user_profiles` 不做变更；现有登录状态和账号信息保留
- 部署后复核上述行数；如行数增加，是 App 正常同步写入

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
2. `billing_day_rule` 为新列，旧代码可忽略，无需立即删列；
3. 如必须回滚数据，使用备份导入新库验证后再切换，不要直接覆盖生产库。
