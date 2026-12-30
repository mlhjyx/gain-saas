<script setup lang="ts">
import { useId } from 'vue'

withDefaults(
  defineProps<{
    anchorLabel?: string
    shieldLabel?: string
    pageLabel?: string
    width?: number | string
    height?: number | string
    title?: string
  }>(),
  {
    anchorLabel: 'ISO 9001 已锚定',
    shieldLabel: '合规核验',
    pageLabel: 'P.14 认证页',
    width: 264,
    height: 148,
    title: '',
  },
)

const uid = useId()
const id = (suffix: string) => `csg-${uid}-${suffix}`
const refUrl = (suffix: string) => `url(#${id(suffix)})`
</script>

<template>
  <svg
    class="csg-scene"
    xmlns="http://www.w3.org/2000/svg"
    :width="width"
    :height="height"
    viewBox="0 0 264 148"
    fill="none"
    :role="title ? 'img' : undefined"
    :aria-label="title || undefined"
    :aria-hidden="title ? undefined : 'true'"
  >
    <title v-if="title">{{ title }}</title>

    <defs>
      <!-- 柔和暖日光底晕 -->
      <radialGradient :id="id('aura')" cx="50%" cy="50%" r="52%">
        <stop offset="0" stop-color="#FB923C" stop-opacity="0.18" />
        <stop offset="0.6" stop-color="#FDBA74" stop-opacity="0.08" />
        <stop offset="1" stop-color="#FB923C" stop-opacity="0" />
      </radialGradient>

      <!-- 画册主纸页渐变 -->
      <linearGradient :id="id('sheet-main')" x1="78" y1="12" x2="180" y2="136" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="var(--csg-sheet-top)" />
        <stop offset="1" stop-color="var(--csg-sheet-bottom)" />
      </linearGradient>

      <!-- 暖橙锚定胶囊渐变 -->
      <linearGradient :id="id('pill-orange')" x1="146" y1="30" x2="254" y2="58" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="var(--csg-pill-bg-a)" />
        <stop offset="1" stop-color="var(--csg-pill-bg-b)" />
      </linearGradient>

      <!-- 翡翠合规磨砂卡渐变 -->
      <linearGradient :id="id('shield-card')" x1="176" y1="74" x2="242" y2="138" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="var(--csg-emerald-card-a)" />
        <stop offset="1" stop-color="var(--csg-emerald-card-b)" />
      </linearGradient>

      <!-- 翡翠盾牌光学渐变 -->
      <linearGradient :id="id('emerald-grad')" x1="200" y1="84" x2="218" y2="112" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#34D399" />
        <stop offset="0.55" stop-color="#10B981" />
        <stop offset="1" stop-color="#059669" />
      </linearGradient>

      <!-- 炽橙点缀渐变 -->
      <linearGradient :id="id('orange-accent')" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#FB923C" />
        <stop offset="1" stop-color="#EA580C" />
      </linearGradient>

      <!-- 柔和暖影滤镜 -->
      <filter :id="id('shadow-sheet')" x="-12%" y="-10%" width="128%" height="130%">
        <feDropShadow dx="0" dy="4" stdDeviation="4.5" flood-color="#7C2D12" flood-opacity="0.11" />
      </filter>
      <filter :id="id('shadow-float')" x="-16%" y="-16%" width="136%" height="140%">
        <feDropShadow dx="0" dy="5" stdDeviation="5" flood-color="#441706" flood-opacity="0.13" />
      </filter>
    </defs>

    <!-- 背景日光柔晕 -->
    <ellipse cx="136" cy="76" rx="112" ry="62" :fill="refUrl('aura')" />

    <!-- Layer 1A: 左侧扇形叠放画册内页 -->
    <g transform="rotate(-11 72 82)" :filter="refUrl('shadow-sheet')">
      <rect
        x="34"
        y="26"
        width="74"
        height="100"
        rx="4.5"
        fill="var(--csg-sheet-side)"
        stroke="var(--csg-border)"
        stroke-width="0.9"
      />
      <!-- 左页技术抬头与小型阀门缩略框 -->
      <rect x="42" y="35" width="32" height="3.2" rx="1.2" fill="var(--csg-ink-soft)" />
      <rect x="42" y="44" width="26" height="24" rx="2.5" fill="var(--csg-well)" stroke="var(--csg-border)" stroke-width="0.7" />
      <circle cx="55" cy="56" r="6.5" stroke="var(--csg-cad)" stroke-width="1" />
      <line x1="48" y1="56" x2="62" y2="56" stroke="var(--csg-cad)" stroke-width="0.7" />
      <rect x="72" y="46" width="26" height="2.4" rx="1" fill="var(--csg-line)" />
      <rect x="72" y="52" width="22" height="2.4" rx="1" fill="var(--csg-line)" />
      <rect x="72" y="58" width="25" height="2.4" rx="1" fill="var(--csg-line)" />
      <!-- 左页参数表横线 -->
      <g stroke="var(--csg-border)" stroke-width="0.8">
        <line x1="42" y1="78" x2="98" y2="78" />
        <line x1="42" y1="86" x2="98" y2="86" />
        <line x1="42" y1="94" x2="98" y2="94" />
        <line x1="42" y1="102" x2="88" y2="102" />
      </g>
    </g>

    <!-- Layer 1B: 右侧扇形叠放画册内页 -->
    <g transform="rotate(9 178 82)" :filter="refUrl('shadow-sheet')">
      <rect
        x="140"
        y="26"
        width="74"
        height="100"
        rx="4.5"
        fill="var(--csg-sheet-side)"
        stroke="var(--csg-border)"
        stroke-width="0.9"
      />
      <rect x="148" y="36" width="38" height="3" rx="1.2" fill="var(--csg-ink-soft)" />
      <rect x="148" y="45" width="56" height="26" rx="2.5" fill="var(--csg-well)" stroke="var(--csg-border)" stroke-width="0.7" />
      <g stroke="var(--csg-border)" stroke-width="0.8">
        <line x1="148" y1="80" x2="204" y2="80" />
        <line x1="148" y1="88" x2="204" y2="88" />
        <line x1="148" y1="96" x2="196" y2="96" />
      </g>
    </g>

    <!-- Layer 2: 中央主展 P.14 精密阀门工业画册页 -->
    <g :filter="refUrl('shadow-sheet')">
      <rect
        x="76"
        y="12"
        width="102"
        height="122"
        rx="5.5"
        :fill="refUrl('sheet-main')"
        stroke="var(--csg-border-strong)"
        stroke-width="1"
      />

      <!-- 页眉技术栏 + 迷你双棱镜印记 -->
      <rect x="85" y="20" width="36" height="3" rx="1.2" fill="var(--csg-ink-soft)" />
      <rect x="85" y="25.5" width="22" height="2" rx="1" fill="var(--csg-line)" />
      <polygon points="163,20 166.5,24 163,28 159.5,24" :fill="refUrl('orange-accent')" />
      <polygon points="166.5,19 170,23 166.5,27 163,23" fill="#FB923C" fill-opacity="0.85" />
      <line x1="85" y1="31.5" x2="169" y2="31.5" stroke="var(--csg-border)" stroke-width="0.75" />

      <!-- 精密工业闸阀 CAD 剖面线稿 -->
      <g transform="translate(91, 35)">
        <!-- 背景微网格盒 -->
        <rect x="0" y="0" width="72" height="54" rx="3.5" fill="var(--csg-well)" stroke="var(--csg-border)" stroke-width="0.7" />
        <!-- 十字基准轴 -->
        <line x1="36" y1="4" x2="36" y2="50" stroke="var(--csg-axis)" stroke-width="0.65" stroke-dasharray="2.5 2" />
        <line x1="8" y1="37" x2="64" y2="37" stroke="var(--csg-axis)" stroke-width="0.65" stroke-dasharray="2.5 2" />

        <!-- 手轮 -->
        <rect x="20" y="7" width="32" height="3.8" rx="1.9" fill="var(--csg-sheet-top)" stroke="var(--csg-cad)" stroke-width="1.2" />
        <line x1="26" y1="7" x2="26" y2="10.8" stroke="var(--csg-cad)" stroke-width="0.9" />
        <line x1="46" y1="7" x2="46" y2="10.8" stroke="var(--csg-cad)" stroke-width="0.9" />
        <!-- 阀杆与支架 -->
        <rect x="33.5" y="10.8" width="5" height="9" fill="var(--csg-sheet-top)" stroke="var(--csg-cad)" stroke-width="1.05" />
        <path d="M27.5 23.5L31 19.5H41L44.5 23.5Z" fill="var(--csg-sheet-top)" stroke="var(--csg-cad)" stroke-width="1.05" stroke-linejoin="round" />
        <!-- 阀盖法兰 -->
        <rect x="24" y="23.5" width="24" height="3.8" rx="1" fill="var(--csg-sheet-top)" stroke="var(--csg-cad)" stroke-width="1.05" />
        <!-- 阀体与左右管道法兰 -->
        <rect x="13" y="28.5" width="4.8" height="17" rx="1.2" fill="var(--csg-sheet-top)" stroke="var(--csg-cad)" stroke-width="1.15" />
        <rect x="54.2" y="28.5" width="4.8" height="17" rx="1.2" fill="var(--csg-sheet-top)" stroke="var(--csg-cad)" stroke-width="1.15" />
        <path
          d="M17.8 31.5H24.5C26.5 28.5 30 27.3 36 27.3C42 27.3 45.5 28.5 47.5 31.5H54.2V42.5H47.5C45.5 45.5 42 46.7 36 46.7C30 46.7 26.5 45.5 24.5 42.5H17.8Z"
          fill="var(--csg-sheet-top)"
          stroke="var(--csg-cad)"
          stroke-width="1.15"
          stroke-linejoin="round"
        />
        <!-- 阀腔核心圆环 -->
        <circle cx="36" cy="37" r="6.2" fill="var(--csg-cad-fill)" stroke="var(--csg-cad)" stroke-width="1" />
        <circle cx="36" cy="37" r="2.2" fill="var(--csg-cad)" fill-opacity="0.7" />
      </g>

      <!-- 画册下方参数明细条与认证圆戳 -->
      <rect x="85" y="96" width="42" height="2.6" rx="1" fill="var(--csg-ink-soft)" />
      <rect x="85" y="102.5" width="52" height="2" rx="1" fill="var(--csg-line)" />
      <rect x="85" y="108" width="44" height="2" rx="1" fill="var(--csg-line)" />
      <rect x="85" y="113.5" width="34" height="2" rx="1" fill="var(--csg-line)" />
      <circle cx="159" cy="109" r="7.5" fill="var(--csg-well)" stroke="#FB923C" stroke-opacity="0.6" stroke-width="0.95" stroke-dasharray="2 1.6" />
      <circle cx="159" cy="109" r="3" fill="#EA580C" fill-opacity="0.22" />
    </g>

    <!-- Layer 2.5: 左下磨砂页码徽标（P.14 认证页） -->
    <g :filter="refUrl('shadow-float')">
      <rect
        x="38"
        y="107"
        width="72"
        height="24"
        rx="7"
        fill="var(--csg-badge-bg)"
        stroke="var(--csg-border-strong)"
        stroke-width="0.9"
      />
      <text
        x="74"
        y="122.5"
        text-anchor="middle"
        class="csg-badge-text"
      >
        {{ pageLabel }}
      </text>
    </g>

    <!-- Layer 3: 右上悬浮暖橙光学放大镜锚定胶囊（ISO 9001 已锚定） -->
    <g :filter="refUrl('shadow-float')">
      <rect
        x="140"
        y="30"
        width="116"
        height="28"
        rx="14"
        :fill="refUrl('pill-orange')"
        stroke="#FB923C"
        stroke-width="1.1"
      />
      <!-- 内部定制暖橙放大镜微标 -->
      <circle cx="156.5" cy="43.5" r="4.3" stroke="#EA580C" stroke-width="1.5" fill="#FFF7ED" fill-opacity="0.7" />
      <line x1="159.7" y1="46.7" x2="162.4" y2="49.4" stroke="#EA580C" stroke-width="1.7" stroke-linecap="round" />
      <text x="167.5" y="47.8" class="csg-pill-text">
        {{ anchorLabel }}
      </text>
    </g>

    <!-- Layer 4: 右下悬浮毛玻璃翡翠合规盾牌小卡（合规核验） -->
    <g :filter="refUrl('shadow-float')">
      <rect
        x="176"
        y="74"
        width="66"
        height="64"
        rx="12"
        :fill="refUrl('shield-card')"
        stroke="var(--csg-emerald-border)"
        stroke-width="1.05"
      />
      <!-- 翡翠盾牌光学微标 -->
      <path
        d="M209 83.5L218.5 87V94.2C218.5 100.4 214.6 104.8 209 107C203.4 104.8 199.5 100.4 199.5 94.2V87L209 83.5Z"
        :fill="refUrl('emerald-grad')"
      />
      <path
        d="M209 84.5L200.6 87.7V94.1C200.6 99.4 203.9 103.3 209 105.5V84.5Z"
        fill="#ECFDF5"
        fill-opacity="0.32"
      />
      <path
        d="M205 95.1L207.7 97.8L213.4 92"
        stroke="#FFFFFF"
        stroke-width="1.9"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
      <text
        x="209"
        y="126"
        text-anchor="middle"
        class="csg-shield-text"
      >
        {{ shieldLabel }}
      </text>
    </g>
  </svg>
