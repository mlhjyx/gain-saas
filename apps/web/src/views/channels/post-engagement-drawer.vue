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

import { channelError, channelsApi } from '#/api/channels';
import GsDrawer from '#/components/gainos/ui/gs-drawer.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { $t } from '#/locales';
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
const trendMetric = ref<CoreMetricKey>('viewsCount');

// X Engagements
const xKind = ref<XEngagementKind>('liking_users');
const xEngagements = shallowRef<null | XEngagementsResult>(null);
const loadingXEngagements = ref(false);
const loadingMoreXEngagements = ref(false);

// Comments state
const comments = ref<PostCommentItem[]>([]);
const commentsNextCursor = ref<null | string>(null);
const loadingComments = ref(false);
const loadingMoreComments = ref(false);
const includeHidden = ref(true);
const commentsError = ref('');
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

// Instagram Private Reply Modal
const privateReplyTarget = shallowRef<null | PostCommentItem>(null);
const privateReplyMessage = ref('');
const privateReplyButtons = ref<Array<{ title: string; url: string }>>([]);
const sendingPrivateReply = ref(false);
const privateReplyError = ref('');

// Cooldown countdown ticker + non-X silent local auto-refresh (60s)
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
function startAutoPollIfUnlimited() {
  stopAutoPoll();
  if (!open.value || !taskId.value || provider.value === 'x' || isDeleted.value) return;
  autoPollTimer = setInterval(() => {
    if (!open.value || !taskId.value || provider.value === 'x' || isDeleted.value) return;
    void loadAnalytics(true);
    if (activeTab.value === 'comments' && !commentsNextCursor.value) {
      void loadComments(true, true);
    }
  }, 60_000);
}
onUnmounted(() => {
  stopTicker();
  stopAutoPoll();
});

const taskId = computed(() => props.task?.taskId ?? null);
const isDeleted = computed(() => Boolean(props.task?.deletedAt));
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
const provider = computed(() => analytics.value?.provider ?? (props.task?.provider as 'facebook' | 'instagram' | 'tiktok' | 'x' | undefined));

const cooldownSeconds = computed(() => {
  const until = analytics.value?.sync.cooldownUntil;
  if (!until) return 0;
  const diff = Math.ceil((new Date(until).getTime() - nowMs.value) / 1000);
  return diff > 0 ? diff : 0;
});

