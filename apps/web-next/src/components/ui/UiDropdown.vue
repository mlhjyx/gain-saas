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
        class="gs-motion-popover z-60 min-w-44 rounded-md border border-border-default bg-elevated p-1.5 text-ink-primary shadow-warm-float"
      >
        <DropdownMenuItem
          v-for="item in items"
          :key="item.id"
          class="flex cursor-pointer select-none items-center gap-2 rounded-sm px-2.5 py-1.5 text-[13px] font-medium outline-none"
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
