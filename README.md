# BeeCount Cloud 家庭自部署版

在一台 Linux 服务器上运行蜜蜂记账后端和 Web 管理台。家人各用自己的账号，通过邀请码加入同一个账本，既能查看全家本月支出，也能按成员核对账单。手机端通过 HTTPS 同步数据，在线设备通过 WebSocket 接收变更通知。

**[部署与恢复](deploy/README.md) · [服务入口](native/server.ts) · [备份脚本](deploy/backup.py) · [Cloudflare Workers 版](https://github.com/JettHu/BeeCount-Cloud-Worker/blob/main/README.md)**

这是基于 [WuBarlynn 的 Workers 移植版](https://github.com/WuBarlynn/BeeCount-Cloud-Worker) 开发的社区分支，沿用 [BeeCount Cloud](https://github.com/TNT-Likely/BeeCount-Cloud) 1.13.0 的 API 和前端。仓库默认分支 `main` 保留 Workers 版。自部署请克隆 **`feat/bun-sqlite-hk`**，无需 Docker 或 Cloudflare 账号。

## 数据存在哪里

| 用途 | 单机版实现 |
| --- | --- |
| API 和 Web 管理台 | Bun + Hono，同一端口提供 HTTPS 和 WSS，默认 `8443` |
| 账号、账本、交易和同步记录 | [SQLite](native/storage.ts)，启用 WAL，数据库文件为 `ledger.sqlite` |
| 小票、头像等附件 | 本地 `objects/` 目录，按内容摘要去重 |
| 实时通知 | Bun 进程内维护 WebSocket 连接，适合单机单进程 |
| 灾难恢复 | systemd 定时生成 age 加密快照，可选用 rclone 上传到 Google Drive |

家人共同记账只需要连接自部署服务器。Google Drive 只保存加密备份，家庭成员无需授权访问云盘。部署时请把数据库和附件放在持久化磁盘上，并同时监控磁盘余量和最近一次备份结果。

## 先在本机验证

准备 Git、Node.js、npm 和 **Bun 1.3.11**。以下命令在临时目录里测试两名用户加入同一账本、实时通知、重复提交、重启后的附件访问权限和按月统计。无需配置生产数据库或 Google 账号。

```bash
git clone --branch feat/bun-sqlite-hk https://github.com/JettHu/BeeCount-Cloud-Worker.git
cd BeeCount-Cloud-Worker
bun --version
npm ci --ignore-scripts
bash native/test.sh
```

最后看到 `PASS: two accounts` 开头的输出，表示[共享账本集成测试](native/check.ts)通过。测试结束后服务会退出。仓库根目录的 `npm run dev` 和 `npm run deploy` 仍使用 Wrangler，适用于 Workers 版。

## 部署和接入手机

1. **构建管理台。** 安装 pnpm 10.15.1，在仓库根目录运行下面的命令。

   ```bash
   cd frontend
   pnpm install --frozen-lockfile
   pnpm -C apps/web build
   cd ..
   ```

2. **配置服务器。** 按[部署说明](deploy/README.md)准备服务账号、数据目录、长期保管的 `JWT_SECRET` 和与访问地址匹配的 TLS 证书。[发布脚本](deploy/stage.sh)默认通过 SSH 别名 `hk` 上传并自测，运行前请核对目标机器。脚本不会自动切换线上版本。
3. **初始化账号。** 仅在全新空库上创建管理员，再通过管理台为家人创建独立账号。生产环境关闭公开注册。切勿在生产环境设置 `TEST_LOOPBACK=1`，该模式允许注册且关闭 TLS。
4. **验证同步。** 启动 [systemd 服务](deploy/beecount.service)，检查 `/healthz` 和 `/api/v1/version`。在手机里填写服务器根地址，例如 `https://ledger.example.com:8443`。一人创建账本并发出邀请，另一人加入后，各记一笔并核对两端明细和月度汇总。

## 备份与恢复

启用[备份定时器](deploy/beecount-backup.timer)后，每天北京时间 **04:00** 创建一次 SQLite 在线快照。数据库和附件分别加密，本地保留最近 2 份快照。配置 Google Drive 后，云端保留最近 30 份成功上传的快照。

- **确认已经上传。** 未配置 Google 授权时只会生成本地备份。检查管理台的备份状态或服务器上的 `/var/lib/beecount-status/state.json`，确认状态为 `uploaded` 且 `lastUpload` 时间符合预期。
- **单独保管密钥。** 服务器日常加密只需 age 公钥。请在服务器之外保存恢复私钥和原始 `JWT_SECRET`。后者还用于加密两步验证的 TOTP 密钥，丢失后仅靠数据库快照无法解密这些密钥。
- **恢复时带齐附件。** 保留目标 `.sqlite.gz.age` 快照和它引用的全部 `.age` 附件。多个快照可能共用附件。先按[恢复步骤](deploy/README.md#backup-operations)还原到新目录，校验数据库和附件，再核对手机上尚未同步的流水。不要直接覆盖运行中的数据库。

## 来源与许可

本分支采用 [AGPL-3.0-only](LICENSE)。上游前端及第三方组件的版权信息见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。[上游版本说明](docs/UPGRADE_1.13.0.md)可供对照 API 和功能差异，其中 D1、R2 和 Durable Objects 的部署步骤适用于 Workers 版。
