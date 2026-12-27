---
status: ACTIVE_V4_2026-12-27
name: GainOS Folk Vision v4 — Sunlit Amber-Orange × Warm Porcelain
description: Shared shell, accessible actions, flat lists and docked inspectors for the GainOS workspace.
colors:
  canvas-pure: "#FFFFFF"
  shell-porcelain: "#FAF7F3"
  frame-snow: "#F7F4F0"
  surface-pure: "#FFFFFF"
  tray-warm: "#FDF7F2"
  border-tray-warm: "#F3E5D8"
  surface-subtle: "#F6F2ED"
  surface-hover: "#FAF6F2"
  row-selected: "#FFF4EB"
  surface-active: "#FFF1E6"
  glass-light: "rgba(255, 255, 255, 0.80)"
  border-subtle: "#EDE8E2"
  border-hairline: "rgba(28, 25, 23, 0.07)"
  border-default: "#E2DBD3"
  border-strong: "#CFC5BA"
  border-control: "#847B73"
  ink-primary: "#1C1917"
  ink-secondary: "#57534E"
  ink-muted: "#6B6560"
  cta-bg: "#D04600"
  cta-hover: "#C44305"
  cta-active: "#9A3412"
  cta-ink: "#FFFFFF"
  brand-primary: "#C44200"
  brand-vivid: "#EA580C"
  brand-glow: "#F97316"
  brand-tint: "#FFF1E6"
  brand-ink: "#9A3412"
  brand-border: "rgba(234, 88, 12, 0.22)"
  pine-bg: "#ECFDF5"
  pine-border: "#A7F3D0"
  pine-ink: "#047857"
  pine-accent: "#047857"
  brass-bg: "#FEF3C7"
  brass-border: "#FDE68A"
  brass-ink: "#92400E"
  slate-bg: "#F5F2EE"
  slate-border: "#E2DBD3"
  slate-ink: "#44403C"
  maritime-bg: "#EFF6FF"
  maritime-ink: "#1E40AF"
  maritime-accent: "#2563EB"
  cinnabar-bg: "#FEF2F2"
  cinnabar-ink: "#991B1B"
  cinnabar-accent: "#CE2222"
  danger-solid: "#DC2626"
  dark-canvas: "#100E0C"
  dark-shell: "#171411"
  dark-frame: "#0C0A09"
  dark-surface: "#1F1B17"
  dark-tray-warm: "#261E18"
  dark-surface-subtle: "#292420"
  dark-ink-primary: "#FAF8F6"
  dark-ink-secondary: "#C7BEB5"
  dark-ink-muted: "#A69B91"
  dark-cta-bg: "#FF7B33"
  dark-cta-ink: "#18110C"
  dark-brand-primary: "#FF7B33"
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
# GainOS 工作台 · Folk Vision v4

[颜色和尺寸](src/styles/tokens.css)、[共用表面](src/styles/surfaces.css)和[全局样式](src/styles/main.css)是实际实现。列表靠间距、对齐和细线区分内容。主操作使用橙色，选中态使用杏色。风险和任务状态同时给出文字。

## 主题和对比度

| 用途 | 浅色 | 深色 |
|---|---|---|
| 画布、导航、独立表面 | `#FFFFFF`、`#FAF7F3`、`#FFFFFF` | `#100E0C`、`#171411`、`#1F1B17` |
| 细线、常规边框、加强边框 | `#EDE8E2`、`#E2DBD3`、`#CFC5BA` | 暖白 8%、13%、22% |
| 表单识别边界 `border-border-control` | `#847B73` | `#8A7F76` |
| 选中行、激活导航 | `#FFF4EB`、`#FFF1E6` | `#352318`、`#3A2619` |
| 品牌文字 `text-brand-primary` | `#C44200` | `#FF7B33` |
| 图标、焦点环 | `#EA580C` | `#FF7B33` |
| 主按钮底色、文字 | `#D04600`、`#FFFFFF` | `#FF7B33`、`#18110C` |
| 主按钮默认、悬停、按下的文字对比度 | 4.607、5.058、7.307 | 7.234、11.075、6.663 |

`--gs-bg-cta` 引用 `--gs-cta-bg`。按钮按 `bg-cta text-cta-ink` 成对使用。细分隔线用于装饰，控件边界用 control。橙色文字用 primary 或 ink，vivid 留给图形。Plus Jakarta Sans 用于标题，Inter 用于正文，中文回退到系统字体。全局启用等宽数字，密集数据可显式使用 `.gs-tabular`。焦点、选区、插入光标、滚动条随主题切换，减少动态效果偏好会关闭长过渡和位移动效。

Python 按 sRGB 线性化、相对亮度和透明度合成检查每主题 252 组。覆盖 13 种底色上的正文、辅助文字、品牌和语义色、选区、边界与焦点，以及按钮、反色、徽章、头像和文件标记。正文最低浅色 4.566、深色 5.050，非文字控件最低浅色 3.194、深色 3.625。阈值分别为 4.5 和 3。此结果限于配对颜色，业务页自行叠加的透明度、背景图、局部样式和完整读屏体验需要逐页检查。

## 组件与交互

从 `@/components/ui` 导入。沿用原有 `UiDropdown`、`UiTooltip`、`UiToaster` 和 `toast`。

