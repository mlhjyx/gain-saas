# 2026-11-30 三条界面产品规则实测截图证据

> 文档 ID：`DOC-EVIDENCE-PRODUCT-RULES-20261130`
> 生命周期：`EVIDENCE`
> 最后核验：2026-11-30
> 适用范围：任务 `global-wka-pr-saas-01` / `global-wka-pr-saas-fix-01` / `global-wka-pr-saas-fix-02` / `global-wka-pr-saas-fix-03`（分支 `feat/wka-product-rules`，合并 `origin/main` `4a13f80` 后）

全部截图由 `apps/web/e2e/product-rules-20261130.spec.ts` 针对本 worktree 生产构建产物（`pnpm --filter @vben/web-antd build` + `vite preview` 隔离端口）自动生成。同次运行中对线索详情页（含改用原生 `<nav>`/`<ul>`/`<li>`/`<a>`/`<button>` 语义的侧栏导航、搜索快捷键提示、主流程进度芯片、顶栏与正文全页，无 `include` 限定、无 `exclude` 排除项）完成明暗双主题 6 个样本的 WCAG 2.2 AA（`wcag2a`/`wcag2aa`/`wcag21a`/`wcag21aa`/`wcag22aa`）零违规断言；新增侧栏原生语义与键盘 Tab/Enter 可达性验收（含展开侧栏与折叠图标窄栏可访问名称检查）；语言切换验收覆盖入门/企业资料与设置中心两个页内表单的真实点击往返切换，并额外验证了模态弹窗打开期间侧栏语言入口被遮罩阻挡，以及外部语言变化时弹窗保持状态。

## 截图清单

| 文件 | 主题 / 语言 | 场景与核验要点 | 对应提交 |
| --- | --- | --- | --- |
| [radar-full-light.png](radar-full-light.png) | 浅色 / 中文 | 线索详情 `/leads/lead-full` 全有分（5/5 维度：9/8/8/9/7）：完整五边形、5 个实心顶点、标题栏不新增维度均值、无缺失说明，整页无排除项 WCAG 2.2 AA 零违规 | `feat/wka-product-rules` |
| [radar-full-dark.png](radar-full-dark.png) | 深色 / 中文 | 同上全有分场景的深色主题表现，验证深色画布与侧栏快捷键对比度及整页无排除项 WCAG 2.2 AA 零违规 | `feat/wka-product-rules` |
| [radar-partial-light.png](radar-partial-light.png) | 浅色 / 中文 | 线索详情 `/leads/lead-partial` 部分缺失（4/5 有分：8/6/7/9，企业规模缺失）：多边形不经过中心零点、跨缺失轴以虚线桥接、缺失轴画虚线并在外圈放空缺标记、标签标「未评分」、图注改为「证据不足的维度标为『未评分』，在图中留空呈现」（不提均值）、整页无排除项 WCAG 2.2 AA 零违规 | `feat/wka-product-rules`（修正后重截） |
| [radar-partial-dark.png](radar-partial-dark.png) | 深色 / 中文 | 同上部分缺失场景的深色主题表现，验证未评分标识、虚线与图注在深色下清晰可读及整页无排除项 WCAG 2.2 AA 零违规 | `feat/wka-product-rules`（修正后重截） |
| [radar-mostly-missing-light.png](radar-mostly-missing-light.png) | 浅色 / 中文 | 线索详情 `/leads/lead-mostly` 多数缺失（2/5 有分 < 3：产品品类 8、经营模式 6，其余 3 项缺失）：不绘制多边形，降级为结构化文字清单并逐项标「未评分」，图注不提均值，整页无排除项 WCAG 2.2 AA 零违规 | `feat/wka-product-rules`（修正后重截） |
| [radar-mostly-missing-dark.png](radar-mostly-missing-dark.png) | 深色 / 中文 | 同上多数缺失文字降级态的深色主题表现与整页无排除项 WCAG 2.2 AA 零违规 | `feat/wka-product-rules`（修正后重截） |
| [locale-switch-before-zh.png](locale-switch-before-zh.png) | 浅色 / 中文 | 入门企业资料填写表单 `/workspace?setup=1` 切换语言前：已填入企业名称、官网、主营产品简介三项未保存草稿，界面为中文 | `feat/wka-product-rules`（修正后重截） |
| [locale-switch-after-en.png](locale-switch-after-en.png) | 浅色 / 英文 | 点击侧栏账号菜单语言切换后：无整页重载（`window.__draftSwitchToken` 保持原值）、左侧导航/顶栏/表单标签与按钮全部切为英文、三项已填草稿原样保留 | `feat/wka-product-rules` |
