<script setup lang="ts">
import SocialPlatformIcon from './SocialPlatformIcon.vue';
import { formatError } from '@/utils/api-error';
import { formatDateTime } from '@/utils/format';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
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
} from '@lucide/vue';
import { useSessionStore } from '@/stores/session';
import { createUuidV4, isUnknownOutcomeError } from '@/utils/id';
import { computed, onBeforeUnmount, ref, shallowReactive, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { ROUTES } from '@/router/navigation';
import { commentSource, useSocialInquiryHandoff } from '@/domains/purchases/social-inquiry';
import {
  getSocialPublishTask,
  getSocialPostAnalytics,
  getSocialXEngagements,
  listSocialPostComments,
  refreshSocialPostAnalytics,
  syncFacebookPostInsights,
  syncSocialCommentReplies,
  syncSocialXEngagements,
  type SocialPostComment,
  type SocialPublishTaskItem,
  type XEngagementKind,
} from '@/api/domains/social';
import {
  allowedOperations, availablePost, currentTarget, executeComment, interactionContext, normalizeButtons,
  syncedComment, type CommentIntent, type CommentOperation,
} from '@/domains/social/comment-operations';
import { queryKeys } from '@/api/query-keys';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiDrawer,
  UiTabs,
  type TabOption,
} from '@/components/ui';
import { IridescentBadge } from '@/components/visual';

type CommentsDrawerTab = 'analytics' | 'comments' | 'xEngagements';

const open = defineModel<boolean>('open', { default: false });

const props = defineProps<{
  task: SocialPublishTaskItem | null;
}>();

const { t } = useI18n();
const router = useRouter();
const queryClient = useQueryClient();

const activeTab = ref<CommentsDrawerTab>('analytics');
const includeHidden = ref(true);
const extraComments = ref<SocialPostComment[]>([]);
const nextCommentsCursor = ref<string | null>(null);
const loadingMoreComments = ref(false);

const commentInput = ref('');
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
  ];
  if (showComments.value) base.push({ value: 'comments', label: t('social.commentsDrawer.tabComments') });
  if (isX.value) {
    base.push({ value: 'xEngagements', label: t('social.commentsDrawer.tabXEngagements') });
  }
  return base;
});

watch([open, taskId], () => {
  activeTab.value = 'analytics';
  commentInput.value = '';
  xKind.value = 'liking_users';
});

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

function isOwnComment(c: SocialPostComment): boolean {
  return c.isOwnComment === true;
}

// ── 1. 帖子指标查询与刷新 / FB Insights 同步 ──

const analyticsQuery = useQuery({
  queryKey: computed(() => queryKeys.social.postAnalytics(taskId.value)),
  queryFn: ({ signal }) => getSocialPostAnalytics(taskId.value, signal),
  enabled: computed(() => open.value && Boolean(taskId.value)),
});
const session = useSessionStore();
const pending = session.sessionResource('comment-intents', () => shallowReactive(new Map<string, CommentIntent>()));
const unresolved = computed(() => pending.get(taskId.value));
const showComments = computed(() => {
  // A pending action must remain reachable for reconciliation even after capabilities change.
  if (unresolved.value) return true;
  if (props.task?.provider !== 'tiktok') return ['facebook', 'instagram', 'x'].includes(props.task?.provider ?? '');
  const data = analyticsQuery.data.value;
  const features = data?.accountCapabilities;
  return !analyticsQuery.isError.value && data?.taskId === taskId.value && data.provider === 'tiktok' &&
    data.accountId === props.task.channelAccountId && Array.isArray(features) &&
    (features.length === 0 || features.includes('comments'));
});
watch(showComments, visible => {
  if (!visible && activeTab.value === 'comments') activeTab.value = 'analytics';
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
    () => open.value && Boolean(taskId.value) && showComments.value && activeTab.value === 'comments',
  ),
});

const generation = session.sessionGeneration;
const signedIn = computed(() => generation === session.sessionGeneration && !!session.workspaceId &&
  !session.isIdentityOnly && (session.isAdmin || session.snapshot?.role === 'member'));
