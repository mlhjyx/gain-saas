---
date: 2026-11-30
title: 补齐运营对账成本毛利与未知金额跨库回归测试
---

- 起因：CI/CD 工程重构 PR 6c 要求对已获批断言 A05（未知金额置空与「待核对」）和 A06（确认零成本 `"0"`、正负毛利、固定时间窗与读取前后只读守恒）补齐跨库真实角色、真实 NestJS HTTP 与真实运营台浏览器的端到端回归，同时避免增加常规 PR 必需检查耗时。
- 改动：新增 `scripts/ci/finance-crossdb/`（`assertions.mjs`、`assertions.test.mjs`、`harness.mjs`、`README.md`）与独立手工工作流 `.github/workflows/finance-crossdb.yml`，在一次性固定摘要 `pgvector` 实例（经 `0600` 临时 `--env-file` 注入一次性初始密码并对失败日志与工件脱敏）中隔离创建 SaaS 与 Backend 数据库并执行两仓真实 Prisma 迁移，配置 `gain_saas_app`、`ci_ops_cost_reader`、`ci_ops_denied_reader`、`ci_ops_missing_rel_reader` 与 Backend 原生 `app_user` 等受限角色，通过本地合成证书 HTTPS 回环代理启动生产模式 NestJS 服务与真实 Chromium 运营台页面（无 `page.route` mock），逐项校验 `A05-01`–`A05-06`（含仅引擎侧未知成本空间的独立单查与全量污染，以及缺权限/缺关系/`app_user` 下全部 6 个钱包空间的 HTTP 与浏览器逐行「待核对」）与 `A06-01`–`A06-06` 的 SQL、HTTP、DOM 展示及读取前后 `wallet_account`、`wallet_ledger`、`usage_ledger`、`outbox_event`（`DiscoveryRunCompleted` 原文摘要）的 SHA-256 守恒。
- 测试：本地经 `heavy.sh` 全局两槽信号量运行 `node --test scripts/ci/finance-crossdb/assertions.test.mjs`（5/5，含 Docker 启动失败公开占位符脱敏测试）、完整跨库回归 `harness.mjs`（12/12 断言通过）与四组临时副本改坏产品代码转红反证，并通过 `ci_integrity.py`、`check-action-pins.mjs`、`pnpm lint:terms`、`pnpm lint:date` 及托管 Actions 实测。
- 未做：不修改任何产品业务实现、不新增 `main` 必需检查或修改 ruleset（`X=必要` 路由归 PR 6f，每日巡检归 PR 6e）；`GG-27.1–27.3`（逐次可见范围、全覆盖确认条件与迟到费用修订展示）按要求仅登记不实现。
