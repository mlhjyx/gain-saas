<script setup lang="ts">
import { computed } from 'vue';
import { buttonClasses, type ButtonVariants } from './button-classes';
import { cn } from './cn';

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
const classes = computed(() => buttonClasses(props));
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
          'inline-block shrink-0 motion-safe:animate-spin rounded-full border-[1.5px] border-current border-t-transparent',
          spinnerSizeClass,
        )
      "
    />
    <slot />
  </button>
</template>