const xEngagementCooldownSeconds = computed(() => {
  const until = xEngagements.value?.nextSyncAllowedAt;
  if (!until) return 0;
  const diff = Math.ceil((new Date(until).getTime() - nowMs.value) / 1000);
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
  if (comment.provider !== 'instagram') return false;
  const ageMs = Date.now() - new Date(comment.commentedAt).getTime();
  return ageMs <= 7 * 24 * 60 * 60 * 1000;
}
function canDelete(comment: PostCommentItem): boolean {
  if (!props.isAdmin) return false;
  if (comment.provider === 'tiktok' || comment.provider === 'x') return comment.isOwnComment;
  return true;
}

let analyticsReqSeq = 0;
let commentsReqSeq = 0;
let xEngReqSeq = 0;

async function loadAnalytics(silentRefresh = false) {
  const id = taskId.value;
  if (!id) return;
  const req = ++analyticsReqSeq;
  if (!silentRefresh) {
    loadingAnalytics.value = true;
    analyticsError.value = '';
  }
  try {
    const result = await channelsApi.postAnalytics(id);
    if (req !== analyticsReqSeq || taskId.value !== id) return;
    analytics.value = result;
    if (!silentRefresh && result.provider === 'x') {
      void loadXEngagementsCache(xKind.value);
    }
    startAutoPollIfUnlimited();
  } catch (error) {
    if (req !== analyticsReqSeq || taskId.value !== id) return;
    if (!silentRefresh) analyticsError.value = channelError(error);
  } finally {
    if (req === analyticsReqSeq && !silentRefresh) loadingAnalytics.value = false;
  }
}

async function loadComments(reset = true, silentRefresh = false) {
  const id = taskId.value;
  if (!id) return;
  const req = ++commentsReqSeq;
  if (reset) {
    if (!silentRefresh) {
      loadingComments.value = true;
      commentsError.value = '';
    }
  } else {
    loadingMoreComments.value = true;
  }
  try {
    const page = await channelsApi.postComments(id, {
      cursor: reset ? null : commentsNextCursor.value,
      includeHidden: includeHidden.value,
      limit: 20,
    });
    if (req !== commentsReqSeq || taskId.value !== id) return;
    comments.value = reset ? page.items : [...comments.value, ...page.items];
    commentsNextCursor.value = page.nextCursor;
  } catch (error) {
    if (req !== commentsReqSeq || taskId.value !== id) return;
    if (!silentRefresh) commentsError.value = channelError(error);
  } finally {
    if (req === commentsReqSeq) {
      if (!silentRefresh) loadingComments.value = false;
      loadingMoreComments.value = false;
    }
  }
}

async function handleRefresh() {
  const id = taskId.value;
  if (!id || isDeleted.value || refreshing.value || cooldownSeconds.value > 0) return;
  refreshing.value = true;
  analyticsError.value = '';
  try {
    analytics.value = await channelsApi.refreshPostAnalytics(id);
    await loadComments(true);
    emit('updated', id);
  } catch (error) {
    analyticsError.value = channelError(error);
  } finally {
    refreshing.value = false;
  }
}

async function handleSyncFacebookInsights() {
  const id = taskId.value;
  if (!id || isDeleted.value || syncingInsights.value) return;
  syncingInsights.value = true;
  analyticsError.value = '';
  try {
    analytics.value = await channelsApi.syncFacebookInsights(id);
    emit('updated', id);
  } catch (error) {
    analyticsError.value = channelError(error);
  } finally {
    syncingInsights.value = false;
  }
}

async function loadXEngagementsCache(kind: XEngagementKind) {
  const id = taskId.value;
  if (!id) return;
  const req = ++xEngReqSeq;
  xKind.value = kind;
  loadingXEngagements.value = true;
  try {
    const result = await channelsApi.xEngagements(id, kind);
    if (req !== xEngReqSeq || taskId.value !== id) return;
    xEngagements.value = result;
  } catch {
    if (req === xEngReqSeq && taskId.value === id) xEngagements.value = null;
  } finally {
    if (req === xEngReqSeq) loadingXEngagements.value = false;
  }
}

async function handleSyncXEngagements() {
  const id = taskId.value;
  if (!id || isDeleted.value || loadingXEngagements.value) return;
  loadingXEngagements.value = true;
  analyticsError.value = '';
  try {
    xEngagements.value = await channelsApi.syncXEngagements(id, xKind.value);
  } catch (error) {
    analyticsError.value = channelError(error);
  } finally {
    loadingXEngagements.value = false;
  }
}

/** S-137：X 互动列表按需加载下一页（仍计入 X 小时次数与日读费用上限）。 */
async function handleLoadMoreXEngagements() {
  const id = taskId.value;
  const cursor = xEngagements.value?.nextCursor;
  if (!id || isDeleted.value || !cursor || loadingXEngagements.value || loadingMoreXEngagements.value) return;
  loadingMoreXEngagements.value = true;
  analyticsError.value = '';
  try {
    xEngagements.value = await channelsApi.syncXEngagements(id, xKind.value, cursor);
  } catch (error) {
    analyticsError.value = channelError(error);
  } finally {
    loadingMoreXEngagements.value = false;
  }
}

async function handleCreateComment() {
  const id = taskId.value;
  const text = newCommentText.value.trim();
  if (!id || isDeleted.value || !text || submittingComment.value) return;
  submittingComment.value = true;
  commentsError.value = '';
  commentsNotice.value = '';
  try {
    const res = await channelsApi.createComment(id, { message: text }, crypto.randomUUID());
    comments.value = [res.comment, ...comments.value];
    newCommentText.value = '';
    if (res.delayedIndexHint) {
      commentsNotice.value = $t('gainosChannels.engagement.tiktokDelayHint');
    }
    emit('updated', id);
  } catch (error) {
    commentsError.value = channelError(error);
  } finally {
    submittingComment.value = false;
  }
}

async function handleSendReply(parent: PostCommentItem) {
  const id = taskId.value;
  const text = replyText.value.trim();
  if (!id || isDeleted.value || !text || submittingReply.value) return;
  submittingReply.value = true;
  commentsError.value = '';
  commentsNotice.value = '';
  try {
    const res = await channelsApi.createComment(
      id,
      { message: text, parentCommentId: parent.id },
      crypto.randomUUID(),
    );
    const prev = repliesByParent.value[parent.id] ?? [];
    repliesByParent.value = { ...repliesByParent.value, [parent.id]: [res.comment, ...prev] };
    expandedReplies.value = { ...expandedReplies.value, [parent.id]: true };
    comments.value = comments.value.map((c) => c.id === parent.id ? { ...c, replyCount: c.replyCount + 1 } : c);
    replyingToId.value = null;
    replyText.value = '';
    if (res.delayedIndexHint) {
      commentsNotice.value = $t('gainosChannels.engagement.tiktokDelayHint');
    }
    emit('updated', id);
  } catch (error) {
    commentsError.value = channelError(error);
  } finally {
    submittingReply.value = false;
  }
}

async function toggleReplies(parent: PostCommentItem) {
  const id = taskId.value;
  if (!id) return;
  const isOpen = !!expandedReplies.value[parent.id];
  if (isOpen) {
    expandedReplies.value = { ...expandedReplies.value, [parent.id]: false };
    return;
  }
  expandedReplies.value = { ...expandedReplies.value, [parent.id]: true };
  if (repliesByParent.value[parent.id]?.length) return;
  loadingReplies.value = { ...loadingReplies.value, [parent.id]: true };
  const reqSeq = commentsReqSeq;
  try {
    const local = await channelsApi.postComments(id, {
      parentCommentId: parent.id,
      includeHidden: includeHidden.value,
      limit: 50,
    });
    if (taskId.value !== id || commentsReqSeq !== reqSeq) return;
    if (!isDeleted.value && local.items.length === 0 && parent.replyCount > 0 && parent.provider !== 'x') {
      const synced = await channelsApi.syncCommentReplies(id, parent.id);
      if (taskId.value !== id || commentsReqSeq !== reqSeq) return;
      repliesByParent.value = { ...repliesByParent.value, [parent.id]: synced.items };
    } else {
      repliesByParent.value = { ...repliesByParent.value, [parent.id]: local.items };
    }
  } catch (error) {
    if (taskId.value === id && commentsReqSeq === reqSeq) commentsError.value = channelError(error);
  } finally {
    if (taskId.value === id) loadingReplies.value = { ...loadingReplies.value, [parent.id]: false };
  }
}

async function handleSyncReplies(parent: PostCommentItem) {
  const id = taskId.value;
  if (!id || isDeleted.value) return;
  const reqSeq = commentsReqSeq;
  loadingReplies.value = { ...loadingReplies.value, [parent.id]: true };
  try {
    const synced = await channelsApi.syncCommentReplies(id, parent.id);
    if (taskId.value !== id || commentsReqSeq !== reqSeq) return;
    repliesByParent.value = { ...repliesByParent.value, [parent.id]: synced.items };
    expandedReplies.value = { ...expandedReplies.value, [parent.id]: true };
  } catch (error) {
    if (taskId.value === id && commentsReqSeq === reqSeq) commentsError.value = channelError(error);
  } finally {
    if (taskId.value === id) loadingReplies.value = { ...loadingReplies.value, [parent.id]: false };
  }
}

function replaceCommentItem(updated: PostCommentItem) {
  comments.value = comments.value.map((c) => c.id === updated.id ? updated : c);
  const nextReplies: Record<string, PostCommentItem[]> = {};
  for (const [parentId, list] of Object.entries(repliesByParent.value)) {
    nextReplies[parentId] = list.map((c) => c.id === updated.id ? updated : c);
  }
  repliesByParent.value = nextReplies;
}

async function handleCommentAction(comment: PostCommentItem, action: CommentActionVerb, message?: string) {
  const id = taskId.value;
  if (!id || isDeleted.value || actingCommentId.value) return;
  actingCommentId.value = comment.id;
  commentsError.value = '';
  try {
    const res = await channelsApi.actOnComment(id, comment.id, { action, ...(message === undefined ? {} : { message }) });
    replaceCommentItem(res.comment);
    if (action === 'edit') {
      editingCommentId.value = null;
      editText.value = '';
    }
    emit('updated', id);
  } catch (error) {
    commentsError.value = channelError(error);
  } finally {
    actingCommentId.value = null;
  }
}

async function handleDeleteComment(comment: PostCommentItem) {
  const id = taskId.value;
  if (!id || isDeleted.value || actingCommentId.value) return;
  actingCommentId.value = comment.id;
  commentsError.value = '';
  try {
    await channelsApi.deleteComment(id, comment.id);
    comments.value = comments.value.filter((c) => c.id !== comment.id);
    const nextReplies: Record<string, PostCommentItem[]> = {};
    for (const [parentId, list] of Object.entries(repliesByParent.value)) {
      nextReplies[parentId] = list.filter((c) => c.id !== comment.id);
    }
    repliesByParent.value = nextReplies;
    emit('updated', id);
  } catch (error) {
    commentsError.value = channelError(error);
  } finally {
    actingCommentId.value = null;
  }
}

async function handleToggleCommentsEnabled(checked: boolean | number | string) {
  const id = taskId.value;
  if (!id || isDeleted.value || togglingCommentsEnabled.value) return;
  togglingCommentsEnabled.value = true;
  commentsError.value = '';
  try {
    await channelsApi.updateCommentSettings(id, checked === true);
    await loadAnalytics();
  } catch (error) {
    commentsError.value = channelError(error);
  } finally {
    togglingCommentsEnabled.value = false;
  }
}

function openPrivateReply(comment: PostCommentItem) {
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
  if (!id || isDeleted.value || !target || !msg || sendingPrivateReply.value) return;
  const buttons = privateReplyButtons.value
    .map((b) => ({ title: b.title.trim(), url: b.url.trim() }))
    .filter((b) => b.title || b.url);
  sendingPrivateReply.value = true;
  privateReplyError.value = '';
  try {
    const res = await channelsApi.sendPrivateReply(
      id,
      target.id,
      { message: msg, ...(buttons.length ? { buttons } : {}) },
      crypto.randomUUID(),
    );
    replaceCommentItem({ ...target, privateRepliedAt: res.privateRepliedAt });
    privateReplyTarget.value = null;
    commentsNotice.value = $t('gainosChannels.engagement.privateReplySent');
  } catch (error) {
    privateReplyError.value = channelError(error);
  } finally {
    sendingPrivateReply.value = false;
  }
}

watch(
  [open, taskId],
  ([isOpen, id]) => {
    stopTicker();
    stopAutoPoll();
    analyticsReqSeq += 1;
    commentsReqSeq += 1;
    xEngReqSeq += 1;
    analytics.value = null;
    comments.value = [];
    commentsNextCursor.value = null;
    expandedReplies.value = {};
    repliesByParent.value = {};
    loadingReplies.value = {};
    xEngagements.value = null;
    commentsNotice.value = '';
    commentsError.value = '';
    analyticsError.value = '';
    replyingToId.value = null;
    replyText.value = '';
    editingCommentId.value = null;
    editText.value = '';
    privateReplyTarget.value = null;
    loadingAnalytics.value = false;
    loadingComments.value = false;
    loadingMoreComments.value = false;
    if (!isOpen || !id) return;
    activeTab.value = props.initialTab;
    void loadAnalytics();
    void loadComments(true);
  },
  { immediate: true },
);

watch(includeHidden, () => {
  if (open.value && taskId.value) {
    void loadComments(true);
  }
});

watch(isDeleted, (deleted) => {
  if (!deleted) return;
  stopAutoPoll();
  replyingToId.value = null;
  replyText.value = '';
  editingCommentId.value = null;
  editText.value = '';
  privateReplyTarget.value = null;
});

watch(
  () => props.refreshSignal,
  () => {
    if (open.value && taskId.value && !isDeleted.value) {
      void loadAnalytics();
    }
  },
);
</script>

<template>
  <GsDrawer
    v-model:open="open"
    size="lg"
    :title="drawerTitle"
    :subtitle="drawerSubtitle"
  >
    <template #extra>
      <div class="flex items-center gap-2">
        <a
          v-if="!isDeleted && (analytics?.resultUrl || task?.resultUrl)"
          :href="(analytics?.resultUrl || task?.resultUrl)!"
          target="_blank"
          rel="noopener noreferrer"
          class="engagement-link text-xs"
        >
          {{ $t('gainosChannels.engagement.viewOriginal') }}
        </a>
        <Button
          v-if="!isDeleted"
          size="small"
          type="primary"
          :loading="refreshing"
          :disabled="cooldownSeconds > 0 || !taskId"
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

    <Tabs v-model:activeKey="activeTab" class="engagement-tabs">
      <!-- Tab 1: 数据概览 -->
      <TabPane key="analytics" :tab="$t('gainosChannels.engagement.tabAnalytics')">
        <p v-if="taskLoading && !task" role="status" class="m-0 py-4 text-sm engagement-muted">
          {{ $t('gainosChannels.loading') }}
        </p>
        <Alert v-else-if="taskLoadError && !task" :message="taskLoadError" type="error" show-icon />
        <div v-else class="grid gap-4">
          <Alert v-if="analyticsError" :message="analyticsError" type="error" show-icon />
          <Alert
            v-if="analytics?.sync.status === 'reauth_required'"
            :message="$t('gainosChannels.engagement.reauthAlert')"
            type="warning"
            show-icon
          />
          <Alert
            v-else-if="analytics?.sync.status === 'not_found'"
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
            v-if="analytics?.provider === 'x'"
            :message="$t('gainosChannels.engagement.xRateLimitNotice')"
            type="info"
            show-icon
          />
          <p v-else-if="analytics" class="m-0 text-xs engagement-muted">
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
                    <Button v-if="!isDeleted" size="small" :loading="syncingInsights" @click="handleSyncFacebookInsights">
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
                        v-if="!isDeleted"
                        size="small"
                        :loading="loadingXEngagements"
                        :disabled="xEngagementCooldownSeconds > 0"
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
                    <p v-else class="m-0 engagement-muted">{{ $t('gainosChannels.engagement.xListEmpty') }}</p>
                    <div
                      v-if="!isDeleted && xEngagements?.hasMore && xEngagements?.nextCursor"
                      class="flex flex-wrap items-center justify-between gap-2 pt-1"
                    >
                      <span class="text-[11px] engagement-muted">
                        {{ $t('gainosChannels.engagement.xLoadMoreBudgetHint') }}
                      </span>
                      <Button
                        data-gs="x-engagements-load-more"
                        size="small"
                        :loading="loadingMoreXEngagements"
                        :disabled="loadingXEngagements"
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
          <Alert v-if="commentsNotice" :message="commentsNotice" type="info" show-icon closable @close="commentsNotice = ''" />
          <Alert v-if="commentsError" :message="commentsError" type="error" show-icon closable @close="commentsError = ''" />

          <!-- Toolbar -->
          <div class="flex flex-wrap items-center justify-between gap-2">
            <Checkbox v-if="provider !== 'x'" v-model:checked="includeHidden">
              <span class="text-xs">{{ $t('gainosChannels.engagement.showHidden') }}</span>
            </Checkbox>
            <p v-else class="m-0 text-xs engagement-muted">
              {{ $t('gainosChannels.engagement.xCommentsNotice') }}
            </p>
            <div v-if="!isDeleted && isAdmin && provider === 'instagram'" class="flex items-center gap-2 text-xs">
              <span class="engagement-muted">{{ $t('gainosChannels.engagement.igCommentsToggle') }}</span>
              <Switch
                size="small"
                :checked="commentsEnabledValue"
                :loading="togglingCommentsEnabled"
                @change="handleToggleCommentsEnabled"
              />
            </div>
          </div>

          <!-- Top-level comment composer (member + admin; hidden for deleted posts) -->
          <div v-if="!isDeleted" class="engagement-card grid gap-2 rounded-lg border p-3">
            <textarea
              v-model="newCommentText"
              rows="2"
              maxlength="2000"
              class="engagement-textarea"
              :placeholder="$t('gainosChannels.engagement.newCommentPlaceholder')"
              :disabled="submittingComment || tiktokMissingComments || analytics?.accountStatus !== 'connected'"
            ></textarea>
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] tabular-nums engagement-muted">{{ newCommentText.trim().length }} / 2000</span>
              <Button
                size="small"
                type="primary"
                :loading="submittingComment"
                :disabled="!newCommentText.trim() || tiktokMissingComments || analytics?.accountStatus !== 'connected'"
                @click="handleCreateComment"
              >
                {{ $t('gainosChannels.engagement.sendComment') }}
              </Button>
            </div>
          </div>

          <p v-if="loadingComments && !comments.length" role="status" class="m-0 py-4 text-sm engagement-muted">
            {{ $t('gainosChannels.loading') }}
          </p>
          <p v-else-if="!comments.length" class="m-0 py-4 text-sm engagement-muted">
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
              <div v-if="editingCommentId === comment.id" class="grid gap-2">
                <textarea v-model="editText" rows="2" maxlength="2000" class="engagement-textarea"></textarea>
                <div class="flex justify-end gap-1.5">
                  <Button size="small" @click="editingCommentId = null">{{ $t('gainosChannels.cancel') }}</Button>
                  <Button
                    size="small"
                    type="primary"
                    :loading="actingCommentId === comment.id"
                    :disabled="!editText.trim()"
                    @click="handleCommentAction(comment, 'edit', editText.trim())"
                  >
                    {{ $t('gainosChannels.engagement.editSave') }}
                  </Button>
                </div>
              </div>
              <p v-else class="m-0 whitespace-pre-wrap break-words text-sm engagement-fg">{{ comment.bodyText }}</p>

              <!-- Action Bar (hidden for deleted posts) -->
              <div v-if="!isDeleted" class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <Button type="link" size="small" class="px-1" @click="replyingToId = replyingToId === comment.id ? null : comment.id; replyText = ''">
                  {{ $t('gainosChannels.engagement.actionReply') }}
                </Button>
                <Button
                  v-if="canPrivateReply(comment)"
                  type="link"
                  size="small"
                  class="px-1"
                  @click="openPrivateReply(comment)"
                >
                  {{ $t('gainosChannels.engagement.actionPrivateReply') }}
                </Button>
                <Button
                  v-if="canLike(comment.provider)"
                  type="link"
                  size="small"
                  class="px-1 tabular-nums"
                  :disabled="actingCommentId === comment.id"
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
                  :disabled="actingCommentId === comment.id"
                  @click="handleCommentAction(comment, comment.isHidden ? 'unhide' : 'hide')"
                >
                  {{ comment.isHidden ? $t('gainosChannels.engagement.actionUnhide') : $t('gainosChannels.engagement.actionHide') }}
                </Button>
                <Button
                  v-if="canPin(comment.provider)"
                  type="link"
                  size="small"
                  class="px-1"
                  :disabled="actingCommentId === comment.id"
                  @click="handleCommentAction(comment, comment.isPinned ? 'unpin' : 'pin')"
                >
                  {{ comment.isPinned ? $t('gainosChannels.engagement.actionUnpin') : $t('gainosChannels.engagement.actionPin') }}
                </Button>
                <Button
                  v-if="canEdit(comment.provider)"
                  type="link"
                  size="small"
                  class="px-1"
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
                  <Button type="link" size="small" danger class="px-1" :disabled="actingCommentId === comment.id">
                    {{ $t('gainosChannels.engagement.actionDelete') }}
                  </Button>
                </Popconfirm>
              </div>

              <!-- Inline Reply Composer -->
              <div v-if="replyingToId === comment.id" class="mt-1 grid gap-2 rounded-md border border-[var(--gs-border)] p-2.5">
                <textarea
                  v-model="replyText"
                  rows="2"
                  maxlength="2000"
                  class="engagement-textarea"
                  :placeholder="$t('gainosChannels.engagement.replyPlaceholder')"
                  :disabled="submittingReply"
                ></textarea>
                <div class="flex justify-end gap-1.5">
                  <Button size="small" @click="replyingToId = null">{{ $t('gainosChannels.cancel') }}</Button>
                  <Button
                    size="small"
                    type="primary"
                    :loading="submittingReply"
                    :disabled="!replyText.trim()"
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
                    v-if="!isDeleted && expandedReplies[comment.id] && comment.provider !== 'x'"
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
                    <div v-if="!isDeleted" class="flex flex-wrap items-center gap-2">
                      <Button
                        v-if="canLike(reply.provider)"
                        type="link"
                        size="small"
                        class="px-0 text-xs"
                        :disabled="actingCommentId === reply.id"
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
                        <Button type="link" size="small" danger class="px-0 text-xs" :disabled="actingCommentId === reply.id">
                          {{ $t('gainosChannels.engagement.actionDelete') }}
                        </Button>
                      </Popconfirm>
                    </div>
                  </li>
                </ul>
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
      @cancel="privateReplyTarget = null"
      @ok="submitPrivateReply"
    >
      <div class="grid gap-3">
        <Alert v-if="privateReplyError" :message="privateReplyError" type="error" show-icon />
        <p class="m-0 text-xs engagement-muted">{{ $t('gainosChannels.engagement.privateReplyHint') }}</p>
        <textarea
          v-model="privateReplyMessage"
          rows="3"
          maxlength="1000"
          class="engagement-textarea"
          :placeholder="$t('gainosChannels.engagement.privateReplyPlaceholder')"
        ></textarea>
        <div class="grid gap-2">
          <div v-for="(btn, idx) in privateReplyButtons" :key="idx" class="flex items-center gap-2">
            <input
              v-model="btn.title"
              maxlength="20"
              class="engagement-input flex-1"
              :placeholder="$t('gainosChannels.engagement.privateReplyBtnTitle')"
            />
            <input
              v-model="btn.url"
              class="engagement-input flex-[1.5]"
              :placeholder="$t('gainosChannels.engagement.privateReplyBtnUrl')"
            />
            <Button size="small" danger @click="removePrivateReplyButton(idx)">{{ $t('gainosChannels.remove') }}</Button>
          </div>
          <div v-if="privateReplyButtons.length < 3">
            <Button size="small" @click="addPrivateReplyButton">{{ $t('gainosChannels.engagement.privateReplyAddBtn') }}</Button>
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
