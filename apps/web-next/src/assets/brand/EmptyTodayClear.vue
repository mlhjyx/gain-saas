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

    <!-- 暖瓷白蓝图底板与 1px 基准参考线 -->
    <rect
      x="20"
      y="16"
      width="180"
      height="108"
      rx="10"
      fill="var(--ga-paper)"
      stroke="var(--ga-grid)"
      stroke-width="1"
    />
    <g stroke="var(--ga-grid)" stroke-width="0.75" stroke-dasharray="2.5 3.5">
      <line x1="20" y1="74" x2="200" y2="74" />
      <line x1="104" y1="16" x2="104" y2="124" />
    </g>

    <!-- 四角精密取景角标 -->
    <g stroke="var(--ga-amber)" stroke-width="1" stroke-opacity="0.7" stroke-linecap="square">
      <path d="M27 28 V23 H32" />
      <path d="M188 23 H193 V28" />
      <path d="M27 112 V117 H32" />
      <path d="M188 117 H193 V112" />
    </g>

    <!-- 上方弧形归零刻度桥 -->
    <path
      d="M72 48 A42 42 0 0 1 136 48"
      stroke="var(--ga-grid)"
      stroke-width="1"
      stroke-linecap="round"
    />
    <g stroke="var(--ga-ink-muted)" stroke-width="1" stroke-linecap="round">
      <line x1="78" y1="44" x2="80" y2="47.5" />
      <line x1="91" y1="39" x2="92" y2="42.5" />
      <line x1="117" y1="39" x2="116" y2="42.5" />
      <line x1="130" y1="44" x2="128" y2="47.5" />
    </g>
    <!-- 归零中心主刻线（炽橙） -->
    <line x1="104" y1="34" x2="104" y2="42" stroke="var(--ga-brand)" stroke-width="1.5" stroke-linecap="round" />
    <circle cx="104" cy="48" r="2" fill="var(--ga-brand)" />

    <!-- 精密暖瓷水平校准仪主体 -->
    <rect
      x="40"
      y="56"
      width="128"
      height="36"
      rx="6"
      fill="var(--ga-paper-sub)"
      stroke="var(--ga-ink)"
      stroke-width="1.25"
    />
    <line x1="48" y1="62" x2="160" y2="62" stroke="var(--ga-grid)" stroke-width="0.75" />
    <line x1="48" y1="86" x2="160" y2="86" stroke="var(--ga-grid)" stroke-width="0.75" />
    <g stroke="var(--ga-amber)" stroke-width="1" stroke-opacity="0.75">
      <line x1="56" y1="86" x2="56" y2="90" />
      <line x1="64" y1="87.5" x2="64" y2="90" />
      <line x1="72" y1="86" x2="72" y2="90" />
      <line x1="136" y1="86" x2="136" y2="90" />
      <line x1="144" y1="87.5" x2="144" y2="90" />
      <line x1="152" y1="86" x2="152" y2="90" />
    </g>

    <!-- 左右对称校准微螺钉 -->
    <g stroke="var(--ga-ink-muted)" stroke-width="1.1">
      <circle cx="56" cy="74" r="5" fill="var(--ga-paper)" />
      <line x1="53.5" y1="74" x2="58.5" y2="74" />
      <circle cx="152" cy="74" r="5" fill="var(--ga-paper)" />
      <line x1="149.5" y1="74" x2="154.5" y2="74" />
    </g>

    <!-- 中央水平气泡校准玻璃窗（日光杏橙镶边） -->
    <rect
      x="76"
      y="64"
      width="56"
      height="20"
      rx="10"
      fill="var(--ga-brand-soft)"
      stroke="var(--ga-brand)"
      stroke-width="1.2"
    />
    <!-- 居中归零气泡 -->
    <rect
      x="95"
      y="68"
      width="18"
      height="12"
      rx="6"
      fill="var(--ga-brand)"
      fill-opacity="0.22"
      stroke="var(--ga-brand)"
      stroke-width="1.25"
    />
    <line x1="100" y1="71.5" x2="108" y2="71.5" stroke="var(--ga-paper)" stroke-width="1.1" stroke-linecap="round" />
    <line x1="92" y1="64" x2="92" y2="84" stroke="var(--ga-amber)" stroke-width="1" />
    <line x1="116" y1="64" x2="116" y2="84" stroke="var(--ga-amber)" stroke-width="1" />

    <!-- 底部精密标尺底座影线 -->
    <line x1="48" y1="102" x2="160" y2="102" stroke="var(--ga-grid)" stroke-width="1" stroke-linecap="round" />
    <line x1="88" y1="107" x2="120" y2="107" stroke="var(--ga-amber)" stroke-width="1" stroke-opacity="0.65" stroke-linecap="round" />

    <!-- 右上破框叠压：翡翠合规「清零校验」压纹印戳 -->
    <g>
      <circle cx="170" cy="46" r="21" fill="var(--ga-paper)" />
      <circle
        cx="170"
        cy="46"
        r="19"
        fill="var(--ga-emerald-soft)"
        stroke="var(--ga-emerald)"
        stroke-width="1.35"
      />
      <circle
        cx="170"
        cy="46"
        r="15"
        stroke="var(--ga-emerald)"
        stroke-width="0.9"
        stroke-dasharray="2.2 2.2"
        stroke-opacity="0.7"
      />
      <path
        d="M163 46.5 L167.8 51.2 L177.5 41"
        stroke="var(--ga-emerald)"
        stroke-width="1.85"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
      <circle cx="192" cy="31" r="2" fill="var(--ga-brand-light)" />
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
  --ga-emerald: var(--gain-accent-emerald, #059669);
  --ga-emerald-soft: var(--gain-accent-emerald-soft, #ECFDF5);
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
  --ga-emerald: var(--gain-accent-emerald, #34D399);
  --ga-emerald-soft: var(--gain-accent-emerald-soft, #0F2E24);
}
</style>
