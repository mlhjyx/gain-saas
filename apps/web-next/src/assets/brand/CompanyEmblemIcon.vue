<script lang="ts">
import type { CompanyEmblemKind } from './company-emblems';

// Tint only the closed volume so the detail strokes stay crisp at small sizes.
const emblems: Record<CompanyEmblemKind, { volume: string; detail: string }> = {
  valve: {
    volume: 'M6 14a6 6 0 1 0 12 0 6 6 0 1 0-12 0Z',
    detail: 'M8 3.5h8M12 3.5V8M2 9.5v9m20-9v9M2 11h4.8M2 17h4.8m10.4-6H22m-4.8 6H22M10 16l4-4',
  },
  pump: {
    volume: 'M11 4h10v4.5h-2.5A8.5 8.5 0 1 1 11 4Z',
    detail: 'M21 3v6.5M11 13c-1.7-2-1.2-4.1 1.1-5.2M11 13c2.6-.5 4.1 1 4 3.6M11 13c-.9 2.5-2.9 3.1-5 1.6',
  },
  flow: {
    volume: 'M2.5 12a9.5 9.5 0 1 0 19 0 9.5 9.5 0 1 0-19 0Z',
    detail: 'M3.3 15.8q4.3-2.9 8.7 0t8.7 0M6 11a6.2 6.2 0 0 1 6-5M11 12.5l5-5',
  },
  precision: {
    volume: 'M10 2h4l.6 2.9 2.2 1.3 2.9-.9 2 3.4-2.2 2v2.6l2.2 2-2 3.4-2.9-.9-2.2 1.3L14 22h-4l-.6-2.9-2.2-1.3-2.9.9-2-3.4 2.2-2v-2.6l-2.2-2 2-3.4 2.9.9 2.2-1.3Z',
    detail: 'M8 12a4 4 0 1 0 8 0 4 4 0 1 0-8 0ZM12 6.5V8m0 8v1.5M6.5 12H8m8 0h1.5',
  },
  distributor: {
    volume: 'M12 5.5 18 9v6l-6 3.5L6 15V9Z',
    detail: 'M6 9l6 3.3L18 9m-6 3.3v6.2M2 12A10 10 0 0 1 8 2.8M4.5 2.3 8 2.8 7 6M22 12a10 10 0 0 1-6 9.2m3.5.5-3.5-.5 1-3.2',
  },
  machinery: {
    volume: 'M2.5 21V10.5L9 6v5l6.5-4.5V12H17l.5-9H21l.5 18Z',
    detail: 'M6 16.5h2m3 0h2m3 0h2',
  },
  energy: {
    volume: 'M13.5 4.5 6.8 13H11l-.5 6.5 6.7-8.5H13Z',
    detail: 'M9.5 2.3A10 10 0 0 0 2.3 14.5M14.5 2.3a10 10 0 0 1 7.2 12.2M4.8 19a10 10 0 0 0 14.4 0',
  },
  automotive: {
    volume: 'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0ZM5.5 12a6.5 6.5 0 1 1 13 0 6.5 6.5 0 1 1-13 0Z',
    detail: 'M12 5.5V10m6.2 0-4.3 1.4m1.9 5.9-2.6-3.7m-5 3.7 2.6-3.7M5.8 10l4.3 1.4M10 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z',
  },
  chemical: {
    volume: 'M12 5.5 17.7 8.8v6.4L12 18.5l-5.7-3.3V8.8Z',
    detail: 'M9.5 10.5v3M17.7 8.8l1.7-2.6M6.3 15.2l-1.7 2.6M18 4.5a2 2 0 1 0 4 0 2 2 0 1 0-4 0ZM2 19.5a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z',
  },
  medical: {
    volume: 'M7 3h10l4 4v6.5Q21 18 12 22 3 18 3 13.5V7Z',
    detail: 'M10.3 7h3.4v3.2H17v3.4h-3.3V17h-3.4v-3.4H7v-3.4h3.3Z',
  },
  marine: {
    volume: 'M9.2 5a2.8 2.8 0 1 0 5.6 0 2.8 2.8 0 1 0-5.6 0Z',
    detail: 'M12 7.8V22M7.5 11h9M2.5 13Q4 20 12 22q8-2 9.5-9M2 16.5l.5-3.5 3.3 1.5M22 16.5l-.5-3.5-3.3 1.5',
  },
  construction: {
    volume: 'M8 3h8l2.5 18h-13Z',
    detail: 'M5 3h14M3 21h18M8 3l9.25 9H6.75L16 3M6.75 12l11.75 9M17.25 12 5.5 21',
  },
  enterprise: {
    volume: 'M3.5 21V6L14 2.5V21Z',
    detail: 'M14 8l6.5 2v11H14M7.5 9H10m-2.5 4H10m-2.5 4H10',
  },
};
</script>

<script setup lang="ts">
withDefaults(defineProps<{ kind: CompanyEmblemKind; size?: number | string }>(), { size: 24 });
</script>

<template>
  <svg
    class="shrink-0"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.65"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path :d="emblems[kind].volume" fill="currentColor" fill-opacity="0.14" stroke="none" />
    <path :d="emblems[kind].volume" />
    <path :d="emblems[kind].detail" />
  </svg>
</template>
