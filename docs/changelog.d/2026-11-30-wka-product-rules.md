---
date: 2026-11-30
title: 雷达图缺失评分显示未评分并落实无障碍与语言切换规则
---

- 起因：产品负责人 2026-11-30 确认三条界面规则：全站无障碍统一以 WCAG 2.2 AA 为准（新建与改动页按 2.2 AA 验收，存量未改页沿用现有门禁）；雷达图缺失评分改为空缺并标「未评分」、不计入均值；语言切换零刷新且保留表单草稿。
- 改动：更新 [PRODUCT.md](../../apps/web/PRODUCT.md#accessibility--inclusion)、[界面设计准则](../engineering/ui-design-guidelines.md#ux-13)（UX-13 与 §3.1 图表条款）和 [界面设计系统](../engineering/ui-design-system.md#11-判定结果c1c5的展示契约2026-11-23)；改造 `GsRadar` 与 `leads/detail.vue`（缺失维度不画在零点、缺失轴虚线加外圈空缺标记并标「未评分」、跨缺失轴用虚线桥接、有效维度不足 3 项改为文字说明、读屏 `aria-label` 读出未评分维度，不新增额外维度均值指标）；同步中英 i18n；修复线索详情页两处 WCAG 2.2 AA 违规（`T0OutreachPanel.vue` 破冰话术文本框绑定 `<label for>`、`judge-dimensions.vue` 缺失评分时移除非 progressbar 元素的 ARIA 进度条属性并隐藏空轨道）；新增定向 Playwright 用例 `product-rules-20261130.spec.ts`（全页明暗双主题 `wcag22aa` 无排除项）与明暗/语言切换截图证据。
- 测试：`pnpm lint:terms`、`pnpm lint:date`、`gs-radar.spec.ts` 单测（4/4 通过）、`pnpm --filter @vben/web-antd typecheck`、`pnpm --filter @vben/web-antd build`、以及定向 Playwright 用例（`product-rules-20261130.spec.ts`、`leads-detail.spec.ts`、`leads-judge.spec.ts`、`locale-toggle.spec.ts`、`ux-b3-settings-hot-locale.spec.ts`）均在生产构建的独立预览端口上实测通过，`gitleaks` 零泄露。
- 未做：不触碰存量未改动页面的全局 axe 2.2 规则切换（按规则改到时再补齐）。
