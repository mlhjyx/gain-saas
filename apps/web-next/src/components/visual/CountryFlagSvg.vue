<script setup lang="ts">
import { computed } from 'vue';
import sprite from './flags.svg?no-inline';

const props = defineProps<{ iso: string; label?: string; decorative?: boolean }>();
const supported = new Set('DE NL GB FR IT ES SE PL CH AT BE DK NO FI CZ PT US CA MX BR AE SA TR AU JP KR SG MY IN CN'.split(' '));
const code = computed(() => props.iso.trim().toUpperCase());
</script>

<template>
  <span
    class="inline-flex h-4 w-6 shrink-0 items-center justify-center overflow-hidden rounded-[3px] bg-surface-subtle align-middle text-[10px] font-semibold text-ink-secondary outline outline-border-subtle -outline-offset-1"
    :role="!decorative && label ? 'img' : undefined"
    :aria-label="decorative ? undefined : label"
    :aria-hidden="decorative || !label ? true : undefined"
  >
    <svg v-if="supported.has(code)" width="24" height="16" aria-hidden="true">
      <use :href="sprite + '#' + code" width="24" height="16" />
    </svg>
    <template v-else>{{ /^[A-Z]{2}$/.test(code) ? code : '—' }}</template>
  </span>
</template>
