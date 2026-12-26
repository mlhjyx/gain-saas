<script setup lang="ts">
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Heart,
  MessageSquare,
  Pin,
  RefreshCw,
  Reply,
  Send,
  Trash2,
  X,
} from '@lucide/vue';
import { useSessionStore } from '@/stores/session';
import { createIdempotencyLocker, isUnknownOutcomeError } from '@/utils/id';
import { computed, ref, shallowReactive, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  actOnSocialComment,
  createSocialPostComment,
  deleteSocialComment,
  getSocialPostAnalytics,
  getSocialXEngagements,
  listSocialPostComments,
  refreshSocialPostAnalytics,
  syncFacebookPostInsights,
  syncSocialCommentReplies,
  syncSocialXEngagements,
  type SocialCommentActionVerb,
  type SocialPostComment,
  type SocialPublishTaskItem,
  type XEngagementKind,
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
  UiTabs,
  type TabOption,
} from '@/components/ui';

type CommentsDrawerTab = 'analytics' | 'comments' | 'xEngagements';

const open = defineModel<boolean>('open', { default: false });

const props = defineProps<{
  task: SocialPublishTaskItem | null;
}>();

const { t } = useI18n();
const queryClient = useQueryClient();

const activeTab = ref<CommentsDrawerTab>('analytics');
const includeHidden = ref(true);
const extraComments = ref<SocialPostComment[]>([]);
const nextCommentsCursor = ref<string | null>(null);
const loadingMoreComments = ref(false);

const commentInput = ref('');
const replyTarget = ref<SocialPostComment | null>(null);
const pendingDeleteComment = ref<SocialPostComment | null>(null);
const actingCommentKey = ref<string | null>(null);

const repliesByParent = ref<Record<string, SocialPostComment[]>>({});
const expandedReplies = ref<Set<string>>(new Set());
const loadingRepliesFor = ref<string | null>(null);
const syncingRepliesFor = ref<string | null>(null);

const xKind = ref<XEngagementKind>('liking_users');

const taskId = computed(() => props.task?.taskId ?? '');
const isFacebook = computed(() => props.task?.provider === 'facebook');
const isX = computed(() => props.task?.provider === 'x');

const drawerTabs = computed<TabOption[]>(() => {
  const base: TabOption[] = [
    { value: 'analytics', label: t('social.commentsDrawer.tabAnalytics') },
    { value: 'comments', label: t('social.commentsDrawer.tabComments') },
  ];
  if (isX.value) {
    base.push({ value: 'xEngagements', label: t('social.commentsDrawer.tabXEngagements') });
  }
  return base;
});

watch([open, taskId], () => {
  activeTab.value = 'analytics';
  extraComments.value = [];
  nextCommentsCursor.value = null;
  replyTarget.value = null;
  commentInput.value = '';
  pendingDeleteComment.value = null;
  repliesByParent.value = {};
  expandedReplies.value = new Set();
  xKind.value = 'liking_users';
});

