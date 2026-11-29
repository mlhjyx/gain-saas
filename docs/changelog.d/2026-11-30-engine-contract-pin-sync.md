---
date: 2026-11-30
title: 同步已使用的引擎接口合同
---

- 起因：SaaS 已调用外联结果回传、供应商健康查询与手动刷新，固定的引擎 OpenAPI 合同尚未收录这三条接口。
- 改动：通过 `pnpm gen:engine` 将固定合同与生成类型同步到 Backend `a1d1e22b99dfe0c1dc4bb067344bafdd5c6d9b8f`（185 → 193 条路径，124 → 125 个组件 schema），更新锁文件与覆盖基线，并在覆盖测试中新增三条直连调用的独立断言（保留原有 123 条 BFF 路由覆盖断言）。
- 测试：三条新增断言在旧合同上均失败（3 failed | 6 passed）、在新合同上通过（9 passed）；`verify-pin.mjs`、`gen:types` 字节一致、离线 `oasdiff breaking` 零破坏项、`pnpm lint:terms`、`pnpm lint:date`、`pnpm --filter @gain-saas/server test`（142/142 文件，含 4 个真库 PG 套件顺序单文件复跑通过）与 `pnpm build` 全部通过；核对宿主运行版本 `e5b53e12` 与目标提交的 OpenAPI 和事件合同逐字节一致。
- 未做：真实后端/宿主联调、供应商巡检实测、真实事件投递/ACK 验证、Playwright 浏览器测试与部署。
