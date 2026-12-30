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

    <!-- 授权校验暖瓷安全底板 -->
    <rect
      x="20"
      y="14"
      width="180"
      height="112"
      rx="10"
      fill="var(--ga-paper)"
      stroke="var(--ga-grid)"
      stroke-width="1"
    />

    <!-- 克制防伪斜向安全条纹 -->
    <g stroke="var(--ga-grid)" stroke-width="0.8" stroke-opacity="0.7">
      <line x1="30" y1="42" x2="54" y2="22" />
      <line x1="30" y1="54" x2="66" y2="24" />
      <line x1="30" y1="66" x2="66" y2="36" />
      <line x1="30" y1="78" x2="60" y2="53" />
    </g>

    <!-- 四角安全准星 -->
    <g stroke="var(--ga-emerald)" stroke-opacity="0.5" stroke-width="1" stroke-linecap="square">
      <path d="M28 26 V22 H32" />
      <path d="M188 22 H192 V26" />
      <path d="M28 114 V118 H32" />
      <path d="M188 118 H192 V114" />
    </g>

    <line x1="28" y1="68" x2="192" y2="68" stroke="var(--ga-grid)" stroke-width="0.75" stroke-dasharray="2.5 3.5" />

    <!-- 主体：企业级合规建筑护盾（翡翠合规绿 + 暖琥珀内嵌框） -->
    <path
      d="M100 24 L138 35.5 V68.5 C138 92 121.5 107.5 100 115.5 C78.5 107.5 62 92 62 68.5 V35.5 Z"
      fill="var(--ga-paper-sub)"
      stroke="var(--ga-emerald)"
      stroke-width="1.4"
      stroke-linejoin="round"
    />
    <path
      d="M100 30.5 L131.5 40 V68 C131.5 87.5 117.8 100.8 100 108 C82.2 100.8 68.5 87.5 68.5 68 V40 Z"
      fill="var(--ga-paper)"
      stroke="var(--ga-amber)"
      stroke-width="1"
      stroke-opacity="0.78"
      stroke-linejoin="round"
    />

    <!-- 护盾核心：精密授权锁芯 -->
    <path
      d="M92.5 63 V57.5 A7.5 7.5 0 0 1 107.5 57.5 V63"
      stroke="var(--ga-emerald)"
      stroke-width="1.45"
      stroke-linecap="round"
    />
    <rect
      x="87"
      y="63"
      width="26"
      height="21"
      rx="4"
      fill="var(--ga-emerald-soft)"
      stroke="var(--ga-emerald)"
      stroke-width="1.35"
    />
    <circle cx="100" cy="71.5" r="2.2" fill="var(--ga-emerald)" />
    <line x1="100" y1="73.7" x2="100" y2="78.5" stroke="var(--ga-emerald)" stroke-width="1.4" stroke-linecap="round" />

    <!-- 右下破框叠压：国际炽橙 × 琥珀金企业授权钢印 -->
    <g>
      <circle cx="148" cy="88" r="25" fill="var(--ga-paper)" />
      <circle
        cx="148"
        cy="88"
        r="22.5"
        fill="var(--ga-brand-soft)"
        stroke="var(--ga-brand)"
        stroke-width="1.35"
      />
      <circle
        cx="148"
        cy="88"
        r="18"
        stroke="var(--ga-brand)"
        stroke-width="1"
        stroke-dasharray="2.2 2.4"
        stroke-opacity="0.85"
      />
      <line x1="133.5" y1="83.5" x2="162.5" y2="83.5" stroke="var(--ga-brand)" stroke-width="0.9" stroke-opacity="0.7" />
      <line x1="133.5" y1="92.5" x2="162.5" y2="92.5" stroke="var(--ga-brand)" stroke-width="0.9" stroke-opacity="0.7" />
      <polygon
        points="148,80.5 153.5,88 148,95.5 142.5,88"
        fill="var(--ga-paper)"
        stroke="var(--ga-brand)"
        stroke-width="1.25"
        stroke-linejoin="round"
      />
      <circle cx="148" cy="88" r="2" fill="var(--ga-amber)" />
    </g>
  </svg>
</template>

<style scoped>
.ga-illust {
  display: block;
  max-width: 100%;
  height: auto;
  --ga-paper: var(--gain-surface-paper, #FFFDFB);
  --ga-paper-sub: var(--gain-surface-linen, #F8F2EA);
  --ga-grid: var(--gain-border-blueprint, #E6DCD1);
  --ga-emerald: var(--gain-accent-emerald, #059669);
  --ga-emerald-soft: var(--gain-accent-emerald-soft, #ECFDF5);
  --ga-amber: var(--gain-accent-amber, #D97706);
  --ga-brand: var(--gain-brand-primary, #EA580C);
  --ga-brand-soft: var(--gain-brand-soft, #FFF1E6);
}

:global(.dark) .ga-illust,
:global([data-theme='dark']) .ga-illust {
  --ga-paper: var(--gain-surface-paper, #1C1816);
  --ga-paper-sub: var(--gain-surface-linen, #25201D);
  --ga-grid: var(--gain-border-blueprint, #38302B);
  --ga-emerald: var(--gain-accent-emerald, #34D399);
  --ga-emerald-soft: var(--gain-accent-emerald-soft, #0F2E24);
  --ga-amber: var(--gain-accent-amber, #F59E0B);
  --ga-brand: var(--gain-brand-primary, #FB923C);
  --ga-brand-soft: var(--gain-brand-soft, #3B2012);
}
</style>
