<script setup lang="ts">
import { useId } from 'vue'

withDefaults(
  defineProps<{
    highlightText?: string
    width?: number | string
    height?: number | string
    title?: string
  }>(),
  {
    highlightText: 'ISO 9001 · MOQ 500',
    width: 220,
    height: 124,
    title: '',
  },
)

const uid = useId()
const id = (suffix: string) => `cvp-${uid}-${suffix}`
const refUrl = (suffix: string) => `url(#${id(suffix)})`
</script>

<template>
  <svg
    class="cvp-graphic"
    xmlns="http://www.w3.org/2000/svg"
    :width="width"
    :height="height"
    viewBox="0 0 220 124"
    fill="none"
    :role="title ? 'img' : undefined"
    :aria-label="title || undefined"
    :aria-hidden="title ? undefined : 'true'"
  >
    <title v-if="title">{{ title }}</title>

    <defs>
      <!-- 暖橙高亮聚焦框渐变 -->
      <linearGradient :id="id('focus-bg')" x1="36" y1="60" x2="184" y2="88" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="var(--cvp-focus-a)" />
        <stop offset="1" stop-color="var(--cvp-focus-b)" />
      </linearGradient>

      <!-- 右下定制炽橙放大镜小 ICO 渐变 -->
      <linearGradient :id="id('mag-or')" x1="168" y1="76" x2="192" y2="100" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#FB923C" />
        <stop offset="0.55" stop-color="#EA580C" />
        <stop offset="1" stop-color="#C2410C" />
      </linearGradient>

      <!-- 细微焦点阴影 -->
      <filter :id="id('focus-shadow')" x="-12%" y="-20%" width="128%" height="156%">
        <feDropShadow dx="0" dy="3" stdDeviation="3.5" flood-color="#EA580C" flood-opacity="0.16" />
      </filter>
    </defs>

    <!-- 暖瓷白工程 CAD 图纸底框 -->
    <rect
      x="2"
      y="2"
      width="216"
      height="120"
      rx="10"
      fill="var(--cvp-surface)"
      stroke="var(--cvp-border)"
      stroke-width="1"
    />

    <!-- 四角极细 CAD 定位十字角标 -->
    <g stroke="var(--cvp-tick)" stroke-width="0.85" stroke-linecap="square">
      <path d="M10 15V10H15" />
      <path d="M205 10H210V15" />
      <path d="M10 109V114H15" />
      <path d="M205 114H210V109" />
    </g>

    <!-- 精密工程中心轴线 -->
    <g stroke="var(--cvp-axis)" stroke-width="0.75" stroke-dasharray="4 3">
      <line x1="110" y1="9" x2="110" y2="115" />
      <line x1="28" y1="80" x2="192" y2="80" />
    </g>

    <!-- 高精密工业闸阀 CAD 技术线稿（立面剖视） -->
    <g stroke="var(--cvp-cad)" stroke-linecap="round" stroke-linejoin="round">
      <!-- 顶部手轮与轮辐 -->
      <rect x="70" y="15" width="80" height="7.5" rx="3.75" fill="var(--cvp-cad-fill)" stroke-width="1.25" />
      <line x1="74" y1="18.75" x2="146" y2="18.75" stroke-width="0.7" stroke-opacity="0.55" />
      <!-- 手轮顶部紧固螺母 -->
      <rect x="104.5" y="11.5" width="11" height="3.5" rx="1" fill="var(--cvp-surface)" stroke-width="1.05" />
      <!-- 手轮支架斜辐 -->
      <path d="M84 22.5L96 31.5M136 22.5L124 31.5M101 22.5L103 31.5M119 22.5L117 31.5" stroke-width="1" />

      <!-- 升降螺杆与螺纹细线 -->
      <rect x="104.5" y="22.5" width="11" height="23" fill="var(--cvp-surface)" stroke-width="1.15" />
      <g stroke-width="0.7" stroke-opacity="0.65">
        <line x1="104.5" y1="26.5" x2="115.5" y2="26.5" />
        <line x1="104.5" y1="30" x2="115.5" y2="30" />
        <line x1="104.5" y1="33.5" x2="115.5" y2="33.5" />
        <line x1="104.5" y1="37" x2="115.5" y2="37" />
        <line x1="104.5" y1="40.5" x2="115.5" y2="40.5" />
      </g>

      <!-- 填料压盖与支架轭部 -->
      <rect x="93" y="45.5" width="34" height="5.5" rx="1.4" fill="var(--cvp-cad-fill)" stroke-width="1.1" />
      <path d="M96 51L91 58H129L124 51Z" fill="var(--cvp-surface)" stroke-width="1.1" />

      <!-- 中法兰螺栓连接盘 -->
      <rect x="82" y="58" width="56" height="6.2" rx="1.5" fill="var(--cvp-cad-fill)" stroke-width="1.2" />
      <!-- 中法兰双侧六角螺栓 -->
      <rect x="86.5" y="55.2" width="4.5" height="2.8" fill="var(--cvp-surface)" stroke-width="0.9" />
      <rect x="129" y="55.2" width="4.5" height="2.8" fill="var(--cvp-surface)" stroke-width="0.9" />

      <!-- 左右 ANSI/DIN 管道法兰 -->
      <rect x="51" y="58" width="8.5" height="44" rx="1.8" fill="var(--cvp-cad-fill)" stroke-width="1.25" />
      <rect x="160.5" y="58" width="8.5" height="44" rx="1.8" fill="var(--cvp-cad-fill)" stroke-width="1.25" />
      <!-- 法兰凸面与螺栓孔 -->
      <line x1="59.5" y1="65" x2="65" y2="65" stroke-width="1" />
      <line x1="59.5" y1="95" x2="65" y2="95" stroke-width="1" />
      <line x1="155" y1="65" x2="160.5" y2="65" stroke-width="1" />
      <line x1="155" y1="95" x2="160.5" y2="95" stroke-width="1" />
      <line x1="51" y1="67" x2="59.5" y2="67" stroke-width="0.85" />
      <line x1="51" y1="93" x2="59.5" y2="93" stroke-width="0.85" />
      <line x1="160.5" y1="67" x2="169" y2="67" stroke-width="0.85" />
      <line x1="160.5" y1="93" x2="169" y2="93" stroke-width="0.85" />

      <!-- 铸钢阀体主廓线 -->
      <path
        d="M59.5 68.5H77C81.5 64.5 91 64.2 110 64.2C129 64.2 138.5 64.5 143 68.5H160.5V91.5H143C137 98.5 126.5 103.5 110 103.5C93.5 103.5 83 98.5 77 91.5H59.5Z"
        fill="var(--cvp-surface)"
        stroke-width="1.2"
      />
      <!-- 阀腔内部弧线与流道示意 -->
      <path
        d="M84 91C90 96.5 99 98.8 110 98.8C121 98.8 130 96.5 136 91"
        stroke-width="0.9"
        stroke-opacity="0.65"
      />
      <circle cx="110" cy="80" r="14" stroke-width="0.9" stroke-dasharray="2.5 2" stroke-opacity="0.55" />
    </g>

    <!-- 右下破框高亮：暖橙页级实证聚焦框（ISO 9001 · MOQ 500） -->
    <g :filter="refUrl('focus-shadow')">
      <rect
        x="38"
        y="61"
        width="144"
        height="27"
        rx="6.5"
        :fill="refUrl('focus-bg')"
        stroke="#F97316"
        stroke-width="1.35"
      />
      <text
        x="110"
        y="78.5"
        text-anchor="middle"
        class="cvp-focus-text"
      >
        {{ highlightText }}
      </text>
    </g>

    <!-- 聚焦框右下角：定制炽橙光学放大镜小 ICO 徽章 -->
    <g :filter="refUrl('focus-shadow')">
      <circle cx="179" cy="88" r="11.5" :fill="refUrl('mag-or')" stroke="var(--cvp-surface)" stroke-width="1.8" />
      <!-- 顶部光学反光弧 -->
      <path d="M172.5 81.5A8.8 8.8 0 0 1 182.5 79.4" stroke="#FFF7ED" stroke-opacity="0.58" stroke-width="1.15" stroke-linecap="round" />
      <!-- 纯白放大镜图标 -->
      <circle cx="177.8" cy="86.8" r="3.8" stroke="#FFFFFF" stroke-width="1.55" />
      <line x1="180.6" y1="89.6" x2="183.5" y2="92.5" stroke="#FFFFFF" stroke-width="1.75" stroke-linecap="round" />
    </g>
  </svg>
