<script setup lang="ts">
withDefaults(defineProps<{ size?: number | string }>(), { size: 28 });
</script>

<template>
  <svg :width="size" :height="size" viewBox="0 0 24 24" class="shrink-0" aria-hidden="true" focusable="false">
    <rect width="24" height="24" rx="6" fill="var(--gs-dock-bg)" />
    <path d="M5 17 11 6h3L8 17zm5 0 3.1-5.7H19V17z" fill="var(--gs-dock-ink)" />
    <circle cx="19" cy="5" r="2" fill="#a5a0ff" />
  </svg>
</template>
