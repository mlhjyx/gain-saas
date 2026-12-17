<script lang="ts" setup>
import type {
  ChannelAccount,
  ChannelProvider,
  PublishDraft,
  PublishDraftAsset,
} from '#/api/channels';
import type { GainosUserInfo } from '#/api/core/user';
import type { OptionSummaryChip, PublishingProvider } from './publish-shared';

import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue';
import { useRouter } from 'vue-router';
import { Alert, Button, Modal } from 'ant-design-vue';

import { IconifyIcon } from '@vben/icons';
import { preferences } from '@vben/preferences';
import { useUserStore } from '@vben/stores';

import {
  channelError,
  channelErrorCode,
  channelsApi,
  isAbortError,
} from '#/api/channels';
import GsCard from '#/components/gainos/ui/gs-card.vue';
import GsEmpty from '#/components/gainos/ui/gs-empty.vue';
import GsPage from '#/components/gainos/ui/gs-page.vue';
import GsSegmented from '#/components/gainos/ui/gs-segmented.vue';
import { useChannelCapabilities } from '#/composables/use-channel-capabilities';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
import ChannelPlatformIcon from '#/views/settings/channel-platform-icon.vue';

import { platformLabel, summarizePlatformOptions } from './publish-shared';

defineOptions({ name: 'PublishingDrafts' });

type DraftScopeView = 'all' | 'mine';

interface DraftTargetSummary {
  available: boolean;
  displayName: string;
  id: string;
  provider: ChannelProvider;
}

interface DecoratedDraftCard {
  authorName: string;
  canManage: boolean;
  draft: PublishDraft;
  excerpt: string;
  formattedUpdatedAt: string;
  hasPlatformCustomization: boolean;
  hasUnavailableAssets: boolean;
  isExcerptPlaceholder: boolean;
  isSelf: boolean;
  mediaPreviews: PublishDraftAsset[];
  optionChips: OptionSummaryChip[];
  providers: ChannelProvider[];
  targets: DraftTargetSummary[];
  totalMediaCount: number;
}

const router = useRouter();
const userStore = useUserStore();
const { ensureLoaded, isAdmin } = useWorkspaceAccess();
const { draftsAvailable, publishing, refresh: refreshCapabilities } = useChannelCapabilities();

const PLATFORM_FILTER_LIST: readonly PublishingProvider[] = ['facebook', 'instagram', 'tiktok', 'x'];

const drafts = shallowRef<PublishDraft[]>([]);
const accounts = shallowRef<ChannelAccount[]>([]);
const scopeView = ref<DraftScopeView>('all');
const providerFilter = ref<string>('');
const nextCursor = ref<null | string>(null);
const loading = ref(false);
const loadingMore = ref(false);
const listError = ref('');
const deleteTarget = shallowRef<null | PublishDraft>(null);
const deleteBusy = ref(false);
const deleteError = ref('');

let listSeq = 0;
let listAbort: AbortController | null = null;
let filterTimer: null | ReturnType<typeof setTimeout> = null;
let accountSeq = 0;

const currentUserId = computed(() => {
  const info = userStore.userInfo as GainosUserInfo | null;
  return info?.userId ?? null;
});

const dateFormatter = computed(
  () => new Intl.DateTimeFormat(preferences.app.locale, { dateStyle: 'medium', timeStyle: 'short' }),
);

const accountMap = computed(() => {
  const map = new Map<string, ChannelAccount>();
  for (const acc of accounts.value) map.set(acc.id, acc);
  return map;
});

const scopeOptions = computed(() => [
  { label: $t('gainosChannels.drafts.quickAll'), value: 'all' },
  { label: $t('gainosChannels.drafts.quickMine'), value: 'mine' },
]);

const hasActiveFilters = computed(() => scopeView.value !== 'all' || providerFilter.value !== '');

function formatDate(value: string) {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return dateFormatter.value.format(parsed);
}

function canManageDraft(draft: PublishDraft): boolean {
  if (isAdmin.value) return true;
  return Boolean(currentUserId.value && draft.createdBy === currentUserId.value);
}

