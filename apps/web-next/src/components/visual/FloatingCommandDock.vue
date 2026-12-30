<script setup lang="ts">
import GainIcon, { type GainIconName } from './GainIcon.vue';

export interface DockAction {
  id: string;
  label: string;
  icon?: GainIconName;
  primary?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  busy?: boolean;
  handler?: () => void;
}
defineProps<{ actions: readonly DockAction[]; label?: string }>();
const emit = defineEmits<{ action: [id: string] }>();

function run(action: DockAction) {
  if (action.disabled || action.busy) return;
  if (action.handler) action.handler();
  else emit('action', action.id);
}
</script>

<template>
  <div
    role="group" :aria-label="label"
    class="gs-command-dock sticky bottom-4 z-20 mx-auto flex w-full max-w-full flex-wrap items-center justify-center gap-1.5 rounded-2xl border border-[#535863] bg-[var(--gs-dock-bg)] p-2 text-[var(--gs-dock-ink)] shadow-level-3 sm:w-fit"
  >
    <slot name="leading" />
    <button
      v-for="action in actions" :key="action.id" type="button"
      class="gs-motion-press inline-flex min-h-11 min-w-0 max-w-full flex-auto items-center justify-center gap-2 rounded-full px-3 text-[13px] font-medium wrap-anywhere focus-visible:outline-white aria-disabled:cursor-not-allowed aria-disabled:opacity-70 md:min-h-10"
      :class="action.primary ? 'bg-white text-[#18181b] hover:bg-[#edf3ff]' : 'hover:bg-white/10'"
      :aria-busy="action.busy || undefined" :aria-disabled="action.disabled || action.busy || undefined"
      @click="run(action)"
    >
      <GainIcon v-if="action.busy" name="refresh" :size="16" class="motion-safe:animate-spin" />
      <GainIcon v-else-if="action.icon" :name="action.icon" :size="16" />
      <span>{{ action.label }}
        <small v-if="action.disabled && action.disabledReason" class="block text-xs">{{ action.disabledReason }}</small>
      </span>
    </button>
    <slot />
  </div>
</template>
