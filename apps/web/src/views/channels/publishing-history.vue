<script lang="ts" setup>
import type { BatchStatus, ChannelAccount, PublishHistoryView, PublishRow, PublishTask } from '#/api/channels';
import type { GainosUserInfo } from '#/api/core/user';
import type { OptionSummaryChip } from './publish-shared';

import { computed, nextTick, onUnmounted, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Alert, Button, Modal, Popover, Skeleton, Tooltip } from 'ant-design-vue';

import { IconifyIcon } from '@vben/icons';
import { preferences } from '@vben/preferences';
import { useUserStore } from '@vben/stores';

import { channelError, channelErrorText, channelsApi } from '#/api/channels';
import GsDrawer from '#/components/gainos/ui/gs-drawer.vue';
import GsEmpty from '#/components/gainos/ui/gs-empty.vue';
import GsPage from '#/components/gainos/ui/gs-page.vue';
import PublishExcerpt from './publish-excerpt.vue';
import GsSegmented from '#/components/gainos/ui/gs-segmented.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { useChannelCapabilities } from '#/composables/use-channel-capabilities';
import { useChannelRefresh } from '#/composables/use-channel-refresh';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
import ChannelPlatformIcon from '#/views/settings/channel-platform-icon.vue';

import PostEngagementDrawer from './post-engagement-drawer.vue';
import {
  platformLabel,
  publishProviderFilter,
  publishPlatforms,
  summarizePlatformOptions,
} from './publish-shared';
import { usePublishHistory } from './use-publish-history';

defineOptions({ name: 'PublishingHistory' });

interface StatusBadge {
  label: string;
  tone: 'danger' | 'info' | 'neutral' | 'success' | 'warning';
}

interface DecoratedTaskRow {
  accountName: string;
  canManage: boolean;
  contentTypeLabel: string;
  formattedCancelledAt: string;
  formattedCreatedAt: string;
  formattedDeletedAt: string;
  hasEngagement: boolean;
  hasOriginalLink: boolean;
  isRemoteDeletable: boolean;
  isSelf: boolean;
  isWithdrawable: boolean;
  optionChips: OptionSummaryChip[];
  platformName: string;
  publisherName: string;
  statusBadge: StatusBadge;
  task: PublishTask;
}

const router = useRouter();
const route = useRoute();
const userStore = useUserStore();
const { ensureLoaded, isAdmin } = useWorkspaceAccess();
const { identity: userIdentity, publishing, refresh: refreshCapabilities } = useChannelCapabilities();
const history = usePublishHistory(userIdentity);
const {
  accountFilter,
  activeIdentity,
  actingOn,
  batch,
  batchError,
  batchId,
  batchLoading,
  counts,
  checkingPresence,
  groupBy,
  mine,
  detailError,
  fromDate,
  hasActiveFilters,
  identity,
  listError,
  loading,
  nextCursor,
  page,
  pendingFilter,
  providerFilter,
  publishQueue,
  quickView,
  rows,
  statusFilter,
  toDate,
} = history;

const accountError = ref('');
const accounts = shallowRef<ChannelAccount[]>([]);
const engagementOpen = ref(false);
const engagementTaskId = ref<null | string>(null);
const fetchedDrawerTask = shallowRef<null | PublishTask>(null);
const drawerTaskLoading = ref(false);
const drawerTaskError = ref('');
const engagementInitialTab = ref<'analytics' | 'comments' | 'details'>('analytics');
const engagementRefreshSignal = ref(0);
const deleteTarget = shallowRef<null | PublishTask>(null);
const deleteBusy = ref(false);
const deleteModalError = ref('');

let accountRequest = 0;
let drawerTaskRequest = 0;
let drawerController: AbortController | null = null;
let confirmation: ReturnType<typeof feedback.confirm> | undefined;
let pageSession = 0;
let lastFullRefreshAt = 0;

/** 缓存 Intl.DateTimeFormat 实例，避免列表重渲染反复构造格式化器。 */
const dateFormatter = computed(
  () => new Intl.DateTimeFormat(preferences.app.locale, { dateStyle: 'medium', timeStyle: 'short' }),
);

const accountMap = computed(() => {
  const map = new Map<string, ChannelAccount>();
  for (const acc of accounts.value) map.set(acc.id, acc);
  return map;
});

/** 始终按 taskId 取最新版本的任务，确保跨窗口删除/SSE 刷新实时进入只读态。 */
const engagementTask = computed<null | PublishTask>(() => {
  const id = engagementTaskId.value;
  if (!id) return null;
  const fromList = rows.value.find((r) => r.taskId === id) ?? null;
  const fromFetch = fetchedDrawerTask.value?.taskId === id ? fetchedDrawerTask.value : null;
  if (fromList && fromFetch) return fromFetch.resourceVersion > fromList.resourceVersion ? fromFetch : fromList;
  return fromFetch ?? fromList;
});

watch(rows, (current, previous) => {
  const id = engagementTaskId.value;
  if (!engagementOpen.value || !id) return;
  const latest = current.find(item => item.taskId === id);
  if (latest && latest.resourceVersion >= (fetchedDrawerTask.value?.resourceVersion ?? 0)) {
    fetchedDrawerTask.value = latest;
  } else if (!latest && previous.some(item => item.taskId === id)) {
    // 删帖会从默认列表移除记录，抽屉仍需读取最终状态。
    void loadDrawerTaskDetail(id);
  }
});

function clearDrawer() {
  drawerTaskRequest += 1;
  drawerController?.abort();
  drawerController = null;
  engagementTaskId.value = null;
  fetchedDrawerTask.value = null;
  drawerTaskError.value = '';
  drawerTaskLoading.value = false;
}
watch(engagementOpen, (open) => { if (!open) clearDrawer(); }, { flush: 'sync' });

const currentUserId = computed(() => {
  const info = userStore.userInfo as GainosUserInfo | null;
  return info?.userId ?? null;
});

const grouping = computed(() => [
  { label: $t('gainosChannels.history.byBatch'), value: 'batch' },
  { label: $t('gainosChannels.history.byAccount'), value: 'account' },
]);
const views = computed(() => [
  { label: $t('gainosChannels.history.quickAll'), value: 'all' },
  { label: $t('gainosChannels.history.quickAttention'), value: 'attention' },
  { label: $t('gainosChannels.history.progress'), value: 'progress' },
  { label: $t('gainosChannels.history.finished'), value: 'finished' },
] as const);
const showFilters = ref(false);
const expanded = ref(new Set<string>());
const detailsId = ref('');
const menuId = ref('');
const detail = computed(() => decoratedRows.value.find(row => row.task.taskId === detailsId.value));

const filteredAccounts = computed(() => {
  const provider = providerFilter.value;
  if (!provider) return accounts.value;
  return accounts.value.filter((a) => a.provider === provider);
});