const taskQuery = useQuery({
  queryKey: computed(() => queryKeys.social.publishTaskDetail(taskId.value)),
  queryFn: ({ signal }) => getSocialPublishTask(taskId.value, signal),
  enabled: computed(() => open.value && !!taskId.value && signedIn.value),
  refetchOnMount: 'always',
});
const currentTask = computed(() => {
  const task = taskQuery.data.value;
  if (!signedIn.value || !open.value || taskQuery.isError.value || !task || !props.task ||
      task.taskId !== props.task.taskId || task.provider !== props.task.provider ||
      task.channelAccountId !== props.task.channelAccountId) return;
  return task;
});
const context = computed(() => !analyticsQuery.isError.value && availablePost(currentTask.value)
  ? interactionContext(currentTask.value, analyticsQuery.data.value) : undefined);
const fetching = computed(() => commentsQuery.isFetching.value || analyticsQuery.isFetching.value || taskQuery.isFetching.value);
const canRefresh = computed(() => availablePost(currentTask.value, true) && !analyticsQuery.isError.value &&
  analyticsQuery.data.value?.accountStatus === 'connected');
const replyCursor = ref<Record<string, string | null>>({});
let listVersion = 0;

function resetPages() {
  ++listVersion;
  loadingMoreComments.value = false;
  loadingRepliesFor.value = null;
  syncingRepliesFor.value = null;
  extraComments.value = [];
  nextCommentsCursor.value = commentsQuery.data.value?.nextCursor ?? null;
  repliesByParent.value = {};
  replyCursor.value = {};
  expandedReplies.value = new Set();
}
watch([open, taskId, includeHidden, () => session.sessionGeneration], resetPages);
watch(() => commentsQuery.data.value, () => {
  ++listVersion;
  loadingMoreComments.value = false;
  loadingRepliesFor.value = null;
  syncingRepliesFor.value = null;
  extraComments.value = [];
  nextCommentsCursor.value = commentsQuery.data.value?.nextCursor ?? null;
});

const allComments = computed<SocialPostComment[]>(() => [
  ...(commentsQuery.data.value?.items ?? []), ...extraComments.value,
]);

function appendRows(rows: SocialPostComment[], incoming: SocialPostComment[]) {
  const merged = new Map(rows.map(row => [row.id, row]));
  for (const row of incoming) merged.set(row.id, row);
  return [...merged.values()];
}

async function loadMoreComments() {
  if (!taskId.value || !nextCommentsCursor.value || loadingMoreComments.value || fetching.value) return;
  const version = listVersion;
  loadingMoreComments.value = true;
  try {
    const res = await listSocialPostComments(taskId.value, {
      includeHidden: includeHidden.value, cursor: nextCommentsCursor.value, limit: 20,
    });
    if (version !== listVersion) return;
    extraComments.value = appendRows(allComments.value, res.items).slice(commentsQuery.data.value?.items.length ?? 0);
    nextCommentsCursor.value = res.nextCursor;
  } catch (err) {
    if (version === listVersion) toast.error(formatError(err, t('workbench.commentOps.readFailed')));
  } finally {
    if (version === listVersion) loadingMoreComments.value = false;
  }
}

function toggleReplies(comment: SocialPostComment) {
  if (expandedReplies.value.delete(comment.id)) return;
  expandedReplies.value.add(comment.id);
  if (!repliesByParent.value[comment.id]) void loadReplies(comment.id);
}

async function loadReplies(parent: string, mode: 'first' | 'more' | 'sync' = 'first') {
  if (!signedIn.value || !open.value || !taskId.value || loadingRepliesFor.value || syncingRepliesFor.value) return;
  const version = listVersion;
  const cursor = mode === 'more' ? replyCursor.value[parent] ?? undefined : undefined;
  if (mode === 'more' && !cursor) return;
  const task = taskId.value;
  const include = includeHidden.value;
  const sync = mode === 'sync';
  if (sync) {
    const row = allComments.value.find(item => item.id === parent);
    if (!row || !canSync(row) || busy.value || fetching.value) return;
    syncingRepliesFor.value = parent;
  } else loadingRepliesFor.value = parent;
  try {
    const synced = sync ? await syncSocialCommentReplies(task, parent) : undefined;
    if (version !== listVersion) return;
    // Sync always includes hidden replies. Read the filtered first page if their visibility is off.
    const page = synced && include ? synced : await listSocialPostComments(task, {
      parentCommentId: parent, includeHidden: include, cursor, limit: 20,
    });
    if (version !== listVersion) return;
    if (page.items.some(row => row.taskId !== task || row.parentCommentId !== parent || (!include && row.isHidden))) {
      throw new Error('Invalid comment thread');
    }
    repliesByParent.value[parent] = appendRows(cursor ? repliesByParent.value[parent] ?? [] : [], page.items);
    replyCursor.value[parent] = page.nextCursor;
    if (sync) {
      expandedReplies.value.add(parent);
      toast.success(t('social.commentsDrawer.syncRepliesSuccess'));
    }
  } catch (err) {
    if (version === listVersion) toast.error(formatError(err, t('social.commentsDrawer.syncRepliesFailed')));
  } finally {
    if (version === listVersion) {
      loadingRepliesFor.value = null;
      syncingRepliesFor.value = null;
    }
  }
}

