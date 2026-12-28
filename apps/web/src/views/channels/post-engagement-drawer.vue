<script lang="ts" setup>
import type {
  CommentActionVerb,
  PostAnalyticsDetail,
  PostCommentItem,
  PublishRow,
  PublishTask,
  XEngagementKind,
  XEngagementsResult,
} from '#/api/channels';

import { computed, onUnmounted, ref, shallowRef, watch } from 'vue';
import {
  Alert,
  Button,
  Checkbox,
  Collapse,
  CollapsePanel,
  Modal,
  Popconfirm,
  Switch,
  TabPane,
  Tabs,
  Tag,
  Tooltip,
} from 'ant-design-vue';

import { channelError, channelErrorCode, channelsApi } from '#/api/channels';
import GsDrawer from '#/components/gainos/ui/gs-drawer.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { $t } from '#/locales';
import { useSocialPublishQueueStore } from '#/stores/social-publish-queue';
import { newAttemptId } from '#/utils/attempt-id';
import ChannelPlatformIcon from '#/views/settings/channel-platform-icon.vue';
import { preferences } from '@vben/preferences';

import { summarizePlatformOptions } from './publish-shared';

defineOptions({ name: 'PostEngagementDrawer' });

const props = withDefaults(
  defineProps<{
    accountName: string;
    initialTab?: 'analytics' | 'comments' | 'details';
    isAdmin: boolean;
    refreshSignal: number;
    task: null | PublishRow | PublishTask;
    taskLoadError?: string;
    taskLoading?: boolean;
  }>(),
  {
    initialTab: 'analytics',
    taskLoadError: '',
    taskLoading: false,
  },
);

const open = defineModel<boolean>('open', { default: false });
const emit = defineEmits<{ updated: [taskId: string] }>();

type CoreMetricKey = 'commentsCount' | 'likesCount' | 'reachCount' | 'savesCount' | 'sharesCount' | 'viewsCount';

const activeTab = ref<'analytics' | 'comments' | 'details'>('analytics');
const analytics = shallowRef<null | PostAnalyticsDetail>(null);
const loadingAnalytics = ref(false);
const refreshing = ref(false);
const syncingInsights = ref(false);
const analyticsError = ref('');
const analyticsReadError = ref('');
const trendMetric = ref<CoreMetricKey>('viewsCount');

// X Engagements
const xKind = ref<XEngagementKind>('liking_users');
const xEngagements = shallowRef<null | XEngagementsResult>(null);
const xError = ref('');
const xBudgetUntil = ref(0);
const loadingXEngagements = ref(false);
const loadingMoreXEngagements = ref(false);

// Comments state
const comments = ref<PostCommentItem[]>([]);
const commentsNextCursor = ref<null | string>(null);
const loadingComments = ref(false);
const loadingMoreComments = ref(false);
const includeHidden = ref(true);
const commentsError = ref('');
const commentsReadError = ref('');
const commentsNotice = ref('');

// Top-level composer
const newCommentText = ref('');
const submittingComment = ref(false);

// Inline reply state
const replyingToId = ref<null | string>(null);
const replyText = ref('');
const submittingReply = ref(false);

// Inline edit state (Facebook admin)
const editingCommentId = ref<null | string>(null);
const editText = ref('');

// Action busy indicator
const actingCommentId = ref<null | string>(null);
const togglingCommentsEnabled = ref(false);

// Nested replies map
const expandedReplies = ref<Record<string, boolean>>({});
const repliesByParent = ref<Record<string, PostCommentItem[]>>({});
const loadingReplies = ref<Record<string, boolean>>({});
const replyCursors = ref<Record<string, null | string>>({});

// Instagram Private Reply Modal
const privateReplyTarget = shallowRef<null | PostCommentItem>(null);
const privateReplyMessage = ref('');
const privateReplyButtons = ref<Array<{ title: string; url: string }>>([]);
const sendingPrivateReply = ref(false);
const privateReplyError = ref('');

// GET 仅回读本地缓存，含 X。同步平台的 POST 只由用户点击触发。
const nowMs = ref(Date.now());
let timer: null | ReturnType<typeof setInterval> = null;
let autoPollTimer: null | ReturnType<typeof setInterval> = null;

function ensureTicker() {
  if (timer !== null) return;
  timer = setInterval(() => {
    nowMs.value = Date.now();
  }, 1000);
}
function stopTicker() {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}
function stopAutoPoll() {
  if (autoPollTimer !== null) {
    clearInterval(autoPollTimer);
    autoPollTimer = null;
  }
}
function startAutoPoll() {
  if (blocked.value || autoPollTimer !== null || !open.value || !taskId.value || isDeleted.value || deletionPending.value) return;
  autoPollTimer = setInterval(() => {
    if (!open.value || !taskId.value || isDeleted.value || document.hidden) return;
    void refreshCachedData();
  }, 60_000);
}
onUnmounted(() => {
  invalidateSession();
  stopTicker();
  stopAutoPoll();
});

const publishQueue = useSocialPublishQueueStore();
const blocked = computed(() => publishQueue.sessionChecking || publishQueue.sessionInvalidated);
const taskId = computed(() => publishQueue.sessionInvalidated ? null : props.task?.taskId ?? null);
const isDeleted = computed(() => Boolean(props.task?.deletedAt)
  || ['deleted', 'deleted_missing', 'manual_deleted'].includes(props.task?.deleteState ?? ''));
const deletionPending = computed(() => props.task?.deleteState === 'deleting' || props.task?.deleteErrorCode === 'DELETE_IDENTITY_CHANGED');
// A live metrics check remains available to resolve a lost deletion receipt.
const deletionUnknown = computed(() => props.task?.deleteState === 'delete_failed'
  && ['DELETE_RESULT_UNKNOWN', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_RESPONSE_TOO_LARGE'].includes(props.task.deleteErrorCode ?? ''));
const readOnly = computed(() => blocked.value || !open.value || props.task?.status !== 'succeeded' || isDeleted.value
  || deletionPending.value || props.taskLoading || Boolean(props.taskLoadError));
const taskDetailsText = computed(() => {
  const t = props.task as null | PublishTask;
  return typeof t?.text === 'string' ? t.text : '';
});
const taskCreatedAt = computed(() => {
  const t = props.task as null | PublishTask;
  return typeof t?.createdAt === 'string' ? t.createdAt : '';
});
const taskAssetIds = computed<string[]>(() => {
  const t = props.task as null | PublishTask;
  return Array.isArray(t?.assetIds) ? t.assetIds : [];
});
const taskContentTypeLabel = computed(() => {
  switch (props.task?.contentType) {
    case 'photos': {
      return $t('gainosChannels.history.contentTypePhotos');
    }
    case 'video': {
      return $t('gainosChannels.history.contentTypeVideo');
    }
    default: {
      return $t('gainosChannels.history.contentTypeText');
    }
  }
});
const taskOptionChips = computed(() =>
  props.task ? summarizePlatformOptions(props.task.provider, props.task.platformOptions, true) : [],
);
const provider = computed(() => props.task?.provider);

const cooldownSeconds = computed(() => {
  const until = analytics.value?.sync.cooldownUntil;
  if (!until) return 0;
  const diff = Math.ceil((new Date(until).getTime() - nowMs.value) / 1000);
  return diff > 0 ? diff : 0;
});

const xEngagementCooldownSeconds = computed(() => {
  const until = xEngagements.value?.nextSyncAllowedAt;
  const earliest = Math.max(xBudgetUntil.value, until ? Date.parse(until) : 0);
  const diff = Math.ceil((earliest - nowMs.value) / 1000);
  return diff > 0 ? diff : 0;
});

watch([cooldownSeconds, xEngagementCooldownSeconds, open], ([sec, xSec, isOpen]) => {
  if ((sec > 0 || xSec > 0) && isOpen) ensureTicker();
  else stopTicker();
});

const drawerTitle = computed(() => {
  const p = provider.value ? platformLabel(provider.value) : '';
  return props.accountName ? `${props.accountName} · ${p}` : $t('gainosChannels.engagement.drawerTitle');
});

const drawerSubtitle = computed(() => {
  const parts: string[] = [];
  if (analytics.value?.publishedAt) parts.push(formatDate(analytics.value.publishedAt));
  if (analytics.value?.sync.asOf) {
    parts.push($t('gainosChannels.engagement.lastUpdated', { time: formatDate(analytics.value.sync.asOf) }));
  } else if (analytics.value) {
    parts.push($t('gainosChannels.engagement.pendingSync'));
  }
  return parts.join(' · ');
});

const tiktokMissingComments = computed(() => {
  const a = analytics.value;
  return a?.provider === 'tiktok'
    && a.accountCapabilities.length > 0
    && !a.accountCapabilities.includes('comments');
});

const commentsEnabledValue = computed(() => {
  const raw = analytics.value?.platformMetrics?.commentsEnabled;
  return raw === false ? false : true;
});

const canInteract = computed(() => !readOnly.value && !deletionUnknown.value && analytics.value?.accountStatus === 'connected'
  && Boolean(analytics.value.upstreamPostId)
  && analytics.value.sync.status !== 'reauth_required' && !tiktokMissingComments.value);
const canComment = computed(() => canInteract.value && (provider.value !== 'instagram' || commentsEnabledValue.value));
const writing = computed(() => Boolean(submittingComment.value || submittingReply.value || actingCommentId.value
  || sendingPrivateReply.value || togglingCommentsEnabled.value));

const coreCards = computed<Array<{ key: CoreMetricKey; label: string; missingReason: null | string; value: null | number }>>(() => {
  const core = analytics.value?.core;
  const missing = analytics.value?.missingFields ?? {};
  return [
    { key: 'viewsCount', label: $t('gainosChannels.engagement.metrics.views'), value: core?.viewsCount ?? null, missingReason: translateMissingReason(missing.views ?? missing.impressions ?? null) },
    { key: 'reachCount', label: $t('gainosChannels.engagement.metrics.reach'), value: core?.reachCount ?? null, missingReason: translateMissingReason(missing.reach ?? null) },
    { key: 'likesCount', label: $t('gainosChannels.engagement.metrics.likes'), value: core?.likesCount ?? null, missingReason: translateMissingReason(missing.likes ?? null) },
    { key: 'commentsCount', label: $t('gainosChannels.engagement.metrics.comments'), value: core?.commentsCount ?? null, missingReason: translateMissingReason(missing.comments ?? null) },
    { key: 'sharesCount', label: $t('gainosChannels.engagement.metrics.shares'), value: core?.sharesCount ?? null, missingReason: translateMissingReason(missing.shares ?? null) },
    { key: 'savesCount', label: $t('gainosChannels.engagement.metrics.saves'), value: core?.savesCount ?? null, missingReason: translateMissingReason(missing.saves ?? null) },
  ];
});

// Trend sparkline geometry (zero external dependency, 0-baseline & time-proportional X-axis)
const hoveredPointIdx = ref<null | number>(null);

function niceChartMax(rawMax: number): number {
  if (!Number.isFinite(rawMax) || rawMax <= 0) return 4;
  if (rawMax <= 4) return Math.max(2, Math.ceil(rawMax / 2) * 2);
  const magnitude = 10 ** Math.floor(Math.log10(rawMax));
  const normalized = rawMax / magnitude;
  let ceiling = 10;
  if (normalized <= 1.2) ceiling = 1.2;
  else if (normalized <= 1.6) ceiling = 1.6;
  else if (normalized <= 2) ceiling = 2;
  else if (normalized <= 3) ceiling = 3;
  else if (normalized <= 4) ceiling = 4;
  else if (normalized <= 5) ceiling = 5;
  else if (normalized <= 6) ceiling = 6;
  else if (normalized <= 8) ceiling = 8;
  const result = Math.ceil(ceiling * magnitude);
  return result % 2 === 0 ? result : result + 1;
}

const trendSeries = computed(() => {
  const history = analytics.value?.history ?? [];
  const key = trendMetric.value;
  const recorded = history
    .map((pt) => ({ bucketAt: pt.bucketAt, value: pt[key], isOrigin: false }))
    .filter((pt): pt is { bucketAt: string; value: number; isOrigin: boolean } => pt.value !== null)
    .sort((a, b) => Date.parse(a.bucketAt) - Date.parse(b.bucketAt));
  if (recorded.length === 0) return [];
  const publishedAt = analytics.value?.publishedAt;
  if (publishedAt) {
    const pubTs = Date.parse(publishedAt);
    const firstTs = Date.parse(recorded[0]!.bucketAt);
    if (!Number.isNaN(pubTs) && !Number.isNaN(firstTs) && pubTs < firstTs) {
      return [{ bucketAt: publishedAt, value: 0, isOrigin: true }, ...recorded];
    }
  }
  return recorded;
});

const sparklinePath = computed(() => {
  const pts = trendSeries.value;
  if (pts.length < 1) return null;
  const width = 560;
  const height = 136;
  const rawMax = Math.max(0, ...pts.map((p) => p.value));
  const yMax = niceChartMax(rawMax);
  const padLeft = Math.max(36, Math.ceil(formatNumber(yMax).length * 6.8 + 10));
  const padRight = 12;
  const padTop = 14;
  const padBottom = 14;
  const plotWidth = width - padLeft - padRight;
  const plotHeight = height - padTop - padBottom;
  const startTs = Date.parse(pts[0]!.bucketAt);
  const endTs = Date.parse(pts.at(-1)!.bucketAt);
  const timeSpan = Math.max(1, endTs - startTs);

  const coords = pts.map((p, idx) => {
    const ts = Date.parse(p.bucketAt);
    const ratio = pts.length === 1
      ? 0.5
      : (Number.isFinite(ts) && endTs > startTs
          ? (ts - startTs) / timeSpan
          : idx / (pts.length - 1));
    const x = padLeft + ratio * plotWidth;
    const y = height - padBottom - (p.value / yMax) * plotHeight;
    return {
      x: Number(x.toFixed(1)),
      y: Number(y.toFixed(1)),
      value: p.value,
      bucketAt: p.bucketAt,
      isOrigin: p.isOrigin,
    };
  });
  const baseY = height - padBottom;
  const line = coords.length >= 2
    ? coords.map((c, idx) => `${idx === 0 ? 'M' : 'L'}${c.x},${c.y}`).join(' ')
    : '';
  const area = coords.length >= 2
    ? `${line} L${coords.at(-1)!.x},${baseY} L${coords[0]!.x},${baseY} Z`
    : '';
  const ticks = [yMax, yMax / 2, 0].map((val) => ({
    value: val,
    y: Number((height - padBottom - (val / yMax) * plotHeight).toFixed(1)),
  }));
  return { area, baseY, coords, height, line, padLeft, padRight, padTop, ticks, width, yMax };
});

const selectedTrendCard = computed(() =>
  coreCards.value.find((card) => card.key === trendMetric.value) ?? null,
);

function handleTrendPointerMove(event: MouseEvent) {
  const path = sparklinePath.value;
  if (!path || path.coords.length === 0) return;
  const svg = event.currentTarget as SVGSVGElement | null;
  if (!svg) return;
  const rect = svg.getBoundingClientRect();
  if (rect.width <= 0) return;
  const svgX = ((event.clientX - rect.left) / rect.width) * path.width;
  let nearestIdx = 0;
  let nearestDist = Infinity;
  for (let i = 0; i < path.coords.length; i += 1) {
    const dist = Math.abs(path.coords[i]!.x - svgX);
    if (dist < nearestDist) {
      nearestDist = dist;
      nearestIdx = i;
    }
  }
  hoveredPointIdx.value = nearestIdx;
}

const activeTrendPoint = computed(() => {
  const path = sparklinePath.value;
  if (!path || path.coords.length === 0) return null;
  const idx = hoveredPointIdx.value;
  if (idx !== null && idx >= 0 && idx < path.coords.length) {
    return { idx, ...path.coords[idx]! };
  }
  const lastIdx = path.coords.length - 1;
  return { idx: lastIdx, ...path.coords[lastIdx]! };
});

watch([taskId, trendMetric], () => {
  hoveredPointIdx.value = null;
});

// Platform breakdown helpers
const tiktokSources = computed(() => {
  const raw = analytics.value?.platformMetrics?.impressionSources;
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is { rate: number; source: string } =>
    typeof x === 'object' && x !== null && typeof (x as { source?: unknown }).source === 'string' && typeof (x as { rate?: unknown }).rate === 'number',
  );
});

const tiktokAudiences = computed(() => {
  const raw = analytics.value?.platformMetrics?.audienceTypes;
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is { rate: number; type: string } =>
    typeof x === 'object' && x !== null && typeof (x as { type?: unknown }).type === 'string' && typeof (x as { rate?: unknown }).rate === 'number',
  );
});