const statusChoices = computed(() => [
  { label: $t('gainosChannels.history.filterStatus'), value: '' },
  { label: $t('gainosChannels.state.succeeded'), value: 'succeeded' },
  { label: $t('gainosChannels.state.queued'), value: 'queued' },
  { label: $t('gainosChannels.state.preparing'), value: 'preparing' },
  { label: $t('gainosChannels.state.uploading'), value: 'uploading' },
  { label: $t('gainosChannels.state.submitting'), value: 'submitting' },
  { label: $t('gainosChannels.state.failed'), value: 'failed' },
  { label: $t('gainosChannels.state.action_required'), value: 'action_required' },
  { label: $t('gainosChannels.state.result_unknown'), value: 'result_unknown' },
  { label: $t('gainosChannels.state.cancelled'), value: 'cancelled' },
  { label: $t('gainosChannels.history.filterStatusDeleted'), value: 'deleted' },
]);

function queryDate(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value) ? value : '';
}

function readFilters() {
  const q = route.query;
  groupBy.value = q.groupBy === 'account' ? 'account' : 'batch';
  mine.value = q.view === 'mine' || q.mine === 'true';
  quickView.value = views.value.find(item => item.value === q.view)?.value ?? 'all';
  providerFilter.value = publishProviderFilter(q.provider);
  accountFilter.value = typeof q.accountId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(q.accountId) ? q.accountId : '';
  statusFilter.value = statusChoices.value.find(({ value }) => value === q.status)?.value ?? '';
  fromDate.value = queryDate(q.from);
  toDate.value = queryDate(q.to);
  if (toDate.value && fromDate.value > toDate.value) toDate.value = '';
}
readFilters();
function filterQuery() {
  return {
    groupBy: groupBy.value === 'account' ? 'account' : undefined,
    mine: mine.value ? 'true' : undefined,
    view: quickView.value === 'all' ? undefined : quickView.value,
    provider: providerFilter.value || undefined,
    accountId: accountFilter.value || undefined,
    status: statusFilter.value || undefined,
    from: fromDate.value || undefined,
    to: toDate.value || undefined,
  };
}

function reloadFilters() {
  void router.replace({ query: { ...route.query, ...filterQuery() } });
  history.resetAndLoad();
}

watch(() => route.query, () => {
  const previous = JSON.stringify(filterQuery());
  readFilters();
  if (previous !== JSON.stringify(filterQuery())) history.resetAndLoad();
});
watch([page, groupBy, mine, quickView, providerFilter, accountFilter, statusFilter, fromDate, toDate], () => {
  expanded.value.clear();
  menuId.value = '';
  detailsId.value = '';
});

function accountLabel(id: string) {
  return accountMap.value.get(id)?.displayName ?? $t('gainosChannels.targetUnknown');
}

function canManage(task: PublishRow): boolean {
  if (!activeIdentity.value) return false;
  if (isAdmin.value) return true;
  return Boolean(currentUserId.value && task.actorId && task.actorId === currentUserId.value);
}

function latestTask(task: PublishRow) {
  const visible = rows.value.find(item => item.taskId === task.taskId);
  const inBatch = batch.value?.tasks.find(item => item.taskId === task.taskId);
  const latest = visible && inBatch && inBatch.resourceVersion > visible.resourceVersion ? inBatch : visible ?? inBatch;
  return latest?.channelAccountId === task.channelAccountId && latest.provider === task.provider
    && latest.resourceVersion >= task.resourceVersion && canManage(latest) ? latest : null;
}

function isWithdrawable(task: PublishRow): boolean {
  return task.status === 'queued' || task.status === 'preparing' || task.status === 'uploading';
}

function deletionUncertain(task: PublishRow): boolean {
  return task.deleteErrorCode === 'DELETE_IDENTITY_CHANGED' || task.deleteErrorCode === 'DELETE_RESULT_UNKNOWN'
    || (task.deleteState === 'delete_failed' && ['UPSTREAM_UNAVAILABLE', 'UPSTREAM_RESPONSE_TOO_LARGE'].includes(task.deleteErrorCode ?? ''));
}

function isRemoteDeletable(task: PublishRow): boolean {
  return (task.provider === 'facebook' || task.provider === 'x')
    && task.status === 'succeeded'
    && !task.deletedAt
    && (!task.deleteState || task.deleteState === 'delete_failed')
    && !deletionUncertain(task);
}

function canUndoManualDelete(task: PublishTask): boolean {
  return statusFilter.value === 'deleted' && task.deleteState === 'manual_deleted' && canManage(task);
}

function formatDate(value: string) {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return dateFormatter.value.format(parsed);
}

function formatCompactCount(value: null | number | undefined): string {
  if (value === null || value === undefined) return '—';
  return value.toLocaleString(preferences.app.locale);
}

