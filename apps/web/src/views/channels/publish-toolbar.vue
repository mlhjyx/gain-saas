<script lang="ts" setup>
import { Tooltip } from 'ant-design-vue';
import { IconifyIcon } from '@vben/icons';
import GsSegmented from '#/components/gainos/ui/gs-segmented.vue';
import GsToolbar from '#/components/gainos/ui/gs-toolbar.vue';
import { $t } from '#/locales';
import { platformLabel, publishPlatforms } from './publish-shared';

defineProps<{
  active: boolean;
  busy: boolean;
  label: string;
  options: Array<{ label: string; value: string }>;
  provider: string;
  view: string;
}>();
const emit = defineEmits<{
  clear: [];
  provider: [value: string];
  refresh: [];
  view: [value: string];
}>();
</script>

<template>
  <GsToolbar>
    <GsSegmented
      :ariaLabel="label"
      :model-value="view"
      :options="options"
      @update:model-value="emit('view', $event)"
    />
    <select
      :value="provider"
      :aria-label="$t('gainosChannels.history.filterPlatform')"
      @change="emit('provider', ($event.target as HTMLSelectElement).value)"
    >
      <option value="">{{ $t('gainosChannels.history.filterPlatform') }}</option>
      <option v-for="name in publishPlatforms" :key="name" :value="name">
        {{ platformLabel(name) }}
      </option>
    </select>
    <slot />
    <div class="tools">
      <button v-if="active" type="button" @click="emit('clear')">
        {{ $t('gainosChannels.history.clearFilters') }}
      </button>
      <Tooltip :title="$t('gainosChannels.refresh')" :trigger="['hover', 'focus']">
        <button
          type="button"
          class="refresh"
          :aria-busy="busy"
          :aria-disabled="busy"
          :aria-label="$t('gainosChannels.refresh')"
          @click="!busy && emit('refresh')"
        >
          <IconifyIcon :icon="busy ? 'lucide:hourglass' : 'lucide:refresh-cw'" aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  </GsToolbar>
</template>

<style scoped>
.tools { display: flex; gap: 8px; margin-inline-start: auto; }
button, select {
  min-height: 32px;
  white-space: nowrap;
  padding: 0 8px;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: var(--gs-surface);
  color: var(--gs-fg);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.refresh { display: grid; place-items: center; width: 32px; padding: 0; font-size: 16px; }
button:hover, select:hover { background: var(--gs-surface-2); }
button:focus-visible, select:focus-visible { outline: 2px solid var(--gs-accent); }
button[aria-busy="true"] { color: var(--gs-accent-fg); cursor: progress; }
@media (pointer: coarse) {
  button, select { min-height: 40px; }
  .refresh { width: 40px; }
}
</style>