const inFlight = session.sessionResource('comment-running', () => shallowReactive(new Set<string>()));
const checked = shallowRef<CommentIntent>();
const draft = ref<CommentIntent>();
const review = ref(false);
onBeforeUnmount(() => { draft.value = undefined; ++listVersion; });
const verifying = ref(false);
const writing = computed(() => inFlight.has(taskId.value));
const busy = computed(() => writing.value || !!unresolved.value || verifying.value || openingInquiry.value);
const modalOpen = computed({
  get: () => !!draft.value,
  set: (value: boolean) => { if (!value && !writing.value) draft.value = undefined; },
});
watch([open, taskId, () => session.sessionGeneration], () => {
  checked.value = undefined;
  draft.value = undefined;
});
function operations(row?: SocialPostComment) {
  if (commentsQuery.isError.value || !commentsQuery.data.value) return [];
  return allowedOperations(context.value, session.isAdmin, row);
}
function canSync(row: SocialPostComment) {
  return !!context.value && !isX.value && row.taskId === taskId.value && !row.parentCommentId &&
    syncedComment(context.value.provider, row) && !commentsQuery.isError.value;
}

const inquiry = useSocialInquiryHandoff();
const openingInquiry = ref(false);

async function handoffComment(comment: SocialPostComment, parent?: SocialPostComment) {
  if (openingInquiry.value || !open.value || activeTab.value !== 'comments' ||
      generation !== session.sessionGeneration) return;
  if (commentsQuery.isError.value || analyticsQuery.isError.value) {
    toast.warning(t('workbench.socialInquiry.unavailable'));
    return;
  }
  if (commentInput.value.trim() || busy.value || draft.value || syncingRepliesFor.value || fetching.value) {
    toast.warning(t('workbench.socialInquiry.unfinished'));
    return;
  }
  const rows = parent ? repliesByParent.value[parent.id] : allComments.value;
  const index = rows?.findIndex(item => item.id === comment.id) ?? -1;
  const parentIndex = parent ? allComments.value.findIndex(row => row.id === parent.id) : 0;
  const selected = rows?.[index];
  const source = !selected || parentIndex < 0 ? null : commentSource(
    currentTask.value ?? null, analyticsQuery.data.value, selected, parent ? allComments.value[parentIndex] : undefined,
    rows?.[index - 1]?.id, includeHidden.value, allComments.value[parentIndex - 1]?.id,
  );
  const token = source && inquiry.save(source);
  if (!token) {
    toast.warning(t('workbench.socialInquiry.unavailable'));
    return;
  }
  openingInquiry.value = true;
  try {
    const failed = await router.push({ path: ROUTES.PURCHASES, query: { inquiry: token } });
    if (failed) inquiry.take(token);
  } finally {
    openingInquiry.value = false;
  }
}
const textActions: CommentOperation[] = ['create', 'reply', 'edit', 'private'];
const sendActions: CommentOperation[] = ['create', 'reply', 'private'];
const draftLimit = computed(() => draft.value?.action === 'private' ? 1000 : 2000);
const buttons = computed(() => normalizeButtons(draft.value?.buttons ?? []));
const validDraft = computed(() => {
  const intent = draft.value;
  if (!intent || !buttons.value) return false;
  if (!textActions.includes(intent.action)) return true;
  const message = intent.message.trim();
  return !!message && message.length <= draftLimit.value &&
    (intent.action !== 'edit' || message !== commentBody(intent.target!).trim());
});
const canConfirm = computed(() => {
  const intent = draft.value;
  return !!intent && validDraft.value && signedIn.value && !writing.value && !fetching.value &&
    (!unresolved.value || (checked.value === unresolved.value && unresolved.value.key === intent.key)) &&
    operations(intent.target).includes(intent.action);
});
function beginOperation(action: CommentOperation, target?: SocialPostComment) {
  if (busy.value || fetching.value || !context.value || !operations(target).includes(action)) return;
  const rows = target?.parentCommentId ? repliesByParent.value[target.parentCommentId] : allComments.value;
  const index = target ? rows?.findIndex(row => row.id === target.id) ?? -1 : 0;
  if (index < 0) return;
  draft.value = {
    ...context.value, action, key: createUuidV4(), target, cursor: rows?.[index - 1]?.id,
    includeHidden: includeHidden.value, buttons: [],
    message: action === 'edit' && target ? commentBody(target) : action === 'create' ? commentInput.value.trim() : '',
  };
  review.value = !textActions.includes(action) || action === 'create';
}
function reviewDraft() {
  if (!draft.value || !validDraft.value || !buttons.value) return;
  draft.value.message = draft.value.message.trim();
  draft.value.buttons = buttons.value;
  review.value = true;
}
function reopenIntent(intent: CommentIntent) {
  if (intent !== checked.value || intent !== unresolved.value || writing.value || !sendActions.includes(intent.action)) return;
  draft.value = intent;
  review.value = true;
}
function settleComment(intent: CommentIntent) {
  if (pending.get(intent.task) !== intent) return;
  pending.delete(intent.task);
  if (taskId.value === intent.task) {
    checked.value = undefined;
    if (intent.action === 'create') commentInput.value = '';
  }
}

