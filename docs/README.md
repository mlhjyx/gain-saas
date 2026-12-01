# gain-saas 文档目录

本页列出 `gain-saas` 仓内保留的现行说明书与工程规范。

## 仓内说明书

| 主题 | 文档 | 说明 |
| --- | --- | --- |
| 仓库概览与本地运行 | [README.md](../README.md) | 仓结构、独立开发环境启动与常用命令 |
| 工程执行规则 | [AGENTS.md](../AGENTS.md) | 仓边界、工作区约定、开发与 PR 规则 |
| 现役 Web 产品说明 | [apps/web/PRODUCT.md](../apps/web/PRODUCT.md) | 现役 Vue 3 / Vben 5 / Ant Design Vue 角色、导航与功能边界 |
| 引擎对接与部署 | [deploy/engine-integration.md](../deploy/engine-integration.md) | 身份、预算模式、平台授权模式（R4 / `internal_db`）与事件对接 |
| 引擎 OpenAPI 固定合同 | [packages/engine-client/README.md](../packages/engine-client/README.md) | 离线 pin 校验、`schema.d.ts` 生成与合同升级步骤 |

## `docs/api/` — 公开接口说明

| 文档 | 说明 |
| --- | --- |
| [api/cooperation-intents.md](api/cooperation-intents.md) | 官网合作意向公开端点：字段、CORS、限流、XSS 校验与运营台查询接口 |

## `docs/engineering/` — 前端发布与界面规范

| 文档 | 说明 |
| --- | --- |
| [engineering/frontend-release-rollback.md](engineering/frontend-release-rollback.md) | 本机预览、发布形态、页面级回退与历史深链重定向 |
| [engineering/ui-design-guidelines.md](engineering/ui-design-guidelines.md) | 运营台与业务流程界面准则及 UX-01 至 UX-16 执行要求 |
| [engineering/ui-design-system.md](engineering/ui-design-system.md) | Ant Design Vue 企业级组件、token、布局、反馈与判定展示契约 |

## `docs/technical/` — 核心子系统与运行配置

| 文档 | 说明 |
| --- | --- |
| [technical/credits-wallet.md](technical/credits-wallet.md) | 预付积分钱包账本、预占、结算与开关说明 |
| [technical/email-domain-provisioning-checklist.md](technical/email-domain-provisioning-checklist.md) | 客户自有发信域 DNS 记录、暖场阶梯与信箱开通清单 |
| [technical/r4-revocation-autotrigger.md](technical/r4-revocation-autotrigger.md) | R4 平台撤销自动触发模块的数据模型、配置与运营操作 |
| [technical/workspace-budget-quota.md](technical/workspace-budget-quota.md) | 工作空间累计预算配额与旧额度提醒开关说明 |
