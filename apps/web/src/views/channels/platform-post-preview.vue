<script lang="ts" setup>
import type { ChannelAccount, PlatformPublishForm } from '#/api/channels';
import type { PanelView, PublishingProvider } from './publish-shared';

import { computed } from 'vue';
import { Button } from 'ant-design-vue';

import { IconifyIcon } from '@vben/icons';

import GsCard from '#/components/gainos/ui/gs-card.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { $t } from '#/locales';
import ChannelPlatformIcon from '#/views/settings/channel-platform-icon.vue';

import { platformLabel, summarizePlatformOptions } from './publish-shared';

defineOptions({ name: 'PlatformPostPreview' });

const props = defineProps<{
  accountById: (id: string) => ChannelAccount | undefined;
  activePanel: null | PanelView;
  busy: boolean;
  canOverwriteDraft?: boolean;
  canReview: boolean;
  canSaveDraft?: boolean;
  draftMode?: 'edit' | 'none' | 'send';
  draftsAvailable?: boolean;
  formLabelOf: (provider: PublishingProvider, form: PlatformPublishForm | null) => string;
  panels: PanelView[];
  savingDraft?: boolean;
  totalTargets: number;
}>();

const emit = defineEmits<{
  focusPlatform: [provider: PublishingProvider];
  review: [];
  saveDraft: [];
  saveDraftAsNew: [];
  skipPlatform: [provider: PublishingProvider];
}>();

const previewAccountLabel = computed(() => {
  const panel = props.activePanel;
  if (!panel || !panel.accountIds.length) return '';
  const first = props.accountById(panel.accountIds[0]!)?.displayName ?? $t('gainosChannels.targetUnknown');
  if (panel.accountIds.length === 1) return first;
  return `${first} ${$t('gainosChannels.publishing.previewMoreAccounts', { count: panel.accountIds.length })}`;
});

const activeOptionChips = computed(() =>
  props.activePanel
    ? summarizePlatformOptions(props.activePanel.provider, props.activePanel.options, true)
    : [],
);

const pendingCount = computed(() =>
  props.panels.filter((p) => Boolean(p.problem || p.requirement || p.probing || !p.currentForm)).length,
);
</script>