function formatError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    return err.userCopy?.title || err.message || fallback;
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function asNullableNumber(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function formatMetricValue(val: number | null): string {
  if (val === null) return '—';
  return val.toLocaleString();
}

function formatDateTime(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return '—';
  const parsed = dayjs(raw);
  return parsed.isValid() ? parsed.format('YYYY-MM-DD HH:mm') : raw;
}

function commentBody(c: SocialPostComment): string {
  if (typeof c.bodyText === 'string' && c.bodyText) return c.bodyText;
  return c.message || '';
}

function commentAuthor(c: SocialPostComment): string {
  if (typeof c.authorDisplayName === 'string' && c.authorDisplayName) return c.authorDisplayName;
  if (c.authorName) return c.authorName;
  if (c.authorHandle) return `@${c.authorHandle.replace(/^@/, '')}`;
  return c.externalCommentId || c.id;
}

function commentTime(c: SocialPostComment): string {
  const raw = typeof c.commentedAt === 'string' && c.commentedAt ? c.commentedAt : c.publishedAt;
  return formatDateTime(raw);
}

function isCommentLiked(c: SocialPostComment): boolean {
  if (typeof c.isLikedByAccount === 'boolean') return c.isLikedByAccount;
  return Boolean(c.isLiked);
}

function isOwnComment(c: SocialPostComment): boolean {
  return c.isOwnComment === true;
}

// ── 1. 帖子指标查询与刷新 / FB Insights 同步 ──

const analyticsQuery = useQuery({
  queryKey: computed(() => queryKeys.social.postAnalytics(taskId.value)),
  queryFn: () => getSocialPostAnalytics(taskId.value),
  enabled: computed(() => open.value && Boolean(taskId.value)),
});

const parsedAnalytics = computed(() => {
  const data = asRecord(analyticsQuery.data.value);
  if (!data) return null;
  const core = asRecord(data.core);
  const sync = asRecord(data.sync);
  const fbInsights = asRecord(data.facebookInsights);
  return {
    core: core
      ? {
          viewsCount: asNullableNumber(core.viewsCount),
          reachCount: asNullableNumber(core.reachCount),
          likesCount: asNullableNumber(core.likesCount),
          commentsCount: asNullableNumber(core.commentsCount),
          sharesCount: asNullableNumber(core.sharesCount),
          savesCount: asNullableNumber(core.savesCount),
        }
      : null,
    sync: sync
      ? {
          status: typeof sync.status === 'string' ? sync.status : '',
          asOf: typeof sync.asOf === 'string' ? sync.asOf : null,
          fromSnapshot: sync.fromSnapshot === true,
          snapshotNotice: typeof sync.snapshotNotice === 'string' ? sync.snapshotNotice : null,
        }
      : null,
    facebookInsights: fbInsights
      ? {
          postMediaView: asNullableNumber(fbInsights.postMediaView),
          reactionsByType: asRecord(fbInsights.reactionsByType) ?? {},
          clicksByType: asRecord(fbInsights.clicksByType) ?? {},
        }
      : null,
    facebookInsightsCachedAt:
      typeof data.facebookInsightsCachedAt === 'string' ? data.facebookInsightsCachedAt : null,
  };
});

const refreshAnalyticsMutation = useMutation({
  mutationFn: () => refreshSocialPostAnalytics(taskId.value),
  onSuccess: () => {
    toast.success(t('social.commentsDrawer.refreshAnalyticsSuccess'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.postAnalytics(taskId.value) });
    void queryClient.invalidateQueries({ queryKey: ['social', 'publish-tasks'] });
  },
  onError: (err) => {
    toast.error(formatError(err, t('social.commentsDrawer.refreshAnalyticsFailed')));
  },
});

const syncFbInsightsMutation = useMutation({
  mutationFn: () => syncFacebookPostInsights(taskId.value),
  onSuccess: () => {
    toast.success(t('social.commentsDrawer.syncFbInsightsSuccess'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.postAnalytics(taskId.value) });
  },
  onError: (err) => {
    toast.error(formatError(err, t('social.commentsDrawer.syncFbInsightsFailed')));
  },
});

// ── 2. 评论树列表、发评、回复、隐藏/置顶/点赞/删评 ──

const commentsQuery = useQuery({
  queryKey: computed(() => [
    ...queryKeys.social.postComments(taskId.value),
    includeHidden.value,
  ]),
  queryFn: () =>
    listSocialPostComments(taskId.value, {
      includeHidden: includeHidden.value,
      limit: 20,
    }),
  enabled: computed(
    () => open.value && Boolean(taskId.value) && activeTab.value === 'comments',
  ),
});

watch(
  () => commentsQuery.data.value,
  (res) => {
    extraComments.value = [];
    nextCommentsCursor.value = res?.nextCursor ?? null;
  },
);

const allComments = computed<SocialPostComment[]>(() => {
  const base = commentsQuery.data.value?.items ?? [];
  if (extraComments.value.length === 0) return base;
  const seen = new Set(base.map((c) => c.id));
  const merged = [...base];
  for (const item of extraComments.value) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
});

async function loadMoreComments() {
  if (!taskId.value || !nextCommentsCursor.value || loadingMoreComments.value) return;
  loadingMoreComments.value = true;
  try {
    const res = await listSocialPostComments(taskId.value, {
      includeHidden: includeHidden.value,
      cursor: nextCommentsCursor.value,
      limit: 20,
    });
    extraComments.value = [...extraComments.value, ...res.items];
    nextCommentsCursor.value = res.nextCursor;
  } catch (err) {
    toast.error(formatError(err, t('social.commentsDrawer.commentsLoading')));
  } finally {
    loadingMoreComments.value = false;
  }
}

async function toggleReplies(comment: SocialPostComment) {
  const next = new Set(expandedReplies.value);
  if (next.has(comment.id)) {
    next.delete(comment.id);
    expandedReplies.value = next;
    return;
  }
  next.add(comment.id);
  expandedReplies.value = next;
  if (!repliesByParent.value[comment.id] && taskId.value) {
    loadingRepliesFor.value = comment.id;
    try {
      const res = await listSocialPostComments(taskId.value, {
        parentCommentId: comment.id,
        includeHidden: includeHidden.value,
        limit: 20,
      });
      repliesByParent.value = {
        ...repliesByParent.value,
        [comment.id]: res.items,
      };
    } catch (err) {
      toast.error(formatError(err, t('social.commentsDrawer.syncRepliesFailed')));
    } finally {
      loadingRepliesFor.value = null;
    }
  }
}

async function handleSyncReplies(comment: SocialPostComment) {
  if (!taskId.value || syncingRepliesFor.value) return;
  syncingRepliesFor.value = comment.id;
  try {
    const res = await syncSocialCommentReplies(taskId.value, comment.id);
    repliesByParent.value = {
      ...repliesByParent.value,
      [comment.id]: res.items,
    };
    const next = new Set(expandedReplies.value);
    next.add(comment.id);
    expandedReplies.value = next;
    toast.success(t('social.commentsDrawer.syncRepliesSuccess'));
  } catch (err) {
    toast.error(formatError(err, t('social.commentsDrawer.syncRepliesFailed')));
  } finally {
    syncingRepliesFor.value = null;
  }
}

interface CommentIntent {
  task: string;
  message: string;
  parentCommentId?: string;
  key: string;
}
const session = useSessionStore();
const generation = session.sessionGeneration;
const locker = session.sessionResource('comment-keys', createIdempotencyLocker);
const pending = session.sessionResource('comment-intents', () => shallowReactive(new Map<string, CommentIntent>()));
const unresolved = computed(() => pending.get(taskId.value));
const checked = shallowRef<CommentIntent>();
watch([open, taskId], () => { checked.value = undefined; });
async function verifyComments() {
  const intent = unresolved.value;
  if (createCommentMutation.isPending.value) return;
  const result = await commentsQuery.refetch();
  if (!intent || result.isError || intent !== unresolved.value) return;
  if (intent.parentCommentId) {
    try {
      const replies = await listSocialPostComments(intent.task, { parentCommentId: intent.parentCommentId, limit: 20 });
      if (intent !== unresolved.value) return;
      repliesByParent.value[intent.parentCommentId] = replies.items;
      expandedReplies.value = new Set([...expandedReplies.value, intent.parentCommentId]);
    } catch {
      toast.error(t('social.commentsDrawer.syncRepliesFailed'));
      return;
    }
  }
  checked.value = intent;
}
function settleComment(intent: CommentIntent) {
  if (pending.get(intent.task) !== intent) return;
  pending.delete(intent.task);
  locker.release(intent.task);
  if (taskId.value === intent.task) {
    commentInput.value = '';
    replyTarget.value = null;
  }
}
function submitComment() {
  const task = taskId.value;
  if (!task || createCommentMutation.isPending.value) return;
  const saved = pending.get(task);
  if (saved ? saved !== checked.value : !commentInput.value.trim()) return;
  const intent = saved ?? { task, key: locker.acquire(task), message: commentInput.value.trim(),
    parentCommentId: replyTarget.value?.id };
  checked.value = undefined;
  pending.set(task, intent);
  createCommentMutation.mutate(intent);
}

const createCommentMutation = useMutation({
  mutationFn: ({ task, message, parentCommentId, key }: CommentIntent) =>
    createSocialPostComment(task, { message, parentCommentId }, key),
  onSuccess: async (res, intent) => {
    settleComment(intent);
    if (generation !== session.sessionGeneration) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.postComments(intent.task) });
    if (intent.task !== taskId.value) return;
    toast.success(
      res.delayedIndexHint
        ? t('social.commentsDrawer.commentDelayedHint')
        : t('social.commentsDrawer.commentSuccess'),
    );
    const parentId = intent.parentCommentId;
    if (parentId && taskId.value) {
      try {
        const refreshed = await listSocialPostComments(taskId.value, {
          parentCommentId: parentId,
          includeHidden: includeHidden.value,
          limit: 20,
        });
        repliesByParent.value = {
          ...repliesByParent.value,
          [parentId]: refreshed.items,
        };
      } catch {
        // ignore secondary reply refresh errors
      }
    }
  },
  onError: (err, intent) => {
    if (!isUnknownOutcomeError(err)) {
      pending.delete(intent.task);
      locker.release(intent.task);
    }
    if (generation !== session.sessionGeneration || taskId.value !== intent.task) return;
    toast.error(isUnknownOutcomeError(err) ? t('social.commentsDrawer.uncertain')
      : formatError(err, t('social.commentsDrawer.commentFailed')));
  },
});

