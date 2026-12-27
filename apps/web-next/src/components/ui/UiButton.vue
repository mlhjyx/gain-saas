<script setup lang="ts">
import { cva, type VariantProps } from 'class-variance-authority';
import { computed } from 'vue';
import { cn } from './cn';

const buttonVariants = cva(
  'inline-flex cursor-pointer select-none items-center justify-center gap-1.5 rounded-sm border font-medium whitespace-nowrap transition-[transform,color,background-color,border-color,box-shadow] duration-150 ease-out motion-safe:active:scale-[0.985] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus-visible:shadow-[0_0_0_4px_var(--gs-focus-ring-halo)] disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-45 disabled:active:scale-100',
  {
    variants: {
      variant: {
        primary:
          'border-transparent bg-cta font-semibold text-cta-ink shadow-cta hover:bg-cta-hover active:bg-cta-active',
        emerald:
          'border-transparent bg-pine-solid text-on-pine shadow-warm-sm hover:bg-pine-solid-hover active:bg-pine-solid-hover',
        secondary:
          'border-border-default bg-surface text-ink-primary hover:border-border-strong hover:bg-surface-hover active:bg-surface-active',
        outline:
          'border-border-default bg-surface text-ink-primary hover:border-border-strong hover:bg-surface-hover active:bg-surface-active',
        ghost:
          'border-transparent bg-transparent text-ink-secondary hover:bg-surface-hover hover:text-ink-primary active:bg-surface-active',
        danger:
          'border-transparent bg-danger-solid text-on-danger shadow-warm-sm hover:bg-danger-solid-hover',
      },
      size: {
        xs: 'h-7 px-2.5 text-xs',
        sm: 'h-8.5 px-3 text-[13px]',
        md: 'h-10 px-4 text-sm',
      },
    },
    defaultVariants: {
      variant: 'primary',
      size: 'sm',
    },
  },
);

type ButtonVariants = VariantProps<typeof buttonVariants>;

const props = withDefaults(
  defineProps<{
    variant?: ButtonVariants['variant'];
    size?: ButtonVariants['size'];
    type?: 'button' | 'submit' | 'reset';
    disabled?: boolean;
    loading?: boolean;
    class?: string;
  }>(),
  {
    variant: 'primary',
    size: 'sm',
    type: 'button',
    disabled: false,
    loading: false,
    class: '',
  },
);

const isDisabled = computed(() => props.disabled || props.loading);
const spinnerSizeClass = computed(() => (props.size === 'xs' ? 'size-3' : 'size-3.5'));
const classes = computed(() =>
  cn(buttonVariants({ variant: props.variant, size: props.size }), props.class),
);
</script>

<template>
  <button
    :type="type"
    :disabled="isDisabled"
    :aria-busy="loading || undefined"
    :class="classes"
  >
    <span
      v-if="loading"
      aria-hidden="true"
      :class="
        cn(
          'inline-block shrink-0 animate-spin rounded-full border-[1.5px] border-current border-t-transparent',
          spinnerSizeClass,
        )
      "
    />
    <slot />
  </button>
</template>
