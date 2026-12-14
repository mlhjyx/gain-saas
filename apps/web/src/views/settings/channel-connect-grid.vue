<script lang="ts" setup>
import type { ChannelProvider } from '#/api/channels';

import { Tooltip } from 'ant-design-vue';

import ChannelPlatformIcon from './channel-platform-icon.vue';

defineOptions({ name: 'ChannelConnectGrid' });

export interface ConnectablePlatformOption {
  available: boolean;
  badge?: string;
  boundCount: number;
  disabledReason?: string;
  hint?: string;
  label: string;
  provider: ChannelProvider;
}

withDefaults(
  defineProps<{
    busy?: boolean;
    compact?: boolean;
    platforms: ConnectablePlatformOption[];
  }>(),
  {
    busy: false,
    compact: false,
  },
);

const emit = defineEmits<{
  select: [provider: ChannelProvider];
}>();
</script>

<template>
  <div
    class="grid w-full gap-3"
    :class="
      compact
        ? 'grid-cols-2 @min-[520px]:grid-cols-3'
        : 'grid-cols-2 @min-[520px]:grid-cols-3 @min-[780px]:grid-cols-5'
    "
    data-gs="channel-connect-grid"
  >
    <template v-for="item in platforms" :key="item.provider">
      <Tooltip :title="item.available ? item.hint : item.disabledReason">
        <button
          type="button"
          class="ccg-card relative flex min-h-[116px] w-full flex-col items-center justify-center gap-2.5 rounded-[10px] border px-3 py-4 text-center transition-[border-color,background-color,box-shadow] duration-150"
          :class="
            item.available
              ? 'ccg-card--active cursor-pointer'
              : 'ccg-card--disabled cursor-not-allowed'
          "
          :disabled="!item.available || busy"
          :aria-disabled="!item.available || busy"
          :data-gs="`connect-platform-${item.provider}`"
          @click="item.available && !busy && emit('select', item.provider)"
        >
          <span
            v-if="item.badge"
            class="ccg-badge absolute right-2 top-2 rounded-[6px] px-1.5 py-0.5 text-[11px] font-medium leading-tight"
          >
            {{ item.badge }}
          </span>

          <ChannelPlatformIcon :provider="item.provider" :muted="!item.available" size="lg" />

          <span class="max-w-full truncate text-[14px] font-medium leading-5">
            {{ item.label }}
          </span>
        </button>
      </Tooltip>
    </template>
  </div>
</template>

<style scoped>
.ccg-card {
  border-color: var(--gs-border);
  background: var(--gs-surface);
  color: var(--gs-fg);
}

.ccg-card--active:hover:not(:disabled) {
  border-color: var(--gs-accent-soft-border);
  background: var(--gs-surface-3);
  box-shadow: var(--gs-shadow-sm);
}

.ccg-card--active:focus-visible {
  outline: none;
  border-color: var(--gs-accent);
  box-shadow: var(--gs-shadow-focus);
}

.ccg-card--disabled {
  background: var(--gs-surface-3);
  color: var(--gs-fg-muted);
  opacity: 0.65;
}

.ccg-badge {
  background: var(--gs-surface-2);
  color: var(--gs-fg-2);
}
</style>