async function handleCommentAction(comment: SocialPostComment, action: SocialCommentActionVerb) {
  if (!taskId.value || actingCommentKey.value) return;
  actingCommentKey.value = `${comment.id}:${action}`;
  try {
    await actOnSocialComment(taskId.value, comment.id, { action });
    toast.success(t('social.commentsDrawer.actionSuccess'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.postComments(taskId.value) });
  } catch (err) {
    toast.error(formatError(err, t('social.commentsDrawer.actionFailed')));
  } finally {
    actingCommentKey.value = null;
  }
}

const deleteCommentMutation = useMutation({
  mutationFn: async () => {
    if (!taskId.value || !pendingDeleteComment.value) throw new Error('Missing comment');
    return deleteSocialComment(taskId.value, pendingDeleteComment.value.id);
  },
  onSuccess: () => {
    toast.success(t('social.commentsDrawer.actionSuccess'));
    pendingDeleteComment.value = null;
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.postComments(taskId.value) });
  },
  onError: (err) => {
    toast.error(formatError(err, t('social.commentsDrawer.actionFailed')));
  },
});

const deleteDialogOpen = computed({
  get: () => Boolean(pendingDeleteComment.value),
  set: (val: boolean) => {
    if (!val) pendingDeleteComment.value = null;
  },
});

