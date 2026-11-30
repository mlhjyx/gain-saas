---
date: 2026-12-01
title: 双 main 每日巡检接入 6b 与 6c 业务断言回归
---

- 起因：双 main 每日巡检（`dual-main-patrol.yml`）此前仅执行 6a 基础诊断，A01–A14 业务断言通过数为 0/14（6 blocked、8 not_run）。需要将已合入 main 的 6b（A01–A04、A07、A14）与 6c（A05–A06）回归接入每日巡检，在每次巡检中按本次解析的两仓 main SHA 实跑并留存可核验的执行证据。
- 改动：更新 `scripts/ci/real-stack/scenarios.json` 将 A01–A07、A14 改为 `runnable`（归入 `business-scenarios` 阶段）并标注来源与用例编号（A08–A13 维持 `blocked` 及原原因）；新增 `scripts/ci/real-stack/evidence.mjs` 与场景驱动 `scripts/ci/real-stack/scenarios/outreach-identity.sh`、`finance-crossdb.sh`，复用巡检已构建的 SaaS 产物、固定 Prisma 引擎、已拉取的 `pgvector` 镜像与本次解析的 Backend main 源码执行 6b 与 6c 回归，并在两套证据回执中写入本轮 `patrolBinding`（`runId`/`attempt`/`startedAt`/`executedAt`/双仓 SHA 与 tree/6c 迁移基线 SHA/跨文件摘要）与 `checks.jsonl` 文件摘要，且容器盘点失败一律记 `inventory_failed` 并令场景非零退出；在 `dual-main-patrol.yml` 中仅新增 `Setup Node 22`、`Cache Playwright browsers` 与 `Run business patrol scenarios` 步骤，保留全部已有步骤原样不变；扩展 `launcher.sh`、`stack.sh`、`patrol.mjs`、`verify-patrol.mjs`、`patrol.test.mjs` 与 `docs/engineering/dual-main-patrol.md`，强化 `runnable` 编号内容与跨轮绑定核验。
- 测试：本地通过 `patrol.test.mjs`（11/11，含全部通过、B1 旧 284 项迁移 6c 证据单换/整换与 6b 跨轮替换反例、M1 假 `docker` 退出 125 盘点失败反例、单编号失败/跳过/遗漏、证据缺失与伪造、6c harness 失败、6b 外层完整性失败、来源/时效/`superseded` 校验）、`probe.test.mjs`、语法检查（`bash -n`）、`origin/main` 与 PR #313 版 `ci_integrity.py`（均为 0 阻断）、`check-action-pins.mjs`、`pnpm lint:terms`、`pnpm lint:date` 与 `gitleaks`，并在托管 runner 完成含 6b/6c 绑定证据的完整双 main 巡检实测。
- 未做：不修改 `ci.yml`、不新增必需检查、不调整 ruleset；A08–A13 仍待双仓 v3 真栈配对采用后再接入。