function contentTypeLabel(contentType: string) {
  switch (contentType) {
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
}

const batchTone: Record<BatchStatus, StatusBadge['tone']> = {
  cancelled: 'neutral',
  failed: 'danger',
  partially_succeeded: 'warning',
  queued: 'info',
  result_unknown: 'warning',
  running: 'info',
  succeeded: 'success',
};

function taskStatusBadge(task: PublishRow): StatusBadge {
  if (task.deleteState === 'deleting') {
    return { label: $t('gainosChannels.history.deletingBadge'), tone: 'info' };
  }
  if (task.deleteState === 'deleted') {
    return { label: $t('gainosChannels.history.deletedBadge'), tone: 'neutral' };
  }
  if (task.deleteState === 'deleted_missing') {
    return { label: $t('gainosChannels.history.deletedMissingBadge'), tone: 'neutral' };
  }
  if (task.deleteState === 'manual_deleted') {
    return { label: $t('gainosChannels.history.manualDeletedBadge'), tone: 'neutral' };
  }
  if (deletionUncertain(task)) {
    return { label: $t('gainosChannels.history.deleteUnconfirmed'), tone: 'warning' };
  }
  if (task.deleteState === 'delete_failed') {
    return { label: $t('gainosChannels.history.deleteFailedBadge'), tone: 'danger' };
  }
  switch (task.status) {
    case 'succeeded': {
      return { label: $t('gainosChannels.state.succeeded'), tone: 'success' };
    }
    case 'failed': {
      return { label: $t('gainosChannels.state.failed'), tone: 'danger' };
    }
    case 'action_required':
    case 'result_unknown': {
      return { label: $t(`gainosChannels.state.${task.status}`), tone: 'warning' };
    }
    case 'cancelled': {
      return { label: $t('gainosChannels.state.cancelled'), tone: 'neutral' };
    }
    default: {
      return { label: $t(`gainosChannels.state.${task.status}`), tone: 'info' };
    }
  }
}

function publisherLabel(task: PublishRow): string {
  return task.actorName || $t('gainosChannels.history.publisherUnknown');
}

/** 预计算列表视图模型，避免模板每帧重复计算标签、权限与时间格式化。 */
const decoratedRows = computed<DecoratedTaskRow[]>(() =>
  rows.value.map((task) => ({
    accountName: accountLabel(task.channelAccountId),
    canManage: canManage(task),
    contentTypeLabel: contentTypeLabel(task.contentType),
    formattedCancelledAt: task.cancelledAt ? formatDate(task.cancelledAt) : '',
    formattedCreatedAt: formatDate(task.createdAt),
    formattedDeletedAt: task.deletedAt ? formatDate(task.deletedAt) : '',
    hasEngagement: task.status === 'succeeded' && task.provider !== 'linkedin',
    hasOriginalLink: task.status === 'succeeded' && !task.deletedAt && /^https:\/\//i.test(task.resultUrl ?? ''),
    isRemoteDeletable: isRemoteDeletable(task),
    isSelf: Boolean(currentUserId.value && task.actorId === currentUserId.value),
    isWithdrawable: isWithdrawable(task),
    optionChips: summarizePlatformOptions(task.provider, task.platformOptions, true),
    platformName: platformLabel(task.provider),
    publisherName: publisherLabel(task),
    statusBadge: taskStatusBadge(task),
    task,
  })),
);

function priority({ task }: { task: PublishRow }) {
  if (task.status === 'result_unknown') return 0;
  if (task.status === 'action_required' || task.status === 'failed' || task.deleteState === 'delete_failed') return 1;
  if (task.deleteState === 'deleting') return 2;
  if (task.status === 'cancelled' || task.deletedAt) return 4;
  return task.status === 'succeeded' ? 3 : 2;
}

function summarize(targets: Array<{ task: PublishRow }>) {
  const unknown = targets.filter(row => priority(row) === 0).length;
  const failed = targets.filter(row => priority(row) === 1).length;
  const pending = targets.filter(row => priority(row) === 2).length;
  const success = targets.filter(row => priority(row) === 3).length;
  const cancelled = targets.filter(row => row.task.status === 'cancelled').length;
  const deleted = targets.filter(row => row.task.deletedAt).length;
  const parts = [
    unknown && $t('gainosChannels.history.summaryUnknown', { count: unknown }),
    failed && $t('gainosChannels.history.summaryFail', { count: failed }),
    pending && $t('gainosChannels.history.summaryPending', { count: pending }),
    success && $t('gainosChannels.history.summaryOk', { count: success }),
    cancelled && $t('gainosChannels.history.summaryCancelled', { count: cancelled }),
    deleted && $t('gainosChannels.history.summaryDeleted', { count: deleted }),
  ].filter(Boolean);
  let badge: StatusBadge = { label: $t('gainosChannels.history.finished'), tone: 'neutral' };
  if (unknown) badge = { label: $t('gainosChannels.state.result_unknown'), tone: 'warning' };
  else if (targets.some(row => row.task.deleteState === 'delete_failed')) badge = { label: $t('gainosChannels.history.quickAttention'), tone: 'warning' };
  else if (failed) badge = { label: success ? $t('gainosChannels.state.partially_succeeded') : $t('gainosChannels.history.quickAttention'), tone: 'warning' };
  else if (pending) badge = { label: $t('gainosChannels.history.progress'), tone: 'info' };
  else if (success === targets.length) badge = { label: $t('gainosChannels.history.allSuccess'), tone: 'success' };
  return { ...badge, description: parts.length > 1 || cancelled || deleted ? parts.join(' · ') : '' };
}

const drawerSummary = computed(() => {
  const current = batch.value;
  if (!current?.tasks.some(task => task.deleteState || task.deletedAt)) return null;
  return summarize(current.tasks.map(task => ({ task })));
});

const groups = computed(() => {
  const map = new Map<string, DecoratedTaskRow[]>();
  for (const row of decoratedRows.value) {
    const key = groupBy.value === 'batch' ? row.task.batchId : row.task.taskId;
    const group = map.get(key);
    if (group) group.push(row);
    else map.set(key, [row]);
  }
  return Array.from(map, ([id, targets]) => {
    const first = targets[0]!;
    const multi = targets.length > 1;
    const complete = (first.task.batchTaskCount ?? targets.length) === targets.length;
    const matched = targets.filter(row => row.task.matchesFilter !== false).length;
    const providers = [...new Set(targets.map(row => row.task.provider))];
    const representative = targets.find(row => row.task.text?.trim()) ?? first;
    const summary = multi && complete ? summarize(targets) : null;
    const sorted = multi ? [...targets].sort((a, b) => priority(a) - priority(b)) : targets;
    return {
      id, first, matched, multi, providers, summary, total: targets.length,
      text: representative.task.text || $t('gainosChannels.publishing.noText'),
      customized: targets.some(row => row.task.text !== representative.task.text),
      visible: !multi || expanded.value.has(id) ? sorted : [],
    };
  });
});

function toggleGroup(id: string) {
  if (expanded.value.has(id)) expanded.value.delete(id);
  else expanded.value.add(id);
}

function showDetails(row: DecoratedTaskRow) {
  menuId.value = '';
  if (row.hasEngagement) openDrawer(row.task, 'details');
  else detailsId.value = row.task.taskId;
}

let batchTrigger: HTMLElement | null = null;
function openBatch(id: string, event: MouseEvent) {
  const trigger = event.currentTarget as HTMLElement;
  batchTrigger = document.getElementById('history-more-' + menuId.value) ?? trigger;
  void history.showBatch(id);
}

watch(batchId, async (id) => {
  if (id || !batchTrigger) return;
  await nextTick();
  batchTrigger?.focus({ preventScroll: true });
  batchTrigger = null;
});

function selectView(value: PublishHistoryView) {
  if (quickView.value === value) return;
  quickView.value = value;
  reloadFilters();
}

function selectGrouping(value: string) {
  if (groupBy.value === value) return;
  groupBy.value = value === 'batch' ? 'batch' : 'account';
  reloadFilters();
}

function clearFilters() {
  history.clearFilters();
  void router.replace({ query: { ...route.query, ...filterQuery() } });
}

function onProviderChange(provider: string) {
  if (providerFilter.value === provider) return;
  providerFilter.value = provider;
  if (accountFilter.value) {
    const acc = accountMap.value.get(accountFilter.value);
    if (provider && acc?.provider !== provider) {
      accountFilter.value = '';
    }
  }
  reloadFilters();
}

function onAccountSelectChange(event: Event) {
  const next = (event.target as HTMLSelectElement).value;
  if (accountFilter.value === next) return;
  accountFilter.value = next;
  reloadFilters();
}

function onStatusSelectChange(event: Event) {
  const next = (event.target as HTMLSelectElement).value;
  if (statusFilter.value === next) return;
  statusFilter.value = next;
  reloadFilters();
}

function onDateFilterChange(field: 'from' | 'to') {
  fromDate.value = queryDate(fromDate.value);
  toDate.value = queryDate(toDate.value);
  if (toDate.value && fromDate.value > toDate.value) {
    if (field === 'from') toDate.value = '';
    else fromDate.value = '';
  }
  reloadFilters();
}

async function loadDrawerTaskDetail(taskId: string) {
  if (!engagementOpen.value || !activeIdentity.value) return;
  drawerController?.abort();
  const controller = new AbortController();
  drawerController = controller;
  const req = ++drawerTaskRequest;
  drawerTaskLoading.value = true;
  drawerTaskError.value = '';
  try {
    const fresh = await channelsApi.task(taskId, { signal: controller.signal });
    if (req !== drawerTaskRequest || engagementTaskId.value !== taskId) return;
    if (fresh.taskId !== taskId) throw new Error('Task response mismatch');
    if (!fetchedDrawerTask.value || fetchedDrawerTask.value.taskId !== taskId || fresh.resourceVersion >= fetchedDrawerTask.value.resourceVersion) {
      fetchedDrawerTask.value = fresh;
    }
  } catch (error) {
    if (req === drawerTaskRequest && engagementTaskId.value === taskId) {
      drawerTaskError.value = channelError(error);
    }
  } finally {
    if (req === drawerTaskRequest) {
      drawerTaskLoading.value = false;
      drawerController = null;
    }
  }
}

function openDrawer(task: PublishTask, tab: 'analytics' | 'comments' | 'details' = 'analytics') {
  if (!activeIdentity.value) return;
  clearDrawer();
  engagementInitialTab.value = tab;
  engagementTaskId.value = task.taskId;
  fetchedDrawerTask.value = task;
  drawerTaskError.value = '';
  drawerTaskLoading.value = false;
  engagementOpen.value = true;
}

function askWithdraw(task: PublishRow) {
  if (!canManage(task)) return;
  const session = pageSession;
  confirmation?.destroy();
  confirmation = feedback.confirm({
    cancelText: $t('gainosChannels.cancel'),
    content: $t('gainosChannels.history.withdrawConfirmContent', {
      account: accountLabel(task.channelAccountId),
      platform: platformLabel(task.provider),
    }),
    okText: $t('gainosChannels.history.withdraw'),
    okType: 'danger',
    title: $t('gainosChannels.history.withdrawConfirmTitle'),
    onOk: async () => {
      const current = latestTask(task);
      if (session !== pageSession || !current || !isWithdrawable(current)) return;
      const updated = await history.withdraw(task.taskId);
      if (session !== pageSession) return;
      if (updated) feedback.message.success($t('gainosChannels.history.withdrawnSuccess'));
      else if (detailError.value) feedback.message.error(detailError.value);
    },
  });
}

async function handleReconcile(task: PublishRow) {
  if (latestTask(task)?.status !== 'result_unknown') return;
  const session = pageSession;
  const updated = await history.reconcile(task.taskId);
  if (session !== pageSession) return;
  if (!updated && detailError.value) {
    feedback.message.error(detailError.value);
  }
}

function openDeleteModal(task: PublishTask) {
  if (deleteBusy.value || deleteTarget.value || !isRemoteDeletable(task) || !canManage(task)) return;
  menuId.value = '';
  deleteModalError.value = '';
  deleteTarget.value = task;
}

async function confirmRemoteDelete() {
  const target = deleteTarget.value;
  if (!activeIdentity.value || !target || deleteBusy.value) return;
  const current = latestTask(target);
  if (!current || !isRemoteDeletable(current)) {
    deleteModalError.value = current && deletionUncertain(current)
      ? channelErrorText(current.deleteErrorCode) : $t('gainosChannels.errors.deleteNotAllowed');
    return;
  }
  const session = pageSession;
  deleteBusy.value = true;
  deleteModalError.value = '';
  try {
    const updated = await history.deletePost(target.taskId);
    if (session !== pageSession || deleteTarget.value?.taskId !== target.taskId) return;
    if (!updated) {
      deleteModalError.value = detailError.value || $t('gainosChannels.errors.retry');
      return;
    }
    deleteTarget.value = null;
    if (updated.deleteState === 'deleted_missing') {
      feedback.message.info($t('gainosChannels.history.deleteMissingSuccess'));
    } else if (updated.deleteState === 'deleting') {
      feedback.message.info($t('gainosChannels.history.deleteInProgress'));
    } else if (updated.deleteState === 'deleted') {
      feedback.message.success($t('gainosChannels.history.deleteSuccess'));
    } else {
      feedback.message.warning($t('gainosChannels.history.verifyDeletion'));
    }
    if (engagementTaskId.value === updated.taskId) fetchedDrawerTask.value = updated;
  } finally {
    if (session === pageSession) deleteBusy.value = false;
  }
}

function askUndoManualDelete(task: PublishTask) {
  if (!canUndoManualDelete(task)) return;
  const session = pageSession;
  confirmation?.destroy();
  confirmation = feedback.confirm({
    cancelText: $t('gainosChannels.cancel'),
    content: $t('gainosChannels.history.undoManualDeleteContent', {
      platform: platformLabel(task.provider),
    }),
    okText: $t('gainosChannels.history.undoManualDelete'),
    title: $t('gainosChannels.history.undoManualDeleteTitle'),
    onOk: async () => {
      if (session !== pageSession || !canUndoManualDelete(task) || latestTask(task)?.deleteState !== 'manual_deleted') return;
      const updated = await history.setManualDeleted(task.taskId, false);
      if (session !== pageSession) return;
      if (updated) {
        feedback.message.success($t('gainosChannels.history.undoManualDeleteSuccess'));
        if (engagementTaskId.value === updated.taskId) fetchedDrawerTask.value = updated;
      } else if (detailError.value) {
        feedback.message.error(detailError.value);
      }
    },
  });
}

async function refreshAccounts() {
  if (!activeIdentity.value) return;
  const request = ++accountRequest;
  try {
    const next = await channelsApi.accounts();
    if (request !== accountRequest) return;
    accountError.value = '';
    accounts.value = next.filter(item => publishProviderFilter(item.provider));
  } catch (error) {
    if (request === accountRequest) {
      accountError.value = channelError(error);
    }
  }
}

async function refreshAll(options: { background?: boolean } = {}) {
  if (!activeIdentity.value) return;
  const now = Date.now();
  // 防止页面挂载后 SSE 建连在极短窗口内重复触发 4 路并发刷新。
  if (options.background && now - lastFullRefreshAt < 1500) return;
  lastFullRefreshAt = now;
  const tasks: Array<Promise<unknown>> = [
    refreshCapabilities(true),
    refreshAccounts(),
    history.load({ background: options.background }),
  ];
  if (batchId.value && !batchLoading.value) {
    tasks.push(history.loadBatch({ background: true }));
  }
  const drawerId = engagementTaskId.value;
  if (drawerId && !rows.value.some(item => item.taskId === drawerId)) tasks.push(loadDrawerTaskDetail(drawerId));
  await Promise.all(tasks);
}

async function refreshManually() {
  if (!activeIdentity.value || loading.value || pendingFilter.value || checkingPresence.value) return;
  lastFullRefreshAt = Date.now();
  const checking = history.refreshPresence();
  void refreshCapabilities(true);
  void refreshAccounts();
  void history.loadBatch({ background: true });
  const result = await checking;
  if (!activeIdentity.value || !result) return;
  if (engagementOpen.value && engagementTaskId.value) void loadDrawerTaskDetail(engagementTaskId.value);
  if (result === 'failed') {
    feedback.message.warning($t('gainosChannels.history.presenceFailed'));
  } else if (result.unknown) {
    feedback.message.warning($t('gainosChannels.history.presencePartial', { ...result }));
  } else if (result.checked) {
    feedback.message.success($t('gainosChannels.history.presenceComplete', { ...result }));
  } else {
    feedback.message.info($t('gainosChannels.history.presenceNone'));
  }
}

function handleEngagementUpdated() {
  void history.load({ background: true });
  if (batchId.value) void history.loadBatch({ background: true });
}

useChannelRefresh(
  () => refreshAll({ background: true }),
  (event) => {
    if (!activeIdentity.value) return;
    if (event.resourceType === 'channel_account') {
      void refreshAccounts();
      if (engagementOpen.value && engagementTask.value?.channelAccountId === event.resourceId) engagementRefreshSignal.value += 1;
    } else {
      void history.change(event);
      if (event.resourceType === 'publish_task' && engagementOpen.value && engagementTaskId.value === event.resourceId) {
        if (!rows.value.some(item => item.taskId === event.resourceId)) void loadDrawerTaskDetail(event.resourceId);
        engagementRefreshSignal.value += 1;
      }
    }
  },
  { initialLoadFor: activeIdentity },
);

watch(activeIdentity, (active) => {
  confirmation?.destroy();
  confirmation = undefined;
  if (active) {
    void ensureLoaded();
    return;
  }
  lastFullRefreshAt = 0;
  accountRequest += 1;
  drawerTaskRequest += 1;
  drawerController?.abort();
  drawerTaskLoading.value = false;
}, { immediate: true, flush: 'sync' });

watch(identity, () => {
  pageSession += 1;
  lastFullRefreshAt = 0;
  accountRequest += 1;
  accounts.value = [];
  accountError.value = '';
  engagementOpen.value = false;
  deleteTarget.value = null;
  deleteBusy.value = false;
  deleteModalError.value = '';
  expanded.value.clear();
  detailsId.value = '';
  menuId.value = '';
}, { flush: 'sync' });

onUnmounted(() => {
  confirmation?.destroy();
  pageSession += 1;
  accountRequest += 1;
  clearDrawer();
});
</script>

<template>
  <main class="ph-page @container grid-cols-1">
    <Alert v-if="publishQueue.sessionInvalidated" :message="$t('gainosChannels.errors.sessionChanged')" type="warning" show-icon />
    <Alert v-else-if="publishQueue.sessionChecking" :message="$t('gainosChannels.errors.sessionChecking')" type="info" show-icon />
    <template v-else>
    <GsPage :title="$t('gainosChannels.history.title')">
      <template #actions>
        <GsSegmented :ariaLabel="$t('gainosChannels.history.title')" :options="grouping" :model-value="groupBy" @update:model-value="selectGrouping" />
        <Button v-if="publishing" type="primary" @click="router.push('/publishing')">
          <template #icon><IconifyIcon icon="lucide:plus" /></template>
          {{ $t('gainosChannels.history.submitNew') }}
        </Button>
      </template>
    </GsPage>

    <div class="views" role="group" :aria-label="$t('gainosChannels.history.filterStatus')">
      <button v-for="view in views" :key="view.value" type="button" :data-view="view.value"
        :aria-pressed="quickView === view.value" @click="selectView(view.value)">
        {{ view.label }} <span>{{ counts?.[view.value] ?? '—' }}</span>
      </button>
    </div>
    <div class="tools">
      <select :value="providerFilter" :aria-label="$t('gainosChannels.history.filterPlatform')" @change="onProviderChange(($event.target as HTMLSelectElement).value)">
        <option value="">{{ $t('gainosChannels.history.filterPlatform') }}</option>
        <option v-for="name in publishPlatforms" :key="name" :value="name">{{ platformLabel(name) }}</option>
      </select>
      <select :value="accountFilter" :aria-label="$t('gainosChannels.history.filterAccount')" @change="onAccountSelectChange">
        <option value="">{{ $t('gainosChannels.history.filterAccount') }}</option>
        <option v-if="accountFilter && !filteredAccounts.some(acc => acc.id === accountFilter)" :value="accountFilter">{{ $t('gainosChannels.targetUnknown') }}</option>
        <option v-for="acc in filteredAccounts" :key="acc.id" :value="acc.id">{{ acc.displayName }} · {{ platformLabel(acc.provider) }}</option>
      </select>
      <Button :aria-pressed="mine" @click="mine = !mine; reloadFilters()">{{ $t('gainosChannels.history.quickMine') }}</Button>
      <Button :aria-expanded="showFilters" @click="showFilters = !showFilters">
        <template #icon><IconifyIcon icon="lucide:sliders-horizontal" /></template>
        {{ $t('gainosChannels.history.filters') }}
      </Button>
      <Button v-if="hasActiveFilters" type="link" @click="clearFilters">{{ $t('gainosChannels.history.clearFilters') }}</Button>
      <Tooltip :title="$t('gainosChannels.refresh')" :trigger="['hover','focus']">
        <Button class="refresh" :aria-label="$t('gainosChannels.refresh')" :aria-busy="loading || checkingPresence" :aria-disabled="loading || pendingFilter || checkingPresence" @click="refreshManually">
          <template #icon><IconifyIcon :icon="loading || checkingPresence ? 'lucide:hourglass' : 'lucide:refresh-cw'" /></template>
        </Button>
      </Tooltip>
    </div>
    <div v-if="showFilters" class="tools advanced">
      <select :value="statusFilter" :aria-label="$t('gainosChannels.history.filterStatus')" @change="onStatusSelectChange">
        <option v-for="opt in statusChoices" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
      </select>
      <label>{{ $t('gainosChannels.history.filterFrom') }} <input v-model="fromDate" type="date" :max="toDate || undefined" @change="onDateFilterChange('from')" /></label>
      <label>{{ $t('gainosChannels.history.filterTo') }} <input v-model="toDate" type="date" :min="fromDate || undefined" @change="onDateFilterChange('to')" /></label>
    </div>
    <div v-else-if="statusFilter || fromDate || toDate" class="tools">
      <GsTag v-if="statusFilter">{{ statusChoices.find(s => s.value === statusFilter)?.label }}</GsTag>
      <GsTag v-if="fromDate">{{ $t('gainosChannels.history.filterFrom') }} {{ fromDate }}</GsTag>
      <GsTag v-if="toDate">{{ $t('gainosChannels.history.filterTo') }} {{ toDate }}</GsTag>
    </div>
    <Alert v-if="accountError" :message="accountError" type="warning" show-icon />
    <Alert v-if="listError" :message="listError" type="error" show-icon />
    <Alert v-if="detailError && !batchId && !deleteTarget" :message="detailError" type="error" show-icon closable @close="detailError = ''" />

    <section class="records" :aria-label="$t('gainosChannels.history.title')" :aria-busy="loading || pendingFilter">
      <div class="line labels" aria-hidden="true">
        <span>{{ $t('gainosChannels.history.content') }}</span>
        <span>{{ $t('gainosChannels.history.account') }}</span>
        <span>{{ $t('gainosChannels.history.result') }}</span>
        <span class="owner">{{ $t('gainosChannels.history.owner') }}</span>
        <span>{{ $t('gainosChannels.history.submitted') }}</span>
        <span class="actions">{{ $t('gainosChannels.history.actions') }}</span>
      </div>
      <div v-if="!groups.length && (loading || pendingFilter)" class="placeholder" role="status" :aria-label="$t('gainosChannels.loading')">
        <Skeleton :title="false" :paragraph="{ rows: 6 }" />
      </div>
      <GsEmpty v-else-if="!groups.length && !listError" :title="hasActiveFilters ? $t('gainosChannels.history.noMatch') : $t('gainosChannels.history.empty')">
        <template #actions>
          <Button v-if="hasActiveFilters" @click="clearFilters">{{ $t('gainosChannels.history.clearFilters') }}</Button>
          <Button v-else-if="publishing" @click="router.push('/publishing')">{{ $t('gainosChannels.history.submitNew') }}</Button>
        </template>
      </GsEmpty>
      <article v-for="group in groups" :key="group.id" class="record">
        <div v-if="group.multi" class="line parent" :class="{ selected: expanded.has(group.id) }" @click="toggleGroup(group.id)">
          <button type="button" class="batch-toggle subject" :aria-expanded="expanded.has(group.id)">
            <IconifyIcon :icon="expanded.has(group.id) ? 'lucide:chevron-down' : 'lucide:chevron-right'" />
            <span class="copy"><strong :title="group.text">{{ group.text }}</strong>
              <small>{{ $t('gainosChannels.history.targets', { count: group.first.task.batchTaskCount ?? group.total }) }}
                <span v-if="group.customized"> · {{ $t('gainosChannels.history.batchOther') }}</span>
                <span class="compact-owner"> · {{ group.first.isSelf ? $t('gainosChannels.history.publisherSelf') : group.first.publisherName }}</span>
              </small>
            </span>
          </button>
          <div class="platform">
            <div class="logos">
              <ChannelPlatformIcon v-for="provider in group.providers" :key="provider" :provider="provider" :title="platformLabel(provider)" :aria-label="platformLabel(provider)" size="sm" />
            </div>
            <small v-if="group.summary && group.matched < group.total">{{ $t('gainosChannels.history.matched', { count: group.matched }) }}</small>
          </div>
          <div class="state">
            <template v-if="group.summary">
              <GsTag :tone="group.summary.tone">{{ group.summary.label }}</GsTag>
              <small v-if="group.summary.description">{{ group.summary.description }}</small>
            </template>
            <small v-else>{{ $t('gainosChannels.history.incomplete') }}</small>
          </div>
          <span class="owner">{{ group.first.isSelf ? $t('gainosChannels.history.publisherSelf') : group.first.publisherName }}</span>
          <time>{{ group.first.formattedCreatedAt }}</time>
          <div v-if="!group.summary" class="actions">
            <Button type="link" @click.stop="openBatch(group.id, $event)">{{ $t('gainosChannels.history.details') }}</Button>
          </div>
        </div>
        <div v-for="row in group.visible" :key="row.task.taskId" class="line target" :class="{ 'target-child': group.multi }">
          <div class="copy">
            <button type="button" class="subject" @click="showDetails(row)">
              <strong :title="row.task.text">{{ row.task.text || $t('gainosChannels.publishing.noText') }}</strong>
            </button>
            <small>{{ row.contentTypeLabel }}<span class="compact-owner"> · {{ row.isSelf ? $t('gainosChannels.history.publisherSelf') : row.publisherName }}</span>
              <span v-if="group.summary && group.matched < group.visible.length && row.task.matchesFilter"> · {{ $t('gainosChannels.history.match') }}</span>
            </small>
          </div>
          <div class="platform identity">
            <ChannelPlatformIcon :provider="row.task.provider" size="sm" />
            <span class="copy"><span class="account-name" :title="row.accountName">{{ row.accountName }}</span><small>{{ row.platformName }}</small></span>
          </div>
          <div class="state">
            <GsTag :tone="row.statusBadge.tone" :title="row.task.deletedAt ? $t('gainosChannels.history.deletedMeta', { actor: row.task.deletedByName || $t('gainosChannels.history.publisherUnknown'), time: row.formattedDeletedAt }) : undefined">{{ row.statusBadge.label }}</GsTag>
            <small v-if="row.task.errorCode && (row.task.status === 'failed' || row.task.status === 'action_required')">{{ channelErrorText(row.task.errorCode) }}</small>
            <small v-else-if="row.task.deleteErrorCode === 'DELETE_IDENTITY_CHANGED'">{{ $t('gainosChannels.history.verifyDeletion') }}</small>
            <small v-else-if="row.task.deleteState === 'delete_failed' && row.task.deleteErrorCode">{{ channelErrorText(row.task.deleteErrorCode) }}</small>
            <small v-else-if="row.hasEngagement && row.task.metricsSummary?.asOf">
              {{ $t('gainosChannels.history.metricViewsLabel') }} {{ formatCompactCount(row.task.metricsSummary.viewsCount) }} ·
              <button type="button" class="comments" @click="openDrawer(row.task, 'comments')">{{ $t('gainosChannels.history.metricCommentsLabel') }} {{ formatCompactCount(row.task.metricsSummary.commentsCount) }}</button>
            </small>
            <small v-else-if="row.hasEngagement && !row.task.deletedAt && row.task.metricsSummary?.syncStatus === 'reauth_required'">{{ $t('gainosChannels.engagement.reauthAlert') }}</small>
            <small v-else-if="row.hasEngagement && !row.task.deletedAt && row.task.metricsSummary?.syncStatus === 'not_found'">{{ $t('gainosChannels.engagement.notFoundAlert') }}</small>
            <small v-else-if="row.hasEngagement && !row.task.deletedAt">{{ $t('gainosChannels.history.metricsPending') }}</small>
          </div>
          <span class="owner">{{ row.isSelf ? $t('gainosChannels.history.publisherSelf') : row.publisherName }}</span>
          <time>{{ row.formattedCreatedAt }}</time>
          <div class="actions">
            <Button v-if="row.hasEngagement" type="link" @click="openDrawer(row.task, 'analytics')">
              {{ row.task.deletedAt ? $t('gainosChannels.history.viewArchiveData') : $t('gainosChannels.engagement.openButton') }}
            </Button>
            <Button v-else-if="row.task.status === 'result_unknown' && row.canManage" :disabled="!!actingOn" type="link" @click="handleReconcile(row.task)">
              {{ $t('gainosChannels.history.checkResult') }}
            </Button>
            <Button v-else type="link" @click="showDetails(row)">{{ $t('gainosChannels.history.detailsAction') }}</Button>
            <Popover
              v-if="row.hasOriginalLink || (row.canManage && (row.isWithdrawable || row.isRemoteDeletable)) || canUndoManualDelete(row.task) || (!group.multi && (row.task.batchTaskCount ?? 1) > 1)"
              placement="bottomRight" trigger="click" :open="menuId === row.task.taskId" @open-change="menuId = $event ? row.task.taskId : menuId === row.task.taskId ? '' : menuId">
              <template #content>
                <div class="record-menu" @click="menuId = ''" @keydown.esc="menuId = ''">
                  <button v-if="!group.multi && (row.task.batchTaskCount ?? 1) > 1" type="button" @click="openBatch(row.task.batchId, $event)">{{ $t('gainosChannels.history.details') }}</button>
                  <a v-if="row.hasOriginalLink && row.task.resultUrl" :href="row.task.resultUrl" target="_blank" rel="noopener noreferrer">{{ $t('gainosChannels.history.viewPost') }} ↗</a>
                  <button v-if="row.isWithdrawable && row.canManage" type="button" :disabled="!!actingOn" @click="askWithdraw(row.task)">{{ $t('gainosChannels.history.withdraw') }}</button>
                  <button v-if="row.isRemoteDeletable && row.canManage" type="button" class="danger" :disabled="!!actingOn" @click="openDeleteModal(row.task)">{{ $t('gainosChannels.history.deletePost') }}</button>
                  <button v-if="statusFilter === 'deleted' && row.task.deleteState === 'manual_deleted' && row.canManage" type="button" :disabled="!!actingOn" @click="askUndoManualDelete(row.task)">{{ $t('gainosChannels.history.undoManualDelete') }}</button>
                </div>
              </template>
              <Button :id="'history-more-' + row.task.taskId" type="text" class="more" :aria-label="$t('gainosChannels.history.more')" @keydown.esc="menuId = ''"><template #icon><IconifyIcon icon="lucide:ellipsis" /></template></Button>
            </Popover>
          </div>
        </div>
      </article>
    </section>
    <nav v-if="groups.length || page > 1" class="ph-pager" :aria-label="$t('gainosChannels.history.pages')">
      <small v-if="counts">{{ groupBy === 'batch' ? $t('gainosChannels.history.batchTotal', { count: counts[quickView] }) : $t('gainosChannels.history.taskTotal', { count: counts[quickView] }) }}</small>
      <Button size="small" :disabled="loading || pendingFilter || page <= 1" @click="history.move(-1)">{{ $t('gainosChannels.history.previous') }}</Button>
      <span>{{ page }}</span>
      <Button size="small" :disabled="loading || pendingFilter || !nextCursor" @click="history.move(1)">{{ $t('gainosChannels.history.next') }}</Button>
    </nav>
    <GsDrawer :open="!!detail" :title="$t('gainosChannels.history.taskDetails')" width="min(520px, 100vw)" @close="detailsId = ''">
      <template v-if="detail">
        <div class="identity"><ChannelPlatformIcon :provider="detail.task.provider" size="sm" />{{ detail.platformName }} · {{ detail.accountName }}</div>
        <div><GsTag :tone="detail.statusBadge.tone">{{ detail.statusBadge.label }}</GsTag> {{ detail.formattedCreatedAt }}</div>
        <p>{{ $t('gainosChannels.history.publisher', { name: detail.publisherName }) }}</p>
        <Alert v-if="detail.task.status === 'result_unknown'" type="warning" :message="$t('gainosChannels.history.unknownHint')" />
        <Alert v-if="detail.task.errorCode" type="error" :message="channelErrorText(detail.task.errorCode)" />
        <p v-if="detail.task.cancelledAt">{{ $t('gainosChannels.history.withdrawnMeta', { actor: detail.task.cancelledByName || $t('gainosChannels.history.publisherUnknown'), time: detail.formattedCancelledAt }) }}</p>
        <a v-if="detail.hasOriginalLink && detail.task.resultUrl" :href="detail.task.resultUrl" target="_blank" rel="noopener noreferrer">
          {{ $t('gainosChannels.history.viewPost') }} ↗
        </a>
        <PublishExcerpt :text="detail.task.text || $t('gainosChannels.publishing.noText')" />
        <p v-if="detail.task.assetIds?.length">{{ $t('gainosChannels.engagement.detailsMediaCount', { count: detail.task.assetIds.length, type: detail.contentTypeLabel }) }}</p>
        <div class="tools"><GsTag v-for="chip in detail.optionChips" :key="chip.key">{{ chip.label }}</GsTag></div>
      </template>
    </GsDrawer>

    <GsDrawer
      :open="Boolean(batchId)"
      :title="$t('gainosChannels.history.details')"
      width="min(640px, 100vw)"
      @close="history.showBatch(null)"
    >
      <div class="grid gap-3">
        <Alert v-if="batchError" :message="batchError" type="error" show-icon />
        <Alert v-if="detailError" :message="detailError" type="error" show-icon />
        <p v-if="batchLoading && !batch" role="status" class="m-0 text-sm text-[var(--gs-fg-muted)]">
          {{ $t('gainosChannels.loading') }}
        </p>
        <template v-else-if="batch">
          <div role="status" class="flex flex-wrap items-center gap-2">
            <GsTag v-if="drawerSummary" :tone="drawerSummary.tone">{{ drawerSummary.label }}</GsTag>
            <GsTag v-else :tone="batchTone[batch.status]">
              {{ $t(`gainosChannels.state.${batch.status}`) }}
            </GsTag>
            <small v-if="drawerSummary?.description">{{ drawerSummary.description }}</small>
            <span v-else-if="batch.summary.result_unknown" class="text-xs text-[var(--gs-warn-fg)]">
              {{ $t('gainosChannels.history.unknownCount', { count: batch.summary.result_unknown }) }}
            </span>
          </div>
          <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--gs-fg-muted)]">
            <span>{{ $t('gainosChannels.history.publisher', { name: batch.actorName || $t('gainosChannels.history.publisherUnknown') }) }}</span>
            <span class="tabular-nums">{{ formatDate(batch.createdAt) }}</span>
          </div>
          <ul class="m-0 grid list-none gap-2 p-0">
            <li
              v-for="item in batch.tasks"
              :key="item.taskId"
              class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-3)] px-3 py-2.5"
            >
              <div class="flex min-w-0 items-center gap-2.5">
                <ChannelPlatformIcon :provider="item.provider" size="sm" :muted="Boolean(item.deletedAt)" />
                <div class="grid min-w-0 gap-0.5">
                  <span class="truncate text-sm font-medium text-[var(--gs-fg)]">
                    {{ platformLabel(item.provider) }} · {{ accountLabel(item.channelAccountId) }}
                  </span>
                  <div class="flex flex-wrap items-center gap-1.5">
                    <GsTag :tone="taskStatusBadge(item).tone">{{ taskStatusBadge(item).label }}</GsTag>
                    <span v-if="item.errorCode" class="text-xs text-[var(--gs-danger-fg)]">
                      {{ channelErrorText(item.errorCode) }}
                    </span>
                  </div>
                </div>
              </div>
              <div class="flex items-center gap-1.5">
                <Button
                  v-if="isWithdrawable(item) && canManage(item)"
                  size="small"
                  danger
                  :loading="actingOn === item.taskId"
                  :disabled="!!actingOn"
                  @click="askWithdraw(item)"
                >
                  {{ $t('gainosChannels.history.withdraw') }}
                </Button>
                <Button
                  v-if="item.status === 'result_unknown' && canManage(item)"
                  size="small"
                  type="primary"
                  :loading="actingOn === item.taskId"
                  :disabled="!!actingOn"
                  @click="handleReconcile(item)"
                >
                  {{ $t('gainosChannels.history.checkResult') }}
                </Button>
              </div>
            </li>
          </ul>
        </template>
      </div>
    </GsDrawer>

    <!-- R3 Facebook / X 永久删除二次确认弹窗 -->
    <Modal
      :open="Boolean(deleteTarget)"
      :title="deleteTarget ? $t('gainosChannels.history.deleteConfirmTitle', { platform: platformLabel(deleteTarget.provider) }) : ''"
      :ok-text="$t('gainosChannels.history.deleteConfirmButton')"
      :cancel-text="$t('gainosChannels.cancel')"
      :ok-button-props="{ danger: true }"
      :confirm-loading="deleteBusy"
      :closable="!deleteBusy"
      :mask-closable="!deleteBusy"
      :keyboard="!deleteBusy"
      :cancel-button-props="{ disabled: deleteBusy }"
      @cancel="!deleteBusy && (deleteTarget = null)"
      @ok="confirmRemoteDelete"
    >
      <div v-if="deleteTarget" class="grid gap-3">
        <Alert v-if="deleteModalError" :message="deleteModalError" type="error" show-icon />
        <Alert
          :message="$t('gainosChannels.history.deleteConfirmWarning', { platform: platformLabel(deleteTarget.provider) })"
          type="warning"
          show-icon
        />
        <div class="flex items-center gap-2.5 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-3)] p-3">
          <ChannelPlatformIcon :provider="deleteTarget.provider" size="sm" />
          <div class="grid min-w-0 gap-1">
            <span class="text-xs font-medium text-[var(--gs-fg)]">
              {{ $t('gainosChannels.history.deleteConfirmAccount', { account: accountLabel(deleteTarget.channelAccountId) }) }}
            </span>
            <p class="m-0 line-clamp-3 whitespace-pre-wrap break-words text-xs text-[var(--gs-fg-muted)]">
              {{ deleteTarget.text || $t('gainosChannels.publishing.noText') }}
            </p>
          </div>
        </div>
      </div>
    </Modal>
    </template>

    <!-- 三页签互动与详情抽屉（数据概览 / 评论互动 / 发布内容与设置） -->
    <PostEngagementDrawer
      v-if="identity"
      :key="identity"
      v-model:open="engagementOpen"
      :task="engagementTask"
      :task-loading="drawerTaskLoading"
      :task-load-error="drawerTaskError"
      :initial-tab="engagementInitialTab"
      :account-name="engagementTask ? accountLabel(engagementTask.channelAccountId) : ''"
      :is-admin="isAdmin"
      :refresh-signal="engagementRefreshSignal"
      @updated="handleEngagementUpdated"
    />
  </main>
