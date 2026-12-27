# GainOS 品牌资产清单 · Folk Vision v4

[设计与用法](../../../DESIGN.md)覆盖颜色、组件属性、尺寸和交互。品牌图形在本地渲染，实体头像也支持调用方提供的图片。图标可从 `@/assets/brand` 按名称导入。

## 一、静态品牌和浏览器图标

| 路径（相对 apps/web-next） | 规格和用途 |
|---|---|
| `public/logo-mark.svg`、`public/favicon.svg` | 64 × 64 透明双棱镜，左橙右杏，中间菱形留白 |
| `public/logo-wordmark.svg`、`public/logo-wordmark-dark.svg` | 136 × 36 路径字标，浅底深字和深底浅字 |
| `public/favicon.ico` | 16、32、48 像素三帧 PNG，带透明通道 |
| `public/apple-touch-icon.png`、`public/icon-192.png`、`public/icon-512.png` | 180、192、512 像素，暖瓷底，无透明通道 |

## 二、实景底图与 3D 生成资产（`apps/web-next/src/assets/generated/`）

统一入口：[`src/assets/generated/index.ts`](../generated/index.ts)（新增 `loginOrangeGlassStageUrl` 与 `atelierMedia.loginOrangeGlassStage`，100% 保留既有导出）。

| 文件路径（相对 `apps/web-next/`） | 规格 / 尺寸 | Raw 字节 | 场景用途 |
|---|---|---:|---|
| `src/assets/generated/login-orange-glass-stage.webp` | `1280×960` WebP (q86) | 21,212 B | **登录页右屏主展台**：无字日光磨砂玻璃双拱门建筑雕塑底图（5 层磨砂玻璃景深底座） |
| `src/assets/generated/index.ts` | TS 统一导出 | 1,073 B | 具名导出 `loginOrangeGlassStageUrl` 及既有 3D WebP 资产 |

---

## 三、可复用 Vue / SVG 视觉与光学图标组件（`apps/web-next/src/assets/brand/`）

统一入口：[`src/assets/brand/index.ts`](./index.ts)（支持按需具名导入，完整 TypeScript 类型导出）。

| 文件路径（相对 `apps/web-next/`） | ViewBox / 规格 | Raw 字节 | Gzip 字节 | 视觉语义与场景 |
|---|---|---:|---:|---|
| `src/assets/brand/GainosOpticalIcon.vue` | 24 × 24 | — | — | 29 个名称，统一 1.6px 描边，支持 active |
| `src/assets/brand/ChannelBrandIcon.vue` | 24 × 24 | — | — | 8 个渠道，渐变按实例隔离 |
| `src/assets/brand/FileTypeIcon.vue` | 24 × 24 | — | — | 11 种文件后缀或类型 |
| [`src/assets/brand/EntityAvatar.vue`](./EntityAvatar.vue) | 24 / 32 / 40 / 64 | — | — | 公司优先显示标志，缺图时用行业徽标。个人优先显示照片，缺图时用姓名缩写。保留渠道或国家角标 |
| [`src/assets/brand/CompanyEmblemIcon.vue`](./CompanyEmblemIcon.vue) | 24 × 24 | — | — | 13 款工业徽标，1.65 描边，主体用当前颜色的 14% 透明度填充 |
| [`src/assets/brand/company-emblems.ts`](./company-emblems.ts) | TypeScript | — | — | 中英文类别名称、配色、字段提取和分类规则 |
| `src/assets/brand/CatalogShowcaseGraphic.vue` | `264×148` 多图层微场景 | 13,564 B | 3,797 B | **顶部暖杏态势带右侧微场景**：扇形叠放工业画册内页（含精密闸阀 CAD 线稿与 `P.14` 认证标签）+ 悬浮暖橙锚定放大镜胶囊 + 悬浮毛玻璃翡翠合规盾牌小卡 |
| `src/assets/brand/CatalogValvePreviewGraphic.vue` | `220×124` CAD 技术线稿 | 7,832 B | 2,813 B | **右侧抽屉破框浮卡 `画册原页实证 · P.14`**：高精密工业闸阀 CAD 立面剖视线稿 + 暖橙高亮聚焦框（`ISO 9001 · MOQ 500`）+ 右下定制炽橙放大镜小 ICO |
| `src/assets/brand/LoginAtelierBackdrop.vue` | 自适应全屏背板 | 12,422 B | 3,853 B | **登录/入驻右屏日光展台背板**：支持 `sunlit` / `paper`（兼容 `forest`），暖瓷蓝图刻度 + 暖琥珀航线 + 双棱镜盲压水印 |
| `src/assets/brand/EmptyTodayClear.vue` | `220×140` 细线插画 | 6,245 B | 1,929 B | **今日待办清零**（`/today`）：暖瓷水平校准仪 + 炽橙气泡 + 翡翠合规清零戳 |
| `src/assets/brand/EmptyCatalogAtelier.vue` | `220×140` 细线插画 | 6,783 B | 2,010 B | **画册上传与建档**（`/catalog`）：展开工业画册（法兰剖面图）+ 炽橙页级溯源放大镜 |
| `src/assets/brand/EmptySourcingCompass.vue` | `220×140` 细线插画 | 5,440 B | 1,727 B | **全球找客罗盘**（`/sourcing`）：暖石板经纬罗盘 + 炽橙双色指针 + 跨洋贸易航线 |
| `src/assets/brand/EmptyRestrictedSeal.vue` | `220×140` 细线插画 | 4,709 B | 1,644 B | **受限企业安全印章**（`/restricted/*`）：翡翠合规护盾 + 炽橙企业授权钢印 |
| `src/assets/brand/BrandIcons.vue` | `24×24` (`currentColor`) | 5,333 B | 1,893 B | 5 枚兼容单色业务微图标（`EvidenceBadgeIcon` 等），保留 100% 向后兼容 |
| `src/assets/brand/index.ts` | 导出入口 | — | — | 组件与类型 |

