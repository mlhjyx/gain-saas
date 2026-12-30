<script setup lang="ts">
import { computed, useId } from 'vue'

const props = withDefaults(
  defineProps<{
    /**
     * 展台材质风格（全面升级为方案 1 · 炽橙暖瓷白）：
     * - 'sunlit' / 'forest': 日光磨砂琥珀橙暖瓷展台（/login 默认主展台，保留 'forest' 键名以 100% 兼容调用方）
     * - 'paper': 暖瓷白瑞士蓝图打样台（/register 入驻路线图右屏，自动适配浅/深色）
     */
    variant?: 'sunlit' | 'paper' | 'forest'
    /** 是否显示顶部瑞士蓝图刻度眉标 */
    showHeaderMeta?: boolean
    /** 是否显示跨洋贸易航线弧线与准星节点 */
    showTradeRoutes?: boolean
    /** 左上角等宽技术眉标文案 */
    eyebrow?: string
    /** 右上角坐标刻度标牌 */
    scaleTag?: string
  }>(),
  {
    variant: 'sunlit',
    showHeaderMeta: true,
    showTradeRoutes: true,
    eyebrow: 'GAINOS · SUNLIT TRADE ATELIER',
    scaleTag: 'GRID 1:100 · VERIFIED',
  },
)

const uid = useId()
const dotPatternId = computed(() => `ga-dots-${uid}`)
const gridPatternId = computed(() => `ga-grid-${uid}`)
const routeGradId = computed(() => `ga-route-${uid}`)
const normalizedVariant = computed(() => (props.variant === 'paper' ? 'paper' : 'sunlit'))
</script>