async function verifyComments() {
  if (writing.value || verifying.value || !signedIn.value) return;
  const intent = unresolved.value;
  const task = taskId.value;
  verifying.value = true;
  checked.value = undefined;
  try {
    const results = await Promise.all([commentsQuery.refetch(), taskQuery.refetch(), analyticsQuery.refetch()]);
    if (taskId.value !== task || !open.value || !signedIn.value) return;
    if (results.some(result => result.isError)) {
      toast.warning(t('workbench.commentOps.readFailed'));
      return;
    }
    resetPages();
    if (!intent || intent !== unresolved.value) return;
    const parent = intent.action === 'reply' ? intent.target?.id : intent.target?.parentCommentId;
    if (parent && allComments.value.some(row => row.id === parent)) {
      await loadReplies(parent);
      expandedReplies.value.add(parent);
    }
    if (open.value && task === taskId.value && intent === unresolved.value) checked.value = intent;
  } finally {
    verifying.value = false;
  }
}

async function confirmOperation() {
  if (!canConfirm.value || !draft.value || !review.value || activeTab.value !== 'comments') return;
  const current = draft.value;
  const checkedRetry = !!unresolved.value;
  const intent = unresolved.value ?? { ...current, message: current.message.trim(), buttons: buttons.value! };
  const { task, provider, account, post, action, target } = intent;
  const sameDrawer = () => signedIn.value && open.value && taskId.value === task && draft.value === current;
  inFlight.add(task);
  let submitted = false;
  try {
    // These three reads only access saved channel records. Do not sync a platform during confirmation.
    const [detail, analytics, row] = await Promise.all([
      getSocialPublishTask(task), getSocialPostAnalytics(task), currentTarget(intent),
    ]);
    if (!sameDrawer() || activeTab.value !== 'comments') return;
    const latest = interactionContext(detail, analytics);
    if (!latest || latest.task !== task || latest.provider !== provider || latest.account !== account ||
        latest.post !== post || (target && !row) || !allowedOperations(latest, session.isAdmin, row).includes(action) ||
        !operations(target).includes(action)) {
      toast.warning(t('workbench.commentOps.changed'));
      draft.value = undefined;
      void taskQuery.refetch();
      void analyticsQuery.refetch();
      void commentsQuery.refetch();
      return;
    }
    checked.value = undefined;
    pending.set(task, intent);
    submitted = true;
    const delayed = await executeComment(intent);
    settleComment(intent);
    if (!signedIn.value) return;
    if (sameDrawer()) {
      draft.value = undefined;
      toast.success(delayed ? t('social.commentsDrawer.commentDelayedHint') : t('social.commentsDrawer.actionSuccess'));
    }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.social.postComments(task) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.social.postAnalytics(task) }),
    ]);
    if (taskId.value !== task || !open.value || !signedIn.value) return;
    resetPages();
    const parent = action === 'reply' ? target?.id : target?.parentCommentId;
    if (parent && allComments.value.some(row => row.id === parent)) {
      expandedReplies.value.add(parent);
      await loadReplies(parent);
    }
  } catch (err) {
    if (submitted && pending.get(task) !== intent) {
      if (signedIn.value && taskId.value === task) toast.warning(t('workbench.commentOps.readFailed'));
      return;
    }
    if (!submitted) {
      if (sameDrawer()) toast.warning(t('workbench.commentOps.changed'));
      return;
    }
    if (!isUnknownOutcomeError(err) && !checkedRetry) {
      pending.delete(task);
      if (sameDrawer()) {
        review.value = !textActions.includes(action);
        toast.error(formatError(err, t('social.commentsDrawer.actionFailed')));
      }
    } else if (sameDrawer()) {
      draft.value = undefined;
      toast.warning(t('workbench.commentOps.unknown'));
    }
  } finally {
    inFlight.delete(task);
  }
}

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
    :title="t(showComments ? 'social.commentsDrawer.title' : 'social.commentsDrawer.tabAnalytics')"
    :description="showComments ? t('social.commentsDrawer.description') : ''"
    size="lg"
  >
    <div v-if="task" class="space-y-4" data-gs="social-comments-drawer-body">
      <!-- 任务摘要头部 -->
      <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border-subtle bg-surface-subtle/40 px-4 py-3">
        <div class="min-w-0 space-y-0.5">
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="inline-flex items-center gap-2 text-sm font-semibold"><SocialPlatformIcon :provider="task.provider" /> {{ task.provider }}</span>
            <span class="truncate text-xs font-semibold text-ink-primary">
              {{ analyticsQuery.data.value?.accountDisplayName || task.accountDisplayName || task.channelAccountId || task.accountId }}
            </span>
          </div>
          <p v-if="task.textPreview" class="line-clamp-2 text-xs text-ink-secondary">
            {{ task.textPreview }}
          </p>
        </div>
        <span class="gs-tabular shrink-0 text-[11px] text-ink-muted">
          {{ formatDateTime(typeof analyticsQuery.data.value?.publishedAt === 'string' ? analyticsQuery.data.value.publishedAt : task.createdAt) }}
        </span>
      </div>

      <!-- 子页签 -->
      <UiTabs variant="underline"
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
              v-if="isFacebook && context"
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
              v-if="canRefresh"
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
          class="flex flex-col items-center justify-center rounded-xl border border-dashed border-border-default bg-surface-subtle/35 px-5 py-10 text-center"
        >
          <IridescentBadge variant="sky" icon="analytics" :size="40" />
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
      <div v-else-if="activeTab === 'comments' && showComments" class="space-y-4">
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
            :loading="verifying" :disabled="writing || !!syncingRepliesFor"
            @click="verifyComments"
          >
            <RefreshCw class="size-3.5" />
            {{ t('social.common.refresh') }}
          </UiButton>
        </div>

        <div v-if="unresolved && !writing" class="gs-panel-brass space-y-2 p-3 text-xs" role="status">
          <strong>{{ t('workbench.commentOps.action.' + unresolved.action) }}</strong>
          <p>{{ t('workbench.commentOps.unknown') }}</p>
          <p class="break-all">{{ unresolved.provider }} · {{ unresolved.account }} · {{ unresolved.post }}</p>
          <p v-if="unresolved.target" class="break-words">
            {{ commentAuthor(unresolved.target) }} · {{ unresolved.target.externalCommentId }} · {{ commentBody(unresolved.target) }}
          </p>
          <p class="whitespace-pre-wrap break-words">{{ unresolved.message }}</p>
          <p v-for="(button, i) in unresolved.buttons" :key="i" class="break-all">{{ button.title }} · {{ button.url }}</p>
          <div v-if="checked === unresolved" class="flex flex-wrap gap-2">
            <UiButton size="xs" @click="settleComment(unresolved)">{{ t('workbench.commentOps.ack') }}</UiButton>
            <UiButton v-if="sendActions.includes(unresolved.action) && operations(unresolved.target).includes(unresolved.action)"
              size="xs" variant="outline" @click="reopenIntent(unresolved)">
              {{ t('workbench.commentOps.retry') }}
            </UiButton>
          </div>
        </div>
        <p v-if="writing" class="text-xs text-ink-secondary" role="status">{{ t('workbench.commentOps.processing') }}</p>
        <p v-else-if="!context && !fetching" class="gs-tray p-3 text-xs text-ink-secondary">
          {{ t('workbench.commentOps.readOnly') }}
        </p>
        <div v-if="context?.provider === 'instagram'" class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span>{{ context.enabled ? t('workbench.commentOps.enabled') : t('workbench.commentOps.disabled') }}</span>
          <UiButton v-if="operations().includes(context.enabled ? 'disable' : 'enable')" variant="outline"
            size="xs" :disabled="busy || fetching" @click="beginOperation(context.enabled ? 'disable' : 'enable')">
            {{ context.enabled ? t('workbench.commentOps.action.disable') : t('workbench.commentOps.action.enable') }}
          </UiButton>
        </div>
        <form v-if="operations().includes('create') && !unresolved"
          class="space-y-2.5 border-b border-border-subtle py-4" @submit.prevent="beginOperation('create')">
          <textarea v-model="commentInput" rows="2" maxlength="2000" :disabled="busy"
            :placeholder="t('social.commentsDrawer.newCommentPlaceholder')"
            :aria-label="t('workbench.commentOps.action.create')"
            class="w-full resize-none rounded-sm border border-border-default bg-surface px-3 py-2 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none" />
          <div class="flex justify-end">
            <UiButton type="submit" variant="primary" size="xs" :disabled="busy || fetching || !commentInput.trim()">
              <Send class="size-3.5" />
              {{ t('workbench.commentOps.review') }}
            </UiButton>
          </div>
        </form>

        <p v-if="commentsQuery.isError.value" role="alert" class="py-4 text-xs text-ink-secondary">
          {{ t('workbench.commentOps.readFailed') }}
        </p>
        <p v-else-if="commentsQuery.isLoading.value" class="py-6 text-center text-xs text-ink-muted">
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
            {{ t('workbench.commentOps.noComments') }}
          </p>
        </div>

        <ul v-else class="space-y-2.5">
          <li
            v-for="comment in allComments"
            :key="comment.id"
            class="space-y-2.5 border-b border-border-subtle py-4"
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
                <p class="mt-1 break-words text-sm leading-relaxed whitespace-pre-wrap text-ink-primary">
                  {{ commentBody(comment) }}
                </p>
              </div>
              <span class="gs-tabular shrink-0 text-[11px] text-ink-muted">
                {{ commentTime(comment) }}
              </span>
            </div>

            <!-- 评论操作栏 -->
            <div class="flex flex-wrap items-center gap-1.5 border-t border-border-subtle pt-2">
              <UiButton
                v-if="currentTask && !currentTask.deleteState && !currentTask.deletedAt && comment.isOwnComment === false && !comment.isHidden"
                variant="outline" size="xs" :disabled="busy || fetching || !!syncingRepliesFor"
                @click="handoffComment(comment)"
              >
                {{ t('workbench.socialInquiry.open') }}
              </UiButton>
              <UiButton v-for="action in operations(comment)" :key="action" variant="ghost" size="xs"
                :class="action === 'delete' ? 'text-cinnabar-ink' : ''" :disabled="busy || fetching || !!syncingRepliesFor"
                @click="beginOperation(action, comment)">
                <Reply v-if="action === 'reply'" class="size-3" />
                <Heart v-else-if="action === 'like' || action === 'unlike'" class="size-3" />
                <Eye v-else-if="action === 'unhide'" class="size-3" />
                <EyeOff v-else-if="action === 'hide'" class="size-3" />
                <Pin v-else-if="action === 'pin' || action === 'unpin'" class="size-3" />
                <Trash2 v-else-if="action === 'delete'" class="size-3" />
                {{ t('workbench.commentOps.action.' + action) }}
                <span v-if="(action === 'like' || action === 'unlike') && comment.likeCount" class="gs-tabular">({{ comment.likeCount }})</span>
              </UiButton>
              <UiBadge v-if="comment.privateRepliedAt" tone="info">{{ t('workbench.commentOps.sent') }}</UiBadge>

              <UiButton
                v-if="canSync(comment)" variant="ghost" size="xs"
                :disabled="busy || fetching || !!loadingRepliesFor || !!syncingRepliesFor"
                :loading="syncingRepliesFor === comment.id"
                @click="loadReplies(comment.id, 'sync')"
              >
                <RefreshCw class="size-3" />
                {{ t('social.commentsDrawer.syncRepliesBtn') }}
              </UiButton>

              <UiButton
                :disabled="!!loadingRepliesFor || !!syncingRepliesFor"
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
                    : !comment.replyCount && !repliesByParent[comment.id]?.length
                    ? t('social.commentsDrawer.loadRepliesBtn')
                    : t('social.commentsDrawer.repliesCount', {
                        count: Math.max(comment.replyCount ?? 0, repliesByParent[comment.id]?.length ?? 0),
                      })
                }}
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
                <UiBadge v-if="reply.isHidden" tone="neutral">{{ t('social.commentsDrawer.hiddenBadge') }}</UiBadge>
                <UiBadge v-if="reply.isOwnComment" tone="info">{{ t('social.commentsDrawer.ownBadge') }}</UiBadge>
                <div class="flex flex-wrap items-center gap-1">
                  <UiButton
                    v-if="currentTask && !currentTask.deleteState && !currentTask.deletedAt && reply.isOwnComment === false && !reply.isHidden && !comment.isHidden"
                    variant="outline" size="xs" :disabled="busy || fetching || !!syncingRepliesFor"
                    @click="handoffComment(reply, comment)"
                  >
                    {{ t('workbench.socialInquiry.open') }}
                  </UiButton>
                  <UiButton v-for="action in operations(reply)" :key="action" variant="ghost" size="xs"
                    :class="action === 'delete' ? 'text-cinnabar-ink' : ''" :disabled="busy || fetching || !!syncingRepliesFor"
                    @click="beginOperation(action, reply)">
                    <Reply v-if="action === 'reply'" class="size-3" />
                    <Heart v-else-if="action === 'like' || action === 'unlike'" class="size-3" />
                    <Eye v-else-if="action === 'unhide'" class="size-3" />
                    <EyeOff v-else-if="action === 'hide'" class="size-3" />
                    <Pin v-else-if="action === 'pin' || action === 'unpin'" class="size-3" />
                    <Trash2 v-else-if="action === 'delete'" class="size-3" />
                    {{ t('workbench.commentOps.action.' + action) }}
                    <span v-if="(action === 'like' || action === 'unlike') && reply.likeCount" class="gs-tabular">({{ reply.likeCount }})</span>
                  </UiButton>
                  <UiBadge v-if="reply.privateRepliedAt" tone="info">{{ t('workbench.commentOps.sent') }}</UiBadge>
                </div>
              </li>
            </ul>
            <div v-if="expandedReplies.has(comment.id)" class="pl-3">
              <UiButton v-if="replyCursor[comment.id]" variant="outline" size="xs"
                :disabled="!!loadingRepliesFor || !!syncingRepliesFor" @click="loadReplies(comment.id, 'more')">
                {{ t('workbench.commentOps.more') }}
              </UiButton>
              <p v-else-if="repliesByParent[comment.id]?.length === 0" class="text-xs text-ink-muted">
                {{ t('workbench.commentOps.empty') }}
              </p>
            </div>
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
            v-if="context"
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
          class="flex flex-col items-center justify-center rounded-xl border border-dashed border-border-default bg-surface-subtle/35 px-5 py-10 text-center"
        >
          <IridescentBadge variant="lavender" icon="social" :size="40" />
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
            class="space-y-1 border-l-2 border-border-default pl-4 py-2"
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
            v-if="context"
            :loading="syncXEngagementsMutation.isPending.value"
            @click="syncXEngagementsMutation.mutate(parsedXEngagements.nextCursor ?? undefined)"
          >
            {{ t('social.commentsDrawer.xLoadMoreSync') }}
          </UiButton>
        </div>
      </div>
    </div>

    <UiDialog v-model:open="modalOpen"
      :title="draft ? t('workbench.commentOps.action.' + draft.action) : ''"
      :description="draft ? t('workbench.commentOps.effect.' + draft.action) : ''">
      <div v-if="draft" class="space-y-3 break-words text-sm">
        <div class="gs-tray space-y-1 p-3 text-xs">
          <p class="font-semibold">{{ draft.provider }} · {{ analyticsQuery.data.value?.accountDisplayName }}
            · {{ session.isAdmin ? t('workbench.common.adminRole') : t('workbench.common.memberRole') }}</p>
          <p class="break-all">{{ t('workbench.commentOps.identify', { account: draft.account, post: draft.post }) }}</p>
          <p v-if="draft.target" class="break-all">
            {{ commentAuthor(draft.target) }} · {{ commentTime(draft.target) }} · {{ draft.target.externalCommentId }}
          </p>
          <p v-if="draft.target" class="whitespace-pre-wrap">{{ commentBody(draft.target) }}</p>
          <p v-else-if="taskQuery.data.value?.text" class="whitespace-pre-wrap">{{ taskQuery.data.value.text }}</p>
        </div>
        <template v-if="review">
          <p v-if="draft.message" class="whitespace-pre-wrap rounded-sm border border-border-default p-3">{{ draft.message }}</p>
          <p v-for="(button, i) in draft.buttons" :key="i" class="break-all text-xs">{{ button.title }} · {{ button.url }}</p>
          <p v-if="unresolved && !writing" class="gs-panel-brass p-3 text-xs">{{ t('workbench.commentOps.retryWarning') }}</p>
          <p v-if="!canConfirm && !writing && !fetching" class="text-xs text-cinnabar-ink">{{ t('workbench.commentOps.changed') }}</p>
        </template>
        <template v-else>
          <label class="block space-y-1 text-xs">
            <span>{{ t('workbench.commentOps.action.' + draft.action) }} · {{ draft.message.length }}/{{ draftLimit }}</span>
            <textarea v-model="draft.message" rows="4" :maxlength="draftLimit"
              class="w-full rounded-sm border border-border-default bg-surface p-3 text-sm text-ink-primary" />
          </label>
          <template v-if="draft.action === 'private'">
            <div v-for="(button, index) in draft.buttons" :key="index" class="flex flex-wrap items-center gap-2">
              <input v-model="button.title" :placeholder="t('workbench.commentOps.title')" :aria-label="t('workbench.commentOps.title')"
                maxlength="20" class="min-w-0 flex-1 rounded-sm border border-border-default p-2 text-xs" />
              <input v-model="button.url" :placeholder="t('workbench.commentOps.url')" :aria-label="t('workbench.commentOps.url')"
                type="url" maxlength="2048" class="min-w-0 flex-1 rounded-sm border border-border-default p-2 text-xs" />
              <UiButton size="xs" variant="ghost" @click="draft.buttons.splice(index, 1)">{{ t('workbench.commentOps.remove') }}</UiButton>
            </div>
            <UiButton v-if="draft.buttons.length < 3" variant="outline" size="xs" @click="draft.buttons.push({ title: '', url: '' })">
              {{ t('workbench.commentOps.add') }}
            </UiButton>
            <p v-if="!buttons" class="text-xs text-cinnabar-ink">{{ t('workbench.commentOps.invalid') }}</p>
          </template>
        </template>
      </div>
      <template #footer>
        <UiButton variant="ghost" size="sm" :disabled="writing" @click="modalOpen = false">
          {{ t('social.common.cancel') }}
        </UiButton>
        <UiButton v-if="review && draft && textActions.includes(draft.action) && !unresolved"
          variant="outline" size="sm" :disabled="writing" @click="review = false">
          {{ t('workbench.commentOps.revise') }}
        </UiButton>
        <UiButton v-if="!review" :disabled="!validDraft" @click="reviewDraft">{{ t('workbench.commentOps.review') }}</UiButton>
        <UiButton v-else-if="draft" :variant="draft.action === 'delete' ? 'danger' : 'primary'"
          :disabled="!canConfirm" :loading="writing" @click="confirmOperation">
          {{ t('workbench.commentOps.confirm', { action: t('workbench.commentOps.action.' + draft.action) }) }}
        </UiButton>
      </template>
    </UiDialog>
  </UiDrawer>
</template>
