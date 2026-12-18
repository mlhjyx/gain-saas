<script lang="ts" setup>
import type {
  ChannelAccount,
  ChannelProvider,
  PublishDraft,
  PublishDraftAsset,
} from '#/api/channels';
import type { GainosUserInfo } from '#/api/core/user';
import type { OptionSummaryChip } from './publish-shared';

import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue';
import { useRoute, useRouter } from 'vue-router';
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
import PublishExcerpt from './publish-excerpt.vue';
import PublishToolbar from './publish-toolbar.vue';
import { useChannelCapabilities } from '#/composables/use-channel-capabilities';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
import ChannelPlatformIcon from '#/views/settings/channel-platform-icon.vue';

import { platformLabel, publishProviderFilter, summarizePlatformOptions } from './publish-shared';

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
const route = useRoute();
const userStore = useUserStore();
const { ensureLoaded, isAdmin } = useWorkspaceAccess();
const { draftsAvailable, publishing, refresh: refreshCapabilities } = useChannelCapabilities();

const drafts = shallowRef<PublishDraft[]>([]);
const accountsKnown = ref(false);
const accounts = shallowRef<ChannelAccount[]>([]);
const scopeView = ref<DraftScopeView>(route.query.view === 'mine' ? 'mine' : 'all');
const providerFilter = ref(publishProviderFilter(route.query.provider));
const nextCursor = ref<null | string>(null);
const loading = ref(false);
const loadingMore = ref(false);
const listError = ref('');
const deleteTarget = shallowRef<null | PublishDraft>(null);
const deleteBusy = ref(false);
const deleteError = ref('');

let listSeq = 0;
let listAbort: AbortController | null = null;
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
    accountsKnown.value = true;
  } catch {
    if (req === accountSeq) accountsKnown.value = false;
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

function reloadFilters() {
  void router.replace({
    query: {
      ...route.query,
      provider: providerFilter.value || undefined,
      view: scopeView.value === 'mine' ? 'mine' : undefined,
    },
  });
  nextCursor.value = null;
  void fetchDrafts();
}

function onScopeChange(value: string) {
  if (scopeView.value === value) return;
  scopeView.value = value as DraftScopeView;
  reloadFilters();
}

function onProviderChange(provider: string) {
  if (providerFilter.value === provider) return;
  providerFilter.value = provider;
  reloadFilters();
}

function clearFilters() {
  scopeView.value = 'all';
  providerFilter.value = '';
  reloadFilters();
}

function loadMore() {
  if (!nextCursor.value || loading.value || loadingMore.value) return;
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
  listAbort?.abort();
  listSeq += 1;
});
</script>