function pickDraftExcerpt(draft: PublishDraft): { isPlaceholder: boolean; text: string } {
  const common = (draft.commonText ?? '').trim();
  if (common) return { isPlaceholder: false, text: common };
  for (const val of Object.values(draft.editorState.customText ?? {})) {
    if (typeof val === 'string' && val.trim()) {
      return { isPlaceholder: false, text: val.trim() };
    }
  }
  if (draft.assets.length > 0) {
    return { isPlaceholder: true, text: $t('gainosChannels.drafts.noTextMediaOnly') };
  }
  return { isPlaceholder: true, text: $t('gainosChannels.drafts.noTextPlatformOnly') };
}

function uniquePreviewAssets(assets: PublishDraftAsset[]): PublishDraftAsset[] {
  const seen = new Set<string>();
  const ordered = [...assets].sort((a, b) => {
    const scopeRank = (s: string) => (s === 'shared' ? 0 : s === 'override' ? 1 : 2);
    return scopeRank(a.scope) - scopeRank(b.scope) || a.position - b.position;
  });
  const list: PublishDraftAsset[] = [];
  for (const asset of ordered) {
    if (seen.has(asset.assetId)) continue;
    seen.add(asset.assetId);
    list.push(asset);
  }
  return list;
}

const decoratedDrafts = computed<DecoratedDraftCard[]>(() =>
  drafts.value.map((draft) => {
    const state = draft.editorState;
    const targets: DraftTargetSummary[] = (state.targetAccountIds ?? []).map((id) => {
      const live = accountMap.value.get(id);
      if (live) {
        return {
          available: live.connectionStatus === 'connected' && live.healthStatus !== 'unavailable' && !live.unbindPending,
          displayName: live.displayName,
          id,
          provider: live.provider,
        };
      }
      const snap = state.targetAccountSnapshots?.[id];
      return {
        available: false,
        displayName: snap?.displayName || $t('gainosChannels.targetUnknown'),
        id,
        provider: snap?.provider || 'facebook',
      };
    });

    const excerptInfo = pickDraftExcerpt(draft);
    const dedupAssets = uniquePreviewAssets(draft.assets);
    const optionChips: OptionSummaryChip[] = [];
    for (const [provider, opts] of Object.entries(state.providerOptions ?? {})) {
      for (const chip of summarizePlatformOptions(provider, opts, true)) {
        optionChips.push({ key: `${provider}:${chip.key}`, label: `${platformLabel(provider)} · ${chip.label}` });
      }
    }

    const hasCustomText = Object.keys(state.customText ?? {}).length > 0;
    const hasOverrideMedia = (state.mediaOverrideProviders?.length ?? 0) > 0;

    return {
      authorName: draft.createdByName || $t('gainosChannels.drafts.authorUnknown'),
      canManage: canManageDraft(draft),
      draft,
      excerpt: excerptInfo.text,
      formattedUpdatedAt: formatDate(draft.updatedAt),
      hasPlatformCustomization: hasCustomText || hasOverrideMedia,
      hasUnavailableAssets: dedupAssets.some((a) => !a.available),
      isExcerptPlaceholder: excerptInfo.isPlaceholder,
      isSelf: Boolean(currentUserId.value && draft.createdBy === currentUserId.value),
      mediaPreviews: dedupAssets.slice(0, 4),
      optionChips: optionChips.slice(0, 6),
      providers: draft.providers.length > 0
        ? draft.providers
        : [...new Set(targets.map((t) => t.provider))],
      targets,
      totalMediaCount: dedupAssets.length,
    };
  }),
);

async function loadAccounts() {
  const req = ++accountSeq;
  try {
    const next = await channelsApi.accounts();
    if (req !== accountSeq) return;
    accounts.value = next;
  } catch {
    // 账号列表仅用于补充实时连接状态，失败时降级使用草稿保存的快照名
  }
}

