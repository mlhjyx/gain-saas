<script setup lang="ts">
import SocialPlatformIcon from './SocialPlatformIcon.vue';
import { sha256Hex } from '@/utils/sha256';
import { DEFAULT_MAX_VIDEO_BYTES, tikTokVisibility, validateXLinksClient, linkedInTextAllowed,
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
import dayjs from 'dayjs';
import {
  AlertTriangle,
  BarChart3,
  CalendarClock,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileEdit,
  Film,
  Image as ImageIcon,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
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
  getSocialDraftAssetPreviewUrl,
  getTikTokAccountSettings,
  listSocialAccounts,
  listSocialDrafts,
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
  type SocialProvider,
  type SocialPublishDraft,
  type SocialPublishTaskItem,
  type SocialPublishTaskListQuery,
} from '@/api/domains/social';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { GainosOpticalIcon } from '@/assets/brand';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiDrawer,
  UiInput,
  UiSelect,
  UiTabs,
  UiTooltip,
  type SelectOption,
  type TabOption,
} from '@/components/ui';
import { sseBus } from '@/realtime/sse-bus';
import { useRealtimeStore } from '@/stores/realtime';
import { useSessionStore } from '@/stores/session';
import { copyText } from '@/utils/clipboard';
import SocialCommentsDrawer from './SocialCommentsDrawer.vue';
import SocialDraftDrawer from './SocialDraftDrawer.vue';

type SocialTab = 'compose' | 'drafts' | 'history' | 'accounts';
type ProviderFilter = 'all' | SocialProvider;
type HistoryViewFilter = 'all' | 'attention' | 'progress' | 'finished';

interface ComposeAssetItem {
  assetId: string;
  kind: 'image' | 'video';
  mimeType: string;
  fileName: string;
  byteLength: number;
  durationMs: number | null;
  previewUrl: string | null;
  isLocalObjectUrl: boolean;
}

const VALID_TABS: readonly SocialTab[] = ['compose', 'drafts', 'history', 'accounts'];
const ALL_PROVIDERS: readonly SocialProvider[] = ['facebook', 'instagram', 'tiktok', 'x', 'linkedin'];
const ALLOWED_UPLOAD_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'video/mp4',
]);

const write = useWriteIntent();
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();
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
let unsubscribeSseEvents: (() => void) | null = null;

onMounted(() => {
  releaseChannelsStream = sseBus.acquireChannelsStream();
  unsubscribeSseEvents = sseBus.subscribeEvents((events) => {
    let touchesAccounts = false;
    let touchesTasks = false;
    let touchesDrafts = false;
    const activeDrawerTaskId = commentsDrawerTask.value?.taskId ?? null;
    let touchesActiveTask = false;

    for (const ev of events) {
      if (ev.type !== 'channel.resource.updated') continue;
      const resourceType =
        typeof ev.data?.resourceType === 'string' ? ev.data.resourceType : '';
      const resourceId =
        typeof ev.data?.resourceId === 'string' ? ev.data.resourceId : '';

      if (!resourceType || resourceType === 'channel_account') {
        touchesAccounts = true;
      }
      if (
        !resourceType ||
        resourceType === 'publish_task' ||
        resourceType === 'publish_batch'
      ) {
        touchesTasks = true;
        if (activeDrawerTaskId && (!resourceId || resourceId === activeDrawerTaskId)) {
          touchesActiveTask = true;
        }
      }
      if (!resourceType || resourceType === 'publish_draft') {
        touchesDrafts = true;
      }
    }

    if (touchesAccounts) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() });
    }
    if (touchesTasks) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.social.publishTasks() });
      void queryClient.invalidateQueries({ queryKey: ['social', 'publish-tasks'] });
    }
    if (touchesDrafts) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.social.drafts() });
      void queryClient.invalidateQueries({ queryKey: ['social', 'drafts-query'] });
    }
    if (touchesActiveTask && activeDrawerTaskId) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.social.postAnalytics(activeDrawerTaskId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.social.postComments(activeDrawerTaskId),
      });
    }
  });
});

onUnmounted(() => {
  stopAttemptPolling();
  for (const asset of composeAssets.value) {
    if (asset.isLocalObjectUrl && asset.previewUrl) {
      URL.revokeObjectURL(asset.previewUrl);
    }
  }
  unsubscribeSseEvents?.();
  unsubscribeSseEvents = null;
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

const activeTab = ref<SocialTab>(parseTabParam(route.query.tab));

watch(
  () => route.query.tab,
  (val) => {
    const parsed = parseTabParam(val);
    if (parsed !== activeTab.value) activeTab.value = parsed;
  },
);

function switchTab(next: SocialTab) {
  activeTab.value = next;
  if (route.query.tab !== next) {
    void router.replace({ query: { ...route.query, tab: next } });
  }
}

const mainTabOptions = computed<TabOption[]>(() => [
  { value: 'compose', label: t('social.tabs.compose') },
  { value: 'drafts', label: t('social.tabs.drafts') },
  { value: 'history', label: t('social.tabs.history') },
  { value: 'accounts', label: t('social.tabs.accounts') },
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

// ── 3. 基础查询：平台能力、已连接账号、态势托盘汇总 ──

const capabilitiesQuery = useQuery({
  queryKey: queryKeys.social.capabilities(),
  queryFn: () => getChannelCapabilities(),
});

const accountsQuery = useQuery({
  queryKey: queryKeys.social.accounts(),
  queryFn: () => listSocialAccounts(),
});

const draftsOverviewQuery = useQuery({
  queryKey: queryKeys.social.drafts(),
  queryFn: () => listSocialDrafts({ limit: 1 }),
});

const tasksOverviewQuery = useQuery({
  queryKey: queryKeys.social.publishTasks(),
  queryFn: () => listSocialPublishTasks({ limit: 1, view: 'all' }),
});

const accountsList = computed<SocialChannelAccount[]>(() => accountsQuery.data.value ?? []);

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

const trayStats = computed(() => {
  const connected = accountsList.value.filter(
    (a) => normalizeAccountStatus(a.connectionStatus) === 'connected' && !a.unbindPending,
  );
  const healthy = connected.filter(
    (a) =>
      normalizeAccountStatus(a.healthStatus) === 'healthy' &&
      normalizeAccountStatus(a.riskStatus) === 'normal',
  ).length;
  const attentionAccounts = accountsList.value.length - healthy;
  const counts = tasksOverviewQuery.data.value?.counts ?? {};
  return {
    totalAccounts: accountsList.value.length,
    connectedAccounts: connected.length,
    healthyAccounts: healthy,
    attentionAccounts: Math.max(0, attentionAccounts),
    draftsTotal: draftsOverviewQuery.data.value?.total ?? 0,
    progressCount: counts.progress ?? counts.in_progress ?? 0,
    attentionCount: counts.attention ?? 0,
    finishedCount: counts.finished ?? counts.succeeded ?? 0,
  };
});

function handleGlobalRefresh() {
  void queryClient.invalidateQueries({ queryKey: queryKeys.social.capabilities() });
  void queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() });
  void queryClient.invalidateQueries({ queryKey: queryKeys.social.drafts() });
  void queryClient.invalidateQueries({ queryKey: ['social', 'drafts-query'] });
  void queryClient.invalidateQueries({ queryKey: queryKeys.social.publishTasks() });
  void queryClient.invalidateQueries({ queryKey: ['social', 'publish-tasks'] });
}

// ── 4. Tab 1：发布台（多平台编排、SHA-256 素材上传、TikTok 配置、202 幂等发布） ──

const composeProviderFilter = ref<ProviderFilter>('all');
const selectedAccountIds = ref<string[]>([]);
const composeText = ref('');
const composeScheduleLocal = ref('');
const composeAssets = ref<ComposeAssetItem[]>([]);
const assetFileInputRef = ref<HTMLInputElement | null>(null);
const uploadPhase = ref<'idle' | 'hashing' | 'uploading'>('idle');
const removingAssetId = ref<string | null>(null);

const loadedDraft = ref<SocialPublishDraft | null>(null);

// 视频按需预览抽屉（列表卡片不自动拉流）
const videoPreviewDrawerOpen = ref(false);
const previewVideoAsset = ref<ComposeAssetItem | null>(null);

function openComposeVideoPreview(asset: ComposeAssetItem) {
  previewVideoAsset.value = asset;
  videoPreviewDrawerOpen.value = true;
}

// TikTok 发布设置
const tiktokPrivacyLevel = ref('');
const tiktokDisableComment = ref(false);
const tiktokDisableDuet = ref(false);
const tiktokDisableStitch = ref(false);

// 202 幂等发布铁律状态：结果未知时锁定同一 Idempotency-Key，绝不自动换新 key 重试
const publishIdempotencyKey = ref<string>(generateIdempotencyKey('pub'));
const publishOutcomeUncertain = ref(false);

const filteredComposeAccounts = computed(() => {
  if (composeProviderFilter.value === 'all') return accountsList.value;
  return accountsList.value.filter((a) => a.provider === composeProviderFilter.value);
});

const selectedAccounts = computed(() =>
  selectedAccountIds.value
    .map((id) => accountsMap.value.get(id))
    .filter((a): a is SocialChannelAccount => Boolean(a)),
);

const selectedProviders = computed<SocialProvider[]>(() => {
  const found = new Set<SocialProvider>();
  for (const acc of selectedAccounts.value) {
    if ((ALL_PROVIDERS as readonly string[]).includes(acc.provider)) {
      found.add(acc.provider as SocialProvider);
    }
  }
  return ALL_PROVIDERS.filter((p) => found.has(p));
});

const firstSelectedTikTokAccountId = computed(() => {
  const tk = selectedAccounts.value.find((a) => a.provider === 'tiktok');
  return tk?.id ?? null;
});

const tiktokSettingsQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.social.tiktokSettings(firstSelectedTikTokAccountId.value ?? ''),
  ),
  queryFn: () => getTikTokAccountSettings(firstSelectedTikTokAccountId.value!),
  enabled: computed(
    () => activeTab.value === 'compose' && Boolean(firstSelectedTikTokAccountId.value),
  ),
});

