<script lang="ts">
const paths = {
  today: 'M5 5h14v14H5z M8 3v4 M16 3v4 M5 9h14 M9 14l2 2 4-4',
  sourcing: 'M16 16l4 4 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  customers: 'M16 20v-1a5 5 0 0 0-10 0v1 M11 14a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M17 7a3 3 0 0 1 0 6 M19 15a4 4 0 0 1 2 4v1',
  inbox: 'M4 5h16l2 8v6H2v-6z M2 13h6l2 3h4l2-3h6',
  purchases: 'M6 3h9l4 4v14H6z M15 3v5h4 M9 12h7 M9 16h7',
  catalog: 'M12 2 21 7v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10 M7 4.8l9 5',
  social: 'M3 10v4h4l9 4V6l-9 4z M7 14l1 5h3l-1-4 M19 9c1 1 1 5 0 6',
  analytics: 'M4 20V4 M4 20h16 M8 17v-5 M12 17V8 M16 17v-7 M20 17V5',
  settings: 'M12 3v2 M12 19v2 M3 12h2 M19 12h2 M5.64 5.64l1.42 1.42 M16.94 16.94l1.42 1.42 M18.36 5.64l-1.42 1.42 M7.06 16.94l-1.42 1.42',
  plus: 'M12 5v14 M5 12h14',
  bell: 'M6 17h12l-1.5-2v-4a4.5 4.5 0 1 0-9 0v4z M10 20h4',
  email: 'M3 5h18v14H3z M3 6l9 7 9-7',
  phone: 'M5 3 8 3l2 4-2 2c1 3 4 6 7 7l2-2 4 2v3c0 1-1 2-2 2C11 20 4 13 3 5c0-1 1-2 2-2z',
  webform: 'M5 3h14v18H5z M8 7h8 M8 11h8 M8 15h5',
  aiSpark: 'M12 3l2.1 6.9L21 12l-6.9 2.1L12 21l-2.1-6.9L3 12l6.9-2.1z',
  filter: 'M4 5h16 M7 10h10 M10 15h4 M12 15v4',
  sort: 'M8 4v15 M5 7l3-3 3 3 M16 20V5 M13 17l3 3 3-3',
  shield: 'M12 3 20 6v5c0 5-3 8-8 10-5-2-8-5-8-10V6z M9 12l2 2 4-4',
  quote: 'M5 5h14v14H5z M8 9h8 M8 12h8 M8 15h5',
  linkedin: 'M5 9v10 M5 5v.1 M9 19V9h4v2c1-2 6-3 6 2v6 M13 13v6',
  whatsapp: 'M5 19l1-3a8 8 0 1 1 3 3z M9 8c0 3 3 6 6 6l1-1 M9 8l1-1 M15 14l1-1',
  chevronLeft: 'M15 5l-7 7 7 7',
  chevronRight: 'M9 5l7 7-7 7',
  chevronDown: 'M5 9l7 7 7-7',
  arrowUpRight: 'M5 19 19 5 M6 5h13v13',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  check: 'M4 12l5 5L20 6',
  x: 'M5 5l14 14 M19 5 5 19',
  send: 'M3 10 21 3l-7 18-3-8z M11 13 21 3',
  globe: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M3 12h18 M12 3c-5 5-5 13 0 18 5-5 5-13 0-18z',
  building: 'M3 21h18 M5 21V3h10v18 M15 9h4v12 M8.5 7h3 M8.5 11h3 M8.5 15h3',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 7v5l3 2',
  sparkles: 'M10 4c1.5 6.5 2 7 8 8.5-6 1.5-6.5 2-8 8.5-1.5-6.5-2-7-8-8.5C8 11 8.5 10.5 10 4z M19 2v6 M16 5h6',
  sliders: 'M3 7h3m5 0h10 M3 17h10m5 0h3 M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0 M18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0',
  panelLeft: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2z M9 4v16',
  dots: 'M5 12h.01 M12 12h.01 M19 12h.01',
  externalLink: 'M14 3h7v7 M21 3 11 13 M10 5H5q-2 0-2 2v12q0 2 2 2h12q2 0 2-2v-5',
  messageSquare: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 3V6a2 2 0 0 1 2-2z M7 9h10 M7 13h6',
  refresh: 'M20 10a8 8 0 0 0-14-3L4 10 M4 5v5h5 M4 14a8 8 0 0 0 14 3l2-3 M20 19v-5h-5',
};
export type GainIconName = keyof typeof paths;
</script>

<script setup lang="ts">
withDefaults(defineProps<{ name: GainIconName; size?: number | string }>(), { size: 20 });
</script>

<template>
  <svg
    :width="size" :height="size" viewBox="0 0 24 24" class="shrink-0"
    fill="none" stroke="currentColor" stroke-width="1.65"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"
  >
    <path :d="paths[name]" :stroke-width="name === 'dots' ? 3 : undefined" />
    <circle v-if="name === 'settings'" cx="12" cy="12" r="5" />
  </svg>
</template>
