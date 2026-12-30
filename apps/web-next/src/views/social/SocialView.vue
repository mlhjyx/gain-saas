<script setup lang="ts">
import { countryCodes, distributionProblem, instagramDimensionsValid, readSettings,
  type ComposeAssetItem, type CropSource, type MediaIntent, type MediaSelection, type MediaOverrides, type PlatformMedia } from '@/domains/social/post-options';
import { draftExcerpt, draftSlots, sameCustomText, sameMediaSlots, validCropLayout } from '@/domains/social/draft-content';
import SocialPlatformCopy from './SocialPlatformCopy.vue';
import SocialDistributionSettings from './SocialDistributionSettings.vue';
import SocialMediaEditor from './SocialMediaEditor.vue';
import SocialMediaPlans from './SocialMediaPlans.vue';
import SocialPlatformIcon from './SocialPlatformIcon.vue';
import SocialAccountPicker from './SocialAccountPicker.vue';
import SocialPostPreview from './SocialPostPreview.vue';
import { canSelectAccount, socialProviders as ALL_PROVIDERS, tikTokIdentity } from './publishing-accounts';
import { availablePost } from '@/domains/social/comment-operations';
import { sha256Hex } from '@/utils/sha256';
import { DEFAULT_MAX_VIDEO_BYTES, tikTokVisibility, extractPublishLinks, validateXLinksClient, linkedInTextAllowed,
  isRemoteDeletable, canUndoManualDelete } from '@/domains/social/publish-guards';
import SocialHistoryPane from './SocialHistoryPane.vue';
import { errorFormatter } from '@/utils/api-error';
import { formatDateTime } from '@/utils/format';
import { formatBytes } from '@/utils/format';
import { safeExternalHref } from '@/utils/url';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { LINKEDIN, linkedInMediaAllowed, NO_DESTINATIONS_AVAILABLE } from '@/api/domains/social';
import { createUuidV4, isUnknownOutcomeError } from '@/utils/id';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import SocialAccountSync from './SocialAccountSync.vue';
import { normalizedCopy, useReviewedCopies } from './reviewed-copy';
import SocialEvidenceDrawer from './SocialEvidenceDrawer.vue';
import {
  AlertTriangle,
  BarChart3,
  ArrowRight,
  Check,
  ChevronDown,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileEdit,
  Film,
  Globe,
  ImagePlus,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Upload,
  X,
} from '@lucide/vue';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import {
  cancelSocialAsset,
  cancelSocialConnectionAttempt,
  checkSocialTasksPresence,
  createSocialDraft,
  declareSocialAsset,
  deleteSocialDraft,
  deleteSocialPublishedPost,
  disableSocialAccount,
  getChannelCapabilities,
  getSocialAuthorizeUrl,
  getSocialConnectionAttempt,
  getSocialDraft,
  getSocialPublishBatch,
  getSocialDraftAssetPreviewUrl,
  getTikTokAccountSettings,
  listSocialAccounts,
  listSocialDrafts,
  listSocialReviews,
  listSocialPublishTasks,
  markSocialPostManualDeleted,
  reauthorizeSocialAccount,
  reconcileSocialPublishTask,
  refreshSocialConnectionAttempt,
  selectSocialDestinations,
  startSocialConnectionAttempt,
  submitSocialPublishBatch,
  unbindSocialAccount,
  updateSocialDraft,
  uploadSocialAssetContent,
  withdrawSocialPublishTask,
  type SocialChannelAccount,
  type SocialConnectionAttempt,
  type SocialCustomText,
  type SocialProvider,
  type SocialPublishDraft,
  type SocialPublishBatchInput,
  type SocialPublishTaskItem,
  type SocialPublishTaskListQuery,
} from '@/api/domains/social';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiDrawer,
  UiInput,
  UiSelect,
  UiTooltip,
  type SelectOption,
  type TabOption,
} from '@/components/ui';
import {
  FloatingCommandDock,
  GainIcon,
  IridescentBadge,
  VisualPrismArt,
  type DockAction,
} from '@/components/visual';
import { sseBus } from '@/realtime/sse-bus';
import { useRealtimeStore } from '@/stores/realtime';
import { useSessionStore } from '@/stores/session';
import { copyText } from '@/utils/clipboard';
import SocialCommentsDrawer from './SocialCommentsDrawer.vue';
import SocialDraftDrawer from './SocialDraftDrawer.vue';

type SocialTab = 'compose' | 'drafts' | 'history' | 'accounts';
type ProviderFilter = 'all' | SocialProvider;
type HistoryViewFilter = 'all' | 'attention' | 'progress' | 'finished';

const channelIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const VALID_TABS: readonly SocialTab[] = ['compose', 'drafts', 'history', 'accounts'];
const ALLOWED_UPLOAD_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'video/mp4',
]);

const write = useWriteIntent();
const { t, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();
const sessionGeneration = sessionStore.sessionGeneration;
const realtimeStore = useRealtimeStore();

/** 严格五身份零 403 守卫：仅主工作台 Admin 允许操作账号绑定/重授权/停用/解绑。 */
const isAdmin = computed(
  () => sessionStore.snapshot?.role === 'admin' && !sessionStore.snapshot?.identityOnly,
);

function generateIdempotencyKey(prefix: string): string {
  const raw = createUuidV4();
  return `${prefix}-${raw}`.slice(0, 120);
}

const formatError = errorFormatter(() => t('common.unknownError'), { [NO_DESTINATIONS_AVAILABLE]: () => t('social.accounts.noDestinations') });

function formatDuration(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return '';
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function providerLabel(provider: string): string {
  switch (provider) {
    case 'facebook':
      return t('social.providers.facebook');
    case 'instagram':
      return t('social.providers.instagram');
    case 'tiktok':
      return t('social.providers.tiktok');
    case 'linkedin':
      return t('social.providers.linkedin');
    case 'x':
      return t('social.providers.x');
    default:
      return provider;
  }
}

async function computeFileSha256Hex(file: File): Promise<string> {
  return sha256Hex(new Uint8Array(await file.arrayBuffer()));
}

// ── 1. 单轨 channels SSE 生命周期（红线 8：绝不自建 EventSource / Worker） ──

let releaseChannelsStream: (() => void) | null = null;

// The shared runtime invalidates channel queries even while this page is away.
onMounted(() => {
  releaseChannelsStream = sseBus.acquireChannelsStream();
});

onUnmounted(() => {
  stopAttemptPolling();
  releaseChannelsStream?.();
  releaseChannelsStream = null;
});

// ── 2. 四区 Tab 与旧书签 ?tab= 双向同步 ──

function parseTabParam(raw: unknown): SocialTab {
  if (typeof raw === 'string' && (VALID_TABS as readonly string[]).includes(raw)) {
    return raw as SocialTab;
  }
  return 'compose';
}

const batchRequested = computed(() => route.query.batchId !== undefined && route.query.attemptId === undefined);
const batchId = computed(() => {
  const raw = route.query.batchId;
  return batchRequested.value && typeof raw === 'string' && channelIdPattern.test(raw)
    ? raw.toLowerCase() : '';
});
const requestedTab = computed(() => batchRequested.value ? 'history' : parseTabParam(route.query.tab));
const activeTab = ref<SocialTab>(requestedTab.value);
watch(requestedTab, tab => { activeTab.value = tab; });

function switchTab(next: SocialTab) {
  activeTab.value = next;
  if (route.query.tab !== next || route.query.draftId !== undefined || batchRequested.value) {
    const query = { ...route.query };
    query.tab = next;
    delete query.batchId;
    if (query.draftId !== undefined) {
      delete query.draftId;
      delete query.mode;
    }
    void router.replace({ query, hash: route.hash });
  }
}

const mainTabOptions = computed<TabOption[]>(() => [
  { value: 'compose', label: t('social.tabs.compose') },
  { value: 'drafts', label: t('social.tabs.drafts') },
  { value: 'history', label: t('social.tabs.history') },
  { value: 'accounts', label: t(isAdmin.value ? 'social.tabs.accounts' : 'social.accounts.memberReadonlyTitle') },
]);

const sseBadgeTone = computed<'success' | 'warning' | 'danger' | 'neutral'>(() => {
  switch (realtimeStore.health) {
    case 'connected':
      return 'success';
    case 'reconnecting':
    case 'degraded':
      return 'warning';
    case 'maintenance':
      return 'danger';
    default:
      return 'neutral';
  }
});

const sseHealthLabel = computed(() => {
  switch (realtimeStore.health) {
    case 'connected':
      return t('social.header.sseConnected');
    case 'reconnecting':
      return t('social.header.sseConnecting');
    case 'degraded':
      return t('social.header.sseDegraded');
    case 'maintenance':
      return t('social.header.sseMaintenance');
    default:
      return t('social.header.sseIdle');
  }
});

// ── 3. 发布页只读取平台和账号。草稿、任务及批次分别在进入对应页面时读取。 ──

const capabilitiesQuery = useQuery({
  queryKey: queryKeys.social.capabilities(),
  queryFn: ({ signal }) => getChannelCapabilities(signal),
});

const accountsQuery = useQuery({
  queryKey: queryKeys.social.accounts(),
  queryFn: ({ signal }) => listSocialAccounts(signal),
});

const accountsList = computed<SocialChannelAccount[]>(() => accountsQuery.data.value ?? []);
const publishingAccounts = computed(() => accountsList.value.filter(account =>
  ALL_PROVIDERS.some(provider => provider === account.provider)));

const accountsMap = computed(() => {
  const map = new Map<string, SocialChannelAccount>();
  for (const acc of accountsList.value) map.set(acc.id, acc);
  return map;
});

const capabilityByProvider = computed(() => {
  const map = new Map<string, NonNullable<typeof capabilitiesQuery.data.value>['publishing']['providers'][number]>();
  for (const item of capabilitiesQuery.data.value?.publishing?.providers ?? []) {
    map.set(item.provider, item);
  }
  return map;
});

function normalizeAccountStatus(status: string | null | undefined): string {
  return (status ?? '').trim().toLowerCase();
}

const accountsReady = computed(() => accountsQuery.isSuccess.value && capabilitiesQuery.isSuccess.value);
const selectableAccounts = computed(() => accountsReady.value && capabilitiesQuery.data.value?.publishing.enabled
  ? accountsList.value.filter(account => canSelectAccount(account, capabilityByProvider.value.get(account.provider))) : []);
const selectableById = computed(() => new Map(selectableAccounts.value.map(account => [account.id, account])));
const connectableProviders = computed(() => capabilitiesQuery.isSuccess.value
  ? ALL_PROVIDERS.filter(provider => capabilityByProvider.value.has(provider)) : []);
const draftsAvailable = computed(() => capabilitiesQuery.data.value?.publishing.draftsAvailable !== false);
const historyAvailable = computed(() => capabilitiesQuery.data.value?.publishing.historyAvailable !== false);

function handleGlobalRefresh() {
  if (batchId.value) void queryClient.invalidateQueries({ queryKey: queryKeys.social.batch(batchId.value) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.social.capabilities() });
  void queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() });
  void queryClient.invalidateQueries({ queryKey: queryKeys.social.drafts() });
  void queryClient.invalidateQueries({ queryKey: ['social', 'drafts-query'] });
  void queryClient.invalidateQueries({ queryKey: ['social', 'publish-tasks'] });
}

// ── 4. Tab 1：发布台（多平台编排、SHA-256 素材上传、TikTok 配置、202 幂等发布） ──

const accountPickerOpen = ref(false);
const submittedBatchId = ref('');
watch(activeTab, tab => { if (tab !== 'compose') accountPickerOpen.value = false; });
function mayEditDraft(draft: SocialPublishDraft) {
  return isAdmin.value || draft.createdBy === sessionStore.snapshot?.userId;
}
// Kept only in memory for this login generation. Switching user/workspace drops the form and key.
const {
  selectedAccountIds, composeText, customText, composeAssets, cropSources, loadedDraft, savedContent, staleDraft,
  audienceIdentity, tiktokPrivacyLevel, tiktokDisableComment, tiktokDisableDuet, tiktokDisableStitch,
  publishIdempotencyKey, pendingPublish, publishing, evidenceId, evidenceRequired, evidenceCompany,
  uploadPhase, removingAssetId, savingCompose, draftMode, selectedForms, pinnedForms, distribution, mediaOverrides,
  tiktokBrandContent, tiktokBrandOrganic, tiktokAi, instagramAi, shareToFeed,
} = sessionStore.sessionResource('social:composer', () => ({
  selectedAccountIds: ref<string[]>([]),
  composeText: ref(''),
  customText: ref<SocialCustomText>({}),
  composeAssets: ref<ComposeAssetItem[]>([]),
  cropSources: ref<CropSource[]>([]),
  mediaOverrides: ref<MediaOverrides>({}),
  distribution: ref(readSettings(null)),
  loadedDraft: ref<SocialPublishDraft | null>(null),
  savedContent: ref(''),
  staleDraft: ref(false),
  audienceIdentity: ref(''),
  tiktokPrivacyLevel: ref(''),
  tiktokDisableComment: ref(false),
  tiktokDisableDuet: ref(false),
  tiktokDisableStitch: ref(false),
  publishIdempotencyKey: ref(generateIdempotencyKey('pub')),
  pendingPublish: ref<SocialPublishBatchInput | null>(null),
  publishing: ref(false),
  evidenceId: ref(''),
  evidenceRequired: ref(false),
  evidenceCompany: ref<string | null>(null),
  uploadPhase: ref<'idle' | 'hashing' | 'uploading'>('idle'),
  removingAssetId: ref<string | null>(null),
  savingCompose: ref(false),
  draftMode: ref<'edit' | 'send'>('edit'),
  selectedForms: ref<Partial<Record<SocialProvider, string>>>({}),
  pinnedForms: ref<Partial<Record<SocialProvider, boolean>>>({}),
  tiktokBrandContent: ref(false),
  tiktokBrandOrganic: ref(false),
  tiktokAi: ref(false),
  instagramAi: ref(false),
  shareToFeed: ref(true),
}));
const saveAsCopy = computed(() => !!loadedDraft.value && (draftMode.value === 'send' || !mayEditDraft(loadedDraft.value)));
const publishOutcomeUncertain = computed(() => pendingPublish.value !== null);
const evidenceOpen = ref(false);
const evidencePanelKey = ref(0);
const loadingDraft = ref(false);
const editingMedia = ref<MediaIntent | null>(null);
const composeBusy = computed(() => !!editingMedia.value || publishing.value || savingCompose.value || loadingDraft.value ||
  uploadPhase.value !== 'idle' || !!removingAssetId.value);
const composeLocked = computed(() => composeBusy.value || publishOutcomeUncertain.value);
const currentEvidence = computed(() => evidenceCompany.value === sessionStore.companyId ? evidenceId.value : '');
const { available } = useReviewedCopies();
// Preserve the original reference as a review obligation when the body has not changed.
// Only an explicitly checked personal reference may be used in a publish batch.
const draftEvidence = computed(() => {
  if (currentEvidence.value) return currentEvidence.value;
  const draft = loadedDraft.value;
  const original = draft?.editorState.evidenceDraftId;
  return draft && typeof original === 'string' && sameCustomText(draft.editorState.customText, customText.value) &&
    normalizedCopy(draft.commonText) === normalizedCopy(composeText.value)
    ? original : '';
});
const reviewBeforeSaving = computed(() => evidenceRequired.value && !draftEvidence.value);
function requireEvidence() {
  evidenceId.value = '';
  evidenceRequired.value = true;
}
function approveEvidence(id: string) {
  evidenceId.value = id;
  evidenceCompany.value = sessionStore.companyId;
  evidenceRequired.value = true;
}
function insertFact(statement: string) {
  requireEvidence();
  composeText.value = [composeText.value, statement].filter(Boolean).join('\n');
}
async function replaceWithReviewedCopy(text: string, id?: string) {
  const previous = composeFingerprint.value;
  const companyId = sessionStore.companyId;
  if (composeText.value.trim() && normalizedCopy(composeText.value) !== normalizedCopy(text) &&
      !await askConfirmation('replaceText')) return;
  if (!mounted || composeLocked.value || previous !== composeFingerprint.value || companyId !== sessionStore.companyId) return;
  composeText.value = text;
  if (id) approveEvidence(id);
  else requireEvidence();
}
watch([composeText, customText, selectedAccountIds, () => sessionStore.companyId], () => {
  evidenceId.value = '';
}, { flush: 'sync' });
const composeFingerprint = computed(() => JSON.stringify([
  composeText.value, customText.value, selectedAccountIds.value,
  composeAssets.value.map(a => [a.assetId, a.igCropped]),
  cropSources.value.map(a => [a.assetId, a.position]),
  tiktokPrivacyLevel.value, tiktokDisableComment.value, tiktokDisableDuet.value, tiktokDisableStitch.value,
  currentEvidence.value, selectedForms.value, pinnedForms.value, distribution.value,
  Object.entries(mediaOverrides.value).map(([provider, assets]) => [provider, assets.map(a => [a.assetId, a.igCropped])]),
  tiktokBrandContent.value, tiktokBrandOrganic.value, tiktokAi.value, instagramAi.value, shareToFeed.value,
]));
const composeDirty = computed(() => savedContent.value
  ? composeFingerprint.value !== savedContent.value
  : Boolean(composeText.value || Object.keys(customText.value).length || selectedAccountIds.value.length || composeAssets.value.length ||
    Object.keys(mediaOverrides.value).length || JSON.stringify(distribution.value) !== JSON.stringify(readSettings(null))));
function warnBeforeUnload(event: BeforeUnloadEvent) {
  if (!composeDirty.value && !composeLocked.value) return;
  event.preventDefault();
  event.returnValue = true;
}
let mounted = false;
// The same file can appear in both shared and platform slots. Release it only after the last use.
const visibleMedia = computed(() => new Set([...composeAssets.value, ...Object.values(mediaOverrides.value).flat()]));
function releasePreview(asset: ComposeAssetItem) {
  if (asset.isLocalObjectUrl && asset.previewUrl) {
    URL.revokeObjectURL(asset.previewUrl);
    asset.previewUrl = null;
  }
}
function refreshPreviews() {
  for (const asset of visibleMedia.value) {
    if (asset.localFile && !asset.previewUrl) asset.previewUrl = URL.createObjectURL(asset.localFile);
    if (loadedDraft.value && !asset.localFile && !asset.unavailable) {
      asset.previewUrl = getSocialDraftAssetPreviewUrl(loadedDraft.value.draftId, asset.assetId);
    }
  }
}
onMounted(() => {
  mounted = true;
  window.addEventListener('beforeunload', warnBeforeUnload);
  refreshPreviews();
});
onUnmounted(() => {
  mounted = false;
  window.removeEventListener('beforeunload', warnBeforeUnload);
  for (const asset of visibleMedia.value) releasePreview(asset);
});
watch(visibleMedia, (next, previous) => {
  for (const asset of previous) if (!next.has(asset)) releasePreview(asset);
  if (mounted) refreshPreviews();
});
const assetFileInputRef = ref<HTMLInputElement | null>(null);

// 视频按需预览抽屉（列表卡片不自动拉流）
const videoPreviewDrawerOpen = ref(false);
const previewVideoAsset = ref<ComposeAssetItem | null>(null);

function openComposeVideoPreview(asset: ComposeAssetItem) {
  previewVideoAsset.value = asset;
  videoPreviewDrawerOpen.value = true;
}

const selectedAccounts = computed(() =>
  selectedAccountIds.value
    .map((id) => accountsMap.value.get(id))
    .filter((a): a is SocialChannelAccount => Boolean(a)),
);

const displayedAccounts = computed(() => selectedAccounts.value.filter(account => selectableById.value.has(account.id)));
const invalidAccountIds = computed(() => selectedAccountIds.value.filter(id => !selectableById.value.has(id)));
const pickerDisabled = computed(() => composeLocked.value || !selectableAccounts.value.length ||
  !!invalidAccountIds.value.length);
function applyAccounts(ids: string[]) {
  if (pickerDisabled.value || ids.some(id => !selectableById.value.has(id))) return;
  if (ids.length === selectedAccountIds.value.length && ids.every((id, i) => id === selectedAccountIds.value[i])) return;
  selectedAccountIds.value = ids;
}
function clearInvalidAccounts() {
  if (composeLocked.value || !accountsReady.value) return;
  selectedAccountIds.value = selectedAccountIds.value.filter(id => selectableById.value.has(id));
}

const selectedProviders = computed<SocialProvider[]>(() => {
  const found = new Set<SocialProvider>();
  for (const acc of selectedAccounts.value) {
    if ((ALL_PROVIDERS as readonly string[]).includes(acc.provider)) {
      found.add(acc.provider as SocialProvider);
    }
  }
  return ALL_PROVIDERS.filter((p) => found.has(p));
});

// An explicitly empty caption must stay empty, even if the shared copy is nonempty.
function platformText(provider: SocialProvider) {
  return normalizedCopy(customText.value[provider] ?? composeText.value);
}
const hasActiveCustomText = computed(() => selectedProviders.value.some(provider => Object.hasOwn(customText.value, provider)));
const activeText = computed(() => [...new Set(selectedProviders.value.map(platformText))]);
const differentTexts = computed(() => activeText.value.length > 1);
const reviewText = computed(() => activeText.value[0] ?? normalizedCopy(composeText.value));
const hasDraftText = computed(() => !!composeText.value.trim() || Object.values(customText.value).some(text => text.trim()));
const finishedCrop = computed(() => {
  const override = mediaOverrides.value.instagram?.find(asset => asset.igCropped);
  if (override) return { ...override, scope: 'override' };
  const shared = composeAssets.value.find(asset => asset.igCropped);
  return shared ? { ...shared, scope: 'shared' } : undefined;
});
function cropLocked(provider: SocialProvider) {
  return !!finishedCrop.value && (provider === 'instagram' || finishedCrop.value.scope === 'shared');
}

const audienceTarget = computed(() => tikTokIdentity(selectedAccountIds.value, selectableById.value));
const firstSelectedTikTokAccountId = computed(() => audienceTarget.value
  ? selectedAccounts.value.find(a => a.provider === 'tiktok')?.id ?? null : null);

const tiktokSettingsQuery = useQuery({
  queryKey: computed(() => [...queryKeys.social.tiktokSettings(firstSelectedTikTokAccountId.value ?? ''),
    firstSelectedTikTokAccountId.value ? selectableById.value.get(firstSelectedTikTokAccountId.value)?.generation : null] as const),
  queryFn: ({ queryKey, signal }) => getTikTokAccountSettings(queryKey[2], signal),
  staleTime: 0,
  enabled: computed(
    () => activeTab.value === 'compose' && Boolean(firstSelectedTikTokAccountId.value),
  ),
});

const visibility = computed(() => tikTokVisibility(
  tiktokSettingsQuery.isFetching.value, tiktokSettingsQuery.isError.value,
  tiktokSettingsQuery.data.value?.privacyLevelOptions,
));
// The composer outlives this route. Compare with its saved identity on return as well
// as while the page is visible. Keep an uncertain request frozen for same-key retry.
watch([audienceTarget, publishOutcomeUncertain], ([next, uncertain]) => {
  if (uncertain || next === audienceIdentity.value) return;
  audienceIdentity.value = next;
  tiktokPrivacyLevel.value = '';
  tiktokDisableComment.value = false;
  tiktokDisableDuet.value = false;
  tiktokDisableStitch.value = false;
}, { flush: 'sync', immediate: true });
const tiktokPrivacyOptions = computed<SelectOption[]>(() => {
  const list = visibility.value.options;
  return list.map((value) => {
    const labelMap: Record<string, string> = {
      PUBLIC_TO_EVERYONE: t('social.compose.tiktokPrivacyPublic'),
      MUTUAL_FOLLOW_FRIENDS: t('social.compose.tiktokPrivacyFriends'),
      FOLLOWER_OF_CREATOR: t('social.compose.tiktokPrivacyFollowers'),
      SELF_ONLY: t('social.compose.tiktokPrivacySelf'),
    };
    return { value, label: labelMap[value] ?? value };
  });
});

