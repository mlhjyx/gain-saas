<script setup lang="ts">
defineProps<{ title: string }>();
defineModel<boolean>('open');
</script>

<template>
  <aside class="@container flex min-h-0 min-w-0 flex-col overflow-hidden bg-surface text-ink-primary" :aria-label="title">
    <header class="flex h-12 shrink-0 items-center gap-1 border-b border-border-subtle px-2 @lg:px-4">
      <slot name="header-actions" />
    </header>
    <div class="min-h-0 flex-1 overflow-y-auto px-6 pt-5 pb-8 text-sm"><slot /></div>
  </aside>
</template>