| 组件 | 使用方式 |
|---|---|
| `UiButton` | 默认 `primary`。次操作用 `outline` 或 `secondary`，轻操作用 `ghost`。保留 `emerald`、`danger`、`loading`、`xs/sm/md`。 |
| `UiInput`、`UiSelect` | 使用 `v-model`。传入关联标签的 id 或可访问名称。错误用 `invalid` 和具体提示，选择器传 `options`。 |
| `UiBadge` | `tone` 支持 neutral、info、success、warning、danger。可加 `dot`，保留状态文字。 |
| `UiTabs` | `v-model` 和 `items: { value, label }[]`。原有默认 `segmented`。新列表和档案子页显式传 `variant="underline"`。 |
| `UiDrawer` | `v-model:open`、`title`、可选 `description` 与 `size="md/lg"`。默认弹层。传 `docked` 后在 48rem 及以上作为右侧栏留在文档流，父级分配宽度和高度，窄屏自动恢复模态。 |
| `UiDialog` | 与抽屉共用 `#header-actions` 和 `#footer`。标题行可放上一个、下一个、展开等真实操作。命令面板的 `compact` 隐藏视觉标题，正文须自带关闭按钮。 |

```vue
<UiTabs v-model="tab" :items="tabs" variant="underline" />
<UiDrawer v-model:open="opened" docked :title="contact.name">
  <template #header-actions>
    <UiButton variant="ghost" :disabled="!nextContact" @click="showNext">{{ nextLabel }}</UiButton>
  </template>
  <ContactDetails :contact="contact" />
</UiDrawer>
```

- `.gs-row-selected` 与 `.gs-table-row[data-selected="true"]` 用于平直列表行或表格行，左侧内嵌 2.5px 橙线。圆角卡片只改底色。选择语义由调用方用适当的 ARIA 状态或原生控件表达。
- `.gs-underline-tabs` 包含 `.gs-underline-tab`。手写标签用 `data-active="true"`，UiTabs 读取 Reka 的 `data-state="active"`，显示 2px 橙线。
- `.gs-split-inspector` 提供贴靠表面和左侧细线。父级在宽屏可使用 `grid-template-columns: minmax(0, 1fr) minmax(320px, 38%)`，关闭时撤掉右栏轨道。保留列表滚动和选中项。
- `.gs-seat-meter` 每席一个子元素，已占用的标为 `data-used="true"`。同步显示已用和总数。总数未知时显示未知状态。

```vue
<div class="gs-seat-meter" role="meter" :aria-label="seatLabel" aria-valuemin="0"
     :aria-valuenow="used" :aria-valuemax="total">
  <span v-for="n in total" :key="n" :data-used="n <= used ? 'true' : 'false'" />
</div>
```

## 图标与身份

从 `@/assets/brand` 导入，详见[资产清单](src/assets/brand/ASSET-MANIFEST.md)。图标的 `name` 使用下表类型。默认是装饰图形，单独传达信息时提供本地化 `title`。纯图标按钮应在按钮自身提供可访问名称。

| 组件与类型 | 可用名称 |
|---|---|
| `GainosOpticalIcon` · `GainosOpticalIconName` | today、sourcing、customers、inbox、purchases、catalog、social、analytics、settings、shield、quotes、contacts、globe、bell、tasks、copy、calendar、filter、sort，保留 buyers、proof、outreach、handover、rules、vault、ai、customs、web、verified。描边 1.6px，`active` 切换橙色。 |
| `ChannelBrandIcon` · `ChannelName` | whatsapp、email、phone、linkedin、facebook、instagram、x、tiktok。默认 20px，可传 16 或 24。 |
| `FileTypeIcon` · `FileTypeName` | pdf、xlsx、xls、docx、doc、pptx、ppt、blueprint、cad、txt、md。默认 24px。 |
| `EntityAvatar` | `kind="company"` 用方形字标，`kind="person"` 用圆形首字。按 `name` 稳定选取六组配色。`xs/sm/md/lg` 对应 24/32/40/64px，默认 md。可传 `badgeChannel`。 |

```vue
<EntityAvatar kind="person" :name="contact.name" size="sm" badge-channel="whatsapp" />
<EntityAvatar kind="company" :name="company.name" />
<ChannelBrandIcon name="email" :size="16" />
<FileTypeIcon name="pdf" :size="20" />
<GainosOpticalIcon name="customers" :active="selected" />
```

双棱镜左片 `#F26419`、右片 `#FF9436`。字标使用矢量路径。以 `public/favicon.svg` 经 librsvg 高四倍栅格化、Lanczos 缩小后，分别将 16、32、48px RGBA PNG 封入 ICO。主屏 PNG 在 180、192、512px 暖瓷底上居中放置 80% 宽的标记。旧版 `scripts/make-icons.py` 生成早期 G 标，勿用于 v4。

## 工作台行为与验收边界

桌面导航 212px，折叠后 64px，顶栏 52px。菜单和命令面板沿用路由层权限，成员不显示复盘、团队设置和对应子入口。社媒仍听从工作空间能力开关。手机在 48rem 以下保留今日、找客、客户、沟通和更多。商机与报价移入更多，保留 `mobile-nav-purchases`。底部按任务状态预留 68 或 120px 加安全区。

按 `[` 折叠侧栏，输入时不触发。用 ⌘K 或 Ctrl+K 搜索获准访问的模块、子页面与快捷操作，方向键选择、Enter 执行、Esc 关闭。当前不查询具体客户、商机或任务记录。未接通的操作不渲染可点击占位。通知、后台任务与维护重试复用原有数据源。停止等待只断开前端监听。

后续页面迁移要检查局部覆盖，尤其是今日和找客页面自行设置的深色按钮。保留现有 `data-gs`、按会话代际重挂载、真实权限判断、双语文案与失败状态。页面不直接写色值，不引入外部字体和图标服务。新增 `.gs-*` 规则放入组件层，沿用“联系人”和“买家画像”等产品用语。
