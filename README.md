# GainOS · 海外销售工作台

**GainOS 的目标是帮助企业更准确、更完整、更高效地发现真实海外客户，建立有效沟通，持续获得商业机会，并推动实际成交。**

外贸团队在工作台审阅买家推荐、接待询价、分配跟进任务。销售可以沿着客户的原始来信和会话，核对每笔采购的需求、报价、负责人和下一步行动。

[获客引擎](https://github.com/mlhjyx/global-backend)负责调查企业和核对证据。本仓提供用户界面、团队权限、客户沟通、采购项目和平台运营服务。

在 [web-next 寻源工作台](docs/verification-map.md#小批委托与建档确认)可以按调查目标启动任务。客户购买量由商业委托确定，合格交付量按验收凭据核算。研究记录不占购买配额。

[产品与角色](apps/web/PRODUCT.md) · [采购项目](docs/product/purchase-projects.md) · [独立开发](#独立开发环境运行) · [文档索引](docs/README.md) · [工作指南](AGENTS.md) · [AI 开发工作流](docs/engineering/ai-workflow.md) · [Claude 入口](CLAUDE.md)

## 第一次使用

在 web-next 的[寻源任务](apps/web-next/src/views/sourcing/)中，点击「开始找客」可选择英国光伏 BOS、储能或西藏唐卡。切换行业包后须重新生成查询计划。确认页和运行详情会显示所用版本和摘要。

加入企业工作空间后，先看今天要做的事。团队已经收到客户询价时，可以直接从来信开始。

| 我要做什么 | 从哪里开始 | 做完后看什么 |
| --- | --- | --- |
| 准备推广产品 | 在[企业资料](apps/web/src/views/companies/)核对官网、上传材料、产品规格和应用场景 | 哪些内容已经确认，可以用于对外文稿 |
| 开拓新市场 | 在[找买家](apps/web/src/views/find-buyers/)选择产品、市场和理想客户画像，确认调查计划 | 从[任务列表](apps/web/src/views/tasks/)进入[寻源详情](apps/web/src/views/runs/)，查看进度、来源和异常 |
| 确定优先联系谁 | 在[线索](apps/web/src/views/leads/)核对企业身份、推荐理由、原文和缺口，采纳值得跟进的企业 | 确认跟进记录已生成，团队成员已领取或被指派 |
| 处理客户来信 | 从[邮件回复](apps/web/src/views/outreach/replies.vue)或已接入的[共享收件箱](apps/web/src/views/channels/inbox.vue)核对发件人和需求 | 查看是否已有对应采购，无法确认时保留原消息待核 |
| 推进一笔生意 | 在[商机](apps/web/src/views/qgos/)或已开通的[采购项目](apps/web/src/views/purchases/)整理需求、负责人和后续行动 | 跟进报价、客户反馈及最终结果，结合[指标](apps/web/src/views/metrics/)复盘 |

## 如何把一段沟通变成可接手的工作

**从推荐开始。** 采纳表示销售愿意继续了解这家企业。团队还要核对联系人是否负责相关业务、所用产品事实是否有效，以及当前能否联系。AI 可协助准备邮件和[分析回复](apps/server/src/outreach/outreach-reply-copilot.ts)。发出前由有权限的成员核对收件人、文稿、审批、退订和禁联状态。

**从询价开始。** 在已开通采购项目的空间，销售可以登记真实来询，或关联已有邮件、会话和网站表单来源，无需先发起寻源。系统无法确定来信属于哪一笔采购时，由销售结合原始沟通判断。

**换人跟进。** 同一个客户正在谈两批货，交付地点和预算各自独立，可以分成两笔采购。客户只改其中一笔的数量时，保留该项目，更新报价和提醒。接手同事可以沿着来源找到客户原话，确认上次报了什么、何时该再联系。原负责人离职或暂停后项目保留原负责人引用并冻结编辑与发送，由管理员通过采购项目单人交接（`/api/purchase-handovers`）转给同企业有效员工，详见[企业开通与管理权执行](deploy/enterprise-execution.md#采购项目单人交接e03-f-首批)。

[采购项目](docs/product/purchase-projects.md)由管理员按工作空间开启。切换后原商机进入只读状态，后续在采购项目中处理。领取、保存草稿和登记报价都不会自动向客户发送消息。

## 沟通渠道与使用条件

| 入口 | 可以完成的工作 | 使用前需要确认 |
| --- | --- | --- |
| [邮件外联](apps/web/src/views/outreach/) | 准备开发信、复核收件人、查看[营销活动](apps/web/src/views/campaigns/detail.vue)和回信 | 发件邮箱、成员权限、批次授权和实际投递状态 |
| [社媒发布](apps/web/src/views/channels/publishing.vue) | 准备内容、选择账号、预览并查询发布历史 | 平台账号已连接，当前平台和内容形式已开放 |
| [WhatsApp 共享收件箱](docs/product/whatsapp-sales-inbox.md) | 团队处理会话、关联采购、跟进报价和提醒 | 空间权限、设备连接与渠道进程。设备已提交和客户已收到是不同状态 |
| [采购报价](apps/server/src/purchases/purchase-quote.service.ts) | 准备报价，通过已连接的 WhatsApp 设备提交，或补记在外部完成的发送 | 核对具体客户、报价版本和发送记录，避免重复发送 |
| [网站询价](apps/server/src/purchases/purchase-form.controller.ts) | 由已配置的网站服务端提交询价摘要 | 预登记来源和卖家，配置签名验证。GainOS 官网的[平台合作意向](docs/api/cooperation-intents.md)另由运营处理 |

## 谁能看到和操作这些记录

业务员按工作空间、角色和分配关系查看客户资料，处理本人负责的跟进。企业管理员在[团队设置](apps/web/src/views/settings/)管理成员、渠道和邮箱，按权限审批关键操作。平台运营人员通过独立的 [`/ops` 入口](apps/web/src/views/ops/)管理平台运行和资源；独立部署的[统一管理后台](apps/admin-web/)（`/api/admin/v1`）承接资料配额双人审批、客户目录查因及企业开通与管理权执行（见[企业开通与管理权执行](deploy/enterprise-execution.md)）。

页面入口缺失时，先核对当前空间和已开通能力，再核对[服务端权限](apps/server/src/tenant/)与实际发布版本。具体界面约定见[设计指南](docs/engineering/ui-design-guidelines.md)。

## 代码与运行进程

仓库包含 3 个前端应用：[新一代工作台前端](apps/web-next/)（主力新工作台）、[工作台与运营前端](apps/web/)（Vue 3、Vben 与 Ant Design Vue）及[独立管理后台前端](apps/admin-web/)（Vue 3 与 Ant Design Vue）。[服务端](apps/server/)使用 NestJS，按 4 个进程独立运行：

| 进程 | 启动命令与职责 | 排查入口 |
| --- | --- | --- |
| [Web](apps/server/src/main.ts) | `start` · 登录、租户与 `/ops` 运营 API、引擎代理、销售操作 | [任务派发](apps/server/src/bff/acquisition-tasks.controller.ts) · [引擎接入](deploy/engine-integration.md) |
| [管理 API](apps/server/src/admin-main.ts) | `start:admin` · 独立管理后台 `/api/admin/v1`（企业开通执行、客户目录查因、资料配额审批） | [管理后台试点](deploy/engine-integration.md#统一管理后台试点adm-012026-12-22) · [企业开通执行](deploy/enterprise-execution.md) |
| [事件 Worker](apps/server/src/worker.ts) | `start:worker` · 消费引擎事件、同步退订、回传跟进结果、规划巡检与留存清理 | [事件消费](apps/server/src/service/event-consumer.service.ts) · [后台作业](docs/engineering/worker-operations.md) |
| [渠道 Worker](apps/server/src/channel-worker.ts) | `start:channel-worker` · 社媒发布、聊天投递、回调和恢复 | [渠道范围](docs/product/channel-hub-integration.md) · [渠道运行手册](docs/engineering/channel-worker.md) |

**采纳后看不到记录**时，用同一工作空间和事件编号核对事件入箱、[跟进记录](apps/server/src/followup/)和成员可见范围。主站可访问时，后台进程仍可能未启用。**发送结果不明**时，先查[邮件队列](docs/technical/outreach-email-queue-redesign.md)或渠道回执，避免重复发送。

[shared](packages/shared/) 维护业务词表和状态，[engine-client](packages/engine-client/) 固定引擎合同，[ops-pg](packages/ops-pg/) 管理运营域访问。[Vben](packages/vben/VENDOR.md) 是第三方框架。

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

[引擎合同](packages/engine-client/README.md)固定在已确认的版本。日常校验离线运行，仅在升级时连接指定引擎。

## 服务器部署

Global 宿主使用 systemd。执行前读工作区 RUNBOOK 的 SaaS 章节、[共享 PostgreSQL](deploy/shared-postgres.md) 和[引擎接入](deploy/engine-integration.md)，不要在受管宿主照搬独立机启动命令。

### 发布包构建提示

`git archive` 不包含被忽略的前端配置。按[前端发布与回退](docs/engineering/frontend-release-rollback.md)准备发布目录，核对构建产物的 API 地址为 `/api`，确认会话接口返回业务响应而非前端入口 HTML。分别记录前端、服务端和各 Worker 的版本与回退目标。