<template>
  <aside class="ppp-root" :aria-label="$t('gainosChannels.publishing.previewTitle')">
    <!-- 实时平台效果预览卡片 -->
    <GsCard :title="$t('gainosChannels.publishing.previewTitle')" padding="16px">
      <template v-if="activePanel" #extra>
        <GsTag tone="neutral">{{ formLabelOf(activePanel.provider, activePanel.currentForm) }}</GsTag>
      </template>

      <div v-if="!activePanel" class="ppp-empty">
        <IconifyIcon icon="lucide:eye" class="size-5 text-[var(--gs-fg-subtle)]" />
        <p class="m-0 text-xs text-[var(--gs-fg-muted)]">{{ $t('gainosChannels.publishing.previewEmpty') }}</p>
      </div>

      <article v-else class="ppp-mock" :class="`ppp-mock--${activePanel.provider}`">
        <header class="ppp-mock__head">
          <ChannelPlatformIcon :provider="activePanel.provider" size="sm" />
          <div class="ppp-mock__who">
            <span class="ppp-mock__name">{{ previewAccountLabel }}</span>
            <span class="ppp-mock__sub">
              {{ platformLabel(activePanel.provider) }} · {{ $t('gainosChannels.publishing.previewJustNow') }}
            </span>
          </div>
        </header>

        <!-- 正文预览 -->
        <p v-if="activePanel.text" class="ppp-mock__text">{{ activePanel.text }}</p>
        <p v-else class="ppp-mock__text ppp-mock__text--placeholder">
          {{ $t('gainosChannels.publishing.previewTextPlaceholder') }}
        </p>

        <!-- 素材预览 -->
        <div
          v-if="activePanel.media.length"
          class="ppp-mock__media"
          :class="{ 'is-multi': activePanel.media.length > 1 }"
        >
          <div v-for="(item, idx) in activePanel.media.slice(0, 4)" :key="`${item.url}-${idx}`" class="ppp-mock__frame">
            <video
              v-if="item.kind === 'video'"
              :src="item.url"
              muted
              playsinline
              controls
              class="ppp-mock__img"
            />
            <img
              v-else
              :src="item.url"
              :alt="item.fileName"
              class="ppp-mock__img"
            />
          </div>
        </div>

        <!-- 当前平台设置摘要 -->
        <div v-if="activeOptionChips.length" class="ppp-mock__chips">
          <GsTag v-for="chip in activeOptionChips" :key="chip.key" tone="info">
            {{ chip.label }}
          </GsTag>
        </div>
      </article>
    </GsCard>

    <!-- 发前核对清单 + 唯一主提交按钮 -->
    <GsCard :title="$t('gainosChannels.publishing.checklistTitle')" padding="16px">
      <div class="ppp-check-wrap">
        <p v-if="!panels.length" class="m-0 text-xs text-[var(--gs-fg-muted)]">
          {{ $t('gainosChannels.publishing.platformConfigEmpty') }}
        </p>

        <template v-else>
          <p class="ppp-check-summary" :class="{ 'is-ready': pendingCount === 0 }">
            <IconifyIcon
              :icon="pendingCount === 0 ? 'lucide:check-circle-2' : 'lucide:alert-circle'"
              class="size-4 shrink-0"
            />
            <span>
              {{ pendingCount === 0
                ? $t('gainosChannels.publishing.checklistReady', { count: panels.length })
                : $t('gainosChannels.publishing.checklistPending', { count: pendingCount }) }}
            </span>
          </p>

          <ul class="ppp-check-list">
            <li
              v-for="panel in panels"
              :key="panel.provider"
              class="ppp-check-row"
              :class="{ 'is-active': activePanel?.provider === panel.provider }"
            >
              <button
                type="button"
                class="ppp-check-main"
                @click="emit('focusPlatform', panel.provider)"
              >
                <ChannelPlatformIcon :provider="panel.provider" size="sm" />
                <span class="ppp-check-info">
                  <span class="ppp-check-name">
                    {{ platformLabel(panel.provider) }}
                    <span class="ppp-check-count tabular-nums">({{ panel.accountIds.length }})</span>
                  </span>
                  <span v-if="panel.problem" class="ppp-check-msg is-error">{{ panel.problem }}</span>
                  <span v-else-if="panel.requirement" class="ppp-check-msg is-warn">{{ panel.requirement }}</span>
                  <span v-else-if="panel.probing" class="ppp-check-msg is-warn">
                    {{ $t('gainosChannels.publishing.videoProbing') }}
                  </span>
                  <span v-else class="ppp-check-msg is-ok">
                    {{ $t('gainosChannels.publishing.platformReady') }} · {{ formLabelOf(panel.provider, panel.currentForm) }}
                  </span>
                </span>
              </button>

              <Button
                v-if="(panel.problem || panel.requirement) && panels.length > 1"
                size="small"
                type="text"
                :disabled="busy"
                @click="emit('skipPlatform', panel.provider)"
              >
                {{ $t('gainosChannels.publishing.skipPlatform') }}
              </Button>
            </li>
          </ul>
        </template>

        <div class="ppp-cta">
          <Button
            type="primary"
            size="large"
            block
            :loading="busy"
            :disabled="!canReview || savingDraft"
            @click="emit('review')"
          >
            {{ totalTargets > 0
              ? $t('gainosChannels.publishing.reviewAndPublish', { count: totalTargets })
              : $t('gainosChannels.publishing.reviewAndPublishIdle') }}
          </Button>

          <div v-if="draftsAvailable" class="ppp-draft-actions">
            <Button
              v-if="draftMode === 'edit' && canOverwriteDraft"
              size="middle"
              block
              :loading="savingDraft"
              :disabled="!canSaveDraft || busy"
              @click="emit('saveDraft')"
            >
              <template #icon>
                <IconifyIcon icon="lucide:save" class="size-3.5" />
              </template>
              {{ savingDraft ? $t('gainosChannels.publishing.savingDraft') : $t('gainosChannels.publishing.saveDraftChanges') }}
            </Button>
            <Button
              v-else
              size="middle"
              block
              :loading="savingDraft"
              :disabled="!canSaveDraft || busy"
              @click="draftMode === 'edit' ? emit('saveDraftAsNew') : emit('saveDraft')"
            >
              <template #icon>
                <IconifyIcon icon="lucide:file-plus-2" class="size-3.5" />
              </template>
              {{ savingDraft
                ? $t('gainosChannels.publishing.savingDraft')
                : (draftMode === 'edit'
                  ? $t('gainosChannels.publishing.saveAsNewDraft')
                  : $t('gainosChannels.publishing.saveAsDraft')) }}
            </Button>

            <Button
              v-if="draftMode === 'edit' && canOverwriteDraft"
              size="small"
              type="text"
              block
              :disabled="!canSaveDraft || busy || savingDraft"
              @click="emit('saveDraftAsNew')"
            >
              {{ $t('gainosChannels.publishing.saveAsNewDraft') }}
            </Button>
          </div>
        </div>
      </div>
    </GsCard>
  </aside>
