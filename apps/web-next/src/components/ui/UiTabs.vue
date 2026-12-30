<script setup lang="ts">
import { TabsList, TabsRoot, TabsTrigger } from 'reka-ui';

export interface TabOption {
  value: string;
  label: string;
}

const model = defineModel<string>({ required: true });

withDefaults(
  defineProps<{
    items: TabOption[];
    variant?: 'segmented' | 'underline';
  }>(),
  { variant: 'segmented' },
);
</script>

<template>
  <TabsRoot v-model="model">
    <TabsList
      :class="
        variant === 'underline'
          ? 'gs-underline-tabs'
          : 'inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-[10px] bg-surface-subtle p-1'
      "
    >
      <TabsTrigger
        v-for="item in items"
        :key="item.value"
        :value="item.value"
        class="gs-motion-press"
        :class="
          variant === 'underline'
            ? 'gs-underline-tab'
            : 'inline-flex shrink-0 cursor-pointer select-none items-center justify-center rounded-xs px-3 py-1.5 text-xs font-medium text-ink-secondary hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring data-[state=active]:bg-surface data-[state=active]:font-semibold data-[state=active]:text-ink-primary data-[state=active]:shadow-level-1'
        "
      >
        {{ item.label }}
      </TabsTrigger>
    </TabsList>
    <slot />
  </TabsRoot>
</template>
