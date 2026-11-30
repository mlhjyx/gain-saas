---
date: 2026-12-01
title: 双 main 每日巡检接入 6b 与 6c 业务断言回归
---

- 起因：双 main 每日巡检（`dual-main-patrol.yml`）此前仅执行 6a 基础诊断，A01–A14 业务断言通过数为 0/14（6 blocked、8 not_run）。需要将已合入 main 的 6b（A01–A04、A07、A14）与 6c（A05–A06）回归接入每日巡检，在每次巡检中按本次解析的两仓 main SHA 实跑并留存可核验的执行证据。
- 改动：更新 `scripts/ci/real-stack/scenarios.json` 将 A01–A07、A14 改为 `runnable`（归入 `business-scenarios` 阶段）并标注来源与用例编号（A08–A13 维持 `blocked` 及原原因）；新增 `scripts/ci/real-stack/evidence.mjs` 与场景驱动 `scripts/ci/real-stack/scenarios/outreach-identity.sh`、`finance-crossdb.sh`，复用巡检已构建的 SaaS 产物、固定 Prisma 引擎、已拉取的 `pgvector` 镜像与本次解析的 Backend main 源码执行 6b 与 6c 回归；在 `inputs.json` 记录两仓固定树期望 Prisma 迁移数并在两套业务回执写入本轮 `patrolBinding`（`runId`/`attempt`/`startedAt`/`executedAt`/双仓 SHA 与 tree/6c 迁移基线 SHA/跨文件摘要）与 `checks.jsonl` 文件摘要；容器清理盘点在单次 `docker ps -a` 中以在跑 6a 容器标签作正对照哨兵，盘点非零、返回空输出、缺少哨兵或有残留一律记失败；在 `dual-main-patrol.yml` 中仅新增 `Setup Node 22`、`Cache Playwright browsers` 与 `Run business patrol scenarios` 步骤，保留全部已有步骤原样不变；扩展 `launcher.sh`、`stack.sh`、`patrol.mjs`、`verify-patrol.mjs`、`patrol.test.mjs` 与 `docs/engineering/dual-main-patrol.md`，在生成端与消费端同时核验 6c 迁移数、`checks.jsonl` 与 `receipt.json.checks` 逐条一致，并强制消费端校验 A08–A13 为 `blocked`。
- 测试：本地通过 `patrol.test.mjs`（14/14，覆盖全部通过、P1-1 6c 迁移数不符与 GitHub 树计数、P2-1 `checks.jsonl` 与内嵌记录不一致、P1-2 A08–A13 非 `blocked` 篡改、B1 旧 284 项迁移 6c 证据单换/整换与 6b 跨轮替换、M1 假 `docker` 退出 125 / 退出 0 空输出 / 缺哨兵 / 哨兵正对照 / 残留容器、单编号失败/跳过/遗漏、证据缺失与伪造、6c harness 失败、6b 外层完整性失败、来源/时效/`superseded` 校验）、`probe.test.mjs`、`classify-ci.test.mjs`、`e2e-gate.test.mjs`、`ci_integrity.py`（`a80f2cdd` 版 0 阻断、0 advisory）、`ci_integrity_test.py`（15/15）、`test_contract_approval.py`（4/4）、`check-action-pins.mjs`、`lint:terms`、`lint:date` 与 `gitleaks`，并在托管 runner 完成含 6b/6c 绑定证据与哨兵清理的完整双 main 巡检实测。
- 未做：不修改 `ci.yml`、不新增必需检查、不调整 ruleset；A08–A13 仍待双仓 v3 真栈配对采用后再接入。
