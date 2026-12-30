<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ name: string; category?: string; productId?: string }>();

const schematic = computed(() => {
  const product = `${props.name} ${props.category ?? ''} ${props.productId ?? ''}`.toLowerCase();
  if (/热泵|空调|hvac|heat[ -]?pump|air conditioner/.test(product)) return 'hvac';
  if (/逆变|储能|配电柜|inverter|storage cabinet|energy storage/.test(product)) return 'cabinet';
  if (/双偏心|double[ -]offset|double[ -]eccentric/.test(product)) return 'offsetButterfly';
  if (/蝶阀|butterfly/.test(product)) return 'butterfly';
  if (/自吸|self[ -]?priming/.test(product)) return 'selfPrimingPump';
  if (/泵|\bpumps?\b/.test(product)) return 'pump';
  if (/调节阀|压力表|调压|仪表|regulat|\bgauge\b|control valve/.test(product)) return 'gauge';
  if (/阀|\bvalves?\b/.test(product)) return 'valve';
  return 'component';
});

const outlines = {
  valve: 'M5 22h6v15H5z M37 22h6v15h-6z M11 26h8l5-3 5 3h8v7h-8l-5 3-5-3h-8z M19 23v-6h10v6 M24 17V9 M14 9h20V5H14z M21 28l6 4m-6 0 6-4',
  butterfly: 'M17 7h14v5H17z M24 12v8 M24 20v17 M17 17l14 21 M7 22h4m26 0h4M7 34h4m26 0h4 M37 28a13 13 0 1 1-26 0 13 13 0 0 1 26 0Z M33 28a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  offsetButterfly: 'M21 9h9v7h-9z M29 9l9-5 2 3-10 6 M25 16v18 M9 18h5l2 3h16l2-3h5v5l-3 2v9l3 2v5h-5l-2-3H16l-2 3H9v-5l3-2v-9l-3-2z M17 26l14 7 M31 26a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
  pump: 'M15 17v-6h12v5c5 2 8 6 8 12v5h6v7H7v-7h5a12 12 0 0 1-2-6c0-4 2-8 5-10Z M13 11V7h16v4z M31 29h12v-8H33 M22 21a6 6 0 1 0 0 12 6 6 0 0 0 0-12Z M22 24v3l3 2',
  selfPrimingPump: 'M5 18h12v-7h13v8l4 4h9v9h-9l-5 4H15l-4-4H5z M17 11V7h13v4 M11 18v14 M35 23v9 M12 36v4h24v-4 M21 21a5 5 0 1 0 0 10 5 5 0 0 0 0-10Z M21 23l2 3-3 2',
  hvac: 'M5 8h38v30H5z M29 8v30 M9 38v3m29-3v3 M33 14h6m-6 5h6m-6 5h6m-6 5h6 M25 23a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z M17 23c-4-6 4-6 0 0 7 0 3 6 0 0-3 6-7 0 0 0',
  cabinet: 'M12 5h24v35H12z M12 29h24 M16 10h16v11H16z M22 32h4m-7 4h10 M16 40v2m16-2v2 M22 13h3l-2 3h3l-2 3',
  gauge: 'M21 23v5 M27 23v5 M13 28h22v6H13z M6 30h7v8H6z M35 30h7v8h-7z M13 34h22v4H13z M24 13l4-4m-9 1-1-1m6-2V6m5 9h2 M24 4a10 10 0 1 1 0 20 10 10 0 0 1 0-20Z',
  component: 'M15 9h18l8 8v14l-8 8H15l-8-8V17z M24 14a10 10 0 1 1 0 20 10 10 0 0 1 0-20Z M24 20a4 4 0 1 1 0 8 4 4 0 0 1 0-8Z M13 15h2m18 0h2M13 33h2m18 0h2',
} as const;
</script>

<template>
  <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
    <path d="M6 43h36M6 41v4m36-4v4" stroke-width="0.9" opacity="0.55" />
    <path :d="outlines[schematic]" stroke-width="1.5" />
  </svg>
</template>
