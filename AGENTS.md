# AGENTS.md — gain-saas 工程执行规则

本文件保留跨会话的现行工程规则。文档导航见 [docs/README.md](docs/README.md)，界面规范见 [docs/engineering/ui-design-guidelines.md](docs/engineering/ui-design-guidelines.md) 与 [docs/engineering/ui-design-system.md](docs/engineering/ui-design-system.md)。

## 1. 权威顺序

发生冲突时按以下顺序取真：

1. 源码、数据库迁移、OpenAPI 固定合同与 CI 检查；
2. 仓内现行说明书（[docs/README.md](docs/README.md) 所列文档）；
3. 历史聊天、旧分支、旧 worktree、记忆。

接手或评估状态前，直接对 Git、PR 和运行服务做实时检查。

## 2. 仓边界

- 本仓负责用户身份、工作空间与成员、租户 Web、Campaign / QGO / SAO / Opportunity / Outcome、受控外联、平台运营台，以及客户 Temporal 机器令牌与 JWKS 签发；对接说明见 [引擎对接](deploy/engine-integration.md)。
- 获客引擎（`global/backend`）负责公司/买家数据、发现、身份解析、证据、联系人、资格判断与不可变 `LeadQualifiedPackage`。本仓不创建这些主状态，只经 BFF 透传租户请求并消费引擎事件。
- 与引擎的唯一代码合同是 `packages/engine-client`（固定 OpenAPI 合同与生成类型）。BFF 禁止手写与引擎平行的字段定义；合同升级流程见 [packages/engine-client/README.md](packages/engine-client/README.md)。

## 3. 工作区与运行

- 先读 `/global/AGENTS.md`，核对两仓 `main` 基线。在 `/global/.agy-worktrees/gain-saas/<topic>` 建独立工作树开发；根 checkout 只跟 `main`，构建产物由部署流程管理。
- systemd 托管 SaaS Web、事件 Worker 与 JWKS TLS 端点；端口与运维操作以工作区 RUNBOOK 为准。调试进程使用独立端口，保留其他 worktree 与受管进程。
- 数据库迁移随 PR 前向 Additive，设 `lock_timeout`；新约束先 `NOT VALID` 再单独校验。`SECURITY DEFINER` 函数保持 `SET search_path = pg_catalog, public, pg_temp`（末尾 `pg_temp` 不可删）。密钥只走环境变量或受管存储，不入仓。

## 4. 开发、验证与 PR

- PR 直接基于 `main`，按可独立审查、可独立回滚的逻辑变更组织；正文使用本仓[三节模板](.github/pull_request_template.md)（`## 改了什么`、`## 怎么验证的`、`## 风险与没做的`），标题用 Conventional Commits + 中文业务摘要。
- 提交前按改动范围跑本地校验：`pnpm --filter @gain-saas/server db:generate`、`pnpm build`、`pnpm typecheck` 与 `node packages/engine-client/scripts/verify-pin.mjs`。CI 负责构建、类型检查、引擎固定合同校验与密钥扫描。
- 常规 PR 由作者自查 diff、必需检查全绿后按合并授权合并；涉及登录与权限、资金与计费、数据删除或迁移、数据库迁移、CI/门禁/发布、安全的高风险 PR，须由不同模型做 1 轮独立审查并留确认评论。
- **不手改生成物**：`packages/engine-client/src/openapi.json` 与 `schema.d.ts` 只能由 `pnpm gen:engine` 生成后提交；跨仓合同升级单独开 PR。
- `packages/vben` 为引入的第三方框架，常规业务改动不直接修改。

## 5. 界面与预览

- 登录后业务页面遵循 [界面设计准则](docs/engineering/ui-design-guidelines.md) 与 [界面设计系统](docs/engineering/ui-design-system.md)，保留表单校验、权限控制、错误与空状态。
- 界面改动在独立工作树按 [前端发布与回退](docs/engineering/frontend-release-rollback.md) 预览并核对受影响的页面、交互、接口联动与异常状态，结果写入 PR 说明。
