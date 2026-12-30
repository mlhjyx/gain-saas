<script setup lang="ts">

defineProps<{ title: string; subtitle?: string }>();
</script>

<template>
  <header class="-mt-4 mb-5 sm:-mt-5">
    <div class="relative mt-5 mb-3 inline-flex rounded-2xl bg-surface p-1 ring-2 ring-brand-border leading-none" :class="{ 'rounded-full': !!$slots.channel }">
      <slot />
    </div>
    <h3 class="font-display text-[22px] font-semibold leading-tight tracking-[-.025em] text-ink-primary [overflow-wrap:anywhere]">{{ title }}</h3>
    <p v-if="subtitle" class="mt-1.5 text-[13px] text-ink-secondary [overflow-wrap:anywhere]">{{ subtitle }}</p>
    <slot name="channel" />
  </header>
</template>