<template>
  <section
    class="ga-atelier-backdrop"
    :class="[`is-${normalizedVariant}`]"
  >
    <!-- 装饰底层：微印刷网点 + 1px 瑞士蓝图坐标系 + 暖琥珀贸易航线 + 双棱镜盲压水印 -->
    <svg
      class="ga-atelier-canvas"
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 720 840"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      <defs>
        <pattern :id="dotPatternId" width="8" height="8" patternUnits="userSpaceOnUse">
          <circle cx="1.5" cy="1.5" r="0.65" fill="var(--ga-bd-dot)" />
        </pattern>

        <pattern :id="gridPatternId" width="48" height="48" patternUnits="userSpaceOnUse">
          <path
            d="M 48 0 L 0 0 0 48"
            fill="none"
            stroke="var(--ga-bd-grid)"
            stroke-width="1"
          />
          <circle cx="0" cy="0" r="1.15" fill="var(--ga-bd-grid-node)" />
        </pattern>

        <linearGradient :id="routeGradId" x1="60" y1="680" x2="660" y2="140" gradientUnits="userSpaceOnUse">
          <stop offset="0" stop-color="var(--ga-bd-accent)" stop-opacity="0.16" />
          <stop offset="0.48" stop-color="var(--ga-bd-accent)" stop-opacity="0.68" />
          <stop offset="1" stop-color="var(--ga-bd-accent)" stop-opacity="0.22" />
        </linearGradient>
      </defs>

      <!-- Layer 1: 暖瓷微网点与蓝图网格 -->
      <rect width="720" height="840" :fill="`url(#${dotPatternId})`" />
      <rect width="720" height="840" :fill="`url(#${gridPatternId})`" />

      <!-- Layer 2: 边缘精密游标刻度尺 -->
      <g stroke="var(--ga-bd-ruler)" stroke-width="1" stroke-linecap="square">
        <line x1="24" y1="24" x2="696" y2="24" stroke-opacity="0.45" />
        <line x1="96" y1="24" x2="96" y2="32" />
        <line x1="144" y1="24" x2="144" y2="28" />
        <line x1="192" y1="24" x2="192" y2="32" />
        <line x1="240" y1="24" x2="240" y2="28" />
        <line x1="288" y1="24" x2="288" y2="32" />
        <line x1="336" y1="24" x2="336" y2="28" />
        <line x1="384" y1="24" x2="384" y2="32" />
        <line x1="432" y1="24" x2="432" y2="28" />
        <line x1="480" y1="24" x2="480" y2="32" />
        <line x1="528" y1="24" x2="528" y2="28" />
        <line x1="576" y1="24" x2="576" y2="32" />
        <line x1="624" y1="24" x2="624" y2="28" />

        <line x1="24" y1="24" x2="24" y2="816" stroke-opacity="0.45" />
        <line x1="24" y1="144" x2="32" y2="144" />
        <line x1="24" y1="240" x2="29" y2="240" />
        <line x1="24" y1="336" x2="32" y2="336" />
        <line x1="24" y1="432" x2="29" y2="432" />
        <line x1="24" y1="528" x2="32" y2="528" />
        <line x1="24" y1="624" x2="29" y2="624" />
        <line x1="24" y1="720" x2="32" y2="720" />
      </g>

      <!-- Layer 3: 精密贸易航线弧线 + 经纬测绘圆弧 + 港口准星节点 -->
      <g v-if="showTradeRoutes" fill="none">
        <circle
          cx="580"
          cy="180"
          r="240"
          stroke="var(--ga-bd-grid-strong)"
          stroke-width="1"
          stroke-dasharray="3 5"
        />
        <circle
          cx="140"
          cy="700"
          r="210"
          stroke="var(--ga-bd-grid-strong)"
          stroke-width="1"
          stroke-dasharray="2 6"
        />

        <path
          d="M 52 670 C 205 520, 410 315, 660 218"
          :stroke="`url(#${routeGradId})`"
          stroke-width="1.35"
          stroke-dasharray="5 4"
          stroke-linecap="round"
        />
        <path
          d="M 78 726 C 260 660, 480 495, 676 290"
          stroke="var(--ga-bd-route-sub)"
          stroke-width="1"
          stroke-dasharray="2 5"
          stroke-linecap="round"
        />

        <g transform="translate(596, 244)">
          <circle r="18" stroke="var(--ga-bd-accent)" stroke-opacity="0.28" stroke-width="1" />
          <circle r="7" stroke="var(--ga-bd-accent)" stroke-opacity="0.72" stroke-width="1.15" />
          <circle r="2.2" fill="var(--ga-bd-accent)" />
          <line x1="-26" y1="0" x2="-11" y2="0" stroke="var(--ga-bd-accent)" stroke-opacity="0.4" stroke-width="1" />
          <line x1="11" y1="0" x2="26" y2="0" stroke="var(--ga-bd-accent)" stroke-opacity="0.4" stroke-width="1" />
          <line x1="0" y1="-26" x2="0" y2="-11" stroke="var(--ga-bd-accent)" stroke-opacity="0.4" stroke-width="1" />
          <line x1="0" y1="11" x2="0" y2="26" stroke="var(--ga-bd-accent)" stroke-opacity="0.4" stroke-width="1" />
        </g>

        <g transform="translate(118, 602)">
          <circle r="11" stroke="var(--ga-bd-route-sub)" stroke-width="1" />
          <circle r="4.5" stroke="var(--ga-bd-accent)" stroke-opacity="0.65" stroke-width="1.1" />
          <circle r="1.6" fill="var(--ga-bd-accent)" />
        </g>
      </g>

      <!-- Layer 4: 右下角同源非 G 双棱镜光学盲压水印 -->
      <g transform="translate(536, 636) scale(2.4)" opacity="0.075">
        <path
          d="M 21.7 12.7 Q 23.5 10 25.3 12.7 L 37.7 31.3 Q 39.5 34 37.7 36.7 L 25.3 55.3 Q 23.5 58 21.7 55.3 L 9.3 36.7 Q 7.5 34 9.3 31.3 Z"
          fill="var(--ga-bd-watermark)"
        />
        <path
          d="M 38.7 8.7 Q 40.5 6 42.3 8.7 L 54.7 27.3 Q 56.5 30 54.7 32.7 L 42.3 51.3 Q 40.5 54 38.7 51.3 L 26.3 32.7 Q 24.5 30 26.3 27.3 Z"
          fill="var(--ga-bd-watermark)"
          fill-opacity="0.68"
        />
      </g>
    </svg>

    <!-- 四角暖琥珀 L 型精密取景角标 -->
    <span class="ga-corner is-tl" aria-hidden="true" />
    <span class="ga-corner is-tr" aria-hidden="true" />
    <span class="ga-corner is-bl" aria-hidden="true" />
    <span class="ga-corner is-br" aria-hidden="true" />

    <!-- 顶栏精密蓝图眉标 -->
    <header v-if="showHeaderMeta" class="ga-atelier-header">
      <slot name="header">
        <span class="ga-atelier-meta">
          <span class="ga-atelier-dot" aria-hidden="true" />
          {{ eyebrow }}
        </span>
        <span class="ga-atelier-scale">{{ scaleTag }}</span>
      </slot>
    </header>

    <!-- 多层景深真实外贸数据卡片舞台插槽 -->
    <div class="ga-atelier-stage">
      <slot />
    </div>

    <!-- 底部可选注脚插槽 -->
    <footer v-if="$slots.footer" class="ga-atelier-footer">
      <slot name="footer" />
    </footer>
  </section>
</template>

<style scoped>
.ga-atelier-backdrop {
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  width: 100%;
  height: 100%;
  min-height: 480px;
  overflow: hidden;
  isolation: isolate;
}