// ── 3. X 平台互动明细（按需读取缓存 + 手动同步） ──

const xEngagementsQuery = useQuery({
  queryKey: computed(() => queryKeys.social.xEngagements(taskId.value, xKind.value)),
  queryFn: () => getSocialXEngagements(taskId.value, xKind.value),
  enabled: computed(
    () =>
      open.value &&
      Boolean(taskId.value) &&
      isX.value &&
      activeTab.value === 'xEngagements',
  ),
});

const parsedXEngagements = computed(() => {
  const data = asRecord(xEngagementsQuery.data.value);
  if (!data) {
    return {
      items: [] as Array<Record<string, unknown>>,
      cachedAt: null as string | null,
      nextSyncAllowedAt: null as string | null,
      nextCursor: null as string | null,
      hasMore: false,
    };
  }
  const list = Array.isArray(data.data)
    ? data.data.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)))
    : [];
  return {
    items: list,
    cachedAt: typeof data.cachedAt === 'string' ? data.cachedAt : null,
    nextSyncAllowedAt: typeof data.nextSyncAllowedAt === 'string' ? data.nextSyncAllowedAt : null,
    nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
    hasMore: data.hasMore === true,
  };
});

const syncXEngagementsMutation = useMutation({
  mutationFn: (cursor?: string) =>
    syncSocialXEngagements(taskId.value, {
      kind: xKind.value,
      ...(cursor ? { cursor } : {}),
    }),
  onSuccess: () => {
    toast.success(t('social.commentsDrawer.xSyncSuccess'));
    void queryClient.invalidateQueries({
      queryKey: queryKeys.social.xEngagements(taskId.value, xKind.value),
    });
  },
  onError: (err) => {
    toast.error(formatError(err, t('social.commentsDrawer.xSyncFailed')));
  },
});

function formatXItemPrimary(item: Record<string, unknown>): string {
  const name = typeof item.name === 'string' ? item.name : '';
  const username = typeof item.username === 'string' ? `@${item.username.replace(/^@/, '')}` : '';
  const author = [name, username].filter(Boolean).join(' ');
  if (author) return author;
  if (typeof item.text === 'string' && item.text) return item.text;
  return String(item.id ?? '—');
}

function formatXItemSecondary(item: Record<string, unknown>): string {
  if (typeof item.text === 'string' && item.text) return item.text;
  if (typeof item.description === 'string' && item.description) return item.description;
  return '';
}

const coreMetricCards = computed(() => {
  const c = parsedAnalytics.value?.core;
  if (!c) return [];
  return [
    { key: 'views', label: t('social.commentsDrawer.metricViews'), value: c.viewsCount },
    { key: 'reach', label: t('social.commentsDrawer.metricReach'), value: c.reachCount },
    { key: 'likes', label: t('social.commentsDrawer.metricLikes'), value: c.likesCount },
    { key: 'comments', label: t('social.commentsDrawer.metricComments'), value: c.commentsCount },
    { key: 'shares', label: t('social.commentsDrawer.metricShares'), value: c.sharesCount },
    { key: 'saves', label: t('social.commentsDrawer.metricSaves'), value: c.savesCount },
  ];
});
</script>

