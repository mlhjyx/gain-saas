---
status: ACTIVE_V3_2026-12-26
name: GainOS v3 — Sunlit Amber-Orange × Warm Porcelain White (炽橙暖瓷白 · 模块化可演进设计系统)
description: Modular, hot-swappable B2B export growth OS visual system — 90%+ warm porcelain white breathing canvas, shadowless warm-apricot overview trays, 5-layer daylight frosted glass depth, sunlit amber-orange CTA & optical prism brand system (<=5% budget), semantic emerald strictly reserved for 6-gate compliance & high-match mint chips, velvet warm obsidian dark mode, and self-hosted variable typography.
colors:
  canvas-pure: "#FFFFFF"
  shell-porcelain: "#FCFAF8"
  frame-snow: "#F7F4F0"
  surface-pure: "#FFFFFF"
  tray-warm: "#FDF7F2"
  border-tray-warm: "#F3E5D8"
  surface-subtle: "#F6F2ED"
  surface-hover: "#FAF6F2"
  surface-active: "#FFF1E6"
  glass-light: "rgba(255, 255, 255, 0.80)"
  border-subtle: "#EFEAE4"
  border-hairline: "rgba(28, 25, 23, 0.07)"
  border-default: "#E5DED6"
  border-strong: "#D4CABF"
  border-control: "#847B73"
  ink-primary: "#1C1917"
  ink-secondary: "#57534E"
  ink-muted: "#6B6560"
  cta-bg: "#C2410C"
  cta-hover: "#A83609"
  cta-active: "#9A3412"
  cta-ink: "#FFFFFF"
  brand-primary: "#C2410C"
  brand-vivid: "#EA580C"
  brand-glow: "#F97316"
  brand-tint: "#FFF1E6"
  brand-ink: "#9A3412"
  brand-border: "rgba(234, 88, 12, 0.22)"
  pine-bg: "#ECFDF5"
  pine-border: "#A7F3D0"
  pine-ink: "#047857"
  pine-accent: "#059669"
  brass-bg: "#FEF3C7"
  brass-border: "#FDE68A"
  brass-ink: "#92400E"
  slate-bg: "#F5F2EE"
  slate-border: "#E5DED6"
  slate-ink: "#44403C"
  maritime-bg: "#EFF6FF"
  maritime-ink: "#1E40AF"
  maritime-accent: "#2563EB"
  cinnabar-bg: "#FEF2F2"
  cinnabar-ink: "#991B1B"
  cinnabar-accent: "#DC2626"
  danger-solid: "#DC2626"
  dark-canvas: "#110F0E"
  dark-shell: "#181513"
  dark-frame: "#0C0A09"
  dark-surface: "#201C19"
  dark-tray-warm: "#261E18"
  dark-surface-subtle: "#292420"
  dark-ink-primary: "#FAF8F6"
  dark-ink-secondary: "#C7BEB5"
  dark-ink-muted: "#A69B91"
  dark-cta-bg: "#FB923C"
  dark-cta-ink: "#18110C"
  dark-brand-primary: "#FB923C"
typography:
  display:
    fontFamily: "'Plus Jakarta Sans Variable', 'Plus Jakarta Sans', 'Inter Variable', 'PingFang SC', 'Microsoft YaHei', sans-serif"
    fontSize: "2.5rem"
    fontWeight: 600
    lineHeight: 1.15
    letterSpacing: "-0.03em"
  headline:
    fontFamily: "'Plus Jakarta Sans Variable', 'Plus Jakarta Sans', 'Inter Variable', 'PingFang SC', 'Microsoft YaHei', sans-serif"
    fontSize: "1.375rem"
    fontWeight: 600
    lineHeight: 1.28
    letterSpacing: "-0.025em"
  body:
    fontFamily: "'Inter Variable', 'Inter', 'PingFang SC', 'Microsoft YaHei', sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.55
  mono:
    fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, monospace"
    fontSize: "0.75rem"
    fontWeight: 500
    lineHeight: 1.4
rounded:
  xs: "6px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  pill: "9999px"