const composeCodePointCount = computed(() => Array.from(composeText.value).length);

function hasPinnedText(provider: SocialProvider) {
  return pinnedForms.value[provider] === true && selectedForms.value[provider] === provider + '_text';
}
function providerMedia(provider: SocialProvider) {
  return mediaOverrides.value[provider] ?? (hasPinnedText(provider) ? [] : composeAssets.value);
}
function providerType(provider: SocialProvider) {
  const media = providerMedia(provider);
  if (!media.length) return 'text';
  return media.some(asset => asset.kind === 'video') ? 'video' : 'photos';
}
function sharedForm(provider: SocialProvider) {
  return capabilityByProvider.value.get(provider)?.forms?.find(form =>
    form.enabled && form.contentType === providerType(provider));
}
const videoPost = computed(() => providerType('tiktok') === 'video');
const instagramReel = computed(() => providerType('instagram') === 'video');
const xTextOnly = computed(() => providerType('x') === 'text');
const deliveryProblem = computed(() =>
  distributionProblem(distribution.value, selectedProviders.value, xTextOnly.value));

// Only shared photos inherit the first N rule. Never truncate a deliberate override or a mixed video selection.
const mediaPlans = computed<PlatformMedia[]>(() => selectedProviders.value.map(provider => {
  const form = sharedForm(provider);
  const custom = mediaOverrides.value[provider] !== undefined || hasPinnedText(provider);
  const source = providerMedia(provider);
  const forms = capabilityByProvider.value.get(provider)?.forms ?? [];
  const limit = forms.find(item => item.enabled && item.contentType === 'photos')?.maxMedia ?? 0;
  const allowsText = forms.some(item => item.enabled && item.contentType === 'text');
  const assets = !custom && form?.contentType === 'photos' && limit > 0 ? source.slice(0, limit) : source;
  return {
    provider, custom, limit, assets, allowsText, textOnly: providerType(provider) === 'text', supported: !!form,
    text: platformText(provider), customText: Object.hasOwn(customText.value, provider),
    cropLocked: cropLocked(provider),
    allowVideo: (provider !== 'instagram' || !finishedCrop.value) &&
      forms.some(item => item.enabled && item.contentType === 'video'),
    allowCrop: provider === 'instagram' && limit > 0 && finishedCrop.value?.scope !== 'shared' &&
      cropSources.value.length <= 1 && !cropSources.value[0]?.unavailable,
  };
}));
const platformAssetIds = computed(() => Object.fromEntries(mediaPlans.value.map(plan =>
  [plan.provider, plan.assets.map(asset => asset.assetId)])));
const sentAssetIds = computed(() => new Set(Object.values(platformAssetIds.value).flat()));
const unusedAssets = computed(() => displayedAccounts.value.length
  ? composeAssets.value.filter(asset => !sentAssetIds.value.has(asset.assetId)) : []);
const hasPlatformEdits = computed(() => hasActiveCustomText.value || mediaPlans.value.some(plan => plan.custom));
// Only offer one-click replacement when exactly one shared photo will go out.
// Keep multi-platform choices, separate uploads and confirmed crops in the full editor.
const singlePhotoTarget = computed(() => {
  const plan = mediaPlans.value[0];
  if (mediaPlans.value.length !== 1 || !plan?.supported || plan.limit !== 1 || plan.cropLocked ||
      plan.assets.length !== 1 || invalidAccountIds.value.length || composeAssets.value.length < 2 ||
      !composeAssets.value.every(asset => asset.kind === 'image') ||
      !composeAssets.value.some(asset => asset.assetId === plan.assets[0]?.assetId)) return;
  return plan.provider;
});
const hasMedia = computed(() => composeAssets.value.length > 0 ||
  Object.values(mediaOverrides.value).some(list => list.length > 0));
function selectPlatformMedia(provider: SocialProvider, assets?: ComposeAssetItem[]) {
  if (composeLocked.value || cropLocked(provider)) return;
  delete pinnedForms.value[provider];
  if (assets) mediaOverrides.value[provider] = assets;
  else delete mediaOverrides.value[provider];
  const form = sharedForm(provider);
  if (form) selectedForms.value[provider] = form.form;
}
const formConflict = computed(() => selectedProviders.value.some(provider =>
  selectedForms.value[provider] && selectedForms.value[provider] !== sharedForm(provider)?.form));
function alignSharedForms() {
  for (const provider of selectedProviders.value) {
    const form = sharedForm(provider);
    if (!form || !selectedForms.value[provider] || selectedForms.value[provider] === form.form) continue;
    selectedForms.value[provider] = form.form;
    delete pinnedForms.value[provider];
  }
}
const platformCharChecks = computed(() =>
  selectedProviders.value.map((provider) => {
    const cap = capabilityByProvider.value.get(provider);
    const max = provider === 'linkedin' ? LINKEDIN.maxText : sharedForm(provider)?.maxTextCodePoints ?? cap?.limits?.maxTextCodePoints ?? 0;
    const text = platformText(provider);
    const current = provider === 'tiktok' ? text.length : Array.from(text).length;
    const over = provider === 'linkedin' ? !linkedInTextAllowed(text)
      : max > 0 && current > max;
    return { provider, max, over, current };
  }),
);

const invalidLinkedInMedia = computed(() => selectedProviders.value.includes('linkedin') &&
  !linkedInMediaAllowed(mediaPlans.value.find(plan => plan.provider === 'linkedin')?.assets ?? []));
const hasOverLimitText = computed(() => platformCharChecks.value.some((c) => c.over));

const videoLimit = computed(() => Math.min(DEFAULT_MAX_VIDEO_BYTES, ...selectedProviders.value.map(provider =>
  capabilityByProvider.value.get(provider)?.limits?.maxVideoBytes || DEFAULT_MAX_VIDEO_BYTES)));
const publishProblem = computed(() => {
  if (staleDraft.value) return t('social.compose.stale');
  if (capabilitiesQuery.isError.value || accountsQuery.isError.value) return t('social.compose.readFailed');
  if (capabilitiesQuery.isPending.value || accountsQuery.isPending.value) return t('social.accounts.loading');
  if (!capabilitiesQuery.data.value?.publishing.enabled) return t('social.header.publishingDisabled');
  if (invalidAccountIds.value.length) return t('social.compose.validationNeedAccount');
  if (publishOutcomeUncertain.value && audienceTarget.value !== audienceIdentity.value) return t('social.compose.changed');
  if (deliveryProblem.value) return t(deliveryProblem.value);
  if (evidenceRequired.value && differentTexts.value) return t('social.copy.reviewConflict');
  if (evidenceRequired.value && !currentEvidence.value) return t('social.evidence.required');
  if (cropSources.value.some(source => sentAssetIds.value.has(source.assetId))) return t('social.copy.cropConflict');
  if (sentAssetIds.value.size > 35 || selectedAccountIds.value.length > 20) return t('social.delivery.batchLimit');
  for (const { provider, assets, text } of mediaPlans.value) {
    if (provider === 'instagram' && finishedCrop.value &&
        (assets.length !== 1 || assets[0]?.assetId !== finishedCrop.value.assetId || !assets[0].igCropped)) {
      return t('social.copy.cropConflict');
    }
    const cap = capabilityByProvider.value.get(provider);
    const form = sharedForm(provider);
    if (assets.some(asset => asset.unavailable)) return t('social.compose.unavailableMedia');
    if (!cap?.contentTypes?.includes(providerType(provider)) || !form) {
      return t('social.compose.unsupportedForm', { provider: providerLabel(provider) });
    }
    if (selectedForms.value[provider] && selectedForms.value[provider] !== form.form) return t('social.compose.formConflict');
    if ((form.textRequired || form.contentType === 'text') && !text) return t('social.compose.needText', { provider: providerLabel(provider) });
    if ((provider === 'facebook' || provider === 'linkedin') && !cap.limits.linksSupported && extractPublishLinks(text).length) {
      return t('social.copy.linksUnavailable', { provider: providerLabel(provider) });
    }
    if (form.contentType === 'video' && assets.length !== 1) return t('social.compose.singleVideo');
    if (assets.length > form.maxMedia) return t('social.compose.mediaLimit', {
      provider: providerLabel(provider), limit: form.maxMedia,
    });
    if (new Set(assets.map(asset => asset.assetId)).size !== assets.length ||
        assets.some(asset => !form.mediaMimeTypes.includes(asset.mimeType) || asset.byteLength < 1 ||
          asset.byteLength > form.maxMediaBytes || (asset.kind === 'video' &&
            (!asset.durationMs || asset.durationMs < (form.minVideoDurationSec ?? 0) * 1000 ||
              asset.durationMs > (form.maxVideoDurationSec ?? Infinity) * 1000)))) {
      return t('social.delivery.invalidMedia', { provider: providerLabel(provider) });
    }
    if (provider === 'instagram' && form.contentType === 'photos' && assets.some(asset => !instagramDimensionsValid(asset))) {
      return t('social.delivery.instagramSize');
    }
    if (selectedAccounts.value.filter(account => account.provider === provider).length > cap.limits.maxTargets) {
      return t('social.compose.targetLimit', { provider: providerLabel(provider), limit: cap.limits.maxTargets });
    }
  }
  if (invalidLinkedInMedia.value) return t('social.compose.linkedinMedia');
  if (hasOverLimitText.value) return t('social.compose.validationTextOverLimit');
  if (selectedAccounts.value.filter(a => a.provider === 'tiktok').length > 1) return t('common.tiktokBlocked');
  if (firstSelectedTikTokAccountId.value && visibility.value.state !== 'ready') return t('common.tiktokBlocked');
  if (firstSelectedTikTokAccountId.value && !visibility.value.options.includes(tiktokPrivacyLevel.value)) return t('common.choosePrivacy');
  const tiktokDurationLimit = tkSettings.value?.maxVideoPostDurationSec;
  if (firstSelectedTikTokAccountId.value && videoPost.value && tiktokDurationLimit &&
      (providerMedia('tiktok')[0]?.durationMs ?? 0) > tiktokDurationLimit * 1000) {
    return t('social.compose.tiktokMaxDuration', { seconds: tiktokDurationLimit });
  }
  if (firstSelectedTikTokAccountId.value && tiktokBrandContent.value && tiktokPrivacyLevel.value === 'SELF_ONLY') {
    return t('social.compose.brandPrivacy');
  }
  if (firstSelectedTikTokAccountId.value && tiktokAi.value && tiktokSettingsQuery.data.value?.isAigcField !== true) {
    return t('social.compose.aiUnavailable');
  }
  if (selectedProviders.value.includes('x') && !validateXLinksClient(capabilityByProvider.value.get('x'), platformText('x'))) {
    return t('common.xLinksBlocked');
  }
  if (mediaPlans.value.some(plan => plan.assets.some(a => a.kind === 'video' && a.byteLength > videoLimit.value))) return t('common.videoTooLarge');
  return '';
});
const publishConfirmOpen = ref(false);
const canSubmit = computed(() => !composeBusy.value && !publishProblem.value &&
  selectedAccountIds.value.length > 0 && !!(activeText.value.some(Boolean) || sentAssetIds.value.size));
const confirmation = ref('');
const intentFingerprint = computed(() => JSON.stringify([
  composeFingerprint.value, platformAssetIds.value, buildPlatformOptions(true), loadedDraft.value?.draftId, loadedDraft.value?.resourceVersion,
  selectedAccounts.value.map(a => [a.id, a.provider, a.displayName, a.externalIdentifier, a.generation]),
]));
function openPublishConfirmation() {
  if (!canSubmit.value) return;
  confirmation.value = intentFingerprint.value;
  publishConfirmOpen.value = true;
}
function confirmPublish() {
  if (!canSubmit.value || confirmation.value !== intentFingerprint.value) return;
  publishConfirmOpen.value = false;
  submittedBatchId.value = '';
  publishing.value = true;
  publishBatchMutation.mutate();
}

// A confirmed platform edit uploads through the same declaration and verification
// contract as shared uploads. Nothing is added to the composer until the receipt matches.
async function uploadMediaFile(file: File, signal?: AbortSignal, onUpload?: () => void): Promise<ComposeAssetItem> {
  function assertCurrent() {
    signal?.throwIfAborted();
    if (sessionGeneration !== sessionStore.sessionGeneration) throw new Error(t('social.compose.changed'));
  }
  assertCurrent();
  const kind = file.type === 'video/mp4' ? 'video' : 'image';
  if (!ALLOWED_UPLOAD_MIMES.has(file.type) || !file.size) throw new Error(t('social.media.failed'));
  const sha256Hex = await computeFileSha256Hex(file);
  assertCurrent();
  onUpload?.();
  const declared = await declareSocialAsset({
    kind, mimeType: file.type as 'image/jpeg' | 'image/png' | 'image/webp' | 'video/mp4',
    byteLength: file.size, sha256Hex,
  }, signal);
  assertCurrent();
  const assetId = declared.assetId ?? declared.id;
  if (!assetId || !channelIdPattern.test(assetId)) throw new Error(t('social.media.failed'));
  const uploaded = await uploadSocialAssetContent(assetId, file, file.type, signal);
  assertCurrent();
  if ((uploaded.assetId ?? uploaded.id) !== assetId || uploaded.status !== 'verified' ||
      uploaded.kind !== kind || uploaded.byteLength !== file.size || uploaded.mimeType !== file.type ||
      uploaded.sha256Hex !== sha256Hex) throw new Error(t('social.media.failed'));
  return {
    assetId, kind, mimeType: file.type, fileName: file.name, byteLength: uploaded.byteLength,
    width: uploaded.width ?? null, height: uploaded.height ?? null, durationMs: uploaded.durationMs ?? null,
    previewUrl: null, isLocalObjectUrl: true, localFile: file,
  };
}

const cropCandidates = computed(() => {
  const assets = [...(mediaOverrides.value.instagram ?? []), ...composeAssets.value];
  return Array.from(new Map(assets.filter(asset => asset.kind === 'image' && !asset.igCropped && !asset.unavailable)
    .map(asset => [asset.assetId, asset])).values());
});
const editorForm = computed(() => {
  const edit = editingMedia.value;
  if (!edit) return;
  return capabilityByProvider.value.get(edit.provider)?.forms.find(form =>
    form.enabled && form.contentType === (edit.kind === 'video' ? 'video' : 'photos'));
});
const editorLimits = computed(() => {
  const form = editorForm.value;
  const tikTokLimit = editingMedia.value?.provider === 'tiktok' ? tkSettings.value?.maxVideoPostDurationSec : null;
  return {
    bytes: Math.min(DEFAULT_MAX_VIDEO_BYTES, form?.maxVideoBytes ?? Infinity, form?.maxMediaBytes ?? Infinity),
    min: Math.max(3, form?.minVideoDurationSec ?? 3),
    max: Math.min(120, form?.maxVideoDurationSec ?? 120, tikTokLimit ?? Infinity),
  };
});
let mediaTarget = '';
// A second upload can fail after the original was verified. Reuse that receipt
// only inside this open editor and only for the very same file.
let stagedOriginal: CropSource | undefined;
function closeMediaEditor() {
  editingMedia.value = null;
  stagedOriginal = undefined;
  mediaTarget = '';
}
function openMediaEditor(intent: MediaIntent) {
  if (composeLocked.value || publishConfirmOpen.value || evidenceOpen.value) return;
  const plan = mediaPlans.value.find(row => row.provider === intent.provider);
  if (!(intent.kind === 'crop' ? plan?.allowCrop : plan?.allowVideo)) return;
  mediaTarget = intentFingerprint.value;
  editingMedia.value = intent;
}

async function commitPlatformMedia(selection: MediaSelection, signal: AbortSignal) {
  const intent = editingMedia.value;
  const form = editorForm.value;
  if (!intent || !form) throw new Error(t('social.compose.changed'));
  const { provider, kind } = intent;
  const { file, original, existing } = selection;
  function checkTarget() {
    signal.throwIfAborted();
    const plan = mediaPlans.value.find(row => row.provider === provider);
    if (!mounted || sessionGeneration !== sessionStore.sessionGeneration || !plan ||
        editingMedia.value !== intent || activeTab.value !== 'compose' || publishOutcomeUncertain.value ||
        mediaTarget !== intentFingerprint.value || editorForm.value?.form !== form?.form ||
        (kind === 'crop' ? !plan.allowCrop : !plan.allowVideo)) throw new Error(t('social.compose.changed'));
  }
  checkTarget();
  if (!form.mediaMimeTypes.includes(file.type) || file.size > form.maxMediaBytes) {
    throw new Error(t('social.delivery.invalidMedia', { provider: providerLabel(provider) }));
  }
  let source: CropSource | undefined;
  if (kind === 'crop') {
    if (provider !== 'instagram' || !original || file.type !== 'image/jpeg' ||
        existing?.assetId !== cropSources.value[0]?.assetId) throw new Error(t('social.copy.cropConflict'));
    // Archive a distinct source ID even if the original also serves other platforms.
    // All later edits reuse that archived asset and never use the last JPEG as input.
    source = existing ?? (stagedOriginal?.localFile === original ? stagedOriginal : undefined);
    if (!source) {
      source = { ...await uploadMediaFile(original, signal), position: 0 };
      stagedOriginal = source;
    }
    checkTarget();
  }
  const item = await uploadMediaFile(file, signal);
  checkTarget();
  if (kind === 'video') {
    const { bytes, min, max } = editorLimits.value;
    if (item.kind !== 'video' || item.byteLength > bytes || !item.durationMs ||
        item.durationMs < min * 1000 || item.durationMs > max * 1000) {
      throw new Error(t('social.media.videoInvalid'));
    }
  } else {
    if (!source || source.assetId === item.assetId || item.kind !== 'image' ||
        !instagramDimensionsValid(item) ||
        [...visibleMedia.value].some(asset => asset.assetId === source?.assetId)) {
      throw new Error(t('social.copy.cropConflict'));
    }
    item.igCropped = true;
    cropSources.value = [source];
  }
  mediaOverrides.value[provider] = [item];
  selectedForms.value[provider] = form.form;
  pinnedForms.value[provider] = true;
  toast.success(t('social.media.applied', { provider: providerLabel(provider) }));
}

async function handleAssetFileChange(event: Event) {
  const input = event.target as HTMLInputElement | null;
  const files = input?.files ? Array.from(input.files) : [];
  if (input) input.value = '';
  if (files.length === 0) return;
  if (finishedCrop.value?.scope === 'shared') {
    toast.warning(t('social.copy.keepCrop'));
    return;
  }

  for (const file of files) {
    if (!ALLOWED_UPLOAD_MIMES.has(file.type)) {
      toast.error(t('social.compose.unsupportedMime', { name: file.name }));
      continue;
    }
    if (file.type === 'video/mp4' && file.size > videoLimit.value) {
      toast.error(t('common.videoTooLarge'));
      continue;
    }
    if (file.size <= 0) {
      toast.error(t('social.compose.emptyFile', { name: file.name }));
      continue;
    }
    try {
      uploadPhase.value = 'hashing';
      const asset = await uploadMediaFile(file, undefined, () => { uploadPhase.value = 'uploading'; });
      composeAssets.value = [...composeAssets.value, asset];
      toast.success(t('social.compose.uploadSuccess', { name: file.name }));
    } catch (err) {
      toast.error(formatError(err, t('social.compose.uploadFailed')));
    } finally {
      uploadPhase.value = 'idle';
    }
  }
}

async function handleRemoveComposeAsset(asset: ComposeAssetItem) {
  if (removingAssetId.value) return;
  if (finishedCrop.value && loadedDraft.value?.assets.some(a => a.scope === 'shared' && a.assetId === asset.assetId)) {
    toast.warning(t('social.copy.keepCrop'));
    return;
  }
  if (Object.values(mediaOverrides.value).some(items => items.some(item => item.assetId === asset.assetId))) {
    toast.warning(t('social.delivery.inUse'));
    return;
  }
  removingAssetId.value = asset.assetId;
  try {
    // Removing a shared draft attachment is a local edit until the user saves.
    if (!loadedDraft.value?.assets.some(a => a.assetId === asset.assetId)) await cancelSocialAsset(asset.assetId);
    composeAssets.value = composeAssets.value.filter((a) => a.assetId !== asset.assetId);
    if (previewVideoAsset.value?.assetId === asset.assetId) {
      previewVideoAsset.value = null;
      videoPreviewDrawerOpen.value = false;
    }
    toast.success(t('social.compose.cancelAssetSuccess'));
  } catch (err) {
    toast.error(formatError(err, t('social.compose.cancelAssetFailed')));
  } finally {
    removingAssetId.value = null;
  }
}

function flagLabel(enabled: boolean) {
  return t(enabled ? 'social.compose.enabled' : 'social.compose.disabled');
}
const tkSettings = computed(() => tiktokSettingsQuery.data.value);
function buildPlatformOptions(forPublish: boolean): NonNullable<SocialPublishBatchInput['platformOptions']> {
  const options: NonNullable<SocialPublishBatchInput['platformOptions']> = forPublish
    ? {} : { ...(loadedDraft.value?.editorState.providerOptions ?? {}) };
  // Keep edited draft settings even if the user temporarily deselects that platform.
  const providers = new Set(selectedProviders.value);
  if (!forPublish) {
    const settings = distribution.value;
    if (settings.targetCountries || settings.feedTargetCountries || settings.sponsorId || options.facebook) providers.add('facebook');
    if (settings.replySettings !== 'everyone' || settings.paidPartnership || settings.isAiGenerated || options.x) providers.add('x');
    if (tiktokAi.value || tiktokBrandContent.value || tiktokBrandOrganic.value || tiktokDisableComment.value ||
        tiktokDisableStitch.value || tiktokDisableDuet.value || options.tiktok) providers.add('tiktok');
    if (instagramAi.value || !shareToFeed.value || options.instagram) providers.add('instagram');
  }
  for (const provider of providers) {
    const form = sharedForm(provider);
    const fields: typeof options[string] = {};
    if (forPublish && form) fields.form = form.form;
    if (forPublish && Object.hasOwn(customText.value, provider)) {
      if (provider === 'tiktok' || provider === 'instagram') fields.caption = platformText(provider);
      else fields.text = platformText(provider);
    }
    if (provider === 'facebook') {
      fields.targetCountries = countryCodes(distribution.value.targetCountries);
      fields.feedTargetCountries = countryCodes(distribution.value.feedTargetCountries);
      fields.sponsorId = distribution.value.sponsorId.trim();
    }
    if (provider === 'x') {
      fields.replySettings = distribution.value.replySettings;
      if (!forPublish || !xTextOnly.value) fields.isAiGenerated = distribution.value.isAiGenerated;
      fields.paidPartnership = distribution.value.paidPartnership;
    }
    if (provider === 'tiktok') {
      const settings = forPublish ? tkSettings.value : undefined;
      // Deselecting an account must not save the old audience for the next account.
      if (firstSelectedTikTokAccountId.value && tiktokPrivacyLevel.value) {
        fields.privacyLevel = tiktokPrivacyLevel.value;
      }
      fields.disableComment = settings?.disableComment === true || tiktokDisableComment.value;
      if (!forPublish || videoPost.value) {
        fields.disableDuet = settings?.disableDuet === true || tiktokDisableDuet.value;
        fields.disableStitch = settings?.disableStitch === true || tiktokDisableStitch.value;
      }
      fields.brandContent = tiktokBrandContent.value;
      fields.brandOrganic = tiktokBrandOrganic.value;
      fields.isAiGenerated = tiktokAi.value;
    }
    if (provider === 'instagram') {
      fields.isAiGenerated = instagramAi.value;
      if (!forPublish || form?.form === 'instagram_reel') fields.shareToFeed = shareToFeed.value;
    }
    if (Object.keys(fields).length) options[provider] = fields;
  }
  return options;
}

