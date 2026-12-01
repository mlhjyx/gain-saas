---
date: 2026-12-01
title: 重跑审批把平台超时（报为取消）的分片计为失败
---

- 起因：CI-P9 Gemini 终审 NEW-P1-3：GitHub 对超过 `timeout-minutes` 的作业只报 `cancelled`，`scripts/e2e-gate.mjs` 的历史回读把它当作无失败，同 head 重跑转绿时无需 `ci-test-rerun-approved`。
- 改动：已取消作业中已开始的非准备步骤被中断时读取该作业检查运行注释，含超时注释计为测试失败，手动或并发取消不计，注释缺失即拒绝；`docs/documentation-rules.md` 同步说明。
- 测试：`scripts/e2e-gate.test.mjs` 新增用例（P8 演练真实超时注释、真实并发取消注释、缺注释），旧代码在该场景无标签放行；既有 #281、#285 回放补入其真实取消注释。
- 未做：仓库若改为私有需为汇聚作业补 `checks: read`；普通测试重跑审批已退役，超时注释识别现用于合同检查。