async function fetchDrafts(options: { append?: boolean; cursor?: null | string } = {}) {
  const append = options.append === true;
  listAbort?.abort();
  const controller = new AbortController();
  listAbort = controller;
  const seq = ++listSeq;
  if (append) {
    loadingMore.value = true;
  } else {
    loading.value = true;
    loadingMore.value = false;
  }
  listError.value = '';
  try {
    const page = await channelsApi.drafts.list(
      {
        cursor: append ? options.cursor : null,
        limit: 20,
        mine: scopeView.value === 'mine',
        provider: providerFilter.value || undefined,
      },
      { signal: controller.signal },
    );
    if (seq !== listSeq) return;
    drafts.value = append ? [...drafts.value, ...page.items] : page.items;
    nextCursor.value = page.nextCursor;
  } catch (error) {
    if (seq !== listSeq || isAbortError(error)) return;
    listError.value = channelError(error);
  } finally {
    if (seq === listSeq) {
      loading.value = false;
      loadingMore.value = false;
    }
  }
}

function scheduleFilterReload(debounceMs = 0) {
  if (filterTimer) {
    clearTimeout(filterTimer);
    filterTimer = null;
  }
  // N3：筛选变化时立即中止包括「加载更多」在内的旧请求并递增序号，消除防抖窗口回填
  listAbort?.abort();
  listAbort = null;
  listSeq += 1;
  loadingMore.value = false;
  nextCursor.value = null;
  if (debounceMs > 0) {
    filterTimer = setTimeout(() => {
      filterTimer = null;
      void fetchDrafts();
    }, debounceMs);
  } else {
    void fetchDrafts();
  }
}

function onScopeChange(value: string) {
  if (scopeView.value === value) return;
  scopeView.value = value as DraftScopeView;
  scheduleFilterReload(0);
}

function onProviderPillClick(provider: string) {
  if (providerFilter.value === provider) return;
  providerFilter.value = provider;
  scheduleFilterReload(120);
}

function clearFilters() {
  scopeView.value = 'all';
  providerFilter.value = '';
  scheduleFilterReload(0);
}

function loadMore() {
  if (!nextCursor.value || loading.value || loadingMore.value || filterTimer) return;
  void fetchDrafts({ append: true, cursor: nextCursor.value });
}

function openDraftForSend(draftId: string) {
  void router.push({ path: '/publishing', query: { draftId, mode: 'send' } });
}

function openDraftForEdit(draftId: string) {
  void router.push({ path: '/publishing', query: { draftId, mode: 'edit' } });
}

function askDelete(draft: PublishDraft) {
  deleteError.value = '';
  deleteTarget.value = draft;
}

async function confirmDelete() {
  const target = deleteTarget.value;
  if (!target || deleteBusy.value) return;
  deleteBusy.value = true;
  deleteError.value = '';
  try {
    await channelsApi.drafts.remove(target.draftId, target.resourceVersion);
    drafts.value = drafts.value.filter((d) => d.draftId !== target.draftId);
    deleteTarget.value = null;
    feedback.message.success($t('gainosChannels.drafts.deletedToast'));
  } catch (error) {
    const code = channelErrorCode(error);
    if (code === 'PUBLISH_DRAFT_VERSION_CONFLICT') {
      deleteTarget.value = null;
      feedback.message.warning($t('gainosChannels.drafts.versionConflictReload'));
      void fetchDrafts();
      return;
    }
    deleteError.value = channelError(error);
  } finally {
    deleteBusy.value = false;
  }
}

async function refreshAll() {
  await Promise.all([refreshCapabilities(true), loadAccounts(), fetchDrafts()]);
}

onMounted(() => {
  void ensureLoaded();
  void refreshAll();
});

onUnmounted(() => {
  if (filterTimer) clearTimeout(filterTimer);
  listAbort?.abort();
  listSeq += 1;
});
</script>