---

# Design System v3: GainOS — 炽橙暖瓷白（Sunlit Amber-Orange × Warm Porcelain White）

> **权威配对文件与演进底座**：
> - 模块化令牌基座：`apps/web-next/src/styles/tokens.css`（Tailwind CSS v4 `@theme inline` + 炽橙暖瓷白 / 丝绒暖曜石双主题）
> - 5 层日光玻璃景深与克制动效：`apps/web-next/src/styles/surfaces.css`（全量封装于 `@layer components`，含 `.gs-warm-tray`、`.gs-frosted-signal`、`.gs-straddle-card`、`.gs-triad-*`、`.gs-nav-active-warm`、`.gs-float-gentle`）
> - 10 个受控 UI 原语：`apps/web-next/src/components/ui/Ui*.vue`（Reka UI + CVA + `tw-animate-css`，100% 保持原 Props/Events/Slots 兼容）
> - 视觉基准渲染图：`/global/deliverables/frontend-redesign/deep-teardowns/color-explorations/01-orange-white-login.jpg` & `02-orange-white-workspace.jpg`

---

## 1. 设计北极星与模块化热替换架构

GainOS v3 彻底清除旧版森林绿 `#2B604B`、冷祖母绿主品牌色 `#0F7658` 与旧圆 `G` 标识，确立**「炽橙暖瓷白 · 90%+ 暖白呼吸感 × ≤5% 日光炽橙视觉锚」**旗舰视觉语言：

1. **五层日光瓷白与磨砂玻璃景深**：
   - Layer 0：最外层雪瓷米白框底 `--gs-bg-frame` (`#F7F4F0`)
   - Layer 1：温润暖瓷侧栏与外框 `--gs-bg-shell` (`#FCFAF8`)
   - Layer 2：极净纯白主工作画布 `--gs-bg-canvas` (`#FFFFFF`)
   - Layer 3：顶部「今日实证与外发态势」多图层暖杏浅托盘 `.gs-warm-tray`（`#FDF7F2` + `1px solid #F3E5D8`，**零阴影**）
   - Layer 4：日光磨砂玻璃信号浮卡 `.gs-frosted-signal`（`rgba(255,255,255,0.80)` + `blur(18px) saturate(140%)` + `rgba(255,255,255,0.88)` 高光沿）与跨缝破框实证主浮卡 `.gs-straddle-card`（暖调光学接触影 `--gs-shadow-straddle`）
2. **三层解耦热替换契约（绝不锁死未来演进）**：
   - **换色板**：仅改 `tokens.css` Section 1–5 即可一键切换品牌主色与纸面温湿度，所有页面、原语与空状态 SVG 自动随 `--gs-*` / `--gain-*` 桥接同步响应；
   - **换图标**：品牌双棱镜标与 16 枚半透明光学 ICO 独立封装于 `src/assets/brand/**`，通过语义令牌驱动，可独立替换零破坏业务视图；
   - **加动效**：所有微动效集中在 `surfaces.css`（`.gs-frosted-signal` 轻浮、`.gs-float-gentle` 6s 呼吸微漂、`.gs-pressable` 实体微弹），并统一受 `@media (prefers-reduced-motion: reduce)` 兜底。
3. **语义翡翠绿严格边界**：翡翠绿（`#ECFDF5` / `#A7F3D0` / `#047857` / `#059669`）**严禁**作为品牌主色或普通按钮背景，仅保留给「6 重发前合规护栏盾牌」与高匹配度（`98` / `96`）浅薄荷微芯片。

---

## 2. 色彩系统（炽橙暖瓷白浅色主模式 & 丝绒暖曜石深色模式）

### 2.1 浅色主模式（Sunlit Amber-Orange × Warm Porcelain White · 默认）

