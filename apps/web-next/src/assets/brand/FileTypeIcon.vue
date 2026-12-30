<script lang="ts">
const files = {
  pdf: ['pdf', 'PDF'],
  xlsx: ['sheet', 'X'],
  xls: ['sheet', 'X'],
  docx: ['word', 'W'],
  doc: ['word', 'W'],
  pptx: ['slides', 'P'],
  ppt: ['slides', 'P'],
  blueprint: ['word', ''],
  cad: ['word', ''],
  txt: ['neutral', 'TXT'],
  md: ['neutral', 'MD'],
} as const;
export type FileTypeName = keyof typeof files;
</script>

<script setup lang="ts">
import { computed } from 'vue';
const props = withDefaults(defineProps<{ name: FileTypeName; size?: number; title?: string }>(), {
  size: 24,
});
const file = computed(() => files[props.name]);
</script>

<template>
  <svg
    :width="size"
    :height="size"
    class="shrink-0"
    viewBox="0 0 24 24"
    :style="{ color: `var(--gs-file-${file[0]})` }"
    :aria-label="title"
    :aria-hidden="!title"
    :role="title ? 'img' : undefined"
  >
    <title v-if="title">{{ title }}</title>
    <path
      d="M5.5 1.5H15L21 7.5V21a1.5 1.5 0 0 1-1.5 1.5h-14A1.5 1.5 0 0 1 4 21V3a1.5 1.5 0 0 1 1.5-1.5Z"
      fill="var(--gs-icon-white)"
      stroke="currentColor"
      stroke-width="1.2"
    />
    <path d="M15 1v6.5h6Z" fill="currentColor" />
    <g v-if="file[1]">
      <rect x=".5" y="9" width="19" height="12" rx="2" fill="currentColor" />
      <text
        x="10"
        y="15.5"
        text-anchor="middle"
        dominant-baseline="central"
        font-weight="800"
        :font-size="file[1].length > 1 ? 7 : 10"
        fill="var(--gs-icon-white)"
      >
        {{ file[1] }}
      </text>
    </g>
    <g v-else>
      <rect x="1" y="8.5" width="21" height="14" rx="1.5" fill="currentColor" />
      <path
        d="M4 11h15v9H4ZM9 11v6m0 3v-1m3-4h7"
        fill="none"
        stroke="var(--gs-icon-white)"
        stroke-width="1.2"
      />
    </g>
  </svg>
</template>
