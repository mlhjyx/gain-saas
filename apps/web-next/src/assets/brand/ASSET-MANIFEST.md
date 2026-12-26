# GainOS 品牌视觉与定制光学图标资产清单（Sunlit Amber-Orange × Warm Porcelain White）

> **设计语言**：**方案 1 · 炽橙暖瓷白（Sunlit Amber-Orange × Warm Porcelain White）**——彻底告别旧森林绿与旧圆 `G`，采用**全新非 G 双棱镜光学标**（前片日光杏橙 `#FB923C→#EA580C`、后片深赤陶橙 `#F97316→#C2410C`、中心交汇发光菱形 `#FFF7ED→#FDBA74`），配合 **19 枚多层半透明几何光学小 ICO**、**日光磨砂玻璃实景底图** 与 **翡翠合规绿 `#059669→#34D399` 核验徽章**。
> **模块化与零冲突护航**：全部 Vue/SVG 组件均为纯内联轻量矢量（零外部字体、零 CDN 图标依赖），且严格使用 Vue 3.5 `useId()` 隔离每个实例的 `<linearGradient>` / `<radialGradient>` / `<clipPath>` / `<filter>` ID，同屏多图标零冲突；全部 10 个源码文件合计仅 **`26.12 KB gzip`**，并支持按需具名导入与单枚图标独立热替换。

---

## 一、静态品牌与浏览器图标资产（`apps/web-next/public/`）

| 文件路径（相对 `apps/web-next/`） | 规格 / 尺寸 | Raw 字节 | Gzip 字节 | 用途与浅/深色适配 |
|---|---|---:|---:|---|
| `public/favicon.svg` | `64×64` 矢量 SVG | 2,157 B | 884 B | 现代浏览器首选矢量标签页图标；纯平无壳双棱镜光学标，浅/深标签栏皆锐利通透 |
| `public/favicon.ico` | 多帧二进制 ICO（`16×16` / `32×32` / `48×48`） | 5,377 B | 5,369 B | 传统浏览器与桌面快捷方式兼容；内含 3 帧 32-bit RGBA PNG-in-ICO 抗锯齿位图 |
| `public/apple-touch-icon.png` | `180×180` RGBA PNG | 21,724 B | — | iOS / Safari 桌面主屏暖瓷白日光品牌图标 |
| `public/icon-192.png` | `192×192` RGBA PNG | 25,614 B | — | Android / PWA 清单标准圆角暖瓷玻璃图标 |
| `public/icon-512.png` | `512×512` RGBA PNG | 131,975 B | — | PWA 启动屏 / 4K 高清圆角暖瓷玻璃品牌图标 |
| `public/logo-mark.svg` | `64×64` 矢量 SVG | 2,828 B | 1,038 B | 纯平无壳双棱镜光学标（带顶沿微光斜棱）；适用于侧栏折叠态、单据水印与徽章 |
| `public/logo-wordmark.svg` | `140×36` 矢量 SVG | 4,810 B | 2,049 B | **浅色底用**：双棱镜光学标 + 暖黑 `#1C1917` 纯矢量瑞士无衬线 `GainOS` 字标 |
| `public/logo-wordmark-dark.svg` | `140×36` 矢量 SVG | 4,571 B | 1,909 B | **深色底用**：提亮双棱镜光学标 + 暖瓷白 `#FAF8F5` 纯矢量 `GainOS` 字标 |

---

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
| `src/assets/brand/GainosOpticalIcon.vue` | `24×24` 多层光学 SVG | 24,863 B | 6,788 B | **19 枚模块化多层半透明几何光学小 ICO**：`today` / `sourcing` / `buyers` / `contacts` / `inbox` / `catalog` / `proof` / `shield` / `outreach` / `quotes` / `handover` / `rules` / `analytics` / `social` / `vault` / `ai` / `customs` / `web` / `verified`；`useId()` 实例隔离梯度 ID |
| `src/assets/brand/CatalogShowcaseGraphic.vue` | `264×148` 多图层微场景 | 13,564 B | 3,797 B | **顶部暖杏态势带右侧微场景**：扇形叠放工业画册内页（含精密闸阀 CAD 线稿与 `P.14` 认证标签）+ 悬浮暖橙锚定放大镜胶囊 + 悬浮毛玻璃翡翠合规盾牌小卡 |
| `src/assets/brand/CatalogValvePreviewGraphic.vue` | `220×124` CAD 技术线稿 | 7,832 B | 2,813 B | **右侧抽屉破框浮卡 `画册原页实证 · P.14`**：高精密工业闸阀 CAD 立面剖视线稿 + 暖橙高亮聚焦框（`ISO 9001 · MOQ 500`）+ 右下定制炽橙放大镜小 ICO |
| `src/assets/brand/LoginAtelierBackdrop.vue` | 自适应全屏背板 | 12,422 B | 3,853 B | **登录/入驻右屏日光展台背板**：支持 `sunlit` / `paper`（兼容 `forest`），暖瓷蓝图刻度 + 暖琥珀航线 + 双棱镜盲压水印 |
| `src/assets/brand/EmptyTodayClear.vue` | `220×140` 细线插画 | 6,245 B | 1,929 B | **今日待办清零**（`/today`）：暖瓷水平校准仪 + 炽橙气泡 + 翡翠合规清零戳 |
| `src/assets/brand/EmptyCatalogAtelier.vue` | `220×140` 细线插画 | 6,783 B | 2,010 B | **画册上传与建档**（`/catalog`）：展开工业画册（法兰剖面图）+ 炽橙页级溯源放大镜 |
| `src/assets/brand/EmptySourcingCompass.vue` | `220×140` 细线插画 | 5,440 B | 1,727 B | **全球找客罗盘**（`/sourcing`）：暖石板经纬罗盘 + 炽橙双色指针 + 跨洋贸易航线 |
| `src/assets/brand/EmptyRestrictedSeal.vue` | `220×140` 细线插画 | 4,709 B | 1,644 B | **受限企业安全印章**（`/restricted/*`）：翡翠合规护盾 + 炽橙企业授权钢印 |
| `src/assets/brand/BrandIcons.vue` | `24×24` (`currentColor`) | 5,333 B | 1,893 B | 5 枚兼容单色业务微图标（`EvidenceBadgeIcon` 等），保留 100% 向后兼容 |
| `src/assets/brand/index.ts` | Barrel 导出 | 830 B | 288 B | 统一具名 re-export 与 `GainosOpticalIconName` / `BrandIconName` 类型导出 |

---

## 四、组件调用示例

### 1. 19 枚定制多层光学小 ICO

```vue
<script setup lang="ts">
import { GainosOpticalIcon, type GainosOpticalIconName } from '@/assets/brand'

const navIcons: GainosOpticalIconName[] = [
  'today', 'sourcing', 'buyers', 'contacts', 'inbox',
  'catalog', 'proof', 'shield', 'outreach', 'quotes',
  'handover', 'rules', 'analytics', 'social', 'vault',
  'ai', 'customs', 'web', 'verified',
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