<template>
  <main class="pd-page @container grid-cols-1">
    <GsPage
      :title="$t('gainosChannels.drafts.title')"
      :subtitle="$t('gainosChannels.drafts.subtitle')"
    >
      <template #actions>
        <Button :loading="loading" @click="refreshAll()">
          {{ $t('gainosChannels.refresh') }}
        </Button>
        <Button v-if="publishing" type="primary" @click="router.push('/publishing')">
          {{ $t('gainosChannels.drafts.newPost') }}
        </Button>
      </template>
    </GsPage>

    <!-- 空间可见性与权限说明条 -->
    <div class="pd-notice-strip" role="note">
      <IconifyIcon icon="lucide:users" class="size-4 shrink-0 text-[var(--gs-fg-muted)]" aria-hidden="true" />
      <span>{{ $t('gainosChannels.drafts.visibilityNotice') }}</span>
    </div>

    <!-- 一体化零 portal 筛选条 -->
    <section class="pd-filter-panel" :aria-label="$t('gainosChannels.drafts.title')">
      <div class="pd-filter-row">
        <GsSegmented
          :model-value="scopeView"
          :ariaLabel="$t('gainosChannels.drafts.title')"
          :options="scopeOptions"
          @update:model-value="onScopeChange"
        />

        <div class="pd-platform-pills" role="group" :aria-label="$t('gainosChannels.drafts.filterPlatform')">
          <button
            type="button"
            class="pd-platform-pill"
            :class="{ 'is-active': providerFilter === '' }"
            :aria-pressed="providerFilter === ''"
            @click="onProviderPillClick('')"
          >
            {{ $t('gainosChannels.drafts.filterPlatform') }}
          </button>
          <button
            v-for="provider in PLATFORM_FILTER_LIST"
            :key="provider"
            type="button"
            class="pd-platform-pill"
            :class="{ 'is-active': providerFilter === provider }"
            :aria-pressed="providerFilter === provider"
            @click="onProviderPillClick(provider)"
          >
            <ChannelPlatformIcon :provider="provider" size="sm" />
            <span>{{ platformLabel(provider) }}</span>
          </button>
        </div>

        <button
          v-if="hasActiveFilters"
          type="button"
          class="pd-reset-btn"
          @click="clearFilters"
        >
          <IconifyIcon icon="lucide:rotate-ccw" class="size-3.5" aria-hidden="true" />
          <span>{{ $t('gainosChannels.drafts.clearFilters') }}</span>
        </button>
      </div>
    </section>

    <Alert v-if="listError" :message="listError" type="error" show-icon closable @close="listError = ''" />

    <!-- 首次加载骨架屏 -->
    <div v-if="loading && !decoratedDrafts.length" class="pd-skeleton-list" role="status" :aria-label="$t('gainosChannels.loading')">
      <div v-for="n in 3" :key="n" class="pd-skeleton-card">
        <div class="pd-skeleton-head">
          <span class="pd-skel pd-skel--title" />
          <span class="pd-skel pd-skel--sub" />
        </div>
        <span class="pd-skel pd-skel--body" />
        <span class="pd-skel pd-skel--foot" />
      </div>
    </div>

    <!-- 空状态 -->
    <GsCard v-else-if="!decoratedDrafts.length">
      <GsEmpty
        :title="hasActiveFilters ? $t('gainosChannels.drafts.emptyFiltered') : $t('gainosChannels.drafts.empty')"
        :description="hasActiveFilters ? $t('gainosChannels.drafts.subtitle') : $t('gainosChannels.drafts.emptyHint')"
      >
        <template #actions>
          <Button v-if="hasActiveFilters" @click="clearFilters">
            {{ $t('gainosChannels.drafts.clearFilters') }}
          </Button>
          <Button v-if="publishing && draftsAvailable" type="primary" @click="router.push('/publishing')">
            {{ $t('gainosChannels.drafts.goCompose') }}
          </Button>
        </template>
      </GsEmpty>
    </GsCard>

    <!-- 草稿列表 -->
    <div v-else class="pd-stream-wrap" :class="{ 'is-refreshing': loading }">
      <div v-if="loading" class="pd-top-progress" aria-hidden="true" />

      <ul class="pd-list">
        <li
          v-for="card in decoratedDrafts"
          :key="card.draft.draftId"
          class="pd-card"
        >
          <!-- 头部：目标账号/平台标识 + 作者与更新时间 -->
          <div class="pd-card__head">
            <div class="pd-targets">
              <template v-if="card.targets.length">
                <span
                  v-for="target in card.targets.slice(0, 4)"
                  :key="target.id"
                  class="pd-target-chip"
                  :class="{ 'is-unavailable': !target.available }"
                >
                  <ChannelPlatformIcon :provider="target.provider" size="sm" :muted="!target.available" />
                  <span class="pd-target-chip__name">{{ target.displayName }}</span>
                  <span v-if="!target.available" class="pd-target-chip__warn">
                    {{ $t('gainosChannels.drafts.accountUnavailable') }}
                  </span>
                </span>
                <span v-if="card.targets.length > 4" class="pd-more-badge tabular-nums">
                  +{{ card.targets.length - 4 }}
                </span>
              </template>
              <template v-else-if="card.providers.length">
                <span
                  v-for="provider in card.providers"
                  :key="provider"
                  class="pd-target-chip"
                >
                  <ChannelPlatformIcon :provider="provider" size="sm" />
                  <span class="pd-target-chip__name">{{ platformLabel(provider) }}</span>
                </span>
              </template>
              <span v-else class="pd-no-target">
                {{ $t('gainosChannels.drafts.noAccountsSelected') }}
              </span>
            </div>

            <div class="pd-meta-line">
              <span class="pd-meta-item">
                <span>{{ card.authorName }}</span>
                <span v-if="card.isSelf" class="pd-self-tag">{{ $t('gainosChannels.drafts.authorSelf') }}</span>
              </span>
              <span class="pd-meta-sep" aria-hidden="true">·</span>
              <span class="pd-meta-item tabular-nums">
                {{ $t('gainosChannels.drafts.updatedAt', { time: card.formattedUpdatedAt }) }}
              </span>
            </div>
          </div>

          <!-- 中段：正文摘要 + 缩略图条 + 分平台设置标签 -->
          <div class="pd-card__body">
            <div class="pd-body-grid" :class="{ 'has-media': card.mediaPreviews.length > 0 }">
              <div class="pd-body-text">
                <p class="pd-excerpt" :class="{ 'is-placeholder': card.isExcerptPlaceholder }">
                  {{ card.excerpt }}
                </p>

                <div v-if="card.optionChips.length || card.hasPlatformCustomization || card.hasUnavailableAssets" class="pd-chips">
                  <span v-if="card.hasPlatformCustomization" class="pd-chip pd-chip--accent">
                    {{ $t('gainosChannels.drafts.overrideBadge') }}
                  </span>
                  <span v-if="card.hasUnavailableAssets" class="pd-chip pd-chip--danger">
                    {{ $t('gainosChannels.drafts.assetUnavailableTag') }}
                  </span>
                  <span v-for="chip in card.optionChips" :key="chip.key" class="pd-chip">
                    {{ chip.label }}
                  </span>
                </div>
              </div>

              <div v-if="card.mediaPreviews.length" class="pd-thumbs">
                <div
                  v-for="asset in card.mediaPreviews"
                  :key="asset.assetId"
                  class="pd-thumb-box"
                  :class="{ 'is-unavailable': !asset.available }"
                >
                  <template v-if="!asset.available">
                    <IconifyIcon icon="lucide:image-off" class="size-4 text-[var(--gs-danger-fg)]" aria-hidden="true" />
                  </template>
                  <template v-else-if="asset.kind === 'video'">
                    <video
                      :src="asset.previewUrl"
                      muted
                      playsinline
                      preload="metadata"
                      class="pd-thumb-media"
                    />
                    <span class="pd-thumb-badge">
                      <IconifyIcon icon="lucide:play" class="size-2.5" aria-hidden="true" />
                      {{ $t('gainosChannels.drafts.videoTag') }}
                    </span>
                  </template>
                  <img
                    v-else
                    :src="asset.previewUrl"
                    :alt="asset.fileName || ''"
                    loading="lazy"
                    class="pd-thumb-media"
                  />
                </div>
                <span v-if="card.totalMediaCount > 4" class="pd-thumb-more tabular-nums">
                  +{{ card.totalMediaCount - 4 }}
                </span>
              </div>
            </div>
          </div>

          <!-- 底栏：素材统计 + 统一操作组（发送 / 编辑 / 删除） -->
          <div class="pd-card__foot">
            <div class="pd-foot-meta">
              <span v-if="card.totalMediaCount > 0" class="pd-stat">
                <IconifyIcon icon="lucide:paperclip" class="size-3.5" aria-hidden="true" />
                <span>{{ $t('gainosChannels.drafts.mediaCount', { count: card.totalMediaCount }) }}</span>
              </span>
            </div>

            <div class="pd-actions">
              <Button
                v-if="publishing"
                size="small"
                type="primary"
                @click="openDraftForSend(card.draft.draftId)"
              >
                <template #icon>
                  <IconifyIcon icon="lucide:send" class="size-3.5" />
                </template>
                {{ $t('gainosChannels.drafts.sendAction') }}
              </Button>
              <Button
                v-if="publishing"
                size="small"
                @click="openDraftForEdit(card.draft.draftId)"
              >
                <template #icon>
                  <IconifyIcon icon="lucide:pencil" class="size-3.5" />
                </template>
                {{ $t('gainosChannels.drafts.editAction') }}
              </Button>
              <Button
                v-if="card.canManage"
                size="small"
                danger
                type="text"
                @click="askDelete(card.draft)"
              >
                {{ $t('gainosChannels.drafts.deleteAction') }}
              </Button>
            </div>
          </div>
        </li>
      </ul>

      <div v-if="nextCursor" class="pd-load-more">
        <Button :loading="loadingMore" @click="loadMore">
          {{ $t('gainosChannels.drafts.loadMore') }}
        </Button>
      </div>
    </div>

    <!-- 删除二次确认弹窗 -->
    <Modal
      :open="Boolean(deleteTarget)"
      :title="$t('gainosChannels.drafts.deleteConfirmTitle')"
      :ok-text="$t('gainosChannels.drafts.deleteConfirmOk')"
      :cancel-text="$t('gainosChannels.cancel')"
      :ok-button-props="{ danger: true }"
      :confirm-loading="deleteBusy"
      :width="460"
      @cancel="deleteTarget = null"
      @ok="confirmDelete"
    >
      <div class="grid gap-3">
        <Alert v-if="deleteError" :message="deleteError" type="error" show-icon />
        <p class="m-0 text-sm leading-6 text-[var(--gs-fg-2)]">
          {{ $t('gainosChannels.drafts.deleteConfirmContent') }}
        </p>
      </div>
    </Modal>
  </main>