| 角色组 | CSS 变量 | 色值 | Tailwind 语义类 | 用途与规则 |
|---|---|---|---|---|
| **主画布** | `--gs-bg-canvas` | `#FFFFFF` | `bg-canvas` | 90%+ 呼吸感极净纯白主工作区 |
| **温润暖瓷侧栏** | `--gs-bg-shell` | `#FCFAF8` | `bg-shell` | 左侧栏、外框底、抽屉底栏 |
| **外层雪瓷托底** | `--gs-bg-frame` | `#F7F4F0` | `bg-frame` | 最外层工作台框架托底 |
| **暖杏态势托盘** | `--gs-bg-tray-warm` / `--gs-border-tray-warm` | `#FDF7F2` / `#F3E5D8` | `bg-tray-warm` / `border-border-tray-warm` | 顶部态势总览托盘（零阴影 `.gs-warm-tray`） |
| **柔和底槽 / 悬停** | `--gs-bg-surface-subtle` / `-hover` | `#F6F2ED` / `#FAF6F2` | `bg-surface-subtle` / `bg-surface-hover` | Tabs 托盘、禁用态、表格行悬停 |
| **暖杏激活胶囊** | `--gs-bg-surface-active` | `#FFF1E6` | `bg-surface-active` | 侧栏激活胶囊（配右侧 6px 炽橙微圆点）与表格选中行 |
| **日光磨砂玻璃** | `--gs-bg-glass-light` / `--gs-border-glass-rim` | `rgba(255,255,255,0.80)` / `rgba(255,255,255,0.88)` | `.gs-frosted-signal` | 登录页日光磨砂玻璃浮卡与吸顶轻玻璃 |
| **暖瓷细边** | `--gs-border-subtle` / `-default` / `-strong` | `#EFEAE4` / `#E5DED6` / `#D4CABF` | `border-border-subtle` / `-default` / `-strong` | 温润低噪边界，严禁冰冷蓝灰框 |
| **深暖咖啡炭墨** | `--gs-ink-primary` / `-secondary` / `-muted` | `#1C1917` / `#57534E` / `#6B6560` | `text-ink-primary` / `-secondary` / `-muted` | 全浅底实测 ≥ 5.15:1（无冰冷黑灰） |
| **炽橙主 CTA（AA）** | `--gs-cta-bg` / `-hover` / `-active` / `-ink` | `#C2410C` / `#A83609` / `#9A3412` / `#FFFFFF` | `bg-cta` / `hover:bg-cta-hover` / `text-cta-ink` | 14px 白字主按钮实测 **5.18:1** PASS（带暖日光顶高光） |
| **品牌炽橙光学阶** | `--gs-brand-vivid` / `-glow` / `-tint` / `-ink` | `#EA580C` / `#F97316` / `#FFF1E6` / `#9A3412` | `text-brand-vivid` / `bg-brand-tint` / `text-brand-ink` | 双棱镜图标、聚焦光环、6px 激活圆点、赤陶深字 |
| **语义翡翠绿（专享）** | `--gs-pine-bg` / `-border` / `-ink` / `-accent` | `#ECFDF5` / `#A7F3D0` / `#047857` / `#059669` | `bg-pine-bg` / `border-pine-border` / `text-pine-ink` | 仅限 6 重合规护栏盾牌与高匹配度微芯片 |

### 2.2 深色模式（丝绒暖曜石 × 日光琥珀橙 · 零旧绿残留）

| 角色组 | CSS 变量 | 色值 | 用途与规则 |
|---|---|---|---|
| **暖曜石阶梯** | `frame` / `canvas` / `shell` / `surface` / `subtle` / `hover` | `#0C0A09` / `#110F0E` / `#181513` / `#201C19` / `#292420` / `#302A25` | 丝绒深暖炭分层，零死黑零青灰 |
| **暖白玻璃边** | `subtle` / `default` / `strong` | `rgba(255,248,240,0.08)` / `0.13` / `0.22` | 配合顶缘 1px 暖光定义海拔 |
| **暖白瓷墨** | `primary` / `secondary` / `muted` | `#FAF8F6` / `#C7BEB5` / `#A69B91` | 全暗底实测 ≥ 5.20:1 |
| **日光琥珀主 CTA** | `cta-bg` / `cta-hover` / `cta-active` / `cta-ink` | `#FB923C` / `#FDBA74` / `#F97316` / `#18110C` | 明亮日光琥珀按钮 + 深浓缩咖啡黑字（**8.25:1**） |
| **语义暗翡翠** | `pine-bg` / `pine-ink` / `pine-accent` | `#0F261F` / `#6EE7B7` / `#34D399` | 暗模式合规盾牌与高匹配微芯片 |

