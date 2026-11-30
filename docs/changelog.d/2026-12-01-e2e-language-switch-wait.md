---
date: 2026-12-01
title: 英文工作台用例等待语言包就绪后再登录
---

- 起因：SaaS main 在 #293 合入后的 `e2e (3/4)` 中 `release-prerequisites.spec.ts:132` 偶发失败（近 72 小时 143 次执行失败 1 次）。根因：切换英文后未等语言包就绪即登录，语言包晚到触发工作台重挂载，刚展开的「工作区动态」被收起，`Today` 标题不可见（分析见 CI/CD 专项报告 saas-main-flake-release-prereq.md）。
- 改动：点击 `Switch to English` 后等待 `html[lang="en-US"]`（语言包加载完成后才设置）；展开「工作区动态」后断言 `open` 属性。原有断言全部保留。
- 测试：托管四片全量运行。
- 未做：`onboarding-market-optional.spec.ts` 与 `market-candidates-fixtures.ts` 中切英文后的固定等待 250ms 未改为状态等待，另行跟进。
