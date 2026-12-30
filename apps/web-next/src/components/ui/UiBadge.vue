<script setup lang="ts">
import { cva, type VariantProps } from 'class-variance-authority';
import { computed } from 'vue';
import { cn } from './cn';

const badgeVariants = cva(
  'inline-flex items-center gap-1.5 rounded-xs px-2 py-0.5 text-xs font-medium leading-[1.4] whitespace-nowrap motion-safe:transition-colors duration-150',
  {
    variants: {
      tone: {
        neutral: 'bg-slate-bg text-slate-ink',
        info: 'bg-maritime-bg text-maritime-ink',
        success: 'bg-pine-bg text-pine-ink',
        warning: 'bg-brass-bg text-brass-ink',
        danger: 'bg-cinnabar-bg text-cinnabar-ink',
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
