---
date: 2026-11-30
title: 雷达图缺失评分显示未评分并落实无障碍与语言切换规则
---

- 起因：产品负责人 2026-11-30 确认三条界面规则：全站无障碍统一以 WCAG 2.2 AA 为准（新建与改动页按 2.2 AA 验收，存量未改页沿用现有门禁）；雷达图缺失评分改为空缺并标「未评分」、不计入均值；语言切换零刷新且保留表单草稿。
- 改动：更新 [PRODUCT.md](../../apps/web/PRODUCT.md#accessibility--inclusion)、[界面设计准则](../engineering/ui-design-guidelines.md#ux-13)（UX-13 收窄为页内表单并注明弹窗遮罩边界，保留 §3.1 图表条款）和 [界面设计系统](../engineering/ui-design-system.md#11-判定结果c1c5的展示契约2026-11-23)（只留规则链接）；改造 `GsRadar` 与 `leads/detail.vue`（缺失维度不画在零点、缺失轴虚线加外圈空缺标记并标「未评分」、跨缺失轴用虚线桥接、有效维度不足 3 项改为文字说明、读屏 `aria-label` 与图注不再提「均值」，不新增额外维度均值指标）；同步中英 i18n；修复线索详情页及壳层 WCAG 2.2 AA 违规（`T0OutreachPanel.vue` 破冰话术文本框绑定 `<label for>`、`judge-dimensions.vue` 缺失评分时移除非 progressbar 的 ARIA 属性并隐藏空轨道、`sdr-nav-panel.vue` 与 `sdr-sidebar.vue` 及 `flow-progress-bar.vue` 改用站点导航原生 `<nav>`/`<ul>`/`<li>`/`<a>`/`<button>` 语义与 `aria-labelledby`/`aria-current="page"`，移除未实现方向键的 `role="menu"`/`role="menuitem"`/`role="none"`，补齐窄栏仅图标项包含提示文字的可访问名称与可见 `:focus-visible` 焦点样式，移除搜索按钮与展开态进度按钮冲突的 `aria-label`，快捷键提示改用 `--gs-fg-muted` 提升深色对比度至 6.00:1）；补齐 `gs-radar.spec.ts` 真实 0 分与缺失维度共存单测；同步 12 个既有侧栏 e2e 用例的 `link`/`button` 定位方式；完善 `product-rules-20261130.spec.ts`（真正整页无 `include`/无 `exclude` 明暗双主题 `wcag22aa` 扫描、模态弹窗遮罩阻挡与外部语言变化状态保持、以及侧栏原生语义与 Tab/Enter 键盘可达性用例）并更新证据说明。
- 测试：`pnpm lint:terms`、`pnpm lint:date`、`gs-radar.spec.ts` 单测（5/5 通过）、`pnpm --filter @vben/web-antd typecheck`、`pnpm --filter @vben/web-antd build`、以及 21 个相关 Playwright 用例文件在 `--workers=2` 生产构建隔离预览端口上 88/88 一次通过（含 `product-rules-20261130.spec.ts` 6/6、`a11y.spec.ts` 10/10、`dark-mode.spec.ts` 及全部侧栏/搜索/主流程回归用例；此前高并发下曾出现一次 `/settings/privacy` 刷新按钮加载过渡态抖动，本轮 `--workers=2` 未复现），`gitleaks` 零泄露。
- 未做：不触碰存量未改动页面的全局 axe 2.2 规则切换（按规则改到时再补齐）；不改变模态弹窗遮罩阻挡背景操作的现有交互。