async function saveComposeDraft() {
  if (!draftsAvailable.value || composeLocked.value || staleDraft.value || invalidAccountIds.value.length ||
      reviewBeforeSaving.value || deliveryProblem.value) return;
  if (draftMode.value === 'send' && !await askConfirmation('saveCopy')) return;
  if (composeLocked.value || staleDraft.value || !mounted) return;
  savingCompose.value = true;
  saveComposeDraftMutation.mutate();
}
const saveComposeDraftMutation = useMutation({
  onSettled: () => { savingCompose.value = false; },
  mutationFn: async () => {
    const snapshots: Record<string, { displayName: string; provider: SocialProvider }> = {};
    for (const acc of selectedAccounts.value) {
      if ((ALL_PROVIDERS as readonly string[]).includes(acc.provider)) {
        snapshots[acc.id] = {
          displayName: acc.displayName,
          provider: acc.provider as SocialProvider,
        };
      }
    }
    if (deliveryProblem.value) throw new Error(t(deliveryProblem.value));
    if (reviewBeforeSaving.value) throw new Error(t('social.evidence.required'));
    if (invalidAccountIds.value.length || selectedAccounts.value.length !== selectedAccountIds.value.length) {
      throw new Error(t('social.compose.validationNeedAccount'));
    }
    const forms = { ...selectedForms.value };
    for (const provider of selectedProviders.value) {
      const form = sharedForm(provider);
      if (form && !forms[provider]) forms[provider] = form.form;
    }
    const payload = {
      commonText: composeText.value,
      assets: draftSlots(composeAssets.value, mediaOverrides.value, loadedDraft.value, cropSources.value),
      editorState: {
        ...(draftEvidence.value ? { evidenceDraftId: draftEvidence.value } : {}),
        customText: { ...customText.value },
        selectedForms: forms,
        pinnedForms: pinnedForms.value,
        mediaOverrideProviders: Object.keys(mediaOverrides.value),
        providerOptions: buildPlatformOptions(false),
        targetAccountIds: selectedAccountIds.value,
        targetAccountSnapshots: snapshots,
      },
    };
    const updating = !saveAsCopy.value ? loadedDraft.value : null;
    const saved = updating
      ? await write(`social:draft:${updating.draftId}`, { ...payload, expectedResourceVersion: updating.resourceVersion },
        (body, key) => updateSocialDraft(updating.draftId, body, key))
      : await write('social:draft:new', payload, createSocialDraft);
    if ((updating && saved.draftId !== updating.draftId) || !supportsDraft(saved) ||
        saved.commonText !== payload.commonText.normalize('NFC') ||
        !sameCustomText(payload.editorState.customText, saved.editorState.customText) ||
        !sameMediaSlots(payload.assets, saved.assets) ||
        (payload.editorState.evidenceDraftId ?? '') !== (saved.editorState.evidenceDraftId ?? '')) {
      staleDraft.value = true;
      void queryClient.invalidateQueries({ queryKey: ['social', 'drafts-query'] });
      throw new Error(t('social.copy.receiptMismatch'));
    }
    return saved;
  },
  onSuccess: (saved) => {
    loadedDraft.value = saved;
    if (mounted) refreshPreviews();
    draftMode.value = 'edit';
    savedContent.value = composeFingerprint.value;
    toast.success(t('social.compose.saveDraftSuccess'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.drafts() });
    void queryClient.invalidateQueries({ queryKey: ['social', 'drafts-query'] });
  },
  onError: (err) => {
    if (err instanceof ApiError && ['PUBLISH_DRAFT_VERSION_CONFLICT', 'PUBLISH_DRAFT_NOT_FOUND'].includes(err.code)) {
      staleDraft.value = true;
      toast.error(t('social.compose.stale'));
      return;
    }
    toast.error(formatError(err, t('social.compose.saveDraftFailed')));
  },
});

async function verifyLoadedDraft() {
  const draft = loadedDraft.value;
  if (!draft) return;
  try {
    const latest = await getSocialDraft(draft.draftId);
    if (latest.draftId !== draft.draftId || !Number.isSafeInteger(latest.resourceVersion) ||
        latest.resourceVersion !== draft.resourceVersion || latest.commonText !== draft.commonText || !supportsDraft(latest) ||
        !sameCustomText(draft.editorState.customText, latest.editorState.customText) ||
        !sameMediaSlots(draft.assets, latest.assets) ||
        latest.editorState.evidenceDraftId !== draft.editorState.evidenceDraftId) {
      staleDraft.value = true;
      throw new Error(t('social.compose.stale'));
    }
    if (latest.assets.some(a => !a.available && sentAssetIds.value.has(a.assetId))) {
      throw new Error(t('social.compose.unavailableMedia'));
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) staleDraft.value = true;
    throw err;
  }
}

const publishBatchMutation = useMutation({
  retry: false,
  networkMode: 'always',
  mutationFn: async () => {
    if (!mounted || sessionGeneration !== sessionStore.sessionGeneration) throw new Error(t('social.compose.changed'));
    const company = sessionStore.companyId;
    const proof = currentEvidence.value;
    if (proof && differentTexts.value) throw new Error(t('social.copy.reviewConflict'));
    if (company && proof && !pendingPublish.value) {
      const rows = await listSocialReviews(company);
      const row = rows.find(item => item.id === proof);
      if (!row || available(row, company)?.text !== reviewText.value) {
        if (proof === currentEvidence.value) requireEvidence();
        throw new Error(t('social.evidence.required'));
      }
    }
    await verifyLoadedDraft();
    if (!mounted || sessionGeneration !== sessionStore.sessionGeneration ||
        confirmation.value !== intentFingerprint.value) {
      throw new Error(t('social.compose.changed'));
    }
    if (publishProblem.value) throw new Error(publishProblem.value);
    if (!selectedAccountIds.value.length || (!activeText.value.some(Boolean) && !sentAssetIds.value.size)) {
      throw new Error(t('social.compose.changed'));
    }
    const payload: SocialPublishBatchInput = {
      targetAccountIds: [...selectedAccountIds.value],
      content: { text: normalizedCopy(composeText.value), assetIds: [] },
      platformAssetIds: platformAssetIds.value,
      platformOptions: buildPlatformOptions(true),
      ...(currentEvidence.value ? { evidenceDraftId: currentEvidence.value } : {}),
    };
    if (pendingPublish.value && JSON.stringify(payload) !== JSON.stringify(pendingPublish.value)) {
      throw new Error(t('social.compose.changed'));
    }
    try {
      return await submitSocialPublishBatch(payload, publishIdempotencyKey.value);
    } catch (err) {
      // Only a failed POST can have an uncertain outcome. A failed version read cannot.
      if (isUnknownOutcomeError(err)) pendingPublish.value = payload;
      if (!pendingPublish.value && err instanceof ApiError && err.code.startsWith('CONTENT_EVIDENCE_')) requireEvidence();
      throw err;
    }
  },
  onSuccess: receipt => {
    submittedBatchId.value = receipt.batchId;
    toast.success(t('social.compose.publishAccepted', { count: selectedAccountIds.value.length }));
    pendingPublish.value = null;
    replaceComposer(null);
    void queryClient.invalidateQueries({ queryKey: ['social', 'publish-tasks'] });
  },
  onError: (err) => { toast.error(formatError(err, t('social.compose.publishFailed'))); },
  onSettled: () => { publishing.value = false; },
});

async function handleCopyIdempotencyKey() {
  const ok = await copyText(publishIdempotencyKey.value);
  if (ok) toast.success(t('social.compose.copyKeySuccess'));
  else toast.error(t('social.compose.copyKeyFailed'));
}

type ConfirmationKind = 'discard' | 'newIntent' | 'saveCopy' | 'replaceText';
const confirmationKind = ref<ConfirmationKind | null>(null);
const promptKeys = {
  discard: ['social.compose.discardTitle', 'social.compose.discard', 'social.compose.discardBtn'],
  newIntent: ['social.compose.startFreshKeyBtn', 'social.compose.newIntentConfirm', 'social.compose.startFreshKeyBtn'],
  saveCopy: ['social.compose.saveCopy', 'social.compose.copyHint', 'social.compose.saveCopy'],
  replaceText: ['social.evidence.useCopy', 'social.evidence.replaceHint', 'social.evidence.useCopy'],
} as const;
const promptLabels = computed(() => promptKeys[confirmationKind.value ?? 'discard']);
let resolveConfirmation: ((approved: boolean) => void) | undefined;
function askConfirmation(kind: ConfirmationKind) {
  if (resolveConfirmation) return Promise.resolve(false);
  confirmationKind.value = kind;
  return new Promise<boolean>(resolve => { resolveConfirmation = resolve; });
}
function settleConfirmation(approved: boolean) {
  resolveConfirmation?.(approved);
  resolveConfirmation = undefined;
  confirmationKind.value = null;
}
onUnmounted(() => settleConfirmation(false));
async function startFreshPublishIntent() {
  if (publishing.value || !await askConfirmation('newIntent') || !pendingPublish.value || publishing.value) return;
  pendingPublish.value = null;
  publishIdempotencyKey.value = generateIdempotencyKey('pub');
}

function replaceComposer(draft: SocialPublishDraft | null, mode: 'send' | 'edit' = 'edit') {
  draftMode.value = mode;
  selectedForms.value = { ...(draft?.editorState.selectedForms ?? {}) };
  pinnedForms.value = { ...(draft?.editorState.pinnedForms ?? {}) };
  videoPreviewDrawerOpen.value = false;
  previewVideoAsset.value = null;
  accountPickerOpen.value = false;
  loadedDraft.value = draft;
  staleDraft.value = false;
  composeText.value = draft?.commonText ?? '';
  customText.value = { ...draft?.editorState.customText };
  const rawIds = draft?.editorState?.targetAccountIds;
  selectedAccountIds.value = Array.isArray(rawIds)
    ? rawIds.filter((id): id is string => typeof id === 'string') : [];
  distribution.value = readSettings(draft);
  mediaOverrides.value = {};
  cropSources.value = [];
  composeAssets.value = [];
  if (draft) {
    for (const provider of (draft.editorState.mediaOverrideProviders ?? []) as SocialProvider[]) {
      mediaOverrides.value[provider] = [];
    }
    for (const a of [...draft.assets].sort((left, right) => left.position - right.position)) {
      const asset: ComposeAssetItem = {
        assetId: a.assetId,
        igCropped: a.igCropped,
        kind: a.kind === 'video' ? 'video' : 'image',
        mimeType: a.mimeType ?? (a.kind === 'video' ? 'video/mp4' : 'image/jpeg'),
        fileName: a.fileName || a.assetId,
        byteLength: a.byteLength ?? 0,
        width: a.width,
        height: a.height,
        durationMs: a.durationMs ?? null,
        unavailable: !a.available,
        previewUrl: a.available ? getSocialDraftAssetPreviewUrl(draft.draftId, a.assetId) : null,
        isLocalObjectUrl: false,
      };
      if (a.scope === 'crop_source') {
        cropSources.value.push({ ...asset, position: a.position });
        continue;
      }
      if (a.scope === 'override' && a.provider) (mediaOverrides.value[a.provider] ??= []).push(asset);
      else composeAssets.value.push(asset);
    }
  }
  const options = draft?.editorState.providerOptions as Record<string, Record<string, unknown>> | undefined;
  const tkOpts = options?.tiktok;
  tiktokBrandContent.value = tkOpts?.brandContent === true;
  tiktokBrandOrganic.value = tkOpts?.brandOrganic === true;
  tiktokAi.value = tkOpts?.isAiGenerated === true;
  instagramAi.value = options?.instagram?.isAiGenerated === true;
  shareToFeed.value = options?.instagram?.shareToFeed !== false;
  // A legacy draft can contain TikTok options even when it has no TikTok target.
  // Restore only for its one explicit, resolved target. Never infer this from a display name.
  tiktokPrivacyLevel.value = audienceTarget.value &&
    typeof tkOpts?.privacyLevel === 'string' ? tkOpts.privacyLevel : '';
  tiktokDisableComment.value = !!audienceTarget.value && tkOpts?.disableComment === true;
  tiktokDisableDuet.value = !!audienceTarget.value && tkOpts?.disableDuet === true;
  tiktokDisableStitch.value = !!audienceTarget.value && tkOpts?.disableStitch === true;
  // A shared editor reference may belong to another user. Require a fresh personal review.
  evidencePanelKey.value++;
  evidenceId.value = '';
  evidenceRequired.value = !!draft?.editorState?.evidenceDraftId;
  evidenceCompany.value = null;
  publishIdempotencyKey.value = generateIdempotencyKey('pub');
  savedContent.value = composeFingerprint.value;
}

async function discardComposer() {
  if (composeLocked.value || (composeDirty.value && !await askConfirmation('discard')) || composeLocked.value) return;
  replaceComposer(null);
}

const supportedDraftOptions: Record<string, string[]> = {
  tiktok: ['privacyLevel', 'disableComment', 'disableDuet', 'disableStitch', 'brandContent', 'brandOrganic', 'isAiGenerated'],
  instagram: ['isAiGenerated', 'shareToFeed'],
  facebook: ['targetCountries', 'feedTargetCountries', 'sponsorId'],
  x: ['replySettings', 'isAiGenerated', 'paidPartnership'],
};
function supportsDraft(draft: SocialPublishDraft) {
  const state = draft.editorState;
  // selectedForms is also populated automatically for ordinary shared images and videos.
  // Keep these choices and check them against enabled forms and actual media at submission.
  const providers = state.mediaOverrideProviders ?? [];
  return Array.isArray(providers) && providers.every(provider => ALL_PROVIDERS.includes(provider)) &&
    validCropLayout(draft) &&
    draft.assets.every(asset => (asset.scope === 'shared' && !asset.provider) ||
      (asset.scope === 'override' && asset.provider && ALL_PROVIDERS.includes(asset.provider)) ||
      (asset.scope === 'crop_source' && asset.provider === 'instagram')) &&
    (state.customText === undefined || (state.customText !== null && typeof state.customText === 'object' &&
      !Array.isArray(state.customText))) && Object.entries(state.customText ?? {}).every(([provider, value]) =>
      ALL_PROVIDERS.includes(provider as SocialProvider) && typeof value === 'string') &&
    Object.entries(state.providerOptions ?? {}).every(([provider, options]) =>
      options && typeof options === 'object' && !Array.isArray(options) &&
      Object.entries(options).every(([key, value]) => {
        if (!supportedDraftOptions[provider]?.includes(key)) return false;
        if (key === 'targetCountries' || key === 'feedTargetCountries') {
          return Array.isArray(value) && value.every(code => typeof code === 'string' && /^[A-Za-z]{2}$/.test(code));
        }
        if (['sponsorId', 'replySettings', 'privacyLevel'].includes(key)) return typeof value === 'string';
        return typeof value === 'boolean';
      }));
}

let draftRequest: AbortController | undefined;
function cancelImport() {
  if (!draftRequest) return;
  draftRequest.abort();
  draftRequest = undefined;
  loadingDraft.value = false;
  if (confirmationKind.value === 'discard') settleConfirmation(false);
}
onUnmounted(cancelImport);
async function loadDraftIntoCompose(
  draft: Pick<SocialPublishDraft, 'draftId' | 'resourceVersion'>,
  mode: 'send' | 'edit' = 'edit',
  fromLink = false,
) {
  if (composeLocked.value || accountPickerOpen.value || draftDrawerOpen.value || evidenceOpen.value || confirmationKind.value) {
    toast.warning(t('social.compose.importBusy'));
    return false;
  }
  const request = new AbortController();
  draftRequest = request;
  const current = () => mounted && sessionGeneration === sessionStore.sessionGeneration && !request.signal.aborted;
  loadingDraft.value = true;
  try {
    const latest = await getSocialDraft(draft.draftId, request.signal);
    if (!current()) return false;
    if (latest.draftId !== draft.draftId || !Number.isSafeInteger(latest.resourceVersion) ||
        latest.resourceVersion < draft.resourceVersion) throw new Error(t('social.compose.readFailed'));
    if (!supportsDraft(latest)) {
      toast.error(t(validCropLayout(latest) ? 'social.compose.customDraft' : 'social.copy.cropConflict'));
      return false;
    }
    if (composeDirty.value && !await askConfirmation('discard')) return false;
    if (!current()) return false;
    replaceComposer(latest, mode);
    if (!fromLink) switchTab('compose');
    return true;
  } catch (err) {
    if (current()) toast.error(formatError(err, t('social.compose.readFailed')));
    return false;
  } finally {
    if (draftRequest === request) {
      draftRequest = undefined;
      loadingDraft.value = false;
    }
  }
}

let draftNavigation = 0;
async function receiveDraftLink() {
  const navigation = ++draftNavigation;
  cancelImport();
  const { draftId, mode, attemptId } = route.query;
  if (route.name !== 'workbench-social' || attemptId !== undefined) return;
  if (batchRequested.value) {
    publishConfirmOpen.value = false;
    activeTab.value = 'history';
    return;
  }
  if (draftId === undefined) return;
  publishConfirmOpen.value = false;
  let loaded = false;
  if (typeof draftId === 'string' && channelIdPattern.test(draftId) &&
      (mode === undefined || mode === 'send' || mode === 'edit')) {
    loaded = await loadDraftIntoCompose({ draftId: draftId.toLowerCase(), resourceVersion: 1 }, mode ?? 'send', true);
  } else {
    toast.error(t('social.compose.readFailed'));
  }
  if (!mounted || navigation !== draftNavigation || sessionGeneration !== sessionStore.sessionGeneration) return;
  const query = { ...route.query };
  delete query.draftId;
  delete query.mode;
  // Failed imports must not present an unrelated retained post as the requested one.
  query.tab = loaded || publishOutcomeUncertain.value ? 'compose' : 'drafts';
  void router.replace({ query, hash: route.hash });
}
onMounted(receiveDraftLink);
watch(() => route.fullPath, receiveDraftLink);

function onDrawerSaved(draft: SocialPublishDraft) {
  if (draft.draftId !== loadedDraft.value?.draftId) return;
  if (composeDirty.value || composeLocked.value || !supportsDraft(draft)) {
    staleDraft.value = true;
    toast.error(t('social.compose.stale'));
    return;
  }
  replaceComposer(draft, draftMode.value);
}

// ── 5. Tab 2：草稿箱（搜索、筛选、抽屉新建/编辑、乐观锁删除） ──

const draftSearch = ref('');
const draftMineOnly = ref(false);
const draftProviderFilter = ref<ProviderFilter>('all');
const extraDrafts = ref<SocialPublishDraft[]>([]);
const nextDraftsCursor = ref<string | null>(null);
const loadingMoreDrafts = ref(false);

const draftDrawerOpen = ref(false);
const editingDraft = ref<SocialPublishDraft | null>(null);
const pendingDeleteDraft = ref<SocialPublishDraft | null>(null);

const draftsQueryParams = computed(() => ({
  mine: draftMineOnly.value || undefined,
  provider: draftProviderFilter.value === 'all' ? undefined : draftProviderFilter.value,
  q: draftSearch.value.trim() || undefined,
}));

const draftsListQuery = useQuery({
  queryKey: computed(() => queryKeys.social.draftsQuery(draftsQueryParams.value)),
  queryFn: ({ signal }) => listSocialDrafts({ ...draftsQueryParams.value, limit: 20 }, signal),
  enabled: computed(() => activeTab.value === 'drafts' && draftsAvailable.value),
});

watch(
  () => draftsListQuery.data.value,
  (res) => {
    extraDrafts.value = [];
    nextDraftsCursor.value = res?.nextCursor ?? null;
  },
);

const allDrafts = computed<SocialPublishDraft[]>(() => {
  const base = draftsListQuery.data.value?.items ?? [];
  if (extraDrafts.value.length === 0) return base;
  const seen = new Set(base.map((d) => d.draftId));
  const merged = [...base];
  for (const item of extraDrafts.value) {
    if (!seen.has(item.draftId)) {
      seen.add(item.draftId);
      merged.push(item);
    }
  }
  return merged;
});

const draftRows = computed(() => allDrafts.value.map(draft => ({
  draft,
  excerpt: draftExcerpt(draft),
  updated: formatDateTime(draft.updatedAt),
  custom: Object.keys(draft.editorState.customText ?? {}).length > 0,
  cropped: draft.assets.some(asset => asset.igCropped),
  videoCount: draft.assets.reduce((count, asset) => count + Number(asset.kind === 'video'), 0),
})));

async function loadMoreDrafts() {
  if (!nextDraftsCursor.value || loadingMoreDrafts.value) return;
  loadingMoreDrafts.value = true;
  try {
    const res = await listSocialDrafts({
      ...draftsQueryParams.value,
      cursor: nextDraftsCursor.value,
      limit: 20,
    });
    extraDrafts.value = [...extraDrafts.value, ...res.items];
    nextDraftsCursor.value = res.nextCursor;
  } catch (err) {
    toast.error(formatError(err, t('social.drafts.loading')));
  } finally {
    loadingMoreDrafts.value = false;
  }
}

function openCreateDraftDrawer() {
  editingDraft.value = null;
  draftDrawerOpen.value = true;
}

function openEditDraftDrawer(draft: SocialPublishDraft) {
  editingDraft.value = draft;
  draftDrawerOpen.value = true;
}

const deleteDraftMutation = useMutation({
  mutationFn: async (draft: SocialPublishDraft) => deleteSocialDraft(draft.draftId, draft.resourceVersion),
  onSuccess: (_, draft) => {
    toast.success(t('social.drafts.deleteSuccess'));
    if (loadedDraft.value?.draftId === draft.draftId) {
      if (composeDirty.value || composeLocked.value) staleDraft.value = true;
      else replaceComposer(null);
    }
    if (pendingDeleteDraft.value?.draftId === draft.draftId) pendingDeleteDraft.value = null;
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.drafts() });
    void queryClient.invalidateQueries({ queryKey: ['social', 'drafts-query'] });
  },
  onError: (err) => {
    toast.error(formatError(err, t('social.drafts.deleteFailed')));
  },
});

const deleteDraftDialogOpen = computed({
  get: () => Boolean(pendingDeleteDraft.value),
  set: (val: boolean) => {
    if (!val) pendingDeleteDraft.value = null;
  },
});

// ── 6. Tab 3：发布记录（筛选、批量在线核对、对账/撤回/删帖/手动已删、评论抽屉） ──

const batchQuery = useQuery({
  queryKey: computed(() => queryKeys.social.batch(batchId.value)),
  enabled: computed(() => activeTab.value === 'history' && Boolean(batchId.value)),
  retry: false,
  staleTime: 0,
  queryFn: async ({ queryKey, signal }) => {
    const id = queryKey[2];
    if (!id || id !== batchId.value) throw new Error(t('social.history.batchFailed'));
    const receipt = await getSocialPublishBatch(id, signal);
    if (receipt.batchId !== id || !Array.isArray(receipt.tasks) || !receipt.tasks.length ||
        receipt.tasks.length !== receipt.summary?.total || !receipt.tasks.every(task =>
          task.taskId && task.channelAccountId && task.provider && task.status)) {
      throw new Error(t('social.history.batchFailed'));
    }
    return receipt;
  },
});
const batchDetail = computed(() => {
  const data = batchQuery.data.value;
  return !batchQuery.isError.value && data?.batchId === batchId.value ? data : undefined;
});
function showBatch(id: string) {
  void router.replace({ query: { ...route.query, tab: 'history', batchId: id }, hash: route.hash });
}
const historyView = ref<HistoryViewFilter>('all');
const historyProviderFilter = ref<ProviderFilter>('all');
const deletedOnly = ref(false);
const historyMineOnly = ref(false);
const extraTasks = ref<SocialPublishTaskItem[]>([]);
const nextTasksCursor = ref<string | null>(null);
const loadingMoreTasks = ref(false);

const actingTaskKey = ref<string | null>(null);
const pendingDeletePostTask = ref<SocialPublishTaskItem | null>(null);

const commentsDrawerOpen = ref(false);
const commentsDrawerTask = ref<SocialPublishTaskItem | null>(null);

