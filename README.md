# gain-saas（GainOS SaaS）

GainOS 的用户登录与会话、工作空间与成员、租户 Web、受控外联、商机管线与平台运营台在本仓。获客引擎（`mlhjyx/global-backend`）通过 BFF 代理、固定 OpenAPI 合同与出箱事件对接。

## 文档入口

| 要了解 | 入口 |
| --- | --- |
| 全部现行文档索引 | [docs/README.md](docs/README.md) |
| 仓内工程执行规则 | [AGENTS.md](AGENTS.md)（Claude 入口见 [CLAUDE.md](CLAUDE.md)） |
| 现役 Web 产品定位、角色与导航 | [apps/web/PRODUCT.md](apps/web/PRODUCT.md) |

## 目录结构

```text
apps/web                 租户端与运营台 SPA（Vue 3 + Vben 5 + Ant Design Vue）
apps/server              NestJS 服务端（租户 BFF、运营域 /ops、服务域与 web/worker 双进程）
packages/shared          前后端共用的业务词表、状态映射与三层错误文案
packages/engine-client   引擎 OpenAPI 固定合同、生成类型与已用接口清单
packages/ops-pg          运营域连接引擎数据库的白名单读写与双连接池封装
packages/vben            引入的第三方 Vben 5 框架（锁定版本见 packages/vben/VENDOR.md）
deploy/                  开发数据库 Compose、systemd 单元样本与引擎对接脚本
docs/                    公开接口说明、前端发布与界面规范、发信域开通清单
```

## 在 xin 上开工作树

在 xin 本机开发一律按 [AGENTS.md](AGENTS.md) 在 `/global/.agy-worktrees/gain-saas/` 建独立工作树，不直接改动 `/global/gain-saas` 根 checkout：

```bash
saas_task_topic=your-topic
git -C /global/gain-saas worktree list
saas_remote_main=$(git -C /global/gain-saas ls-remote --exit-code origin refs/heads/main) &&
  saas_base=${saas_remote_main%%$'\t'*} &&
  git -C /global/gain-saas cat-file -e "${saas_base}^{commit}" &&
  git -C /global/gain-saas worktree add -b "feat/$saas_task_topic" "/global/.agy-worktrees/gain-saas/$saas_task_topic" "$saas_base"
```

体验本机托管服务或做前端预览，按 [前端发布与回退](docs/engineering/frontend-release-rollback.md) 使用独立预览端口（`:5666`）。

## 服务器部署

部署 GainSaaS、内容分发和 Chatwoot 时，按 [共享 PostgreSQL 部署说明](deploy/shared-postgres.md) 准备环境变量、初始化数据库和启动服务。

## 独立开发环境运行

以下步骤仅适用于独立开发机。受管宿主请先核对工作区 RUNBOOK 第 13 节、[引擎接入](deploy/engine-integration.md)和[数据库部署说明](deploy/shared-postgres.md)，不要重复启动容器或占用受管端口。

在仓根准备环境。服务启动时会加载根目录环境文件，Prisma CLI 则需要在命令进程里取得 DATABASE_URL。确认它指向本机隔离开发库，应用运行时另用低权限 APP_DATABASE_URL。

```bash
corepack enable            # packageManager 固定本仓 pnpm 11
pnpm install --frozen-lockfile
cp .env.example .env       # 填写 SESSION_SECRET、ENGINE_JWT_PRIVATE_KEY 等；起 Compose 库另需 POSTGRES_PASSWORD

docker compose -f deploy/compose.postgres.yml up -d   # 宿主端口 5433；无 Docker 可用 pnpm --filter @gain-saas/server dev:db
pnpm --filter @gain-saas/shared --filter @gain-saas/ops-pg run build
# 检查目标为独立开发库后再迁移，先确认终端没有旧的 DATABASE_URL 覆盖文件配置
node --env-file=.env --run db:generate
node --env-file=.env --run db:migrate
# 以下两个常驻进程分终端启动
pnpm dev:server            # API http://127.0.0.1:4020
pnpm dev:web               # Vite 开发服务，将 /api 代理到 4020
```

如需在本机跑事件消费进程，核对 EVENT_CONSUMER_ENABLED 和引擎连接，再在独立终端启动 `pnpm --filter @gain-saas/server dev:worker`。

## 检查与合同

本仓不放测试代码，也没有单独的 `lint` 脚本。提交前可按改动范围运行以下检查（与 CI 一致）：

```bash
pnpm --filter @gain-saas/server db:generate
pnpm build
pnpm typecheck
pnpm --filter @gain-saas/engine-client verify:pin
pnpm --filter @gain-saas/engine-client gen:types && git diff --exit-code -- packages/engine-client/src/schema.d.ts
```

PR 上的 CI 执行密钥扫描（`gitleaks`）和上述构建、类型检查与合同校验。

升级引擎 OpenAPI 合同时，对目标引擎运行 `pnpm gen:engine` 生成 `packages/engine-client/src/{openapi.json,schema.d.ts}` 并更新锁文件，完整步骤见 [packages/engine-client/README.md](packages/engine-client/README.md)。

## 发布包构建提示

用 `git archive` 生成发布目录时，被 `.gitignore` 忽略的 `apps/web/.env` 与 `apps/web/.env.production` 不会打进归档，直接构建会缺失 `VITE_GLOB_API_URL` 导致前端请求落回 SPA HTML。构建发布包前，先从根 checkout 复制这两个文件到发布目录的 `apps/web/`，构建后核对 `apps/web/dist/_app-config-*.js` 含 `"VITE_GLOB_API_URL":"/api"`。详见 [前端发布与回退](docs/engineering/frontend-release-rollback.md) 与 [引擎对接](deploy/engine-integration.md)。
