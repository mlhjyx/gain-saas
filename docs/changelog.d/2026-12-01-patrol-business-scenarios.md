---
date: 2026-12-01
title: 双 main 每日巡检接入 6b 与 6c 业务断言回归
---

- 起因：双 main 每日巡检（`dual-main-patrol.yml`）此前仅执行 6a 基础诊断，A01–A14 业务断言通过数为 0/14（6 blocked、8 not_run）。需要将已合入 main 的 6b（A01–A04、A07、A14）与 6c（A05–A06）回归接入每日巡检，在每次巡检中按本次解析的两仓 main SHA 实跑并留存可核验的执行证据。
- 改动：更新 `scripts/ci/real-stack/scenarios.json` 将 A01–A07、A14 改为 `runnable` 并标注来源与用例编号（A08–A13 维持 `blocked` 及原原因）；新增 `scripts/ci/real-stack/evidence.mjs` 与场景驱动 `scripts/ci/real-stack/scenarios/outreach-identity.sh`、`finance-crossdb.sh`，复用巡检已构建的 SaaS 产物、固定 Prisma 引擎、已拉取的 `pgvector` 镜像与本次解析的 Backend main 源码执行 6b 与 6c 回归；调整 `stack.sh` 依次执行全部 `runnable` 驱动并汇总失败；扩展 `patrol.mjs` 与 `verify-patrol.mjs` 在回执生成与单次校验阶段均核验 `runnable` 编号的执行证据文件内容（不放宽来源、时效与 `superseded` 校验）；同步 `dual-main-patrol.yml`（补齐固定 SHA 的 Node 22 与 Playwright 浏览器缓存，遵守 45 分钟预算与 `contents: read` 只读权限）、`patrol.test.mjs` 与 `docs/engineering/dual-main-patrol.md`。
- 测试：本地通过 `patrol.test.mjs`（全部通过、单编号失败、证据缺失、6c harness 失败、6b 外层完整性失败、来源/时效/`superseded` 校验）、`probe.test.mjs`、语法检查（`bash -n`）、`actionlint`（如可用）、`ci_integrity.py`（0 阻断）、`check-action-pins.mjs`、`pnpm lint:terms`、`pnpm lint:date` 与 `gitleaks`，并在托管 runner 完成含 6b/6c 的完整双 main 巡检实测。
- 未做：不修改 `ci.yml`、不新增必需检查、不调整 ruleset；A08–A13 仍待双仓 v3 真栈配对采用后再接入。
