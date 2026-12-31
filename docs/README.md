# GainOS SaaS 文档索引

按用户当前卡住的步骤查找。先确定工作空间、角色、来源与运行进程，再解读页面或回执。产品需求描述目标，技术方案说明实现路径，实际可用范围还需核对发布与配置。

## 仓级入口与开发

- 初次进入查 [仓库首页](../README.md)、[SaaS 工作指南](../AGENTS.md)、[Claude 入口](../CLAUDE.md) 和 [PR 模板](../.github/pull_request_template.md)。
- 使用 AI 开发、研究或反手搓查 [SaaS AI 开发工作流](engineering/ai-workflow.md) 和 [模块验证地图](verification-map.md)。
- 理解产品与角色查 [Web 产品说明](../apps/web/PRODUCT.md)。维护文档查 [归属与清理规则](documentation-rules.md) 和 [模块设计模板](shared/templates/product.md)。

## 引擎对接与合同

| 问题 | 入口 |
|---|---|
| 令牌、角色、任务或事件为什么没有对上？ | [身份、工作流与事件对接](../deploy/engine-integration.md) |
| 企业开通、管理权执行、员工任职、采购交接与持续授权怎样实施？ | [企业开通与管理权执行](../deploy/enterprise-execution.md) |
| 应该改接口，还是重新生成客户端？ | [固定合同、生成类型和调用清单](../packages/engine-client/README.md) |
| 应用数据库与独立渠道库怎样配置？ | [共享 PostgreSQL 部署说明](../deploy/shared-postgres.md) |

## 公开接口

- [官网合作意向](api/cooperation-intents.md)涵盖字段、跨域、限流和运营端处理。业务询盘的归属另见下方采购与跟进。

## 前端发布与界面规范

- 改页面前读 [界面准则](engineering/ui-design-guidelines.md) 和 [组件与布局](engineering/ui-design-system.md)。
- 新建和重构业务页面时按 [业务页面 UI 与交互规范](engineering/ui-page-patterns.md) 选择布局、组合控件、设计反馈并验收。
- 预览登录失败、页面走错 API 或需回退时查 [前端发布与回退](engineering/frontend-release-rollback.md)。核对静态产物和服务端各自版本。

## 采购与跟进

| 用户任务 | 入口 |
|---|---|
| 认领询盘、关联来源、分单或纠错 | [采购项目与销售接手](product/purchase-projects.md) |
| 区分真实与测试活动 | [跟进空间分类和历史标注](engineering/followup-workspace-class.md) |
| 从客户档案创建邮件草稿 | [单封邮件需求](product/outreach-email-queue-redesign.md) · [队列与接口实现](technical/outreach-email-queue-redesign.md) |
| 正式手工回复客户邮件（默认关闭）与邮件/WhatsApp 多语言 AI 辅助（隔离桩，默认关闭） | [沟通需求](product/ai-multilingual-communication.md) · [技术方案](technical/ai-multilingual-communication.md) |

## 外联设施运维

- 开通发信域和信箱查 [DNS、暖场与自检](technical/email-domain-provisioning-checklist.md)。
- 查交付、执行状态和动作回执，先读 [后台作业排查](engineering/worker-operations.md)。操作结果未知时先对账，避免重复发送。
- 跨库错时恢复与维护冻结查 [错时恢复的隔离核对规程](engineering/recovery-hold.md)。
- [整空间物理清理](engineering/workspace-purge.md)仅用于具有相应授权的运维任务，确认冷却期、审批、范围、企业身份拦截与回执。

## 渠道迁入

- [共享收件箱与 WhatsApp 销售跟进](product/whatsapp-sales-inbox.md)说明五个优先解决的问题、三档实施计划、模块联动和验收场景。
- [渠道产品范围](product/channel-hub-integration.md)说明内容发布、客户沟通与邮件各自职责。
- [内容分发需求清单](product/content-distribution-requirements.md)记录成员发帖、删帖撤回、按平台单独配置这第一批需求，以及暂时挂起的分发需求。
- [Upload-Post 四平台发布设置与接口参考](technical/upload-post-platform-settings.md)列出 Facebook、Instagram、TikTok、X 能设置的项目、对应字段和本项目用了哪些。
- [独立渠道 Worker](engineering/channel-worker.md)说明专库、心跳、积压、未决投递与恢复。主站可用不能证明渠道已开通。

索引覆盖项目维护的现行 Markdown 专题。第三方框架和 Web 历史变更记录单独管理。
