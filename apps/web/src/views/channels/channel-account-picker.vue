<script lang="ts" setup>
import type { ChannelAccount } from '#/api/channels';

import { computed } from 'vue';
import { Button } from 'ant-design-vue';

import { IconifyIcon } from '@vben/icons';

import { $t } from '#/locales';
import ChannelPlatformIcon from '#/views/settings/channel-platform-icon.vue';

import { platformLabel } from './publish-shared';

defineOptions({ name: 'ChannelAccountPicker' });

const props = defineProps<{
  accounts: ChannelAccount[];
  disabled?: boolean;
  isDisabledAccount: (account: ChannelAccount) => boolean;
  maxSelection: number;
  selectedIds: string[];
}>();

const emit = defineEmits<{
  clear: [];
  selectAll: [];
  toggle: [accountId: string];
}>();

const selectedSet = computed(() => new Set(props.selectedIds));
const canSelectAll = computed(() =>
  !props.disabled && props.accounts.length > 1 && props.selectedIds.length < Math.min(props.accounts.length, props.maxSelection),
);
</script>

<template>
  <fieldset class="cap-root" :aria-label="$t('gainosChannels.publishing.chooseTargets')">
    <div class="cap-head">
      <div class="cap-head__left">
        <legend class="cap-legend">{{ $t('gainosChannels.publishing.chooseTargets') }}</legend>
        <span class="cap-count tabular-nums">
          {{ $t('gainosChannels.publishing.selectedCount', { count: selectedIds.length, max: maxSelection }) }}
        </span>
      </div>
      <div v-if="accounts.length > 1" class="cap-head__actions">
        <Button v-if="canSelectAll" size="small" type="link" @click="emit('selectAll')">
          {{ $t('gainosChannels.publishing.selectAllAvailable') }}
        </Button>
        <Button v-if="selectedIds.length > 0" size="small" type="link" :disabled="disabled" @click="emit('clear')">
          {{ $t('gainosChannels.publishing.clearSelection') }}
        </Button>
      </div>
    </div>

    <div class="cap-grid">
      <button
        v-for="account in accounts"
        :key="account.id"
        type="button"
        role="checkbox"
        :aria-checked="selectedSet.has(account.id)"
        :disabled="disabled || isDisabledAccount(account)"
        class="cap-card"
        :class="{
          'is-selected': selectedSet.has(account.id),
          'is-disabled': !selectedSet.has(account.id) && isDisabledAccount(account),
        }"
        @click="emit('toggle', account.id)"
      >
        <ChannelPlatformIcon
          :provider="account.provider"
          size="md"
          :muted="!selectedSet.has(account.id) && isDisabledAccount(account)"
        />
        <span class="cap-card__body">
          <span class="cap-card__name">{{ account.displayName }}</span>
          <span class="cap-card__meta">
            <span>{{ platformLabel(account.provider) }}</span>
            <span aria-hidden="true" class="cap-dot" />
            <span v-if="!selectedSet.has(account.id) && isDisabledAccount(account)" class="cap-limit">
              {{ $t('gainosChannels.publishing.targetLimitReached') }}
            </span>
            <span v-else class="cap-status">
              <span aria-hidden="true" class="cap-live-dot" />
              {{ $t('gainosChannels.publishing.accountConnected') }}
            </span>
          </span>
        </span>
        <span class="cap-check" :class="{ 'is-checked': selectedSet.has(account.id) }" aria-hidden="true">
          <IconifyIcon v-if="selectedSet.has(account.id)" icon="lucide:check" class="size-3.5" />
        </span>
      </button>
    </div>
  </fieldset>
</template>

<style scoped>
.cap-root {
  margin: 0;
  padding: 0;
  border: 0;
  display: grid;
  gap: 10px;
  min-width: 0;
}

.cap-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.cap-head__left {
  display: flex;
  align-items: center;
  gap: 8px;
}

.cap-legend {
  margin: 0;
  padding: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--gs-fg);
}

.cap-count {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 9999px;
  font-size: 11px;
  font-weight: 600;
  background: var(--gs-surface-2);
  color: var(--gs-fg-muted);
}

.cap-head__actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.cap-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 10px;
}

.cap-card {
  position: relative;
  display: flex;
  align-items: center;
  gap: 11px;
  width: 100%;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--gs-border);
  border-radius: 10px;
  background: var(--gs-surface);
  color: var(--gs-fg);
  text-align: left;
  font: inherit;
  cursor: pointer;
  transition:
    border-color 140ms ease,
    background-color 140ms ease,
    box-shadow 140ms ease,
    opacity 140ms ease;
}

.cap-card:hover:not(:disabled) {
  border-color: var(--gs-border-strong);
  background: var(--gs-surface-3);
  box-shadow: var(--gs-shadow-sm);
}

.cap-card:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 2px;
}

.cap-card.is-selected {
  border-color: var(--gs-accent);
  background: color-mix(in srgb, var(--gs-accent-soft) 52%, var(--gs-surface));
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--gs-accent) 24%, transparent), var(--gs-shadow-xs);
}

.cap-card.is-disabled,
.cap-card:disabled {
  cursor: not-allowed;
  opacity: 0.56;
}

.cap-card__body {
  display: grid;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}

.cap-card__name {
  font-size: 13px;
  font-weight: 600;
  line-height: 18px;
  color: var(--gs-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cap-card__meta {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  line-height: 16px;
  color: var(--gs-fg-muted);
  min-width: 0;
}

.cap-dot {
  width: 3px;
  height: 3px;
  border-radius: 9999px;
  background: var(--gs-border-strong);
  flex-shrink: 0;
}

.cap-status {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--gs-success-fg);
  font-size: 11px;
  font-weight: 500;
}

.cap-live-dot {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background: var(--gs-success);
  flex-shrink: 0;
}

.cap-limit {
  font-size: 11px;
  color: var(--gs-fg-subtle);
}

.cap-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 9999px;
  border: 1.5px solid var(--gs-border-strong);
  background: var(--gs-surface);
  color: transparent;
  flex-shrink: 0;
  transition:
    background-color 140ms ease,
    border-color 140ms ease,
    color 140ms ease;
}

.cap-check.is-checked {
  border-color: var(--gs-accent);
  background: var(--gs-accent);
  color: var(--gs-accent-cta-fg);
}
</style>
