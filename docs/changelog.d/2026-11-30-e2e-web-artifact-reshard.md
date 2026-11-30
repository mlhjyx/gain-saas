---
date: 2026-11-30
title: 复用单次 Web 构建产物并按实测时长重排浏览器四分片
---

- 起因：浏览器测试 4 个分片各自重复构建 `@gain-saas/shared` 与 `@vben/web-antd`，且四个大型多组合 spec 在单分片串行堆叠（第 2 片 303 例耗时 569–712s、第 3 片仅 49 例耗时 131–189s），开启全局失败 trace 时第 2 片超出 15 分钟上限。
- 改动：新增 `e2e-build` 单次构建 `packages/shared/dist` 与 `apps/web/dist` 并附逐文件 SHA-256 及构建变量清单传给 4 个分片校验解压；启用四个独立 mock 多组合 spec 的用例组并行并按实测权重 `27:26:25:22` 均衡四片；增强 `verify-playwright-count.mjs` 与 `e2e-gate.mjs` 校验产物回执、实跑清单及四片并集等价，并在托管 CI 对比评估全局 `trace: 'retain-on-failure'`。
- 测试：全量 714 条用例（713 条实跑 + 1 条真栈冒烟）改动前后逐项比对相等；治理单测、拓扑检查、产物篡改反例、分片并集单测与托管 CI 四分片验证通过。
- 未做：不删减或放宽任何断言与用例，不调高 15 分钟作业超时，不修改 `ci_integrity.py` 策略及仓库 ruleset。