function pmNumber(key: string): null | number {
  const val = analytics.value?.platformMetrics?.[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function formatNumber(value: null | number): string {
  if (value === null || value === undefined) return '—';
  return value.toLocaleString(preferences.app.locale);
}

function formatPercent(rate: null | number): string {
  if (rate === null || rate === undefined) return '—';
  const pct = rate <= 1 ? rate * 100 : rate;
  return `${pct.toFixed(1)}%`;
}

function normalizeLookupKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

const KNOWN_MISSING_REASONS = new Set(['not_supported', 'unavailable', 'pending', 'permission_required', 'requires_insights']);
const KNOWN_TRAFFIC_SOURCES = new Set([
  'for_you', 'follow', 'following', 'personal_profile', 'profile',
  'search', 'sound', 'direct_message', 'dm', 'hashtag', 'others', 'other',
]);
const KNOWN_AUDIENCE_TYPES = new Set([
  'new_viewer', 'new_viewers', 'return_viewer', 'returning_viewer', 'return_viewers',
  'follower_percent', 'follower', 'followers', 'non_follower_percent', 'non_follower', 'non_followers',
]);
const KNOWN_FB_REACTIONS = new Set(['like', 'love', 'care', 'haha', 'wow', 'sorry', 'sad', 'anger', 'angry']);
const KNOWN_FB_CLICKS = new Set(['link_clicks', 'photo_view', 'video_play', 'other_clicks']);

function translateMissingReason(raw: null | string): null | string {
  if (!raw) return null;
  const key = normalizeLookupKey(raw);
  if (KNOWN_MISSING_REASONS.has(key)) {
    return $t('gainosChannels.engagement.missingReasons.' + key);
  }
  return $t('gainosChannels.engagement.missingReasons.default');
}

function translateTrafficSource(raw: string): string {
  const key = normalizeLookupKey(raw);
  if (KNOWN_TRAFFIC_SOURCES.has(key)) {
    return $t('gainosChannels.engagement.trafficSources.' + key);
  }
  return $t('gainosChannels.engagement.trafficSources.other');
}

function translateAudienceType(raw: string): string {
  const key = normalizeLookupKey(raw);
  if (KNOWN_AUDIENCE_TYPES.has(key)) {
    return $t('gainosChannels.engagement.audienceTypes.' + key);
  }
  return raw;
}

function translateFbReaction(raw: string): string {
  const key = normalizeLookupKey(raw);
  if (KNOWN_FB_REACTIONS.has(key)) {
    return $t('gainosChannels.engagement.fbReactionTypes.' + key);
  }
  return raw;
}

function translateFbClick(raw: string): string {
  const key = normalizeLookupKey(raw);
  if (KNOWN_FB_CLICKS.has(key)) {
    return $t('gainosChannels.engagement.fbClickTypes.' + key);
  }
  return $t('gainosChannels.engagement.fbClickTypes.other_clicks');
}

function formatDurationSec(seconds: null | number): string {
  if (seconds === null || seconds === undefined) return '—';
  if (seconds < 60) return $t('gainosChannels.engagement.durationSec', { sec: seconds.toFixed(1) });
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return $t('gainosChannels.engagement.durationMinSec', { min: mins, sec: rem });
}

function formatCountdown(totalSec: number): string {
  const safe = Math.max(1, Math.ceil(totalSec));
  if (safe < 60) return $t('gainosChannels.engagement.countdownSec', { sec: safe });
  if (safe < 3600) {
    const mins = Math.floor(safe / 60);
    const secs = safe % 60;
    return $t('gainosChannels.engagement.countdownMinSec', { min: mins, sec: secs });
  }
  const hours = Math.floor(safe / 3600);
  const mins = Math.ceil((safe % 3600) / 60);
  return $t('gainosChannels.engagement.countdownHourMin', { hours, min: mins });
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat(preferences.app.locale, { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
}

function platformLabel(p: string): string {
  return $t('gainosChannels.platform.' + p);
}

function canLike(p: string): boolean {
  return p === 'facebook' || p === 'tiktok' || p === 'x';
}
function canHide(p: string): boolean {
  return props.isAdmin && (p === 'facebook' || p === 'instagram' || p === 'tiktok');
}
function canPin(p: string): boolean {
  return props.isAdmin && p === 'tiktok';
}
function canEdit(p: string): boolean {
  return props.isAdmin && p === 'facebook';
}
function canPrivateReply(comment: PostCommentItem): boolean {
  if (!canInteract.value || comment.provider !== 'instagram' || comment.taskId !== taskId.value
    || comment.privateRepliedAt || comment.isOwnComment) return false;
  const ageMs = Date.now() - new Date(comment.commentedAt).getTime();
  return ageMs >= 0 && ageMs <= 7 * 24 * 60 * 60 * 1000;
}
function canDelete(comment: PostCommentItem): boolean {
  if (!props.isAdmin) return false;
  if (comment.provider === 'tiktok' || comment.provider === 'x') return comment.isOwnComment;
  return true;
}

// 每次开关抽屉或切换帖子都是独立会话，包括关掉又重新打开同一条记录。
let session = 0;
let loginChecks = 0;
let analyticsReqSeq = 0;
let commentsReqSeq = 0;
let xEngReqSeq = 0;
let replyReqSeq = 0;
const replyRequests = new Map<string, number>();
const queuedReplyReads = new Set<string>();
// Scoped to this identity by the drawer component key. Never persist message bodies in browser storage.
const sendKeys = new Map<string, { key: string; taskId: string }>();
let readingCache = false;
let refreshQueued = false;

function invalidateSession() {
  session += 1;
  analyticsReqSeq += 1;
  commentsReqSeq += 1;
  xEngReqSeq += 1;
  replyRequests.clear();
  queuedReplyReads.clear();
  readingCache = false;
  refreshQueued = false;
}

function current(origin: number, id: string) {
  return origin === session && open.value && taskId.value === id;
}

function acceptAnalytics(result: PostAnalyticsDetail, id: string) {
  if (result.taskId !== id || result.provider !== provider.value || result.accountId !== props.task?.channelAccountId) {
    throw new Error('Analytics response mismatch');
  }
  nowMs.value = Date.now();
  analyticsReadError.value = '';
  analytics.value = result;
}

async function loadAnalytics(silentRefresh = false) {
  const id = taskId.value;
  if (blocked.value || !open.value || !id || refreshing.value || syncingInsights.value) return;
  const req = ++analyticsReqSeq;
  if (!silentRefresh) {
    loadingAnalytics.value = true;
    analyticsError.value = '';
  }
  try {
    const result = await channelsApi.postAnalytics(id);
    if (req !== analyticsReqSeq || taskId.value !== id) return;
    acceptAnalytics(result, id);
    if (result.provider === 'x' && !loadingXEngagements.value && !loadingMoreXEngagements.value) {
      await loadXEngagementsCache(xKind.value);
    }
  } catch (error) {
    if (req !== analyticsReqSeq || taskId.value !== id) return;
    if (!silentRefresh || !analytics.value) analyticsReadError.value = channelError(error);
  } finally {
    if (req === analyticsReqSeq) loadingAnalytics.value = false;
  }
}

function uniqueComments(items: PostCommentItem[]) {
  return [...new Map(items.map(item => [item.id, item])).values()];
}

// 缓存刷新保留已展开的页数。游标锚点被隐藏或删除时，改用当前筛选条件回读首页。
async function readThread(id: string, parentId: string | undefined, cursor: null | string, count: number, valid: () => boolean) {
  const items: PostCommentItem[] = [];
  const seen = new Set<string>();
  let next = cursor;
  do {
    if (next) seen.add(next);
    const limit = items.length ? Math.min(50, count - items.length) : Math.min(50, Math.max(parentId ? 50 : 20, count));
    const page = await channelsApi.postComments(id, { parentCommentId: parentId, cursor: next, includeHidden: includeHidden.value, limit });
    if (!valid()) return null;
    if (page.items.some(item => item.taskId !== id || item.parentCommentId !== (parentId ?? null))) {
      throw new Error('Comment response mismatch');
    }
    items.push(...page.items);
    next = page.nextCursor;
    if (!page.items.length || (next && seen.has(next))) next = null;
  } while (!cursor && next && items.length < count);
  return { items, nextCursor: next };
}

async function loadComments(reset = true, silentRefresh = false) {
  const id = taskId.value;
  if (blocked.value || !open.value || !id || (!reset && (loadingMoreComments.value || loadingComments.value || !commentsNextCursor.value))) return;
  const req = ++commentsReqSeq;
  const valid = () => req === commentsReqSeq && taskId.value === id;
  if (reset) {
    if (!silentRefresh) loadingComments.value = true;
  } else {
    loadingMoreComments.value = true;
  }
  if (!silentRefresh) commentsReadError.value = '';
  try {
    const cursor = reset ? null : commentsNextCursor.value;
    const page = await readThread(id, undefined, cursor, silentRefresh ? comments.value.length : 0, valid);
    if (!valid() || !page) return;
    commentsReadError.value = '';
    comments.value = uniqueComments(reset ? page.items : [...comments.value, ...page.items]);
    commentsNextCursor.value = page.nextCursor;
    if (reset) {
      // 不复用过期的折叠回复；事件刷新只读本地，不能触发平台同步。
      for (const parentId of Object.keys(repliesByParent.value)) {
        if (!expandedReplies.value[parentId]) {
          delete repliesByParent.value[parentId];
          delete replyCursors.value[parentId];
        }
      }
      for (const parent of comments.value) {
        if (!expandedReplies.value[parent.id]) continue;
        if (loadingReplies.value[parent.id]) queuedReplyReads.add(parent.id);
        else void loadReplies(parent, 'read');
      }
    }
  } catch (error) {
    if (!valid()) return;
    if (!reset && channelErrorCode(error) === 'COMMENT_CURSOR_INVALID') {
      await loadComments();
    } else if (!silentRefresh || !comments.value.length) commentsReadError.value = channelError(error);
  } finally {
    if (valid()) {
      loadingComments.value = false;
      loadingMoreComments.value = false;
    }
  }
}

async function refreshCachedData() {
  if (blocked.value || !open.value || !taskId.value || isDeleted.value || deletionPending.value) return;
  if (readingCache || writing.value || refreshing.value || syncingInsights.value || loadingMoreComments.value) {
    refreshQueued = true;
    return;
  }
  const origin = session;
  readingCache = true;
  refreshQueued = false;
  try {
    await Promise.all([loadAnalytics(true), loadComments(true, true)]);
  } finally {
    if (origin === session) {
      readingCache = false;
      if (refreshQueued) void refreshCachedData();
    }
  }
}

watch([writing, refreshing, syncingInsights, loadingMoreComments], () => {
  if (refreshQueued) void refreshCachedData();
});

async function syncAnalytics(insights: boolean) {
  const id = taskId.value;
  if (!id || readOnly.value || refreshing.value || syncingInsights.value
    || (insights ? provider.value !== 'facebook' : cooldownSeconds.value > 0)) return;
  const origin = session;
  const busy = insights ? syncingInsights : refreshing;
  busy.value = true;
  analyticsReqSeq += 1;
  loadingAnalytics.value = false;
  analyticsError.value = '';
  try {
    const result = insights ? await channelsApi.syncFacebookInsights(id) : await channelsApi.refreshPostAnalytics(id);
    if (!current(origin, id) || isDeleted.value) return;
    acceptAnalytics(result, id);
    if (!insights) await loadComments(true, true);
    if (current(origin, id)) emit('updated', id);
  } catch (error) {
    if (current(origin, id)) analyticsError.value = channelError(error);
  } finally {
    if (current(origin, id)) busy.value = false;
  }
}

function handleRefresh() {
  return syncAnalytics(false);
}

function handleSyncFacebookInsights() {
  return syncAnalytics(true);
}

async function readXEngagements(kind: XEngagementKind, mode: 'cache' | 'more' | 'sync') {
  const id = taskId.value;
  if (blocked.value || !open.value || !id || provider.value !== 'x') return;
  const cursor = mode === 'more' ? xEngagements.value?.nextCursor : undefined;
  if (mode !== 'cache' && (readOnly.value || xBudgetUntil.value > Date.now() || loadingXEngagements.value || loadingMoreXEngagements.value
    || (mode === 'more' ? !cursor || xEngagements.value?.kind !== kind : xEngagementCooldownSeconds.value > 0))) return;
  const req = ++xEngReqSeq;
  if (xKind.value !== kind) xEngagements.value = null;
  xKind.value = kind;
  xError.value = '';
  loadingXEngagements.value = mode !== 'more';
  loadingMoreXEngagements.value = mode === 'more';
  try {
    const result = mode === 'cache'
      ? await channelsApi.xEngagements(id, kind)
      : await channelsApi.syncXEngagements(id, kind, cursor ?? undefined);
    if (req !== xEngReqSeq || taskId.value !== id) return;
    if (result.kind !== kind) throw new Error('Engagement list response mismatch');
    nowMs.value = Date.now();
    xEngagements.value = result;
    if (mode === 'more' && result.fromCache && cursor === result.nextCursor) {
      xBudgetUntil.value = result.nextSyncAllowedAt ? Date.parse(result.nextSyncAllowedAt) : 0;
      if (!xBudgetUntil.value) xError.value = $t('gainosChannels.errors.xDailyReadBudget');
    }
  } catch (error) {
    if (req === xEngReqSeq && taskId.value === id) xError.value = channelError(error);
  } finally {
    if (req === xEngReqSeq) {
      loadingXEngagements.value = false;
      loadingMoreXEngagements.value = false;
    }
  }
}

function loadXEngagementsCache(kind: XEngagementKind) {
  return readXEngagements(kind, 'cache');
}

function handleSyncXEngagements() {
  return readXEngagements(xKind.value, 'sync');
}

function handleLoadMoreXEngagements() {
  return readXEngagements(xKind.value, 'more');
}

async function loadReplies(parent: PostCommentItem, mode: 'expand' | 'more' | 'read' | 'sync') {
  const id = taskId.value;
  if (blocked.value || !open.value || !id || parent.taskId !== id || loadingReplies.value[parent.id]) return;
  const cursor = mode === 'more' ? replyCursors.value[parent.id] ?? null : null;
  if (mode === 'more' && !cursor) return;
  const req = ++replyReqSeq;
  replyRequests.set(parent.id, req);
  const valid = () => taskId.value === id && replyRequests.get(parent.id) === req;
  loadingReplies.value[parent.id] = true;
  try {
    const previous = repliesByParent.value[parent.id] ?? [];
    let page = mode === 'sync' ? null : await readThread(id, parent.id, cursor, cursor ? 0 : previous.length, valid);
    if (!valid()) return;
    if ((mode === 'sync' || (mode === 'expand' && includeHidden.value && !page?.items.length && parent.replyCount > 0))
      && canInteract.value && parent.provider !== 'x') {
      await channelsApi.syncCommentReplies(id, parent.id);
      if (!valid()) return;
      // 同步响应固定包含隐藏回复，须按当前可见性及游标条件重新读取。
      page = await readThread(id, parent.id, null, previous.length, valid);
    }
    if (!valid() || !page) return;
    repliesByParent.value[parent.id] = uniqueComments(cursor ? [...previous, ...page.items] : page.items);
    replyCursors.value[parent.id] = page.nextCursor;
  } catch (error) {
    if (!valid()) return;
    if (cursor && channelErrorCode(error) === 'COMMENT_CURSOR_INVALID') {
      loadingReplies.value[parent.id] = false;
      await loadReplies(parent, 'read');
    } else commentsError.value = channelError(error);
  } finally {
    if (valid()) {
      replyRequests.delete(parent.id);
      loadingReplies.value[parent.id] = false;
      if (queuedReplyReads.delete(parent.id) && open.value && expandedReplies.value[parent.id]) {
        const currentParent = comments.value.find(item => item.id === parent.id);
        if (currentParent) void loadReplies(currentParent, 'read');
      }
    }
  }
}

async function toggleReplies(parent: PostCommentItem) {
  expandedReplies.value[parent.id] = !expandedReplies.value[parent.id];
  if (expandedReplies.value[parent.id] && !repliesByParent.value[parent.id]?.length) await loadReplies(parent, 'expand');
}

async function handleSyncReplies(parent: PostCommentItem) {
  if (!canInteract.value || parent.provider === 'x') return;
  expandedReplies.value[parent.id] = true;
  await loadReplies(parent, 'sync');
}

// 同一条评论或私信提交后丢失回执时，重试沿用该请求的幂等键。修改对象或正文即视为新请求。
function sendKey(id: string, lane: string, payload: unknown) {
  const signature = JSON.stringify([id, lane, payload]);
  const previous = sendKeys.get(signature);
  if (previous) return { signature, key: previous.key, loginChecks };
  if (sendKeys.size >= 32) sendKeys.delete(sendKeys.keys().next().value!);
  const key = newAttemptId();
  sendKeys.set(signature, { key, taskId: id });
  return { signature, key, loginChecks };
}

function forgetRejectedSend(signature: string, error: unknown) {
  const code = channelErrorCode(error);
  if (code && !['COMMENT_WRITE_UNCONFIRMED', 'COMMENT_DUPLICATE_UNCONFIRMED',
    'UPSTREAM_UNAVAILABLE', 'UPSTREAM_RESPONSE_INVALID'].includes(code)) sendKeys.delete(signature);
}

function invalidateCommentReads(parentId?: null | string) {
  commentsReqSeq += 1;
  loadingComments.value = false;
  loadingMoreComments.value = false;
  if (parentId) {
    replyRequests.delete(parentId);
    queuedReplyReads.delete(parentId);
    loadingReplies.value[parentId] = false;
  }
}

function sendFailure(error: unknown): string {
  return channelErrorCode(error) ? channelError(error) : $t('gainosChannels.errors.commentWriteUnconfirmed');
}

async function postComment(parent?: PostCommentItem) {
  const id = taskId.value;
  const text = (parent ? replyText.value : newCommentText.value).trim();
  if (!id || !canComment.value || !text || writing.value || (parent && parent.taskId !== id)) return;
  const origin = session;
  const lane = parent ? 'reply' : 'comment';
  const busy = parent ? submittingReply : submittingComment;
  busy.value = true;
  commentsError.value = '';
  commentsNotice.value = '';
  const payload = { message: text, ...(parent ? { parentCommentId: parent.id } : {}) };
  let send: ReturnType<typeof sendKey> | undefined;
  try {
    send = sendKey(id, lane, payload);
    const res = await channelsApi.createComment(id, payload, send.key);
    if (!current(origin, id)) return;
    if (res.comment.taskId !== id || res.comment.parentCommentId !== (parent?.id ?? null)) {
      throw new Error('Created comment response mismatch');
    }
    sendKeys.delete(send.signature);
    invalidateCommentReads(parent?.id);
    if (parent) {
      const prev = repliesByParent.value[parent.id];
      const exists = prev?.some(item => item.id === res.comment.id);
      repliesByParent.value[parent.id] = uniqueComments([res.comment, ...(prev ?? [])]);
      expandedReplies.value[parent.id] = true;
      if (!exists) {
        comments.value = comments.value.map(item => item.id === parent.id ? { ...item, replyCount: item.replyCount + 1 } : item);
      }
      if (!prev && parent.replyCount > 0) void loadReplies(parent, 'read');
      replyingToId.value = null;
      replyText.value = '';
    } else {
      comments.value = uniqueComments([res.comment, ...comments.value]);
      newCommentText.value = '';
    }
    if (res.delayedIndexHint) commentsNotice.value = $t('gainosChannels.engagement.tiktokDelayHint');
    emit('updated', id);
  } catch (error) {
    if (current(origin, id)) {
      if (send && send.loginChecks === loginChecks) forgetRejectedSend(send.signature, error);
      commentsError.value = send ? sendFailure(error) : $t('gainosChannels.errors.reloadAndRetry');
    }
  } finally {
    if (current(origin, id)) busy.value = false;
  }
}

function handleCreateComment() {
  return postComment();
}

function handleSendReply(parent: PostCommentItem) {
  return postComment(parent);
}

function replaceCommentItem(updated: PostCommentItem) {
  invalidateCommentReads(updated.parentCommentId);
  const replace = (items: PostCommentItem[]) => items
    .map(item => item.id === updated.id ? updated : item)
    .filter(item => includeHidden.value || !item.isHidden);
  const parent = updated.parentCommentId;
  if (parent) repliesByParent.value[parent] = replace(repliesByParent.value[parent] ?? []);
  else comments.value = replace(comments.value);
}

async function handleCommentAction(comment: PostCommentItem, action: CommentActionVerb, message?: string) {
  const id = taskId.value;
  if (!id || !canInteract.value || writing.value || comment.taskId !== id) return;
  const allowed = {
    edit: canEdit(comment.provider) && Boolean(message?.trim()),
    hide: canHide(comment.provider), unhide: canHide(comment.provider),
    like: canLike(comment.provider), unlike: canLike(comment.provider),
    pin: canPin(comment.provider), unpin: canPin(comment.provider),
  };
  if (!allowed[action]) return;
  const origin = session;
  actingCommentId.value = comment.id;
  commentsError.value = '';
  try {
    const res = await channelsApi.actOnComment(id, comment.id, { action, ...(message === undefined ? {} : { message }) });
    if (!current(origin, id)) return;
    if (res.comment.taskId !== id || res.comment.id !== comment.id) throw new Error('Comment action response mismatch');
    replaceCommentItem(res.comment);
    if (action === 'edit') {
      editingCommentId.value = null;
      editText.value = '';
    }
    if (action === 'pin' || action === 'unpin' || (action === 'hide' && !includeHidden.value)) void loadComments(true, true);
    emit('updated', id);
  } catch (error) {
    if (current(origin, id)) commentsError.value = channelError(error);
  } finally {
    if (current(origin, id)) actingCommentId.value = null;
  }
}

async function handleDeleteComment(comment: PostCommentItem) {
  const id = taskId.value;
  if (!id || !canInteract.value || writing.value || comment.taskId !== id || !canDelete(comment)) return;
  const origin = session;
  actingCommentId.value = comment.id;
  commentsError.value = '';
  try {
    await channelsApi.deleteComment(id, comment.id);
    if (!current(origin, id)) return;
    const parent = comment.parentCommentId;
    invalidateCommentReads(parent ?? comment.id);
    if (parent) {
      repliesByParent.value[parent] = (repliesByParent.value[parent] ?? []).filter(item => item.id !== comment.id);
      comments.value = comments.value.map(item => item.id === parent ? { ...item, replyCount: Math.max(0, item.replyCount - 1) } : item);
      if (replyCursors.value[parent] === comment.id) {
        const owner = comments.value.find(item => item.id === parent);
        if (owner) void loadReplies(owner, 'read');
      }
    } else {
      comments.value = comments.value.filter(item => item.id !== comment.id);
      delete repliesByParent.value[comment.id];
      delete replyCursors.value[comment.id];
      delete expandedReplies.value[comment.id];
      if (commentsNextCursor.value === comment.id) void loadComments(true, true);
    }
    emit('updated', id);
  } catch (error) {
    if (current(origin, id)) commentsError.value = channelError(error);
  } finally {
    if (current(origin, id)) actingCommentId.value = null;
  }
}

async function handleToggleCommentsEnabled(checked: boolean | number | string) {
  const id = taskId.value;
  if (!id || !canInteract.value || writing.value || !props.isAdmin || provider.value !== 'instagram') return;
  const origin = session;
  togglingCommentsEnabled.value = true;
  commentsError.value = '';
  try {
    const result = await channelsApi.updateCommentSettings(id, checked === true);
    if (!current(origin, id) || !analytics.value) return;
    analyticsReqSeq += 1;
    loadingAnalytics.value = false;
    analytics.value = {
      ...analytics.value,
      platformMetrics: { ...analytics.value.platformMetrics, commentsEnabled: result.commentsEnabled },
    };
    emit('updated', id);
  } catch (error) {
    if (current(origin, id)) commentsError.value = channelError(error);
  } finally {
    if (current(origin, id)) togglingCommentsEnabled.value = false;
  }
}

function openPrivateReply(comment: PostCommentItem) {
  if (!canPrivateReply(comment) || writing.value || privateReplyTarget.value) return;
  privateReplyTarget.value = comment;
  privateReplyMessage.value = '';
  privateReplyButtons.value = [];
  privateReplyError.value = '';
}

function addPrivateReplyButton() {
  if (privateReplyButtons.value.length >= 3) return;
  privateReplyButtons.value = [...privateReplyButtons.value, { title: '', url: '' }];
}

function removePrivateReplyButton(index: number) {
  privateReplyButtons.value = privateReplyButtons.value.filter((_, idx) => idx !== index);
}

async function submitPrivateReply() {
  const id = taskId.value;
  const target = privateReplyTarget.value;
  const msg = privateReplyMessage.value.trim();
  if (!id || !target || !msg || writing.value || !canInteract.value) return;
  const latest = comments.value.find(item => item.id === target.id);
  if (!latest || !canPrivateReply(latest)) {
    privateReplyError.value = latest?.privateRepliedAt ? $t('gainosChannels.engagement.badgePrivateReplied')
      : $t(latest ? 'gainosChannels.errors.privateReplyExpired' : 'gainosChannels.errors.commentNotFound');
    return;
  }
  const buttons = privateReplyButtons.value
    .map(b => ({ title: b.title.trim(), url: b.url.trim() }))
    .filter(b => b.title || b.url);
  const origin = session;
  sendingPrivateReply.value = true;
  privateReplyError.value = '';
  const payload = { message: msg, ...(buttons.length ? { buttons } : {}) };
  let send: ReturnType<typeof sendKey> | undefined;
  try {
    send = sendKey(id, 'private', [target.id, payload]);
    const res = await channelsApi.sendPrivateReply(id, target.id, payload, send.key);
    if (!current(origin, id)) return;
    sendKeys.delete(send.signature);
    replaceCommentItem({ ...latest, privateRepliedAt: res.privateRepliedAt });
    privateReplyTarget.value = null;
    commentsNotice.value = $t('gainosChannels.engagement.privateReplySent');
    emit('updated', id);
  } catch (error) {
    if (current(origin, id)) {
      if (send && send.loginChecks === loginChecks) forgetRejectedSend(send.signature, error);
      privateReplyError.value = send ? sendFailure(error) : $t('gainosChannels.errors.reloadAndRetry');
    }
  } finally {
    if (current(origin, id)) sendingPrivateReply.value = false;
  }
}

function clearThreadState() {
  commentsReqSeq += 1;
  replyRequests.clear();
  queuedReplyReads.clear();
  comments.value = [];
  commentsNextCursor.value = null;
  expandedReplies.value = {};
  repliesByParent.value = {};
  replyCursors.value = {};
  loadingReplies.value = {};
  loadingComments.value = false;
  loadingMoreComments.value = false;
  replyingToId.value = null;
  replyText.value = '';
  editingCommentId.value = null;
  editText.value = '';
}

function clearComposeState() {
  newCommentText.value = '';
  replyingToId.value = null;
  replyText.value = '';
  editingCommentId.value = null;
  editText.value = '';
  privateReplyTarget.value = null;
  privateReplyMessage.value = '';
  privateReplyButtons.value = [];
  privateReplyError.value = '';
}

watch(
  [open, taskId],
  ([isOpen, id]) => {
    invalidateSession();
    stopTicker();
    stopAutoPoll();
    clearThreadState();
    clearComposeState();
    analytics.value = null;
    xKind.value = 'liking_users';
    xEngagements.value = null;
    xError.value = '';
    xBudgetUntil.value = 0;
    commentsNotice.value = '';
    commentsError.value = '';
    commentsReadError.value = '';
    analyticsError.value = '';
    analyticsReadError.value = '';
    loadingAnalytics.value = false;
    loadingXEngagements.value = false;
    loadingMoreXEngagements.value = false;
    refreshing.value = false;
    syncingInsights.value = false;
    submittingComment.value = false;
    submittingReply.value = false;
    sendingPrivateReply.value = false;
    actingCommentId.value = null;
    togglingCommentsEnabled.value = false;
    if (!isOpen || !id) return;
    if ([...sendKeys.values()].some(entry => entry.taskId === id)) {
      commentsError.value = $t('gainosChannels.errors.commentWriteUnconfirmed');
    }
    activeTab.value = props.initialTab;
    startAutoPoll();
    void loadAnalytics();
    void loadComments();
  },
  { immediate: true },
);

// Keep the component and its unsent text mounted until the tray resolves the login attempt.
// Invalidate pending reads so a delayed page cannot trigger pagination or platform sync.
watch(blocked, (paused) => {
  if (paused) {
    loginChecks += 1;
    stopAutoPoll();
    analyticsReqSeq += 1;
    commentsReqSeq += 1;
    xEngReqSeq += 1;
    replyRequests.clear();
    queuedReplyReads.clear();
    loadingAnalytics.value = false;
    loadingComments.value = false;
    loadingMoreComments.value = false;
    loadingXEngagements.value = false;
    loadingMoreXEngagements.value = false;
    loadingReplies.value = {};
    refreshQueued = false;
  } else if (open.value && taskId.value) {
    startAutoPoll();
    void refreshCachedData();
  }
}, { flush: 'sync' });

watch(() => publishQueue.sessionInvalidated, (invalidated) => {
  if (!invalidated) return;
  sendKeys.clear();
  clearComposeState();
  open.value = false;
}, { flush: 'sync' });

watch(includeHidden, () => {
  clearThreadState();
  if (open.value && taskId.value) void loadComments();
});

watch([isDeleted, deletionPending], ([deleted, pending]) => {
  if (deleted || pending) {
    stopAutoPoll();
    clearComposeState();
  } else if (open.value && taskId.value) {
    startAutoPoll();
    void refreshCachedData();
  }
});

watch(() => props.refreshSignal, () => { void refreshCachedData(); });
</script>

<template>
  <GsDrawer
    v-if="!blocked"
    v-model:open="open"
    size="lg"
    width="min(720px, 100vw)"
    :closable="!writing"
    :mask-closable="!writing"
    :keyboard="!writing"
    :title="drawerTitle"
    :subtitle="drawerSubtitle"
  >
    <template #extra>
      <div class="flex items-center gap-2">
        <a
          v-if="!isDeleted && task?.resultUrl && task.resultUrl.startsWith('https://')"
          :href="task.resultUrl"
          target="_blank"
          rel="noopener noreferrer"
          class="engagement-link text-xs"
        >
          {{ $t('gainosChannels.engagement.viewOriginal') }}
        </a>
        <Button
          v-if="!readOnly"
          size="small"
          type="primary"
          :loading="refreshing"
          :disabled="cooldownSeconds > 0 || !taskId || syncingInsights"
          @click="handleRefresh"
        >
          {{ cooldownSeconds > 0
            ? $t('gainosChannels.engagement.cooldownWait', { time: formatCountdown(cooldownSeconds) })
            : $t('gainosChannels.engagement.refreshNow') }}
        </Button>
      </div>
    </template>

    <Alert
      v-if="isDeleted"
      :message="$t('gainosChannels.engagement.deletedReadOnlyNotice')"
      type="info"
      show-icon
      class="mb-3"
    />

    <Alert v-else-if="deletionPending"
      :message="task?.deleteErrorCode === 'DELETE_IDENTITY_CHANGED' ? $t('gainosChannels.history.verifyDeletion') : $t('gainosChannels.errors.deleteInProgress')"
      type="warning" show-icon />
    <Alert v-else-if="deletionUnknown" :message="$t('gainosChannels.errors.deleteResultUnknown')" type="warning" show-icon />
    <Alert v-if="taskLoadError && task" :message="taskLoadError" type="error" show-icon />
    <Alert v-if="analyticsError || analyticsReadError" :message="analyticsError || analyticsReadError" type="error" show-icon />
    <Alert v-if="!readOnly && analytics && (analytics.accountStatus !== 'connected' || analytics.sync.status === 'reauth_required')"
      :message="$t('gainosChannels.engagement.reauthAlert')" type="warning" show-icon />

    <Tabs v-model:activeKey="activeTab" class="engagement-tabs">
      <!-- Tab 1: 数据概览 -->
      <TabPane key="analytics" :tab="$t('gainosChannels.engagement.tabAnalytics')">
        <p v-if="taskLoading && !task" role="status" class="m-0 py-4 text-sm engagement-muted">
          {{ $t('gainosChannels.loading') }}
        </p>
        <Alert v-else-if="taskLoadError && !task" :message="taskLoadError" type="error" show-icon />
        <div v-else class="grid gap-4">
          <Alert
            v-if="!readOnly && analytics?.sync.status === 'not_found'"
            :message="$t('gainosChannels.engagement.notFoundAlert')"
            type="warning"
            show-icon
          />
          <Alert
            v-else-if="analytics?.sync.fromSnapshot"
            :message="$t('gainosChannels.engagement.snapshotFallback')"
            type="info"
            show-icon
          />
          <Alert
            v-if="!readOnly && analytics?.provider === 'x'"
            :message="$t('gainosChannels.engagement.xRateLimitNotice')"
            type="info"
            show-icon
          />
          <p v-else-if="!readOnly && canInteract && analytics" class="m-0 text-xs engagement-muted">
            {{ $t('gainosChannels.engagement.autoSyncNotice') }}
          </p>

          <p v-if="loadingAnalytics && !analytics" role="status" class="m-0 py-4 text-sm engagement-muted">
            {{ $t('gainosChannels.loading') }}
          </p>

          <template v-if="analytics">
            <!-- 6 Core Metric Cards -->
            <div class="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <div
                v-for="card in coreCards"
                :key="card.key"
                class="engagement-card grid gap-1 rounded-lg border px-3.5 py-3"
              >
                <div class="flex items-center justify-between gap-1">
                  <span class="text-xs engagement-muted">{{ card.label }}</span>
                  <Tooltip v-if="card.value === null && card.missingReason" :title="card.missingReason">
                    <span class="cursor-help text-[11px] engagement-muted">ⓘ</span>
                  </Tooltip>
                </div>
                <div class="text-xl font-semibold tabular-nums tracking-tight engagement-fg">
                  {{ formatNumber(card.value) }}
                </div>
              </div>
            </div>

            <!-- Trend Chart -->
            <section class="engagement-card grid gap-3 rounded-lg border p-4">
              <header class="flex flex-wrap items-center justify-between gap-2">
                <h3 class="m-0 text-sm font-semibold engagement-fg">
                  {{ $t('gainosChannels.engagement.trendTitle') }}
                </h3>
                <div class="flex flex-wrap gap-1">
                  <Button
                    v-for="card in coreCards"
                    :key="card.key"
                    size="small"
                    :type="trendMetric === card.key ? 'primary' : 'default'"
                    @click="trendMetric = card.key"
                  >
                    {{ card.label }}
                  </Button>
                </div>
              </header>
              <div v-if="sparklinePath" class="grid gap-1.5">
                <div v-if="activeTrendPoint" class="flex items-center justify-between text-xs tabular-nums">
                  <span class="engagement-muted">
                    <template v-if="activeTrendPoint.isOrigin">
                      {{ $t('gainosChannels.engagement.trendOriginTag') }} · {{ formatDate(activeTrendPoint.bucketAt) }}
                    </template>
                    <template v-else>
                      {{ formatDate(activeTrendPoint.bucketAt) }}
                    </template>
                  </span>
                  <span class="font-semibold engagement-fg">{{ formatNumber(activeTrendPoint.value) }}</span>
                </div>
                <svg
                  :viewBox="`0 0 ${sparklinePath.width} ${sparklinePath.height}`"
                  class="h-32 w-full overflow-visible"
                  role="img"
                  :aria-label="$t('gainosChannels.engagement.trendTitle')"
                  @mousemove="handleTrendPointerMove"
                  @mouseleave="hoveredPointIdx = null"
                >
                  <g v-for="tick in sparklinePath.ticks" :key="tick.value">
                    <line
                      :x1="sparklinePath.padLeft"
                      :x2="sparklinePath.width - sparklinePath.padRight"
                      :y1="tick.y"
                      :y2="tick.y"
                      class="engagement-spark-grid"
                      stroke-dasharray="3 3"
                      stroke-width="1"
                    />
                    <text
                      :x="sparklinePath.padLeft - 6"
                      :y="tick.y + 3.5"
                      text-anchor="end"
                      class="engagement-spark-label"
                    >
                      {{ formatNumber(tick.value) }}
                    </text>
                  </g>
                  <line
                    v-if="activeTrendPoint && hoveredPointIdx !== null"
                    :x1="activeTrendPoint.x"
                    :x2="activeTrendPoint.x"
                    :y1="sparklinePath.padTop"
                    :y2="sparklinePath.baseY"
                    class="engagement-spark-guide"
                    stroke-dasharray="2 2"
                    stroke-width="1"
                  />
                  <path v-if="sparklinePath.area" :d="sparklinePath.area" class="engagement-spark-area" />
                  <path v-if="sparklinePath.line" :d="sparklinePath.line" class="engagement-spark-line" fill="none" stroke-width="2" />
                  <g v-for="(pt, idx) in sparklinePath.coords" :key="idx">
                    <circle
                      v-if="activeTrendPoint?.idx === idx"
                      :cx="pt.x"
                      :cy="pt.y"
                      r="6"
                      class="engagement-spark-halo"
                    />
                    <circle
                      :cx="pt.x"
                      :cy="pt.y"
                      :r="activeTrendPoint?.idx === idx ? 3.8 : 2.8"
                      :class="pt.isOrigin ? 'engagement-spark-origin' : 'engagement-spark-dot'"
                    />
                    <circle
                      :cx="pt.x"
                      :cy="pt.y"
                      r="9"
                      fill="transparent"
                      tabindex="0"
                      class="cursor-pointer focus:outline-none"
                      @focus="hoveredPointIdx = idx"
                      @blur="hoveredPointIdx = null"
                    >
                      <title>{{ pt.isOrigin ? `${$t('gainosChannels.engagement.trendOriginTag')} ` : '' }}{{ formatDate(pt.bucketAt) }}: {{ formatNumber(pt.value) }}</title>
                    </circle>
                  </g>
                </svg>
                <div class="flex justify-between text-[11px] tabular-nums engagement-muted">
                  <span>
                    {{ trendSeries[0]!.isOrigin
                      ? $t('gainosChannels.engagement.trendAxisStart', { time: formatDate(trendSeries[0]!.bucketAt) })
                      : formatDate(trendSeries[0]!.bucketAt) }}
                  </span>
                  <span v-if="trendSeries.length >= 2">{{ $t('gainosChannels.engagement.trendAxisEnd', { time: formatDate(trendSeries.at(-1)!.bucketAt) }) }}</span>
                </div>
                <p class="m-0 text-[11px] engagement-muted">
                  {{ $t('gainosChannels.engagement.trendHint') }}
                </p>
              </div>
              <p v-else class="m-0 text-xs engagement-muted">
                {{ selectedTrendCard?.missingReason || $t('gainosChannels.engagement.trendEmpty') }}
              </p>
            </section>

            <!-- Collapsible Platform Breakdown -->
            <Collapse ghost class="engagement-collapse">
              <CollapsePanel key="platform" :header="$t('gainosChannels.engagement.platformDetails')">
                <!-- Facebook Breakdown -->
                <div v-if="analytics.provider === 'facebook'" class="grid gap-3">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <span v-if="analytics.facebookInsightsCachedAt" class="text-xs engagement-muted">
                      {{ $t('gainosChannels.engagement.fbInsightsCached', { time: formatDate(analytics.facebookInsightsCachedAt) }) }}
                    </span>
                    <Button v-if="!readOnly" size="small" :loading="syncingInsights" :disabled="refreshing" @click="handleSyncFacebookInsights">
                      {{ $t('gainosChannels.engagement.syncFbInsights') }}
                    </Button>
                  </div>
                  <div v-if="analytics.facebookInsights" class="grid gap-2 text-xs">
                    <div v-if="analytics.facebookInsights.postMediaView !== null" class="flex justify-between">
                      <span class="engagement-muted">{{ $t('gainosChannels.engagement.fbMediaView') }}</span>
                      <span class="font-medium tabular-nums">{{ formatNumber(analytics.facebookInsights.postMediaView) }}</span>
                    </div>
                    <div v-if="analytics.facebookInsights.videoViewTimeMs !== null" class="flex justify-between">
                      <span class="engagement-muted">{{ $t('gainosChannels.engagement.fbVideoWatch') }}</span>
                      <span class="font-medium tabular-nums">{{ formatDurationSec(analytics.facebookInsights.videoViewTimeMs / 1000) }}</span>
                    </div>
                    <div v-if="analytics.facebookInsights.reactionsByType && Object.keys(analytics.facebookInsights.reactionsByType).length" class="grid gap-1">
                      <span class="font-medium engagement-muted">{{ $t('gainosChannels.engagement.fbReactions') }}</span>
                      <div class="flex flex-wrap gap-1.5">
                        <Tag v-for="(val, key) in analytics.facebookInsights.reactionsByType" :key="key" class="m-0 tabular-nums">
                          {{ translateFbReaction(String(key)) }}：{{ formatNumber(val) }}
                        </Tag>
                      </div>
                    </div>
                    <div v-if="analytics.facebookInsights.clicksByType && Object.keys(analytics.facebookInsights.clicksByType).length" class="grid gap-1">
                      <span class="font-medium engagement-muted">{{ $t('gainosChannels.engagement.fbClicks') }}</span>
                      <div class="flex flex-wrap gap-1.5">
                        <Tag v-for="(val, key) in analytics.facebookInsights.clicksByType" :key="key" class="m-0 tabular-nums">
                          {{ translateFbClick(String(key)) }}：{{ formatNumber(val) }}
                        </Tag>
                      </div>
                    </div>
                  </div>
                </div>

                <!-- Instagram Breakdown -->
                <div v-else-if="analytics.provider === 'instagram'" class="grid grid-cols-2 gap-2 text-xs">
                  <div class="engagement-subcard rounded-md border p-2.5">
                    <div class="engagement-muted">{{ $t('gainosChannels.engagement.igInteractions') }}</div>
                    <div class="mt-0.5 text-sm font-semibold tabular-nums">{{ formatNumber(pmNumber('totalInteractions')) }}</div>
                  </div>
                  <div class="engagement-subcard rounded-md border p-2.5">
                    <div class="engagement-muted">{{ $t('gainosChannels.engagement.igFollows') }}</div>
                    <div class="mt-0.5 text-sm font-semibold tabular-nums">{{ formatNumber(pmNumber('follows')) }}</div>
                  </div>
                  <div class="engagement-subcard rounded-md border p-2.5">
                    <div class="engagement-muted">{{ $t('gainosChannels.engagement.igProfileVisits') }}</div>
                    <div class="mt-0.5 text-sm font-semibold tabular-nums">{{ formatNumber(pmNumber('profileVisits')) }}</div>
                  </div>
                  <div class="engagement-subcard rounded-md border p-2.5">
                    <div class="engagement-muted">{{ $t('gainosChannels.engagement.igProfileActivity') }}</div>
                    <div class="mt-0.5 text-sm font-semibold tabular-nums">{{ formatNumber(pmNumber('profileActivity')) }}</div>
                  </div>
                  <div v-if="pmNumber('reelsSkipRate') !== null" class="engagement-subcard rounded-md border p-2.5">
                    <div class="engagement-muted">{{ $t('gainosChannels.engagement.igReelsSkipRate') }}</div>
                    <div class="mt-0.5 text-sm font-semibold tabular-nums">{{ formatPercent(pmNumber('reelsSkipRate')) }}</div>
                  </div>
                </div>

                <!-- TikTok Breakdown -->
                <div v-else-if="analytics.provider === 'tiktok'" class="grid gap-3 text-xs">
                  <div class="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    <div class="engagement-subcard rounded-md border p-2.5">
                      <div class="engagement-muted">{{ $t('gainosChannels.engagement.ttAvgWatch') }}</div>
                      <div class="mt-0.5 text-sm font-semibold tabular-nums">
                        {{ formatDurationSec(pmNumber('averageTimeWatchedSec') ?? pmNumber('avgTimeWatchedSec')) }}
                      </div>
                    </div>
                    <div class="engagement-subcard rounded-md border p-2.5">
                      <div class="engagement-muted">{{ $t('gainosChannels.engagement.ttTotalWatch') }}</div>
                      <div class="mt-0.5 text-sm font-semibold tabular-nums">{{ formatDurationSec(pmNumber('totalTimeWatchedSec')) }}</div>
                    </div>
                    <div class="engagement-subcard rounded-md border p-2.5">
                      <div class="engagement-muted">{{ $t('gainosChannels.engagement.ttFullWatch') }}</div>
                      <div class="mt-0.5 text-sm font-semibold tabular-nums">{{ formatPercent(pmNumber('fullVideoWatchedRate')) }}</div>
                    </div>
                    <div v-if="pmNumber('newFollowers') !== null" class="engagement-subcard rounded-md border p-2.5">
                      <div class="engagement-muted">{{ $t('gainosChannels.engagement.ttNewFollowers') }}</div>
                      <div class="mt-0.5 text-sm font-semibold tabular-nums">{{ formatNumber(pmNumber('newFollowers')) }}</div>
                    </div>
                    <div v-if="pmNumber('profileViews') !== null" class="engagement-subcard rounded-md border p-2.5">
                      <div class="engagement-muted">{{ $t('gainosChannels.engagement.ttProfileViews') }}</div>
                      <div class="mt-0.5 text-sm font-semibold tabular-nums">{{ formatNumber(pmNumber('profileViews')) }}</div>
                    </div>
                  </div>
                  <div v-if="tiktokSources.length" class="grid gap-1.5">
                    <span class="font-medium engagement-muted">{{ $t('gainosChannels.engagement.ttTrafficSources') }}</span>
                    <div v-for="src in tiktokSources" :key="src.source" class="grid gap-0.5">
                      <div class="flex justify-between tabular-nums">
                        <span>{{ translateTrafficSource(src.source) }}</span>
                        <span>{{ formatPercent(src.rate) }}</span>
                      </div>
                      <div class="engagement-bar-bg h-1.5 w-full overflow-hidden rounded-full">
                        <div class="engagement-bar-fill h-full rounded-full" :style="{ width: `${Math.min(100, (src.rate <= 1 ? src.rate * 100 : src.rate))}%` }" />
                      </div>
                    </div>
                  </div>
                  <div v-if="tiktokAudiences.length" class="grid gap-1.5">
                    <span class="font-medium engagement-muted">{{ $t('gainosChannels.engagement.ttAudienceTypes') }}</span>
                    <div class="flex flex-wrap gap-1.5">
                      <Tag v-for="aud in tiktokAudiences" :key="aud.type" class="m-0 tabular-nums">
                        {{ translateAudienceType(aud.type) }}：{{ formatPercent(aud.rate) }}
                      </Tag>
                    </div>
                  </div>
                </div>

                <!-- X Breakdown + Lazy Engagements -->
                <div v-else-if="analytics.provider === 'x'" class="grid gap-3 text-xs">
                  <div class="grid grid-cols-2 gap-2">
                    <div class="engagement-subcard rounded-md border p-2.5">
                      <div class="engagement-muted">{{ $t('gainosChannels.engagement.xRetweets') }}</div>
                      <div class="mt-0.5 text-sm font-semibold tabular-nums">{{ formatNumber(analytics.core?.sharesCount ?? pmNumber('retweetsCount')) }}</div>
                    </div>
                    <div class="engagement-subcard rounded-md border p-2.5">
                      <div class="engagement-muted">{{ $t('gainosChannels.engagement.xQuotes') }}</div>
                      <div class="mt-0.5 text-sm font-semibold tabular-nums">{{ formatNumber(pmNumber('quotes') ?? pmNumber('quotesCount')) }}</div>
                    </div>
                    <div v-if="pmNumber('urlLinkClicks') !== null" class="engagement-subcard rounded-md border p-2.5">
                      <div class="engagement-muted">{{ $t('gainosChannels.engagement.xUrlClicks') }}</div>
                      <div class="mt-0.5 text-sm font-semibold tabular-nums">{{ formatNumber(pmNumber('urlLinkClicks')) }}</div>
                    </div>
                    <div v-if="pmNumber('userProfileClicks') !== null" class="engagement-subcard rounded-md border p-2.5">
                      <div class="engagement-muted">{{ $t('gainosChannels.engagement.xProfileClicks') }}</div>
                      <div class="mt-0.5 text-sm font-semibold tabular-nums">{{ formatNumber(pmNumber('userProfileClicks')) }}</div>
                    </div>
                  </div>

                  <div class="engagement-subcard grid gap-2 rounded-md border p-3">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <div class="grid gap-0.5">
                        <span class="font-medium engagement-fg">{{ $t('gainosChannels.engagement.xEngagementsTitle') }}</span>
                        <span v-if="xEngagements?.cachedAt" class="text-[11px] engagement-muted">
                          {{ $t('gainosChannels.engagement.xEngagementsCachedAt', { time: formatDate(xEngagements.cachedAt) }) }}
                        </span>
                      </div>
                      <Button
                        v-if="!readOnly"
                        size="small"
                        :loading="loadingXEngagements"
                        :disabled="xEngagementCooldownSeconds > 0 || loadingMoreXEngagements"
                        @click="handleSyncXEngagements"
                      >
                        {{ xEngagementCooldownSeconds > 0
                          ? $t('gainosChannels.engagement.xEngagementCooldown', { time: formatCountdown(xEngagementCooldownSeconds) })
                          : $t('gainosChannels.engagement.xSyncList') }}
                      </Button>
                    </div>
                    <div class="flex flex-wrap gap-1.5">
                      <Button size="small" :type="xKind === 'liking_users' ? 'primary' : 'default'" @click="loadXEngagementsCache('liking_users')">
                        {{ $t('gainosChannels.engagement.xLikingUsers') }}
                      </Button>
                      <Button size="small" :type="xKind === 'reposted_by' ? 'primary' : 'default'" @click="loadXEngagementsCache('reposted_by')">
                        {{ $t('gainosChannels.engagement.xRepostedBy') }}
                      </Button>
                      <Button size="small" :type="xKind === 'quote_posts' ? 'primary' : 'default'" @click="loadXEngagementsCache('quote_posts')">
                        {{ $t('gainosChannels.engagement.xQuotePosts') }}
                      </Button>
                    </div>
                    <Alert v-if="xError" :message="xError" type="warning" show-icon />
                    <Alert v-if="xBudgetUntil > nowMs" :message="$t('gainosChannels.errors.xDailyReadBudget')" type="warning" show-icon />
                    <ul v-if="xEngagements?.data.length" class="m-0 grid max-h-48 list-none gap-1.5 overflow-y-auto p-0" data-gs="x-engagements-list">
                      <li v-for="(item, idx) in xEngagements.data" :key="idx" class="rounded border border-[var(--gs-border)] px-2.5 py-1.5">
                        <template v-if="xKind === 'quote_posts'">
                          <p class="m-0 break-words">{{ String(item.text ?? '') }}</p>
                        </template>
                        <template v-else>
                          <span class="font-medium">{{ String(item.name ?? item.username ?? '') }}</span>
                          <span v-if="item.username" class="ml-1 engagement-muted">@{{ String(item.username) }}</span>
                        </template>
                      </li>
                    </ul>
                    <p v-else-if="loadingXEngagements" role="status" class="m-0 engagement-muted">{{ $t('gainosChannels.loading') }}</p>
                    <p v-else-if="!xError && !readOnly" class="m-0 engagement-muted">{{ $t('gainosChannels.engagement.xListEmpty') }}</p>
                    <div
                      v-if="!readOnly && xEngagements?.hasMore && xEngagements?.nextCursor"
                      class="flex flex-wrap items-center justify-between gap-2 pt-1"
                    >
                      <span class="text-[11px] engagement-muted">
                        {{ $t('gainosChannels.engagement.xLoadMoreBudgetHint') }}
                      </span>
                      <Button
                        data-gs="x-engagements-load-more"
                        size="small"
                        :loading="loadingMoreXEngagements"
                        :disabled="loadingXEngagements || xBudgetUntil > nowMs"
                        @click="handleLoadMoreXEngagements"
                      >
                        {{ $t('gainosChannels.engagement.xLoadMore') }}
                      </Button>
                    </div>
                  </div>
                </div>
              </CollapsePanel>
            </Collapse>
          </template>
        </div>
      </TabPane>

      <!-- Tab 2: 评论互动 -->
      <TabPane
        key="comments"
        :tab="`${$t('gainosChannels.engagement.tabComments')}${analytics?.core?.commentsCount != null ? ` (${formatNumber(analytics.core.commentsCount)})` : ''}`"
      >
        <p v-if="taskLoading && !task" role="status" class="m-0 py-4 text-sm engagement-muted">
          {{ $t('gainosChannels.loading') }}
        </p>
        <Alert v-else-if="taskLoadError && !task" :message="taskLoadError" type="error" show-icon />
        <div v-else class="grid gap-3">
          <Alert
            v-if="tiktokMissingComments"
            :message="$t('gainosChannels.engagement.tiktokReconnectBanner')"
            type="warning"
            show-icon
          />
          <Alert
            v-if="!readOnly && !deletionUnknown && analytics?.accountStatus === 'connected' && !analytics.upstreamPostId"
            :message="$t('gainosChannels.errors.upstreamPostIdMissing')"
            type="info" show-icon
          />
          <Alert v-if="commentsNotice" :message="commentsNotice" type="info" show-icon closable @close="commentsNotice = ''" />
          <Alert v-if="commentsError" :message="commentsError" type="error" show-icon closable @close="commentsError = ''" />
          <Alert v-if="commentsReadError" :message="commentsReadError" type="error" show-icon />

          <!-- Toolbar -->
          <div class="flex flex-wrap items-center justify-between gap-2">
            <Checkbox v-if="provider !== 'x'" v-model:checked="includeHidden" :disabled="writing">
              <span class="text-xs">{{ $t('gainosChannels.engagement.showHidden') }}</span>
            </Checkbox>
            <p v-else class="m-0 text-xs engagement-muted">
              {{ $t('gainosChannels.engagement.xCommentsNotice') }}
            </p>
            <div v-if="canInteract && isAdmin && provider === 'instagram'" class="flex items-center gap-2 text-xs">
              <span class="engagement-muted">{{ $t('gainosChannels.engagement.igCommentsToggle') }}</span>
              <Switch
                size="small"
                :checked="commentsEnabledValue"
                :loading="togglingCommentsEnabled"
                :disabled="writing"
                @change="handleToggleCommentsEnabled"
              />
            </div>
          </div>

          <!-- Top-level comment composer (member + admin; hidden for deleted posts) -->
          <div v-if="!readOnly" class="engagement-card grid gap-2 rounded-lg border p-3">
            <textarea
              v-model="newCommentText"
              rows="2"
              maxlength="2000"
              class="engagement-textarea"
              :placeholder="$t('gainosChannels.engagement.newCommentPlaceholder')"
              :disabled="writing || !canComment"
            ></textarea>
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] tabular-nums engagement-muted">{{ newCommentText.trim().length }} / 2000</span>
              <Button
                size="small"
                type="primary"
                :loading="submittingComment"
                :disabled="!newCommentText.trim() || writing || !canComment"
                @click="handleCreateComment"
              >
                {{ $t('gainosChannels.engagement.sendComment') }}
              </Button>
            </div>
          </div>

          <p v-if="loadingComments && !comments.length" role="status" class="m-0 py-4 text-sm engagement-muted">
            {{ $t('gainosChannels.loading') }}
          </p>
          <p v-else-if="!comments.length && !commentsReadError && !commentsError" class="m-0 py-4 text-sm engagement-muted">
            {{ $t('gainosChannels.engagement.commentsEmpty') }}
          </p>

          <!-- Comment Thread List -->
          <ul v-else class="m-0 grid list-none gap-2.5 p-0">
            <li
              v-for="comment in comments"
              :key="comment.id"
              class="engagement-card grid gap-2 rounded-lg border p-3"
              :class="{ 'opacity-65': comment.isHidden }"
            >
              <header class="flex flex-wrap items-center justify-between gap-1.5 text-xs">
                <div class="flex flex-wrap items-center gap-1.5 min-w-0">
                  <span class="font-medium engagement-fg">
                    {{ comment.authorDisplayName || (comment.authorHandle ? `@${comment.authorHandle}` : $t('gainosChannels.engagement.anonymousUser')) }}
                  </span>
                  <span v-if="comment.authorHandle && comment.authorDisplayName !== comment.authorHandle" class="engagement-muted">
                    @{{ comment.authorHandle }}
                  </span>
                  <Tag v-if="comment.isPinned" color="blue" class="m-0">{{ $t('gainosChannels.engagement.badgePinned') }}</Tag>
                  <Tag v-if="comment.isHidden" color="default" class="m-0">{{ $t('gainosChannels.engagement.badgeHidden') }}</Tag>
                  <Tag v-if="comment.isOwnComment" color="green" class="m-0">{{ $t('gainosChannels.engagement.badgeOwn') }}</Tag>
                  <Tag v-if="comment.privateRepliedAt" color="purple" class="m-0">{{ $t('gainosChannels.engagement.badgePrivateReplied') }}</Tag>
                </div>
                <span class="shrink-0 tabular-nums engagement-muted">{{ formatDate(comment.commentedAt) }}</span>
              </header>

              <!-- Body or Inline Facebook Edit -->
              <div v-if="canInteract && isAdmin && editingCommentId === comment.id" class="grid gap-2">
                <textarea v-model="editText" :disabled="writing" rows="2" maxlength="2000" class="engagement-textarea"></textarea>
                <div class="flex justify-end gap-1.5">
                  <Button size="small" :disabled="writing" @click="editingCommentId = null">{{ $t('gainosChannels.cancel') }}</Button>
                  <Button
                    size="small"
                    type="primary"
                    :loading="actingCommentId === comment.id"
                    :disabled="!editText.trim() || writing"
                    @click="handleCommentAction(comment, 'edit', editText.trim())"
                  >
                    {{ $t('gainosChannels.engagement.editSave') }}
                  </Button>
                </div>
              </div>
              <p v-else class="m-0 whitespace-pre-wrap break-words text-sm engagement-fg">{{ comment.bodyText }}</p>

              <!-- Action Bar (hidden for deleted posts) -->
              <div v-if="canInteract" class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <Button type="link" size="small" class="px-1" :disabled="writing || !canComment" @click="replyingToId = replyingToId === comment.id ? null : comment.id; replyText = ''">
                  {{ $t('gainosChannels.engagement.actionReply') }}
                </Button>
                <Button
                  v-if="canPrivateReply(comment)"
                  type="link"
                  size="small"
                  class="px-1"
                  :disabled="writing"
                  @click="openPrivateReply(comment)"
                >
                  {{ $t('gainosChannels.engagement.actionPrivateReply') }}
                </Button>
                <Button
                  v-if="canLike(comment.provider)"
                  type="link"
                  size="small"
                  class="px-1 tabular-nums"
                  :disabled="writing"
                  @click="handleCommentAction(comment, comment.isLikedByAccount ? 'unlike' : 'like')"
                >
                  {{ comment.isLikedByAccount ? $t('gainosChannels.engagement.actionUnlike') : $t('gainosChannels.engagement.actionLike') }}
                  <span v-if="comment.likeCount > 0" class="ml-0.5">({{ formatNumber(comment.likeCount) }})</span>
                </Button>
                <span v-else-if="comment.likeCount > 0" class="px-1 tabular-nums engagement-muted">
                  ♥ {{ formatNumber(comment.likeCount) }}
                </span>

                <Button
                  v-if="canHide(comment.provider)"
                  type="link"
                  size="small"
                  class="px-1"
                  :disabled="writing"
                  @click="handleCommentAction(comment, comment.isHidden ? 'unhide' : 'hide')"
                >
                  {{ comment.isHidden ? $t('gainosChannels.engagement.actionUnhide') : $t('gainosChannels.engagement.actionHide') }}
                </Button>
                <Button
                  v-if="canPin(comment.provider)"
                  type="link"
                  size="small"
                  class="px-1"
                  :disabled="writing"
                  @click="handleCommentAction(comment, comment.isPinned ? 'unpin' : 'pin')"
                >
                  {{ comment.isPinned ? $t('gainosChannels.engagement.actionUnpin') : $t('gainosChannels.engagement.actionPin') }}
                </Button>
                <Button
                  v-if="canEdit(comment.provider)"
                  type="link"
                  size="small"
                  class="px-1"
                  :disabled="writing"
                  @click="editingCommentId = comment.id; editText = comment.bodyText"
                >
                  {{ $t('gainosChannels.engagement.actionEdit') }}
                </Button>
                <Popconfirm
                  v-if="canDelete(comment)"
                  :title="$t('gainosChannels.engagement.deleteConfirm')"
                  :ok-text="$t('gainosChannels.confirm')"
                  :cancel-text="$t('gainosChannels.cancel')"
                  @confirm="handleDeleteComment(comment)"
                >
                  <Button type="link" size="small" danger class="px-1" :disabled="writing">
                    {{ $t('gainosChannels.engagement.actionDelete') }}
                  </Button>
                </Popconfirm>
              </div>

              <!-- Inline Reply Composer -->
              <div v-if="canComment && replyingToId === comment.id" class="mt-1 grid gap-2 rounded-md border border-[var(--gs-border)] p-2.5">
                <textarea
                  v-model="replyText"
                  rows="2"
                  maxlength="2000"
                  class="engagement-textarea"
                  :placeholder="$t('gainosChannels.engagement.replyPlaceholder')"
                  :disabled="writing"
                ></textarea>
                <div class="flex justify-end gap-1.5">
                  <Button size="small" :disabled="writing" @click="replyingToId = null">{{ $t('gainosChannels.cancel') }}</Button>
                  <Button
                    size="small"
                    type="primary"
                    :loading="submittingReply"
                    :disabled="!replyText.trim() || writing"
                    @click="handleSendReply(comment)"
                  >
                    {{ $t('gainosChannels.engagement.sendReply') }}
                  </Button>
                </div>
              </div>

              <!-- Nested Replies Toggle & Thread -->
              <div v-if="comment.replyCount > 0 || (repliesByParent[comment.id]?.length ?? 0) > 0" class="grid gap-1.5 pt-1">
                <div class="flex items-center gap-2">
                  <Button type="link" size="small" class="px-0 text-xs" :loading="loadingReplies[comment.id]" @click="toggleReplies(comment)">
                    {{ expandedReplies[comment.id]
                      ? $t('gainosChannels.engagement.collapseReplies')
                      : $t('gainosChannels.engagement.expandReplies', { count: comment.replyCount }) }}
                  </Button>
                  <Button
                    v-if="canInteract && expandedReplies[comment.id] && comment.provider !== 'x'"
                    type="link"
                    size="small"
                    class="px-0 text-xs"
                    :loading="loadingReplies[comment.id]"
                    @click="handleSyncReplies(comment)"
                  >
                    {{ $t('gainosChannels.engagement.syncReplies') }}
                  </Button>
                </div>
                <ul
                  v-if="expandedReplies[comment.id] && repliesByParent[comment.id]?.length"
                  class="m-0 grid list-none gap-2 border-l-2 border-[var(--gs-border)] pl-3"
                >
                  <li v-for="reply in repliesByParent[comment.id]" :key="reply.id" class="grid gap-1 text-xs">
                    <div class="flex flex-wrap items-center justify-between gap-1">
                      <span class="font-medium engagement-fg">
                        {{ reply.authorDisplayName || (reply.authorHandle ? `@${reply.authorHandle}` : $t('gainosChannels.engagement.anonymousUser')) }}
                        <Tag v-if="reply.isOwnComment" color="green" class="ml-1 m-0">{{ $t('gainosChannels.engagement.badgeOwn') }}</Tag>
                      </span>
                      <span class="tabular-nums engagement-muted">{{ formatDate(reply.commentedAt) }}</span>
                    </div>
                    <p class="m-0 whitespace-pre-wrap break-words text-sm engagement-fg">{{ reply.bodyText }}</p>
                    <div v-if="canInteract" class="flex flex-wrap items-center gap-2">
                      <Button
                        v-if="canLike(reply.provider)"
                        type="link"
                        size="small"
                        class="px-0 text-xs"
                        :disabled="writing"
                        @click="handleCommentAction(reply, reply.isLikedByAccount ? 'unlike' : 'like')"
                      >
                        {{ reply.isLikedByAccount ? $t('gainosChannels.engagement.actionUnlike') : $t('gainosChannels.engagement.actionLike') }}
                      </Button>
                      <Popconfirm
                        v-if="canDelete(reply)"
                        :title="$t('gainosChannels.engagement.deleteConfirm')"
                        :ok-text="$t('gainosChannels.confirm')"
                        :cancel-text="$t('gainosChannels.cancel')"
                        @confirm="handleDeleteComment(reply)"
                      >
                        <Button type="link" size="small" danger class="px-0 text-xs" :disabled="writing">
                          {{ $t('gainosChannels.engagement.actionDelete') }}
                        </Button>
                      </Popconfirm>
                    </div>
                  </li>
                </ul>
                <Button v-if="expandedReplies[comment.id] && replyCursors[comment.id]" size="small"
                  :loading="loadingReplies[comment.id]" @click="loadReplies(comment, 'more')">
                  {{ $t('gainosChannels.engagement.loadMoreComments') }}
                </Button>
              </div>
            </li>
          </ul>

          <div v-if="commentsNextCursor" class="flex justify-center pt-1">
            <Button size="small" :loading="loadingMoreComments" @click="loadComments(false)">
              {{ $t('gainosChannels.engagement.loadMoreComments') }}
            </Button>
          </div>
        </div>
      </TabPane>

      <!-- Tab 3: 发布内容与设置 -->
      <TabPane key="details" :tab="$t('gainosChannels.engagement.tabDetails')">
        <p v-if="taskLoading && !task" role="status" class="m-0 py-4 text-sm engagement-muted">
          {{ $t('gainosChannels.loading') }}
        </p>
        <Alert v-else-if="taskLoadError && !task" :message="taskLoadError" type="error" show-icon />
        <div v-else-if="task" class="grid gap-4">
          <section class="engagement-card grid gap-2 rounded-lg border p-3.5">
            <h3 class="m-0 text-xs font-semibold engagement-muted">{{ $t('gainosChannels.engagement.detailsTextTitle') }}</h3>
            <p class="m-0 whitespace-pre-wrap break-words text-sm leading-relaxed engagement-fg">
              {{ taskDetailsText || $t('gainosChannels.publishing.noText') }}
            </p>
          </section>

          <section class="engagement-card grid gap-2 rounded-lg border p-3.5">
            <h3 class="m-0 text-xs font-semibold engagement-muted">{{ $t('gainosChannels.engagement.detailsMediaTitle') }}</h3>
            <template v-if="taskAssetIds.length > 0">
              <div class="flex flex-wrap items-center gap-2 text-xs">
                <GsTag tone="neutral">{{ taskContentTypeLabel }}</GsTag>
                <span class="font-medium engagement-fg">
                  {{ $t('gainosChannels.engagement.detailsMediaCount', { count: taskAssetIds.length, type: taskContentTypeLabel }) }}
                </span>
              </div>
              <p class="m-0 text-xs engagement-muted">
                {{ $t('gainosChannels.engagement.detailsMediaArchivedHint') }}
              </p>
            </template>
            <p v-else class="m-0 text-xs engagement-muted">
              {{ $t('gainosChannels.engagement.detailsMediaNone') }}
            </p>
          </section>

          <section class="engagement-card grid gap-2.5 rounded-lg border p-3.5">
            <h3 class="m-0 text-xs font-semibold engagement-muted">{{ $t('gainosChannels.engagement.detailsSettingsTitle') }}</h3>
            <div v-if="taskOptionChips.length" class="flex flex-wrap gap-1.5">
              <GsTag v-for="chip in taskOptionChips" :key="chip.key" tone="info">
                {{ chip.label }}
              </GsTag>
            </div>
            <p v-else class="m-0 text-xs engagement-muted">
              {{ $t('gainosChannels.engagement.detailsNoExtraSettings') }}
            </p>
          </section>

          <section class="engagement-card grid gap-2.5 rounded-lg border p-3.5 text-xs">
            <h3 class="m-0 font-semibold engagement-muted">{{ $t('gainosChannels.engagement.detailsMetaTitle') }}</h3>
            <div class="flex items-center gap-2">
              <ChannelPlatformIcon :provider="task.provider" size="sm" :muted="isDeleted" />
              <span class="font-medium engagement-fg">{{ accountName }}</span>
              <GsTag tone="neutral">{{ platformLabel(task.provider) }}</GsTag>
            </div>
            <div class="grid gap-1.5 pt-1">
              <div class="flex items-center justify-between gap-2">
                <span class="engagement-muted">{{ $t('gainosChannels.engagement.detailsPublisher') }}</span>
                <span class="font-medium engagement-fg">{{ task.actorName || $t('gainosChannels.history.publisherUnknown') }}</span>
              </div>
              <div v-if="taskCreatedAt" class="flex items-center justify-between gap-2">
                <span class="engagement-muted">{{ $t('gainosChannels.engagement.detailsCreatedAt') }}</span>
                <span class="tabular-nums engagement-fg">{{ formatDate(taskCreatedAt) }}</span>
              </div>
              <div v-if="task.deletedAt" class="flex items-center justify-between gap-2">
                <span class="engagement-muted">{{ $t('gainosChannels.engagement.detailsDeleteBy') }}</span>
                <span class="font-medium engagement-fg">{{ task.deletedByName || $t('gainosChannels.history.publisherUnknown') }}</span>
              </div>
              <div v-if="task.deletedAt" class="flex items-center justify-between gap-2">
                <span class="engagement-muted">{{ $t('gainosChannels.engagement.detailsDeletedAt') }}</span>
                <span class="tabular-nums engagement-fg">{{ formatDate(task.deletedAt) }}</span>
              </div>
            </div>
          </section>
        </div>
      </TabPane>
    </Tabs>

    <!-- Instagram 7-day Private Reply Modal -->
    <Modal
      :open="!!privateReplyTarget"
      :title="$t('gainosChannels.engagement.privateReplyTitle')"
      :ok-text="$t('gainosChannels.engagement.sendReply')"
      :cancel-text="$t('gainosChannels.cancel')"
      :confirm-loading="sendingPrivateReply"
      :closable="!sendingPrivateReply"
      :mask-closable="!sendingPrivateReply"
      :keyboard="!sendingPrivateReply"
      :cancel-button-props="{ disabled: sendingPrivateReply }"
      :ok-button-props="{ disabled: !canInteract || !privateReplyMessage.trim() }"
      @cancel="!sendingPrivateReply && (privateReplyTarget = null)"
      @ok="submitPrivateReply"
    >
      <div class="grid gap-3">
        <Alert v-if="privateReplyError" :message="privateReplyError" type="error" show-icon />
        <p class="m-0 text-xs engagement-muted">{{ $t('gainosChannels.engagement.privateReplyHint') }}</p>
        <textarea
          v-model="privateReplyMessage"
          :disabled="sendingPrivateReply"
          rows="3"
          maxlength="1000"
          class="engagement-textarea"
          :placeholder="$t('gainosChannels.engagement.privateReplyPlaceholder')"
        ></textarea>
        <div class="grid gap-2">
          <div v-for="(btn, idx) in privateReplyButtons" :key="idx" class="flex items-center gap-2">
            <input
              v-model="btn.title"
              :disabled="sendingPrivateReply"
              maxlength="20"
              class="engagement-input flex-1"
              :placeholder="$t('gainosChannels.engagement.privateReplyBtnTitle')"
            />
            <input
              v-model="btn.url"
              :disabled="sendingPrivateReply"
              class="engagement-input flex-[1.5]"
              :placeholder="$t('gainosChannels.engagement.privateReplyBtnUrl')"
            />
            <Button size="small" danger :disabled="sendingPrivateReply" @click="removePrivateReplyButton(idx)">{{ $t('gainosChannels.remove') }}</Button>
          </div>
          <div v-if="privateReplyButtons.length < 3">
            <Button size="small" :disabled="sendingPrivateReply" @click="addPrivateReplyButton">{{ $t('gainosChannels.engagement.privateReplyAddBtn') }}</Button>
          </div>
        </div>
      </div>
    </Modal>
  </GsDrawer>
</template>

<style scoped>
.engagement-fg { color: var(--gs-fg); }
.engagement-muted { color: var(--gs-fg-2); }
.engagement-link { color: var(--gs-accent); text-decoration: underline; text-underline-offset: 2px; }
.engagement-card { border-color: var(--gs-border); background: var(--gs-surface); }
.engagement-subcard { border-color: var(--gs-border); background: var(--gs-surface-2); }
.engagement-textarea, .engagement-input {
  width: 100%;
  border: 1px solid var(--gs-border);
  border-radius: 6px;
  padding: 6px 10px;
  font-size: 13px;
  background: var(--gs-surface);
  color: var(--gs-fg);
}
.engagement-textarea:focus-visible, .engagement-input:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 2px;
}
.engagement-spark-line { stroke: var(--gs-accent); }
.engagement-spark-dot { fill: var(--gs-accent); }
.engagement-spark-origin { fill: var(--gs-surface); stroke: var(--gs-accent); stroke-width: 2; }
.engagement-spark-halo { fill: var(--gs-accent); fill-opacity: 0.18; }
.engagement-spark-area { fill: var(--gs-accent); fill-opacity: 0.12; }
.engagement-spark-grid { stroke: var(--gs-border); }
.engagement-spark-guide { stroke: var(--gs-accent); stroke-opacity: 0.45; }
.engagement-spark-label { fill: var(--gs-fg-2); font-size: 10px; font-variant-numeric: tabular-nums; }
.engagement-bar-bg { background: var(--gs-border); }
.engagement-bar-fill { background: var(--gs-accent); }
</style>
