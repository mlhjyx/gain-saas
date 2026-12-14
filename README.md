# GainOS SaaS

业务员在这里管理工作空间、发起客户调查、采纳线索、处理咨询并推进采购项目。平台运营使用独立的 `/ops` 身份域。[获客引擎](https://github.com/mlhjyx/global-backend)负责产品理解、搜索与资格判断。SaaS 通过 BFF 调用引擎，并消费出箱事件。

## 文档入口

| 要做的事 | 从这里开始 |
|---|---|
| 找页面、角色或业务流程 | [Web 产品说明](apps/web/PRODUCT.md) · [采购项目与来源](docs/product/purchase-projects.md) |
| 修改或排查引擎调用 | [身份与事件对接](deploy/engine-integration.md) · [固定合同](packages/engine-client/README.md) |
| 排查后台任务或渠道 | [后台作业](docs/engineering/worker-operations.md) · [独立渠道 Worker](docs/engineering/channel-worker.md) |
| 开发、验收、查专题 | [仓内规则](AGENTS.md) · [Claude 入口](CLAUDE.md) · [完整索引](docs/README.md) |

## 目录结构

[apps/web](apps/web/) 是 Vue 3、Vben 5 和 Ant Design Vue 构建的租户与运营页面。[apps/server](apps/server/) 是 NestJS 服务端。运行时分别核对三个进程。

| 进程 | 负责什么 |
|---|---|
| Web | 登录、工作空间、租户 API、引擎代理、销售和运营入口 |
| [事件 Worker](apps/server/src/worker.ts) | 引擎事件消费、商机结果出箱、退订同步等后台任务 |
| [渠道 Worker](apps/server/src/channel-worker.ts) | 独立渠道库、内容发布、聊天投递、回调和恢复。可用性取决于实际配置 |

[shared](packages/shared/) 维护业务词表、状态和错误文案，[engine-client](packages/engine-client/) 固定引擎接口，[ops-pg](packages/ops-pg/) 管理运营域的受限访问。[Vben](packages/vben/VENDOR.md) 是第三方框架，部署说明在 [deploy](deploy/)。

## 在 xin 上开工作树

在 Global 宿主按 `/global/AGENTS.md` 和[本仓规则](AGENTS.md)核对分支及唯一写入人。已有任务工作树就使用原目录。新任务由主控安排在 `/global/.agy-worktrees/gain-saas/<任务>`，不可在共享根 checkout 构建。

需要自行创建工作树时，从工作区根目录执行以下只读核对。对照任务指定提交、工作树占用和当前主线。固定基线不符时先处理差异；T3 已准备工作树时不要再创建一份。

```bash
git -C gain-saas worktree list
git -C gain-saas rev-parse HEAD
git -C gain-saas rev-parse origin/main
```

**只验证页面**时，在任务工作树核对配置和端口后用 `pnpm preview:web` 构建并预览。默认端口 5666，API 可能代理到受管服务。单独的前端端口不隔离业务数据。操作前按[预览说明](docs/engineering/frontend-release-rollback.md)确认实际 API 目标、账号和允许范围。

## 服务器部署

受管宿主由 systemd 管理服务，执行前读工作区 RUNBOOK 的 SaaS 章节、[共享 PostgreSQL](deploy/shared-postgres.md)和[引擎接入](deploy/engine-integration.md)。不在受管宿主照搬下方独立机命令。

## 独立开发环境运行

以下仅供独立开发机。按 [package.json](package.json) 的 `engines` 与 `packageManager` 准备 Node 和 pnpm。先安装依赖。

```bash
pnpm install --frozen-lockfile
pnpm --filter @gain-saas/shared --filter @gain-saas/ops-pg run build
```

首次配置时参考 `.env.example`，按部署说明准备会话、签名和独立数据库所需的本地设置，保留已有文件，使用受控方式提供本机配置。确认数据库和凭据仅供隔离开发使用。Docker 方式启动开发库会使用宿主端口 5433。无 Docker 时可按项目配置选择 `pnpm --filter @gain-saas/server dev:db`。两者择一。

```bash
docker compose -f deploy/compose.postgres.yml up -d
```

**迁移会写库。** 先排除当前终端遗留变量对配置的覆盖，确认 Prisma 的 `DATABASE_URL` 指向获准的独立开发库。应用另用低权限 `APP_DATABASE_URL`。

```bash
node --env-file=.env --run db:generate
node --env-file=.env --run db:migrate
```

分终端运行 `pnpm dev:server`（默认回环端口 4020）和 `pnpm dev:web`。需要消费事件时，先核对目标引擎、隔离范围与 `EVENT_CONSUMER_ENABLED`，再单独启动 `pnpm --filter @gain-saas/server dev:worker`。渠道进程另按专项手册准备。

## 检查与合同

[CI](.github/workflows/ci.yml) 在 PR 和推入 main 时运行。需要复现构建、类型或合同检查时，在工作树按需选择下列命令。类型生成会更新工作树文件。

```bash
pnpm --filter @gain-saas/server db:generate
pnpm build
pnpm typecheck
pnpm --filter @gain-saas/engine-client verify:pin
pnpm --filter @gain-saas/engine-client gen:types
git diff --exit-code -- packages/engine-client/src/schema.d.ts
```

固定合同校验不请求运行中的引擎。升级合同才使用 `pnpm gen:engine` 访问指定引擎，按[升级说明](packages/engine-client/README.md)审查差异并更新锁文件。

## 发布包构建提示

`git archive` 不包含被忽略的前端配置。按[前端发布与回退](docs/engineering/frontend-release-rollback.md)准备发布目录，再检查构建产物的 API 地址为 `/api`，确认会话接口返回实际响应而非 SPA 页面。分别记录前端、服务端与各 Worker 使用的版本及回退目标。
