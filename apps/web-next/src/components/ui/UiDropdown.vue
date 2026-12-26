<script setup lang="ts">
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from 'reka-ui';

export interface DropdownEntry {
  id: string;
  label: string;
  danger?: boolean;
  onSelect: () => void;
}

defineProps<{
  items: DropdownEntry[];
}>();
</script>

<template>
  <DropdownMenuRoot>
    <DropdownMenuTrigger as-child>
      <slot />
    </DropdownMenuTrigger>
    <DropdownMenuPortal>
      <DropdownMenuContent
        :side-offset="6"
        align="end"
        class="z-60 min-w-44 rounded-md border border-border-default bg-elevated p-1.5 text-ink-primary shadow-warm-float data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:fade-in-0 data-[state=closed]:fade-out-0 data-[state=open]:zoom-in-95 data-[state=closed]:zoom-out-95 duration-150"
      >
        <DropdownMenuItem
          v-for="item in items"
          :key="item.id"
          class="flex cursor-pointer select-none items-center gap-2 rounded-sm px-2.5 py-1.5 text-[13px] font-medium outline-none transition-colors duration-150"
          :class="
            item.danger
              ? 'text-cinnabar-accent data-[highlighted]:bg-cinnabar-bg data-[highlighted]:text-cinnabar-ink'
              : 'text-ink-primary data-[highlighted]:bg-surface-hover'
          "
          @select="item.onSelect"
        >
          {{ item.label }}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>
