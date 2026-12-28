<script lang="ts" setup>
import type {
  ChannelAccount,
  ChannelProvider,
  PublishDraft,
  PublishDraftAsset,
} from '#/api/channels';
import type { GainosUserInfo } from '#/api/core/user';
import type { OptionSummaryChip } from './publish-shared';

import { computed, nextTick, onUnmounted, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Alert, Button, Input, Modal, Popover, Select, Skeleton, Tooltip } from 'ant-design-vue';

import { IconifyIcon } from '@vben/icons';
import { preferences } from '@vben/preferences';
import { useUserStore } from '@vben/stores';

import {
  channelError,
  channelErrorCode,
  channelsApi,
  isAbortError,
  normalizeDraftSearchQuery,
} from '#/api/channels';
import GsDrawer from '#/components/gainos/ui/gs-drawer.vue';
import GsEmpty from '#/components/gainos/ui/gs-empty.vue';
import GsSegmented from '#/components/gainos/ui/gs-segmented.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import GsToolbar from '#/components/gainos/ui/gs-toolbar.vue';
import { useChannelCapabilities } from '#/composables/use-channel-capabilities';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
import { useSocialPublishQueueStore } from '#/stores/social-publish-queue';
import ChannelPlatformIcon from '#/views/settings/channel-platform-icon.vue';

import PublishExcerpt from './publish-excerpt.vue';
import {
  platformLabel,
  publishPlatforms,
  publishProviderFilter,
  summarizePlatformOptions,
} from './publish-shared';

defineOptions({ name: 'PublishingDrafts' });

type DraftScopeView = 'all' | 'mine';
type TargetAvailability = 'available' | 'unavailable' | 'unknown';

interface DraftTargetSummary {
  displayName: string;
  id: string;
  provider: ChannelProvider;
  reason: 'connected' | 'unbound' | 'unavailable' | 'unknown';
  status: TargetAvailability;
}

interface DraftOverrideMediaGroup {
  assets: PublishDraftAsset[];
  provider: ChannelProvider;
}

interface DraftPlatformSettingGroup {
  chips: OptionSummaryChip[];
  formLabel: string;
  provider: ChannelProvider;
}

interface DraftCustomTextEntry {
  provider: ChannelProvider;
  text: string;
}

interface DecoratedDraftRow {
  allMediaAssets: PublishDraftAsset[];
  authorName: string;
  canManage: boolean;
  contentTypeLabel: string;
  coverAsset: null | PublishDraftAsset;
  customTextEntries: DraftCustomTextEntry[];
  draft: PublishDraft;
  excerpt: string;
  formattedCreatedAt: string;
  formattedUpdatedAt: string;
  hasPlatformCustomization: boolean;
  hasUnboundAccounts: boolean;
  hasUnavailableAssets: boolean;
  isExcerptPlaceholder: boolean;
  isSelf: boolean;
  overrideMediaGroups: DraftOverrideMediaGroup[];
  platformSettings: DraftPlatformSettingGroup[];
  providers: ChannelProvider[];
  sharedAssets: PublishDraftAsset[];
  targets: DraftTargetSummary[];
  totalMediaCount: number;
  unavailableAccountCount: number;
  unavailableAccountNames: string[];
  unavailableAssetsCount: number;
  uniqueTargetProviders: ChannelProvider[];
}

const SEARCH_DEBOUNCE_MS = 260;

const router = useRouter();
const route = useRoute();
const userStore = useUserStore();
const { ensureLoaded, isAdmin } = useWorkspaceAccess();
const { capabilities, draftsAvailable, identity, providers, publishing, refresh: refreshCapabilities } = useChannelCapabilities();
const publishQueue = useSocialPublishQueueStore();
const session = computed(() => publishQueue.sessionInvalidated ? '' : identity.value);
const canRead = computed(() => Boolean(session.value) && !publishQueue.sessionChecking);
const availableProviders = computed(() => new Set(providers.value
  .filter((provider) => provider.forms?.some((form) => form.enabled !== false) ?? provider.contentTypes.length > 0)
  .map((provider) => provider.provider)));

const drafts = shallowRef<PublishDraft[]>([]);
const totalCount = ref<null | number>(null);
const accountsKnown = ref(false);
const accounts = shallowRef<ChannelAccount[]>([]);
const scopeView = ref<DraftScopeView>(route.query.view === 'mine' ? 'mine' : 'all');
const providerFilter = ref(publishProviderFilter(route.query.provider));
const searchInput = ref('');
const nextCursor = ref<null | string>(null);
const loading = ref(false);
const loadingMore = ref(false);
const pendingSearch = ref(false);
const listError = ref('');
const lastFailedAppend = ref(false);
const menuId = ref('');
const previewDraftId = ref<null | string>(null);
const deleteTarget = shallowRef<null | PublishDraft>(null);
const deleteBusy = ref(false);
const deleteError = ref('');

interface ActiveDraftListRequest {
  append: boolean;
  filterKey: string;
  mutationEpoch: number;
  seq: number;
}

let listSeq = 0;
let listAbort: AbortController | null = null;
let activeListRequest: ActiveDraftListRequest | null = null;
let mutationEpoch = 0;
let loadedMutationEpoch = -1;
let appendResponseSeq = 0;
let disposed = false;
let sessionEpoch = 0;
let accountAbort: AbortController | null = null;
let deleteAbort: AbortController | null = null;
let searchTimer: null | ReturnType<typeof setTimeout> = null;
let appliedFilterKey = '';
let lastCommittedSearch = '';
let previewTrigger: HTMLElement | null = null;
let focusRestoreTimer: null | ReturnType<typeof setTimeout> = null;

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

const normalizedSearch = computed(() => normalizeDraftSearchQuery(searchInput.value));

const scopeOptions = computed(() => [
  { label: $t('gainosChannels.drafts.quickAll'), value: 'all' },
  { label: $t('gainosChannels.drafts.quickMine'), value: 'mine' },
]);

const platformOptions = computed(() => [
  { label: $t('gainosChannels.drafts.filterPlatform'), value: '' },
  ...publishPlatforms.map((name) => ({
    label: platformLabel(name),
    value: name,
  })),
]);

const hasActiveFilters = computed(
  () => scopeView.value !== 'all' || providerFilter.value !== '' || normalizedSearch.value !== '',
);

const canClearToolbar = computed(
  () => hasActiveFilters.value || searchInput.value.length > 0,
);

const isBusy = computed(() => loading.value || loadingMore.value || pendingSearch.value);

function formatDate(value: string) {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return dateFormatter.value.format(parsed);
}