</template>

<style scoped>
.cvp-graphic {
  display: block;
  max-width: 100%;
  height: auto;
  --cvp-surface: #FFFDFB;
  --cvp-border: rgba(214, 199, 184, 0.78);
  --cvp-tick: rgba(168, 162, 158, 0.72);
  --cvp-axis: rgba(168, 162, 158, 0.48);
  --cvp-cad: #57534E;
  --cvp-cad-fill: #F7F2EC;
  --cvp-focus-a: rgba(255, 245, 232, 0.9);
  --cvp-focus-b: rgba(255, 234, 210, 0.88);
  --cvp-focus-ink: #9A3412;
}

:global(.dark) .cvp-graphic,
:global([data-theme='dark']) .cvp-graphic {
  --cvp-surface: #1F1B18;
  --cvp-border: rgba(255, 237, 213, 0.14);
  --cvp-tick: rgba(168, 162, 158, 0.45);
  --cvp-axis: rgba(168, 162, 158, 0.28);
  --cvp-cad: #D6D3D1;
  --cvp-cad-fill: #2A2521;
  --cvp-focus-a: rgba(74, 34, 14, 0.9);
  --cvp-focus-b: rgba(58, 26, 11, 0.92);
  --cvp-focus-ink: #FFEDD5;
}

.cvp-focus-text {
  font-family: var(--font-mono, 'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, monospace);
  font-size: 11px;
  font-weight: 600;
  fill: var(--cvp-focus-ink);
  letter-spacing: 0.02em;
}
</style>