</template>

<style scoped>
.csg-scene {
  display: block;
  max-width: 100%;
  height: auto;
  --csg-sheet-top: #FFFFFF;
  --csg-sheet-bottom: #FCF8F3;
  --csg-sheet-side: #FAF6F0;
  --csg-well: #F7F1E9;
  --csg-border: rgba(214, 199, 184, 0.72);
  --csg-border-strong: rgba(214, 194, 174, 0.92);
  --csg-ink-soft: #78716C;
  --csg-line: #D6CFC7;
  --csg-cad: #57534E;
  --csg-cad-fill: rgba(234, 88, 12, 0.08);
  --csg-axis: rgba(168, 162, 158, 0.65);
  --csg-badge-bg: rgba(255, 252, 248, 0.94);
  --csg-badge-ink: #44403C;
  --csg-pill-bg-a: rgba(255, 248, 240, 0.96);
  --csg-pill-bg-b: rgba(255, 237, 213, 0.94);
  --csg-pill-ink: #7C2D12;
  --csg-emerald-card-a: rgba(242, 253, 248, 0.94);
  --csg-emerald-card-b: rgba(220, 252, 238, 0.88);
  --csg-emerald-border: rgba(52, 211, 153, 0.58);
  --csg-emerald-ink: #065F46;
}