</template>

<style scoped>
.pd-page {
  margin: 0 auto;
  display: grid;
  gap: 16px;
  width: 100%;
  max-width: var(--gs-page-max);
  padding: 0 var(--gs-page-pad) 48px;
}

.pd-notice-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 14px;
  border: 1px solid var(--gs-border);
  border-radius: 10px;
  background: var(--gs-surface-3);
  font-size: 12.5px;
  color: var(--gs-fg-muted);
}

.pd-filter-panel {
  display: grid;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--gs-border);
  border-radius: 12px;
  background: var(--gs-surface);
}

.pd-filter-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 12px;
}

.pd-platform-pills {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.pd-platform-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 11px;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: var(--gs-surface);
  color: var(--gs-fg-muted);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 140ms ease, background-color 140ms ease, color 140ms ease;
}

.pd-platform-pill:hover {
  border-color: var(--gs-border-strong);
  color: var(--gs-fg);
}

.pd-platform-pill.is-active {
  border-color: var(--gs-accent);
  background: color-mix(in srgb, var(--gs-accent-soft) 55%, var(--gs-surface));
  color: var(--gs-fg);
  font-weight: 600;
}

.pd-platform-pill:focus-visible,
.pd-reset-btn:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 2px;
}

.pd-reset-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 10px;
  margin-left: auto;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: transparent;
  color: var(--gs-fg-muted);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  transition: border-color 140ms ease, color 140ms ease;
}

