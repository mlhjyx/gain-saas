# gain-saas 文档索引

本页列出 `gain-saas` 仓内全部现行文档（不含第三方框架 `packages/vben/**` 与 `apps/web/CHANGELOG.md`）。

## 仓级入口与开发

| 文档 | 用途 |
| --- | --- |
| [README.md](../README.md) | 面向开发者的仓库简介、本地启动步骤、检查命令与发布包构建提示 |
| [AGENTS.md](../AGENTS.md) | 现行仓内工程规则、目录地图、实测检查命令与不能破坏的约束 |
| [CLAUDE.md](../CLAUDE.md) | Claude Code 启动入口，指向工作区规则、仓内 `AGENTS.md` 与本索引 |
| [.github/pull_request_template.md](../.github/pull_request_template.md) | PR 三节中文正文模板 |
| [文档目录与维护规则](documentation-rules.md) | 文档放置、归属、更新和清理 |
| [模块产品总设计模板](shared/templates/product.md) | 职责、流程、外部协作和验收标准 |
| [apps/web/PRODUCT.md](../apps/web/PRODUCT.md) | 现役 Web 产品定位、角色权限、信息架构与品牌文案约束 |

## 引擎对接与合同

| 文档 | 用途 |
| --- | --- |
| [deploy/engine-integration.md](../deploy/engine-integration.md) | 引擎 JWT 验签、JWKS TLS、角色 scope 映射、Temporal 机器身份、事件消费与发布包构建前置 |
| [packages/engine-client/README.md](../packages/engine-client/README.md) | 引擎 OpenAPI 离线 pin 校验、`schema.d.ts` 生成、`used-operations.json` 维护与合同升级步骤 |

## 公开接口

| 文档 | 用途 |
| --- | --- |
| [docs/api/cooperation-intents.md](api/cooperation-intents.md) | 官网合作意向公开接口的请求字段、CORS、限流、XSS 清洗规则与运营台接口 |
| [整空间物理清理](engineering/workspace-purge.md) | 停用冷却期、临时审批、回执和失败重试 |

## 前端发布与界面规范

| 文档 | 用途 |
| --- | --- |
| [docs/engineering/frontend-release-rollback.md](engineering/frontend-release-rollback.md) | 本地预览、发布包 `.env*` 准备、页面级回退步骤与历史深链重定向 |
| [docs/engineering/ui-design-guidelines.md](engineering/ui-design-guidelines.md) | 运营台与业务流程界面准则及 UX-01 至 UX-16 执行要求 |
| [docs/engineering/ui-design-system.md](engineering/ui-design-system.md) | Ant Design Vue 4 企业级组件封装、令牌、布局断点与核心业务页展示契约 |

## 采购与跟进

- [采购项目、来源和接手](product/purchase-projects.md)记录一条线索多笔采购、历史切换、按空间回退、站点接入和产品证据核对。

## 外联设施运维

- [跟进空间分类与历史标注](engineering/followup-workspace-class.md)
- [后台作业、交付和动作回执排查](engineering/worker-operations.md)

| 文档 | 用途 |
| --- | --- |
| [docs/technical/email-domain-provisioning-checklist.md](technical/email-domain-provisioning-checklist.md) | 客户自有发信域 DNS 记录与自检、暖场阶梯、BYO 信箱接入与上线检查清单 |
| [邮件触达单封创建与双入口整合需求变更](product/outreach-email-queue-redesign.md) | 单封直接建稿、可视化待发送列表勾选发送、已确认值得跟进线索过滤与档案包打开邮箱直达需求及 AC |
| [邮件触达单封创建与双入口整合技术方案](technical/outreach-email-queue-redesign.md) | 零迁移单封容器映射、`/api/outreach/emails` 接口契约、存量多草稿拆离与前端双入口实现方案 |

## 渠道迁入

- [独立渠道进程](engineering/channel-worker.md)说明渠道库、心跳、积压、未决提交和故障恢复。

| 文档 | 用途 |
| --- | --- |
| [Channel Hub 迁入 GainOS 产品需求](product/channel-hub-integration.md) | 内容分发、客户沟通与邮件迁入范围 |