<template>
  <UiDrawer
    v-model:open="open"
    :title="t('social.commentsDrawer.title')"
    :description="t('social.commentsDrawer.description')"
    size="lg"
  >
    <div v-if="task" class="space-y-4" data-gs="social-comments-drawer-body">
      <!-- 任务摘要头部 -->
      <div class="gs-warm-tray flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <div class="min-w-0 space-y-0.5">
          <div class="flex flex-wrap items-center gap-1.5">
            <UiBadge tone="info">{{ task.provider }}</UiBadge>
            <span class="truncate text-xs font-semibold text-ink-primary">
              {{ task.accountDisplayName || task.accountId }}
            </span>
          </div>
          <p v-if="task.textPreview" class="line-clamp-2 text-xs text-ink-secondary">
            {{ task.textPreview }}
          </p>
        </div>
        <span class="gs-tabular shrink-0 text-[11px] text-ink-muted">
          {{ formatDateTime(task.createdAt) }}
        </span>
      </div>

      <!-- 子页签 -->
      <UiTabs
        :model-value="activeTab"
        :items="drawerTabs"
        data-gs="social-comments-drawer-tabs"
        @update:model-value="activeTab = $event as CommentsDrawerTab"
      />

      <!-- ============================================================ -->
      <!-- 子页签 1：帖子数据与 Facebook Insights                        -->
      <!-- ============================================================ -->
      <div v-if="activeTab === 'analytics'" class="space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
            <UiBadge v-if="parsedAnalytics?.sync?.fromSnapshot" tone="warning">
              {{ t('social.commentsDrawer.snapshotBadge') }}
            </UiBadge>
            <span v-if="parsedAnalytics?.sync?.status">
              {{ t('social.commentsDrawer.syncStatusLabel', { status: parsedAnalytics.sync.status }) }}
            </span>
            <span v-if="parsedAnalytics?.sync?.asOf" class="gs-tabular text-ink-muted">
              {{ t('social.commentsDrawer.asOfLabel', { time: formatDateTime(parsedAnalytics.sync.asOf) }) }}
            </span>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <UiButton
              v-if="isFacebook"
              variant="secondary"
              size="xs"
              :loading="syncFbInsightsMutation.isPending.value"
              @click="syncFbInsightsMutation.mutate()"
            >
              <RefreshCw class="size-3.5" />
              {{
                syncFbInsightsMutation.isPending.value
                  ? t('social.commentsDrawer.syncingFbInsights')
                  : t('social.commentsDrawer.syncFbInsightsBtn')
              }}
            </UiButton>
            <UiButton
              variant="outline"
              size="xs"
              :loading="refreshAnalyticsMutation.isPending.value"
              @click="refreshAnalyticsMutation.mutate()"
            >
              <RefreshCw class="size-3.5" />
              {{
                refreshAnalyticsMutation.isPending.value
                  ? t('social.commentsDrawer.refreshingAnalytics')
                  : t('social.commentsDrawer.refreshAnalyticsBtn')
              }}
            </UiButton>
          </div>
        </div>

        <p v-if="analyticsQuery.isLoading.value" class="py-6 text-center text-xs text-ink-muted">
          {{ t('social.commentsDrawer.analyticsLoading') }}
        </p>

        <div
          v-else-if="!parsedAnalytics?.core"
          class="gs-tray flex flex-col items-center justify-center px-5 py-10 text-center"
        >
          <GainosOpticalIcon name="analytics" :size="30" />
          <p class="mt-3 text-sm font-semibold text-ink-primary">
            {{ t('social.commentsDrawer.analyticsEmptyTitle') }}
          </p>
          <p class="mt-1 max-w-sm text-xs leading-relaxed text-ink-secondary">
            {{ t('social.commentsDrawer.analyticsEmptyDesc') }}
          </p>
        </div>

        <template v-else>
          <div class="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <div
              v-for="item in coreMetricCards"
              :key="item.key"
              class="gs-card px-3.5 py-3"
            >
              <p class="text-[11px] font-medium text-ink-muted">{{ item.label }}</p>
              <p class="gs-tabular mt-1 font-display text-lg font-semibold text-ink-primary">
                {{ formatMetricValue(item.value) }}
              </p>
            </div>
          </div>

          <p
            v-if="parsedAnalytics.sync?.snapshotNotice"
            class="gs-tray px-3.5 py-2.5 text-xs text-ink-secondary"
          >
            {{ parsedAnalytics.sync.snapshotNotice }}
          </p>

          <!-- Facebook Insights 卡片 -->
          <div
            v-if="isFacebook && parsedAnalytics.facebookInsights"
            class="gs-card space-y-3 p-4"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3 class="text-xs font-semibold text-ink-primary">
                {{ t('social.commentsDrawer.fbInsightsTitle') }}
              </h3>
              <span
                v-if="parsedAnalytics.facebookInsightsCachedAt"
                class="gs-tabular text-[11px] text-ink-muted"
              >
                {{
                  t('social.commentsDrawer.fbCachedAt', {
                    time: formatDateTime(parsedAnalytics.facebookInsightsCachedAt),
                  })
                }}
              </span>
            </div>

            <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div class="gs-tray px-3 py-2">
                <p class="text-[11px] text-ink-muted">{{ t('social.commentsDrawer.fbMediaView') }}</p>
                <p class="gs-tabular mt-0.5 text-sm font-semibold text-ink-primary">
                  {{ formatMetricValue(parsedAnalytics.facebookInsights.postMediaView) }}
                </p>
              </div>
              <div class="gs-tray px-3 py-2">
                <p class="text-[11px] text-ink-muted">{{ t('social.commentsDrawer.fbReactions') }}</p>
                <div class="mt-1 flex flex-wrap gap-1">
                  <UiBadge
                    v-for="(val, key) in parsedAnalytics.facebookInsights.reactionsByType"
                    :key="String(key)"
                    tone="neutral"
                  >
                    {{ key }}: {{ val }}
                  </UiBadge>
                </div>
              </div>
              <div class="gs-tray px-3 py-2">
                <p class="text-[11px] text-ink-muted">{{ t('social.commentsDrawer.fbClicks') }}</p>
                <div class="mt-1 flex flex-wrap gap-1">
                  <UiBadge
                    v-for="(val, key) in parsedAnalytics.facebookInsights.clicksByType"
                    :key="String(key)"
                    tone="neutral"
                  >
                    {{ key }}: {{ val }}
                  </UiBadge>
                </div>
              </div>
            </div>
          </div>
        </template>
      </div>

      <!-- ============================================================ -->
      <!-- 子页签 2：评论树与评论管理                                    -->
      <!-- ============================================================ -->
      <div v-else-if="activeTab === 'comments'" class="space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <label class="inline-flex cursor-pointer items-center gap-2 text-xs text-ink-secondary">
            <input
              v-model="includeHidden"
              type="checkbox"
              class="size-3.5 rounded-xs border-border-default accent-brand-vivid"
            />
            <span>{{ t('social.commentsDrawer.includeHiddenLabel') }}</span>
          </label>
          <UiButton
            variant="ghost"
            size="xs"
            @click="verifyComments"
          >
            <RefreshCw class="size-3.5" />
            {{ t('social.common.refresh') }}
          </UiButton>
        </div>

        <!-- 发评 / 回复输入表单 -->
        <form
          class="gs-card space-y-2.5 p-3.5"
          @submit.prevent="submitComment"
        >
          <div v-if="unresolved && !createCommentMutation.isPending.value" class="gs-panel-brass p-3 text-xs">
            <p>{{ t('social.commentsDrawer.uncertain') }}</p>
            <p>{{ unresolved.message }}</p>
            <UiButton v-if="checked === unresolved" type="button" size="xs" @click="settleComment(unresolved)">
              {{ t('social.commentsDrawer.verified') }}
            </UiButton>
          </div>
          <div
            v-if="replyTarget"
            class="flex items-center justify-between gap-2 rounded-xs bg-brand-tint/55 px-2.5 py-1.5 text-xs text-ink-primary"
          >
            <span class="truncate">
              {{ t('social.commentsDrawer.replyToPrefix', { author: commentAuthor(replyTarget) }) }}
            </span>
            <UiButton variant="ghost" size="xs" @click="replyTarget = null">
              <X class="size-3" />
              {{ t('social.commentsDrawer.cancelReplyBtn') }}
            </UiButton>
          </div>

          <textarea
            v-if="!unresolved || createCommentMutation.isPending.value"
            :disabled="createCommentMutation.isPending.value"
            v-model="commentInput"
            rows="2"
            :placeholder="t('social.commentsDrawer.newCommentPlaceholder')"
            class="w-full resize-none rounded-sm border border-border-default bg-surface px-3 py-2 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
          />

          <div class="flex justify-end">
            <UiButton
              type="submit"
              variant="primary"
              size="xs"
              :disabled="unresolved ? checked !== unresolved : !commentInput.trim()"
              :loading="createCommentMutation.isPending.value"
            >
              <Send class="size-3.5" />
              {{ t('social.commentsDrawer.submitCommentBtn') }}
            </UiButton>
          </div>
        </form>

        <p v-if="commentsQuery.isLoading.value" class="py-6 text-center text-xs text-ink-muted">
          {{ t('social.commentsDrawer.commentsLoading') }}
        </p>

        <div
          v-else-if="allComments.length === 0"
          class="gs-tray flex flex-col items-center justify-center px-5 py-10 text-center"
        >
          <MessageSquare class="size-7 text-ink-muted" />
          <p class="mt-3 text-sm font-semibold text-ink-primary">
            {{ t('social.commentsDrawer.commentsEmptyTitle') }}
          </p>
          <p class="mt-1 max-w-sm text-xs leading-relaxed text-ink-secondary">
            {{ t('social.commentsDrawer.commentsEmptyDesc') }}
          </p>
        </div>

        <ul v-else class="space-y-2.5">
          <li
            v-for="comment in allComments"
            :key="comment.id"
            class="gs-card space-y-2.5 p-3.5"
          >
            <div class="flex flex-wrap items-start justify-between gap-2">
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="truncate text-xs font-semibold text-ink-primary">
                    {{ commentAuthor(comment) }}
                  </span>
                  <UiBadge v-if="isOwnComment(comment)" tone="info">
                    {{ t('social.commentsDrawer.ownBadge') }}
                  </UiBadge>
                  <UiBadge v-if="comment.isPinned" tone="warning">
                    {{ t('social.commentsDrawer.pinnedBadge') }}
                  </UiBadge>
                  <UiBadge v-if="comment.isHidden" tone="neutral">
                    {{ t('social.commentsDrawer.hiddenBadge') }}
                  </UiBadge>
                </div>
                <p class="mt-1 text-xs leading-relaxed whitespace-pre-wrap text-ink-primary">
                  {{ commentBody(comment) }}
                </p>
              </div>
              <span class="gs-tabular shrink-0 text-[11px] text-ink-muted">
                {{ commentTime(comment) }}
              </span>
            </div>

            <!-- 评论操作栏 -->
            <div class="flex flex-wrap items-center gap-1.5 border-t border-border-subtle pt-2">
              <UiButton variant="ghost" size="xs" @click="replyTarget = comment">
                <Reply class="size-3" />
                {{ t('social.commentsDrawer.replyBtn') }}
              </UiButton>

              <UiButton
                variant="ghost"
                size="xs"
                :loading="
                  actingCommentKey ===
                  `${comment.id}:${isCommentLiked(comment) ? 'unlike' : 'like'}`
                "
                @click="
                  handleCommentAction(comment, isCommentLiked(comment) ? 'unlike' : 'like')
                "
              >
                <Heart class="size-3" />
                {{
                  isCommentLiked(comment)
                    ? t('social.commentsDrawer.actionUnlike')
                    : t('social.commentsDrawer.actionLike')
                }}
                <span v-if="(comment.likeCount ?? 0) > 0" class="gs-tabular">
                  ({{ comment.likeCount }})
                </span>
              </UiButton>

              <UiButton
                variant="ghost"
                size="xs"
                :loading="
                  actingCommentKey ===
                  `${comment.id}:${comment.isHidden ? 'unhide' : 'hide'}`
                "
                @click="
                  handleCommentAction(comment, comment.isHidden ? 'unhide' : 'hide')
                "
              >
                <Eye v-if="comment.isHidden" class="size-3" />
                <EyeOff v-else class="size-3" />
                {{
                  comment.isHidden
                    ? t('social.commentsDrawer.actionUnhide')
                    : t('social.commentsDrawer.actionHide')
                }}
              </UiButton>

              <UiButton
                variant="ghost"
                size="xs"
                :loading="
                  actingCommentKey ===
                  `${comment.id}:${comment.isPinned ? 'unpin' : 'pin'}`
                "
                @click="
                  handleCommentAction(comment, comment.isPinned ? 'unpin' : 'pin')
                "
              >
                <Pin class="size-3" />
                {{
                  comment.isPinned
                    ? t('social.commentsDrawer.actionUnpin')
                    : t('social.commentsDrawer.actionPin')
                }}
              </UiButton>

              <UiButton
                variant="ghost"
                size="xs"
                :loading="syncingRepliesFor === comment.id"
                @click="handleSyncReplies(comment)"
              >
                <RefreshCw class="size-3" />
                {{ t('social.commentsDrawer.syncRepliesBtn') }}
              </UiButton>

              <UiButton
                v-if="(comment.replyCount ?? 0) > 0 || (repliesByParent[comment.id]?.length ?? 0) > 0"
                variant="ghost"
                size="xs"
                :loading="loadingRepliesFor === comment.id"
                @click="toggleReplies(comment)"
              >
                <ChevronUp v-if="expandedReplies.has(comment.id)" class="size-3" />
                <ChevronDown v-else class="size-3" />
                {{
                  expandedReplies.has(comment.id)
                    ? t('social.commentsDrawer.hideRepliesBtn')
                    : t('social.commentsDrawer.repliesCount', {
                        count: comment.replyCount ?? repliesByParent[comment.id]?.length ?? 0,
                      })
                }}
              </UiButton>

              <UiButton
                variant="ghost"
                size="xs"
                class="ml-auto text-cinnabar-ink"
                @click="pendingDeleteComment = comment"
              >
                <Trash2 class="size-3" />
                {{ t('social.commentsDrawer.actionDelete') }}
              </UiButton>
            </div>

            <!-- 楼中楼回复列表 -->
            <ul
              v-if="expandedReplies.has(comment.id) && (repliesByParent[comment.id]?.length ?? 0) > 0"
              class="space-y-2 border-l-2 border-brand-border pl-3"
            >
              <li
                v-for="reply in repliesByParent[comment.id]"
                :key="reply.id"
                class="gs-tray space-y-1 px-3 py-2"
              >
                <div class="flex items-center justify-between gap-2 text-[11px]">
                  <span class="font-semibold text-ink-primary">{{ commentAuthor(reply) }}</span>
                  <span class="gs-tabular text-ink-muted">{{ commentTime(reply) }}</span>
                </div>
                <p class="text-xs leading-relaxed whitespace-pre-wrap text-ink-secondary">
                  {{ commentBody(reply) }}
                </p>
              </li>
            </ul>
          </li>
        </ul>

        <div v-if="nextCommentsCursor" class="flex justify-center">
          <UiButton
            variant="outline"
            size="xs"
            :loading="loadingMoreComments"
            @click="loadMoreComments"
          >
            {{ t('social.commentsDrawer.loadMoreComments') }}
          </UiButton>
        </div>
      </div>

      <!-- ============================================================ -->
      <!-- 子页签 3：X 平台互动（仅 provider === 'x' 可见）               -->
      <!-- ============================================================ -->
      <div v-else-if="activeTab === 'xEngagements' && isX" class="space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap gap-1.5">
            <UiButton
              v-for="kind in (['liking_users', 'reposted_by', 'quote_posts'] as const)"
              :key="kind"
              :variant="xKind === kind ? 'secondary' : 'ghost'"
              size="xs"
              @click="xKind = kind"
            >
              {{
                kind === 'liking_users'
                  ? t('social.commentsDrawer.xKindLiking')
                  : kind === 'reposted_by'
                    ? t('social.commentsDrawer.xKindReposted')
                    : t('social.commentsDrawer.xKindQuotes')
              }}
            </UiButton>
          </div>

          <UiButton
            variant="outline"
            size="xs"
            :loading="syncXEngagementsMutation.isPending.value"
            @click="syncXEngagementsMutation.mutate(undefined)"
          >
            <RefreshCw class="size-3.5" />
            {{
              syncXEngagementsMutation.isPending.value
                ? t('social.commentsDrawer.xSyncing')
                : t('social.commentsDrawer.xSyncBtn')
            }}
          </UiButton>
        </div>

        <div class="flex flex-wrap items-center gap-3 text-[11px] text-ink-muted">
          <span v-if="parsedXEngagements.cachedAt" class="gs-tabular">
            {{
              t('social.commentsDrawer.xCachedAt', {
                time: formatDateTime(parsedXEngagements.cachedAt),
              })
            }}
          </span>
          <span v-if="parsedXEngagements.nextSyncAllowedAt" class="gs-tabular">
            {{
              t('social.commentsDrawer.xNextSyncAllowed', {
                time: formatDateTime(parsedXEngagements.nextSyncAllowedAt),
              })
            }}
          </span>
        </div>

        <p v-if="xEngagementsQuery.isLoading.value" class="py-6 text-center text-xs text-ink-muted">
          {{ t('social.commentsDrawer.analyticsLoading') }}
        </p>

        <div
          v-else-if="parsedXEngagements.items.length === 0"
          class="gs-tray flex flex-col items-center justify-center px-5 py-10 text-center"
        >
          <GainosOpticalIcon name="social" :size="30" />
          <p class="mt-3 text-sm font-semibold text-ink-primary">
            {{ t('social.commentsDrawer.xEmptyTitle') }}
          </p>
          <p class="mt-1 max-w-sm text-xs leading-relaxed text-ink-secondary">
            {{ t('social.commentsDrawer.xEmptyDesc') }}
          </p>
        </div>

        <ul v-else class="space-y-2">
          <li
            v-for="(item, idx) in parsedXEngagements.items"
            :key="String(item.id ?? idx)"
            class="gs-card space-y-1 p-3"
          >
            <p class="text-xs font-semibold text-ink-primary">
              {{ formatXItemPrimary(item) }}
            </p>
            <p
              v-if="formatXItemSecondary(item)"
              class="text-xs leading-relaxed text-ink-secondary"
            >
              {{ formatXItemSecondary(item) }}
            </p>
          </li>
        </ul>

        <div v-if="parsedXEngagements.hasMore && parsedXEngagements.nextCursor" class="flex justify-center">
          <UiButton
            variant="outline"
            size="xs"
            :loading="syncXEngagementsMutation.isPending.value"
            @click="syncXEngagementsMutation.mutate(parsedXEngagements.nextCursor ?? undefined)"
          >
            {{ t('social.commentsDrawer.xLoadMoreSync') }}
          </UiButton>
        </div>
      </div>
    </div>

    <!-- 删评确认弹层（统一使用 UiDialog） -->
    <UiDialog
      v-model:open="deleteDialogOpen"
      :title="t('social.commentsDrawer.deleteCommentTitle')"
      :description="t('social.commentsDrawer.deleteCommentDesc')"
    >
      <p v-if="pendingDeleteComment" class="gs-tray px-3.5 py-2.5 text-xs text-ink-secondary">
        {{ commentBody(pendingDeleteComment) }}
      </p>
      <template #footer>
        <UiButton variant="ghost" size="sm" @click="deleteDialogOpen = false">
          {{ t('social.common.cancel') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="deleteCommentMutation.isPending.value"
          @click="deleteCommentMutation.mutate()"
        >
          {{ t('social.commentsDrawer.deleteCommentBtn') }}
        </UiButton>
      </template>
    </UiDialog>
  </UiDrawer>
</template>