.pd-reset-btn:hover {
  border-color: var(--gs-border-strong);
  color: var(--gs-fg);
}

.pd-skeleton-list {
  display: grid;
  gap: 12px;
}

.pd-skeleton-card {
  display: grid;
  gap: 12px;
  padding: 18px;
  border: 1px solid var(--gs-border);
  border-radius: 12px;
  background: var(--gs-surface);
}

.pd-skeleton-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.pd-skel {
  display: block;
  border-radius: 6px;
  background: var(--gs-surface-2);
}

.pd-skel--title {
  width: 220px;
  height: 18px;
}

.pd-skel--sub {
  width: 140px;
  height: 14px;
}

.pd-skel--body {
  width: 78%;
  height: 36px;
}

.pd-skel--foot {
  width: 100%;
  height: 24px;
}

.pd-stream-wrap {
  position: relative;
  display: grid;
  gap: 14px;
  transition: opacity 150ms ease;
}

.pd-stream-wrap.is-refreshing {
  opacity: 0.72;
}

.pd-top-progress {
  position: sticky;
  top: 0;
  height: 2px;
  border-radius: 9999px;
  background: var(--gs-accent);
  z-index: 2;
}

.pd-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  gap: 12px;
}

.pd-card {
  display: grid;
  gap: 12px;
  padding: 16px 18px;
  border: 1px solid var(--gs-border);
  border-radius: 12px;
  background: var(--gs-surface);
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.pd-card:hover {
  border-color: var(--gs-border-strong);
  box-shadow: var(--gs-shadow-xs);
}

.pd-card__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
}