const visibility = computed(() => tikTokVisibility(
  tiktokSettingsQuery.isFetching.value, tiktokSettingsQuery.isError.value,
  tiktokSettingsQuery.data.value?.privacyLevelOptions,
));
watch(firstSelectedTikTokAccountId, () => { tiktokPrivacyLevel.value = ''; }, { flush: 'sync' });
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

function isAccountSelectable(acc: SocialChannelAccount): boolean {
  return normalizeAccountStatus(acc.connectionStatus) !== 'disabled' && !acc.unbindPending;
}

function toggleComposeAccount(acc: SocialChannelAccount) {
  if (!isAccountSelectable(acc)) return;
  if (selectedAccountIds.value.includes(acc.id)) {
    selectedAccountIds.value = selectedAccountIds.value.filter((id) => id !== acc.id);
  } else {
    selectedAccountIds.value = [...selectedAccountIds.value, acc.id];
  }
}

const composeCodePointCount = computed(() => Array.from(composeText.value).length);

const platformCharChecks = computed(() =>
  selectedProviders.value.map((provider) => {
    const cap = capabilityByProvider.value.get(provider);
    const max = provider === 'linkedin' ? LINKEDIN.maxText : cap?.limits?.maxTextCodePoints ?? 0;
    const over = provider === 'linkedin' ? !linkedInTextAllowed(composeText.value)
      : max > 0 && composeCodePointCount.value > max;
    return { provider, max, over };
  }),
);

const invalidLinkedInMedia = computed(() => selectedProviders.value.includes('linkedin') &&
  !linkedInMediaAllowed(composeAssets.value));
const hasOverLimitText = computed(() => platformCharChecks.value.some((c) => c.over));

const videoLimit = computed(() => Math.min(DEFAULT_MAX_VIDEO_BYTES, ...selectedProviders.value.map(provider =>
  capabilityByProvider.value.get(provider)?.limits?.maxVideoBytes || DEFAULT_MAX_VIDEO_BYTES)));
const publishProblem = computed(() => {
  if (selectedAccounts.value.filter(a => a.provider === 'tiktok').length > 1) return t('common.tiktokBlocked');
  if (firstSelectedTikTokAccountId.value && visibility.value.state !== 'ready') return t('common.tiktokBlocked');
  if (firstSelectedTikTokAccountId.value && !visibility.value.options.includes(tiktokPrivacyLevel.value)) return t('common.choosePrivacy');
  if (selectedProviders.value.includes('x') && !validateXLinksClient(capabilityByProvider.value.get('x'), composeText.value)) {
    return t('common.xLinksBlocked');
  }
  if (composeAssets.value.some(a => a.kind === 'video' && a.byteLength > videoLimit.value)) return t('common.videoTooLarge');
  return '';
});
const publishConfirmOpen = ref(false);
function confirmPublish() {
  if (publishProblem.value || publishBatchMutation.isPending.value) return;
  publishConfirmOpen.value = false;
  publishBatchMutation.mutate();
}

async function handleAssetFileChange(event: Event) {
  const input = event.target as HTMLInputElement | null;
  const files = input?.files ? Array.from(input.files) : [];
  if (input) input.value = '';
  if (files.length === 0) return;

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
    const kind: 'image' | 'video' = file.type === 'video/mp4' ? 'video' : 'image';
    try {
      uploadPhase.value = 'hashing';
      const sha256Hex = await computeFileSha256Hex(file);
      uploadPhase.value = 'uploading';
      const declared = await declareSocialAsset({
        kind,
        mimeType: file.type as 'image/jpeg' | 'image/png' | 'image/webp' | 'video/mp4',
        byteLength: file.size,
        sha256Hex,
      });
      const assetId = declared.assetId ?? declared.id;
      if (!assetId) throw new Error('Missing assetId');
      const uploaded = await uploadSocialAssetContent(assetId, file, file.type);
      const localUrl = URL.createObjectURL(file);
      composeAssets.value = [
        ...composeAssets.value,
        {
          assetId,
          kind,
          mimeType: file.type,
          fileName: file.name,
          byteLength: uploaded.byteLength ?? file.size,
          durationMs: uploaded.durationMs ?? null,
          previewUrl: localUrl,
          isLocalObjectUrl: true,
        },
      ];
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
  removingAssetId.value = asset.assetId;
  try {
    await cancelSocialAsset(asset.assetId);
    if (asset.isLocalObjectUrl && asset.previewUrl) {
      URL.revokeObjectURL(asset.previewUrl);
    }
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

function buildTikTokOptions(): Record<string, string | number | boolean | null | string[]> | null {
  if (!selectedProviders.value.includes('tiktok')) return null;
  return {
    privacyLevel: tiktokPrivacyLevel.value,
    disableComment: tiktokDisableComment.value,
    disableDuet: tiktokDisableDuet.value,
    disableStitch: tiktokDisableStitch.value,
  };
}

const saveComposeDraftMutation = useMutation({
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
    const tiktokOpts = buildTikTokOptions();
    const payload: Record<string, unknown> = {
      commonText: composeText.value,
      assets: composeAssets.value.map((a, idx) => ({
        assetId: a.assetId,
        fileName: a.fileName,
        igCropped: false,
        position: idx,
        provider: '',
        scope: 'shared',
      })),
      editorState: {
        customText: {},
        selectedForms: {},
        pinnedForms: {},
        mediaOverrideProviders: [],
        providerOptions: tiktokOpts ? { tiktok: tiktokOpts } : {},
        targetAccountIds: selectedAccountIds.value,
        targetAccountSnapshots: snapshots,
      },
    };
    if (loadedDraft.value) {
      const { draftId, resourceVersion } = loadedDraft.value;
      return write(`social:draft:${draftId}`, { ...payload, expectedResourceVersion: resourceVersion },
        (body, key) => updateSocialDraft(draftId, body, key));
    }
    return write('social:draft:new', payload, createSocialDraft);
  },
  onSuccess: (saved) => {
    loadedDraft.value = saved;
    toast.success(t('social.compose.saveDraftSuccess'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.drafts() });
    void queryClient.invalidateQueries({ queryKey: ['social', 'drafts-query'] });
  },
  onError: (err) => {
    if (err instanceof ApiError && err.status === 409) {
      toast.error(t('social.drafts.conflictError'));
      return;
    }
    toast.error(formatError(err, t('social.compose.saveDraftFailed')));
  },
});

const isUncertainPublishFailure = (err: unknown) => err instanceof ApiError && isUnknownOutcomeError(err);

const publishBatchMutation = useMutation({
  mutationFn: async () => {
    if (publishProblem.value) throw new Error(publishProblem.value);
    if (selectedAccountIds.value.length === 0) {
      throw new Error(t('social.compose.validationNeedAccount'));
    }
    if (!composeText.value.trim() && composeAssets.value.length === 0) {
      throw new Error(t('social.compose.validationNeedContent'));
    }
    if (invalidLinkedInMedia.value) throw new Error(t('social.compose.linkedinMedia'));
    if (hasOverLimitText.value) {
      throw new Error(t('social.compose.validationTextOverLimit'));
    }
    let scheduledAt: string | undefined;
    if (composeScheduleLocal.value.trim()) {
      const parsed = dayjs(composeScheduleLocal.value);
      if (!parsed.isValid() || parsed.valueOf() <= Date.now()) {
        throw new Error(t('social.compose.validationScheduleInvalid'));
      }
      scheduledAt = parsed.toISOString();
    }
    const tiktokOpts = buildTikTokOptions();
    return submitSocialPublishBatch(
      {
        targetAccountIds: selectedAccountIds.value,
        content: {
          text: composeText.value,
          assetIds: composeAssets.value.map((a) => a.assetId),
        },
        ...(tiktokOpts ? { platformOptions: { tiktok: tiktokOpts } } : {}),
        ...(scheduledAt ? { scheduledAt } : {}),
      },
      publishIdempotencyKey.value,
    );
  },
  onSuccess: () => {
    const count = selectedAccountIds.value.length;
    toast.success(t('social.compose.publishAccepted', { count }));
    publishOutcomeUncertain.value = false;
    // 明确收到 202 受理回执后，才为下一次新发布轮换全新幂等键
    publishIdempotencyKey.value = generateIdempotencyKey('pub');
    composeText.value = '';
    composeScheduleLocal.value = '';
    loadedDraft.value = null;
    for (const asset of composeAssets.value) {
      if (asset.isLocalObjectUrl && asset.previewUrl) {
        URL.revokeObjectURL(asset.previewUrl);
      }
    }
    composeAssets.value = [];
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.publishTasks() });
    void queryClient.invalidateQueries({ queryKey: ['social', 'publish-tasks'] });
  },
  onError: (err) => {
    if (isUncertainPublishFailure(err)) {
      // 超时/未知结果严禁自动换新 key 重试，锁定原 key 提示用户先核对发布记录
      publishOutcomeUncertain.value = true;
    }
    toast.error(formatError(err, t('social.compose.publishFailed')));
  },
});

