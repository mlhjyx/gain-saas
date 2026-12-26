<script setup lang="ts">
import { cva, type VariantProps } from 'class-variance-authority';
import { computed } from 'vue';
import { cn } from './cn';

const badgeVariants = cva(
  'inline-flex items-center gap-1.5 rounded-xs border px-2 py-0.5 text-xs font-medium leading-[1.4] whitespace-nowrap transition-colors duration-150',
  {
    variants: {
      tone: {
        neutral: 'border-slate-border bg-slate-bg text-slate-ink',
        info: 'border-maritime-border bg-maritime-bg text-maritime-ink',
        success: 'border-pine-border bg-pine-bg text-pine-ink',
        warning: 'border-brass-border bg-brass-bg text-brass-ink',
        danger: 'border-cinnabar-border bg-cinnabar-bg text-cinnabar-ink',
      },
    },
    defaultVariants: {
      tone: 'neutral',
    },
  },
);

const dotVariants = cva('gs-dot', {
  variants: {
    tone: {
      neutral: 'gs-dot-neutral',
      info: 'gs-dot-maritime',
      success: 'gs-dot-pine',
      warning: 'gs-dot-brass',
      danger: 'gs-dot-cinnabar',
    },
  },
  defaultVariants: {
    tone: 'neutral',
  },
});

type BadgeVariants = VariantProps<typeof badgeVariants>;

const props = withDefaults(
  defineProps<{
    tone?: BadgeVariants['tone'];
    dot?: boolean;
    class?: string;
  }>(),
  {
    tone: 'neutral',
    dot: false,
    class: '',
  },
);

const classes = computed(() => cn(badgeVariants({ tone: props.tone }), props.class));
const dotClass = computed(() => dotVariants({ tone: props.tone }));
</script>

<template>
  <span :class="classes">
    <span v-if="dot" :class="dotClass" aria-hidden="true" />
    <slot />
  </span>
</template>
