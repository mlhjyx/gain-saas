# 2026-11-30 三条界面产品规则实测截图证据

> 文档 ID：`DOC-EVIDENCE-PRODUCT-RULES-20261130`
> 生命周期：`EVIDENCE`
> 最后核验：2026-11-30
> 适用范围：任务 `global-wka-pr-saas-01`（分支 `feat/wka-product-rules`，基线 `57d7da7`，对应提交 `feat(web): 雷达图缺失评分显示未评分并落实无障碍与语言切换规则`）

全部截图由 `apps/web/e2e/product-rules-20261130.spec.ts` 针对本 worktree 生产构建产物（`pnpm --filter @vben/web-antd build` + `vite preview` 隔离端口）自动生成，并在同次运行中完成线索详情页 WCAG 2.2 AA（`wcag2a`/`wcag2aa`/`wcag21a`/`wcag21aa`/`wcag22aa`）明暗双主题断言。

## 截图清单

| 文件 | 主题 / 语言 | 场景与核验要点 | 对应提交 |
| --- | --- | --- | --- |
| [radar-full-light.png](radar-full-light.png) | 浅色 / 中文 | 线索详情 `/leads/lead-full` 全有分（5/5 维度：9/8/8/9/7）：完整五边形、5 个实心顶点、右上显示「维度均值 8.2/10」、无缺失说明 | `feat/wka-product-rules`（基于 `57d7da7` 的本提交） |
| [radar-full-dark.png](radar-full-dark.png) | 深色 / 中文 | 同上全有分场景的深色主题表现，验证深色画布对比度与 WCAG 2.2 AA | `feat/wka-product-rules`（基于 `57d7da7` 的本提交） |
| [radar-partial-light.png](radar-partial-light.png) | 浅色 / 中文 | 线索详情 `/leads/lead-partial` 部分缺失（4/5 有分：8/6/7/9，企业规模缺失）：多边形不经过中心零点、跨缺失轴以虚线桥接、缺失轴画虚线并在外圈放空缺标记、标签标「未评分」、均值按 4 项算「已评均值 7.5/10（4/5 项）」、图下注明确认口径 | `feat/wka-product-rules`（基于 `57d7da7` 的本提交） |
| [radar-partial-dark.png](radar-partial-dark.png) | 深色 / 中文 | 同上部分缺失场景的深色主题表现，验证未评分标识与虚线在深色下清晰可读 | `feat/wka-product-rules`（基于 `57d7da7` 的本提交） |
| [radar-mostly-missing-light.png](radar-mostly-missing-light.png) | 浅色 / 中文 | 线索详情 `/leads/lead-mostly` 多数缺失（2/5 有分 < 3：产品品类 8、经营模式 6，其余 3 项缺失）：不绘制多边形，降级为结构化文字清单并逐项标「未评分」，均值按 2 项算「已评均值 7/10（2/5 项）」 | `feat/wka-product-rules`（基于 `57d7da7` 的本提交） |
| [radar-mostly-missing-dark.png](radar-mostly-missing-dark.png) | 深色 / 中文 | 同上多数缺失文字降级态的深色主题表现与 WCAG 2.2 AA 核验 | `feat/wka-product-rules`（基于 `57d7da7` 的本提交） |
| [locale-switch-before-zh.png](locale-switch-before-zh.png) | 浅色 / 中文 | 入门企业资料填写表单 `/workspace?setup=1` 切换语言前：已填入企业名称、官网、主营产品简介三项未保存草稿，界面为中文 | `feat/wka-product-rules`（基于 `57d7da7` 的本提交） |
| [locale-switch-after-en.png](locale-switch-after-en.png) | 浅色 / 英文 | 点击侧栏账号菜单语言切换后：无整页重载（`window.__draftSwitchToken` 保持原值）、左侧导航/顶栏/表单标签与按钮全部切为英文、三项已填草稿原样保留 | `feat/wka-product-rules`（基于 `57d7da7` 的本提交） |
