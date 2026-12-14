# GainOS SaaS 工作指南

在 Global 工作区先读 `/global/AGENTS.md`，包括从独立工作树或子目录启动的任务。按任务核对 `pwd`、`git rev-parse HEAD`、`git status --short --branch` 和指定基线。新分支核对 `origin/main`，固定回放保留指定提交。只在 `/global/.agy-worktrees/gain-saas/<任务>` 开发，不改根 checkout 或他人工作树。

## 1. 目录地图

| 用户遇到的问题 | 先查 | 验证终点 |
|---|---|---|
| 入口不可见、操作被拒 | [Web 角色与导航](apps/web/PRODUCT.md)、[租户服务](apps/server/src/tenant/)、[引擎身份映射](deploy/engine-integration.md) | 用实际角色核对页面、服务端权限和空间隔离，不以管理员可用推断成员可用 |
| 任务已提交却没结果 | [任务派发](apps/server/src/bff/acquisition-tasks.controller.ts)、[事件消费](apps/server/src/service/event-consumer.service.ts) | 核对原任务、引擎运行、event_inbox 与交付记录。断网或超时先查原状态，不重复派发 |
| 消息、报价或项目归错 | [采购与接手](docs/product/purchase-projects.md)、[后台回执](docs/engineering/worker-operations.md) | 验同一客户两笔采购、迟到回复、纠正和重放。纯入站以真实咨询归单，不能虚构引擎采纳 |
| 主站正常但渠道不工作 | [渠道 Worker](docs/engineering/channel-worker.md)、[渠道需求](docs/product/channel-hub-integration.md) | 分开核对 Web、事件 Worker 和渠道 Worker，确认空间能力、积压及实际交付。主站健康不证明渠道可用 |

## 2. 开发与检查

- [首页](README.md)区分受管宿主和独立开发机。Node、pnpm 取自 [package.json](package.json)。[CI](.github/workflows/ci.yml) 负责例行构建、类型、固定合同、生成类型及密钥扫描。本仓无独立 lint 脚本，不保留测试代码。按风险做必要的复现、用户路径验证和脱敏留证。
- 界面改动按[界面准则](docs/engineering/ui-design-guidelines.md)和[组件规范](docs/engineering/ui-design-system.md)实施。生产构建预览使用 `pnpm preview:web`。先核实端口、实际代理和授权数据范围，再验证页面、交互、接口、失败与刷新恢复。不要占用托管端口。
- [固定合同](packages/engine-client/README.md)允许与引擎主线不同步。离线校验用 `verify:pin`、`gen:types`。只有明确升级合同时才对已确认目标运行 `pnpm gen:engine`，按专项要求独立高风险 PR，更新锁文件。不得手改 `src/openapi.json`、`src/schema.d.ts` 或在 BFF 手写平行字段。
- 增改或停止调用同步[已用接口清单](packages/engine-client/used-operations.json)。下线先由 SaaS 移除调用和清单项、合并并上线，引擎随后才可删除并按流程标记 `breaking-api`。对事件同时验证旧负载、重复消费与状态投影。

## 3. 不能破坏的约束

- 保持建档、画像、计划、寻源、资格判断、联系人补强、人工采纳与合格线索交付畅通。记录线索、生成草稿或收到询盘不自动授予营销许可。发送前执行禁联、退订和退信检查并回写。
- 生产使用低权限非属主 `APP_DATABASE_URL`，保留租户行级隔离。运营域和租户身份分开，运营访问沿用 [ops-pg](packages/ops-pg/) 白名单。`SECURITY DEFINER` 函数固定 `SET search_path = pg_catalog, public, pg_temp`。
- [迁移](apps/server/prisma/)仅做前向兼容，设置 `lock_timeout`，新增约束先 `NOT VALID` 再单独校验。删表、删列、删角色和迁移按高风险流程。确认目标库、回退兼容和授权后才执行。
- 公开仓库保留提交、推送密钥扫描。不得读取、打印或提交密钥和令牌，样本及回执须脱敏。[第三方框架](packages/vben/VENDOR.md)不直接承载日常业务改动。

## 4. 合并与 PR

标题、三节正文、审查和合并按 `/global/AGENTS.md` §1 与 [PR 模板](.github/pull_request_template.md)。分别报告实测角色、界面、真实 API 目标及各进程的验证范围。归档构建按[发布与回退](docs/engineering/frontend-release-rollback.md)补齐忽略的前端配置并核实 API 地址。

## 5. 文档入口

从[文档索引](docs/README.md)查对应主题，按[维护说明](docs/documentation-rules.md)更新一处正文及相关入口。
