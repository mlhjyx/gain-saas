# 在服务器上部署 GainSaaS 与 Chatwoot

从 GitHub 拉取代码后，还需要服务器环境变量、数据库初始化和应用构建。共享部署在一个 PostgreSQL 16 实例内使用独立的 GainSaaS、渠道和 Chatwoot 数据库。Compose 自动为 Chatwoot 创建 `gainos_chatwoot` 和低权限账号 `gainos_chatwoot_app`。Global Backend 仍按自己的部署和数据库配置运行。

以下 Compose 步骤仅适用于独立部署。受管共享宿主遵循宿主运行手册，不直接运行下列 Compose 命令。

## 新服务器

使用仓库要求的 Node.js `^22.18.0 || >=24.12.0`、Corepack、锁定的 pnpm 11，以及支持 BuildKit 和 `pull_policy: build` 的 Docker Compose v2.24 或更新版本。先准备仓库根目录的 `.env` 和 `apps/web/.env.production`。后者设置 `VITE_GLOB_API_URL=/api`，由同一站点的反向代理提供前端和 API。

可以从 [环境变量样例](../.env.example) 创建 `.env`，已有环境直接保留原文件并补齐缺项。启动共享依赖至少需要设置 `POSTGRES_PASSWORD`、`CHATWOOT_POSTGRES_PASSWORD` 和 `CHATWOOT_SECRET_KEY_BASE`。数据库账号可使用不同的随机十六进制密码，Chatwoot 签名密钥可用 `openssl rand -hex 64` 生成。对外访问 Chatwoot 时，把 `CHATWOOT_FRONTEND_URL` 设置为实际 HTTPS 地址；本地自检可用默认地址 `http://127.0.0.1:13000`。已有安装保留签名密钥和 Active Record 加密密钥。

在仓库根目录运行：

```bash
dc() {
  docker compose --env-file .env \
    -f deploy/compose.postgres.yml -f deploy/compose.shared-postgres.yml "$@"
}

dc up -d --build --wait
dc ps -a
```

PostgreSQL、Redis、Chatwoot 网页默认仅绑定服务器环回地址，分别为 `5433`、`6380`、`13000`。两个 Chatwoot 进程通过 Docker 网络连接 `postgres:5432/gainos_chatwoot`，默认用共享 Redis 的逻辑库 `1`。宿主机上的 GainSaaS 渠道进程可设置 `CHANNEL_REDIS_URL=redis://127.0.0.1:6380/0`。两个数据库准备任务正常结束时应显示 `Exited (0)`。

### 构建并启动 GainSaaS

