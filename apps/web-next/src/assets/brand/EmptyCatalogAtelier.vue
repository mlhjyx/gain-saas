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

    <!-- 暖瓷打样台底板 -->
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
    <g stroke="var(--ga-grid)" stroke-width="0.65" stroke-opacity="0.72">
      <line x1="18" y1="42" x2="202" y2="42" />
      <line x1="18" y1="98" x2="202" y2="98" />
      <line x1="110" y1="14" x2="110" y2="126" stroke-dasharray="2 3" />
    </g>

    <!-- 摊开的工业产品画册底层纸厚叠边 -->
    <path
      d="M36 36 C58 32, 86 32, 110 39 C134 32, 162 32, 184 36 V101 C162 97, 134 97, 110 104 C86 97, 58 97, 36 101 Z"
      fill="var(--ga-paper-sub)"
      stroke="var(--ga-grid)"
      stroke-width="1"
    />
    <!-- 摊开的工业产品画册主展开页 -->
    <path
      d="M39 32 C60 28, 88 28, 110 35 C132 28, 160 28, 181 32 V96 C160 92, 132 92, 110 99 C88 92, 60 92, 39 96 Z"
      fill="var(--ga-paper)"
      stroke="var(--ga-ink)"
      stroke-width="1.25"
      stroke-linejoin="round"
    />
    <!-- 中缝书脊线 -->
    <line x1="110" y1="35" x2="110" y2="99" stroke="var(--ga-ink)" stroke-width="1.15" />

    <!-- 左页：工业参数蓝图与页码索引 -->
    <rect x="49" y="42" width="24" height="5" rx="1.5" fill="var(--ga-slate)" fill-opacity="0.85" />
    <g stroke="var(--ga-ink-muted)" stroke-width="1.1" stroke-linecap="round">
      <line x1="49" y1="54" x2="96" y2="54" />
      <line x1="49" y1="61" x2="88" y2="61" />
      <line x1="49" y1="68" x2="93" y2="68" />
    </g>
    <!-- 左页炽橙规格锚定框 -->
    <rect
      x="49"
      y="75"
      width="48"
      height="13"
      rx="2.5"
      fill="var(--ga-brand-soft)"
      stroke="var(--ga-brand)"
      stroke-width="0.95"
    />
    <line x1="54" y1="81.5" x2="72" y2="81.5" stroke="var(--ga-brand)" stroke-width="1.2" stroke-linecap="round" />
    <rect x="81" y="79" width="11" height="5" rx="1.2" fill="var(--ga-amber)" fill-opacity="0.78" />

    <!-- 右页：精密机械法兰剖面图 -->
    <g stroke="var(--ga-slate)" stroke-width="1.1">
      <circle cx="145" cy="62" r="19" fill="var(--ga-slate-soft)" fill-opacity="0.7" />
      <circle cx="145" cy="62" r="11" fill="var(--ga-paper)" />
      <circle cx="145" cy="62" r="4.5" stroke="var(--ga-brand)" />
      <line x1="122" y1="62" x2="168" y2="62" stroke-width="0.75" stroke-dasharray="2 2" />
      <line x1="145" y1="39" x2="145" y2="85" stroke-width="0.75" stroke-dasharray="2 2" />
    </g>
    <g fill="var(--ga-ink-muted)">
      <circle cx="145" cy="47.2" r="1.4" />
      <circle cx="145" cy="76.8" r="1.4" />
      <circle cx="130.2" cy="62" r="1.4" />
      <circle cx="159.8" cy="62" r="1.4" />
    </g>

    <!-- 底部精密 1px 暖琥珀游标刻度尺 -->
    <rect
      x="34"
      y="108"
      width="116"
      height="10"
      rx="2"
      fill="var(--ga-paper-sub)"
      stroke="var(--ga-amber)"
      stroke-width="1"
    />
    <g stroke="var(--ga-amber)" stroke-width="0.9">
      <line x1="44" y1="108" x2="44" y2="114" />
      <line x1="52" y1="108" x2="52" y2="112" />
      <line x1="60" y1="108" x2="60" y2="114" />
      <line x1="68" y1="108" x2="68" y2="112" />
      <line x1="76" y1="108" x2="76" y2="114" />
      <line x1="84" y1="108" x2="84" y2="112" />
      <line x1="92" y1="108" x2="92" y2="114" />
      <line x1="100" y1="108" x2="100" y2="112" />
      <line x1="108" y1="108" x2="108" y2="114" />
      <line x1="116" y1="108" x2="116" y2="112" />
      <line x1="124" y1="108" x2="124" y2="114" />
      <line x1="132" y1="108" x2="132" y2="112" />
      <line x1="140" y1="108" x2="140" y2="114" />
    </g>

    <!-- 前景破框叠层：国际炽橙页级溯源放大镜 -->
    <g>
      <path
        d="M167.5 87.5 L186 106"
        stroke="var(--ga-brand)"
        stroke-width="5.2"
        stroke-linecap="round"
      />
      <path
        d="M167.5 87.5 L186 106"
        stroke="var(--ga-paper)"
        stroke-opacity="0.32"
        stroke-width="1.2"
        stroke-linecap="round"
      />
      <circle cx="152" cy="72" r="21" fill="var(--ga-paper)" fill-opacity="0.92" />
      <circle cx="152" cy="72" r="20" stroke="var(--ga-brand)" stroke-width="2" />
      <circle cx="152" cy="72" r="16.5" stroke="var(--ga-brand-light)" stroke-width="0.75" stroke-opacity="0.78" />
      <line x1="141" y1="72" x2="163" y2="72" stroke="var(--ga-brand)" stroke-width="1" stroke-opacity="0.62" />
      <line x1="152" y1="61" x2="152" y2="83" stroke="var(--ga-brand)" stroke-width="1" stroke-opacity="0.62" />
      <circle cx="152" cy="72" r="5" fill="var(--ga-brand-soft)" stroke="var(--ga-brand)" stroke-width="1.35" />
      <circle cx="152" cy="72" r="1.8" fill="var(--ga-brand)" />
      <path
        d="M140.5 63.5 A14 14 0 0 1 151 58.5"
        stroke="var(--ga-brand-light)"
        stroke-width="1.2"
        stroke-linecap="round"
      />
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
  --ga-ink: var(--gain-ink-primary, #1C1917);
  --ga-ink-muted: var(--gain-ink-muted, #78716C);
  --ga-grid: var(--gain-border-blueprint, #E6DCD1);
  --ga-brand: var(--gain-brand-primary, #EA580C);
  --ga-brand-light: var(--gain-brand-light, #FB923C);
  --ga-brand-soft: var(--gain-brand-soft, #FFF1E6);
  --ga-amber: var(--gain-accent-amber, #D97706);
  --ga-slate: var(--gain-accent-slate, #57534E);
  --ga-slate-soft: var(--gain-accent-slate-soft, #F3EEE8);
}

:global(.dark) .ga-illust,
:global([data-theme='dark']) .ga-illust {
  --ga-paper: var(--gain-surface-paper, #1C1816);
  --ga-paper-sub: var(--gain-surface-linen, #25201D);
  --ga-ink: var(--gain-ink-primary, #FAF6F0);
  --ga-ink-muted: var(--gain-ink-muted, #A8A29E);
  --ga-grid: var(--gain-border-blueprint, #38302B);
  --ga-brand: var(--gain-brand-primary, #FB923C);
  --ga-brand-light: var(--gain-brand-light, #FDBA74);
  --ga-brand-soft: var(--gain-brand-soft, #3B2012);
  --ga-amber: var(--gain-accent-amber, #F59E0B);
  --ga-slate: var(--gain-accent-slate, #A8A29E);
  --ga-slate-soft: var(--gain-accent-slate-soft, #2C2622);
}
</style>