const historyQueryParams = computed<SocialPublishTaskListQuery>(() => ({
  ...(deletedOnly.value ? { status: 'deleted' } : { view: historyView.value }),
  provider: historyProviderFilter.value === 'all' ? undefined : historyProviderFilter.value,
  mine: historyMineOnly.value || undefined,
  limit: 20,
}));

const publishTasksQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.social.publishTasks(historyQueryParams.value as Record<string, unknown>),
  ),
  queryFn: ({ signal }) => listSocialPublishTasks(historyQueryParams.value, signal),
  enabled: computed(() => activeTab.value === 'history' && !batchRequested.value && historyAvailable.value),
});

watch(
  () => publishTasksQuery.data.value,
  (res) => {
    extraTasks.value = [];
    nextTasksCursor.value = res?.nextCursor ?? null;
  },
);

const allTasks = computed<SocialPublishTaskItem[]>(() => {
  const base = publishTasksQuery.data.value?.items ?? [];
  if (extraTasks.value.length === 0) return base;
  const seen = new Set(base.map((item) => item.taskId));
  const merged = [...base];
  for (const item of extraTasks.value) {
    if (!seen.has(item.taskId)) {
      seen.add(item.taskId);
      merged.push(item);
    }
  }
  return merged;
});

const historyCounts = computed(() => publishTasksQuery.data.value?.counts ?? {});

async function loadMoreTasks() {
  if (!nextTasksCursor.value || loadingMoreTasks.value) return;
  loadingMoreTasks.value = true;
  try {
    const res = await listSocialPublishTasks({
      ...historyQueryParams.value,
      cursor: nextTasksCursor.value,
    });
    extraTasks.value = [...extraTasks.value, ...res.items];
    nextTasksCursor.value = res.nextCursor;
  } catch (err) {
    toast.error(formatError(err, t('social.history.loading')));
  } finally {
    loadingMoreTasks.value = false;
  }
}

const checkPresenceMutation = useMutation({
  mutationFn: () => checkSocialTasksPresence(historyQueryParams.value),
  onSuccess: (res) => {
    toast.success(
      t('social.history.checkPresenceSuccess', {
        checked: res.checked ?? 0,
        removed: res.removed ?? 0,
        unknown: res.unknown ?? 0,
      }),
    );
    void queryClient.invalidateQueries({ queryKey: ['social', 'publish-tasks'] });
  },
  onError: (err) => {
    toast.error(formatError(err, t('social.history.checkPresenceFailed')));
  },
});

function taskAccountLabel(task: SocialPublishTaskItem): string {
  if (task.accountDisplayName) return task.accountDisplayName;
  const accountId =
    typeof task.channelAccountId === 'string' ? task.channelAccountId : task.accountId;
  return accountsMap.value.get(accountId)?.displayName || accountId;
}

function taskPublicUrl(task: SocialPublishTaskItem): string | null {
  if (typeof task.resultUrl === 'string' && task.resultUrl) return task.resultUrl;
  if (typeof task.resultPublicUrl === 'string' && task.resultPublicUrl) {
    return task.resultPublicUrl;
  }
  return null;
}

function taskDeleteState(task: SocialPublishTaskItem): string | null {
  if (typeof task.deleteState === 'string' && task.deleteState) return task.deleteState;
  if (task.manualDeleted) return 'manual_deleted';
  return null;
}

function taskMetricsSummary(task: SocialPublishTaskItem): Record<string, unknown> | null {
  const raw = task.metricsSummary;
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

function taskStatusBadge(status: string): {
  label: string;
  tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
} {
  switch (status) {
    case 'running':
      return { label: t('social.history.running'), tone: 'info' };
    case 'partially_succeeded':
      return { label: t('social.history.partial'), tone: 'warning' };
    case 'queued':
      return { label: t('social.history.statusQueued'), tone: 'neutral' };
    case 'scheduled':
      return { label: t('social.history.statusScheduled'), tone: 'info' };
    case 'preparing':
      return { label: t('social.history.statusPreparing'), tone: 'info' };
    case 'uploading':
      return { label: t('social.history.statusUploading'), tone: 'info' };
    case 'submitting':
      return { label: t('social.history.statusSubmitting'), tone: 'info' };
    case 'succeeded':
      return { label: t('social.history.statusSucceeded'), tone: 'success' };
    case 'failed':
      return { label: t('social.history.statusFailed'), tone: 'danger' };
    case 'action_required':
      return { label: t('social.history.statusActionRequired'), tone: 'warning' };
    case 'result_unknown':
      return { label: t('social.history.statusResultUnknown'), tone: 'warning' };
    case 'cancelled':
      return { label: t('social.history.statusCancelled'), tone: 'neutral' };
    default:
      return { label: status, tone: 'neutral' };
  }
}

function deleteStateLabel(state: string): string {
  switch (state) {
    case 'deleting':
      return t('social.history.deleteStateDeleting');
    case 'deleted':
      return t('social.history.deleteStateDeleted');
    case 'deleted_missing':
      return t('social.history.deleteStateDeletedMissing');
    case 'manual_deleted':
      return t('social.history.deleteStateManualDeleted');
    case 'delete_failed':
      return t('social.history.deleteStateDeleteFailed');
    default:
      return state;
  }
}

// Only memoize presentation fields. Permission and action state stay live in the template.
const historyRows = computed(() => allTasks.value.map(task => {
  const stamp = task.updatedAt || task.createdAt;
  const dayStamp = task.createdAt || task.updatedAt;
  const parsed = dayStamp ? new Date(dayStamp) : null;
  const validDate = parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
  return {
    task,
    account: taskAccountLabel(task),
    badge: taskStatusBadge(task.status),
    deleted: taskDeleteState(task),
    metrics: taskMetricsSummary(task),
    updated: formatDateTime(stamp),
    publicUrl: taskPublicUrl(task),
    dayKey: validDate ? toLocalDayKey(validDate) : '',
    weekdayShort: validDate
      ? new Intl.DateTimeFormat(locale.value, { weekday: 'short' }).format(validDate)
      : '',
    dayNumber: validDate ? String(validDate.getDate()).padStart(2, '0') : '—',
  };
}));

function toLocalDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

const weekOffset = ref(0);
const selectedDayKey = ref<string | null>(null);
const selectedHistoryTaskId = ref<string | null>(null);

const weekDays = computed(() => {
  const now = new Date();
  const todayKey = toLocalDayKey(now);
  const weekday = (now.getDay() + 6) % 7; // Monday = 0
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - weekday + weekOffset.value * 7);
  const dayFormatter = new Intl.DateTimeFormat(locale.value, { weekday: 'short' });
  const dotsByDay = new Map<string, Set<'success' | 'info' | 'warning' | 'danger'>>();
  const countsByDay = new Map<string, number>();
  for (const row of historyRows.value) {
    if (!row.dayKey) continue;
    countsByDay.set(row.dayKey, (countsByDay.get(row.dayKey) ?? 0) + 1);
    const set = dotsByDay.get(row.dayKey) ?? new Set();
    if (row.badge.tone === 'success' || row.badge.tone === 'info' || row.badge.tone === 'warning' || row.badge.tone === 'danger') {
      set.add(row.badge.tone);
    } else {
      set.add('info');
    }
    dotsByDay.set(row.dayKey, set);
  }
  return Array.from({ length: 7 }, (_, i) => {
    const date = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
    const key = toLocalDayKey(date);
    return {
      key,
      date,
      weekdayLabel: dayFormatter.format(date),
      dayNum: String(date.getDate()).padStart(2, '0'),
      isToday: key === todayKey,
      count: countsByDay.get(key) ?? 0,
      dots: [...(dotsByDay.get(key) ?? [])].slice(0, 3),
    };
  });
});

const weekRangeLabel = computed(() => {
  const first = weekDays.value[0]?.date;
  const last = weekDays.value[6]?.date;
  if (!first || !last) return '';
  const fmt = new Intl.DateTimeFormat(locale.value, { month: 'short', day: 'numeric' });
  return `${fmt.format(first)} – ${fmt.format(last)}`;
});

const displayedHistoryRows = computed(() => {
  if (!selectedDayKey.value) return historyRows.value;
  return historyRows.value.filter(row => row.dayKey === selectedDayKey.value);
});

const hasMoreTasks = computed(() => Boolean(nextTasksCursor.value) && !publishTasksQuery.isError.value);

const selectedHistoryRow = computed(() => {
  const rows = displayedHistoryRows.value;
  if (!rows.length) return null;
  return rows.find(row => row.task.taskId === selectedHistoryTaskId.value) ?? rows[0] ?? null;
});

const channelReadiness = computed<{
  state: 'loading' | 'error' | 'disabled' | 'no_accounts' | 'ready';
  tone: 'neutral' | 'danger' | 'warning' | 'success';
  badgeVariant: 'sky' | 'peach' | 'mint';
  title: string;
  desc: string;
}>(() => {
  if (capabilitiesQuery.isPending.value || accountsQuery.isPending.value) {
    return {
      state: 'loading',
      tone: 'neutral',
      badgeVariant: 'sky',
      title: t('social.accounts.loading'),
      desc: '',
    };
  }
  if (capabilitiesQuery.isError.value || accountsQuery.isError.value) {
    return {
      state: 'error',
      tone: 'danger',
      badgeVariant: 'peach',
      title: t('social.readiness.errorTitle'),
      desc: t('social.readiness.errorDesc'),
    };
  }
  if (!capabilitiesQuery.data.value?.publishing.enabled || connectableProviders.value.length === 0) {
    return {
      state: 'disabled',
      tone: 'warning',
      badgeVariant: 'peach',
      title: t('social.readiness.disabledTitle'),
      desc: t('social.readiness.disabledDesc'),
    };
  }
  if (selectableAccounts.value.length === 0) {
    return {
      state: 'no_accounts',
      tone: 'warning',
      badgeVariant: 'sky',
      title: t('social.readiness.noAccountsTitle'),
      desc: t(isAdmin.value ? 'social.readiness.noAccountsAdminDesc' : 'social.readiness.noAccountsMemberDesc'),
    };
  }
  return {
    state: 'ready',
    tone: 'success',
    badgeVariant: 'mint',
    title: t('social.readiness.readyTitle'),
    desc: t('social.readiness.readyDesc', {
      accounts: selectableAccounts.value.length,
      platforms: connectableProviders.value.length,
    }),
  };
});

function toggleDayFilter(key: string) {
  selectedDayKey.value = selectedDayKey.value === key ? null : key;
}

const composeDockActions = computed<DockAction[]>(() => {
  const actions: DockAction[] = [
    {
      id: 'publish',
      label: publishing.value ? t('social.compose.publishing') : t('social.rail.dockPublish'),
      icon: 'send',
      primary: true,
      busy: publishing.value,
      disabled: !canSubmit.value || publishOutcomeUncertain.value,
      handler: openPublishConfirmation,
    },
  ];
  if (draftsAvailable.value) {
    actions.push({
      id: 'save-draft',
      label: savingCompose.value
        ? t('social.compose.savingDraft')
        : t(saveAsCopy.value ? 'social.compose.saveCopy' : 'social.rail.dockSaveDraft'),
      icon: 'quote',
      busy: savingCompose.value,
      disabled: composeLocked.value || staleDraft.value || !!invalidAccountIds.value.length ||
        reviewBeforeSaving.value || !!deliveryProblem.value ||
        (!hasDraftText.value && !hasMedia.value && !selectedAccountIds.value.length),
      handler: () => { void saveComposeDraft(); },
    });
  }
  actions.push({
    id: 'evidence',
    label: t('social.rail.dockEvidence'),
    icon: 'aiSpark',
    disabled: composeLocked.value || differentTexts.value,
    handler: () => { evidenceOpen.value = true; },
  });
  return actions;
});

function canWithdrawTask(task: SocialPublishTaskItem): boolean {
  return ['queued', 'preparing', 'uploading', 'submitting'].includes(task.status);
}

function canManage(task: SocialPublishTaskItem) {
  return isAdmin.value || (!!sessionStore.snapshot?.userId && task.actorId === sessionStore.snapshot.userId);
}

// Deleted posts can still have a read-only local snapshot. The drawer rechecks
// the current task and account before offering any remote operation.
function supportsAnalytics(task: SocialPublishTaskItem) {
  return task.status === 'succeeded' && ['facebook', 'instagram', 'tiktok', 'x'].includes(task.provider);
}
function openTaskCommentsDrawer(task: SocialPublishTaskItem) {
  if (!supportsAnalytics(task)) return;
  commentsDrawerTask.value = task;
  commentsDrawerOpen.value = true;
}

async function runSingleTaskAction(
  task: SocialPublishTaskItem,
  kind: 'reconcile' | 'withdraw' | 'manualDelete',
) {
  if (actingTaskKey.value || !canManage(task)) return;
  actingTaskKey.value = `${task.taskId}:${kind}`;
  try {
    if (kind === 'reconcile') {
      await reconcileSocialPublishTask(task.taskId);
    } else if (kind === 'withdraw') {
      await withdrawSocialPublishTask(task.taskId);
    } else {
      if (!canUndoManualDelete(task, canManage(task), deletedOnly.value)) return;
      await markSocialPostManualDeleted(task.taskId, false);
    }
    toast.success(t('social.history.actionSuccess'));
    void queryClient.invalidateQueries({ queryKey: ['social', 'publish-tasks'] });
  } catch (err) {
    toast.error(formatError(err, t('social.history.actionFailed')));
  } finally {
    actingTaskKey.value = null;
  }
}

const deletePostMutation = useMutation({
  mutationFn: async () => {
    if (!pendingDeletePostTask.value || !isRemoteDeletable(pendingDeletePostTask.value, canManage(pendingDeletePostTask.value))) throw new Error('Missing task');
    return deleteSocialPublishedPost(pendingDeletePostTask.value.taskId);
  },
  onSuccess: () => {
    toast.success(t('social.history.actionSuccess'));
    pendingDeletePostTask.value = null;
    void queryClient.invalidateQueries({ queryKey: ['social', 'publish-tasks'] });
  },
  onError: (err) => {
    toast.error(formatError(err, t('social.history.actionFailed')));
  },
});

const deletePostDialogOpen = computed({
  get: () => Boolean(pendingDeletePostTask.value),
  set: (val: boolean) => {
    if (!val) pendingDeletePostTask.value = null;
  },
});

// ── 7. Tab 4：账号管理（Admin 专属零 403 裁剪 + OAuth 流程 + 两阶段解绑） ──

const connectDialogOpen = ref(false);
const activeAttempt = ref<SocialConnectionAttempt | null>(null);
const selectedDestinationIds = ref<string[]>([]);
const startingProvider = ref<SocialProvider | null>(null);
const reauthorizingAccountId = ref<string | null>(null);
let attemptPollTimer: ReturnType<typeof setInterval> | null = null;

const pendingDisableAccount = ref<SocialChannelAccount | null>(null);
const pendingUnbindAccount = ref<SocialChannelAccount | null>(null);

function attemptIdOf(attempt: SocialConnectionAttempt | null): string {
  return attempt?.attemptId ?? attempt?.id ?? '';
}

function stopAttemptPolling() {
  if (attemptPollTimer) {
    clearInterval(attemptPollTimer);
    attemptPollTimer = null;
  }
}

function isTerminalAttemptStatus(status: string | undefined): boolean {
  return ['connected', 'completed', 'cancelled', 'expired', 'failed'].includes(status ?? '');
}

const callbackAttemptId = ref('');
const callbackError = ref('');
const callbackLoading = ref(false);
const callbackOpen = ref(false);
let attemptRequest = 0;
let pollBusy = false;
const currentAdmin = () => mounted && isAdmin.value && sessionStore.sessionGeneration === sessionGeneration;
function applyAttempt(next: SocialConnectionAttempt, expected: string) {
  if (!expected || attemptIdOf(next) !== expected || !ALL_PROVIDERS.includes(next.provider as SocialProvider)) {
    throw new Error(t('social.accounts.resumeFailed'));
  }
  const previous = activeAttempt.value;
  if (attemptIdOf(previous) !== expected || next.snapshotVersion !== previous?.snapshotVersion) {
    selectedDestinationIds.value = [];
  } else {
    selectedDestinationIds.value = selectedDestinationIds.value.filter(id =>
      next.destinations?.some(item => item.id === id && item.availability === 'available'));
  }
  activeAttempt.value = next;
  if (isTerminalAttemptStatus(next.status)) stopAttemptPolling();
  if (next.status === 'connected' || next.account) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() });
  }
}

function receiveCallback() {
  const raw = route.query.attemptId;
  if (!currentAdmin() || route.name !== 'workbench-social' || raw === undefined) return;
  ++attemptRequest;
  stopAttemptPolling();
  connectDialogOpen.value = false;
  activeAttempt.value = null;
  selectedDestinationIds.value = [];
  callbackLoading.value = false;
  callbackAttemptId.value = typeof raw === 'string' && channelIdPattern.test(raw) ? raw.toLowerCase() : '';
  callbackError.value = callbackAttemptId.value ? '' : t('social.accounts.resumeFailed');
  activeTab.value = 'accounts';
  callbackOpen.value = true;
  // Consume the callback once. No account discovery or refresh is triggered by the URL.
  void router.replace({ query: { tab: 'accounts' } });
}
onMounted(receiveCallback);
watch(() => route.query.attemptId, receiveCallback);
watch(callbackOpen, open => {
  if (!open) {
    ++attemptRequest;
    callbackLoading.value = false;
  }
}, { flush: 'sync' });

async function resumeConnection() {
  const id = callbackAttemptId.value;
  if (!id || !currentAdmin() || callbackLoading.value) return;
  const request = ++attemptRequest;
  callbackLoading.value = true;
  callbackError.value = '';
  try {
    // Even GET may discover and bind a direct account. Only an explicit click can start this.
    const next = await getSocialConnectionAttempt(id);
    if (!currentAdmin() || request !== attemptRequest) return;
    applyAttempt(next, id);
    callbackOpen.value = false;
    connectDialogOpen.value = true;
    if (next.status === 'authorization_required' && !next.accountId) startAttemptPolling(id);
  } catch (err) {
    if (request === attemptRequest && currentAdmin()) {
      callbackError.value = formatError(err, t('social.accounts.resumeFailed'));
    }
  } finally {
    if (request === attemptRequest) callbackLoading.value = false;
  }
}

async function pollAttemptOnce(attemptId: string) {
  if (!currentAdmin() || !attemptId || pollBusy || refreshAttemptMutation.isPending.value ||
      cancelAttemptMutation.isPending.value || confirmDestinationsMutation.isPending.value) return;
  const request = attemptRequest;
  pollBusy = true;
  try {
    const next = await getSocialConnectionAttempt(attemptId);
    if (request !== attemptRequest || !currentAdmin() || !connectDialogOpen.value ||
        attemptIdOf(activeAttempt.value) !== attemptId) return;
    applyAttempt(next, attemptId);
  } catch (err) {
    if (request === attemptRequest && currentAdmin() && attemptIdOf(activeAttempt.value) === attemptId) {
      stopAttemptPolling();
      selectedDestinationIds.value = [];
      toast.error(formatError(err, t('social.accounts.resumeFailed')));
    }
  } finally {
    pollBusy = false;
  }
}

function startAttemptPolling(attemptId: string) {
  stopAttemptPolling();
  if (!isAdmin.value || !attemptId) return;
  attemptPollTimer = setInterval(() => {
    if (!connectDialogOpen.value || !currentAdmin() || attemptIdOf(activeAttempt.value) !== attemptId) {
      stopAttemptPolling();
      return;
    }
    void pollAttemptOnce(attemptId);
  }, 3000);
}

watch(connectDialogOpen, (isOpen) => {
  if (!isOpen) {
    ++attemptRequest;
    stopAttemptPolling();
    selectedDestinationIds.value = [];
  }
});

async function handleStartConnect(provider: SocialProvider) {
  if (!currentAdmin() || startingProvider.value || reauthorizingAccountId.value || callbackOpen.value) return;
  const request = ++attemptRequest;
  startingProvider.value = provider;
  try {
    const attempt = await write(`social:connect:${provider}`, provider, startSocialConnectionAttempt);
    if (request !== attemptRequest || !currentAdmin()) return;
    const id = attemptIdOf(attempt);
    applyAttempt(attempt, id);
    connectDialogOpen.value = true;
    if (!isTerminalAttemptStatus(attempt.status)) startAttemptPolling(id);
  } catch (err) {
    toast.error(formatError(err, t('social.accounts.destinationsFailed')));
  } finally {
    startingProvider.value = null;
  }
}

async function handleReauthorizeAccount(account: SocialChannelAccount) {
  if (!currentAdmin() || startingProvider.value || reauthorizingAccountId.value || callbackOpen.value) return;
  const request = ++attemptRequest;
  reauthorizingAccountId.value = account.id;
  try {
    const attempt = await reauthorizeSocialAccount(account.id);
    if (request !== attemptRequest || !currentAdmin()) return;
    const id = attemptIdOf(attempt);
    applyAttempt(attempt, id);
    connectDialogOpen.value = true;
    if (!isTerminalAttemptStatus(attempt.status)) startAttemptPolling(id);
    toast.success(t('social.accounts.reauthorizeSuccess'));
  } catch (err) {
    toast.error(formatError(err, t('social.accounts.reauthorizeFailed')));
  } finally {
    reauthorizingAccountId.value = null;
  }
}

function openAttemptAuthorizeWindow() {
  const id = attemptIdOf(activeAttempt.value);
  if (!currentAdmin() || !id || activeAttempt.value?.status !== 'authorization_required') return;
  const url = getSocialAuthorizeUrl(id);
  if (activeAttempt.value.authorization?.path !== url) {
    toast.error(t('social.accounts.resumeFailed'));
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

const refreshAttemptMutation = useMutation({
  retry: false,
  networkMode: 'always',
  mutationFn: async (id: string) => {
    if (!currentAdmin() || !id || id !== attemptIdOf(activeAttempt.value)) throw new Error(t('social.accounts.resumeFailed'));
    const request = ++attemptRequest;
    const next = await refreshSocialConnectionAttempt(id);
    if (currentAdmin() && connectDialogOpen.value && request === attemptRequest) applyAttempt(next, id);
  },
  onError: (err, id) => {
    if (currentAdmin() && id === attemptIdOf(activeAttempt.value)) toast.error(formatError(err, t('social.accounts.resumeFailed')));
  },
});

const cancelAttemptMutation = useMutation({
  retry: false,
  networkMode: 'always',
  mutationFn: async () => {
    const id = attemptIdOf(activeAttempt.value);
    if (!isAdmin.value || !id) throw new Error('Missing attempt');
    ++attemptRequest;
    return cancelSocialConnectionAttempt(id);
  },
  onSuccess: (result) => {
    if (!currentAdmin() || attemptIdOf(result) !== attemptIdOf(activeAttempt.value)) return;
    stopAttemptPolling();
    toast.success(t('social.accounts.cancelAttemptSuccess'));
    connectDialogOpen.value = false;
    activeAttempt.value = null;
  },
  onError: (err) => {
    toast.error(formatError(err, t('social.accounts.cancelAttemptFailed')));
  },
});

function toggleDestination(destId: string, alreadyConnected?: boolean) {
  if (alreadyConnected) return;
  if (selectedDestinationIds.value.includes(destId)) {
    selectedDestinationIds.value = selectedDestinationIds.value.filter((id) => id !== destId);
  } else {
    selectedDestinationIds.value = activeAttempt.value?.provider === 'linkedin' && LINKEDIN.requiresDestination
      ? [destId] : [...selectedDestinationIds.value, destId];
  }
}

const confirmDestinationsMutation = useMutation({
  retry: false,
  networkMode: 'always',
  mutationFn: async () => {
    const id = attemptIdOf(activeAttempt.value);
    const snapshotVersion = activeAttempt.value?.snapshotVersion;
    if (!snapshotVersion || activeAttempt.value?.status !== 'destination_selection_required') {
      throw new Error(t('social.accounts.noDestinations'));
    }
    if (!currentAdmin() || !id || selectedDestinationIds.value.length === 0) {
      throw new Error('Missing destinations');
    }
    if (!selectedDestinationIds.value.every(selected => activeAttempt.value?.destinations?.some(item =>
      item.id === selected && item.availability === 'available'))) throw new Error(t('social.accounts.noDestinations'));
    const request = ++attemptRequest;
    const destinationIds = [...selectedDestinationIds.value];
    const bound = await write(`social:destinations:${id}`, { snapshotVersion, destinationIds },
      (body, key) => selectSocialDestinations(id, body, key));
    return { bound, request, count: destinationIds.length };
  },
  onSuccess: ({ bound, request, count }) => {
    if (!currentAdmin()) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() });
    if (request !== attemptRequest) return;
    if (!Array.isArray(bound) || bound.length !== count || bound.some(item => item.account?.connectionStatus !== 'connected')) {
      toast.warning(t('social.accounts.resumeFailed'));
      return;
    }
    stopAttemptPolling();
    toast.success(t('social.accounts.destinationsSuccess', { count: bound.length }));
    connectDialogOpen.value = false;
    activeAttempt.value = null;
    selectedDestinationIds.value = [];
  },
  onError: (err) => {
    toast.error(formatError(err, t('social.accounts.destinationsFailed')));
  },
});