</template>

<style scoped>
.ph-page {
  container-type: inline-size;
  display: grid;
  gap: 12px;
  width: 100%;
  max-width: var(--gs-page-max);
  margin: auto;
  padding: 0 var(--gs-page-pad) 48px;
  color: var(--gs-fg);
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}
.views, .tools, .identity, .logos, .actions, .ph-pager, .subject {
  display: flex;
  align-items: center;
  gap: 8px;
}
.tools, .logos, .actions, .ph-pager, .views { flex-wrap: wrap; }
.views { border-bottom: 1px solid var(--gs-divider); gap: 4px 18px; }
.views button, .subject, .record-menu button, .record-menu a, .comments {
  background: transparent;
  color: inherit;
  border: 0;
  padding: 0;
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.views button {
  color: var(--gs-fg-muted);
  border-bottom: 2px solid transparent;
  padding: 6px 0 10px;
}
.views button span { font-size: 12px; padding: 2px 6px; background: var(--gs-surface-2); border-radius: 6px; }
.views button[aria-pressed="true"] { color: var(--gs-accent-fg); border-color: var(--gs-accent); }
.views button[aria-pressed="true"] span, .tools button[aria-pressed="true"], .selected { background: var(--gs-accent-soft); color: var(--gs-accent-fg); }
.tools select, .tools input {
  min-width: 0;
  max-width: min(215px,100%);
  height: 40px;
  padding: 0 10px;
  background: var(--gs-surface);
  color: var(--gs-fg);
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  font: inherit;
}
.tools label { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.refresh { margin-inline-start: auto; }
.refresh[aria-busy="true"] { cursor: progress; color: var(--gs-accent-fg); }
.advanced, .labels { background: var(--gs-surface-2); }
.advanced { padding: 10px; border-radius: 8px; }
.records { min-width: 0; background: var(--gs-surface); border-radius: 10px; box-shadow: var(--gs-shadow-card); }
.line {
  display: grid;
  align-items: center;
  grid-template-columns: minmax(0,1fr) auto;
  gap: 8px;
  padding: 12px;
  overflow-wrap: anywhere;
}
.line > *, .copy { min-width: 0; }
.labels, .owner { display: none; }
.record + .record, .target-child { border-top: 1px solid var(--gs-divider); }
.parent { cursor: pointer; }
.parent, .target { min-height: 76px; }
.target-child { background: var(--gs-bg-soft); box-shadow: inset 2px 0 var(--gs-accent); }
.line:not(.labels):not(.selected):is(:hover,:focus-within) { background: var(--gs-surface-2); }
.subject { width: 100%; min-width: 0; }
.subject > :first-child:not(strong), .identity > :first-child { flex-shrink: 0; }
.subject strong, .account-name { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.parent strong { font-weight: 600; }
.subject:hover, .comments, .ph-btn--accent { color: var(--gs-accent-fg); }
small, .labels, time, .owner { font-size: 12px; color: var(--gs-fg-muted); line-height: 1.6; }
small { display: block; margin-block-start: 3px; }
.ph-btn { display: inline-flex; align-items: center; gap: 6px; }
.state :deep(.gs-tag) { max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
.state { grid-column: 2; grid-row: 1; max-width: 145px; }
.platform { grid-column: 1; grid-row: 2; }
.actions, .ph-pager { justify-content: flex-end; }
.actions { grid-column: 2; grid-row: 2 / 4; gap: 0; }
.actions button { padding-inline: 6px; font-size: 13px; white-space: normal; height: auto; min-height: 36px; }
.actions .more { width: 32px; }
.ph-pager small { margin-inline-end: auto; }
.record-menu { display: grid; max-width: min(255px, 75vw); gap: 2px; }
.record-menu button, .record-menu a { padding: 8px; border-radius: 6px; }
.record-menu :is(button,a):hover { background: var(--gs-surface-2); }
.record-menu .danger { color: var(--gs-danger-fg); }
.record-menu button:disabled { opacity: .5; cursor: default; }
.placeholder { padding: 20px; }
:where(button, a, input, select):focus-visible { outline: 2px solid var(--gs-accent); outline-offset: 2px; }
@container (min-width: 760px) {
  .line { grid-template-columns: minmax(0,1.5fr) minmax(0,1fr) minmax(145px,1fr) 106px 148px; gap: 12px; padding: 10px 14px; }
  .labels { display: grid; border-radius: 10px 10px 0 0; }
  .platform, .actions, .state { grid-area: auto; max-width: none; }
  .target > .copy { padding-inline-start: 24px; }
}
@container (min-width: 1040px) {
  .line { grid-template-columns: minmax(0,1.6fr) minmax(0,1fr) minmax(160px,1fr) minmax(80px,.6fr) 125px 158px; gap: 16px; }
  .owner { display: block; }
  .compact-owner { display: none; }
}
@container (max-width: 520px) {
  .tools select { flex: 1 1 40%; }
  .views { gap: 6px; justify-content: space-between; font-size: 12px; }
  .views button span { padding: 2px; }
  .line { grid-template-columns: minmax(0,1fr) minmax(0,42%); }
  .actions, .state { justify-content: end; text-align: end; }
  .actions button { padding-inline: 2px; }
  .actions .more { width: 28px; }
}
@media (pointer: coarse) {
  .actions button, .subject, .views button, .record-menu button { min-height: 40px; }
  .actions .more { width: 40px; }
}
</style>