:global(.dark) .csg-scene,
:global([data-theme='dark']) .csg-scene {
  --csg-sheet-top: #26211D;
  --csg-sheet-bottom: #1E1A17;
  --csg-sheet-side: #211D1A;
  --csg-well: #191614;
  --csg-border: rgba(255, 237, 213, 0.12);
  --csg-border-strong: rgba(255, 237, 213, 0.2);
  --csg-ink-soft: #A8A29E;
  --csg-line: #44403C;
  --csg-cad: #D6D3D1;
  --csg-cad-fill: rgba(251, 146, 60, 0.16);
  --csg-axis: rgba(168, 162, 158, 0.35);
  --csg-badge-bg: rgba(38, 33, 29, 0.92);
  --csg-badge-ink: #F5EFE8;
  --csg-pill-bg-a: rgba(67, 32, 15, 0.92);
  --csg-pill-bg-b: rgba(52, 25, 12, 0.94);
  --csg-pill-ink: #FFEDD5;
  --csg-emerald-card-a: rgba(13, 46, 36, 0.92);
  --csg-emerald-card-b: rgba(9, 36, 28, 0.9);
  --csg-emerald-border: rgba(52, 211, 153, 0.36);
  --csg-emerald-ink: #A7F3D0;
}

.csg-badge-text {
  font-family: ui-sans-serif, system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  font-size: 9.5px;
  font-weight: 600;
  fill: var(--csg-badge-ink);
  letter-spacing: 0.01em;
}

.csg-pill-text {
  font-family: ui-sans-serif, system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  font-size: 10px;
  font-weight: 600;
  fill: var(--csg-pill-ink);
}

.csg-shield-text {
  font-family: ui-sans-serif, system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  font-size: 10px;
  font-weight: 600;
  fill: var(--csg-emerald-ink);
}
</style>