---

## 四、组件调用示例

### 1. 工作台线性图标

```vue
<script setup lang="ts">
import { GainosOpticalIcon, type GainosOpticalIconName } from '@/assets/brand'

const navIcons: GainosOpticalIconName[] = [
  'today', 'sourcing', 'buyers', 'contacts', 'inbox',
  'catalog', 'proof', 'shield', 'outreach', 'quotes',
  'handover', 'rules', 'analytics', 'social', 'vault',
  'ai', 'customs', 'web', 'verified', 'customers', 'purchases', 'settings',
  'globe', 'bell', 'tasks', 'copy', 'calendar', 'filter', 'sort',
]
</script>

<template>
  <GainosOpticalIcon name="catalog" :size="20" />
  <GainosOpticalIcon name="shield" :size="24" title="合规护栏" />
</template>
```

### 2. 工作台态势带画册微场景 & 右侧抽屉阀门实证线稿

```vue
<script setup lang="ts">
import {
  CatalogShowcaseGraphic,
  CatalogValvePreviewGraphic,
} from '@/assets/brand'
</script>

<template>
  <!-- 顶部暖杏态势带右侧 -->
  <CatalogShowcaseGraphic
    anchor-label="ISO 9001 已锚定"
    shield-label="合规核验"
    page-label="P.14 认证页"
  />

  <!-- 右侧抽屉破框浮卡 -->
  <CatalogValvePreviewGraphic highlight-text="ISO 9001 · MOQ 500" />
</template>
```

### 3. 登录页日光磨砂玻璃实景底图

```ts
import { loginOrangeGlassStageUrl } from '@/assets/generated'
```

### 4. 公司与个人头像

```vue
<script setup lang="ts">
import { CompanyEmblemIcon, EntityAvatar, resolveCompanyEmblem } from '@/assets/brand'

const emblem = resolveCompanyEmblem({ industry: '液压设备' })
</script>

<template>
  <CompanyEmblemIcon :kind="emblem.kind" :size="24" />
  <EntityAvatar kind="company" name="Nordic Valve GmbH" industry="valves" country="DE" />
  <EntityAvatar kind="person" name="Dr. Anna Becker" src="/photos/anna.webp" badge-channel="email" />
  <EntityAvatar kind="person" name="陈思明" size="sm" />
</template>
```

- 必填 `kind` 和 `name`。公司使用圆角方形，个人使用圆形。`size` 的 `xs`、`sm`、`md`（默认）、`lg` 分别为 24、32、40、64 像素。
- `src` 支持 HTTP、HTTPS 和以单个 `/` 开头的站内路径。缺图、地址无效或加载失败时，上例中的公司头像显示蓝色阀门，个人头像分别显示「AB」「思明」。切换图片地址后会重新加载。`xs` 的中日韩文字只显示首字。
- `badgeChannel`（模板中写作 `badge-channel`）优先显示渠道图标。仅在没有渠道角标时，`md` 和 `lg` 公司头像才会根据 `country` 的 ISO 两字母代码显示国旗。

### 5. 公司徽标的选择与配色

从 `@/assets/brand` 导入 `COMPANY_EMBLEMS`，按 `CompanyEmblemKind` 取出 `CompanyEmblemMeta`。每项包含 `kind`、`palette`、`labelZh` 和 `labelEn`。`AvatarPalette` 对应现有的 `--gs-avatar-*-bg` 和 `--gs-avatar-*-ink`。单独使用 `CompanyEmblemIcon` 时，图形继承文字颜色，语义由外层提供。

| 配色 | 徽标类别 |
|---|---|
| blue | `valve` 阀门与管件、`marine` 船舶海工与港口 |
| teal | `pump` 泵业与液压、`medical` 医疗与实验仪器 |
| violet | `flow` 流体测控与仪表、`chemical` 化工与新材料 |
| warm | `precision` 精密加工与装备、`energy` 能源与电力设备 |
| slate | `distributor` 经销与贸易、`automotive` 汽车与轨交、`enterprise` 实业企业 |
| coral | `machinery` 工业机械制造、`construction` 工程建设与暖通 |

- `v-bind="companyAvatarProps(lead)"` 从已有公司、档案和线索字段提取 `src`、`industry`、`businessModel`、`category`、`attributes`。公司名仍单独传入 `name`。
- `resolveCompanyEmblem` 优先识别经营模式或类别中明确的经销身份，再匹配行业、类别与属性，其次参考其他经营模式和公司名。均无匹配时用 `enterprise`。分类只用于展示。
- `emblem` 可指定类别，真实标志仍优先显示。公司头像的悬停提示和无障碍名称随界面语言显示公司名和类别。
