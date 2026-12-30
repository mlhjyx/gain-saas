<script setup lang="ts">
import { Check, ChevronDown } from '@lucide/vue';
import {
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectPortal,
  SelectRoot,
  SelectTrigger,
  SelectValue,
  SelectViewport,
} from 'reka-ui';
import { computed } from 'vue';
import { cn } from './cn';

export interface SelectOption {
  value: string;
  label: string;
}

defineOptions({ inheritAttrs: false });

const model = defineModel<string>({ required: true });

const props = withDefaults(
  defineProps<{
    options: SelectOption[];
    name?: string;
    required?: boolean;
    placeholder?: string;
    disabled?: boolean;
    class?: string;
  }>(),
  {
    placeholder: '',
    disabled: false,
    class: '',
  },
);

const triggerClasses = computed(() =>
  cn(
    'inline-flex h-8 min-w-28 cursor-pointer items-center justify-between gap-2 rounded-sm border border-border-control bg-surface px-3 text-xs font-medium text-ink-primary transition-colors duration-100 ease-out hover:border-ink-muted hover:bg-surface-hover/70 enabled:active:bg-surface-active enabled:active:duration-0 data-[state=open]:border-brand-vivid focus-visible:border-brand-vivid focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring focus-visible:shadow-[0_0_0_3px_var(--gs-focus-ring-halo)] disabled:cursor-not-allowed disabled:border-border-subtle disabled:bg-surface-subtle disabled:text-ink-disabled data-[placeholder]:text-ink-muted',
    props.class,
  ),
);
</script>

<template>
  <SelectRoot v-model="model" :name="name" :required="required" :disabled="disabled">
    <SelectTrigger v-bind="$attrs" :class="triggerClasses">
      <SelectValue :placeholder="placeholder" />
      <ChevronDown
        :size="14"
        :stroke-width="1.75"
        class="shrink-0 text-ink-muted"
        aria-hidden="true"
      />
    </SelectTrigger>
    <SelectPortal>
      <SelectContent
        position="popper"
        :side-offset="5"
        class="gs-motion-popover z-80 max-h-[var(--reka-select-content-available-height)] min-w-[var(--reka-select-trigger-width)] overflow-hidden rounded-md border border-border-default bg-elevated p-1.5 text-ink-primary shadow-warm-float"
      >
        <SelectViewport class="max-h-[min(18rem,var(--reka-select-content-available-height))]">
          <SelectItem
            v-for="opt in options"
            :key="opt.value"
            :value="opt.value"
            class="flex cursor-pointer select-none items-center justify-between gap-2 rounded-sm px-2.5 py-1.5 text-xs text-ink-primary outline-none data-[highlighted]:bg-surface-hover data-[state=checked]:bg-surface-active data-[state=checked]:font-semibold data-[state=checked]:text-brand-ink"
          >
            <SelectItemText>{{ opt.label }}</SelectItemText>
            <SelectItemIndicator class="inline-flex shrink-0 text-brand-vivid">
              <Check :size="13" :stroke-width="2" aria-hidden="true" />
            </SelectItemIndicator>
          </SelectItem>
        </SelectViewport>
      </SelectContent>
    </SelectPortal>
  </SelectRoot>
</template>
