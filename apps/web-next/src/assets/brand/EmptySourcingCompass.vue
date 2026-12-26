<script setup lang="ts">
withDefaults(
  defineProps<{
    width?: number | string
    height?: number | string
    title?: string
  }>(),
  {
    width: 220,
    height: 140,
    title: '',
  },
)
</script>

<template>
  <svg
    class="ga-illust"
    xmlns="http://www.w3.org/2000/svg"
    :width="width"
    :height="height"
    viewBox="0 0 220 140"
    fill="none"
    :role="title ? 'img' : undefined"
    :aria-label="title || undefined"
    :aria-hidden="title ? undefined : 'true'"
  >
    <title v-if="title">{{ title }}</title>

    <!-- 暖瓷测绘底板 -->
    <rect
      x="18"
      y="14"
      width="184"
      height="112"
      rx="10"
      fill="var(--ga-paper)"
      stroke="var(--ga-grid)"
      stroke-width="1"
    />

    <!-- 背景经纬弧线 -->
    <g stroke="var(--ga-slate)" stroke-opacity="0.18" stroke-width="0.9">
      <ellipse cx="106" cy="70" rx="68" ry="26" />
      <ellipse cx="106" cy="70" rx="26" ry="50" />
      <line x1="28" y1="70" x2="188" y2="70" stroke-dasharray="2.5 3.5" />
      <line x1="106" y1="18" x2="106" y2="122" stroke-dasharray="2.5 3.5" />
    </g>

    <!-- 精密经纬测绘罗盘外环 -->
    <circle cx="106" cy="70" r="44" fill="var(--ga-paper-sub)" fill-opacity="0.72" stroke="var(--ga-slate)" stroke-width="1.35" />
    <circle cx="106" cy="70" r="38" stroke="var(--ga-grid)" stroke-width="0.85" />
    <circle cx="106" cy="70" r="27" stroke="var(--ga-brand)" stroke-width="0.9" stroke-dasharray="2.5 3" stroke-opacity="0.45" />

    <!-- 四向主刻度与 45° 辅刻度 -->
    <g stroke="var(--ga-slate)" stroke-width="1.25" stroke-linecap="round">
      <line x1="106" y1="26" x2="106" y2="33" />
      <line x1="106" y1="107" x2="106" y2="114" />
      <line x1="62" y1="70" x2="69" y2="70" />
      <line x1="143" y1="70" x2="150" y2="70" />
    </g>
    <g stroke="var(--ga-amber)" stroke-width="1" stroke-linecap="round" stroke-opacity="0.82">
      <line x1="75" y1="39" x2="79" y2="43" />
      <line x1="137" y1="39" x2="133" y2="43" />
      <line x1="75" y1="101" x2="79" y2="97" />
      <line x1="137" y1="101" x2="133" y2="97" />
    </g>

    <!-- 北向方位菱标（国际炽橙） -->
    <polygon points="106,19 109,23 106,25 103,23" fill="var(--ga-brand)" />

    <!-- 精密双色罗盘指针（指向东北 38° 海外目标航向） -->
    <g transform="rotate(38 106 70)">
      <polygon
        points="106,40 112,70 106,66 100,70"
        fill="var(--ga-brand)"
        stroke="var(--ga-brand)"
        stroke-width="0.8"
        stroke-linejoin="round"
      />
      <polygon
        points="106,100 112,70 106,74 100,70"
        fill="var(--ga-brand-soft)"
        stroke="var(--ga-slate)"
        stroke-width="1.25"
        stroke-linejoin="round"
      />
    </g>
    <circle cx="106" cy="70" r="4.5" fill="var(--ga-paper)" stroke="var(--ga-ink)" stroke-width="1.25" />
    <circle cx="106" cy="70" r="1.6" fill="var(--ga-brand)" />

    <!-- 跨洋贸易航线弧线 -->
    <path
      d="M44 96 C66 56, 122 36, 174 42"
      stroke="var(--ga-brand)"
      stroke-width="1.25"
      stroke-dasharray="3.5 3"
      stroke-linecap="round"
    />
    <path
      d="M44 96 C84 108, 144 98, 178 82"
      stroke="var(--ga-amber)"
      stroke-width="1.15"
      stroke-dasharray="2.5 3"
      stroke-linecap="round"
      stroke-opacity="0.85"
    />

    <!-- 启运节点（左下） -->
    <circle cx="44" cy="96" r="4" fill="var(--ga-paper)" stroke="var(--ga-slate)" stroke-width="1.35" />
    <circle cx="44" cy="96" r="1.5" fill="var(--ga-slate)" />

    <!-- 目标买家信号节点 1（右上：炽橙高意向脉冲环） -->
    <circle cx="174" cy="42" r="12" fill="var(--ga-brand-soft)" stroke="var(--ga-brand)" stroke-width="0.9" stroke-opacity="0.5" />
    <circle cx="174" cy="42" r="6.5" fill="var(--ga-paper)" stroke="var(--ga-brand)" stroke-width="1.35" />
    <circle cx="174" cy="42" r="2.5" fill="var(--ga-brand)" />

    <!-- 目标买家信号节点 2（右中：琥珀信号节点） -->
    <circle cx="178" cy="82" r="8.5" fill="var(--ga-amber-soft)" stroke="var(--ga-amber)" stroke-width="0.9" stroke-opacity="0.55" />
    <circle cx="178" cy="82" r="4.5" fill="var(--ga-paper)" stroke="var(--ga-amber)" stroke-width="1.3" />
    <circle cx="178" cy="82" r="1.7" fill="var(--ga-amber)" />
  </svg>
</template>

<style scoped>
.ga-illust {
  display: block;
  max-width: 100%;
  height: auto;
  --ga-paper: var(--gain-surface-paper, #FFFDFB);
  --ga-paper-sub: var(--gain-surface-linen, #F8F2EA);
  --ga-ink: var(--gain-ink-primary, #1C1917);
  --ga-grid: var(--gain-border-blueprint, #E6DCD1);
  --ga-brand: var(--gain-brand-primary, #EA580C);
  --ga-brand-soft: var(--gain-brand-soft, #FFF1E6);
  --ga-amber: var(--gain-accent-amber, #D97706);
  --ga-amber-soft: var(--gain-accent-amber-soft, #FEF3C7);
  --ga-slate: var(--gain-accent-slate, #57534E);
}

:global(.dark) .ga-illust,
:global([data-theme='dark']) .ga-illust {
  --ga-paper: var(--gain-surface-paper, #1C1816);
  --ga-paper-sub: var(--gain-surface-linen, #25201D);
  --ga-ink: var(--gain-ink-primary, #FAF6F0);
  --ga-grid: var(--gain-border-blueprint, #38302B);
  --ga-brand: var(--gain-brand-primary, #FB923C);
  --ga-brand-soft: var(--gain-brand-soft, #3B2012);
  --ga-amber: var(--gain-accent-amber, #F59E0B);
  --ga-amber-soft: var(--gain-accent-amber-soft, #332512);
  --ga-slate: var(--gain-accent-slate, #A8A29E);
}
</style>
