---
date: 2026-11-30
title: 同步 main 合并保护规则声明并补充无绕过紧急处理流程
---

- 起因：产品负责人批准 O-A/O-B 后，2026-11-30 已将 `gain-saas` `main` ruleset（`27093506` `protect-main`）切换为强制三项必需检查（新增 `e2e`）并全部绑定 GitHub Actions（`15368`）、开启 strict 同步且移除管理员常设绕过；仓内文档仍记录仅强制两项的旧状态，且缺少去掉常设绕过后的紧急处理流程。
- 改动：
  - 更新 `docs/status/current.md` 的「CI 状态」行与核验说明，同步 `27093506` 切换后的三项必需检查、strict、仅 squash、无 bypass、Dependabot PR #281 `BEHIND` 真实证据及旧演练 ruleset `27039581` 现状。
  - 在 `docs/documentation-rules.md` 新增「main 合并保护与紧急处理流程」一节，记录切换前后对照、读回时间与证据位置、真实 PR 证据以及去掉常设 bypass 后的紧急处理流程（与 Backend `docs/backend/ci-merge-automation.md` 保持一致并注明 Agent 不得自行修改 ruleset），并同步更新 `docs/README.md` 入口说明。
- 测试：`pnpm lint:terms`、`pnpm lint:date`、`gitleaks` 及人工核对相对链接与锚点均通过。
- 未做：不改任何 `.github/workflows/`、CI 脚本、产品代码或 GitHub 远端 ruleset 配置；旧演练 ruleset `27039581` 保持原状未处理。