// 两阶段解绑第 1 步：停用（必带正整数 expectedResourceVersion）
const disableAccountMutation = useMutation({
  mutationFn: async () => {
    if (!isAdmin.value || !pendingDisableAccount.value) throw new Error('Forbidden');
    const { id, resourceVersion } = pendingDisableAccount.value;
    return write(`social:disable:${id}`, resourceVersion, (version, key) => disableSocialAccount(id, version, key));
  },
  onSuccess: () => {
    toast.success(t('social.accounts.disableSuccess'));
    pendingDisableAccount.value = null;
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() });
  },
  onError: (err) => {
    toast.error(formatError(err, t('social.accounts.disableFailed')));
  },
});

// 两阶段解绑第 2 步：解绑（支持 202 unbindPending）
const unbindAccountMutation = useMutation({
  mutationFn: async () => {
    if (!isAdmin.value || !pendingUnbindAccount.value) throw new Error('Forbidden');
    const { id, resourceVersion } = pendingUnbindAccount.value;
    return write(`social:unbind:${id}`, resourceVersion, (version, key) => unbindSocialAccount(id, version, key));
  },
  onSuccess: (res) => {
    if (res.unbindPending) {
      toast.info(t('social.accounts.unbindPendingAccepted'));
    } else {
      toast.success(t('social.accounts.unbindSuccess'));
    }
    pendingUnbindAccount.value = null;
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() });
  },
  onError: (err) => {
    toast.error(formatError(err, t('social.accounts.unbindFailed')));
  },
});

const disableDialogOpen = computed({
  get: () => Boolean(pendingDisableAccount.value),
  set: (val: boolean) => {
    if (!val) pendingDisableAccount.value = null;
  },
});

const unbindDialogOpen = computed({
  get: () => Boolean(pendingUnbindAccount.value),
  set: (val: boolean) => {
    if (!val) pendingUnbindAccount.value = null;
  },
});

function connectionBadge(status: string): {
  label: string;
  tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
} {
  switch (normalizeAccountStatus(status)) {
    case 'connected':
      return { label: t('social.accounts.statusConnected'), tone: 'success' };
    case 'disabled':
      return { label: t('social.accounts.statusDisabled'), tone: 'warning' };
    case 'action_required':
      return { label: t('social.accounts.actionRequired'), tone: 'warning' };
    case 'expiring':
      return { label: t('social.accounts.statusExpiring'), tone: 'warning' };
    case 'expired':
      return { label: t('social.accounts.statusExpired'), tone: 'danger' };
    case 'error':
      return { label: t('social.accounts.statusError'), tone: 'danger' };
    default:
      return { label: t('social.accounts.statusDisconnected'), tone: 'neutral' };
  }
}

function healthBadge(status: string): {
  label: string;
  tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
} {
  switch (normalizeAccountStatus(status)) {
    case 'healthy':
      return { label: t('social.accounts.healthHealthy'), tone: 'success' };
    case 'warning':
    case 'degraded':
      return { label: t('social.accounts.healthWarning'), tone: 'warning' };
    case 'unhealthy':
    case 'error':
      return { label: t('social.accounts.healthUnhealthy'), tone: 'danger' };
    default:
      return { label: t('social.accounts.healthUnknown'), tone: 'neutral' };
  }
}

function riskBadge(status: string): {
  label: string;
  tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
} {
  switch (normalizeAccountStatus(status)) {
    case 'normal':
    case 'low':
      return { label: t('social.accounts.riskNormal'), tone: 'success' };
    case 'warning':
    case 'medium':
      return { label: t('social.accounts.riskWarning'), tone: 'warning' };
    case 'high':
      return { label: t('social.accounts.riskHigh'), tone: 'danger' };
    case 'restricted':
      return { label: t('social.accounts.riskRestricted'), tone: 'danger' };
    default:
      return { label: status || t('social.accounts.riskNormal'), tone: 'neutral' };
  }
}
</script>