function formatDuration(durationMs: null | number | undefined): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) return '';
  const totalSec = Math.round(durationMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}:${String(secs).padStart(2, '0')}` : `0:${String(secs).padStart(2, '0')}`;
}

function publishFormLabel(formKey: string | undefined): string {
  if (!formKey) return '';
  if (formKey.endsWith('_text')) return $t('gainosChannels.publishing.formText');
  if (formKey.endsWith('_reel')) return $t('gainosChannels.publishing.formReel');
  if (formKey.endsWith('_video')) return $t('gainosChannels.publishing.formVideo');
  if (formKey.endsWith('_image')) return $t('gainosChannels.publishing.formSingleImage');
  if (formKey.endsWith('_images') || formKey.endsWith('_photos')) return $t('gainosChannels.publishing.formImage');
  return '';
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

function collectDisplayAssets(assets: PublishDraftAsset[]): PublishDraftAsset[] {
  const seen = new Set<string>();
  const ordered = [...assets].sort((a, b) => {
    const scopeRank = (s: string) => (s === 'shared' ? 0 : s === 'override' ? 1 : 2);
    return scopeRank(a.scope) - scopeRank(b.scope)
      || a.provider.localeCompare(b.provider)
      || a.position - b.position;
  });
  const list: PublishDraftAsset[] = [];
  for (const asset of ordered) {
    if (asset.scope === 'crop_source' && list.some((a) => a.provider === asset.provider && a.igCropped)) {
      continue;
    }
    if (seen.has(asset.assetId)) continue;
    seen.add(asset.assetId);
    list.push(asset);
  }
  return list;
}

function deriveContentTypeLabel(assets: PublishDraftAsset[], isExcerptPlaceholder: boolean): string {
  const hasVideo = assets.some((a) => a.kind === 'video');
  const hasImage = assets.some((a) => a.kind === 'image');
  if (hasVideo && hasImage) {
    return $t('gainosChannels.drafts.contentTypeMixed', { count: assets.length });
  }
  if (hasVideo) return $t('gainosChannels.drafts.contentTypeVideo');
  if (assets.length > 1) {
    return $t('gainosChannels.drafts.contentTypeMultiImage', { count: assets.length });
  }
  if (assets.length === 1) return $t('gainosChannels.drafts.contentTypeSingleImage');
  if (!isExcerptPlaceholder) return $t('gainosChannels.drafts.contentTypeText');
  return $t('gainosChannels.drafts.contentTypeSettingsOnly');
}

const decoratedDrafts = computed<DecoratedDraftRow[]>(() =>
  drafts.value.map((draft) => {
    const state = draft.editorState;
    const known = accountsKnown.value && capabilities.value !== null;
    const targets: DraftTargetSummary[] = (state.targetAccountIds ?? []).map((id) => {
      const live = accountMap.value.get(id);
      const snap = state.targetAccountSnapshots?.[id];
      if (!known) {
        return {
          displayName: live?.displayName || snap?.displayName || $t('gainosChannels.targetUnknown'),
          id,
          provider: live?.provider || snap?.provider || 'facebook',
          reason: 'unknown',
          status: 'unknown',
        };
      }
      if (live) {
        const connected = live.connectionStatus === 'connected'
          && live.healthStatus !== 'unavailable'
          && availableProviders.value.has(live.provider)
          && !live.unbindPending;
        return {
          displayName: live.displayName,
          id,
          provider: live.provider,
          reason: connected ? 'connected' : (live.unbindPending ? 'unbound' : 'unavailable'),
          status: connected ? 'available' : 'unavailable',
        };
      }
      return {
        displayName: snap?.displayName || $t('gainosChannels.targetUnknown'),
        id,
        provider: snap?.provider || 'facebook',
        reason: 'unbound',
        status: 'unavailable',
      };
    });

    const excerptInfo = pickDraftExcerpt(draft);
    const sharedAssets = draft.assets
      .filter((a) => a.scope === 'shared')
      .sort((a, b) => a.position - b.position);

    const overrideProviders = new Set<ChannelProvider>(state.mediaOverrideProviders ?? []);
    const overrideByProvider = new Map<ChannelProvider, PublishDraftAsset[]>();
    for (const asset of draft.assets) {
      if (asset.scope === 'override' && asset.provider) {
        overrideProviders.add(asset.provider);
        const list = overrideByProvider.get(asset.provider) ?? [];
        list.push(asset);
        overrideByProvider.set(asset.provider, list);
      }
    }
    const overrideMediaGroups: DraftOverrideMediaGroup[] = publishPlatforms
      .filter((p) => overrideProviders.has(p))
      .map((provider) => ({
        assets: (overrideByProvider.get(provider) ?? []).sort((a, b) => a.position - b.position),
        provider,
      }));

    const allMediaAssets = collectDisplayAssets(draft.assets);
    // 仅当服务端明确返回 available === false 时才报失效，未知字段不误报
    const unavailableAssetsCount = allMediaAssets.filter((a) => a.available === false).length;

    const customTextEntries: DraftCustomTextEntry[] = publishPlatforms
      .filter((p) => typeof state.customText?.[p] === 'string')
      .map((provider) => ({
        provider,
        text: state.customText[provider] ?? '',
      }));

    const platformSettings: DraftPlatformSettingGroup[] = [];
    for (const provider of publishPlatforms) {
      const formLabel = publishFormLabel(state.selectedForms?.[provider]);
      const chips = summarizePlatformOptions(provider, state.providerOptions?.[provider], true);
      if (formLabel || chips.length) {
        platformSettings.push({ chips, formLabel, provider });
      }
    }

    const unavailableTargets = targets.filter((t) => t.status === 'unavailable');
    const uniqueTargetProviders = [...new Set(targets.map((t) => t.provider))];
    const hasCustomText = customTextEntries.length > 0;
    const hasOverrideMedia = overrideMediaGroups.length > 0;

    return {
      allMediaAssets,
      authorName: draft.createdByName || $t('gainosChannels.drafts.authorUnknown'),
      canManage: canManageDraft(draft),
      contentTypeLabel: deriveContentTypeLabel(allMediaAssets, excerptInfo.isPlaceholder),
      coverAsset: allMediaAssets[0] ?? null,
      customTextEntries,
      draft,
      excerpt: excerptInfo.text,
      formattedCreatedAt: formatDate(draft.createdAt),
      formattedUpdatedAt: formatDate(draft.updatedAt),
      hasPlatformCustomization: hasCustomText || hasOverrideMedia,
      hasUnboundAccounts: unavailableTargets.length > 0,
      hasUnavailableAssets: unavailableAssetsCount > 0,
      isExcerptPlaceholder: excerptInfo.isPlaceholder,
      isSelf: Boolean(currentUserId.value && draft.createdBy === currentUserId.value),
      overrideMediaGroups,
      platformSettings,
      providers: draft.providers.length > 0 ? draft.providers : uniqueTargetProviders,
      sharedAssets,
      targets,
      totalMediaCount: allMediaAssets.length,
      unavailableAccountCount: unavailableTargets.length,
      unavailableAccountNames: unavailableTargets.map((t) => `${t.displayName} (${platformLabel(t.provider)})`),
      unavailableAssetsCount,
      uniqueTargetProviders,
    };
  }),
);

const previewRow = computed<null | DecoratedDraftRow>(() => {
  const id = previewDraftId.value;
  if (!id) return null;
  return decoratedDrafts.value.find((row) => row.draft.draftId === id) ?? null;
});

const footerSummaryText = computed(() => {
  if (totalCount.value === null) return '';
  if (nextCursor.value && decoratedDrafts.value.length < totalCount.value) {
    return $t('gainosChannels.drafts.loadedProgress', {
      shown: decoratedDrafts.value.length,
      total: totalCount.value,
    });
  }
  return $t('gainosChannels.drafts.totalCount', { count: totalCount.value });
});

function clearSearchTimer() {
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  pendingSearch.value = false;
}

function abortInFlightList() {
  listAbort?.abort();
  listAbort = null;
  activeListRequest = null;
  listSeq += 1;
  loading.value = false;
  loadingMore.value = false;
}

function clearFocusTimer() {
  if (focusRestoreTimer !== null) {
    clearTimeout(focusRestoreTimer);
    focusRestoreTimer = null;
  }
}

function currentFilterKey(): string {
  return JSON.stringify({
    mine: scopeView.value === 'mine',
    provider: providerFilter.value || '',
    q: normalizedSearch.value,
  });
}

function syncRouteFilters() {
  // 仅同步范围和平台筛选到 URL，严禁把正文搜索关键词写入页面 URL
  const nextQuery = { ...route.query };
  if (providerFilter.value) nextQuery.provider = providerFilter.value;
  else delete nextQuery.provider;
  if (scopeView.value === 'mine') nextQuery.view = 'mine';
  else delete nextQuery.view;
  void router.replace({ query: nextQuery });
}

async function loadAccounts() {
  if (disposed || !canRead.value) return;
  accountAbort?.abort();
  const controller = new AbortController();
  accountAbort = controller;
  try {
    const next = await channelsApi.accounts({ signal: controller.signal });
    if (controller.signal.aborted) return;
    accounts.value = next;
    accountsKnown.value = true;
  } catch {
    if (!controller.signal.aborted) accountsKnown.value = false;
  }
}

async function fetchDrafts(options: { append?: boolean; cursor?: null | string } = {}) {
  if (disposed || !canRead.value) return;
  const append = options.append === true;
  const reqFilterKey = currentFilterKey();
  const reqSearch = normalizedSearch.value;
  const reqMine = scopeView.value === 'mine';
  const reqProvider = providerFilter.value || undefined;

  if (append) {
    // 翻页仅对当前筛选与最新删除版本一致的已加载列表有效；否则退化为按当前条件整页重查
    if (
      !options.cursor
      || pendingSearch.value
      || !appliedFilterKey
      || appliedFilterKey !== reqFilterKey
      || loadedMutationEpoch !== mutationEpoch
    ) {
      return fetchDrafts({ append: false });
    }
  } else {
    clearSearchTimer();
    if (appliedFilterKey && appliedFilterKey !== reqFilterKey) {
      drafts.value = [];
      nextCursor.value = null;
      totalCount.value = null;
      appliedFilterKey = '';
      loadedMutationEpoch = -1;
      menuId.value = '';
      if (previewDraftId.value) closePreview(false);
    }
  }

  listAbort?.abort();
  const controller = new AbortController();
  listAbort = controller;
  const seq = ++listSeq;
  const reqMutationEpoch = mutationEpoch;
  activeListRequest = {
    append,
    filterKey: reqFilterKey,
    mutationEpoch: reqMutationEpoch,
    seq,
  };
  lastCommittedSearch = reqSearch;
  if (append) {
    loadingMore.value = true;
  } else {
    loading.value = true;
    loadingMore.value = false;
  }
  listError.value = '';
  lastFailedAppend.value = false;
  try {
    const page = await channelsApi.drafts.list(
      {
        cursor: append ? options.cursor : null,
        limit: 20,
        mine: reqMine,
        provider: reqProvider,
        q: reqSearch || undefined,
      },
      { signal: controller.signal },
    );
    if (
      disposed
      || seq !== listSeq
      || controller.signal.aborted
      || reqMutationEpoch !== mutationEpoch
      || reqFilterKey !== currentFilterKey()
    ) {
      return;
    }
    if (append) {
      if (appliedFilterKey !== reqFilterKey || loadedMutationEpoch !== reqMutationEpoch) {
        return;
      }
      const seen = new Set(drafts.value.map((d) => d.draftId));
      const extra = page.items.filter((d) => !seen.has(d.draftId));
      drafts.value = [...drafts.value, ...extra];
      appendResponseSeq += 1;
    } else {
      drafts.value = page.items;
      appliedFilterKey = reqFilterKey;
      loadedMutationEpoch = reqMutationEpoch;
    }
    nextCursor.value = page.nextCursor;
    totalCount.value = page.total;
  } catch (error) {
    if (
      disposed
      || seq !== listSeq
      || controller.signal.aborted
      || isAbortError(error)
      || reqMutationEpoch !== mutationEpoch
    ) {
      return;
    }
    listError.value = channelError(error);
    lastFailedAppend.value = append;
  } finally {
    if (seq === listSeq) {
      loading.value = false;
      loadingMore.value = false;
      if (listAbort === controller) listAbort = null;
      if (activeListRequest?.seq === seq) activeListRequest = null;
    }
  }
}

function onScopeChange(value: string) {
  const next = value === 'mine' ? 'mine' : 'all';
  if (scopeView.value === next) return;
  scopeView.value = next;
  syncRouteFilters();
  nextCursor.value = null;
  void fetchDrafts();
}

function onProviderChange(value: unknown) {
  const next = publishProviderFilter(value);
  if (providerFilter.value === next) return;
  providerFilter.value = next;
  syncRouteFilters();
  nextCursor.value = null;
  void fetchDrafts();
}

function onSearchChange(event?: Event) {
  // 点击输入框内清除按钮时立即搜索，常规输入走防抖与防串
  if (event?.type === 'click') {
    triggerSearchNow();
    return;
  }
  const nextQ = normalizedSearch.value;
  if (nextQ === lastCommittedSearch && !pendingSearch.value && !listError.value) {
    return;
  }
  clearSearchTimer();
  abortInFlightList();
  pendingSearch.value = true;
  searchTimer = setTimeout(() => {
    searchTimer = null;
    pendingSearch.value = false;
    nextCursor.value = null;
    void fetchDrafts();
  }, SEARCH_DEBOUNCE_MS);
}

function triggerSearchNow() {
  clearSearchTimer();
  nextCursor.value = null;
  void fetchDrafts();
}

function clearFilters() {
  clearSearchTimer();
  scopeView.value = 'all';
  providerFilter.value = '';
  searchInput.value = '';
  syncRouteFilters();
  nextCursor.value = null;
  void fetchDrafts();
}

function retryLastFailed() {
  if (lastFailedAppend.value && nextCursor.value) {
    void fetchDrafts({ append: true, cursor: nextCursor.value });
    return;
  }
  void fetchDrafts();
}

function loadMore() {
  if (!nextCursor.value || loading.value || loadingMore.value || pendingSearch.value || deleteBusy.value) return;
  void fetchDrafts({ append: true, cursor: nextCursor.value });
}

function openDraftForSend(draftId: string) {
  if (!canRead.value) return;
  menuId.value = '';
  void router.push({ path: '/publishing', query: { draftId, mode: 'send' } });
}

function openDraftForEdit(draftId: string) {
  if (!canRead.value) return;
  menuId.value = '';
  void router.push({ path: '/publishing', query: { draftId, mode: 'edit' } });
}

function openPreview(row: DecoratedDraftRow, triggerEl: HTMLElement | null) {
  menuId.value = '';
  clearFocusTimer();
  previewTrigger = triggerEl;
  previewDraftId.value = row.draft.draftId;
}

function onRowClick(row: DecoratedDraftRow, event: MouseEvent) {
  if (window.getSelection()?.toString()) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest('.pd-col-actions, button, a, input, select, .ant-popover')) return;
  const rowEl = event.currentTarget as HTMLElement | null;
  const focusTarget = (rowEl?.querySelector('.pd-subject-btn') as HTMLElement | null) ?? rowEl;
  openPreview(row, focusTarget);
}

function openPreviewFromMenu(row: DecoratedDraftRow) {
  const moreBtn = document.getElementById(`draft-more-${row.draft.draftId}`);
  openPreview(row, moreBtn);
}

function restorePreviewFocus() {
  const target = previewTrigger;
  previewTrigger = null;
  if (!target || !target.isConnected) return;
  const apply = () => {
    if (previewDraftId.value || !target.isConnected) return;
    target.focus({ preventScroll: true });
  };
  void nextTick(() => {
    apply();
    requestAnimationFrame(() => {
      if (document.activeElement !== target) apply();
    });
    clearFocusTimer();
    focusRestoreTimer = setTimeout(() => {
      focusRestoreTimer = null;
      if (document.activeElement !== target) apply();
    }, 60);
  });
}

function closePreview(restoreFocus = true) {
  if (!previewDraftId.value) return;
  previewDraftId.value = null;
  if (restoreFocus) {
    restorePreviewFocus();
  } else {
    previewTrigger = null;
  }
}

function askDelete(draft: PublishDraft) {
  if (deleteBusy.value || !canRead.value || !canManageDraft(draft) || !drafts.value.includes(draft)) return;
  menuId.value = '';
  deleteError.value = '';
  deleteTarget.value = draft;
}

function cancelDelete() {
  if (deleteBusy.value) return;
  deleteError.value = '';
  deleteTarget.value = null;
}

async function confirmDelete() {
  const target = deleteTarget.value;
  if (!target || deleteBusy.value || !canRead.value || !canManageDraft(target)) return;
  const epoch = sessionEpoch;
  const controller = new AbortController();
  deleteAbort = controller;
  deleteBusy.value = true;
  deleteError.value = '';
  const appendResponseSeqBeforeDelete = appendResponseSeq;
  try {
    await channelsApi.drafts.remove(target.draftId, target.resourceVersion, { signal: controller.signal });
    if (disposed || epoch !== sessionEpoch) return;
    mutationEpoch += 1;

    const abortedInFlight = activeListRequest;
    if (abortedInFlight || listAbort) {
      abortInFlightList();
    }

    const wasInLoadedRows = drafts.value.some((d) => d.draftId === target.draftId);
    if (wasInLoadedRows) {
      drafts.value = drafts.value.filter((d) => d.draftId !== target.draftId);
    }
    if (previewDraftId.value === target.draftId) {
      closePreview(false);
    }
    deleteTarget.value = null;
    feedback.message.success($t('gainosChannels.drafts.deletedToast'));

    const sameAppliedFilter = appliedFilterKey !== '' && appliedFilterKey === currentFilterKey();
    const appendAppliedDuringDelete = appendResponseSeq !== appendResponseSeqBeforeDelete;

    if (wasInLoadedRows && totalCount.value !== null && !appendAppliedDuringDelete) {
      totalCount.value = Math.max(0, totalCount.value - 1);
    }

    // 防抖搜索仍在等待时，沿用现有防抖定时器在新 mutationEpoch 下拉取目标筛选结果
    if (pendingSearch.value) {
      if (wasInLoadedRows && sameAppliedFilter) {
        loadedMutationEpoch = mutationEpoch;
      }
      return;
    }

    // 1. 删除期间有在途整页查询、并发翻页写入或当前筛选未就绪：失效并按当前条件重查，防止旧快照复活行或误计数
    if (
      (abortedInFlight && !abortedInFlight.append)
      || appendAppliedDuringDelete
      || !sameAppliedFilter
    ) {
      if (!sameAppliedFilter && listError.value && !abortedInFlight) {
        return;
      }
      void fetchDrafts();
      return;
    }

    // 2. 删除期间有在途翻页：已删行属于当前页且仍有剩余行时保留稳定分页并重发翻页；否则整页重查
    if (abortedInFlight?.append) {
      if (wasInLoadedRows && drafts.value.length > 0 && nextCursor.value) {
        loadedMutationEpoch = mutationEpoch;
        void fetchDrafts({ append: true, cursor: nextCursor.value });
      } else {
        void fetchDrafts();
      }
      return;
    }

    // 3. 被删草稿属于当前已加载结果集
    if (wasInLoadedRows) {
      loadedMutationEpoch = mutationEpoch;
      const countMismatch = totalCount.value !== null && (
        totalCount.value < drafts.value.length
        || (nextCursor.value === null && totalCount.value !== drafts.value.length)
      );
      if (
        countMismatch
        || (drafts.value.length === 0 && (nextCursor.value !== null || (totalCount.value !== null && totalCount.value > 0)))
      ) {
        void fetchDrafts();
      }
      return;
    }

    // 4. 被删草稿不在当前已加载行中：
    //    - 若已加载全部结果（无下一页、无错误且总数与已加载行一致），确认其不属于当前筛选结果，不扣总数；
    //    - 否则其可能位于后续未加载页或视图已失效，重查当前条件以获取服务端准确总数和游标。
    if (
      nextCursor.value !== null
      || listError.value !== ''
      || (totalCount.value !== null && totalCount.value !== drafts.value.length)
    ) {
      void fetchDrafts();
      return;
    }
    loadedMutationEpoch = mutationEpoch;
  } catch (error) {
    if (disposed || epoch !== sessionEpoch) return;
    const code = channelErrorCode(error);
    if (code === 'PUBLISH_DRAFT_VERSION_CONFLICT' || code === 'PUBLISH_DRAFT_NOT_FOUND') {
      deleteTarget.value = null;
      feedback.message.warning(code === 'PUBLISH_DRAFT_NOT_FOUND'
        ? channelError(error)
        : $t('gainosChannels.drafts.versionConflictReload'));
      void fetchDrafts();
      return;
    }
    deleteError.value = channelError(error);
  } finally {
    if (deleteAbort === controller) deleteAbort = null;
    if (!disposed && epoch === sessionEpoch) deleteBusy.value = false;
  }
}

async function refreshAll() {
  if (disposed || !canRead.value) return;
  clearSearchTimer();
  await Promise.all([refreshCapabilities(true), loadAccounts(), fetchDrafts()]);
}

watch(
  () => [route.query.view, route.query.provider],
  ([rawView, rawProvider]) => {
    const nextScope: DraftScopeView = rawView === 'mine' ? 'mine' : 'all';
    const nextProvider = publishProviderFilter(rawProvider);
    if (nextScope === scopeView.value && nextProvider === providerFilter.value) return;
    scopeView.value = nextScope;
    providerFilter.value = nextProvider;
    nextCursor.value = null;
    void fetchDrafts();
  },
);

function suspendRequests() {
  sessionEpoch += 1;
  clearSearchTimer();
  clearFocusTimer();
  abortInFlightList();
  accountAbort?.abort();
  deleteAbort?.abort();
  deleteTarget.value = null;
  deleteBusy.value = false;
  deleteError.value = '';
}

watch(() => publishQueue.sessionChecking, (checking) => {
  if (checking) {
    suspendRequests();
  } else if (canRead.value) {
    void ensureLoaded();
    void refreshAll();
  }
}, { flush: 'sync' });

watch(session, async (scope) => {
  suspendRequests();
  const epoch = sessionEpoch;
  accounts.value = [];
  accountsKnown.value = false;
  drafts.value = [];
  nextCursor.value = null;
  totalCount.value = null;
  searchInput.value = '';
  lastCommittedSearch = '';
  appliedFilterKey = '';
  loadedMutationEpoch = -1;
  menuId.value = '';
  closePreview(false);
  listError.value = '';
  lastFailedAppend.value = false;
  if (!scope) return;
  // 等待各共享 Store 完成同轮身份切换，同一用户退出再登录也必须重新取数。
  await nextTick();
  if (disposed || epoch !== sessionEpoch || !canRead.value) return;
  void ensureLoaded();
  void refreshAll();
}, { immediate: true, flush: 'sync' });

onUnmounted(() => {
  disposed = true;
  suspendRequests();
});
</script>

<template>
  <Alert v-if="publishQueue.sessionInvalidated" :message="$t('gainosChannels.errors.sessionChanged')" type="warning" show-icon />
  <Alert v-else-if="publishQueue.sessionChecking" :message="$t('gainosChannels.errors.sessionChecking')" type="info" show-icon />
  <main v-else class="pd-page @container grid-cols-1">
    <header class="pd-header">
      <div class="pd-header__title-wrap">
        <h1 class="pd-header__title">{{ $t('gainosChannels.drafts.title') }}</h1>
        <Popover
          placement="bottomLeft"
          :trigger="['hover', 'focus', 'click']"
          :title="$t('gainosChannels.drafts.permissionHelpTitle')"
        >
          <template #content>
            <p class="pd-help-pop">{{ $t('gainosChannels.drafts.visibilityNotice') }}</p>
          </template>
          <Button
            type="text"
            size="small"
            class="pd-help-btn"
            :aria-label="$t('gainosChannels.drafts.permissionHelpTitle')"
          >
            <template #icon>
              <IconifyIcon icon="lucide:circle-help" class="size-4" aria-hidden="true" />
            </template>
          </Button>
        </Popover>
      </div>
      <div v-if="publishing" class="pd-header__actions">
        <Button type="primary" @click="router.push('/publishing')">
          <template #icon>
            <IconifyIcon icon="lucide:plus" aria-hidden="true" />
          </template>
          {{ $t('gainosChannels.drafts.newPost') }}
        </Button>
      </div>
    </header>

    <GsToolbar class="pd-toolbar">
      <GsSegmented
        :ariaLabel="$t('gainosChannels.drafts.title')"
        :model-value="scopeView"
        :options="scopeOptions"
        @update:model-value="onScopeChange"
      />
      <Select
        :value="providerFilter"
        :options="platformOptions"
        :aria-label="$t('gainosChannels.drafts.filterPlatform')"
        class="pd-platform-select"
        @update:value="onProviderChange"
      />
      <Input
        v-model:value="searchInput"
        allow-clear
        class="pd-search-input"
        :placeholder="$t('gainosChannels.drafts.searchPlaceholder')"
        :aria-label="$t('gainosChannels.drafts.searchPlaceholder')"
        @change="onSearchChange"
        @press-enter="triggerSearchNow"
      >
        <template #prefix>
          <IconifyIcon icon="lucide:search" class="size-3.5 pd-search-icon" aria-hidden="true" />
        </template>
      </Input>
      <div class="pd-toolbar-right">
        <Button
          :disabled="!canClearToolbar"
          @click="clearFilters"
        >
          {{ $t('gainosChannels.drafts.clearAction') }}
        </Button>
        <Tooltip :title="$t('gainosChannels.refresh')" :trigger="['hover', 'focus']">
          <Button
            class="pd-refresh-btn"
            :aria-label="$t('gainosChannels.refresh')"
            :aria-busy="isBusy"
            :aria-disabled="isBusy"
            @click="!isBusy && refreshAll()"
          >
            <template #icon>
              <IconifyIcon :icon="isBusy ? 'lucide:hourglass' : 'lucide:refresh-cw'" aria-hidden="true" />
            </template>
          </Button>
        </Tooltip>
      </div>
    </GsToolbar>

    <Alert v-if="listError" :message="listError" type="error" show-icon>
      <template #action>
        <Button size="small" @click="retryLastFailed">
          {{ $t('gainosChannels.drafts.retryAction') }}
        </Button>
      </template>
    </Alert>

    <section class="pd-table" :aria-label="$t('gainosChannels.drafts.title')" :aria-busy="isBusy">
      <div class="pd-line pd-head-row" aria-hidden="true">
        <span>{{ $t('gainosChannels.drafts.colContent') }}</span>
        <span>{{ $t('gainosChannels.drafts.colAccount') }}</span>
        <span class="pd-col-owner">{{ $t('gainosChannels.drafts.colCreator') }}</span>
        <span>{{ $t('gainosChannels.drafts.colUpdated') }}</span>
        <span class="pd-col-actions-head">{{ $t('gainosChannels.drafts.colActions') }}</span>
      </div>

      <div
        v-if="!decoratedDrafts.length && (loading || pendingSearch)"
        class="pd-placeholder"
        role="status"
        :aria-label="$t('gainosChannels.loading')"
      >
        <Skeleton :title="false" :paragraph="{ rows: 6 }" />
      </div>

      <GsEmpty
        v-else-if="!decoratedDrafts.length && !listError"
        :title="hasActiveFilters ? $t('gainosChannels.drafts.emptyFiltered') : $t('gainosChannels.drafts.empty')"
        :description="hasActiveFilters ? $t('gainosChannels.drafts.emptyFilteredHint') : $t('gainosChannels.drafts.emptyHint')"
      >
        <template #actions>
          <Button v-if="hasActiveFilters" @click="clearFilters">
            {{ $t('gainosChannels.drafts.clearAction') }}
          </Button>
          <Button
            v-else-if="publishing && draftsAvailable"
            type="primary"
            @click="router.push('/publishing')"
          >
            {{ $t('gainosChannels.drafts.goCompose') }}
          </Button>
        </template>
      </GsEmpty>

      <article
        v-for="row in decoratedDrafts"
        :key="row.draft.draftId"
        class="pd-line pd-row"
        :class="{ 'is-selected': previewDraftId === row.draft.draftId }"
        @click="onRowClick(row, $event)"
      >
        <!-- 第一列：封面 + 正文摘要 + 内容类型 / 分平台 / 异常提示 -->
        <div class="pd-col-content">
          <button
            type="button"
            class="pd-cover-btn"
            :class="{
              'is-text': !row.coverAsset,
              'is-unavailable': row.coverAsset?.available === false,
            }"
            :aria-label="$t('gainosChannels.drafts.coverLabel')"
            @click.stop="openPreview(row, $event.currentTarget as HTMLElement)"
          >
            <template v-if="!row.coverAsset">
              <IconifyIcon icon="lucide:file-text" class="size-4 pd-cover-icon" aria-hidden="true" />
            </template>
            <template v-else-if="row.coverAsset.available === false">
              <IconifyIcon icon="lucide:image-off" class="size-4 pd-cover-icon" aria-hidden="true" />
            </template>
            <template v-else-if="row.coverAsset.kind === 'video'">
              <video
                v-if="row.coverAsset.previewUrl"
                :src="row.coverAsset.previewUrl"
                muted
                playsinline
                preload="metadata"
                class="pd-cover-media"
              />
              <span class="pd-cover-badge pd-cover-badge--video">
                <IconifyIcon icon="lucide:play" class="size-2.5" aria-hidden="true" />
              </span>
            </template>
            <template v-else>
              <img
                v-if="row.coverAsset.previewUrl"
                :src="row.coverAsset.previewUrl"
                :alt="row.coverAsset.fileName || ''"
                loading="lazy"
                class="pd-cover-media"
              />
              <IconifyIcon v-else icon="lucide:paperclip" class="size-4 pd-cover-icon" aria-hidden="true" />
            </template>
            <span
              v-if="row.totalMediaCount > 1"
              class="pd-cover-badge pd-cover-badge--count tabular-nums"
            >
              {{ row.totalMediaCount }}
            </span>
          </button>

          <div class="pd-copy">
            <button
              type="button"
              class="pd-subject-btn"
              :class="{ 'is-placeholder': row.isExcerptPlaceholder }"
              :title="row.excerpt"
              @click.stop="openPreview(row, $event.currentTarget as HTMLElement)"
            >
              {{ row.excerpt }}
            </button>
            <div class="pd-submeta">
              <span class="pd-submeta-text">
                {{ row.contentTypeLabel }}<template v-if="row.hasPlatformCustomization"> · {{ $t('gainosChannels.drafts.overrideBadge') }}</template><span class="pd-compact-owner"> · {{ row.isSelf ? $t('gainosChannels.drafts.authorSelf') : row.authorName }}</span>
              </span>
              <GsTag v-if="row.hasUnavailableAssets" tone="danger" class="pd-inline-tag">
                {{ $t('gainosChannels.drafts.assetUnavailableTag') }}
              </GsTag>
              <GsTag v-if="row.hasUnboundAccounts" tone="warning" class="pd-inline-tag">
                {{ $t('gainosChannels.drafts.accountUnboundTag') }}
              </GsTag>
            </div>
          </div>
        </div>

        <!-- 第二列：平台与账号（单个：icon + 用户名/小字平台；多个：icons + 数量） -->
        <div class="pd-col-account">
          <div v-if="row.targets.length === 1 && row.targets[0]" class="pd-identity">
            <ChannelPlatformIcon
              :provider="row.targets[0].provider"
              size="sm"
              :muted="row.targets[0].status === 'unavailable'"
            />
            <span class="pd-identity__text">
              <span class="pd-account-name" :title="row.targets[0].displayName">
                {{ row.targets[0].displayName }}
              </span>
              <small class="pd-platform-sub">
                {{ platformLabel(row.targets[0].provider) }}<template v-if="row.targets[0].status === 'unavailable'"> · {{ $t('gainosChannels.drafts.accountUnavailable') }}</template>
              </small>
            </span>
          </div>
          <div v-else-if="row.targets.length > 1" class="pd-multi-account">
            <div class="pd-logos">
              <ChannelPlatformIcon
                v-for="provider in row.uniqueTargetProviders"
                :key="provider"
                :provider="provider"
                :title="platformLabel(provider)"
                size="sm"
              />
            </div>
            <small class="pd-platform-sub tabular-nums">
              {{ $t('gainosChannels.drafts.accountCount', { count: row.targets.length }) }}<template v-if="row.unavailableAccountCount > 0"> · {{ $t('gainosChannels.drafts.unboundCount', { count: row.unavailableAccountCount }) }}</template>
            </small>
          </div>
          <div v-else-if="row.providers.length" class="pd-multi-account">
            <div class="pd-logos">
              <ChannelPlatformIcon
                v-for="provider in row.providers"
                :key="provider"
                :provider="provider"
                :title="platformLabel(provider)"
                size="sm"
              />
            </div>
            <small class="pd-platform-sub">{{ $t('gainosChannels.drafts.noAccountsSelected') }}</small>
          </div>
          <small v-else class="pd-platform-sub">
            {{ $t('gainosChannels.drafts.noAccountsSelected') }}
          </small>
        </div>

        <!-- 第三列：创建人 -->
        <span class="pd-col-owner" :title="row.authorName">
          {{ row.isSelf ? $t('gainosChannels.drafts.authorSelf') : row.authorName }}
        </span>

        <!-- 第四列：更新时间 -->
        <time :datetime="row.draft.updatedAt" class="pd-col-time tabular-nums">
          {{ row.formattedUpdatedAt }}
        </time>

        <!-- 第五列：操作（继续编辑/另存编辑 + 导入发布 + 更多菜单） -->
        <div class="pd-col-actions" @click.stop>
          <Button
            v-if="publishing"
            type="link"
            class="pd-action-btn"
            @click="openDraftForEdit(row.draft.draftId)"
          >
            {{ row.canManage ? $t('gainosChannels.drafts.continueEditAction') : $t('gainosChannels.drafts.saveAsEditAction') }}
          </Button>
          <Button
            v-if="publishing"
            type="link"
            class="pd-action-btn"
            @click="openDraftForSend(row.draft.draftId)"
          >
            {{ $t('gainosChannels.drafts.sendAction') }}
          </Button>
          <Popover
            placement="bottomRight"
            trigger="click"
            :open="menuId === row.draft.draftId"
            @open-change="menuId = $event ? row.draft.draftId : (menuId === row.draft.draftId ? '' : menuId)"
          >
            <template #content>
              <div class="pd-more-menu" @keydown.esc="menuId = ''">
                <Button
                  type="text"
                  block
                  class="pd-menu-item"
                  @click="openPreviewFromMenu(row)"
                >
                  {{ $t('gainosChannels.drafts.previewAction') }}
                </Button>
                <Button
                  v-if="row.canManage"
                  type="text"
                  danger
                  block
                  class="pd-menu-item"
                  :disabled="deleteBusy"
                  @click="askDelete(row.draft)"
                >
                  {{ $t('gainosChannels.drafts.deleteAction') }}
                </Button>
                <small v-else class="pd-menu-hint">
                  {{ $t('gainosChannels.drafts.onlyManagerDeleteHint') }}
                </small>
              </div>
            </template>
            <Button
              :id="'draft-more-' + row.draft.draftId"
              type="text"
              class="pd-more-btn"
              :aria-label="$t('gainosChannels.drafts.moreActions')"
              @keydown.esc="menuId = ''"
            >
              <template #icon>
                <IconifyIcon icon="lucide:ellipsis" aria-hidden="true" />
              </template>
            </Button>
          </Popover>
        </div>
      </article>
    </section>

    <div v-if="footerSummaryText || nextCursor" class="pd-footer">
      <small v-if="footerSummaryText" class="pd-total tabular-nums">
        {{ footerSummaryText }}
      </small>
      <Button
        v-if="nextCursor"
        :loading="loadingMore"
        :disabled="isBusy"
        @click="loadMore"
      >
        {{ $t('gainosChannels.drafts.loadMore') }}
      </Button>
    </div>

    <!-- 右侧草稿预览抽屉 -->
    <GsDrawer
      :open="Boolean(previewRow)"
      :title="$t('gainosChannels.drafts.previewTitle')"
      :subtitle="previewRow ? `${previewRow.authorName}${previewRow.isSelf ? ` (${$t('gainosChannels.drafts.authorSelf')})` : ''} · ${$t('gainosChannels.drafts.updatedAt', { time: previewRow.formattedUpdatedAt })}` : undefined"
      width="min(620px, 100vw)"
      @close="closePreview(true)"
      @update:open="(val) => { if (!val) closePreview(true); }"
    >
      <template v-if="previewRow">
        <!-- 异常与权限 -->
        <section class="pd-drawer-section">
          <h2 class="pd-drawer-heading">{{ $t('gainosChannels.drafts.drawerSectionPermissions') }}</h2>
          <Alert
            v-if="previewRow.hasUnavailableAssets"
            type="error"
            show-icon
            :message="$t('gainosChannels.drafts.drawerUnavailableAssets', { count: previewRow.unavailableAssetsCount })"
          />
          <Alert
            v-if="previewRow.hasUnboundAccounts"
            type="warning"
            show-icon
            :message="$t('gainosChannels.drafts.drawerUnboundAccounts', { accounts: previewRow.unavailableAccountNames.join('、') })"
          />
          <div class="pd-drawer-note">
            <GsTag :tone="previewRow.canManage ? 'info' : 'neutral'">
              {{ previewRow.canManage ? $t('gainosChannels.drafts.continueEditAction') : $t('gainosChannels.drafts.saveAsEditAction') }}
            </GsTag>
            <p class="pd-drawer-note__text">
              {{ previewRow.canManage ? $t('gainosChannels.drafts.drawerPermissionCanManage') : $t('gainosChannels.drafts.drawerPermissionMemberCopy') }}
            </p>
          </div>
          <small class="pd-drawer-meta tabular-nums">
            {{ $t('gainosChannels.drafts.drawerMetaCreated', { time: previewRow.formattedCreatedAt }) }}
          </small>
        </section>

        <!-- 完整共用及分平台文案 -->
        <section class="pd-drawer-section">
          <h2 class="pd-drawer-heading">{{ $t('gainosChannels.drafts.drawerSectionText') }}</h2>
          <div class="pd-drawer-block">
            <div class="pd-drawer-block__label">{{ $t('gainosChannels.drafts.drawerSharedText') }}</div>
            <p
              v-if="(previewRow.draft.commonText ?? '').trim()"
              class="pd-drawer-caption"
            >
              {{ previewRow.draft.commonText }}
            </p>
            <p v-else class="pd-drawer-muted">
              {{ $t('gainosChannels.drafts.drawerSharedTextEmpty') }}
            </p>
          </div>
          <div
            v-for="entry in previewRow.customTextEntries"
            :key="entry.provider"
            class="pd-drawer-block"
          >
            <div class="pd-drawer-block__label pd-drawer-platform-head">
              <ChannelPlatformIcon :provider="entry.provider" size="sm" />
              <span>{{ $t('gainosChannels.drafts.drawerCustomTextTitle', { platform: platformLabel(entry.provider) }) }}</span>
            </div>
            <p v-if="entry.text.trim()" class="pd-drawer-caption">{{ entry.text }}</p>
            <p v-else class="pd-drawer-muted">{{ $t('gainosChannels.drafts.drawerCustomTextEmpty') }}</p>
          </div>
        </section>

        <!-- 全部素材（共用 + 分平台覆盖） -->
        <section class="pd-drawer-section">
          <h2 class="pd-drawer-heading">
            {{ $t('gainosChannels.drafts.drawerSectionMedia', { count: previewRow.totalMediaCount }) }}
          </h2>
          <template v-if="previewRow.sharedAssets.length || previewRow.overrideMediaGroups.length">
            <div v-if="previewRow.sharedAssets.length" class="pd-drawer-media-group">
              <div class="pd-drawer-block__label">{{ $t('gainosChannels.drafts.drawerSharedMedia') }}</div>
              <div class="pd-drawer-media-grid">
                <div
                  v-for="asset in previewRow.sharedAssets"
                  :key="asset.assetId"
                  class="pd-drawer-media-card"
                  :class="{ 'is-unavailable': asset.available === false }"
                >
                  <div class="pd-drawer-media-frame">
                    <template v-if="asset.available === false">
                      <IconifyIcon icon="lucide:image-off" class="size-5 pd-cover-icon" aria-hidden="true" />
                    </template>
                    <video
                      v-else-if="asset.kind === 'video'"
                      :src="asset.previewUrl"
                      controls
                      muted
                      playsinline
                      preload="metadata"
                      class="pd-drawer-media"
                    />
                    <img
                      v-else-if="asset.previewUrl"
                      :src="asset.previewUrl"
                      :alt="asset.fileName || ''"
                      class="pd-drawer-media"
                    />
                    <IconifyIcon v-else icon="lucide:paperclip" class="size-5 pd-cover-icon" aria-hidden="true" />
                  </div>
                  <div class="pd-drawer-media-meta">
                    <span class="truncate" :title="asset.fileName || ''">
                      {{ asset.fileName || (asset.kind === 'video' ? $t('gainosChannels.drafts.videoTag') : $t('gainosChannels.publishing.formImage')) }}
                    </span>
                    <GsTag v-if="asset.available === false" tone="danger">
                      {{ $t('gainosChannels.drafts.assetUnavailableTag') }}
                    </GsTag>
                    <small v-else-if="asset.kind === 'video' && formatDuration(asset.durationMs)" class="tabular-nums">
                      {{ formatDuration(asset.durationMs) }}
                    </small>
                  </div>
                </div>
              </div>
            </div>

            <div
              v-for="group in previewRow.overrideMediaGroups"
              :key="group.provider"
              class="pd-drawer-media-group"
            >
              <div class="pd-drawer-block__label pd-drawer-platform-head">
                <ChannelPlatformIcon :provider="group.provider" size="sm" />
                <span>{{ $t('gainosChannels.drafts.drawerOverrideMedia', { platform: platformLabel(group.provider) }) }}</span>
              </div>
              <div v-if="group.assets.length" class="pd-drawer-media-grid">
                <div
                  v-for="asset in group.assets"
                  :key="asset.assetId"
                  class="pd-drawer-media-card"
                  :class="{ 'is-unavailable': asset.available === false }"
                >
                  <div class="pd-drawer-media-frame">
                    <template v-if="asset.available === false">
                      <IconifyIcon icon="lucide:image-off" class="size-5 pd-cover-icon" aria-hidden="true" />
                    </template>
                    <video
                      v-else-if="asset.kind === 'video'"
                      :src="asset.previewUrl"
                      controls
                      muted
                      playsinline
                      preload="metadata"
                      class="pd-drawer-media"
                    />
                    <img
                      v-else-if="asset.previewUrl"
                      :src="asset.previewUrl"
                      :alt="asset.fileName || ''"
                      class="pd-drawer-media"
                    />
                    <IconifyIcon v-else icon="lucide:paperclip" class="size-5 pd-cover-icon" aria-hidden="true" />
                  </div>
                  <div class="pd-drawer-media-meta">
                    <span class="truncate" :title="asset.fileName || ''">
                      {{ asset.fileName || (asset.kind === 'video' ? $t('gainosChannels.drafts.videoTag') : $t('gainosChannels.publishing.formImage')) }}
                    </span>
                    <GsTag v-if="asset.available === false" tone="danger">
                      {{ $t('gainosChannels.drafts.assetUnavailableTag') }}
                    </GsTag>
                    <GsTag v-else-if="asset.igCropped" tone="info">
                      {{ $t('gainosChannels.publishing.usingIgCroppedCopy') }}
                    </GsTag>
                  </div>
                </div>
              </div>
              <p v-else class="pd-drawer-muted">
                {{ $t('gainosChannels.drafts.drawerOverrideMediaCleared', { platform: platformLabel(group.provider) }) }}
              </p>
            </div>
          </template>
          <p v-else class="pd-drawer-muted">
            {{ $t('gainosChannels.drafts.drawerNoMedia') }}
          </p>
        </section>

        <!-- 目标账号 -->
        <section class="pd-drawer-section">
          <h2 class="pd-drawer-heading">
            {{ $t('gainosChannels.drafts.drawerSectionAccounts', { count: previewRow.targets.length }) }}
          </h2>
          <ul v-if="previewRow.targets.length" class="pd-drawer-account-list">
            <li
              v-for="target in previewRow.targets"
              :key="target.id"
              class="pd-drawer-account-item"
            >
              <div class="pd-identity">
                <ChannelPlatformIcon
                  :provider="target.provider"
                  size="sm"
                  :muted="target.status === 'unavailable'"
                />
                <span class="pd-identity__text">
                  <span class="pd-account-name" :title="target.displayName">{{ target.displayName }}</span>
                  <small class="pd-platform-sub">{{ platformLabel(target.provider) }}</small>
                </span>
              </div>
              <GsTag v-if="target.status === 'available'" tone="success">
                {{ $t('gainosChannels.drafts.drawerAccountConnected') }}
              </GsTag>
              <GsTag v-else-if="target.status === 'unavailable'" tone="warning">
                {{ target.reason === 'unbound' ? $t('gainosChannels.drafts.accountUnavailable') : $t('gainosChannels.drafts.drawerAccountUnavailable') }}
              </GsTag>
            </li>
          </ul>
          <p v-else class="pd-drawer-muted">
            {{ $t('gainosChannels.drafts.noAccountsSelected') }}
          </p>
        </section>

        <!-- 平台设置与形态 -->
        <section class="pd-drawer-section">
          <h2 class="pd-drawer-heading">{{ $t('gainosChannels.drafts.drawerSectionSettings') }}</h2>
          <div
            v-if="previewRow.platformSettings.length || previewRow.draft.editorState.evidenceDraftId"
            class="pd-drawer-settings-list"
          >
            <div
              v-for="group in previewRow.platformSettings"
              :key="group.provider"
              class="pd-drawer-block"
            >
              <div class="pd-drawer-block__label pd-drawer-platform-head">
                <ChannelPlatformIcon :provider="group.provider" size="sm" />
                <span>{{ platformLabel(group.provider) }}</span>
                <GsTag v-if="group.formLabel" tone="neutral">{{ group.formLabel }}</GsTag>
              </div>
              <div v-if="group.chips.length" class="pd-drawer-chips">
                <GsTag v-for="chip in group.chips" :key="chip.key" tone="neutral">
                  {{ chip.label }}
                </GsTag>
              </div>
            </div>
            <div v-if="previewRow.draft.editorState.evidenceDraftId" class="pd-drawer-chips">
              <GsTag tone="info">{{ $t('gainosChannels.drafts.drawerEvidenceAttached') }}</GsTag>
            </div>
          </div>
          <p v-else class="pd-drawer-muted">
            {{ $t('gainosChannels.drafts.drawerNoSettings') }}
          </p>
        </section>
      </template>

      <template v-if="previewRow && publishing" #footer>
        <Button @click="openDraftForSend(previewRow.draft.draftId)">
          <template #icon>
            <IconifyIcon icon="lucide:send" class="size-3.5" aria-hidden="true" />
          </template>
          {{ $t('gainosChannels.drafts.sendAction') }}
        </Button>
        <Button type="primary" @click="openDraftForEdit(previewRow.draft.draftId)">
          <template #icon>
            <IconifyIcon icon="lucide:pencil" class="size-3.5" aria-hidden="true" />
          </template>
          {{ previewRow.canManage ? $t('gainosChannels.drafts.continueEditAction') : $t('gainosChannels.drafts.saveAsEditAction') }}
        </Button>
      </template>
    </GsDrawer>

    <!-- 删除二次确认弹窗（仅作者/管理员，保留版本冲突与在途保护） -->
    <Modal
      :open="Boolean(deleteTarget)"
      :destroy-on-close="true"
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
      @cancel="cancelDelete"
      @ok="confirmDelete"
    >
      <div class="grid gap-3">
        <template v-if="deleteTarget">
          <PublishExcerpt :text="pickDraftExcerpt(deleteTarget).text" />
          <span class="pd-modal-meta tabular-nums">
            {{ deleteTarget.createdByName || $t('gainosChannels.drafts.authorUnknown') }} · {{ formatDate(deleteTarget.updatedAt) }}
          </span>
        </template>
        <Alert v-if="deleteError" :message="deleteError" type="error" show-icon />
        <p class="pd-modal-desc">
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
  gap: 12px;
  width: 100%;
  max-width: var(--gs-page-max);
  padding: 0 var(--gs-page-pad) 48px;
  color: var(--gs-fg);
  font-size: 14px;
}
.pd-header, .pd-header__title-wrap, .pd-header__actions, .pd-toolbar-right, .pd-col-content, .pd-submeta, .pd-identity, .pd-logos, .pd-col-actions, .pd-col-actions-head, .pd-footer, .pd-drawer-platform-head, .pd-drawer-media-meta, .pd-drawer-account-item, .pd-drawer-chips {
  display: flex;
  align-items: center;
}
.pd-header {
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  min-height: 56px;
  padding: 16px 0 14px;
  border-bottom: 1px solid var(--gs-border);
}
.pd-header__title-wrap { gap: 6px; min-width: 0; }
.pd-header__title {
  margin: 0;
  color: var(--gs-fg);
  font-size: 20px;
  line-height: 28px;
  font-weight: 600;
  letter-spacing: -0.015em;
}
.pd-help-btn { display: inline-grid; place-items: center; width: 28px; height: 28px; padding: 0; color: var(--gs-fg-muted); }
.pd-help-pop { margin: 0; max-width: 300px; font-size: 13px; line-height: 1.6; color: var(--gs-fg-2); }
.pd-header__actions, .pd-toolbar-right { gap: 8px; }
.pd-toolbar { gap: 8px 10px; }
.pd-platform-select { width: 140px; min-width: 120px; }
.pd-search-input { flex: 1 1 220px; min-width: 160px; max-width: 320px; }
.pd-search-icon, .pd-cover-icon { color: var(--gs-fg-muted); }
.pd-toolbar-right { margin-inline-start: auto; }
.pd-refresh-btn[aria-busy='true'] { cursor: progress; }
.pd-table {
  min-width: 0;
  border: 1px solid var(--gs-border);
  border-radius: 10px;
  background: var(--gs-surface);
  box-shadow: var(--gs-shadow-card);
}
.pd-placeholder { padding: 20px; }
.pd-line {
  display: grid;
  align-items: center;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  padding: 12px;
  overflow-wrap: anywhere;
}
.pd-line > *, .pd-col-content, .pd-copy, .pd-submeta, .pd-submeta-text, .pd-identity, .pd-identity__text, .pd-multi-account, .pd-drawer-media-meta { min-width: 0; }
.pd-head-row {
  display: none;
  background: var(--gs-table-head);
  border-bottom: 1px solid var(--gs-divider);
  border-radius: 10px 10px 0 0;
  font-size: 12px;
  font-weight: 500;
  color: var(--gs-fg-muted);
  padding-block: 10px;
}
.pd-row { cursor: pointer; }
.pd-row + .pd-row { border-top: 1px solid var(--gs-divider); }
.pd-row:last-child { border-end-start-radius: 10px; border-end-end-radius: 10px; }
.pd-row:is(:hover, :focus-within) { background: var(--gs-surface-2); }
.pd-row.is-selected { background: var(--gs-accent-soft); }
.pd-col-content { gap: 12px; }
.pd-cover-btn {
  position: relative;
  width: 48px;
  height: 48px;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: var(--gs-surface-2);
  color: var(--gs-fg-muted);
  overflow: hidden;
  cursor: pointer;
}
.pd-cover-btn.is-unavailable { border-style: dashed; background: var(--gs-surface-3); }
.pd-cover-media, .pd-drawer-media { width: 100%; height: 100%; object-fit: cover; display: block; }
.pd-cover-badge {
  position: absolute;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  background: var(--gs-hero-from);
  color: var(--gs-on-overlay);
  font-size: 10px;
  font-weight: 600;
  line-height: 14px;
  opacity: 0.88;
}
.pd-cover-badge--video { left: 4px; bottom: 4px; padding: 2px 4px; }
.pd-cover-badge--count { right: 4px; bottom: 4px; min-width: 16px; padding: 0 4px; }
.pd-copy { display: grid; gap: 3px; flex: 1 1 auto; }
.pd-subject-btn {
  display: block;
  width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--gs-fg);
  font: inherit;
  font-weight: 500;
  line-height: 22px;
  text-align: start;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}
.pd-subject-btn:hover { color: var(--gs-accent-fg); }
.pd-subject-btn.is-placeholder { color: var(--gs-fg-muted); font-weight: 400; }
.pd-submeta { flex-wrap: wrap; gap: 6px; font-size: 12px; line-height: 20px; color: var(--gs-fg-muted); }
.pd-submeta-text, .pd-account-name, .pd-platform-sub, .pd-col-owner {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pd-inline-tag { flex-shrink: 0; }
.pd-identity { gap: 8px; }
.pd-identity__text, .pd-multi-account, .pd-more-menu, .pd-drawer-section, .pd-drawer-block, .pd-drawer-media-group, .pd-drawer-settings-list { display: grid; }
.pd-account-name { display: block; font-size: 13px; font-weight: 500; line-height: 20px; color: var(--gs-fg); }
.pd-platform-sub { display: block; font-size: 12px; line-height: 18px; color: var(--gs-fg-muted); }
.pd-multi-account { gap: 2px; }
.pd-logos { gap: 4px; flex-wrap: wrap; }
.pd-col-owner { display: none; font-size: 12px; color: var(--gs-fg-muted); }
.pd-col-time, .pd-total, .pd-drawer-meta, .pd-modal-meta { font-size: 12px; color: var(--gs-fg-muted); }
.pd-col-time { white-space: nowrap; }
.pd-col-actions, .pd-col-actions-head { justify-content: flex-end; gap: 2px; flex-wrap: wrap; }
.pd-action-btn { padding-inline: 5px; font-size: 13px; height: auto; line-height: 1.3; white-space: normal; }
.pd-more-btn { width: 32px; padding: 0; display: inline-grid; place-items: center; flex-shrink: 0; }
.pd-more-menu { gap: 2px; min-width: 128px; max-width: min(240px, 75vw); }
.pd-menu-item { text-align: start; justify-content: flex-start; }
.pd-menu-hint { display: block; padding: 6px 8px; font-size: 12px; line-height: 1.5; color: var(--gs-fg-muted); }
.pd-footer { justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.pd-drawer-section { gap: 10px; }
.pd-drawer-heading { margin: 0; font-size: 13px; font-weight: 600; color: var(--gs-fg); }
.pd-drawer-note, .pd-drawer-block, .pd-drawer-account-item {
  padding: 10px 12px;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: var(--gs-surface-3);
}
.pd-drawer-note { display: flex; align-items: flex-start; gap: 8px; }
.pd-drawer-note__text { margin: 0; font-size: 12.5px; line-height: 1.6; color: var(--gs-fg-2); }
.pd-drawer-block { gap: 6px; }
.pd-drawer-block__label { font-size: 12px; font-weight: 500; color: var(--gs-fg-muted); }
.pd-drawer-platform-head { gap: 8px; flex-wrap: wrap; }
.pd-drawer-caption, .pd-modal-desc { margin: 0; font-size: 14px; line-height: 1.6; }
.pd-drawer-caption { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--gs-fg); }
.pd-modal-desc { color: var(--gs-fg-2); }
.pd-drawer-muted { margin: 0; font-size: 13px; color: var(--gs-fg-muted); }
.pd-drawer-media-group, .pd-drawer-settings-list { gap: 8px; }
.pd-drawer-media-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(128px, 1fr)); gap: 10px; }
.pd-drawer-media-card {
  display: grid;
  gap: 6px;
  padding: 6px;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: var(--gs-surface-3);
}
.pd-drawer-media-card.is-unavailable { border-style: dashed; }
.pd-drawer-media-frame {
  position: relative;
  aspect-ratio: 1;
  border-radius: 6px;
  overflow: hidden;
  background: var(--gs-surface-2);
  display: grid;
  place-items: center;
}
.pd-drawer-media-meta { justify-content: space-between; gap: 6px; font-size: 12px; color: var(--gs-fg-muted); }
.pd-drawer-account-list { margin: 0; padding: 0; list-style: none; display: grid; gap: 8px; }
.pd-drawer-account-item { justify-content: space-between; gap: 12px; padding-block: 8px; }
.pd-drawer-chips { flex-wrap: wrap; gap: 6px; }

@container (min-width: 760px) {
  .pd-line { grid-template-columns: minmax(0, 2fr) minmax(150px, 0.95fr) 128px 196px; gap: 12px; padding: 12px 14px; }
  .pd-head-row { display: grid; padding-block: 10px; }
  .pd-row { height: 76px; }
  .pd-submeta { flex-wrap: nowrap; overflow: hidden; }
  .pd-col-actions { flex-wrap: nowrap; }
}
@container (min-width: 960px) {
  .pd-line { grid-template-columns: minmax(0, 2.2fr) minmax(168px, 1fr) minmax(84px, 0.55fr) 136px 212px; gap: 14px; }
  .pd-col-owner { display: block; }
  .pd-compact-owner { display: none; }
}
@container (min-width: 1120px) {
  .pd-line { grid-template-columns: minmax(0, 2.2fr) minmax(168px, 1fr) minmax(84px, 0.55fr) 136px 248px; }
}
@container (max-width: 759px) {
  .pd-platform-select { flex: 1 1 130px; width: auto; }
  .pd-search-input { flex: 1 1 100%; max-width: none; }
  .pd-toolbar-right { margin-inline-start: 0; }
  .pd-row { grid-template-columns: minmax(0, 1fr) auto; gap: 8px 10px; }
  .pd-col-content { grid-column: 1 / -1; }
  .pd-col-account { grid-column: 1; grid-row: 2; }
  .pd-col-time { grid-column: 2; grid-row: 2; justify-self: end; }
  .pd-col-actions { grid-column: 1 / -1; grid-row: 3; justify-content: flex-end; padding-top: 4px; border-top: 1px solid var(--gs-divider); }
}
@media (pointer: coarse) {
  .pd-action-btn, .pd-more-btn { min-height: 40px; }
  .pd-more-btn { width: 40px; }
}
</style>