### 2.3 Attio 同色系三元组微芯片（`.gs-triad-*`）

采用「94% 浅底 + 同色 1px 细边 + 高对比深字 + `6px` 方润圆角」结构：

| 类名 | 语义场景 | 浅色 (`bg` / `border` / `ink`) | 深色 (`bg` / `border` / `ink`) |
|---|---|---|---|
| `.gs-triad-mint` | 高匹配度（`98` / `96`）、已核验、合规通过 | `#ECFDF5` / `#A7F3D0` / `#047857` (**5.21:1**) | `#0F261F` / `rgba(52,211,153,0.26)` / `#6EE7B7` (**10.46:1**) |
| `.gs-triad-amber` | 待外发、跟进中、AI 推断待核实 | `#FEF3C7` / `#FDE68A` / `#92400E` (**6.37:1**) | `#2B1F0F` / `rgba(251,191,36,0.26)` / `#FCD34D` (**11.15:1**) |
| `.gs-triad-slate` | 待审核、中性来源、草稿状态 | `#F5F2EE` / `#E5DED6` / `#44403C` (**9.20:1**) | `#2B2622` / `rgba(255,248,240,0.14)` / `#D6CFC7` (**9.70:1**) |

---

## 3. WCAG 2.2 AA 实算核验矩阵（55 / 55 全项 100% PASS）

> 经 Python W3C sRGB 线性相对亮度公式全量实测，全部正文、辅字、主按钮、微芯片与三元组 **≥ 4.5:1**，非文本边界与焦点环 **≥ 3.0:1**。