<template>
  <main class="pd-page @container grid-cols-1">
    <GsPage :subtitle="$t('gainosChannels.drafts.visibilityNotice')" :title="$t('gainosChannels.drafts.title')">
      <template #actions>
        <Button v-if="publishing && (decoratedDrafts.length || hasActiveFilters || listError)" type="primary" @click="router.push('/publishing')">
          {{ $t('gainosChannels.drafts.newPost') }}
        </Button>
      </template>
    </GsPage>

    <PublishToolbar
      :label="$t('gainosChannels.drafts.title')"
      :view="scopeView"
      :options="scopeOptions"
      :provider="providerFilter"
      :active="hasActiveFilters"
      :busy="loading || loadingMore"
      @view="onScopeChange"
      @provider="onProviderChange"
      @clear="clearFilters"
      @refresh="refreshAll()"
    />

    <Alert v-if="listError" :message="listError" type="error" show-icon />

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
    <GsCard v-else-if="!listError && !decoratedDrafts.length">
      <GsEmpty
        :title="hasActiveFilters ? $t('gainosChannels.drafts.emptyFiltered') : $t('gainosChannels.drafts.empty')"
        :description="hasActiveFilters ? $t('gainosChannels.drafts.subtitle') : $t('gainosChannels.drafts.emptyHint')"
      >
        <template #actions>
          <Button v-if="hasActiveFilters" @click="clearFilters">
            {{ $t('gainosChannels.drafts.clearFilters') }}
          </Button>
          <Button v-if="publishing && draftsAvailable && !hasActiveFilters" type="primary" @click="router.push('/publishing')">
            {{ $t('gainosChannels.drafts.goCompose') }}
          </Button>
        </template>
      </GsEmpty>
    </GsCard>

    <!-- 草稿列表 -->
    <div v-else-if="decoratedDrafts.length" class="pd-stream-wrap" :aria-busy="loading || loadingMore">

      <ul class="pd-list">
        <li
          v-for="card in decoratedDrafts"
          :key="card.draft.draftId"
          class="pd-card"
        >

          <div class="pd-card__body">
            <div class="pd-body-grid" :class="{ 'has-media': card.mediaPreviews.length > 0 }">
              <div class="pd-body-text">
                <PublishExcerpt :text="card.excerpt" :class="{ 'is-placeholder': card.isExcerptPlaceholder }" />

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


          <div class="pd-card__head">
            <div class="pd-targets">
              <template v-if="card.targets.length">
                <span
                  v-for="target in card.targets"
                  :key="target.id"
                  class="pd-target-chip"
                  :class="{ 'is-unavailable': accountsKnown && !target.available }"
                >
                  <ChannelPlatformIcon :provider="target.provider" size="sm" :muted="accountsKnown && !target.available" />
                  <span class="pd-target-chip__name" :title="target.displayName">{{ target.displayName }}</span>
                  <span v-if="accountsKnown && !target.available" class="pd-target-chip__warn">
                    {{ $t('gainosChannels.drafts.accountUnavailable') }}
                  </span>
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
                @click="openDraftForSend(card.draft.draftId)"
              >
                <template #icon>
                  <IconifyIcon icon="lucide:send" class="size-3.5" />
                </template>
                {{ $t('gainosChannels.drafts.sendAction') }}
              </Button>
              <Button
                v-if="publishing"
                @click="openDraftForEdit(card.draft.draftId)"
              >
                <template #icon>
                  <IconifyIcon icon="lucide:pencil" class="size-3.5" />
                </template>
                {{ $t('gainosChannels.drafts.editAction') }}
              </Button>
              <Button
                v-if="card.canManage"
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
      :closable="!deleteBusy"
      :mask-closable="!deleteBusy"
      :keyboard="!deleteBusy"
      :cancel-button-props="{ disabled: deleteBusy }"
      :width="460"
      @cancel="deleteTarget = null"
      @ok="confirmDelete"
    >
      <div class="grid gap-3">
        <template v-if="deleteTarget">
          <PublishExcerpt :text="pickDraftExcerpt(deleteTarget).text" />
          <span class="text-xs text-[var(--gs-fg-muted)]">
            {{ deleteTarget.createdByName || $t('gainosChannels.drafts.authorUnknown') }} · {{ formatDate(deleteTarget.updatedAt) }}
          </span>
        </template>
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
  container-type: inline-size;
  margin: 0 auto;
  display: grid;
  gap: 16px;
  width: 100%;
  max-width: var(--gs-page-max);
  padding: 0 var(--gs-page-pad) 48px;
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
}

.pd-list {
  margin: 0;
  padding: 0;
  list-style: none;
  border-radius: 10px;
  background: var(--gs-surface);
  box-shadow: var(--gs-shadow-card);
}

.pd-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  padding: 16px;
  overflow-wrap: anywhere;
}

.pd-card:first-child { border-start-start-radius: 10px; border-start-end-radius: 10px; }
.pd-card:last-child { border-end-start-radius: 10px; border-end-end-radius: 10px; }
.pd-card + .pd-card { border-top: 1px solid var(--gs-divider); }
.pd-card:hover, .pd-card:focus-within { background: var(--gs-surface-2); }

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
  max-width: min(210px, 100%);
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

.pd-card__body { container-type: inline-size; min-width: 0; }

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

.pd-card .is-placeholder {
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
  flex-wrap: wrap;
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
  color: var(--gs-on-overlay);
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
@container (min-width: 860px) {
  .pd-card { grid-template-columns: minmax(0, 1fr) auto; }
  .pd-card__foot { grid-area: 1 / 2 / 3; flex-direction: column-reverse; align-items: end; justify-content: center; }
}
</style>