</template>

<style scoped>
.ppp-root {
  display: grid;
  gap: 16px;
  align-content: start;
}

.ppp-empty {
  display: grid;
  place-items: center;
  gap: 8px;
  padding: 28px 14px;
  text-align: center;
  border: 1px dashed var(--gs-border-strong);
  border-radius: 10px;
  background: var(--gs-surface-3);
}

.ppp-mock {
  display: grid;
  gap: 12px;
  padding: 14px;
  border: 1px solid var(--gs-border);
  border-radius: 10px;
  background: var(--gs-surface-3);
}

.ppp-mock__head {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.ppp-mock__who {
  display: grid;
  gap: 1px;
  min-width: 0;
}

.ppp-mock__name {
  font-size: 13px;
  font-weight: 600;
  color: var(--gs-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ppp-mock__sub {
  font-size: 11px;
  color: var(--gs-fg-muted);
}

.ppp-mock__text {
  margin: 0;
  font-size: 13px;
  line-height: 1.55;
  color: var(--gs-fg);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 180px;
  overflow-y: auto;
}

.ppp-mock__text--placeholder {
  color: var(--gs-fg-placeholder);
  font-style: italic;
}

.ppp-mock__media {
  display: grid;
  gap: 6px;
}

.ppp-mock__media.is-multi {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.ppp-mock__frame {
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--gs-border);
  background: var(--gs-surface-2);
}

.ppp-mock__img {
  display: block;
  width: 100%;
  max-height: 220px;
  object-fit: cover;
}

.ppp-mock__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--gs-divider);
}

.ppp-check-wrap {
  display: grid;
  gap: 12px;
}

.ppp-check-summary {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  font-weight: 600;
  color: var(--gs-warn-fg);
}

.ppp-check-summary.is-ready {
  color: var(--gs-success-fg);
}

.ppp-check-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  gap: 6px;
}

.ppp-check-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: var(--gs-surface-3);
  transition: border-color 140ms ease, background-color 140ms ease;
}

.ppp-check-row.is-active {
  border-color: var(--gs-accent-soft-border);
  background: color-mix(in srgb, var(--gs-accent-soft) 35%, var(--gs-surface));
}

.ppp-check-main {
  display: flex;
  align-items: center;
  gap: 9px;
  flex: 1 1 auto;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  font: inherit;
  cursor: pointer;
}

.ppp-check-main:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 2px;
  border-radius: 6px;
}

.ppp-check-info {
  display: grid;
  gap: 1px;
  min-width: 0;
}

.ppp-check-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--gs-fg);
}

.ppp-check-count {
  font-weight: 500;
  color: var(--gs-fg-muted);
}

.ppp-check-msg {
  font-size: 11px;
  line-height: 15px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ppp-check-msg.is-ok {
  color: var(--gs-success-fg);
}

.ppp-check-msg.is-warn {
  color: var(--gs-warn-fg);
}

.ppp-check-msg.is-error {
  color: var(--gs-danger-fg);
}

.ppp-cta {
  display: grid;
  gap: 8px;
  padding-top: 4px;
}

.ppp-draft-actions {
  display: grid;
  gap: 6px;
}
</style>
