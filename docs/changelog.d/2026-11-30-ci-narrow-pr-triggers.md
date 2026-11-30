---
date: 2026-11-30
title: 改 PR 标题正文或切换草稿不再整套重跑浏览器测试
---

- 起因：CI 监听 `edited`、`ready_for_review`、`converted_to_draft`，GitHub 无法只在 base 变更时触发 `edited`。#284、#285 实测每次改标题正文或切换草稿都会整套重跑四个浏览器分片并取消在跑的运行，草稿状态也不影响任何判定。
- 改动：`pull_request` 只监听 `opened`、`reopened`、`synchronize`、`labeled`、`unlabeled`，与 global-backend #1184 一致；改 base 后须确认出现按新 base 运行的 CI，必要时推新提交。完整性测试改为断言不监听这三类活动。
- 测试：`scripts/ci_integrity_test.py`、`scripts/classify-ci.test.mjs`、`scripts/e2e-gate.test.mjs` 通过。收窄触发会被 base 门禁判为 `workflow changed event triggers`，本 PR 按 O-C 由负责人签发回执后放行。
- 未做：调整其他工作流或门禁规则。
