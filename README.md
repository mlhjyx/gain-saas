# GainOS SaaS · 海外销售工作台

外贸团队在这里找买家、审阅线索、接待来询、报价并记录销售结果。业务员负责日常跟进，企业管理员管理团队、资料、渠道和审批。平台运营使用独立的 `/ops` 入口。具体可见内容取决于工作空间、角色、分配关系和已开通的能力。

[产品与角色](apps/web/PRODUCT.md) · [采购项目](docs/product/purchase-projects.md) · [本地开发](#独立开发环境运行) · [工作指南](AGENTS.md) · [Claude 入口](CLAUDE.md)

## 两种方式开始跟进

**从推荐线索开始。** 业务员选择卖家产品、目标市场和理想客户画像，发起调查，查看[获客引擎](https://github.com/mlhjyx/global-backend)给出的候选与证据。人工采纳后，SaaS 接收交付，团队按权限领取或指派，核实联系人并准备沟通。采纳线索不自动授予营销许可，发信前仍要复核所用事实、收件人、禁联和退订状态。

**从买家询价开始。** 邮件、已接入的 WhatsApp 会话、业务表单或手工登记都可以成为采购来源。销售可按实际需求建立或关联采购项目，无需补造一条引擎线索。GainOS 官网的[平台合作意向](docs/api/cooperation-intents.md)由运营处理，与卖家的客户询盘分开。

例如，同一家德国工厂询价新产线用泵，又为老设备采购备件。**买家相同，采购可以有两笔。** 在已开通采购项目的空间，销售可分别记录来源、负责人、报价与赢单或丢单结果。只更正同一笔采购的规格或更换负责人时，通常保留原项目。

## 文档入口

| 你在处理什么 | 从哪里查 |
|---|---|
| 看不到页面或操作被拒 | [前端视图](apps/web/src/views/) · [租户权限](apps/server/src/tenant/) · [界面准则](docs/engineering/ui-design-guidelines.md) |
| 寻源任务没有结果、采纳后未交付 | [任务派发](apps/server/src/bff/acquisition-tasks.controller.ts) · [引擎身份与事件](deploy/engine-integration.md) · [后台作业](docs/engineering/worker-operations.md) |
| 领取线索、邮件起草、退订与待核 | [跟进](apps/server/src/followup/) · [邮件队列](docs/technical/outreach-email-queue-redesign.md) · [收件人待核](docs/engineering/worker-operations.md#收件人拒联待核) |
| 来询归属、分单、报价与销售结果 | [采购项目与来源](docs/product/purchase-projects.md) · [服务端实现](apps/server/src/purchases/) |
| 社媒发布或 WhatsApp 投递 | [渠道范围](docs/product/channel-hub-integration.md) · [共享收件箱](docs/product/whatsapp-sales-inbox.md) · [渠道排查](docs/engineering/channel-worker.md) |

## 目录结构

[apps/web](apps/web/) 使用 Vue 3、Vben 和 Ant Design Vue。[apps/server](apps/server/) 使用 NestJS，包含三个可独立运行的进程。

| 进程 | 职责 | 排查时先确认 |
|---|---|---|
| [Web](apps/server/src/main.ts) | 登录、租户与运营 API、引擎代理、销售操作 | 实际角色、工作空间、前端请求的 API 地址 |
| [事件 Worker](apps/server/src/worker.ts) | 消费引擎事件、同步退订、回传跟进结果 | 事件是否入箱、处理成功并形成对应的业务记录 |
| [渠道 Worker](apps/server/src/channel-worker.ts) | 社媒发布、聊天投递、回调和恢复 | 渠道库、空间绑定、队列与外部回执 |

主站可访问时，另外两个进程仍可能未启用。排查采纳交付时，用同一空间和事件编号核对 `event_inbox` 与实际跟进记录。ACK 只确认接收进度。排查发送超时时，先核实原交接结果，避免重复发送。

[shared](packages/shared/) 维护业务词表和状态，[engine-client](packages/engine-client/) 固定引擎合同，[ops-pg](packages/ops-pg/) 管理运营域访问。[Vben](packages/vben/VENDOR.md) 是第三方框架。更多入口见[文档索引](docs/README.md)。

## 在 Global 工作区开发

在受管宿主按 `/global/AGENTS.md` 选择并核对任务工作树。已有工作树直接复用，不在共享根目录构建。新任务对照 `origin/main`，固定回放使用指定提交。

只预览前端时，在任务工作树运行 `pnpm preview:web`（默认端口 5666）。**预览端口独立，业务数据可能仍然共用。** 操作前按[预览说明](docs/engineering/frontend-release-rollback.md)核对实际 API 目标、账号、端口与允许范围。

## 独立开发环境运行

以下步骤仅供独立开发机。请在仓库根目录按 [package.json](package.json) 配置 Node 和 pnpm。

### 1. 安装依赖

```bash
pnpm install --frozen-lockfile
pnpm --filter @gain-saas/shared --filter @gain-saas/ops-pg run build
```

### 2. 准备隔离开发库

参考 `.env.example` 在仓库根目录准备 `.env`，补齐会话、签名和数据库配置，保留已有文件。以下两种方式都使用本机回环端口 5433，任选一种。

**使用 Docker** 时，在根目录的 `.env` 中设置 `POSTGRES_PASSWORD`，确认 `DATABASE_URL` 与开发库配置一致，再从仓库根目录运行以下命令。

```bash
docker compose --env-file .env -f deploy/compose.postgres.yml up -d
```

**无 Docker** 时，另开终端运行 `pnpm --filter @gain-saas/server dev:db` 并保持运行。按[内置开发库脚本](apps/server/src/scripts/dev-postgres.ts)的本地连接设置填写 `DATABASE_URL`，不要沿用示例占位值。

**迁移会写库。** 检查终端已有环境变量，确认 `DATABASE_URL` 指向获准的独立开发库。渠道库独立配置和迁移。

```bash
node --env-file=.env --run db:generate
node --env-file=.env --run db:migrate
```

### 3. 启动所需进程

非生产环境未设置 `APP_DATABASE_URL` 时，[应用会回退到 `DATABASE_URL`](apps/server/src/shared/prisma.service.ts)。验证租户权限时，按[数据库账号说明](deploy/shared-postgres.md)配置低权限的 `APP_DATABASE_URL`。生产环境必须使用低权限运行账号。

分终端运行 `pnpm dev:server`（默认回环端口 4020）和 `pnpm dev:web`。若需消费事件，核对引擎地址、隔离范围和 `EVENT_CONSUMER_ENABLED` 后另启 `pnpm --filter @gain-saas/server dev:worker`。渠道进程按[渠道 Worker 手册](docs/engineering/channel-worker.md)准备。

## 检查与合同

[CI](.github/workflows/ci.yml) 在 PR 和推入 main 时运行。按需复现构建或类型检查。

```bash
pnpm --filter @gain-saas/server db:generate
pnpm build
pnpm typecheck
```

SaaS 使用固定版本的引擎合同，可与引擎主线不同步。以下检查离线执行，`gen:types` 会重写工作树中的类型文件。

```bash
pnpm --filter @gain-saas/engine-client verify:pin
pnpm --filter @gain-saas/engine-client gen:types
git diff --exit-code -- packages/engine-client/src/schema.d.ts
```

只有明确升级合同时才用 `pnpm gen:engine` 访问目标引擎，并按[升级说明](packages/engine-client/README.md)审查差异和更新锁文件。增改或停用接口时同步[调用清单](packages/engine-client/used-operations.json)。

## 服务器部署

Global 宿主使用 systemd。执行前读工作区 RUNBOOK 的 SaaS 章节、[共享 PostgreSQL](deploy/shared-postgres.md) 和[引擎接入](deploy/engine-integration.md)，不要在受管宿主照搬独立机启动命令。

### 发布包构建提示

`git archive` 不包含被忽略的前端配置。按[前端发布与回退](docs/engineering/frontend-release-rollback.md)准备发布目录，核对构建产物的 API 地址为 `/api`，确认会话接口返回业务响应而非前端入口 HTML。分别记录前端、服务端和各 Worker 的版本与回退目标。