.pd-targets {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.pd-target-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border: 1px solid var(--gs-border);
  border-radius: 9999px;
  background: var(--gs-surface-3);
  font-size: 12px;
  font-weight: 500;
  color: var(--gs-fg);
  max-width: 210px;
}

.pd-target-chip.is-unavailable {
  border-style: dashed;
  color: var(--gs-fg-muted);
}

.pd-target-chip__name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pd-target-chip__warn {
  padding: 0 5px;
  border-radius: 4px;
  background: var(--gs-warn-soft);
  color: var(--gs-warn-fg);
  font-size: 10.5px;
  font-weight: 600;
  flex-shrink: 0;
}

.pd-more-badge {
  padding: 2px 7px;
  border-radius: 9999px;
  background: var(--gs-surface-2);
  color: var(--gs-fg-muted);
  font-size: 11px;
  font-weight: 600;
}

.pd-no-target {
  font-size: 12px;
  color: var(--gs-fg-muted);
}

.pd-meta-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--gs-fg-muted);
}

.pd-meta-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.pd-meta-sep {
  opacity: 0.5;
}

.pd-self-tag {
  padding: 0 5px;
  border-radius: 4px;
  background: var(--gs-accent-soft);
  color: var(--gs-accent-fg);
  font-size: 10.5px;
  font-weight: 600;
}

.pd-body-grid {
  display: grid;
  gap: 12px;
}

@container (min-width: 720px) {
  .pd-body-grid.has-media {
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: start;
  }
}

.pd-body-text {
  display: grid;
  gap: 8px;
  min-width: 0;
}

.pd-excerpt {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--gs-fg);
  white-space: pre-wrap;
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.pd-excerpt.is-placeholder {
  color: var(--gs-fg-muted);
  font-style: italic;
}

.pd-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.pd-chip {
  padding: 2px 8px;
  border: 1px solid var(--gs-border);
  border-radius: 6px;
  background: var(--gs-surface-3);
  font-size: 11.5px;
  color: var(--gs-fg-muted);
}

.pd-chip--accent {
  border-color: var(--gs-accent-soft-border);
  background: var(--gs-accent-soft);
  color: var(--gs-accent-fg);
}

.pd-chip--danger {
  border-color: var(--gs-danger-soft-border);
  background: var(--gs-danger-soft);
  color: var(--gs-danger-fg);
}

.pd-thumbs {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.pd-thumb-box {
  position: relative;
  width: 64px;
  height: 64px;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--gs-border);
  background: var(--gs-surface-2);
  display: grid;
  place-items: center;
}

.pd-thumb-box.is-unavailable {
  border-style: dashed;
  border-color: var(--gs-danger-soft-border);
  background: var(--gs-danger-soft);
}

.pd-thumb-media {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.pd-thumb-badge {
  position: absolute;
  left: 4px;
  bottom: 4px;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgb(0 0 0 / 70%);
  color: #fff;
  font-size: 10px;
  line-height: 14px;
}

.pd-thumb-more {
  font-size: 12px;
  font-weight: 600;
  color: var(--gs-fg-muted);
  padding: 0 4px;
}

.pd-card__foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--gs-divider);
}

.pd-foot-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 12px;
  color: var(--gs-fg-muted);
}

.pd-stat {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.pd-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.pd-load-more {
  display: flex;
  justify-content: center;
  padding-top: 4px;
}
</style>
