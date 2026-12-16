# GainOS SaaS 工作指南

在 Global 宿主先按 `/global/AGENTS.md` 选择工作树、核对基线和授权。独立开发见[首页](README.md)。按[文档索引](docs/README.md)查专题，按[维护说明](docs/documentation-rules.md)更新原文。

## 1. 目录地图

- 入口或权限异常，按[实际角色](apps/web/PRODUCT.md)核对[服务端权限](apps/server/src/tenant/)、空间隔离和[引擎身份映射](deploy/engine-integration.md)。
- 任务没结果，从[派发](apps/server/src/bff/acquisition-tasks.controller.ts)追到引擎运行、[事件消费](apps/server/src/service/event-consumer.service.ts)和交付。重试前核实原任务，验证旧负载、重复消费及最终状态。
- [采购归属](docs/product/purchase-projects.md)要覆盖同一客户多笔采购、迟到回复、纠正与重放。纯入站按真实咨询归单，不虚构引擎采纳。
- 按影响分别核实 Web、[事件 Worker](docs/engineering/worker-operations.md) 和[渠道 Worker](docs/engineering/channel-worker.md) 的配置、积压与实际交付。

## 2. 开发与检查

- 按 [package.json](package.json) 选择 Node、pnpm 和脚本。复用[界面准则](docs/engineering/ui-design-guidelines.md)和[组件](docs/engineering/ui-design-system.md)，日常业务不改[第三方框架](packages/vben/VENDOR.md)。用 `pnpm preview:web` 前核对端口、实际代理和数据授权，避开托管端口，验证相关角色、异常与刷新恢复。
- [引擎合同](packages/engine-client/README.md)可落后于主线。离线在 `@gain-saas/engine-client` 包运行 `verify:pin` 和 `gen:types`。仅升级时对确认的版本运行 `pnpm gen:engine`，更新锁文件并独立走高风险 PR。禁止手改生成物或在 BFF 重写合同字段。
- 增改或停用接口，同一 PR 更新[调用清单](packages/engine-client/used-operations.json)。下线须先移除 SaaS 调用并合并上线，再由引擎移除。

## 3. 不能破坏的约束

- 线索、草稿和询盘不自动授予营销许可。发前检查禁联、退订和退信，核对回写。
- 生产主库和独立渠道库使用各自的低权限非属主账号。保留主库租户行级隔离。运营身份独立，仅通过 [ops-pg](packages/ops-pg/) 白名单访问。`SECURITY DEFINER` 固定 `SET search_path = pg_catalog, public, pg_temp`。
- [主库](apps/server/prisma/)与[渠道库](apps/server/src/channels/persistence/channel-migrations.ts)迁移均按高风险处理，核对授权、目标库、旧版兼容及 `lock_timeout`。存量表新增外键或 CHECK 先 `NOT VALID`，后续独立事务校验。

## 4. 合并与 PR

按 [PR 模板](.github/pull_request_template.md) 说明实测角色、页面、API 目标和相关进程。归档构建按[发布与回退](docs/engineering/frontend-release-rollback.md)补齐忽略的前端配置并核对 API 地址。
