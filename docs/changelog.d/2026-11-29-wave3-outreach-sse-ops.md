---
date: 2026-11-29
title: 波次 3 外联高并发池、单连接 SSE 与运营台补齐
---

- 起因：外联 IMAP/SMTP Worker 串行扫箱与会话级锁在 PgBouncer 事务池与多租户并发场景下易互相拖垮；前端 8 路独立 `setInterval` 轮询切后台不暂停且放大空轮询压力；运营台尚缺 `ops-agents`、`metrics/billing-reconciliation` 与 `evaluation/*` 三块已建成能力的接线。
- 改动：外联 Worker 升级为短事务 `FOR UPDATE SKIP LOCKED` 租约（零会话 advisory lock）、默认 20 有界并发池、单箱 15 秒硬超时与指数退避；新增受 `TenantGuard` 保护的工作空间隔离 SSE 端点 `/api/v1/events/stream`（含连接上限与断开清理），前端统一收敛至单共享 SSE 总线与 Page Visibility API 后台暂停/前台同步；运营台补齐智能体控制、人民币（¥）三账费用对账与质量评估（金标集/标注/Top-K 精确率/Chapman 覆盖估计）面板。
- 测试：完成 shared（68/68）、web（80/80）、server 全部单测与 PG16 RLS 隔离/非超管迁移对等回归（`rls-isolation.pg.test.ts` 5/5、`app-module-di.spec.ts` 4/4）、类型检查、全量构建、术语/日期/契约校验、gitleaks 扫描及独立端口 Playwright E2E（含深色模式 axe-core 对比度门禁）。
- 未做：尚未推送/部署至宿主机线上运行环境，真实多租户生产流量与线上引擎联调待合并后在发布阶段验证。
