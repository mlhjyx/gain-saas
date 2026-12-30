<script setup lang="ts">
import {
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipRoot,
  TooltipTrigger,
} from 'reka-ui';

defineProps<{
  text: string;
  disabled?: boolean;
  side?: 'right' | 'left' | 'top' | 'bottom';
}>();
</script>

<template>
  <TooltipProvider :delay-duration="150">
    <TooltipRoot :disabled="disabled" ignore-non-keyboard-focus>
      <TooltipTrigger as-child>
        <slot />
      </TooltipTrigger>
      <TooltipPortal>
        <TooltipContent
          :side="side" :side-offset="8" :collision-padding="8"
          class="gs-motion-popover z-60 max-w-64 rounded-sm bg-[var(--gs-dock-bg)] px-2.5 py-1.5 text-xs font-medium text-[var(--gs-dock-ink)] shadow-float"
        >
          {{ text }}
        </TooltipContent>
      </TooltipPortal>
    </TooltipRoot>
  </TooltipProvider>
</template>
