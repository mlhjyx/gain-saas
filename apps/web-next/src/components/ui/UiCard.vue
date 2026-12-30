<script setup lang="ts">
import { cn } from './cn';

defineProps<{ class?: string }>();
</script>

<template>
  <div :class="cn('gs-card min-w-0 text-ink-primary', $props.class)">
    <header v-if="$slots.header" class="border-b border-border-subtle px-5 py-4"><slot name="header" /></header>
    <div class="p-5"><slot /></div>
    <footer v-if="$slots.footer" class="border-t border-border-subtle px-5 py-4"><slot name="footer" /></footer>
  </div>
</template>
