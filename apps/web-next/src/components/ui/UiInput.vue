<script setup lang="ts">
import { computed } from 'vue';
import { cn } from './cn';

const model = defineModel<string>({ default: '' });

const props = withDefaults(
  defineProps<{
    id?: string;
    name?: string;
    type?: string;
    placeholder?: string;
    disabled?: boolean;
    readonly?: boolean;
    required?: boolean;
    maxlength?: number | string;
    inputmode?: 'none' | 'text' | 'tel' | 'url' | 'email' | 'numeric' | 'decimal' | 'search';
    invalid?: boolean;
    autocomplete?: string;
    class?: string;
  }>(),
  {
    id: undefined,
    name: undefined,
    type: 'text',
    placeholder: '',
    disabled: false,
    readonly: false,
    required: false,
    maxlength: undefined,
    inputmode: undefined,
    invalid: false,
    autocomplete: undefined,
    class: '',
  },
);

const classes = computed(() =>
  cn(
    'flex h-10 min-w-0 w-full rounded-sm border bg-surface px-3 text-base md:text-sm text-ink-primary placeholder:text-ink-muted transition-[color,background-color,border-color,box-shadow] duration-150 ease-out focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring disabled:cursor-not-allowed disabled:border-border-subtle disabled:bg-surface-subtle disabled:text-ink-disabled disabled:shadow-none read-only:bg-surface-subtle',
    props.invalid
      ? 'border-cinnabar-accent bg-cinnabar-bg/35 focus-visible:border-cinnabar-accent focus-visible:shadow-[0_0_0_3px_var(--gs-focus-ring-halo)]'
      : 'border-border-control hover:border-ink-muted focus-visible:border-focus-ring focus-visible:shadow-[0_0_0_3px_var(--gs-focus-ring-halo)]',
    props.class,
  ),
);
</script>

<template>
  <input
    v-model="model"
    :id="id"
    :name="name"
    :type="type"
    :placeholder="placeholder"
    :disabled="disabled"
    :readonly="readonly"
    :required="required"
    :maxlength="maxlength"
    :inputmode="inputmode"
    :autocomplete="autocomplete"
    :aria-invalid="invalid || undefined"
    :class="classes"
  />
</template>