| 模式 | 组合说明 | 前景 / 背景 | 实测比值 | 标准 | 结论 |
|---|---|---|---|---|---|
| 浅色 | 主墨 on 画布 / 侧栏 / 外框 / 暖杏托盘 / 底槽 | `#1C1917` / `#FFF` · `#FCFAF8` · `#F7F4F0` · `#FDF7F2` · `#F6F2ED` | **17.49 / 16.80 / 15.95 / 16.46 / 15.69:1** | ≥4.5 | PASS (AAA) |
| 浅色 | 次墨 on 画布 / 侧栏 / 暖杏托盘 / 底槽 | `#57534E` / `#FFF` · `#FCFAF8` · `#FDF7F2` · `#F6F2ED` | **7.63 / 7.33 / 7.18 / 6.85:1** | ≥4.5 | PASS |
| 浅色 | 辅墨（调优为 `#6B6560`）on 全 5 类浅底 | `#6B6560` / `#FFF` · `#FCFAF8` · `#FDF7F2` · `#F7F4F0` · `#F6F2ED` | **5.74 / 5.52 / 5.41 / 5.24 / 5.15:1** | ≥4.5 | PASS |
| 浅色 | 炽橙主 CTA（默认 / 悬停 / 按下） | `#FFFFFF` / `#C2410C` · `#A83609` · `#9A3412` | **5.18 / 6.57 / 7.31:1** | ≥4.5 | PASS |
| 浅色 | 深赤陶品牌墨 on 暖杏底 / 纯白 / 暖托盘 | `#9A3412` / `#FFF1E6` · `#FFFFFF` · `#FDF7F2` | **6.60 / 7.31 / 6.88:1** | ≥4.5 | PASS |
| 浅色 | 炽橙聚焦光环 / 控件边界（非文本 UI） | `#EA580C` on `#FFF`/`#FCFAF8` · `#847B73` on `#FFF`/`#F6F2ED` | **3.56 / 3.42 · 4.15 / 3.72:1** | ≥3.0 | PASS |
| 浅色 | 薄荷 / 琥珀 / 暖灰三元组与靛蓝 / 朱砂语义 | `#047857` · `#92400E` · `#44403C` · `#1E40AF` · `#991B1B` on 同色浅底 | **5.21 / 6.37 / 9.20 / 8.01 / 7.60:1** | ≥4.5 | PASS |
| 浅色 | 危险实心按钮 / 合规绿按钮 | `#FFF` on `#DC2626` · `#FFF` on `#047857` | **4.83 / 5.48:1** | ≥4.5 | PASS |
| 深色 | 暖白主墨 on 画布 / 侧栏 / 卡片 / 暖托盘 | `#FAF8F6` / `#110F0E` · `#181513` · `#201C19` · `#261E18` | **18.05 / 17.15 / 15.97 / 15.47:1** | ≥4.5 | PASS (AAA) |
| 深色 | 暖次墨 / 暖辅墨 on 卡片 / 凹槽 / 悬停 | `#C7BEB5` (9.23/8.38) · `#A69B91` (6.22/5.64/5.20) | **≥ 5.20:1** | ≥4.5 | PASS |
| 深色 | 日光琥珀主 CTA（默认 / 悬停 / 按下） | `#18110C` / `#FB923C` · `#FDBA74` · `#F97316` | **8.25 / 11.08 / 6.66:1** | ≥4.5 | PASS (AAA) |
| 深色 | 日光琥珀品牌色 on 卡片 · 浅琥珀字 on 暗杏底 | `#FB923C` on `#201C19` · `#FDBA74` on `#2E1E14` | **7.47 / 9.49:1** | ≥4.5 | PASS (AAA) |
| 深色 | 暗三元组（薄荷 / 琥珀 / 暖灰）与语义色 | `#6EE7B7` · `#FCD34D` · `#D6CFC7` · `#93C5FD` · `#FCA5A5` on 同色暗底 | **10.46 / 11.15 / 9.70 / 8.84 / 9.08:1** | ≥4.5 | PASS (AAA) |
| 深色 | 危险实心按钮 / 合规绿按钮 / 控件边界 | `#1A0A0C` on `#F87171` · `#051B14` on `#34D399` · `#8A7F76` on `#201C19` | **6.95 / 9.31 / 4.33:1** | ≥4.5 / ≥3.0 | PASS |

---

## 4. 暖调光学多层阴影与克制微动效规范

1. **暖调光学阴影（绝不用脏黑纯黑阴影）**：
   - `--gs-shadow-warm-sm`：极轻接触微影（`rgba(28, 25, 23, 0.045)`）
   - `--gs-shadow-warm-md`：交互悬停浮起影（混入 `rgba(234, 88, 12, 0.04)` 暖橙漫反射）
   - `--gs-shadow-warm-float`：下拉弹层、日光磨砂信号卡浮影
   - `--gs-shadow-straddle`：跨缝破框实证主浮卡专属暖调接触影（`0 18px 42px -12px rgba(28, 25, 23, 0.14), 0 6px 16px -6px rgba(234, 88, 12, 0.08)`）
2. **核心材质工具类（均封装在 `@layer components`，绝不压制 Tailwind 响应式类）**：
   - `.gs-warm-tray`：顶部多图层暖杏浅瓷托盘（`#FDF7F2` + `#F3E5D8` 细边，零阴影）
   - `.gs-frosted-signal`：登录页日光磨砂玻璃浮卡，悬停轻微上浮 `-2px` 并增强光学弥散影
   - `.gs-straddle-card`：工作台右侧破框跨缝实证卡
   - `.gs-nav-active-warm`：侧栏暖杏激活胶囊 + 右侧 6px 炽橙圆点
   - `.gs-float-gentle`：仅在 `@media (prefers-reduced-motion: no-preference)` 生效的 6s 克制微漂浮（`-4px`）
3. **无障碍减动效兜底**：`surfaces.css` 与 `main.css` 双重守护 `@media (prefers-reduced-motion: reduce)`，零位移动画同时保留状态反馈。

---