/* ── Sunlit 变体：日光磨砂琥珀橙 × 暖瓷白（/login 默认主展台） ── */
.ga-atelier-backdrop.is-sunlit {
  background-color: #FAF1E6;
  background-image:
    radial-gradient(66% 56% at 82% 16%, rgba(251, 146, 60, 0.24) 0%, rgba(251, 146, 60, 0) 70%),
    radial-gradient(58% 54% at 14% 88%, rgba(234, 88, 12, 0.14) 0%, rgba(234, 88, 12, 0) 72%),
    linear-gradient(150deg, #FFF8F1 0%, #FCECD9 52%, #F6DFC6 100%);
  color: #1C1917;
  --ga-bd-dot: rgba(124, 45, 18, 0.065);
  --ga-bd-grid: rgba(234, 88, 12, 0.07);
  --ga-bd-grid-strong: rgba(234, 88, 12, 0.14);
  --ga-bd-grid-node: rgba(234, 88, 12, 0.32);
  --ga-bd-ruler: rgba(154, 52, 18, 0.24);
  --ga-bd-accent: #EA580C;
  --ga-bd-route-sub: rgba(120, 113, 108, 0.24);
  --ga-bd-watermark: #EA580C;
  --ga-bd-meta: rgba(68, 64, 60, 0.78);
  --ga-bd-scale: rgba(194, 65, 12, 0.88);
}

/* ── Paper 变体：暖瓷白瑞士蓝图打样台（/register 路线图或日间展台） ── */
.ga-atelier-backdrop.is-paper {
  background-color: #FAF7F2;
  background-image:
    radial-gradient(60% 50% at 84% 14%, rgba(251, 146, 60, 0.12) 0%, rgba(251, 146, 60, 0) 70%),
    radial-gradient(55% 48% at 12% 88%, rgba(217, 119, 6, 0.09) 0%, rgba(217, 119, 6, 0) 72%),
    linear-gradient(155deg, #FFFDFB 0%, #FAF5EE 55%, #F3EBE0 100%);
  color: #1C1917;
  --ga-bd-dot: rgba(28, 25, 23, 0.055);
  --ga-bd-grid: rgba(120, 113, 108, 0.08);
  --ga-bd-grid-strong: rgba(234, 88, 12, 0.12);
  --ga-bd-grid-node: rgba(217, 119, 6, 0.34);
  --ga-bd-ruler: rgba(120, 113, 108, 0.24);
  --ga-bd-accent: #D97706;
  --ga-bd-route-sub: rgba(120, 113, 108, 0.22);
  --ga-bd-watermark: #EA580C;
  --ga-bd-meta: rgba(68, 64, 60, 0.7);
  --ga-bd-scale: rgba(180, 83, 9, 0.88);
}

:global(.dark) .ga-atelier-backdrop.is-sunlit,
:global([data-theme='dark']) .ga-atelier-backdrop.is-sunlit,
:global(.dark) .ga-atelier-backdrop.is-paper,
:global([data-theme='dark']) .ga-atelier-backdrop.is-paper {
  background-color: #171311;
  background-image:
    radial-gradient(62% 52% at 84% 14%, rgba(251, 146, 60, 0.16) 0%, rgba(251, 146, 60, 0) 70%),
    radial-gradient(55% 48% at 12% 88%, rgba(217, 119, 6, 0.11) 0%, rgba(217, 119, 6, 0) 72%),
    linear-gradient(155deg, #1E1815 0%, #171311 55%, #110E0C 100%);
  color: #FAF6F0;
  --ga-bd-dot: rgba(255, 247, 237, 0.06);
  --ga-bd-grid: rgba(255, 237, 213, 0.065);
  --ga-bd-grid-strong: rgba(251, 146, 60, 0.14);
  --ga-bd-grid-node: rgba(251, 146, 60, 0.34);
  --ga-bd-ruler: rgba(255, 237, 213, 0.22);
  --ga-bd-accent: #FB923C;
  --ga-bd-route-sub: rgba(168, 162, 158, 0.24);
  --ga-bd-watermark: #FB923C;
  --ga-bd-meta: rgba(250, 246, 240, 0.72);
  --ga-bd-scale: rgba(253, 186, 116, 0.88);
}

.ga-atelier-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  user-select: none;
  z-index: 0;
}

.ga-corner {
  position: absolute;
  width: 16px;
  height: 16px;
  pointer-events: none;
  z-index: 1;
  opacity: 0.72;
}

.ga-corner.is-tl {
  top: 16px;
  left: 16px;
  border-top: 1.35px solid var(--ga-bd-accent);
  border-left: 1.35px solid var(--ga-bd-accent);
}

.ga-corner.is-tr {
  top: 16px;
  right: 16px;
  border-top: 1.35px solid var(--ga-bd-accent);
  border-right: 1.35px solid var(--ga-bd-accent);
}

.ga-corner.is-bl {
  bottom: 16px;
  left: 16px;
  border-bottom: 1.35px solid var(--ga-bd-accent);
  border-left: 1.35px solid var(--ga-bd-accent);
}

.ga-corner.is-br {
  bottom: 16px;
  right: 16px;
  border-bottom: 1.35px solid var(--ga-bd-accent);
  border-right: 1.35px solid var(--ga-bd-accent);
}

.ga-atelier-header {
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 28px 34px 0;
  font-family: var(--font-mono, 'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, monospace);
  font-size: 11px;
  letter-spacing: 0.08em;
  line-height: 1.4;
}

.ga-atelier-meta {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--ga-bd-meta);
}

.ga-atelier-dot {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background-color: var(--ga-bd-accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--ga-bd-accent) 22%, transparent);
}

.ga-atelier-scale {
  color: var(--ga-bd-scale);
  white-space: nowrap;
}

.ga-atelier-stage {
  position: relative;
  z-index: 2;
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 24px 36px;
}

.ga-atelier-footer {
  position: relative;
  z-index: 2;
  padding: 0 34px 26px;
}
</style>