- 根目录 `.env` 中，`DATABASE_URL` 指向 `127.0.0.1:5433/gain_saas`，用于执行主库迁移。密码与 `POSTGRES_PASSWORD` 一致。还需填写 `SESSION_SECRET`、已有或新生成的 `PII_KEYRING_JSON`，以及和实际 Global Backend 对应的 `ENGINE_ORIGIN`、`ENGINE_JWT_PRIVATE_KEY`、`ENGINE_JWT_KEY_ID`、`ENGINE_JWT_ISSUER`。真实引擎的鉴权对接见 [引擎部署说明](engine-integration.md)。
- 首次主库迁移会创建 `gain_saas_app` 角色。由数据库管理员为该角色启用登录并使用 `psql` 的 `\password gain_saas_app` 设置密码，再填入生产运行连接 `APP_DATABASE_URL`。已有环境继续使用当前的低权限账号和密码。
- 启用独立统一管理后台（`admin-main.ts` / `start:admin`）时，需另行准备专用低权限角色 `gain_saas_admin` 并配置 `ADMIN_DATABASE_URL`（无继承来源、无属主或绕过 RLS 权限，仅授予管理后台所需函数与表的最小权限，详细授权与企业开通执行边界见[引擎对接说明](engine-integration.md#统一管理后台试点adm-012026-12-22)与[企业开通与管理权执行](enterprise-execution.md)）。
- 渠道功能需要另建 `gainos_channel` 库，使用同一 PostgreSQL 实例的两个独立账号，分别作为数据库属主和低权限运行角色。将对应连接写入 `CHANNEL_MIGRATION_DATABASE_URL` 和 `CHANNEL_DATABASE_URL`，两条连接都指向 `127.0.0.1:5433/gainos_channel`。运行角色不应有超级用户、建库、建角色或绕过行级安全的权限。迁移凭据仅注入迁移进程，执行后从常驻服务环境移除。

```bash
corepack enable
pnpm install --frozen-lockfile

# 在仓库根目录执行，并把根目录 .env 显式交给 Prisma。
pnpm db:generate
node --env-file=.env --run db:migrate
pnpm build
pnpm --filter @gain-saas/server channels:migrate
```

完成主库迁移后，可用 `dc exec postgres psql -U gain_saas -d gain_saas` 连接管理。首次部署执行 `ALTER ROLE gain_saas_app LOGIN;` 和 `\password gain_saas_app`，为 `APP_DATABASE_URL` 配好低权限连接后再启动应用。渠道迁移仅在启用渠道并备好两个渠道数据库账号时执行。

将 [systemd 单元样例](systemd/) 中的路径和运行用户换成服务器实际配置，GainSaaS 服务端按四个进程独立运行：通过 `gain-saas-web`（`start`）启动主站，启用独立管理后台时另启 `start:admin`（`dist/admin-main.js`，使用 `ADMIN_DATABASE_URL` 与独立 HTTPS 专域），开启渠道时另启 `gain-saas-channel-worker`（`start:channel-worker`），需要消费真实引擎事件时按[引擎对接说明](engine-integration.md)配置并启动 `gain-saas-worker`（`start:worker`）。对外用 HTTPS 反向代理主站端口。先检查主站登录页、`/health/ready`、独立管理端 `/api/admin/v1/health/ready`（若启用）、Chatwoot 首页和渠道工作进程。

### 启用发布和 WhatsApp

- 内容分发需要 Upload-Post 的 API Key 和回跳地址、S3 兼容私有素材桶（可用 MinIO）的地址及访问密钥，以及 `CHANNEL_FACEBOOK_FINGERPRINT_KEY_BASE64`。对应变量见根目录环境样例。服务器还需要能访问 Upload-Post 和 S3 兼容服务。
- 在 Chatwoot 完成首次管理员设置，再创建供 GainSaaS 使用的 Platform App Token。设置 `CHANNEL_CHATWOOT_BASE_URL`、`CHANNEL_CHATWOOT_PLATFORM_TOKEN`、`CHANNEL_CHATWOOT_FRONTEND_URL` 和 Chatwoot 能访问的 `CHANNEL_CHATWOOT_CALLBACK_URL`。宿主机上的 GainSaaS 可以通过默认 `http://127.0.0.1:13000` 访问 Chatwoot；Chatwoot 容器经反代域名回调 GainSaaS，回调路径为 `/api/channels/hooks/chatwoot`。容器内部的环回地址指向容器自身。
- WhatsApp 还需构建和启动 [个人账号桥接](personal-whatsapp-bridge/)，使用该目录的环境样例，把 `INTEGRATION_WEBHOOK_URL` 设为 GainSaaS 可达的 `/api/channels/hooks/personal-whatsapp` 地址，并设置持久化会话目录。服务端和桥接使用相同的 HMAC 密钥，保留已有会话加密密钥、指纹密钥及会话卷。配置 `CHANNEL_PERSONAL_WHATSAPP_BRIDGE_URL` 等变量后，为目标工作空间执行 `pnpm --filter @gain-saas/server channels:workspace <workspace-uuid>` 和 `pnpm --filter @gain-saas/server channels:chat <workspace-uuid>`，再从渠道设置扫码或验证恢复的会话。
- 邮件沿用 GainSaaS 的邮箱配置。按需配置实际 SMTP/IMAP 和现有发信约束。

## 已有数据的服务器

1. 沿用原 GainSaaS PostgreSQL 的 Compose 项目名及 `gs_pgdata` 卷，先核对容器的 `com.docker.compose.project` 标签与 PostgreSQL 数据卷挂载；原先用 `-p` 时，在上面的 `dc` 函数中传入同一项目名。备份 GainSaaS、渠道和旧 Chatwoot 库，同时保留 Chatwoot 附件、Redis、桥接会话及现有密钥。
2. 停止 Chatwoot 网页和后台进程的写入。若 Chatwoot 原来使用独立实例，可以先运行 `dc up -d --build postgres`，再在默认 `new` 模式下只运行 `dc run --rm chatwoot-db-init` 建立目标空库和账号。使用 `pg_dump` 和 `pg_restore` 将旧库恢复到空的 `gainos_chatwoot`，保留主键、消息和附件引用。应用对象归属低权限的 `gainos_chatwoot_app`，由数据库管理员预先创建扩展。导入前确认目标确实为空，原库留作回退。
3. 设置 `CHATWOOT_DATABASE_MODE=existing`，用 `CHATWOOT_STORAGE_VOLUME` 指向已核对存在的附件卷。若使用自托管 Redis，沿用原来的 `SHARED_REDIS_VOLUME`；使用外部 Redis 时填写原有 `CHATWOOT_REDIS_URL`。原安装使用外部对象存储时，通过站点 Compose 覆盖文件保留 Chatwoot 的存储驱动与配置，并应用于准备、网页和后台进程。保持原有 Chatwoot 秘密和 Redis 逻辑库。
4. 再运行 `dc up -d --build --wait`。`existing` 模式要求目标库和账号已存在，遇到缺失、空库、部分初始化或待执行的 Chatwoot 数据库迁移时停止启动。两个模式遇到已初始化的 Chatwoot 都只检查迁移状态。数据库属主或密码与配置不符会报错，现有账号的密码不会被重置。
5. 核对既有会话、消息、附件和 WhatsApp 设备连接，确认 GainSaaS 和渠道功能也正常。等新库验收并保留可恢复的旧库备份后，再停用旧 Chatwoot PostgreSQL。已有生产卷应沿用，避免使用 `down -v`。

### 渠道启用前核对

主站 Web（`start`）、独立管理后台（`start:admin`）、事件/邮件 Worker（`start:worker`）和渠道 Worker（`start:channel-worker`）四个进程分开部署（管理端角色权限与企业执行规程见[引擎对接说明](engine-integration.md)与[企业开通与管理权执行](enterprise-execution.md)）。未配置渠道时保留主站和原邮件流程。主库和渠道库分别核对迁移授权、目标库、备份、锁等待上限和旧客户端兼容性。启用前核对主库清理出箱及渠道迁移版本。单独检查候选渠道进程的低权限主库连接和禁联配置，重启后按新实例核实发布与聊天能力，避免误用旧心跳。渠道库第 24 版只允许已冻结且资源清理完成的整空间请求删除发布绑定，不能通过直接改表解除关联。

WhatsApp 回复依赖配套的引擎禁联查询和既有外联服务端认证。渠道 Worker 也要能访问同一引擎，不能把服务端凭据放进网页。先在隔离环境确认正常、已禁联、服务不可用、排队期间换号四种情况。设备通知只触发重新核实，账号启用取决于同代设备身份与绑定结果。

新消息的密文同时核对受理时的会话、设备、代次和对端号码。无法核实原收件人、缺少原命令或旧版未绑定收件人的队列项需要人工核对。先排查原命令和上游回执，不能靠再次发出验证是否成功。切回旧版本前应停止渠道 Worker，保留未决记录，避免旧 Worker 读取新格式。