## 5. 离线可变字体体系（零外部 CDN 阻塞）

- `--gs-font-display`：`Plus Jakarta Sans Variable` + `Inter Variable` + 中文系统无衬线，紧字距 `-0.025em` ~ `-0.03em`、`text-wrap: balance`；
- `--gs-font-sans`：`Inter Variable` + 中文系统无衬线，开启 OpenType `'cv02', 'cv03', 'cv04', 'cv11'`；
- `--gs-font-mono`：`JetBrains Mono Variable`，搭配 `.gs-tabular`（`tabular-nums`）用于匹配分、配额、画册页码 `[P.14]` 与快捷键帽。

---

## 6. 10 个受控 UI 原语（v3 炽橙暖瓷白规格 · 100% API 兼容）

| 原语 | v3 质感升级要点 | 向后兼容签名 |
|---|---|---|
| `UiButton.vue` | `primary` 切至 WCAG AA 5.18:1 炽橙主色 `--gs-cta-bg`（暗色日光琥珀 `#FB923C`）+ 顶缘日光高光 + `8px` 圆角；`emerald` 保留为语义合规/成功翡翠绿 | `variant?: primary \| emerald \| secondary \| outline \| ghost \| danger`, `size?: xs \| sm \| md`, `loading?` |
| `UiInput.vue` | 干练 `8px` (`rounded-sm`) 暖瓷输入框、暖调微影、炽橙聚焦光环 `--gs-focus-ring-halo`、朱砂校验态 | 完整透传 `id/name/required/maxlength/readonly/inputmode/invalid` |
| `UiBadge.vue` | 升级为 Attio 同色系三元组 `6px` 细边微芯片（含可选 `dot` 6px 状态点） | `tone?: neutral \| info \| success \| warning \| danger`, `dot?` |
| `UiDialog.vue` | 暖咖啡半透明遮罩 + `backdrop-blur-[3px]` + 暖调三层影 + 暖瓷页脚 | `v-model:open`, `title`, `description`, `#footer` |
| `UiDrawer.vue` | `.gs-drawer-surface` 暖调体积长影 + 丝滑右侧滑入 + 移动端满宽零裁切 | `v-model:open`, `title`, `description`, `size?: md \| lg`, `#footer` |
| `UiDropdown.vue` | `shadow-warm-float` 暖浮层 + 暖雾高亮项 + 朱砂危险项 | `items: DropdownEntry[]` |
| `UiTabs.vue` | 暖瓷微边托盘 `bg-surface-subtle` + 纯白激活键 `shadow-warm-sm` | `v-model`, `items: TabOption[]` |
| `UiTooltip.vue` | `8px` 暖瓷浮卡 + `shadow-warm-float` 轻缓淡入 | `text: string` |
| `UiSelect.vue` | `8px` 触发器 + 炽橙聚焦框 + 暖杏选中行与炽橙勾选图标 | `v-model`, `options: SelectOption[]`, `placeholder?`, `disabled?` |
| `UiToaster.vue` | `shadow-warm-float` + 轻毛玻璃 + 全量绑定 v3 `var(--gs-*)` 语义令牌 | `<UiToaster />` |

---

## 7. 团队红线与 Do's & Don'ts

- **Do**：坚持 90%+ 暖白画布留白与 ≤5% 炽橙点睛；主行动按钮统一 `UiButton variant="primary"`；顶部态势总览用 `.gs-warm-tray`（零阴影）；合规盾牌与 `98/96` 匹配分用语义翡翠绿；所有新类名走 `var(--gs-*)` 语义令牌。
- **Don't**：严禁回流旧森林绿 `#2B604B`、旧祖母绿品牌色 `#0F7658` 或旧圆 `G` 标识；严禁在 `@layer components` 外写顶层 `.gs-*` 样式覆盖 Tailwind 工具类；严禁引入外部 CDN 字体/图标或 `@vben/*`/`ant-design-vue`/`@nuxt/ui`；严禁出现「潜在客户」「客户画像」等违禁术语（一律用「联系人」「买家画像」）。
