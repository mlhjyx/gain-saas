<script setup lang="ts">
import GainIcon, { type GainIconName } from './GainIcon.vue';

const tones = {
  lavender: 'from-[var(--gs-irid-lav)] to-[var(--gs-irid-sky)]',
  mint: 'from-[var(--gs-irid-mint)] to-[var(--gs-irid-sky)]',
  sky: 'from-[var(--gs-irid-sky)] to-[var(--gs-irid-lav)]',
  peach: 'from-[var(--gs-irid-peach)] to-[var(--gs-irid-lav)]',
};
withDefaults(defineProps<{
  variant?: keyof typeof tones;
  size?: 32 | 40 | 48;
  icon?: GainIconName;
  label?: string;
}>(), { variant: 'lavender', size: 40 });
</script>

<template>
  <span
    class="inline-flex shrink-0 items-center justify-center rounded-[11px] border border-current/10 bg-surface bg-linear-to-br text-[var(--gs-irid-ink)]"
    :class="tones[variant]" :style="{ width: size + 'px', height: size + 'px' }"
    :role="label ? 'img' : undefined" :aria-label="label" :aria-hidden="label ? undefined : true"
  >
    <slot><GainIcon v-if="icon" :name="icon" :size="size / 2" /></slot>
  </span>
</template>