<template>
  <section
    class="flex min-h-full min-w-0 flex-col bg-canvas text-ink-primary [overflow-wrap:anywhere]"
    data-gs="social-workspace"
  >
    <!-- Crisp 50px Unified Header -->
    <header class="flex min-h-[50px] shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-border-subtle bg-canvas px-4 py-1.5 sm:px-5 md:flex-nowrap md:py-0">
      <div class="flex min-w-0 items-center gap-2.5">
        <GainIcon name="social" :size="18" class="text-ink-primary" />
        <h1 class="shrink-0 font-display text-[15px] font-semibold tracking-[-0.02em] text-ink-primary">
          {{ t('social.header.title') }}
        </h1>
      </div>

      <!-- Inline Underline Tabs -->
      <div
        role="tablist"
        :aria-label="t('social.header.title')"
        data-gs="social-main-tabs"
        class="flex h-[50px] shrink-0 items-stretch gap-5 overflow-x-auto border-border-subtle md:border-l md:pl-4"
      >
        <button
          v-for="tab in mainTabOptions"
          :key="tab.value"
          type="button"
          role="tab"
          :aria-selected="activeTab === tab.value ? 'true' : 'false'"
          :data-active="activeTab === tab.value ? 'true' : undefined"
          class="gs-underline-tab inline-flex h-full items-center gap-1.5 py-0 text-[13px] whitespace-nowrap"
          @click="switchTab(tab.value as SocialTab)"
        >
          <span>{{ tab.label }}</span>
          <span
            v-if="tab.value === 'drafts' && draftsListQuery.isSuccess.value"
            class="gs-tabular rounded-full bg-surface-subtle px-1.5 py-0.5 font-mono text-[11px] font-medium text-ink-muted"
          >
            {{ draftsListQuery.data.value?.total ?? allDrafts.length }}
          </span>
          <span
            v-else-if="tab.value === 'history' && publishTasksQuery.isSuccess.value && historyCounts.all !== undefined"
            class="gs-tabular rounded-full bg-surface-subtle px-1.5 py-0.5 font-mono text-[11px] font-medium text-ink-muted"
          >
            {{ historyCounts.all }}
          </span>
          <span
            v-else-if="tab.value === 'accounts' && accountsQuery.isSuccess.value"
            class="gs-tabular rounded-full bg-surface-subtle px-1.5 py-0.5 font-mono text-[11px] font-medium text-ink-muted"
          >
            {{ accountsList.length }}
          </span>
        </button>
      </div>

      <div class="flex-1" />

      <div class="flex shrink-0 items-center gap-2">
        <UiButton
          variant="ghost"
          size="xs"
          class="size-8 px-0"
          :title="t('social.header.refresh')"
          :aria-label="t('social.header.refresh')"
          @click="handleGlobalRefresh"
        >
          <GainIcon name="refresh" :size="15" />
        </UiButton>

        <UiButton
          v-if="activeTab === 'compose' && selectableAccounts.length"
          variant="outline"
          size="xs"
          class="h-8"
          :disabled="pickerDisabled"
          data-gs="social-switch-accounts"
          @click="accountPickerOpen = true"
        >
          <SlidersHorizontal class="size-3.5" />
          {{ t(displayedAccounts.length ? 'social.targets.switch' : 'social.targets.choose') }}
        </UiButton>

        <UiButton
          v-if="activeTab === 'drafts' && draftsAvailable"
          variant="primary"
          size="xs"
          class="h-8 px-3"
          data-gs="social-new-draft-btn"
          @click="openCreateDraftDrawer"
        >
          <Plus class="size-3.5" />
          {{ t('social.drafts.newDraftBtn') }}
        </UiButton>
        <UiButton
          v-else-if="activeTab !== 'compose'"
          variant="primary"
          size="xs"
          class="h-8 px-3"
          @click="switchTab('compose')"
        >
          <Plus class="size-3.5" />
          {{ t('social.header.composePost') }}
        </UiButton>
      </div>
    </header>

    <div
      v-if="realtimeStore.health === 'degraded' || realtimeStore.health === 'maintenance'"
      role="status"
      class="flex flex-wrap items-center gap-2 border-b border-brass-border bg-brass-bg/50 px-5 py-2 text-xs text-brass-ink"
    >
      <Radio class="size-3.5" />
      <span>{{ sseHealthLabel }}</span>
      <UiButton variant="outline" size="xs" @click="sseBus.retryRealtime()">{{ t('social.header.retryRealtime') }}</UiButton>
    </div>

    <p v-if="loadingDraft" role="status" class="px-5 py-10 text-center text-sm text-ink-secondary">
      {{ t('social.drafts.loading') }}
    </p>

    <!-- ================================================================ -->
    <!-- 子页签 1：创建贴文（compose）                                     -->
    <!-- ================================================================ -->
    <div v-else-if="activeTab === 'compose'" class="flex min-h-0 flex-1 flex-col" data-gs="social-compose-panel">
      <div
        v-if="submittedBatchId"
        role="status"
        data-gs="social-submission-receipt"
        class="mx-5 mt-4 flex flex-wrap items-center gap-2 rounded-xl border border-pine-border bg-pine-bg/50 px-4 py-2.5 text-xs text-pine-ink"
      >
        <CheckCircle2 class="size-4 shrink-0 text-pine-ink" />
        <span class="flex-1 basis-48 font-medium">{{ t('social.compose.submitted') }}</span>
        <UiButton size="xs" variant="outline" @click="showBatch(submittedBatchId)">{{ t('social.history.batch') }}</UiButton>
        <UiButton size="xs" variant="ghost" :aria-label="t('common.close')" @click="submittedBatchId = ''">
          <X class="size-3.5" />
        </UiButton>
      </div>
      <!-- 幂等结果未知横幅：严禁自动换新 key 重试 -->
      <div
        v-if="publishOutcomeUncertain"
        class="mx-5 mt-4 rounded-xl border border-brass-border bg-brass-bg/65 p-4 space-y-3"
        data-gs="social-idempotency-warning"
      >
        <div class="flex items-start gap-2.5">
          <AlertTriangle class="mt-0.5 size-4 shrink-0 text-brass-ink" />
          <div class="min-w-0 space-y-1">
            <p class="text-xs font-semibold text-brass-ink">
              {{ t('social.compose.idempotencyBannerTitle') }}
            </p>
            <p class="text-xs leading-relaxed text-ink-secondary">
              {{ t('social.compose.idempotencyBannerDesc') }}
            </p>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2 rounded-lg bg-surface/90 px-3 py-2 text-xs">
          <span class="font-medium text-ink-secondary">
            {{ t('social.compose.idempotencyKeyLabel') }}:
          </span>
          <code class="gs-tabular truncate font-mono text-[11px] text-ink-primary">
            {{ publishIdempotencyKey }}
          </code>
          <UiButton variant="ghost" size="xs" @click="handleCopyIdempotencyKey">
            <Copy class="size-3" />
            {{ t('social.compose.copyKeyBtn') }}
          </UiButton>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <UiButton
            variant="secondary"
            size="xs"
            :loading="publishing"
            :disabled="!canSubmit"
            @click="openPublishConfirmation"
          >
            <RotateCcw class="size-3.5" />
            {{ t('social.compose.retrySameKeyBtn') }}
          </UiButton>
          <UiButton
            variant="outline"
            size="xs"
            @click="
              switchTab('history');
              queryClient.invalidateQueries({ queryKey: ['social', 'publish-tasks'] });
            "
          >
            {{ t('social.compose.checkHistoryBtn') }}
          </UiButton>
          <UiButton variant="ghost" size="xs" :disabled="publishing" @click="startFreshPublishIntent">
            {{ t('social.compose.startFreshKeyBtn') }}
          </UiButton>
        </div>
      </div>

      <div class="min-h-0 flex-1 lg:grid lg:grid-cols-[minmax(0,1.35fr)_minmax(340px,0.95fr)]">
        <div class="min-w-0 space-y-5 px-5 py-5 sm:px-6" :inert="composeLocked">
          <section class="space-y-2">
            <h2 id="social-accounts-label" class="text-sm font-semibold">{{ t('social.compose.accountsTitle') }}</h2>
            <p v-if="accountsQuery.isError.value || capabilitiesQuery.isError.value"
              role="alert" class="flex flex-wrap items-center gap-2 text-sm text-cinnabar-ink">
              {{ t('social.compose.readFailed') }}
              <UiButton variant="outline" size="xs" @click="handleGlobalRefresh">{{ t('common.retry') }}</UiButton>
            </p>
            <p v-else-if="!accountsReady" role="status" class="rounded-xl border border-border-subtle bg-surface-subtle/40 p-4 text-xs text-ink-secondary">
              {{ t('social.accounts.loading') }}
            </p>
            <div v-else-if="!selectableAccounts.length" class="space-y-2 rounded-xl border border-border-subtle bg-surface-subtle/35 p-4 text-sm">
              <div class="flex items-center gap-2.5">
                <IridescentBadge variant="peach" icon="social" :size="32" />
                <div>
                  <p class="text-xs font-semibold text-ink-primary">{{ t(capabilitiesQuery.data.value?.publishing.enabled
                    ? 'social.compose.noAccountsTitle' : 'social.header.publishingDisabled') }}</p>
                  <p class="text-xs text-ink-secondary">{{ t(isAdmin ? 'social.compose.noAccountsAdmin' : 'social.compose.noAccountsDesc') }}</p>
                </div>
              </div>
              <UiButton v-if="isAdmin" variant="outline" size="xs" @click="switchTab('accounts')">
                {{ t('social.compose.goAccountsBtn') }}
              </UiButton>
            </div>
            <button v-else type="button" aria-haspopup="dialog" data-gs="social-account-trigger"
              aria-labelledby="social-accounts-label social-account-selection"
              :disabled="pickerDisabled" @click="accountPickerOpen = true"
              class="flex min-h-16 w-full cursor-pointer items-center gap-3 rounded-xl border border-border-subtle bg-surface px-4 py-3 text-left transition-colors hover:border-border-default hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring disabled:cursor-default disabled:opacity-60">
              <span id="social-account-selection" class="min-w-0 flex-1 space-y-2">
                <span v-if="!displayedAccounts.length" class="flex items-center gap-3">
                  <SlidersHorizontal class="size-5 shrink-0 text-ink-muted" />
                  <span>
                    <span class="block text-sm font-medium">{{ t('social.targets.choose') }}</span>
                    <span class="block text-xs text-ink-secondary">{{ t('social.targets.ready', { count: selectableAccounts.length }) }}</span>
                  </span>
                </span>
                <span v-for="account in displayedAccounts" :key="account.id" class="flex items-center gap-3">
                  <SocialPlatformIcon :provider="account.provider" :size="28" />
                  <span class="min-w-0 flex-1">
                    <span class="block break-words text-sm font-semibold">{{ account.displayName }}</span>
                    <span class="block break-words text-xs text-ink-secondary">
                      {{ account.provider === 'linkedin' ? t('social.targets.linkedinPage') : providerLabel(account.provider) }}
                      <template v-if="account.externalIdentifier"> · {{ account.externalIdentifier }}</template>
                    </span>
                  </span>
                  <UiBadge v-if="normalizeAccountStatus(account.riskStatus) && normalizeAccountStatus(account.riskStatus) !== 'normal'" tone="warning">
                    {{ t('social.compose.accountRiskTag') }}
                  </UiBadge>
                </span>
              </span>
              <ChevronDown class="size-4 shrink-0 text-ink-muted" />
            </button>
            <div v-if="invalidAccountIds.length && accountsReady" role="alert" class="space-y-1 text-xs text-cinnabar-ink">
              <p>{{ t('social.compose.invalidAccounts', { count: invalidAccountIds.length }) }}</p>
              <UiButton variant="outline" size="xs" @click="clearInvalidAccounts">{{ t('social.compose.removeInvalid') }}</UiButton>
            </div>
          </section>

          <section class="min-w-0 space-y-2">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <label class="text-sm font-semibold" for="social-compose-text">
                {{ t(hasActiveCustomText ? 'social.drafts.commonTextLabel' : 'social.compose.contentTitle') }}
              </label>
              <div v-if="loadedDraft || composeDirty" class="flex flex-wrap items-center gap-2 text-xs">
                <UiBadge v-if="loadedDraft" tone="info">
                  {{ t(draftMode === 'send' ? 'social.compose.loadedToSend' : 'social.compose.loadedFromDraft') }}
                  · {{ t('social.drafts.versionTag', { version: loadedDraft.resourceVersion }) }}
                </UiBadge>
                <UiButton variant="ghost" size="xs" @click="discardComposer">
                  <X class="size-3.5" /> {{ t('social.compose.clearContent') }}
                </UiButton>
              </div>
            </div>
            <textarea id="social-compose-text" v-model="composeText" dir="auto" rows="5"
              :placeholder="t('social.compose.textPlaceholder')"
              class="block min-h-36 w-full resize-y rounded-xl border border-border-subtle bg-surface px-4 py-3 text-[14.5px] leading-relaxed placeholder:text-ink-muted transition-colors hover:border-border-default focus-visible:border-brand-vivid focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring" />
            <div class="flex flex-wrap items-center justify-between gap-2">
              <UiButton size="xs" variant="outline" :disabled="differentTexts" @click="evidenceOpen = true">
                <GainIcon name="aiSpark" :size="13" class="text-brand-vivid" />
                {{ t('social.evidence.title') }}
              </UiButton>
              <span v-if="!platformCharChecks.length" class="gs-tabular text-xs text-ink-muted">
                {{ t('social.compose.charLimitSummary', { count: composeCodePointCount }) }}
              </span>
              <div v-else class="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span v-for="check in platformCharChecks" :key="check.provider"
                  class="gs-tabular inline-flex items-center gap-1.5 text-xs"
                  :class="check.over ? 'font-semibold text-cinnabar-ink' : 'text-ink-secondary'">
                  <SocialPlatformIcon :provider="check.provider" />
                  {{ t(check.over ? 'social.compose.charLimitOver' : 'social.compose.charLimitOk',
                    { provider: providerLabel(check.provider), current: check.current, max: check.max || '—' }) }}
                </span>
              </div>
            </div>
            <UiBadge v-if="currentEvidence" tone="success">{{ t('social.evidence.approved') }}</UiBadge>
            <p v-if="differentTexts" role="status" class="text-xs text-brass-ink">{{ t('social.copy.reviewHint') }}</p>
            <p v-else-if="reviewBeforeSaving" role="status" class="text-xs text-brass-ink">{{ t('social.evidence.saveReview') }}</p>
          </section>

          <section class="min-w-0 space-y-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h2 class="text-sm font-semibold">{{ t('social.compose.mediaTitle') }}</h2>
              <input ref="assetFileInputRef" type="file" accept="image/jpeg,image/png,image/webp,video/mp4"
                multiple class="hidden" @change="handleAssetFileChange" />
              <UiButton v-if="composeAssets.length" variant="outline" size="xs" :disabled="finishedCrop?.scope === 'shared'"
                :loading="uploadPhase !== 'idle'" data-gs="social-upload-asset-btn" @click="assetFileInputRef?.click()">
                <Upload class="size-3.5" />
                {{ uploadPhase === 'hashing' ? t('social.compose.hashingHint') : uploadPhase === 'uploading'
                  ? t('social.compose.uploadingHint') : t('social.compose.uploadBtn') }}
              </UiButton>
            </div>
            <button v-if="!composeAssets.length" type="button" data-gs="social-upload-asset-btn"
              :disabled="uploadPhase !== 'idle'" @click="assetFileInputRef?.click()"
              class="flex min-h-20 w-full cursor-pointer flex-wrap items-center justify-center gap-3 rounded-xl border border-dashed border-border-default bg-surface px-4 py-3.5 text-left text-sm transition-colors hover:border-brand-vivid/70 hover:bg-brand-tint/20 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring disabled:cursor-wait">
              <IridescentBadge variant="sky" :size="32">
                <ImagePlus class="size-4" />
              </IridescentBadge>
              <span>
                <span class="block text-xs font-semibold text-ink-primary">{{ uploadPhase === 'hashing' ? t('social.compose.hashingHint')
                  : uploadPhase === 'uploading' ? t('social.compose.uploadingHint') : t('social.compose.uploadBtn') }}</span>
                <span class="block text-[11px] text-ink-muted">{{ t('social.compose.supportedTypesHint') }}</span>
              </span>
            </button>
            <ul v-else class="grid grid-cols-[repeat(auto-fill,minmax(6rem,1fr))] gap-2">
              <li v-for="asset in composeAssets" :key="asset.assetId" class="min-w-0 space-y-1">
                <div class="relative flex aspect-[5/4] items-center justify-center overflow-hidden rounded-sm border border-border-subtle bg-shell"
                  :class="{ 'outline-2 outline-offset-1 outline-brand-vivid': singlePhotoTarget && sentAssetIds.has(asset.assetId) }">
                  <img v-if="asset.kind === 'image' && asset.previewUrl" :src="asset.previewUrl" :alt="asset.fileName"
                    loading="lazy" decoding="async" class="size-full object-cover" />
                  <button v-else-if="asset.kind === 'video' && asset.previewUrl" type="button"
                    class="flex size-full cursor-pointer flex-col items-center justify-center gap-1 text-xs hover:bg-surface-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring"
                    :aria-label="t('social.compose.previewVideoBtn') + ' · ' + asset.fileName" @click="openComposeVideoPreview(asset)">
                    <Film class="size-5" /> {{ formatDuration(asset.durationMs) || t('social.compose.previewVideoBtn') }}
                  </button>
                  <span v-else class="px-1 text-center text-xs text-cinnabar-ink">{{ t('social.preview.unavailable') }}</span>
                  <button v-if="singlePhotoTarget && asset.previewUrl && !asset.unavailable" type="button"
                    data-gs="social-choose-photo" :aria-pressed="sentAssetIds.has(asset.assetId)"
                    :aria-label="t('social.compose.choosePhoto', { provider: providerLabel(singlePhotoTarget), name: asset.fileName })"
                    class="absolute inset-0 cursor-pointer hover:bg-surface-active/20 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring"
                    @click="!sentAssetIds.has(asset.assetId) && selectPlatformMedia(singlePhotoTarget, [asset])">
                    <span v-if="sentAssetIds.has(asset.assetId)"
                      class="absolute top-1 left-1 flex size-5 items-center justify-center rounded-full bg-cta text-cta-ink">
                      <Check class="size-3.5" />
                    </span>
                  </button>
                  <UiButton variant="outline" size="xs" class="absolute top-1 right-1 size-7 p-0"
                    :aria-label="t('social.compose.removeAsset') + ' · ' + asset.fileName" :title="t('social.compose.removeAsset')"
                    :disabled="!!finishedCrop && loadedDraft?.assets.some(a => a.scope === 'shared' && a.assetId === asset.assetId)"
                    :loading="removingAssetId === asset.assetId" @click="handleRemoveComposeAsset(asset)">
                    <X v-if="removingAssetId !== asset.assetId" class="size-3.5" />
                  </UiButton>
                </div>
                <p class="truncate text-xs text-ink-secondary" :title="asset.fileName + ' · ' + formatBytes(asset.byteLength)">
                  {{ asset.fileName }}
                </p>
              </li>
            </ul>
            <div v-if="finishedCrop" class="gs-tray space-y-1 p-3 text-xs" data-gs="social-existing-crop">
              <p class="font-semibold">{{ t('social.copy.crop') }} · {{ finishedCrop.fileName || finishedCrop.assetId }}</p>
              <p>{{ t('social.copy.keepCrop') }}</p>
              <p v-if="cropSources.length">{{ t('social.copy.originalCount', { count: cropSources.length }) }}</p>
              <p v-if="finishedCrop.scope === 'shared' || cropSources.length > 1 || cropSources[0]?.unavailable"
                class="text-brass-ink">{{ t('social.media.ambiguous') }}</p>
              <p v-if="finishedCrop.unavailable" class="text-cinnabar-ink">{{ t('social.copy.cropMissing') }}</p>
            </div>
            <p v-if="invalidLinkedInMedia" class="text-xs text-cinnabar-ink">{{ t('social.compose.linkedinMedia') }}</p>
          </section>
          <details v-if="selectedProviders.length || Object.keys(customText).length"
            :key="evidencePanelKey" :open="hasPlatformEdits"
            class="space-y-3 text-xs">
            <summary class="cursor-pointer font-medium text-ink-secondary hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-focus-ring">
              {{ t('social.compose.platformEdits') }}
              <span v-if="hasPlatformEdits" class="text-brand-ink">
                · {{ t('social.compose.customized') }}
              </span>
            </summary>
            <SocialPlatformCopy v-model="customText" :common="composeText" :providers="selectedProviders" />
            <SocialMediaPlans v-if="mediaPlans.length" :plans="mediaPlans" :shared="composeAssets" @select="selectPlatformMedia"
              @edit="openMediaEditor" @preview="openComposeVideoPreview" />
          </details>
          <p v-if="unusedAssets.length" role="status" class="break-words text-xs text-brass-ink">
            {{ t('social.delivery.unused', { files: unusedAssets.map(asset => asset.fileName).join(', ') }) }}
          </p>
          <div
            v-if="firstSelectedTikTokAccountId"
            class="space-y-3.5"
            data-gs="social-tiktok-settings"
          >
            <div>
              <h3 class="text-sm font-semibold text-ink-primary">
                {{ t('social.compose.tiktokTitle') }}
              </h3>
              <p class="mt-0.5 text-xs text-ink-secondary">
                {{ t('social.compose.tiktokDesc') }}
              </p>
            </div>

            <p v-if="visibility.state === 'loading'" class="text-xs text-ink-muted">
              {{ t('social.compose.tiktokLoading') }}
            </p>

            <div v-else-if="visibility.state === 'blocked'" role="alert" class="space-y-2 text-sm text-cinnabar-ink">
              <p>{{ t('common.tiktokBlocked') }}</p>
              <UiButton variant="outline" size="xs" @click="tiktokSettingsQuery.refetch()">{{ t('common.retry') }}</UiButton>
            </div>
            <div v-else class="space-y-3">
              <div class="space-y-1.5">
                <label for="social-tiktok-audience" class="block text-xs font-medium text-ink-secondary">
                  {{ t('social.compose.tiktokPrivacy') }}
                </label>
                <UiSelect id="social-tiktok-audience"
                  v-model="tiktokPrivacyLevel"
                  :placeholder="t('social.compose.choosePrivacy')"
                  :options="tiktokPrivacyOptions"
                  class="w-full"
                />
              </div>

              <div class="flex flex-col gap-2 text-xs text-ink-primary">
                <label class="inline-flex cursor-pointer items-center gap-2">
                  <input
                    :disabled="tkSettings?.disableComment"
                    :checked="tkSettings?.disableComment || tiktokDisableComment"
                    @change="tiktokDisableComment = ($event.target as HTMLInputElement).checked"
                    type="checkbox"
                    class="size-3.5 rounded-xs border-border-default accent-brand-vivid"
                  />
                  <span>{{ t('social.compose.tiktokDisableComment') }}</span>
                </label>
                <label v-if="videoPost" class="inline-flex cursor-pointer items-center gap-2">
                  <input
                    :disabled="tkSettings?.disableDuet"
                    :checked="tkSettings?.disableDuet || tiktokDisableDuet"
                    @change="tiktokDisableDuet = ($event.target as HTMLInputElement).checked"
                    type="checkbox"
                    class="size-3.5 rounded-xs border-border-default accent-brand-vivid"
                  />
                  <span>{{ t('social.compose.tiktokDisableDuet') }}</span>
                </label>
                <label v-if="videoPost" class="inline-flex cursor-pointer items-center gap-2">
                  <input
                    :disabled="tkSettings?.disableStitch"
                    :checked="tkSettings?.disableStitch || tiktokDisableStitch"
                    @change="tiktokDisableStitch = ($event.target as HTMLInputElement).checked"
                    type="checkbox"
                    class="size-3.5 rounded-xs border-border-default accent-brand-vivid"
                  />
                  <span>{{ t('social.compose.tiktokDisableStitch') }}</span>
                </label>
                <label class="inline-flex cursor-pointer items-center gap-2">
                  <input v-model="tiktokBrandContent" type="checkbox" class="size-3.5 rounded-xs border-border-default accent-brand-vivid" />
                  <span>{{ t('social.compose.brandContent') }}</span>
                </label>
                <label class="inline-flex cursor-pointer items-center gap-2">
                  <input v-model="tiktokBrandOrganic" type="checkbox" class="size-3.5 rounded-xs border-border-default accent-brand-vivid" />
                  <span>{{ t('social.compose.brandOrganic') }}</span>
                </label>
                <label class="inline-flex cursor-pointer items-center gap-2">
                  <input v-model="tiktokAi" type="checkbox" class="size-3.5 rounded-xs border-border-default accent-brand-vivid" />
                  <span>{{ t('social.compose.aiLabel') }}</span>
                </label>
              </div>

              <p
                v-if="videoPost && tiktokSettingsQuery.data.value?.maxVideoPostDurationSec"
                class="gs-tabular text-[11px] text-ink-muted"
              >
                {{
                  t('social.compose.tiktokMaxDuration', {
                    seconds: tiktokSettingsQuery.data.value.maxVideoPostDurationSec,
                  })
                }}
              </p>
            </div>
          </div>
          <section v-if="selectedProviders.includes('instagram')" class="space-y-3">
            <h3 class="text-sm font-semibold">{{ t('social.compose.instagramTitle') }}</h3>
            <div class="flex flex-col gap-2 text-xs text-ink-primary">
                <label class="inline-flex cursor-pointer items-center gap-2">
                  <input v-model="instagramAi" type="checkbox" class="size-3.5 rounded-xs border-border-default accent-brand-vivid" />
                  <span>{{ t('social.compose.aiLabel') }}</span>
                </label>
                <label v-if="instagramReel" class="inline-flex cursor-pointer items-center gap-2">
                  <input v-model="shareToFeed" type="checkbox" class="size-3.5 rounded-xs border-border-default accent-brand-vivid" />
                  <span>{{ t('social.compose.shareToFeed') }}</span>
                </label>
            </div>
            <p class="text-xs text-ink-secondary">{{ t('common.instagramPaid') }}</p>
          </section>
          <SocialDistributionSettings v-model="distribution" :providers="selectedProviders" :text-only="xTextOnly" />
          <p v-if="deliveryProblem" role="alert" class="text-xs text-cinnabar-ink">{{ t(deliveryProblem) }}</p>
          <div class="space-y-3 border-t border-border-subtle pt-4">
            <UiButton
              v-if="formConflict && selectedProviders.every(provider => sharedForm(provider))"
              size="xs"
              variant="outline"
              @click="alignSharedForms"
            >
              {{ t('social.compose.alignForms') }}
            </UiButton>
            <p
              v-if="publishProblem && accountsReady && capabilitiesQuery.data.value?.publishing.enabled && !invalidAccountIds.length && !deliveryProblem && !invalidLinkedInMedia"
              :role="hasDraftText || hasMedia || staleDraft ? 'alert' : 'status'"
              class="text-xs leading-relaxed"
              :class="hasDraftText || hasMedia || staleDraft ? 'text-cinnabar-ink' : 'text-ink-secondary'"
            >
              {{ publishProblem }}
            </p>
            <p v-if="displayedAccounts.length" class="flex items-start gap-1.5 text-xs leading-relaxed text-ink-secondary">
              <Globe class="mt-0.5 size-3.5 shrink-0" />
              {{ displayedAccounts.length === 1
                ? t(displayedAccounts[0]?.provider === 'linkedin' ? 'social.compose.pageOnly' : 'social.compose.accountOnly')
                : t('social.compose.targetsOnly', { count: displayedAccounts.length }) }}
            </p>
            <div class="flex flex-wrap items-center gap-2.5">
              <UiButton
                variant="primary"
                size="sm"
                :loading="publishing"
                :disabled="!canSubmit || publishOutcomeUncertain"
                data-gs="social-submit-publish-btn"
                @click="openPublishConfirmation"
              >
                {{ publishing ? t('social.compose.publishing') : t('social.compose.publishBtn') }}
                <ArrowRight class="size-3.5" />
              </UiButton>
              <UiButton
                v-if="draftsAvailable"
                variant="outline"
                size="sm"
                :loading="savingCompose"
                :disabled="composeLocked || staleDraft || !!invalidAccountIds.length || reviewBeforeSaving || !!deliveryProblem || (!hasDraftText && !hasMedia && !selectedAccountIds.length)"
                data-gs="social-save-draft-btn"
                @click="saveComposeDraft"
              >
                <FileEdit class="size-3.5" />
                {{ savingCompose ? t('social.compose.savingDraft') : t(saveAsCopy ? 'social.compose.saveCopy' : 'social.compose.saveDraftBtn') }}
              </UiButton>
              <span v-if="composeDirty" class="text-xs text-ink-muted">{{ t('social.compose.local') }}</span>
            </div>
          </div>

          <FloatingCommandDock
            v-if="composeDirty || selectedAccountIds.length > 0 || loadedDraft"
            :actions="composeDockActions"
            :label="t('social.rail.dockLabel')"
          />
        </div>

        <!-- Right Preview & Honest Channel Readiness Rail -->
        <div class="gs-split-inspector space-y-5 px-5 py-5 sm:px-6">
          <SocialPostPreview
            :accounts="displayedAccounts"
            :plans="mediaPlans"
            :shared="composeAssets"
            :text="normalizedCopy(composeText)"
            :audience="tiktokPrivacyOptions.find(option => option.value === tiktokPrivacyLevel)?.label"
            @preview="openComposeVideoPreview"
          />

          <section class="rounded-xl border border-border-subtle bg-surface p-4 space-y-3">
            <div class="flex items-start justify-between gap-2">
              <div class="flex min-w-0 items-center gap-2.5">
                <IridescentBadge :variant="channelReadiness.badgeVariant" icon="globe" :size="32" />
                <div class="min-w-0">
                  <h3 class="text-xs font-semibold text-ink-primary">
                    {{ t('social.rail.channelReadyTitle') }}
                  </h3>
                  <p v-if="channelReadiness.desc" class="mt-0.5 text-[11px] leading-relaxed text-ink-muted">
                    {{ channelReadiness.desc }}
                  </p>
                </div>
              </div>
              <UiBadge :tone="channelReadiness.tone" dot>
                {{ channelReadiness.title }}
              </UiBadge>
            </div>

            <div v-if="channelReadiness.state === 'error'" class="flex items-center gap-2">
              <UiButton variant="outline" size="xs" @click="handleGlobalRefresh">
                {{ t('common.retry') }}
              </UiButton>
            </div>
            <div v-else-if="channelReadiness.state === 'no_accounts' && isAdmin" class="flex items-center gap-2">
              <UiButton variant="outline" size="xs" @click="switchTab('accounts')">
                {{ t('social.compose.goAccountsBtn') }}
              </UiButton>
            </div>

            <div v-if="connectableProviders.length && channelReadiness.state !== 'disabled' && channelReadiness.state !== 'error'" class="flex flex-wrap gap-1.5">
              <span
                v-for="provider in connectableProviders"
                :key="provider"
                class="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface-subtle/50 px-2 py-1 text-[11px] font-medium text-ink-primary"
              >
                <SocialPlatformIcon :provider="provider" :size="14" />
                {{ providerLabel(provider) }}
              </span>
            </div>
          </section>
        </div>
      </div>

      <SocialAccountPicker
        v-model:open="accountPickerOpen"
        :accounts="selectableAccounts"
        :capabilities="capabilityByProvider"
        :selected="selectedAccountIds"
        :disabled="pickerDisabled"
        @apply="applyAccounts"
      />
    </div>

    <!-- ================================================================ -->
    <!-- 子页签 2：草稿箱（drafts）                                        -->
    <!-- ================================================================ -->
    <p v-else-if="activeTab === 'drafts' && !draftsAvailable" role="status" class="px-5 py-8 text-sm text-ink-secondary">
      {{ t('social.drafts.unavailable') }}
    </p>
    <div v-else-if="activeTab === 'drafts'" class="flex min-h-0 flex-1 flex-col" data-gs="social-drafts-panel">
      <!-- 44px Filter Bar -->
      <div class="flex min-h-[44px] flex-wrap items-center justify-between gap-2.5 border-b border-border-subtle bg-canvas px-5 py-1.5">
        <div class="relative w-full sm:max-w-xs">
          <UiInput
            v-model="draftSearch"
            :aria-label="t('social.drafts.searchPlaceholder')"
            :placeholder="t('social.drafts.searchPlaceholder')"
            class="h-8 rounded-lg border-border-subtle bg-surface-subtle/55 pl-8 text-xs focus-visible:bg-surface"
          />
          <Search
            class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-muted"
          />
        </div>

        <div class="flex flex-wrap items-center gap-1.5">
          <UiButton
            :variant="draftMineOnly ? 'secondary' : 'ghost'"
            size="xs"
            @click="draftMineOnly = !draftMineOnly"
          >
            {{ draftMineOnly ? t('social.drafts.mineOnly') : t('social.drafts.allTeam') }}
          </UiButton>

          <UiButton
            v-for="pf in (['all', ...ALL_PROVIDERS] as const)"
            :key="pf"
            :variant="draftProviderFilter === pf ? 'secondary' : 'ghost'"
            size="xs"
            @click="draftProviderFilter = pf"
          >
            <SocialPlatformIcon v-if="pf !== 'all'" :provider="pf" :size="14" />
            {{ pf === 'all' ? t('social.providers.all') : providerLabel(pf) }}
          </UiButton>

          <UiBadge v-if="draftsListQuery.isSuccess.value" tone="neutral">
            {{ t('social.drafts.totalBadge', { total: draftsListQuery.data.value?.total ?? allDrafts.length }) }}
          </UiBadge>
        </div>
      </div>

      <div class="mx-auto w-full max-w-[1160px] flex-1 space-y-4 px-5 py-6 sm:px-8">
        <div>
          <h2 class="font-display text-lg font-semibold text-ink-primary">
            {{ t('social.drafts.title') }}
          </h2>
          <p class="mt-0.5 text-xs text-ink-secondary">
            {{ t('social.drafts.subtitle') }}
          </p>
        </div>

        <p v-if="draftsListQuery.isError.value" role="alert" class="flex flex-wrap items-center gap-2 text-sm text-cinnabar-ink">
          {{ t('social.compose.readFailed') }}
          <UiButton variant="outline" size="xs" @click="draftsListQuery.refetch()">{{ t('common.retry') }}</UiButton>
        </p>
        <p v-else-if="draftsListQuery.isLoading.value" class="py-12 text-center text-xs text-ink-muted">
          {{ t('social.drafts.loading') }}
        </p>

        <div
          v-else-if="allDrafts.length === 0"
          class="mx-auto flex max-w-md flex-col items-center justify-center gap-3 py-14 text-center"
        >
          <VisualPrismArt variant="plane" class="h-32 w-32" />
          <p class="font-display text-base font-semibold text-ink-primary">
            {{ t('social.drafts.emptyTitle') }}
          </p>
          <p class="text-xs leading-relaxed text-ink-secondary">
            {{ t('social.drafts.emptyDesc') }}
          </p>
          <UiButton variant="primary" size="sm" class="mt-1" @click="openCreateDraftDrawer">
            <Plus class="size-3.5" />
            {{ t('social.drafts.emptyCreateBtn') }}
          </UiButton>
        </div>

        <div v-else class="space-y-3">
          <article
            v-for="{ draft, excerpt, updated, custom, cropped, videoCount } in draftRows"
            :key="draft.draftId"
            class="flex flex-col justify-between gap-3.5 rounded-xl border border-border-subtle bg-surface p-4 transition-colors hover:border-border-default lg:grid lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center"
          >
            <div class="space-y-2.5">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-1.5">
                  <UiBadge tone="neutral" dot>{{ t('social.tabs.drafts') }}</UiBadge>
                  <template v-if="draft.providers.length > 0">
                    <span
                      v-for="p in draft.providers"
                      :key="p"
                      class="inline-flex items-center gap-1 rounded-md border border-border-subtle bg-surface-subtle/60 px-2 py-0.5 text-[11px] font-medium text-ink-primary"
                    >
                      <SocialPlatformIcon :provider="p" :size="13" />
                      {{ providerLabel(p) }}
                    </span>
                  </template>
                  <span v-else class="text-xs text-ink-muted">
                    {{ t('social.drafts.providersEmpty') }}
                  </span>
                </div>
                <span class="gs-tabular text-[11px] text-ink-muted">
                  {{ t('social.drafts.updatedAt', { time: updated }) }}
                </span>
              </div>

              <p class="line-clamp-3 text-sm leading-relaxed text-ink-primary">
                {{ excerpt || '—' }}
              </p>

              <!-- 轻量素材汇总（列表卡片仅展示元信息，绝不自动拉流） -->
              <div class="flex flex-wrap items-center gap-2 text-[11px] text-ink-secondary">
                <UiBadge v-if="custom" tone="info">{{ t('social.copy.custom') }}</UiBadge>
                <UiBadge v-if="cropped" tone="info">{{ t('social.copy.crop') }}</UiBadge>
                <UiBadge v-if="draft.assets.length > 0" tone="neutral">
                  {{ t('social.drafts.assetsCount', { count: draft.assets.length }) }}
                </UiBadge>
                <UiBadge v-if="videoCount" tone="warning">
                  <Film class="size-3" />
                  {{ t('social.drafts.videoAssetsCount', { count: videoCount }) }}
                </UiBadge>
                <span v-if="draft.updatedByName" class="text-ink-muted">
                  {{ t('social.drafts.updatedBy', { name: draft.updatedByName }) }}
                </span>
              </div>
            </div>

            <div class="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle pt-3 lg:border-0 lg:pt-0">
              <UiButton variant="secondary" size="xs" :disabled="composeLocked" @click="loadDraftIntoCompose(draft)">
                <Send class="size-3" />
                {{ t('social.drafts.loadToComposeBtn') }}
              </UiButton>
              <UiButton
                v-if="mayEditDraft(draft)"
                variant="outline"
                size="xs"
                :disabled="composeLocked"
                @click="openEditDraftDrawer(draft)"
              >
                <FileEdit class="size-3" />
                {{ t('social.drafts.editBtn') }}
              </UiButton>
              <UiButton
                v-if="mayEditDraft(draft)"
                variant="ghost"
                size="xs"
                class="text-cinnabar-ink"
                :disabled="composeLocked"
                @click="pendingDeleteDraft = draft"
              >
                <Trash2 class="size-3" />
                {{ t('social.drafts.deleteBtn') }}
              </UiButton>
            </div>
          </article>
        </div>

        <div v-if="nextDraftsCursor && !draftsListQuery.isError.value" class="flex justify-center pt-2">
          <UiButton variant="outline" size="sm" :loading="loadingMoreDrafts" @click="loadMoreDrafts">
            {{ t('social.drafts.loadMore') }}
          </UiButton>
        </div>
      </div>
    </div>

    <!-- ================================================================ -->
    <!-- 子页签 3：内容排期与记录（history）                               -->
    <!-- ================================================================ -->
    <section v-else-if="activeTab === 'history' && batchRequested" class="mx-auto w-full max-w-[1100px] space-y-4 px-5 py-6 sm:px-8" data-gs="social-batch-detail">
      <div class="flex flex-wrap items-center gap-3">
        <h2 class="font-display text-lg font-semibold">{{ t('social.history.batch') }}</h2>
        <UiButton size="xs" variant="outline" @click="switchTab('history')">{{ t('social.history.backToList') }}</UiButton>
        <UiButton v-if="batchId" size="xs" variant="outline" :loading="batchQuery.isFetching.value" @click="batchQuery.refetch()">
          {{ t('social.common.refresh') }}
        </UiButton>
      </div>
      <p v-if="batchId" class="break-all font-mono text-xs text-ink-muted">{{ batchId }}</p>
      <p v-if="!batchId || batchQuery.isError.value" role="alert" class="text-sm text-cinnabar-ink">
        {{ t('social.history.batchFailed') }}
      </p>
      <p v-else-if="!batchDetail" role="status" class="text-sm text-ink-secondary">{{ t('social.history.loading') }}</p>
      <template v-else>
        <div class="flex flex-wrap items-center gap-2 rounded-xl border border-border-subtle bg-surface p-4 text-sm">
          <UiBadge :tone="taskStatusBadge(batchDetail.status).tone" dot>{{ taskStatusBadge(batchDetail.status).label }}</UiBadge>
          <span>{{ batchDetail.actorName || '—' }} · {{ formatDateTime(batchDetail.createdAt) }}</span>
          <span class="text-ink-secondary">{{ t('social.history.batchTotals', { total: batchDetail.summary.total, succeeded: batchDetail.summary.succeeded,
            unknown: batchDetail.summary.result_unknown }) }}</span>
        </div>
        <ul class="divide-y divide-border-subtle rounded-xl border border-border-subtle bg-surface">
          <li v-for="task in batchDetail.tasks" :key="task.taskId" class="flex flex-wrap items-center gap-3 px-4 py-3.5 text-sm">
            <SocialPlatformIcon :provider="task.provider" />
            <span class="break-all font-medium">{{ providerLabel(task.provider) }} · {{ accountsMap.get(task.channelAccountId)?.displayName || task.channelAccountId }}</span>
            <UiBadge :tone="taskStatusBadge(task.status).tone" dot>{{ taskStatusBadge(task.status).label }}</UiBadge>
            <UiBadge v-if="task.deleteState" tone="warning">{{ deleteStateLabel(task.deleteState) }}</UiBadge>
            <a v-if="task.resultUrl && safeExternalHref(task.resultUrl)" :href="safeExternalHref(task.resultUrl)"
              target="_blank" rel="noopener noreferrer" class="text-brand-primary underline">{{ t('social.history.openPublicUrl') }}</a>
            <span class="break-all font-mono text-xs text-ink-muted">{{ t('social.history.taskId', { id: task.taskId }) }}</span>
          </li>
        </ul>
      </template>
    </section>

    <p v-else-if="activeTab === 'history' && !historyAvailable" role="status" class="px-5 py-8 text-sm text-ink-secondary">
      {{ t('social.history.unavailable') }}
    </p>

    <div v-else-if="activeTab === 'history'" class="flex min-h-0 flex-1 flex-col" data-gs="social-history-panel">
      <!-- 44px Filter & Presence Check Bar -->
      <div class="flex min-h-[44px] flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-canvas px-5 py-1.5">
        <div class="flex flex-wrap items-center gap-1.5">
          <UiButton
            v-for="v in (['all', 'attention', 'progress', 'finished'] as const)"
            :key="v"
            :variant="!deletedOnly && historyView === v ? 'secondary' : 'ghost'"
            size="xs"
            @click="historyView = v; deletedOnly = false"
          >
            {{
              v === 'all'
                ? t('social.history.viewAll')
                : v === 'attention'
                  ? t('social.history.viewAttention')
                  : v === 'progress'
                    ? t('social.history.viewProgress')
                    : t('social.history.viewFinished')
            }}
            <span v-if="historyCounts[v] !== undefined" class="gs-tabular opacity-75">
              ({{ historyCounts[v] }})
            </span>
          </UiButton>
          <UiButton size="xs" :variant="deletedOnly ? 'secondary' : 'ghost'" @click="deletedOnly = !deletedOnly">
            {{ t('common.deletedPosts') }}
          </UiButton>
        </div>

        <div class="flex flex-wrap items-center gap-1.5">
          <UiButton
            :variant="historyMineOnly ? 'secondary' : 'ghost'"
            size="xs"
            @click="historyMineOnly = !historyMineOnly"
          >
            {{ historyMineOnly ? t('social.history.mineOnly') : t('social.history.allTeam') }}
          </UiButton>

          <UiButton
            v-for="pf in (['all', ...ALL_PROVIDERS] as const)"
            :key="pf"
            :variant="historyProviderFilter === pf ? 'secondary' : 'ghost'"
            size="xs"
            @click="historyProviderFilter = pf"
          >
            <SocialPlatformIcon v-if="pf !== 'all'" :provider="pf" :size="14" />
            {{ pf === 'all' ? t('social.providers.all') : providerLabel(pf) }}
          </UiButton>

          <UiButton
            variant="outline"
            size="xs"
            :loading="checkPresenceMutation.isPending.value"
            :disabled="!publishTasksQuery.isSuccess.value || !allTasks.length"
            data-gs="social-check-presence-btn"
            @click="checkPresenceMutation.mutate()"
          >
            <CheckCircle2 class="size-3.5" />
            {{
              checkPresenceMutation.isPending.value
                ? t('social.history.checkingPresence')
                : t('social.history.checkPresenceBtn')
            }}
          </UiButton>
        </div>
      </div>

      <!-- Airy Split Workspace: Weekly Schedule & Timeline + Buyer Engagement & Accounts Rail -->
      <div class="min-h-0 flex-1 lg:grid lg:grid-cols-[minmax(0,1.45fr)_minmax(320px,0.9fr)]">
        <!-- Left Column: Weekly Calendar + Chronological Timeline -->
        <div class="min-w-0 space-y-5 px-5 py-5 sm:px-6">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 class="font-display text-xl font-semibold tracking-[-0.025em] text-ink-primary">
                {{ t('social.schedule.weekTitle') }}
              </h2>
              <p class="gs-tabular mt-0.5 text-xs text-ink-muted">
                {{ t('social.schedule.summaryLine', {
                  total: historyCounts.all ?? allTasks.length,
                  attention: historyCounts.attention ?? 0,
                }) }}
              </p>
            </div>

            <div class="flex flex-wrap items-center gap-1.5">
              <div class="inline-flex items-center rounded-lg border border-border-subtle bg-surface p-0.5">
                <UiButton
                  variant="ghost"
                  size="xs"
                  class="size-7 px-0"
                  :aria-label="t('social.schedule.prevWeek')"
                  @click="weekOffset -= 1"
                >
                  <GainIcon name="chevronLeft" :size="14" />
                </UiButton>
                <span class="gs-tabular px-2.5 text-xs font-medium text-ink-primary">
                  {{ weekRangeLabel }}
                </span>
                <UiButton
                  variant="ghost"
                  size="xs"
                  class="size-7 px-0"
                  :aria-label="t('social.schedule.nextWeek')"
                  @click="weekOffset += 1"
                >
                  <GainIcon name="chevronRight" :size="14" />
                </UiButton>
              </div>
              <UiButton variant="outline" size="xs" @click="weekOffset = 0; selectedDayKey = null">
                {{ t('social.schedule.thisWeek') }}
              </UiButton>
              <UiButton v-if="selectedDayKey" variant="secondary" size="xs" @click="selectedDayKey = null">
                {{ t('social.schedule.allDates') }}
              </UiButton>
            </div>
          </div>

          <!-- Weekly 7-day Strip -->
          <div class="grid grid-cols-7 overflow-hidden rounded-xl border border-border-subtle bg-surface">
            <button
              v-for="day in weekDays"
              :key="day.key"
              type="button"
              :aria-pressed="selectedDayKey === day.key"
              class="flex min-h-[72px] cursor-pointer flex-col justify-between border-r border-border-subtle p-2.5 text-left transition-colors last:border-r-0 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring"
              :class="[
                selectedDayKey === day.key
                  ? 'bg-[var(--gs-bg-row-selected)]'
                  : day.isToday
                    ? 'bg-brand-tint/45 hover:bg-brand-tint/70'
                    : 'bg-surface hover:bg-surface-hover',
              ]"
              @click="toggleDayFilter(day.key)"
            >
              <span class="text-[11px] font-medium text-ink-muted">{{ day.weekdayLabel }}</span>
              <div class="flex items-end justify-between gap-1">
                <span
                  class="gs-tabular font-display text-lg font-semibold leading-none"
                  :class="day.isToday || selectedDayKey === day.key ? 'text-brand-primary' : 'text-ink-primary'"
                >
                  {{ day.dayNum }}
                </span>
                <span v-if="day.dots.length" class="flex items-center gap-1">
                  <span
                    v-for="(tone, idx) in day.dots"
                    :key="idx"
                    class="gs-dot"
                    :class="
                      tone === 'success'
                        ? 'gs-dot-pine'
                        : tone === 'warning'
                          ? 'gs-dot-brass'
                          : tone === 'danger'
                            ? 'gs-dot-cinnabar'
                            : 'gs-dot-brand'
                    "
                  />
                </span>
              </div>
            </button>
          </div>

          <!-- Loaded-records honesty note for weekly activity strip -->
          <div class="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-muted">
            <span class="gs-tabular">
              {{ t(hasMoreTasks ? 'social.schedule.loadedMoreHint' : 'social.schedule.loadedOnlyHint', { count: allTasks.length }) }}
            </span>
            <span v-if="selectedDayKey" class="flex items-center gap-2 text-xs text-ink-secondary">
              <span>{{ t('social.schedule.dayFilterActive', { date: selectedDayKey, count: displayedHistoryRows.length }) }}</span>
              <button type="button" class="cursor-pointer font-medium text-brand-primary hover:underline" @click="selectedDayKey = null">
                {{ t('social.schedule.allDates') }}
              </button>
            </span>
          </div>

          <p v-if="publishTasksQuery.isError.value" role="alert" class="flex flex-wrap items-center gap-2 text-sm text-cinnabar-ink">
            {{ t('social.compose.readFailed') }}
            <UiButton variant="outline" size="xs" @click="publishTasksQuery.refetch()">{{ t('common.retry') }}</UiButton>
          </p>
          <p v-else-if="publishTasksQuery.isLoading.value" class="py-12 text-center text-xs text-ink-muted">
            {{ t('social.history.loading') }}
          </p>

          <div
            v-else-if="allTasks.length === 0"
            class="mx-auto flex max-w-md flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border-default bg-surface-subtle/30 px-6 py-14 text-center"
          >
            <VisualPrismArt variant="plane" class="h-28 w-28" />
            <p class="font-display text-base font-semibold text-ink-primary">
              {{ t('social.history.emptyTitle') }}
            </p>
            <p class="text-xs leading-relaxed text-ink-secondary">
              {{ t('social.history.emptyDesc') }}
            </p>
            <UiButton variant="primary" size="sm" class="mt-1" @click="switchTab('compose')">
              <Plus class="size-3.5" />
              {{ t('social.history.emptyGoComposeBtn') }}
            </UiButton>
          </div>

          <div
            v-else-if="displayedHistoryRows.length === 0"
            class="mx-auto flex max-w-md flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-border-default bg-surface-subtle/30 px-6 py-10 text-center"
          >
            <p class="text-sm font-semibold text-ink-primary">
              {{ t(hasMoreTasks ? 'social.schedule.emptyDayMoreTitle' : 'social.schedule.emptyDayTitle') }}
            </p>
            <p class="text-xs leading-relaxed text-ink-secondary">
              {{ t(hasMoreTasks ? 'social.schedule.emptyDayMoreDesc' : 'social.schedule.emptyDayDesc') }}
            </p>
            <div class="mt-1 flex flex-wrap justify-center gap-2">
              <UiButton
                v-if="hasMoreTasks"
                variant="primary"
                size="xs"
                :loading="loadingMoreTasks"
                @click="loadMoreTasks"
              >
                {{ t('social.history.loadMore') }}
              </UiButton>
              <UiButton variant="outline" size="xs" @click="selectedDayKey = null">
                {{ t('social.schedule.allDates') }}
              </UiButton>
            </div>
          </div>

          <!-- Chronological Post Timeline -->
          <div v-else class="space-y-3.5">
            <div
              v-for="{ task, account, badge, deleted, metrics, updated, publicUrl, weekdayShort, dayNumber } in displayedHistoryRows"
              :key="task.taskId"
              class="grid grid-cols-1 gap-2 sm:grid-cols-[3.25rem_minmax(0,1fr)] sm:gap-4"
            >
              <!-- Left Date Gutter -->
              <div class="hidden flex-col items-center pt-3 sm:flex">
                <span class="text-[11px] font-medium text-ink-muted">{{ weekdayShort }}</span>
                <span class="gs-tabular font-display text-base font-semibold text-ink-primary">{{ dayNumber }}</span>
                <span aria-hidden="true" class="mt-2 h-full w-px bg-border-subtle" />
              </div>

              <!-- Crisp Gallery-White Post Card -->
              <article
                class="cursor-pointer rounded-xl border p-4 space-y-3 transition-colors"
                :class="
                  selectedHistoryRow?.task.taskId === task.taskId
                    ? 'border-brand-border bg-brand-tint/20 shadow-warm-sm'
                    : 'border-border-subtle bg-surface hover:border-border-default'
                "
                @click="selectedHistoryTaskId = task.taskId"
              >
                <div class="flex flex-wrap items-start justify-between gap-2">
                  <div class="min-w-0 space-y-1.5">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="inline-flex items-center gap-1.5 text-xs font-semibold text-ink-primary">
                        <SocialPlatformIcon :provider="String(task.provider)" :size="16" />
                        {{ providerLabel(String(task.provider)) }}
                      </span>
                      <span class="truncate text-xs text-ink-secondary">{{ account }}</span>
                      <UiBadge v-if="task.contentType" tone="neutral">
                        <Film v-if="task.contentType === 'video'" class="size-3" />
                        {{
                          task.contentType === 'video'
                            ? t('social.history.contentTypeVideo')
                            : task.contentType === 'photos'
                              ? t('social.history.contentTypePhotos')
                              : t('social.history.contentTypeText')
                        }}
                      </UiBadge>
                    </div>

                    <p v-if="task.textPreview" class="line-clamp-3 text-sm leading-relaxed text-ink-primary">
                      {{ task.textPreview }}
                    </p>

                    <p
                      v-if="task.contentType === 'video'"
                      class="inline-flex items-center gap-1.5 text-[11px] text-ink-muted"
                    >
                      <Film class="size-3 text-brand-vivid" />
                      {{ t('social.history.videoSafePlaceholder') }}
                    </p>

                    <p
                      v-if="task.errorMessage || task.errorCode"
                      class="text-xs font-medium text-cinnabar-ink"
                    >
                      {{ task.errorMessage || task.errorCode }}
                    </p>
                  </div>

                  <div class="flex shrink-0 flex-col items-end gap-1">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <UiBadge :tone="badge.tone" dot>{{ badge.label }}</UiBadge>
                      <UiBadge v-if="deleted" tone="warning">{{ deleteStateLabel(deleted) }}</UiBadge>
                    </div>
                    <span class="gs-tabular text-[11px] text-ink-muted">{{ updated }}</span>
                  </div>
                </div>

                <!-- Real Metrics Strip -->
                <div v-if="metrics" class="flex flex-wrap items-center gap-3 text-xs text-ink-secondary">
                  <span v-if="typeof metrics.viewsCount === 'number'" class="gs-tabular inline-flex items-center gap-1">
                    <GainIcon name="eye" :size="13" class="text-ink-muted" />
                    {{ t('social.history.metricsViews', { count: metrics.viewsCount }) }}
                  </span>
                  <span v-if="typeof metrics.likesCount === 'number'" class="gs-tabular inline-flex items-center gap-1">
                    {{ t('social.history.metricsLikes', { count: metrics.likesCount }) }}
                  </span>
                  <span v-if="typeof metrics.commentsCount === 'number'" class="gs-tabular inline-flex items-center gap-1">
                    <GainIcon name="messageSquare" :size="13" class="text-ink-muted" />
                    {{ t('social.history.metricsComments', { count: metrics.commentsCount }) }}
                  </span>
                  <span v-if="typeof metrics.sharesCount === 'number'" class="gs-tabular inline-flex items-center gap-1">
                    {{ t('social.history.metricsShares', { count: metrics.sharesCount }) }}
                  </span>
                </div>

                <!-- Single-Task Actions -->
                <div class="flex flex-wrap items-center gap-1.5 border-t border-border-subtle pt-2.5" @click.stop>
                  <UiButton
                    v-if="supportsAnalytics(task)"
                    variant="secondary"
                    size="xs"
                    data-gs="social-open-engagement"
                    @click="openTaskCommentsDrawer(task)"
                  >
                    <BarChart3 class="size-3.5" />
                    {{ t(task.provider === 'tiktok' || !availablePost(task) ? 'social.history.openAnalytics' : 'social.history.openDetailsBtn') }}
                  </UiButton>

                  <a
                    v-if="publicUrl && safeExternalHref(publicUrl)"
                    :href="safeExternalHref(publicUrl)"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="inline-flex h-7 items-center gap-1 rounded-sm border border-border-default bg-surface px-2.5 text-xs font-medium text-ink-primary transition-colors hover:bg-surface-hover"
                  >
                    <ExternalLink class="size-3" />
                    {{ t('social.history.openPublicUrl') }}
                  </a>

                  <UiButton v-if="task.batchId" variant="ghost" size="xs" @click="showBatch(task.batchId)">
                    {{ t('social.history.batch') }}
                  </UiButton>

                  <UiButton
                    v-if="canManage(task)"
                    variant="ghost"
                    size="xs"
                    :loading="actingTaskKey === `${task.taskId}:reconcile`"
                    @click="runSingleTaskAction(task, 'reconcile')"
                  >
                    <RefreshCw class="size-3" />
                    {{ t('social.history.reconcileBtn') }}
                  </UiButton>

                  <UiButton
                    v-if="canManage(task) && canWithdrawTask(task)"
                    variant="ghost"
                    size="xs"
                    :loading="actingTaskKey === `${task.taskId}:withdraw`"
                    @click="runSingleTaskAction(task, 'withdraw')"
                  >
                    <RotateCcw class="size-3" />
                    {{ t('social.history.withdrawBtn') }}
                  </UiButton>

                  <SocialHistoryPane
                    :task="task"
                    :can-manage="canManage(task)"
                    :deleted="deletedOnly"
                    :busy="!!actingTaskKey"
                    @delete="pendingDeletePostTask = task"
                    @undo="runSingleTaskAction(task, 'manualDelete')"
                  />
                </div>
              </article>
            </div>
          </div>

          <!-- Subtle Attention Footer Hint -->
          <div
            v-if="(historyCounts.attention ?? 0) > 0 && historyView !== 'attention'"
            class="flex flex-wrap items-center gap-2 pt-1 text-xs text-ink-secondary"
          >
            <GainIcon name="clock" :size="14" class="text-brass-metal" />
            <span>{{ t('social.schedule.attentionBanner', { count: historyCounts.attention }) }}</span>
            <button
              type="button"
              class="inline-flex cursor-pointer items-center gap-1 font-medium text-brand-primary hover:underline"
              @click="historyView = 'attention'; deletedOnly = false"
            >
              {{ t('social.schedule.viewAttention') }}
              <ArrowRight class="size-3" />
            </button>
          </div>

          <div v-if="nextTasksCursor && !publishTasksQuery.isError.value" class="flex justify-center pt-2">
            <UiButton variant="outline" size="sm" :loading="loadingMoreTasks" @click="loadMoreTasks">
              {{ t('social.history.loadMore') }}
            </UiButton>
          </div>
        </div>

        <!-- Right Rail: Buyer Engagement & Connected Overseas Accounts -->
        <aside class="gs-split-inspector min-w-0 px-5 py-5 sm:px-6">
          <div class="space-y-5">
            <div>
              <h2 class="font-display text-base font-semibold text-ink-primary">
                {{ t('social.rail.engagementTitle') }}
              </h2>
              <p class="mt-0.5 text-xs text-ink-muted">
                {{ t('social.rail.engagementSubtitle') }}
              </p>
            </div>

            <!-- Selected Post Engagement Card -->
            <section v-if="selectedHistoryRow" class="rounded-xl border border-border-subtle bg-surface p-4 space-y-3.5 shadow-warm-sm">
              <div class="flex items-start gap-3">
                <IridescentBadge variant="lavender" icon="messageSquare" :size="32" />
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center justify-between gap-1.5">
                    <span class="text-[11px] font-medium text-ink-muted">{{ t('social.rail.selectedPostLabel') }}</span>
                    <UiBadge :tone="selectedHistoryRow.badge.tone" dot>{{ selectedHistoryRow.badge.label }}</UiBadge>
                  </div>
                  <p class="mt-1 flex items-center gap-1.5 text-xs font-semibold text-ink-primary">
                    <SocialPlatformIcon :provider="String(selectedHistoryRow.task.provider)" :size="14" />
                    <span class="truncate">{{ selectedHistoryRow.account }}</span>
                  </p>
                </div>
              </div>

              <p
                v-if="selectedHistoryRow.task.textPreview"
                class="line-clamp-3 rounded-lg bg-surface-subtle/60 px-3 py-2 text-xs leading-relaxed text-ink-secondary"
              >
                {{ selectedHistoryRow.task.textPreview }}
              </p>

              <dl v-if="selectedHistoryRow.metrics" class="grid grid-cols-2 gap-2 text-xs">
                <div v-if="typeof selectedHistoryRow.metrics.viewsCount === 'number'" class="rounded-lg border border-border-subtle px-2.5 py-2">
                  <dt class="text-[11px] text-ink-muted">{{ t('social.commentsDrawer.metricViews') }}</dt>
                  <dd class="gs-tabular mt-0.5 font-display text-sm font-semibold text-ink-primary">{{ selectedHistoryRow.metrics.viewsCount }}</dd>
                </div>
                <div v-if="typeof selectedHistoryRow.metrics.likesCount === 'number'" class="rounded-lg border border-border-subtle px-2.5 py-2">
                  <dt class="text-[11px] text-ink-muted">{{ t('social.commentsDrawer.metricLikes') }}</dt>
                  <dd class="gs-tabular mt-0.5 font-display text-sm font-semibold text-ink-primary">{{ selectedHistoryRow.metrics.likesCount }}</dd>
                </div>
                <div v-if="typeof selectedHistoryRow.metrics.commentsCount === 'number'" class="rounded-lg border border-border-subtle px-2.5 py-2">
                  <dt class="text-[11px] text-ink-muted">{{ t('social.commentsDrawer.metricComments') }}</dt>
                  <dd class="gs-tabular mt-0.5 font-display text-sm font-semibold text-ink-primary">{{ selectedHistoryRow.metrics.commentsCount }}</dd>
                </div>
                <div v-if="typeof selectedHistoryRow.metrics.sharesCount === 'number'" class="rounded-lg border border-border-subtle px-2.5 py-2">
                  <dt class="text-[11px] text-ink-muted">{{ t('social.commentsDrawer.metricShares') }}</dt>
                  <dd class="gs-tabular mt-0.5 font-display text-sm font-semibold text-ink-primary">{{ selectedHistoryRow.metrics.sharesCount }}</dd>
                </div>
              </dl>
            </section>

            <section v-else class="rounded-xl border border-dashed border-border-default bg-surface-subtle/30 p-4 space-y-2">
              <div class="flex items-center gap-2.5">
                <IridescentBadge variant="sky" icon="messageSquare" :size="32" />
                <p class="text-xs font-semibold text-ink-primary">{{ t('social.rail.noPostSelectedTitle') }}</p>
              </div>
              <p class="text-xs leading-relaxed text-ink-secondary">
                {{ t('social.rail.noPostSelectedDesc') }}
              </p>
            </section>

            <!-- Connected Overseas Accounts Rail -->
            <section class="rounded-xl border border-border-subtle bg-surface p-4 space-y-3">
              <div class="flex items-center justify-between gap-2">
                <h3 class="text-xs font-semibold text-ink-primary">{{ t('social.rail.accountsTitle') }}</h3>
                <button
                  type="button"
                  class="cursor-pointer text-xs font-medium text-brand-primary hover:underline"
                  @click="switchTab('accounts')"
                >
                  {{ t('social.rail.manageAccounts') }}
                </button>
              </div>

              <p v-if="!publishingAccounts.length" class="text-xs leading-relaxed text-ink-muted">
                {{ t('social.rail.noAccountsHint') }}
              </p>

              <ul v-else class="divide-y divide-border-subtle">
                <li
                  v-for="acc in publishingAccounts.slice(0, 6)"
                  :key="acc.id"
                  class="flex items-center justify-between gap-2.5 py-2.5 first:pt-0 last:pb-0"
                >
                  <div class="flex min-w-0 items-center gap-2.5">
                    <SocialPlatformIcon :provider="acc.provider" :size="18" />
                    <div class="min-w-0">
                      <p class="truncate text-xs font-semibold text-ink-primary">{{ acc.displayName }}</p>
                      <p class="truncate text-[11px] text-ink-muted">{{ providerLabel(acc.provider) }}</p>
                    </div>
                  </div>
                  <UiBadge :tone="connectionBadge(acc.connectionStatus).tone" dot>
                    {{ connectionBadge(acc.connectionStatus).label }}
                  </UiBadge>
                </li>
              </ul>
            </section>
          </div>
        </aside>
      </div>
    </div>

    <!-- ================================================================ -->
    <!-- 子页签 4：海外账号（Admin 专属零 403 裁剪）                       -->
    <!-- ================================================================ -->
    <div v-else-if="activeTab === 'accounts'" class="flex min-h-0 flex-1 flex-col" data-gs="social-accounts-panel">
      <!-- 44px Sub-bar -->
      <div class="flex min-h-[44px] flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-canvas px-5 py-1.5">
        <div class="flex items-center gap-2">
          <h2 class="text-xs font-semibold text-ink-primary">
            {{ t(isAdmin ? 'social.accounts.title' : 'social.accounts.memberReadonlyTitle') }}
          </h2>
          <span class="text-xs text-ink-muted">
            {{ t(isAdmin ? 'social.accounts.subtitle' : 'social.accounts.memberReadonlyDesc') }}
          </span>
        </div>
        <SocialAccountSync
          v-if="isAdmin"
          :accounts="accountsList"
          :ready="accountsQuery.isSuccess.value && capabilitiesQuery.isSuccess.value && capabilitiesQuery.data.value?.publishing.enabled === true"
        />
      </div>

      <div class="mx-auto w-full max-w-[1160px] flex-1 space-y-5 px-5 py-6 sm:px-8">
        <!-- Admin 专属连接入口（Member 彻底不渲染，零 403） -->
        <div
          v-if="isAdmin"
          class="rounded-xl border border-border-subtle bg-surface p-5 space-y-3"
          data-gs="social-admin-connect-box"
        >
          <p v-if="accountsQuery.isError.value || capabilitiesQuery.isError.value" role="alert" class="text-xs text-cinnabar-ink">
            {{ t('social.accounts.syncFailed') }}
          </p>
          <div class="flex items-center gap-2.5">
            <IridescentBadge variant="sky" icon="globe" :size="32" />
            <div>
              <h3 class="text-sm font-semibold text-ink-primary">
                {{ t('social.accounts.adminConnectTitle') }}
              </h3>
              <p class="text-xs text-ink-secondary">
                {{ t('social.accounts.adminConnectDesc') }}
              </p>
            </div>
          </div>

          <p v-if="capabilitiesQuery.isSuccess.value && !connectableProviders.length" class="text-xs text-ink-secondary">
            {{ t('social.tray.capabilitiesEmpty') }}
          </p>
          <div v-else class="flex flex-wrap items-center gap-2">
            <UiButton
              v-for="provider in connectableProviders"
              :key="provider"
              variant="outline"
              size="sm"
              :loading="startingProvider === provider"
              data-gs="social-connect-provider"
              @click="handleStartConnect(provider)"
            >
              <SocialPlatformIcon :provider="provider" :size="16" />
              {{ t('social.accounts.connectProviderBtn', { provider: providerLabel(provider) }) }}
            </UiButton>
          </div>
        </div>

        <p v-if="!isAdmin && accountsQuery.isError.value" role="alert" class="flex flex-wrap items-center gap-2 py-4 text-sm text-cinnabar-ink">
          {{ t('social.accounts.syncFailed') }}
          <UiButton variant="outline" size="xs" :loading="accountsQuery.isFetching.value" @click="accountsQuery.refetch()">
            {{ t('common.retry') }}
          </UiButton>
        </p>
        <p v-else-if="accountsQuery.isLoading.value" class="py-12 text-center text-xs text-ink-muted">
          {{ t('social.accounts.loading') }}
        </p>

        <div
          v-else-if="accountsQuery.isSuccess.value && accountsList.length === 0"
          class="mx-auto flex max-w-md flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border-default bg-surface-subtle/30 px-6 py-14 text-center"
        >
          <IridescentBadge variant="sky" icon="globe" :size="48" />
          <p class="font-display text-base font-semibold text-ink-primary">
            {{ t('social.accounts.emptyTitle') }}
          </p>
          <p class="text-xs leading-relaxed text-ink-secondary">
            {{ t(isAdmin ? 'social.accounts.emptyDesc' : 'social.accounts.emptyMemberDesc') }}
          </p>
        </div>

        <div v-else class="space-y-3">
          <article
            v-for="acc in accountsList"
            :key="acc.id"
            class="flex flex-col justify-between gap-3.5 rounded-xl border border-border-subtle bg-surface p-4 lg:flex-row lg:items-center"
          >
            <div class="space-y-2.5">
              <div class="flex flex-wrap items-center gap-2.5">
                <SocialPlatformIcon :provider="acc.provider" :size="24" />
                <div class="min-w-0">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <h3 class="truncate text-sm font-semibold text-ink-primary">
                      {{ acc.displayName }}
                    </h3>
                    <span class="text-xs text-ink-muted">· {{ providerLabel(acc.provider) }}</span>
                  </div>
                  <p
                    v-if="isAdmin && acc.externalIdentifier"
                    class="gs-tabular mt-0.5 truncate text-[11px] text-ink-muted"
                  >
                    {{ t('social.accounts.externalIdLabel', { id: acc.externalIdentifier }) }}
                  </p>
                </div>
              </div>

              <!-- 健康态 / 风控态 / 202 unbindPending 徽章 -->
              <div class="flex flex-wrap items-center gap-1.5">
                <UiBadge :tone="connectionBadge(acc.connectionStatus).tone" dot>
                  {{ connectionBadge(acc.connectionStatus).label }}
                </UiBadge>
                <UiBadge :tone="healthBadge(acc.healthStatus).tone" dot>
                  <ShieldCheck v-if="normalizeAccountStatus(acc.healthStatus) === 'healthy'" class="size-3" />
                  <ShieldAlert v-else class="size-3" />
                  {{ healthBadge(acc.healthStatus).label }}
                </UiBadge>
                <UiBadge :tone="riskBadge(acc.riskStatus).tone">
                  {{ riskBadge(acc.riskStatus).label }}
                </UiBadge>
                <UiBadge v-if="acc.unbindPending" tone="warning" dot>
                  {{ t('social.accounts.unbindPendingBadge') }}
                </UiBadge>
              </div>

              <p
                v-if="acc.unbindPending"
                class="rounded-lg bg-surface-subtle px-3 py-2 text-xs leading-relaxed text-ink-secondary"
              >
                {{ t('social.accounts.unbindPendingHint') }}
              </p>
            </div>

            <!-- Admin 专属操作栏：重新授权 + 两阶段解绑（停用 -> 解绑） -->
            <div
              v-if="isAdmin"
              class="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle pt-3 lg:border-0 lg:pt-0"
            >
              <UiButton
                v-if="!acc.unbindPending"
                variant="outline"
                size="xs"
                :loading="reauthorizingAccountId === acc.id"
                @click="handleReauthorizeAccount(acc)"
              >
                <RefreshCw class="size-3" />
                {{ t('social.accounts.reauthorizeBtn') }}
              </UiButton>

              <UiButton
                v-if="normalizeAccountStatus(acc.connectionStatus) !== 'disabled' && !acc.unbindPending"
                variant="secondary"
                size="xs"
                @click="pendingDisableAccount = acc"
              >
                {{ t('social.accounts.disableBtn') }}
              </UiButton>

              <UiTooltip
                v-if="!acc.unbindPending"
                :text="
                  normalizeAccountStatus(acc.connectionStatus) === 'disabled'
                    ? t('social.accounts.unbindBtn')
                    : t('social.accounts.unbindStep1Hint')
                "
              >
                <UiButton
                  variant="danger"
                  size="xs"
                  :disabled="normalizeAccountStatus(acc.connectionStatus) !== 'disabled'"
                  @click="pendingUnbindAccount = acc"
                >
                  <Trash2 class="size-3" />
                  {{ t('social.accounts.unbindBtn') }}
                </UiButton>
              </UiTooltip>
            </div>
          </article>
        </div>
      </div>
    </div>

    <footer
      class="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle bg-canvas px-5 py-2.5 text-xs text-ink-secondary"
      data-gs="social-overview-tray"
    >
      <div class="flex flex-wrap items-center gap-2">
        <UiBadge :tone="sseBadgeTone" dot data-gs="social-sse-status">{{ sseHealthLabel }}</UiBadge>
        <span v-if="channelReadiness.state !== 'loading'">
          {{ channelReadiness.title }}
        </span>
      </div>
      <UiButton variant="ghost" size="xs" @click="handleGlobalRefresh">
        <RefreshCw class="size-3.5" />
        {{ t('social.header.refresh') }}
      </UiButton>
    </footer>

    <!-- ================================================================ -->
    <!-- 抽屉与弹层（全部走 UiDrawer / UiDialog，统一弹层栈）         -->
    <!-- ================================================================ -->

    <!-- 按需视频预览抽屉（仅在用户主动点击后 preload="none" 播放） -->
    <UiDrawer
      v-model:open="videoPreviewDrawerOpen"
      :title="t('social.compose.previewVideoTitle')"
      :description="t('social.compose.previewVideoHint')"
      size="md"
    >
      <div v-if="previewVideoAsset" class="space-y-3" data-gs="social-video-preview-drawer">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span class="truncate font-semibold text-ink-primary">
            {{ previewVideoAsset.fileName }}
          </span>
          <span class="gs-tabular text-ink-muted">
            {{ formatBytes(previewVideoAsset.byteLength) }}
          </span>
        </div>

        <video
          v-if="previewVideoAsset.previewUrl"
          :src="previewVideoAsset.previewUrl"
          preload="none"
          controls
          playsinline
          class="max-h-96 w-full rounded-sm border border-border-subtle bg-shell"
        />
        <p v-else class="gs-tray px-3.5 py-4 text-xs text-ink-secondary">
          {{ t('social.compose.videoPreviewNoUrl') }}
        </p>
      </div>
    </UiDrawer>

    <SocialMediaEditor v-if="editingMedia" :key="editingMedia.provider + ':' + editingMedia.kind"
      :intent="editingMedia" :draft-id="editingMedia.kind === 'crop' ? loadedDraft?.draftId : undefined"
      :originals="editingMedia.kind === 'crop' ? cropSources : []"
      :candidates="editingMedia.kind === 'crop' ? cropCandidates : []" :video-bytes="editorLimits.bytes"
      :min-seconds="editorLimits.min" :max-seconds="editorLimits.max" :commit="commitPlatformMedia"
      @close="closeMediaEditor" />

    <SocialEvidenceDrawer
      :key="evidencePanelKey"
      v-model:open="evidenceOpen"
      :company-id="sessionStore.companyId"
      :text="reviewText"
      :review-only="hasActiveCustomText"
      @insert="insertFact"
      @replace="replaceWithReviewedCopy"
      @reviewing="requireEvidence"
      @approved="approveEvidence"
    />

    <!-- 草稿箱新建 / 编辑抽屉 -->
    <SocialDraftDrawer
      v-model:open="draftDrawerOpen"
      :draft="editingDraft"
      :confirm-discard="() => askConfirmation('discard')"
      @saved="onDrawerSaved"
      :accounts="selectableAccounts"
      :accounts-ready="accountsReady"
    />

    <!-- 发布记录：帖子数据、评论树与 X 互动抽屉 -->
    <SocialCommentsDrawer
      v-model:open="commentsDrawerOpen"
      :task="commentsDrawerTask"
    />

    <UiDialog :open="confirmationKind !== null"
      :title="t(promptLabels[0])"
      :description="t(promptLabels[1])"
      @update:open="value => { if (!value) settleConfirmation(false) }">
      <template #footer>
        <UiButton variant="outline" @click="settleConfirmation(false)">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="danger" @click="settleConfirmation(true)">
          {{ t(promptLabels[2]) }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 草稿删除确认弹层 -->
    <UiDialog
      v-model:open="deleteDraftDialogOpen"
      :title="t('social.drafts.deleteConfirmTitle')"
      :description="t('social.drafts.deleteConfirmDesc')"
    >
      <p v-if="pendingDeleteDraft" class="gs-tray line-clamp-3 px-3.5 py-2.5 text-xs text-ink-secondary">
        {{ draftExcerpt(pendingDeleteDraft) || pendingDeleteDraft.draftId }}
      </p>
      <template #footer>
        <UiButton variant="ghost" size="sm" @click="deleteDraftDialogOpen = false">
          {{ t('social.drafts.deleteCancelBtn') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="deleteDraftMutation.isPending.value"
          @click="pendingDeleteDraft && deleteDraftMutation.mutate(pendingDeleteDraft)"
        >
          {{ t('social.drafts.deleteConfirmBtn') }}
        </UiButton>
      </template>
    </UiDialog>

    <UiDialog v-model:open="publishConfirmOpen" :title="t('social.compose.confirmTitle')" :description="t('common.commercialNotice')">
      <section class="mb-3 space-y-3 break-words" data-gs="social-publish-summary">
        <p class="font-semibold">{{ t('social.compose.immediate') }}</p>
        <p class="text-xs leading-relaxed text-ink-secondary">{{ t('social.compose.scheduleHint') }}</p>
        <p v-if="publishOutcomeUncertain" class="text-brass-ink">{{ t('social.compose.idempotencyBannerDesc') }}</p>
        <h3 class="font-medium">{{ t('social.compose.accountsTitle') }} · {{ selectedAccounts.length }}</h3>
        <ul class="space-y-1">
          <li v-for="acc in selectedAccounts" :key="acc.id">
            {{ providerLabel(acc.provider) }} · {{ acc.displayName }} ({{ acc.externalIdentifier || acc.id }})
          </li>
        </ul>
        <p v-if="firstSelectedTikTokAccountId">{{ t('social.compose.tiktokPrivacy') }} ·
          {{ tiktokPrivacyOptions.find(option => option.value === tiktokPrivacyLevel)?.label }}</p>
        <div v-if="firstSelectedTikTokAccountId" class="text-xs">
          <p>TikTok · {{ t('social.compose.brandContent') }} · {{ flagLabel(tiktokBrandContent) }}</p>
          <p>TikTok · {{ t('social.compose.brandOrganic') }} · {{ flagLabel(tiktokBrandOrganic) }}</p>
          <p>TikTok · {{ t('social.compose.aiLabel') }} · {{ flagLabel(tiktokAi) }}</p>
          <p>{{ t('social.compose.tiktokDisableComment') }} · {{ flagLabel(tkSettings?.disableComment || tiktokDisableComment) }}</p>
          <p v-if="videoPost">{{ t('social.compose.tiktokDisableDuet') }} · {{ flagLabel(tkSettings?.disableDuet || tiktokDisableDuet) }}</p>
          <p v-if="videoPost">{{ t('social.compose.tiktokDisableStitch') }} · {{ flagLabel(tkSettings?.disableStitch || tiktokDisableStitch) }}</p>
        </div>
        <div v-if="selectedProviders.includes('instagram')" class="text-xs">
          <p>Instagram · {{ t('social.compose.aiLabel') }} · {{ flagLabel(instagramAi) }}</p>
          <p v-if="instagramReel">{{ t('social.compose.shareToFeed') }} · {{ flagLabel(shareToFeed) }}</p>
        </div>
        <h3 class="font-medium">{{ t('social.compose.textLabel') }}
          <span v-if="loadedDraft"> · {{ t('social.drafts.versionTag', { version: loadedDraft.resourceVersion }) }}</span>
          <span v-if="composeDirty"> · {{ t('social.compose.local') }}</span>
        </h3>
        <p v-if="cropSources.length" class="text-xs text-ink-secondary">{{ t('social.copy.originalCount', { count: cropSources.length }) }}</p>
        <SocialDistributionSettings v-model="distribution" :providers="selectedProviders" :text-only="xTextOnly" summary />
        <h3 class="font-medium">{{ t('social.copy.perPlatform') }}</h3>
        <SocialMediaPlans :plans="mediaPlans" :shared="composeAssets" summary />
        <p v-if="confirmation !== intentFingerprint" role="alert">{{ t('social.compose.changed') }}</p>
      </section>
      <div v-if="selectedProviders.includes('instagram')" class="space-y-2">
        <p>{{ t('common.instagramAi') }}</p>
        <p>{{ t('common.instagramPaid') }}</p>
      </div>
      <p v-if="publishProblem" role="alert">{{ publishProblem }}</p>
      <template #footer>
        <UiButton variant="outline" @click="publishConfirmOpen = false">{{ t('common.cancel') }}</UiButton>
        <UiButton :disabled="!canSubmit || confirmation !== intentFingerprint" @click="confirmPublish">
          {{ publishOutcomeUncertain ? t('social.compose.retrySameKeyBtn') : t('social.compose.confirmNow') }}
        </UiButton>
      </template>
    </UiDialog>

    <UiDialog
      v-model:open="deletePostDialogOpen"
      :title="t('social.history.deletePostConfirmTitle')"
      :description="t('social.history.deletePostConfirmDesc')"
    >
      <p v-if="pendingDeletePostTask" class="gs-tray line-clamp-3 px-3.5 py-2.5 text-xs text-ink-secondary">
        {{ pendingDeletePostTask.textPreview || pendingDeletePostTask.taskId }}
      </p>
      <template #footer>
        <UiButton variant="ghost" size="sm" @click="deletePostDialogOpen = false">
          {{ t('social.common.cancel') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="deletePostMutation.isPending.value"
          @click="deletePostMutation.mutate()"
        >
          {{ t('social.history.deletePostConfirmBtn') }}
        </UiButton>
      </template>
    </UiDialog>

    <UiDialog v-if="isAdmin" v-model:open="callbackOpen" :title="t('social.accounts.resumeTitle')"
      :description="t('social.accounts.resumeHint')">
      <p v-if="callbackError" role="alert" class="text-xs text-cinnabar-ink">{{ callbackError }}</p>
      <template #footer>
        <UiButton variant="outline" @click="callbackOpen = false">{{ t('common.close') }}</UiButton>
        <UiButton v-if="callbackAttemptId" :loading="callbackLoading" data-gs="social-resume-attempt" @click="resumeConnection">
          {{ t('social.accounts.resumeBtn') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- Admin OAuth 连接与选主页弹层 -->
    <UiDialog
      v-if="isAdmin"
      v-model:open="connectDialogOpen"
      :title="t('social.accounts.connectDialogTitle')"
      :description="t('social.accounts.connectDialogDesc')"
    >
      <div v-if="activeAttempt" class="space-y-4" data-gs="social-oauth-attempt-dialog">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span class="inline-flex items-center gap-1.5 text-xs font-medium text-ink-secondary"><SocialPlatformIcon :provider="activeAttempt.provider" /> {{ providerLabel(activeAttempt.provider) }}</span>
            <span class="text-xs font-medium text-ink-secondary">
              {{ t('social.accounts.attemptStatusLabel', { status: activeAttempt.status }) }}
            </span>
          </div>

          <UiButton
            variant="outline"
            size="xs"
            v-if="!isTerminalAttemptStatus(activeAttempt.status)"
            :loading="refreshAttemptMutation.isPending.value"
            :disabled="cancelAttemptMutation.isPending.value || confirmDestinationsMutation.isPending.value"
            @click="refreshAttemptMutation.mutate(attemptIdOf(activeAttempt))"
          >
            <RefreshCw class="size-3" />
            {{ t(activeAttempt.accountId ? 'social.accounts.verifyReauth' : 'social.accounts.refreshAttemptBtn') }}
          </UiButton>
        </div>

        <p
          v-if="activeAttempt.errorCode"
          class="rounded-sm border border-cinnabar-border bg-cinnabar-bg px-3 py-2 text-xs text-cinnabar-ink"
        >
          {{ activeAttempt.errorCode === NO_DESTINATIONS_AVAILABLE ? t('social.accounts.noDestinations')
            : t('social.accounts.attemptErrorPrefix', { code: activeAttempt.errorCode }) }}
        </p>

        <p
          v-if="activeAttempt.status === 'expired'"
          class="gs-tray px-3 py-2 text-xs text-ink-secondary"
        >
          {{ t('social.accounts.attemptExpiredHint') }}
        </p>

        <p v-if="activeAttempt.status === 'connected'" role="status" class="gs-tray p-3 text-xs">
          {{ t('social.accounts.connectedHint') }}
        </p>
        <div v-if="activeAttempt.status === 'authorization_required'" class="flex flex-wrap items-center gap-2">
          <UiButton
            variant="primary"
            size="sm"
            @click="openAttemptAuthorizeWindow"
          >
            <ExternalLink class="size-3.5" />
            {{ t('social.accounts.openAuthorizeBtn') }}
          </UiButton>
          <span
            v-if="!isTerminalAttemptStatus(activeAttempt.status)"
            class="text-[11px] text-ink-muted"
          >
            {{ t(activeAttempt.accountId ? 'social.accounts.verifyHint' : 'social.accounts.pollingHint') }}
          </span>
        </div>

        <!-- 待选主页列表 -->
        <div v-if="activeAttempt.status === 'destination_selection_required'" class="space-y-2 border-t border-border-subtle pt-3">
          <p class="text-xs font-semibold text-ink-primary">
            {{ t('social.accounts.destinationsTitle') }}
          </p>

          <p
            v-if="!activeAttempt.destinations || activeAttempt.destinations.length === 0"
            class="gs-tray px-3 py-3 text-xs text-ink-secondary"
          >
            {{ t('social.accounts.destinationsEmpty') }}
          </p>

          <ul v-else class="space-y-1.5">
            <li v-for="dest in activeAttempt.destinations" :key="dest.id">
              <button
                type="button"
                :disabled="dest.alreadyConnected || dest.availability !== 'available' || refreshAttemptMutation.isPending.value ||
                  confirmDestinationsMutation.isPending.value || cancelAttemptMutation.isPending.value"
                class="flex w-full items-center justify-between gap-2 rounded-sm border px-3 py-2 text-left text-xs transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-60"
                :class="
                  selectedDestinationIds.includes(dest.id)
                    ? 'cursor-pointer border-brand-border bg-surface-active/85 text-ink-primary'
                    : 'cursor-pointer border-border-subtle bg-surface text-ink-primary hover:bg-surface-hover'
                "
                @click="toggleDestination(dest.id, dest.alreadyConnected)"
              >
                <span class="truncate font-medium">{{ dest.displayName }}</span>
                <UiBadge v-if="dest.alreadyConnected || dest.availability === 'connected_here'" tone="neutral">
                  {{ t('social.accounts.alreadyConnectedTag') }}
                </UiBadge>
                <span
                  v-else
                  class="inline-flex size-4 shrink-0 items-center justify-center rounded-xs border"
                  :class="
                    selectedDestinationIds.includes(dest.id)
                      ? 'border-brand-vivid bg-brand-vivid text-cta-ink'
                      : 'border-border-default bg-surface'
                  "
                >
                  <Check v-if="selectedDestinationIds.includes(dest.id)" class="size-3" />
                </span>
              </button>
            </li>
          </ul>
        </div>
      </div>

      <template #footer>
        <UiButton v-if="isTerminalAttemptStatus(activeAttempt?.status)" @click="connectDialogOpen = false">
          {{ t('common.close') }}
        </UiButton>
        <UiButton
          v-else
          variant="ghost"
          size="sm"
          :disabled="refreshAttemptMutation.isPending.value || confirmDestinationsMutation.isPending.value"
          :loading="cancelAttemptMutation.isPending.value"
          @click="cancelAttemptMutation.mutate()"
        >
          {{ t('social.accounts.cancelAttemptBtn') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          v-if="activeAttempt?.status === 'destination_selection_required'"
          :disabled="!activeAttempt.snapshotVersion || selectedDestinationIds.length === 0 ||
            refreshAttemptMutation.isPending.value || cancelAttemptMutation.isPending.value"
          :loading="confirmDestinationsMutation.isPending.value"
          @click="confirmDestinationsMutation.mutate()"
        >
          {{ t('social.accounts.confirmDestinationsBtn') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- Admin 两阶段解绑第 1 步确认弹层：停用 -->
    <UiDialog
      v-if="isAdmin"
      v-model:open="disableDialogOpen"
      :title="t('social.accounts.disableConfirmTitle')"
      :description="t('social.accounts.disableConfirmDesc')"
    >
      <p v-if="pendingDisableAccount" class="gs-tray px-3.5 py-2.5 text-xs font-medium text-ink-primary">
        {{ providerLabel(pendingDisableAccount.provider) }} · {{ pendingDisableAccount.displayName }}
      </p>
      <template #footer>
        <UiButton variant="ghost" size="sm" @click="disableDialogOpen = false">
          {{ t('social.common.cancel') }}
        </UiButton>
        <UiButton
          variant="secondary"
          size="sm"
          :loading="disableAccountMutation.isPending.value"
          @click="disableAccountMutation.mutate()"
        >
          {{ t('social.accounts.disableConfirmBtn') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- Admin 两阶段解绑第 2 步确认弹层：解绑 -->
    <UiDialog
      v-if="isAdmin"
      v-model:open="unbindDialogOpen"
      :title="t('social.accounts.unbindConfirmTitle')"
      :description="t('social.accounts.unbindConfirmDesc')"
    >
      <p v-if="pendingUnbindAccount" class="gs-tray px-3.5 py-2.5 text-xs font-medium text-ink-primary">
        {{ providerLabel(pendingUnbindAccount.provider) }} · {{ pendingUnbindAccount.displayName }}
      </p>
      <template #footer>
        <UiButton variant="ghost" size="sm" @click="unbindDialogOpen = false">
          {{ t('social.common.cancel') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="unbindAccountMutation.isPending.value"
          @click="unbindAccountMutation.mutate()"
        >
          {{ t('social.accounts.unbindConfirmBtn') }}
        </UiButton>
      </template>
    </UiDialog>
  </section>
</template>