async function handleCopyIdempotencyKey() {
  const ok = await copyText(publishIdempotencyKey.value);
  if (ok) toast.success(t('social.compose.copyKeySuccess'));
  else toast.error(t('social.compose.copyKeyFailed'));
}

function startFreshPublishIntent() {
  publishOutcomeUncertain.value = false;
  publishIdempotencyKey.value = generateIdempotencyKey('pub');
}

function loadDraftIntoCompose(draft: SocialPublishDraft) {
  for (const asset of composeAssets.value) {
    if (asset.isLocalObjectUrl && asset.previewUrl) {
      URL.revokeObjectURL(asset.previewUrl);
    }
  }
  loadedDraft.value = draft;
  composeText.value = draft.commonText ?? '';
  const rawIds = draft.editorState?.targetAccountIds;
  selectedAccountIds.value = Array.isArray(rawIds)
    ? rawIds.filter((id): id is string => typeof id === 'string')
    : [];
  composeAssets.value = draft.assets.map((a) => ({
    assetId: a.assetId,
    kind: a.kind === 'video' ? 'video' : 'image',
    mimeType: a.mimeType ?? (a.kind === 'video' ? 'video/mp4' : 'image/jpeg'),
    fileName: a.fileName || a.assetId,
    byteLength: a.byteLength ?? 0,
    durationMs: a.durationMs ?? null,
    previewUrl: a.available ? getSocialDraftAssetPreviewUrl(draft.draftId, a.assetId) : null,
    isLocalObjectUrl: false,
  }));
  const tkOpts = (draft.editorState?.providerOptions as Record<string, Record<string, unknown>> | undefined)?.tiktok;
  if (tkOpts) {
    if (typeof tkOpts.privacyLevel === 'string') tiktokPrivacyLevel.value = tkOpts.privacyLevel;
    tiktokDisableComment.value = tkOpts.disableComment === true;
    tiktokDisableDuet.value = tkOpts.disableDuet === true;
    tiktokDisableStitch.value = tkOpts.disableStitch === true;
  }
  publishOutcomeUncertain.value = false;
  publishIdempotencyKey.value = generateIdempotencyKey('pub');
  switchTab('compose');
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
  queryFn: () => listSocialDrafts({ ...draftsQueryParams.value, limit: 20 }),
  enabled: computed(() => activeTab.value === 'drafts'),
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
  mutationFn: async () => {
    if (!pendingDeleteDraft.value) throw new Error('Missing draft');
    return deleteSocialDraft(
      pendingDeleteDraft.value.draftId,
      pendingDeleteDraft.value.resourceVersion,
    );
  },
  onSuccess: () => {
    toast.success(t('social.drafts.deleteSuccess'));
    if (loadedDraft.value?.draftId === pendingDeleteDraft.value?.draftId) {
      loadedDraft.value = null;
    }
    pendingDeleteDraft.value = null;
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
  queryFn: () => listSocialPublishTasks(historyQueryParams.value),
  enabled: computed(() => activeTab.value === 'history'),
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

const historyCounts = computed(() => publishTasksQuery.data.value?.counts ?? tasksOverviewQuery.data.value?.counts ?? {});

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
    case 'queued':
      return { label: t('social.history.statusQueued'), tone: 'neutral' };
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

function canWithdrawTask(task: SocialPublishTaskItem): boolean {
  return ['queued', 'preparing', 'uploading', 'submitting'].includes(task.status);
}

function canManage(task: SocialPublishTaskItem) {
  return isAdmin.value || (!!sessionStore.snapshot?.userId && task.actorId === sessionStore.snapshot.userId);
}

function openTaskCommentsDrawer(task: SocialPublishTaskItem) {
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

async function pollAttemptOnce(attemptId: string) {
  if (!isAdmin.value || !attemptId) return;
  try {
    const next = await getSocialConnectionAttempt(attemptId);
    if (attemptIdOf(activeAttempt.value) !== attemptId) return;
    if (next.snapshotVersion !== activeAttempt.value?.snapshotVersion) selectedDestinationIds.value = [];
    activeAttempt.value = next;
    if (isTerminalAttemptStatus(next.status)) {
      stopAttemptPolling();
      if (next.status === 'connected' || next.status === 'completed') {
        void queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() });
      }
    }
  } catch (err) {
    if (err instanceof ApiError && err.code === NO_DESTINATIONS_AVAILABLE &&
        attemptIdOf(activeAttempt.value) === attemptId) {
      stopAttemptPolling();
      selectedDestinationIds.value = [];
      toast.error(t('social.accounts.noDestinations'));
    }
  }
}

function startAttemptPolling(attemptId: string) {
  stopAttemptPolling();
  if (!isAdmin.value || !attemptId) return;
  attemptPollTimer = setInterval(() => {
    if (!connectDialogOpen.value) {
      stopAttemptPolling();
      return;
    }
    void pollAttemptOnce(attemptId);
  }, 3000);
}

watch(connectDialogOpen, (isOpen) => {
  if (!isOpen) {
    stopAttemptPolling();
    selectedDestinationIds.value = [];
  }
});

async function handleStartConnect(provider: SocialProvider) {
  if (!isAdmin.value || startingProvider.value) return;
  startingProvider.value = provider;
  try {
    const attempt = await write(`social:connect:${provider}`, provider, startSocialConnectionAttempt);
    activeAttempt.value = attempt;
    selectedDestinationIds.value = [];
    connectDialogOpen.value = true;
    const id = attemptIdOf(attempt);
    if (id) startAttemptPolling(id);
  } catch (err) {
    toast.error(formatError(err, t('social.accounts.destinationsFailed')));
  } finally {
    startingProvider.value = null;
  }
}

async function handleReauthorizeAccount(account: SocialChannelAccount) {
  if (!isAdmin.value || reauthorizingAccountId.value) return;
  reauthorizingAccountId.value = account.id;
  try {
    const attempt = await reauthorizeSocialAccount(account.id);
    activeAttempt.value = attempt;
    selectedDestinationIds.value = [];
    connectDialogOpen.value = true;
    const id = attemptIdOf(attempt);
    if (id) startAttemptPolling(id);
    toast.success(t('social.accounts.reauthorizeSuccess'));
  } catch (err) {
    toast.error(formatError(err, t('social.accounts.reauthorizeFailed')));
  } finally {
    reauthorizingAccountId.value = null;
  }
}

function openAttemptAuthorizeWindow() {
  const id = attemptIdOf(activeAttempt.value);
  if (!id || typeof window === 'undefined') return;
  const external = activeAttempt.value?.authorizeUrl;
  const url = external && !external.startsWith('/') ? safeExternalHref(external) : getSocialAuthorizeUrl(id);
  if (!url) return;
  window.open(url, '_blank', 'noopener,noreferrer');
}

const refreshAttemptMutation = useMutation({
  mutationFn: async () => {
    const id = attemptIdOf(activeAttempt.value);
    if (!isAdmin.value || !id) throw new Error('Missing attempt');
    return refreshSocialConnectionAttempt(id);
  },
  onSuccess: (next) => {
    if (next.snapshotVersion !== activeAttempt.value?.snapshotVersion) selectedDestinationIds.value = [];
    activeAttempt.value = next;
  },
  onError: (err) => {
    toast.error(formatError(err, t('social.accounts.destinationsFailed')));
  },
});

const cancelAttemptMutation = useMutation({
  mutationFn: async () => {
    const id = attemptIdOf(activeAttempt.value);
    if (!isAdmin.value || !id) throw new Error('Missing attempt');
    return cancelSocialConnectionAttempt(id);
  },
  onSuccess: () => {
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
  mutationFn: async () => {
    const id = attemptIdOf(activeAttempt.value);
    const snapshotVersion = activeAttempt.value?.snapshotVersion;
    if (!snapshotVersion || activeAttempt.value?.status !== 'destination_selection_required') {
      throw new Error(t('social.accounts.noDestinations'));
    }
    if (!isAdmin.value || !id || selectedDestinationIds.value.length === 0) {
      throw new Error('Missing destinations');
    }
    return write(`social:destinations:${id}`, { snapshotVersion, destinationIds: selectedDestinationIds.value },
      (body, key) => selectSocialDestinations(id, body, key));
  },
  onSuccess: (bound) => {
    stopAttemptPolling();
    toast.success(t('social.accounts.destinationsSuccess', { count: bound.length }));
    connectDialogOpen.value = false;
    activeAttempt.value = null;
    selectedDestinationIds.value = [];
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() });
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
    class="mx-auto max-w-[1440px] min-w-0 space-y-5 overflow-x-hidden px-4 py-5 sm:px-6 sm:py-6"
    data-gs="social-workspace"
  >
    <!-- 顶部页头：单轨 channels SSE 健康态 + 快捷刷新 -->
    <header class="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
      <div class="flex min-w-0 items-start gap-3.5">
        <div class="min-w-0 space-y-1.5">
          <h1
            class="font-display text-[22px] leading-tight font-semibold tracking-[-0.03em] text-ink-primary sm:text-[28px]"
          >
            {{ t('social.header.title') }}
          </h1>
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <UiBadge :tone="sseBadgeTone" dot data-gs="social-sse-status">
              <Radio class="size-3" />
              {{ t('social.header.sseLabel') }} · {{ sseHealthLabel }}
            </UiBadge>

            <UiBadge
              v-if="capabilitiesQuery.data.value"
              :tone="capabilitiesQuery.data.value.publishing.enabled ? 'success' : 'warning'"
            >
              {{
                capabilitiesQuery.data.value.publishing.enabled
                  ? t('social.header.publishingEnabled')
                  : t('social.header.publishingDisabled')
              }}
            </UiBadge>
          </div>

          <p class="max-w-3xl text-xs leading-relaxed text-ink-secondary sm:text-sm">
            {{ t('social.header.subtitle') }}
          </p>
        </div>
      </div>

      <div class="flex shrink-0 flex-wrap items-center gap-2">
        <UiButton
          v-if="realtimeStore.health === 'degraded' || realtimeStore.health === 'maintenance'"
          variant="secondary"
          size="sm"
          @click="sseBus.retryRealtime()"
        >
          <Radio class="size-3.5" />
          {{ t('social.header.retryRealtime') }}
        </UiButton>
        <UiButton variant="outline" size="sm" @click="handleGlobalRefresh">
          <RefreshCw class="size-3.5" />
          {{ t('social.header.refresh') }}
        </UiButton>
        <UiButton
          v-if="activeTab === 'drafts'"
          variant="primary"
          size="sm"
          data-gs="social-new-draft-btn"
          @click="openCreateDraftDrawer"
        >
          <Plus class="size-3.5" />
          {{ t('social.drafts.newDraftBtn') }}
        </UiButton>
        <UiButton v-else-if="activeTab !== 'compose'" size="sm" @click="switchTab('compose')">
          <Plus class="size-3.5" />
          {{ t('social.header.composePost') }}
        </UiButton>
      </div>
    </header>

    <!-- 四区工作台子页签 -->
    <div class="min-w-0">
      <UiTabs variant="underline"
        :model-value="activeTab"
        :items="mainTabOptions"
        data-gs="social-main-tabs"
        @update:model-value="switchTab($event as SocialTab)"
      />
    </div>

    <!-- 账号、草稿及任务概览 -->
    <div class="space-y-3 border-b border-border-subtle pb-3" data-gs="social-overview-tray">
      <div class="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <div class="min-w-0">
          <p class="text-xs font-medium text-ink-secondary">
            {{ t('social.tray.connectedAccounts') }}
          </p>
          <p class="gs-tabular mt-1 font-display text-2xl font-semibold text-ink-primary">
            {{ trayStats.connectedAccounts }}
          </p>
          <p class="mt-1 text-[11px] text-ink-muted">
            {{
              t('social.tray.connectedHint', {
                healthy: trayStats.healthyAccounts,
                attention: trayStats.attentionAccounts,
              })
            }}
          </p>
        </div>

        <div class="min-w-0">
          <p class="text-xs font-medium text-ink-secondary">
            {{ t('social.tray.draftsCount') }}
          </p>
          <p class="gs-tabular mt-1 font-display text-2xl font-semibold text-ink-primary">
            {{ trayStats.draftsTotal }}
          </p>
          <p class="mt-1 text-[11px] text-ink-muted">
            {{ t('social.tray.draftsHint') }}
          </p>
        </div>

        <div class="min-w-0">
          <div class="flex items-center justify-between gap-2">
            <p class="text-xs font-medium text-ink-secondary">
              {{ t('social.tray.progressCount') }} / {{ t('social.tray.attentionCount') }}
            </p>
            <UiBadge v-if="trayStats.attentionCount > 0" tone="warning">
              {{ trayStats.attentionCount }}
            </UiBadge>
          </div>
          <p class="gs-tabular mt-1 font-display text-2xl font-semibold text-ink-primary">
            {{ trayStats.progressCount }}
            <span class="text-sm font-normal text-ink-muted">
              / {{ trayStats.attentionCount }}
            </span>
          </p>
          <p class="mt-1 text-[11px] text-ink-muted">
            {{
              t('social.tray.tasksHint', {
                progress: trayStats.progressCount,
                attention: trayStats.attentionCount,
                finished: trayStats.finishedCount,
              })
            }}
          </p>
        </div>

        <div class="min-w-0">
          <p class="text-xs font-medium text-ink-secondary">
            {{ t('social.tray.finishedCount') }}
          </p>
          <p class="gs-tabular mt-1 font-display text-2xl font-semibold text-ink-primary">
            {{ trayStats.finishedCount }}
          </p>
          <p class="mt-1 text-[11px] text-ink-muted">
            {{ t('social.tray.capabilitiesTitle') }} ·
            {{ capabilitiesQuery.data.value?.publishing?.providers?.length ?? 0 }}
          </p>
        </div>
      </div>

      <!-- 平台能力概况条 -->
      <div class="flex flex-wrap items-center gap-2 border-t border-border-subtle pt-3">
        <span class="text-xs font-semibold text-ink-secondary">
          {{ t('social.tray.capabilitiesTitle') }}:
        </span>
        <template v-if="(capabilitiesQuery.data.value?.publishing?.providers?.length ?? 0) > 0">
          <UiTooltip
            v-for="cap in capabilitiesQuery.data.value?.publishing?.providers ?? []"
            :key="cap.provider"
            :text="
              t('social.tray.platformLimitsSummary', {
                chars: cap.limits.maxTextCodePoints,
                images: cap.limits.maxImages,
              })
            "
          >
            <UiBadge tone="neutral">
              <SocialPlatformIcon :provider="cap.provider" /> {{ providerLabel(cap.provider) }}
              <span class="gs-tabular opacity-80">
                ({{ cap.limits.maxTextCodePoints }})
              </span>
            </UiBadge>
          </UiTooltip>
        </template>
        <span v-else class="text-xs text-ink-muted">
          {{ t('social.tray.capabilitiesEmpty') }}
        </span>
      </div>
    </div>

    <!-- ================================================================ -->
    <!-- 子页签 1：发布台（compose）                                       -->
    <!-- ================================================================ -->
    <div
      v-if="activeTab === 'compose'"
      class="grid grid-cols-1 gap-5 lg:grid-cols-12"
      data-gs="social-compose-panel"
    >
      <!-- 左侧：目标账号多选 + TikTok 发布设置 -->
      <div class="min-w-0 space-y-4 lg:col-span-5">
        <div class="space-y-3.5 lg:border-r lg:border-border-subtle lg:pr-5">
          <div class="flex items-start justify-between gap-2">
            <div>
              <h2 class="text-sm font-semibold text-ink-primary">
                {{ t('social.compose.accountsTitle') }}
              </h2>
              <p class="mt-0.5 text-xs text-ink-secondary">
                {{ t('social.compose.accountsDesc') }}
              </p>
            </div>
            <UiBadge tone="info">
              {{ t('social.compose.selectedCount', { count: selectedAccountIds.length }) }}
            </UiBadge>
          </div>

          <!-- 平台筛选 -->
          <div class="flex flex-wrap gap-1.5">
            <UiButton
              v-for="pf in (['all', ...ALL_PROVIDERS] as const)"
              :key="pf"
              :variant="composeProviderFilter === pf ? 'secondary' : 'ghost'"
              size="xs"
              @click="composeProviderFilter = pf"
            >
              <SocialPlatformIcon v-if="pf !== 'all'" :provider="pf" />
              {{ pf === 'all' ? t('social.compose.filterAll') : providerLabel(pf) }}
            </UiButton>
          </div>

          <p v-if="accountsQuery.isLoading.value" class="py-6 text-center text-xs text-ink-muted">
            {{ t('social.accounts.loading') }}
          </p>

          <div
            v-else-if="filteredComposeAccounts.length === 0"
            class="gs-tray flex flex-col items-center justify-center px-4 py-8 text-center"
          >
            <GainosOpticalIcon name="social" :size="30" />
            <p class="mt-3 text-sm font-semibold text-ink-primary">
              {{ t('social.compose.noAccountsTitle') }}
            </p>
            <p class="mt-1 max-w-xs text-xs leading-relaxed text-ink-secondary">
              {{ t('social.compose.noAccountsDesc') }}
            </p>
            <UiButton
              variant="outline"
              size="xs"
              class="mt-3"
              @click="switchTab('accounts')"
            >
              {{ t('social.compose.goAccountsBtn') }}
            </UiButton>
          </div>

          <ul v-else class="space-y-2">
            <li v-for="acc in filteredComposeAccounts" :key="acc.id">
              <button
                type="button"
                :disabled="!isAccountSelectable(acc)"
                class="flex w-full items-center justify-between gap-3 rounded-sm border px-3.5 py-2.5 text-left transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-55"
                :class="
                  selectedAccountIds.includes(acc.id)
                    ? 'cursor-pointer border-brand-border bg-surface-active/85'
                    : 'cursor-pointer border-border-subtle bg-surface hover:border-border-default hover:bg-surface-hover'
                "
                :aria-pressed="selectedAccountIds.includes(acc.id)"
                @click="toggleComposeAccount(acc)"
              >
                <div class="min-w-0 space-y-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="truncate text-xs font-semibold text-ink-primary">
                      {{ acc.displayName }}
                    </span>
                    <span class="inline-flex items-center gap-1.5 text-xs font-medium text-ink-secondary"><SocialPlatformIcon :provider="acc.provider" /> {{ providerLabel(acc.provider) }}</span>
                  </div>
                  <div class="flex flex-wrap items-center gap-1.5">
                    <UiBadge v-if="acc.unbindPending" tone="warning">
                      {{ t('social.compose.accountUnbindPendingTag') }}
                    </UiBadge>
                    <UiBadge v-else-if="normalizeAccountStatus(acc.connectionStatus) === 'disabled'" tone="neutral">
                      {{ t('social.compose.accountDisabledTag') }}
                    </UiBadge>
                    <UiBadge
                      v-if="normalizeAccountStatus(acc.riskStatus) && normalizeAccountStatus(acc.riskStatus) !== 'normal'"
                      tone="danger"
                    >
                      {{ t('social.compose.accountRiskTag') }}
                    </UiBadge>
                  </div>
                </div>

                <span
                  class="inline-flex size-5 shrink-0 items-center justify-center rounded-xs border"
                  :class="
                    selectedAccountIds.includes(acc.id)
                      ? 'border-brand-vivid bg-brand-vivid text-cta-ink'
                      : 'border-border-default bg-surface'
                  "
                >
                  <Check v-if="selectedAccountIds.includes(acc.id)" class="size-3" />
                </span>
              </button>
            </li>
          </ul>
        </div>

        <!-- 可选 TikTok 隐私/评论设置（选中 TikTok 账号时出现） -->
        <p v-if="invalidLinkedInMedia" class="text-xs text-cinnabar-ink">{{ t('social.compose.linkedinMedia') }}</p>
        <div
          v-if="firstSelectedTikTokAccountId"
          class="space-y-3.5 lg:border-r lg:border-border-subtle lg:pr-5"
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

          <UiButton v-else-if="visibility.state === 'blocked'" variant="outline" @click="tiktokSettingsQuery.refetch()">
            {{ t('common.tiktokBlocked') }} {{ t('common.retry') }}
          </UiButton>
          <div v-else class="space-y-3">
            <div class="space-y-1.5">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('social.compose.tiktokPrivacy') }}
              </label>
              <UiSelect
                v-model="tiktokPrivacyLevel"
                :options="tiktokPrivacyOptions"
                class="w-full"
              />
            </div>

            <div class="flex flex-col gap-2 text-xs text-ink-primary">
              <label class="inline-flex cursor-pointer items-center gap-2">
                <input
                  v-model="tiktokDisableComment"
                  type="checkbox"
                  class="size-3.5 rounded-xs border-border-default accent-brand-vivid"
                />
                <span>{{ t('social.compose.tiktokDisableComment') }}</span>
              </label>
              <label class="inline-flex cursor-pointer items-center gap-2">
                <input
                  v-model="tiktokDisableDuet"
                  type="checkbox"
                  class="size-3.5 rounded-xs border-border-default accent-brand-vivid"
                />
                <span>{{ t('social.compose.tiktokDisableDuet') }}</span>
              </label>
              <label class="inline-flex cursor-pointer items-center gap-2">
                <input
                  v-model="tiktokDisableStitch"
                  type="checkbox"
                  class="size-3.5 rounded-xs border-border-default accent-brand-vivid"
                />
                <span>{{ t('social.compose.tiktokDisableStitch') }}</span>
              </label>
            </div>

            <p
              v-if="tiktokSettingsQuery.data.value?.maxVideoPostDurationSec"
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
        <section v-if="selectedAccounts.length && (composeText.trim() || composeAssets.length)"
          class="min-w-0 space-y-3 rounded-md border border-border-subtle bg-surface p-4">
          <h3 class="text-sm font-semibold text-ink-primary">{{ t('social.compose.livePreview') }}</h3>
          <div class="flex flex-wrap gap-3">
            <span v-for="account in selectedAccounts" :key="account.id"
              class="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-ink-secondary">
              <SocialPlatformIcon :provider="account.provider" />
              <span class="truncate">{{ account.displayName }}</span>
            </span>
          </div>
          <p v-if="composeText" class="max-h-52 overflow-auto text-sm whitespace-pre-wrap break-words text-ink-primary">{{ composeText }}</p>
          <div v-if="composeAssets.length" class="flex gap-2 overflow-x-auto">
            <template v-for="(asset, index) in composeAssets" :key="index">
              <img v-if="asset.kind === 'image' && asset.previewUrl" :src="asset.previewUrl" :alt="asset.fileName"
                loading="lazy" class="h-36 max-w-full shrink-0 rounded-sm bg-shell object-contain" />
              <span v-else class="shrink-0 text-xs text-ink-muted">{{ asset.fileName }}</span>
            </template>
          </div>
        </section>
      </div>

      <!-- 右侧：正文编排、素材上传、排期与 202 幂等发布 -->
      <div class="min-w-0 space-y-4 lg:col-span-7">
        <!-- 幂等结果未知横幅：严禁自动换新 key 重试 -->
        <div
          v-if="publishOutcomeUncertain"
          class="gs-card space-y-3 border-brass-border bg-brass-bg/70 p-4"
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

          <div class="flex flex-wrap items-center gap-2 rounded-sm bg-surface/90 px-3 py-2 text-xs">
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
              :loading="publishBatchMutation.isPending.value"
              @click="publishConfirmOpen = true"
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
            <UiButton variant="ghost" size="xs" @click="startFreshPublishIntent">
              {{ t('social.compose.startFreshKeyBtn') }}
            </UiButton>
          </div>
        </div>

        <!-- 正文与实时字数上限卡片 -->
        <div class="min-w-0 space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h2 class="text-sm font-semibold text-ink-primary">
              {{ t('social.compose.contentTitle') }}
            </h2>

            <div v-if="loadedDraft" class="flex items-center gap-2">
              <UiBadge tone="info">
                {{ t('social.compose.loadedFromDraft', { version: loadedDraft.resourceVersion }) }}
              </UiBadge>
              <UiButton variant="ghost" size="xs" @click="loadedDraft = null">
                <X class="size-3" />
                {{ t('social.compose.clearLoadedDraft') }}
              </UiButton>
            </div>
          </div>

          <div class="space-y-1.5">
            <label class="block text-xs font-medium text-ink-secondary" for="social-compose-text">
              {{ t('social.compose.textLabel') }}
            </label>
            <textarea
              id="social-compose-text"
              v-model="composeText"
              rows="6"
              :placeholder="t('social.compose.textPlaceholder')"
              class="w-full resize-y rounded-sm border border-border-default bg-surface px-3.5 py-2.5 text-sm leading-relaxed text-ink-primary placeholder:text-ink-muted shadow-warm-sm transition-colors duration-150 focus-visible:border-brand-vivid focus-visible:outline-none"
            />
          </div>

          <!-- 各平台实时字数计数 -->
          <div class="flex flex-wrap items-center gap-2">
            <span class="gs-tabular text-xs text-ink-muted">
              {{ t('social.compose.charLimitSummary', { count: composeCodePointCount }) }}
            </span>
            <div
              v-for="check in platformCharChecks"
              :key="check.provider"
              class="gs-tabular flex flex-wrap items-center gap-1.5 text-xs"
              :class="check.over ? 'text-cinnabar-ink' : 'text-ink-secondary'"
            >
              <SocialPlatformIcon :provider="check.provider" />
              {{
                check.over
                  ? t('social.compose.charLimitOver', {
                      provider: providerLabel(check.provider),
                      current: composeCodePointCount,
                      max: check.max,
                    })
                  : t('social.compose.charLimitOk', {
                      provider: providerLabel(check.provider),
                      current: composeCodePointCount,
                      max: check.max || '∞',
                    })
              }}
              <span v-if="check.max > 0" aria-hidden="true" class="h-1 w-16 overflow-hidden rounded-full bg-surface-subtle">
                <span class="block h-full rounded-full" :class="check.over ? 'bg-cinnabar-accent' : 'bg-brand-vivid'"
                  :style="{ width: Math.min(100, 100 * composeCodePointCount / check.max) + '%' }" />
              </span>
            </div>
          </div>

          <!-- 素材上传区（防 206 视频流风暴：视频仅展示占位卡 + 按需预览按钮） -->
          <div class="space-y-3 border-t border-border-subtle pt-4">
            <div class="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 class="text-xs font-semibold text-ink-primary">
                  {{ t('social.compose.mediaTitle') }}
                </h3>
                <p class="mt-0.5 text-[11px] text-ink-muted">
                  {{ t('social.compose.mediaDesc') }}
                </p>
              </div>

              <div>
                <input
                  ref="assetFileInputRef"
                  type="file"
                  accept="image/jpeg,image/png,image/webp,video/mp4"
                  multiple
                  class="hidden"
                  @change="handleAssetFileChange"
                />
                <UiButton
                  variant="outline"
                  size="xs"
                  :loading="uploadPhase !== 'idle'"
                  data-gs="social-upload-asset-btn"
                  @click="assetFileInputRef?.click()"
                >
                  <Upload class="size-3.5" />
                  {{
                    uploadPhase === 'hashing'
                      ? t('social.compose.hashingHint')
                      : uploadPhase === 'uploading'
                        ? t('social.compose.uploadingHint')
                        : t('social.compose.uploadBtn')
                  }}
                </UiButton>
              </div>
            </div>

            <div
              v-if="composeAssets.length === 0"
              class="gs-tray px-3.5 py-3 text-xs text-ink-muted"
            >
              {{ t('social.compose.supportedTypesHint') }}
            </div>

            <ul v-else class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <li
                v-for="asset in composeAssets"
                :key="asset.assetId"
                class="gs-tray flex flex-col justify-between gap-2.5 p-3"
              >
                <div class="flex items-start gap-2.5">
                  <img
                    v-if="asset.kind === 'image' && asset.previewUrl"
                    :src="asset.previewUrl"
                    :alt="asset.fileName"
                    loading="lazy"
                    class="size-12 shrink-0 rounded-sm border border-border-subtle object-cover"
                  />
                  <div
                    v-else
                    class="inline-flex size-12 shrink-0 items-center justify-center rounded-sm border border-border-subtle bg-surface text-brand-vivid"
                  >
                    <Film v-if="asset.kind === 'video'" class="size-5" />
                    <ImageIcon v-else class="size-5" />
                  </div>

                  <div class="min-w-0 flex-1">
                    <p class="truncate text-xs font-semibold text-ink-primary">
                      {{ asset.fileName }}
                    </p>
                    <div class="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-muted">
                      <UiBadge :tone="asset.kind === 'video' ? 'warning' : 'info'">
                        {{
                          asset.kind === 'video'
                            ? t('social.compose.videoBadge')
                            : t('social.compose.imageBadge')
                        }}
                      </UiBadge>
                      <span class="gs-tabular">{{ formatBytes(asset.byteLength) }}</span>
                      <span v-if="asset.durationMs" class="gs-tabular">
                        {{ formatDuration(asset.durationMs) }}
                      </span>
                    </div>
                  </div>
                </div>

                <div class="flex flex-wrap items-center justify-end gap-1.5">
                  <UiButton
                    v-if="asset.kind === 'video'"
                    variant="outline"
                    size="xs"
                    @click="openComposeVideoPreview(asset)"
                  >
                    <Play class="size-3" />
                    {{ t('social.compose.previewVideoBtn') }}
                  </UiButton>
                  <UiButton
                    variant="ghost"
                    size="xs"
                    class="text-cinnabar-ink"
                    :loading="removingAssetId === asset.assetId"
                    @click="handleRemoveComposeAsset(asset)"
                  >
                    <Trash2 class="size-3" />
                    {{ t('social.compose.removeAsset') }}
                  </UiButton>
                </div>
              </li>
            </ul>
          </div>

          <!-- 可选定时排期 -->
          <div class="space-y-2 border-t border-border-subtle pt-4">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <label
                class="inline-flex items-center gap-1.5 text-xs font-semibold text-ink-primary"
                for="social-compose-schedule"
              >
                <CalendarClock class="size-3.5 text-brand-vivid" />
                {{ t('social.compose.scheduleLabel') }}
              </label>
              <UiButton
                v-if="composeScheduleLocal"
                variant="ghost"
                size="xs"
                @click="composeScheduleLocal = ''"
              >
                {{ t('social.compose.clearSchedule') }}
              </UiButton>
            </div>
            <UiInput
              id="social-compose-schedule"
              v-model="composeScheduleLocal"
              type="datetime-local"
              class="max-w-xs"
            />
            <p class="text-[11px] text-ink-muted">
              {{ t('social.compose.scheduleHint') }}
            </p>
          </div>

          <!-- 底部提交栏：存为草稿 / 202 幂等发布 -->
          <div
            class="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-4"
          >
            <span class="gs-tabular text-[11px] text-ink-muted">
              {{ t('social.compose.idempotencyKeyLabel') }}: {{ publishIdempotencyKey.slice(0, 18) }}…
            </span>

            <div class="flex flex-wrap items-center gap-2">
              <UiButton
                variant="outline"
                size="sm"
                :loading="saveComposeDraftMutation.isPending.value"
                :disabled="
                  !composeText.trim() &&
                  composeAssets.length === 0 &&
                  selectedAccountIds.length === 0
                "
                data-gs="social-save-draft-btn"
                @click="saveComposeDraftMutation.mutate()"
              >
                <FileEdit class="size-3.5" />
                {{
                  saveComposeDraftMutation.isPending.value
                    ? t('social.compose.savingDraft')
                    : t('social.compose.saveDraftBtn')
                }}
              </UiButton>

              <p v-if="publishProblem" role="alert" class="text-xs text-cinnabar-ink">{{ publishProblem }}</p>
              <UiButton
                variant="primary"
                size="sm"
                :loading="publishBatchMutation.isPending.value"
                :disabled="selectedAccountIds.length === 0 || hasOverLimitText || invalidLinkedInMedia || !!publishProblem"
                data-gs="social-submit-publish-btn"
                @click="publishConfirmOpen = true"
              >
                <Send class="size-3.5" />
                {{
                  publishBatchMutation.isPending.value
                    ? t('social.compose.publishing')
                    : t('social.compose.publishBtn')
                }}
              </UiButton>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- ================================================================ -->
    <!-- 子页签 2：草稿箱（drafts）                                        -->
    <!-- ================================================================ -->
    <div v-else-if="activeTab === 'drafts'" class="space-y-4" data-gs="social-drafts-panel">
      <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 class="text-base font-semibold text-ink-primary">
            {{ t('social.drafts.title') }}
          </h2>
          <p class="mt-0.5 text-xs text-ink-secondary">
            {{ t('social.drafts.subtitle') }}
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <UiBadge tone="neutral">
            {{ t('social.drafts.totalBadge', { total: draftsListQuery.data.value?.total ?? allDrafts.length }) }}
          </UiBadge>

        </div>
      </div>

      <!-- 搜索与筛选条 -->
      <div class="flex flex-col gap-3 border-b border-border-subtle pb-3 md:flex-row md:items-center md:justify-between">
        <div class="relative w-full md:max-w-sm">
          <UiInput
            v-model="draftSearch"
            :placeholder="t('social.drafts.searchPlaceholder')"
            class="h-8.5 pl-8 text-xs"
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
            <SocialPlatformIcon v-if="pf !== 'all'" :provider="pf" />
            {{ pf === 'all' ? t('social.providers.all') : providerLabel(pf) }}
          </UiButton>
        </div>
      </div>

      <p v-if="draftsListQuery.isLoading.value" class="py-10 text-center text-xs text-ink-muted">
        {{ t('social.drafts.loading') }}
      </p>

      <div
        v-else-if="allDrafts.length === 0"
        class="gs-card flex flex-col items-center justify-center px-6 py-14 text-center"
      >
        <GainosOpticalIcon name="catalog" :size="36" />
        <p class="mt-3 text-sm font-semibold text-ink-primary">
          {{ t('social.drafts.emptyTitle') }}
        </p>
        <p class="mt-1 max-w-md text-xs leading-relaxed text-ink-secondary">
          {{ t('social.drafts.emptyDesc') }}
        </p>
        <UiButton variant="outline" size="sm" class="mt-4" @click="openCreateDraftDrawer">
          <Plus class="size-3.5" />
          {{ t('social.drafts.emptyCreateBtn') }}
        </UiButton>
      </div>

      <div v-else class="divide-y divide-border-subtle">
        <article
          v-for="draft in allDrafts"
          :key="draft.draftId"
          class="flex flex-col justify-between gap-3.5 py-4 lg:grid lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center"
        >
          <div class="space-y-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex flex-wrap items-center gap-1.5">
                <template v-if="draft.providers.length > 0">
                  <UiBadge v-for="p in draft.providers" :key="p" tone="neutral">
                    <SocialPlatformIcon :provider="p" />
                    {{ providerLabel(p) }}
                  </UiBadge>
                </template>
                <UiBadge v-else tone="neutral">
                  {{ t('social.drafts.providersEmpty') }}
                </UiBadge>
                <UiBadge tone="neutral">
                  {{ t('social.drafts.versionTag', { version: draft.resourceVersion }) }}
                </UiBadge>
              </div>
              <span class="gs-tabular text-[11px] text-ink-muted">
                {{ t('social.drafts.updatedAt', { time: formatDateTime(draft.updatedAt) }) }}
              </span>
            </div>

            <p class="line-clamp-3 text-sm leading-relaxed text-ink-primary">
              {{ draft.commonText || '—' }}
            </p>

            <!-- 轻量素材汇总（列表卡片仅展示元信息，绝不自动拉流） -->
            <div class="flex flex-wrap items-center gap-2 text-[11px] text-ink-secondary">
              <UiBadge v-if="draft.assets.length > 0" tone="neutral">
                {{ t('social.drafts.assetsCount', { count: draft.assets.length }) }}
              </UiBadge>
              <UiBadge
                v-if="draft.assets.some((a) => a.kind === 'video')"
                tone="warning"
              >
                <Film class="size-3" />
                {{
                  t('social.drafts.videoAssetsCount', {
                    count: draft.assets.filter((a) => a.kind === 'video').length,
                  })
                }}
              </UiBadge>
              <span v-if="draft.updatedByName" class="text-ink-muted">
                {{ t('social.drafts.updatedBy', { name: draft.updatedByName }) }}
              </span>
            </div>
          </div>

          <div class="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle pt-3 lg:border-0 lg:pt-0">
            <UiButton variant="secondary" size="xs" @click="loadDraftIntoCompose(draft)">
              <Send class="size-3" />
              {{ t('social.drafts.loadToComposeBtn') }}
            </UiButton>
            <UiButton variant="outline" size="xs" @click="openEditDraftDrawer(draft)">
              <FileEdit class="size-3" />
              {{ t('social.drafts.editBtn') }}
            </UiButton>
            <UiButton
              variant="ghost"
              size="xs"
              class="text-cinnabar-ink"
              @click="pendingDeleteDraft = draft"
            >
              <Trash2 class="size-3" />
              {{ t('social.drafts.deleteBtn') }}
            </UiButton>
          </div>
        </article>
      </div>

      <div v-if="nextDraftsCursor" class="flex justify-center">
        <UiButton
          variant="outline"
          size="sm"
          :loading="loadingMoreDrafts"
          @click="loadMoreDrafts"
        >
          {{ t('social.drafts.loadMore') }}
        </UiButton>
      </div>
    </div>

    <!-- ================================================================ -->
    <!-- 子页签 3：发布记录（history）                                     -->
    <!-- ================================================================ -->
    <div v-else-if="activeTab === 'history'" class="space-y-4" data-gs="social-history-panel">
      <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 class="text-base font-semibold text-ink-primary">
            {{ t('social.history.title') }}
          </h2>
          <p class="mt-0.5 text-xs text-ink-secondary">
            {{ t('social.history.subtitle') }}
          </p>
        </div>

        <UiButton
          variant="secondary"
          size="sm"
          :loading="checkPresenceMutation.isPending.value"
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

      <!-- 状态视图 & 平台筛选条 -->
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle pb-3">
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
        </div>

        <div class="flex flex-wrap items-center gap-1.5">
          <UiButton size="xs" :variant="deletedOnly ? 'secondary' : 'ghost'" @click="deletedOnly = !deletedOnly">
            {{ t('common.deletedPosts') }}
          </UiButton>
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
            <SocialPlatformIcon v-if="pf !== 'all'" :provider="pf" />
            {{ pf === 'all' ? t('social.providers.all') : providerLabel(pf) }}
          </UiButton>
        </div>
      </div>

      <p v-if="publishTasksQuery.isLoading.value" class="py-10 text-center text-xs text-ink-muted">
        {{ t('social.history.loading') }}
      </p>

      <div
        v-else-if="allTasks.length === 0"
        class="gs-card flex flex-col items-center justify-center px-6 py-14 text-center"
      >
        <GainosOpticalIcon name="proof" :size="36" />
        <p class="mt-3 text-sm font-semibold text-ink-primary">
          {{ t('social.history.emptyTitle') }}
        </p>
        <p class="mt-1 max-w-md text-xs leading-relaxed text-ink-secondary">
          {{ t('social.history.emptyDesc') }}
        </p>
        <UiButton variant="outline" size="sm" class="mt-4" @click="switchTab('compose')">
          <Send class="size-3.5" />
          {{ t('social.history.emptyGoComposeBtn') }}
        </UiButton>
      </div>

      <div v-else class="space-y-3">
        <article
          v-for="task in allTasks"
          :key="task.taskId"
          class="space-y-3 border-b border-border-subtle py-4"
        >
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="inline-flex items-center gap-1.5 text-xs font-medium text-ink-secondary"><SocialPlatformIcon :provider="String(task.provider)" /> {{ providerLabel(String(task.provider)) }}</span>
                <span class="truncate text-xs font-semibold text-ink-primary">
                  {{ taskAccountLabel(task) }}
                </span>
                <UiBadge :tone="taskStatusBadge(task.status).tone" dot>
                  {{ taskStatusBadge(task.status).label }}
                </UiBadge>
                <UiBadge v-if="taskDeleteState(task)" tone="warning">
                  {{ deleteStateLabel(taskDeleteState(task)!) }}
                </UiBadge>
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

              <p v-if="task.textPreview" class="line-clamp-2 text-xs leading-relaxed text-ink-secondary">
                {{ task.textPreview }}
              </p>

              <!-- 视频贴轻占位说明（列表仅展示元信息，绝不自动拉流） -->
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

            <span class="gs-tabular shrink-0 text-[11px] text-ink-muted">
              {{ formatDateTime(task.updatedAt || task.createdAt) }}
            </span>
          </div>

          <!-- 指标摘要芯片（若有） -->
          <div
            v-if="taskMetricsSummary(task)"
            class="flex flex-wrap items-center gap-2 text-[11px] text-ink-secondary"
          >
            <UiBadge v-if="typeof taskMetricsSummary(task)?.viewsCount === 'number'" tone="neutral">
              {{ t('social.history.metricsViews', { count: taskMetricsSummary(task)?.viewsCount }) }}
            </UiBadge>
            <UiBadge v-if="typeof taskMetricsSummary(task)?.likesCount === 'number'" tone="neutral">
              {{ t('social.history.metricsLikes', { count: taskMetricsSummary(task)?.likesCount }) }}
            </UiBadge>
            <UiBadge v-if="typeof taskMetricsSummary(task)?.commentsCount === 'number'" tone="neutral">
              {{
                t('social.history.metricsComments', {
                  count: taskMetricsSummary(task)?.commentsCount,
                })
              }}
            </UiBadge>
            <UiBadge v-if="typeof taskMetricsSummary(task)?.sharesCount === 'number'" tone="neutral">
              {{ t('social.history.metricsShares', { count: taskMetricsSummary(task)?.sharesCount }) }}
            </UiBadge>
          </div>

          <!-- 单条任务操作栏 -->
          <div class="flex flex-wrap items-center gap-2 border-t border-border-subtle pt-3">
            <UiButton v-if="task.provider !== 'linkedin'" variant="secondary" size="xs" @click="openTaskCommentsDrawer(task)">
              <BarChart3 class="size-3.5" />
              {{ t('social.history.openDetailsBtn') }}
            </UiButton>

            <a
              v-if="taskPublicUrl(task)"
              :href="safeExternalHref(taskPublicUrl(task)!)"
              target="_blank"
              rel="noopener noreferrer"
              class="inline-flex h-7 items-center gap-1 rounded-sm border border-border-default bg-surface px-2.5 text-xs font-medium text-ink-primary transition-colors duration-150 hover:bg-surface-hover"
            >
              <ExternalLink class="size-3" />
              {{ t('social.history.openPublicUrl') }}
            </a>

            <UiButton
              variant="outline"
              size="xs"
              v-if="canManage(task)"
              :loading="actingTaskKey === `${task.taskId}:reconcile`"
              @click="runSingleTaskAction(task, 'reconcile')"
            >
              <RefreshCw class="size-3" />
              {{ t('social.history.reconcileBtn') }}
            </UiButton>

            <UiButton
              v-if="canManage(task) && canWithdrawTask(task)"
              variant="outline"
              size="xs"
              :loading="actingTaskKey === `${task.taskId}:withdraw`"
              @click="runSingleTaskAction(task, 'withdraw')"
            >
              <RotateCcw class="size-3" />
              {{ t('social.history.withdrawBtn') }}
            </UiButton>

            <SocialHistoryPane :task="task" :can-manage="canManage(task)" :deleted="deletedOnly"
              :busy="!!actingTaskKey" @delete="pendingDeletePostTask = task"
              @undo="runSingleTaskAction(task, 'manualDelete')" />
          </div>
        </article>
      </div>

      <div v-if="nextTasksCursor" class="flex justify-center">
        <UiButton
          variant="outline"
          size="sm"
          :loading="loadingMoreTasks"
          @click="loadMoreTasks"
        >
          {{ t('social.history.loadMore') }}
        </UiButton>
      </div>
    </div>

    <!-- ================================================================ -->
    <!-- 子页签 4：账号管理（Admin 专属零 403 裁剪）                       -->
    <!-- ================================================================ -->
    <div v-else class="space-y-4" data-gs="social-accounts-panel">
      <div>
        <h2 class="text-base font-semibold text-ink-primary">
          {{ t('social.accounts.title') }}
        </h2>
        <p class="mt-0.5 text-xs text-ink-secondary">
          {{ t('social.accounts.subtitle') }}
        </p>
      </div>

      <!-- Admin 专属连接入口（Member 彻底不渲染，零 403） -->
      <div
        v-if="isAdmin"
        class="space-y-3 border-b border-border-subtle pb-4"
        data-gs="social-admin-connect-box"
      >
        <div>
          <h3 class="text-sm font-semibold text-ink-primary">
            {{ t('social.accounts.adminConnectTitle') }}
          </h3>
          <p class="mt-0.5 text-xs text-ink-secondary">
            {{ t('social.accounts.adminConnectDesc') }}
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <UiButton
            v-for="provider in ALL_PROVIDERS"
            :key="provider"
            variant="outline"
            size="sm"
            :loading="startingProvider === provider"
            data-gs="social-connect-provider"
            @click="handleStartConnect(provider)"
          >
            <SocialPlatformIcon :provider="provider" />
            {{ t('social.accounts.connectProviderBtn', { provider: providerLabel(provider) }) }}
          </UiButton>
        </div>
      </div>

      <!-- Member 只读提示卡（严禁触发任何 Admin 写接口） -->
      <div
        v-else
        class="gs-tray flex items-start gap-3 p-4"
        data-gs="social-member-readonly-banner"
      >
        <GainosOpticalIcon name="shield" :size="22" />
        <div class="min-w-0 space-y-1">
          <p class="text-xs font-semibold text-ink-primary">
            {{ t('social.accounts.memberReadonlyTitle') }}
          </p>
          <p class="text-xs leading-relaxed text-ink-secondary">
            {{ t('social.accounts.memberReadonlyDesc') }}
          </p>
        </div>
      </div>

      <p v-if="accountsQuery.isLoading.value" class="py-10 text-center text-xs text-ink-muted">
        {{ t('social.accounts.loading') }}
      </p>

      <div
        v-else-if="accountsList.length === 0"
        class="gs-card flex flex-col items-center justify-center px-6 py-14 text-center"
      >
        <GainosOpticalIcon name="web" :size="36" />
        <p class="mt-3 text-sm font-semibold text-ink-primary">
          {{ t('social.accounts.emptyTitle') }}
        </p>
        <p class="mt-1 max-w-md text-xs leading-relaxed text-ink-secondary">
          {{ isAdmin ? t('social.accounts.emptyDesc') : t('social.accounts.emptyMemberDesc') }}
        </p>
      </div>

      <div v-else class="divide-y divide-border-subtle">
        <article
          v-for="acc in accountsList"
          :key="acc.id"
          class="flex flex-col justify-between gap-3.5 py-4 lg:flex-row lg:items-center"
        >
          <div class="space-y-2.5">
            <div class="flex flex-wrap items-start justify-between gap-2">
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="inline-flex items-center gap-1.5 text-xs font-medium text-ink-secondary"><SocialPlatformIcon :provider="acc.provider" /> {{ providerLabel(acc.provider) }}</span>
                  <h3 class="truncate text-sm font-semibold text-ink-primary">
                    {{ acc.displayName }}
                  </h3>
                </div>
                <p
                  v-if="acc.externalIdentifier"
                  class="gs-tabular mt-1 truncate text-[11px] text-ink-muted"
                >
                  {{ t('social.accounts.externalIdLabel', { id: acc.externalIdentifier }) }}
                </p>
              </div>

              <UiBadge tone="neutral">
                {{ t('social.accounts.versionLabel', { version: acc.resourceVersion }) }}
              </UiBadge>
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
              class="gs-tray px-3 py-2 text-xs leading-relaxed text-ink-secondary"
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

    <!-- 草稿箱新建 / 编辑抽屉 -->
    <SocialDraftDrawer
      v-model:open="draftDrawerOpen"
      :draft="editingDraft"
      :accounts="accountsList"
    />

    <!-- 发布记录：帖子数据、评论树与 X 互动抽屉 -->
    <SocialCommentsDrawer
      v-model:open="commentsDrawerOpen"
      :task="commentsDrawerTask"
    />

    <!-- 草稿删除确认弹层 -->
    <UiDialog
      v-model:open="deleteDraftDialogOpen"
      :title="t('social.drafts.deleteConfirmTitle')"
      :description="
        t('social.drafts.deleteConfirmDesc', {
          version: pendingDeleteDraft?.resourceVersion ?? 1,
        })
      "
    >
      <p v-if="pendingDeleteDraft" class="gs-tray line-clamp-3 px-3.5 py-2.5 text-xs text-ink-secondary">
        {{ pendingDeleteDraft.commonText || pendingDeleteDraft.draftId }}
      </p>
      <template #footer>
        <UiButton variant="ghost" size="sm" @click="deleteDraftDialogOpen = false">
          {{ t('social.drafts.deleteCancelBtn') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="deleteDraftMutation.isPending.value"
          @click="deleteDraftMutation.mutate()"
        >
          {{ t('social.drafts.deleteConfirmBtn') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 平台删帖确认弹层 -->
    <UiDialog v-model:open="publishConfirmOpen" :title="t('social.compose.publishBtn')" :description="t('common.commercialNotice')">
      <div v-if="selectedProviders.includes('instagram')" class="space-y-2">
        <p>{{ t('common.instagramAi') }}</p>
        <p>{{ t('common.instagramPaid') }}</p>
      </div>
      <p v-if="publishProblem" role="alert">{{ publishProblem }}</p>
      <template #footer>
        <UiButton variant="outline" @click="publishConfirmOpen = false">{{ t('common.cancel') }}</UiButton>
        <UiButton :disabled="!!publishProblem" @click="confirmPublish">{{ t('common.confirm') }}</UiButton>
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
            :loading="refreshAttemptMutation.isPending.value"
            @click="refreshAttemptMutation.mutate()"
          >
            <RefreshCw class="size-3" />
            {{ t('social.accounts.refreshAttemptBtn') }}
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

        <div class="flex flex-wrap items-center gap-2">
          <UiButton
            variant="primary"
            size="sm"
            :disabled="isTerminalAttemptStatus(activeAttempt.status)"
            @click="openAttemptAuthorizeWindow"
          >
            <ExternalLink class="size-3.5" />
            {{ t('social.accounts.openAuthorizeBtn') }}
          </UiButton>
          <span
            v-if="!isTerminalAttemptStatus(activeAttempt.status)"
            class="text-[11px] text-ink-muted"
          >
            {{ t('social.accounts.pollingHint') }}
          </span>
        </div>

        <!-- 待选主页列表 -->
        <div class="space-y-2 border-t border-border-subtle pt-3">
          <p class="text-xs font-semibold text-ink-primary">
            {{
              t('social.accounts.destinationsTitle', {
                version: activeAttempt.snapshotVersion ?? 1,
              })
            }}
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
                :disabled="dest.alreadyConnected || (!!dest.availability && dest.availability !== 'available')"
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
        <UiButton
          variant="ghost"
          size="sm"
          :loading="cancelAttemptMutation.isPending.value"
          @click="cancelAttemptMutation.mutate()"
        >
          {{ t('social.accounts.cancelAttemptBtn') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :disabled="activeAttempt?.status !== 'destination_selection_required' || selectedDestinationIds.length === 0"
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
      :description="
        t('social.accounts.disableConfirmDesc', {
          version: pendingDisableAccount?.resourceVersion ?? 1,
        })
      "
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
      :description="
        t('social.accounts.unbindConfirmDesc', {
          version: pendingUnbindAccount?.resourceVersion ?? 1,
        })
      "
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
