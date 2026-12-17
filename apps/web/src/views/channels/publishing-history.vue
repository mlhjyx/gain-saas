<script lang="ts" setup>
import type { BatchStatus, ChannelAccount, PublishRow, PublishTask } from '#/api/channels';
import type { GainosUserInfo } from '#/api/core/user';
import type { OptionSummaryChip } from './publish-shared';
import type { HistoryQuickView } from './use-publish-history';

import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Alert, Button, Modal } from 'ant-design-vue';

import { IconifyIcon } from '@vben/icons';
import { preferences } from '@vben/preferences';
import { useUserStore } from '@vben/stores';

import { channelError, channelErrorText, channelsApi } from '#/api/channels';
import GsCard from '#/components/gainos/ui/gs-card.vue';
import GsDrawer from '#/components/gainos/ui/gs-drawer.vue';
import GsEmpty from '#/components/gainos/ui/gs-empty.vue';
import GsPage from '#/components/gainos/ui/gs-page.vue';
import PublishExcerpt from './publish-excerpt.vue';
import PublishToolbar from './publish-toolbar.vue';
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
  setPublishPrefill,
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
  isManualDeletable: boolean;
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
const { publishing, refresh: refreshCapabilities } = useChannelCapabilities();
const history = usePublishHistory();
const {
  accountFilter,
  actingOn,
  batch,
  batchError,
  batchId,
  batchLoading,
  detailError,
  fromDate,
  hasActiveFilters,
  listError,
  loading,
  nextCursor,
  page,
  pendingFilter,
  providerFilter,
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
const manualDeleteTarget = shallowRef<null | PublishTask>(null);
const deleteBusy = ref(false);
const deleteModalError = ref('');

let accountRequest = 0;
let drawerTaskRequest = 0;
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
  if (fromList && fromFetch) {
    return fromFetch.resourceVersion >= fromList.resourceVersion ? fromFetch : fromList;
  }
  return fromFetch ?? fromList;
});

const currentUserId = computed(() => {
  const info = userStore.userInfo as GainosUserInfo | null;
  return info?.userId ?? null;
});

const quickOptions = computed(() => [
  { label: $t('gainosChannels.history.quickAll'), value: 'all' },
  { label: $t('gainosChannels.history.quickMine'), value: 'mine' },
  { label: $t('gainosChannels.history.quickAttention'), value: 'attention' },
]);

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

const initial = route.query;
if (initial.view === 'attention' || initial.view === 'mine') quickView.value = initial.view;
providerFilter.value = publishProviderFilter(initial.provider);
if (typeof initial.accountId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(initial.accountId)) {
  accountFilter.value = initial.accountId;
}
if (quickView.value !== 'attention') {
  statusFilter.value = statusChoices.value.find(({ value }) => value === initial.status)?.value ?? '';
}
fromDate.value = queryDate(initial.from);
toDate.value = queryDate(initial.to);
if (toDate.value && fromDate.value > toDate.value) toDate.value = '';

watch([quickView, providerFilter, accountFilter, statusFilter, fromDate, toDate], () => {
  void router.replace({
    query: {
      ...route.query,
      view: quickView.value === 'all' ? undefined : quickView.value,
      provider: providerFilter.value || undefined,
      accountId: accountFilter.value || undefined,
      status: statusFilter.value || undefined,
      from: fromDate.value || undefined,
      to: toDate.value || undefined,
    },
  });
});

function accountLabel(id: string) {
  return accountMap.value.get(id)?.displayName ?? $t('gainosChannels.targetUnknown');
}

function canManage(task: PublishRow): boolean {
  if (isAdmin.value) return true;
  return Boolean(currentUserId.value && task.actorId && task.actorId === currentUserId.value);
}

function isWithdrawable(task: PublishRow): boolean {
  return task.status === 'queued' || task.status === 'preparing' || task.status === 'uploading';
}

function isRemoteDeletable(task: PublishRow): boolean {
  return (task.provider === 'facebook' || task.provider === 'x')
    && task.status === 'succeeded'
    && !task.deletedAt
    && task.deleteState !== 'deleting';
}

function isManualDeletable(task: PublishRow): boolean {
  return (task.provider === 'instagram' || task.provider === 'tiktok')
    && task.status === 'succeeded'
    && !task.deletedAt;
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
    isManualDeletable: isManualDeletable(task),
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

let batchTrigger: HTMLElement | null = null;
function openBatch(id: string, event: MouseEvent) {
  batchTrigger = event.currentTarget as HTMLElement;
  void history.showBatch(id);
}

watch(batchId, async (id) => {
  if (id || !batchTrigger) return;
  await nextTick();
  batchTrigger?.focus({ preventScroll: true });
  batchTrigger = null;
});

function onQuickViewChange(value: string) {
  if (quickView.value === value) return;
  quickView.value = value as HistoryQuickView;
  if (quickView.value === 'attention') statusFilter.value = '';
  history.resetAndLoad();
}

function onProviderChange(provider: string) {
  if (providerFilter.value === provider) return;
  providerFilter.value = provider;
  if (accountFilter.value) {
    const acc = accountMap.value.get(accountFilter.value);
    if (acc && provider && acc.provider !== provider) {
      accountFilter.value = '';
    }
  }
  history.resetAndLoad({ debounceMs: 140 });
}

function onAccountSelectChange(event: Event) {
  const next = (event.target as HTMLSelectElement).value;
  if (accountFilter.value === next) return;
  accountFilter.value = next;
  history.resetAndLoad({ debounceMs: 160 });
}

function onStatusSelectChange(event: Event) {
  const next = (event.target as HTMLSelectElement).value;
  if (statusFilter.value === next) return;
  statusFilter.value = next;
  if (next && quickView.value === 'attention') {
    quickView.value = 'all';
  }
  history.resetAndLoad({ debounceMs: 160 });
}

function onDateFilterChange(field: 'from' | 'to') {
  if (toDate.value && fromDate.value > toDate.value) {
    if (field === 'from') toDate.value = '';
    else fromDate.value = '';
  }
  history.resetAndLoad({ debounceMs: 200 });
}

async function loadDrawerTaskDetail(taskId: string) {
  const req = ++drawerTaskRequest;
  drawerTaskLoading.value = true;
  drawerTaskError.value = '';
  try {
    const fresh = await channelsApi.task(taskId);
    if (req !== drawerTaskRequest || engagementTaskId.value !== taskId) return;
    if (!fetchedDrawerTask.value || fetchedDrawerTask.value.taskId !== taskId || fresh.resourceVersion >= fetchedDrawerTask.value.resourceVersion) {
      fetchedDrawerTask.value = fresh;
    }
  } catch (error) {
    if (req === drawerTaskRequest && engagementTaskId.value === taskId) {
      drawerTaskError.value = channelError(error);
    }
  } finally {
    if (req === drawerTaskRequest) drawerTaskLoading.value = false;
  }
}

function openDrawer(task: PublishTask, tab: 'analytics' | 'comments' | 'details' = 'analytics') {
  engagementInitialTab.value = tab;
  engagementTaskId.value = task.taskId;
  fetchedDrawerTask.value = task;
  drawerTaskError.value = '';
  drawerTaskLoading.value = false;
  engagementOpen.value = true;
}

function editWithContent(task: PublishTask) {
  setPublishPrefill({ provider: task.provider, text: task.text });
  void router.push('/publishing');
}

function askWithdraw(task: PublishRow) {
  feedback.confirm({
    cancelText: $t('gainosChannels.cancel'),
    content: $t('gainosChannels.history.withdrawConfirmContent', {
      account: accountLabel(task.channelAccountId),
      platform: platformLabel(task.provider),
    }),
    okText: $t('gainosChannels.history.withdraw'),
    okType: 'danger',
    title: $t('gainosChannels.history.withdrawConfirmTitle'),
    onOk: async () => {
      const updated = await history.withdraw(task.taskId);
      if (updated) feedback.message.success($t('gainosChannels.history.withdrawnSuccess'));
      else if (detailError.value) feedback.message.error(detailError.value);
    },
  });
}

async function handleReconcile(task: PublishRow) {
  const updated = await history.reconcile(task.taskId);
  if (!updated && detailError.value) {
    feedback.message.error(detailError.value);
  }
}

function openDeleteModal(task: PublishTask) {
  if (deleteBusy.value || deleteTarget.value || manualDeleteTarget.value) return;
  deleteModalError.value = '';
  deleteTarget.value = task;
}

async function confirmRemoteDelete() {
  const target = deleteTarget.value;
  if (!target || deleteBusy.value) return;
  deleteBusy.value = true;
  deleteModalError.value = '';
  try {
    const updated = await history.deletePost(target.taskId);
    if (deleteTarget.value?.taskId !== target.taskId) return;
    if (!updated) {
      deleteModalError.value = detailError.value || $t('gainosChannels.errors.retry');
      return;
    }
    deleteTarget.value = null;
    if (updated.deleteState === 'deleted_missing') {
      feedback.message.info($t('gainosChannels.history.deleteMissingSuccess'));
    } else if (updated.deleteState === 'deleting') {
      feedback.message.info($t('gainosChannels.history.deleteInProgress'));
    } else {
      feedback.message.success($t('gainosChannels.history.deleteSuccess'));
    }
    if (engagementTaskId.value === updated.taskId) fetchedDrawerTask.value = updated;
  } finally {
    deleteBusy.value = false;
  }
}

function openManualDeleteModal(task: PublishTask) {
  if (deleteBusy.value || deleteTarget.value || manualDeleteTarget.value) return;
  deleteModalError.value = '';
  manualDeleteTarget.value = task;
}

async function confirmManualDelete() {
  const target = manualDeleteTarget.value;
  if (!target || deleteBusy.value) return;
  deleteBusy.value = true;
  deleteModalError.value = '';
  try {
    const updated = await history.setManualDeleted(target.taskId, true);
    if (manualDeleteTarget.value?.taskId !== target.taskId) return;
    if (!updated) {
      deleteModalError.value = detailError.value || $t('gainosChannels.errors.retry');
      return;
    }
    manualDeleteTarget.value = null;
    feedback.message.success($t('gainosChannels.history.manualDeleteSuccess'));
    if (engagementTaskId.value === updated.taskId) fetchedDrawerTask.value = updated;
  } finally {
    deleteBusy.value = false;
  }
}

function askUndoManualDelete(task: PublishTask) {
  feedback.confirm({
    cancelText: $t('gainosChannels.cancel'),
    content: $t('gainosChannels.history.undoManualDeleteContent', {
      platform: platformLabel(task.provider),
    }),
    okText: $t('gainosChannels.history.undoManualDelete'),
    title: $t('gainosChannels.history.undoManualDeleteTitle'),
    onOk: async () => {
      const updated = await history.setManualDeleted(task.taskId, false);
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
  const request = ++accountRequest;
  try {
    const next = await channelsApi.accounts();
    if (request !== accountRequest) return;
    accountError.value = '';
    accounts.value = next;
  } catch (error) {
    if (request === accountRequest && !accounts.value.length) {
      accountError.value = channelError(error);
    }
  }
}

async function refreshAll(options: { background?: boolean } = {}) {
  const now = Date.now();
  // 防止页面挂载后 SSE 建连在极短窗口内重复触发 4 路并发刷新。
  if (options.background && now - lastFullRefreshAt < 1500) return;
  lastFullRefreshAt = now;
  const tasks: Array<Promise<unknown>> = [
    refreshCapabilities(true),
    refreshAccounts(),
    history.load({ background: options.background }),
  ];
  if (batchId.value) {
    tasks.push(history.loadBatch({ background: true }));
  }
  await Promise.all(tasks);
}

function handleEngagementUpdated() {
  void history.load({ background: true });
  if (batchId.value) void history.loadBatch({ background: true });
}

useChannelRefresh(
  () => refreshAll({ background: true }),
  (event) => {
    if (event.resourceType === 'channel_account') {
      void refreshAccounts();
    } else {
      void history.change(event);
      if (event.resourceType === 'publish_task' && engagementOpen.value && engagementTaskId.value === event.resourceId) {
        void loadDrawerTaskDetail(event.resourceId);
        engagementRefreshSignal.value += 1;
      }
    }
  },
);

onMounted(() => {
  void ensureLoaded();
  void refreshAll();
});
</script>

<template>
  <main class="ph-page @container grid-cols-1">
    <GsPage :title="$t('gainosChannels.history.title')">
      <template #actions>
        <Button v-if="publishing && (decoratedRows.length || hasActiveFilters || listError)" type="primary" @click="router.push('/publishing')">
          {{ $t('gainosChannels.history.newPost') }}
        </Button>
      </template>
    </GsPage>

    <PublishToolbar
      :label="$t('gainosChannels.history.title')"
      :view="quickView"
      :options="quickOptions"
      :provider="providerFilter"
      :active="hasActiveFilters"
      :busy="loading || pendingFilter"
      @view="onQuickViewChange"
      @provider="onProviderChange"
      @clear="history.clearFilters()"
      @refresh="refreshAll()"
    >
      <div class="ph-select-box ph-select-box--account">
        <IconifyIcon icon="lucide:user-round" class="ph-select-box__icon" aria-hidden="true" />
        <select
          :value="accountFilter"
          class="ph-native-select"
          :aria-label="$t('gainosChannels.history.filterAccount')"
          @change="onAccountSelectChange"
        >
          <option value="">{{ $t('gainosChannels.history.filterAccount') }}</option>
          <option
            v-for="acc in filteredAccounts"
            :key="acc.id"
            :value="acc.id"
          >
            {{ acc.displayName }} ({{ platformLabel(acc.provider) }})
          </option>
        </select>
        <IconifyIcon icon="lucide:chevron-down" class="ph-select-box__arrow" aria-hidden="true" />
      </div>

      <div class="ph-select-box" :class="{ 'is-disabled': quickView === 'attention' }">
        <IconifyIcon icon="lucide:circle-dot" class="ph-select-box__icon" aria-hidden="true" />
        <select
          :value="statusFilter"
          class="ph-native-select"
          :disabled="quickView === 'attention'"
          :aria-label="$t('gainosChannels.history.filterStatus')"
          @change="onStatusSelectChange"
        >
          <option
            v-for="opt in statusChoices"
            :key="opt.value"
            :value="opt.value"
          >
            {{ opt.label }}
          </option>
        </select>
        <IconifyIcon icon="lucide:chevron-down" class="ph-select-box__arrow" aria-hidden="true" />
      </div>

      <div class="ph-date-range">
        <IconifyIcon icon="lucide:calendar" class="ph-date-range__icon" aria-hidden="true" />
        <input
          v-model="fromDate"
          type="date"
          class="ph-date-field"
          :aria-label="$t('gainosChannels.history.filterFrom')"
          :max="toDate || undefined"
          @change="onDateFilterChange('from')"
        />
        <span class="ph-date-range__sep">{{ $t('gainosChannels.history.dateRangeSep') }}</span>
        <input
          v-model="toDate"
          type="date"
          class="ph-date-field"
          :aria-label="$t('gainosChannels.history.filterTo')"
          :min="fromDate || undefined"
          @change="onDateFilterChange('to')"
        />
      </div>
    </PublishToolbar>

    <Alert v-if="accountError" :message="accountError" type="warning" show-icon />
    <Alert v-if="listError" :message="listError" type="error" show-icon />
    <Alert
      v-if="detailError && !batchId && !deleteTarget && !manualDeleteTarget"
      :message="detailError"
      type="error"
      show-icon
      closable
      @close="detailError = ''"
    />

    <!-- 首次加载骨架屏 -->
    <div v-if="loading && !decoratedRows.length" class="ph-skeleton-list" role="status" :aria-label="$t('gainosChannels.loading')">
      <div v-for="n in 3" :key="n" class="ph-skeleton-card">
        <div class="ph-skeleton-head">
          <span class="ph-skel ph-skel--avatar" />
          <div class="ph-skeleton-lines">
            <span class="ph-skel ph-skel--title" />
            <span class="ph-skel ph-skel--sub" />
          </div>
        </div>
        <span class="ph-skel ph-skel--body" />
        <span class="ph-skel ph-skel--foot" />
      </div>
    </div>

    <!-- 空状态 -->
    <GsCard v-else-if="!listError && !decoratedRows.length">
      <GsEmpty
        :title="$t('gainosChannels.history.empty')"
        :description="$t('gainosChannels.history.subtitle')"
      >
        <template #actions>
          <Button v-if="hasActiveFilters" @click="history.clearFilters()">
            {{ $t('gainosChannels.history.clearFilters') }}
          </Button>
          <Button v-if="publishing && !hasActiveFilters" type="primary" @click="router.push('/publishing')">
            {{ $t('gainosChannels.history.newPost') }}
          </Button>
        </template>
      </GsEmpty>
    </GsCard>

    <!-- 主列表：结构化运营流面板，筛选更新时平滑过渡不闪白 -->
    <div v-else-if="decoratedRows.length" class="ph-stream-wrap" :aria-busy="loading">

      <ul class="ph-list">
        <li
          v-for="row in decoratedRows"
          :key="row.task.taskId"
          class="ph-card"
          :class="{ 'is-deleted': Boolean(row.task.deletedAt) }"
        >
          <div class="ph-card__body">
            <PublishExcerpt :text="row.task.text || $t('gainosChannels.publishing.noText')" />

            <div v-if="row.optionChips.length" class="ph-option-chips">
              <span
                v-for="chip in row.optionChips"
                :key="chip.key"
                class="ph-option-chip"
              >
                {{ chip.label }}
              </span>
            </div>

            <div
              v-if="row.task.errorCode && (row.task.status === 'failed' || row.task.status === 'action_required')"
              class="ph-inline-alert is-danger"
              role="alert"
            >
              <IconifyIcon icon="lucide:alert-circle" class="size-4 shrink-0" aria-hidden="true" />
              <span>{{ $t('gainosChannels.history.errorReason', { reason: channelErrorText(row.task.errorCode) }) }}</span>
            </div>
            <div
              v-else-if="row.task.deleteState === 'delete_failed' && row.task.deleteErrorCode"
              class="ph-inline-alert is-warning"
              role="alert"
            >
              <IconifyIcon icon="lucide:alert-triangle" class="size-4 shrink-0" aria-hidden="true" />
              <span>{{ $t('gainosChannels.history.deleteErrorReason', { reason: channelErrorText(row.task.deleteErrorCode) }) }}</span>
            </div>
            <p v-if="row.isManualDeletable" class="m-0 text-xs leading-relaxed text-[var(--gs-fg-muted)]">
              {{ $t('gainosChannels.history.manualDeleteHint', { platform: row.platformName }) }}
            </p>
          </div>

          <div class="ph-card__head">
            <div class="ph-identity">
              <div class="ph-avatar-slot" :class="{ 'is-muted': Boolean(row.task.deletedAt) }">
                <ChannelPlatformIcon :provider="row.task.provider" size="md" :muted="Boolean(row.task.deletedAt)" />
              </div>

              <div class="ph-identity__body">
                <div class="ph-identity__title">
                  <span class="ph-account-name">{{ row.platformName }} · {{ row.accountName }}</span>
                  <span class="ph-kind-badge">{{ row.contentTypeLabel }}</span>
                  <GsTag :tone="row.statusBadge.tone">{{ row.statusBadge.label }}</GsTag>
                </div>

                <div class="ph-meta-line">
                  <span class="ph-meta-item">
                    <span>{{ row.publisherName }}</span>
                    <span v-if="row.isSelf" class="ph-self-tag">{{ $t('gainosChannels.history.publisherSelf') }}</span>
                  </span>
                  <span class="ph-meta-sep" aria-hidden="true">·</span>
                  <span class="ph-meta-item tabular-nums">{{ row.formattedCreatedAt }}</span>
                  <template v-if="row.task.deletedAt">
                    <span class="ph-meta-sep" aria-hidden="true">·</span>
                    <span class="ph-meta-item">
                      {{ $t('gainosChannels.history.deletedMeta', {
                        actor: row.task.deletedByName || $t('gainosChannels.history.publisherUnknown'),
                        time: row.formattedDeletedAt,
                      }) }}
                    </span>
                  </template>
                  <template v-else-if="row.task.cancelledAt">
                    <span class="ph-meta-sep" aria-hidden="true">·</span>
                    <span class="ph-meta-item">
                      {{ $t('gainosChannels.history.withdrawnMeta', {
                        actor: row.task.cancelledByName || $t('gainosChannels.history.publisherUnknown'),
                        time: row.formattedCancelledAt,
                      }) }}
                    </span>
                  </template>
                </div>
              </div>
            </div>

            <button
              v-if="(row.task.batchTaskCount ?? 1) > 1"
              type="button"
              class="ph-batch-chip"
              @click="openBatch(row.task.batchId, $event)"
            >
              <IconifyIcon icon="lucide:layers" class="size-3.5" aria-hidden="true" />
              <span>{{ $t('gainosChannels.history.batchGroup', { count: row.task.batchTaskCount }) }}</span>
              <span v-if="row.task.batchStatus === 'partially_succeeded' || row.task.batchStatus === 'result_unknown'">
                · {{ $t(`gainosChannels.state.${row.task.batchStatus}`) }}
              </span>
            </button>
          </div>

          <!-- 底栏：结构化指标 + 层次统一的操作组 -->
          <div class="ph-card__foot">
            <div class="ph-metrics-bar">
              <template v-if="row.task.status === 'succeeded'">
                <template v-if="row.task.metricsSummary?.asOf">
                  <span class="ph-stat" :title="$t('gainosChannels.history.metricViewsLabel')">
                    <IconifyIcon icon="lucide:eye" class="ph-stat__icon" aria-hidden="true" />
                    <span class="ph-stat__label">{{ $t('gainosChannels.history.metricViewsLabel') }}</span>
                    <span class="ph-stat__val tabular-nums">{{ formatCompactCount(row.task.metricsSummary.viewsCount) }}</span>
                  </span>
                  <span class="ph-stat" :title="$t('gainosChannels.history.metricLikesLabel')">
                    <IconifyIcon icon="lucide:heart" class="ph-stat__icon" aria-hidden="true" />
                    <span class="ph-stat__label">{{ $t('gainosChannels.history.metricLikesLabel') }}</span>
                    <span class="ph-stat__val tabular-nums">{{ formatCompactCount(row.task.metricsSummary.likesCount) }}</span>
                  </span>
                  <button
                    type="button"
                    class="ph-stat ph-stat--interactive"
                    @click="openDrawer(row.task, 'comments')"
                  >
                    <IconifyIcon icon="lucide:message-circle" class="ph-stat__icon" aria-hidden="true" />
                    <span class="ph-stat__label">{{ $t('gainosChannels.history.metricCommentsLabel') }}</span>
                    <span class="ph-stat__val tabular-nums">{{ formatCompactCount(row.task.metricsSummary.commentsCount) }}</span>
                  </button>
                  <span class="ph-stat" :title="$t('gainosChannels.history.metricSharesLabel')">
                    <IconifyIcon icon="lucide:share-2" class="ph-stat__icon" aria-hidden="true" />
                    <span class="ph-stat__label">{{ $t('gainosChannels.history.metricSharesLabel') }}</span>
                    <span class="ph-stat__val tabular-nums">{{ formatCompactCount(row.task.metricsSummary.sharesCount) }}</span>
                  </span>
                </template>
                <span v-else-if="!row.task.deletedAt" class="ph-metrics-pending">
                  <IconifyIcon icon="lucide:clock" class="size-3.5" aria-hidden="true" />
                  <span>{{ $t('gainosChannels.history.metricsPending') }}</span>
                </span>
              </template>
            </div>

            <div class="ph-action-group">
              <!-- R4 撤回（未开始向平台提交） -->
              <button
                v-if="row.isWithdrawable && row.canManage"
                type="button"
                class="ph-btn ph-btn--danger"
                :disabled="actingOn === row.task.taskId"
                @click="askWithdraw(row.task)"
              >
                <IconifyIcon icon="lucide:undo-2" class="size-3.5" aria-hidden="true" />
                <span>{{ $t('gainosChannels.history.withdraw') }}</span>
              </button>

              <!-- 待确认结果核对 -->
              <button
                v-if="row.task.status === 'result_unknown' && row.canManage"
                type="button"
                class="ph-btn ph-btn--accent"
                :disabled="actingOn === row.task.taskId"
                @click="handleReconcile(row.task)"
              >
                <IconifyIcon icon="lucide:refresh-cw" class="size-3.5" aria-hidden="true" />
                <span>{{ $t('gainosChannels.history.checkResult') }}</span>
              </button>

              <!-- 失败或需处理：带内容去编辑 -->
              <button
                v-if="publishing && (row.task.status === 'failed' || row.task.status === 'action_required')"
                type="button"
                class="ph-btn"
                @click="editWithContent(row.task)"
              >
                <IconifyIcon icon="lucide:pencil" class="size-3.5" aria-hidden="true" />
                <span>{{ $t('gainosChannels.history.editWithContent') }}</span>
              </button>

              <!-- 数据与评论入口：全站唯一保留在发布记录主列表 -->
              <button
                v-if="row.task.status === 'succeeded'"
                type="button"
                class="ph-btn ph-btn--accent"
                @click="openDrawer(row.task, 'analytics')"
              >
                <IconifyIcon icon="lucide:bar-chart-2" class="size-3.5" aria-hidden="true" />
                <span>{{ row.task.deletedAt ? $t('gainosChannels.history.viewArchiveData') : $t('gainosChannels.engagement.openButton') }}</span>
              </button>

              <!-- 查看原帖（有公开链接时展示，无链接时不堆砌灰字干扰） -->
              <a
                v-if="row.task.status === 'succeeded' && !row.task.deletedAt && row.task.resultUrl"
                :href="row.task.resultUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="ph-btn"
              >
                <IconifyIcon icon="lucide:external-link" class="size-3.5" aria-hidden="true" />
                <span>{{ $t('gainosChannels.history.viewPost') }}</span>
              </a>

              <!-- 仅 Facebook / X 支持远程删除。 -->
              <button
                v-if="row.isRemoteDeletable && row.canManage"
                type="button"
                class="ph-btn ph-btn--subtle-danger"
                :disabled="actingOn === row.task.taskId"
                @click="openDeleteModal(row.task)"
              >
                <IconifyIcon icon="lucide:trash-2" class="size-3.5" aria-hidden="true" />
                <span>{{ $t('gainosChannels.history.deletePost') }}</span>
              </button>

              <button
                v-if="row.isManualDeletable && row.canManage"
                type="button"
                class="ph-btn"
                :disabled="actingOn === row.task.taskId"
                @click="openManualDeleteModal(row.task)"
              >
                <IconifyIcon icon="lucide:check-check" class="size-3.5" aria-hidden="true" />
                <span>{{ $t('gainosChannels.history.manualDeleteConfirm') }}</span>
              </button>

              <!-- R3 误标恢复（仅 manual_deleted） -->
              <button
                v-if="row.task.deleteState === 'manual_deleted' && row.canManage"
                type="button"
                class="ph-btn"
                :disabled="actingOn === row.task.taskId"
                @click="askUndoManualDelete(row.task)"
              >
                <IconifyIcon icon="lucide:rotate-ccw" class="size-3.5" aria-hidden="true" />
                <span>{{ $t('gainosChannels.history.undoManualDelete') }}</span>
              </button>
            </div>
          </div>
        </li>
      </ul>
    </div>

    <!-- 分页 -->
    <nav
      v-if="decoratedRows.length || page > 1"
      class="ph-pager"
      :aria-label="$t('gainosChannels.history.pages')"
    >
      <Button size="small" :disabled="loading || pendingFilter || page <= 1" @click="history.move(-1)">
        {{ $t('gainosChannels.history.previous') }}
      </Button>
      <span class="ph-pager__num tabular-nums">{{ page }}</span>
      <Button size="small" :disabled="loading || pendingFilter || !nextCursor" @click="history.move(1)">
        {{ $t('gainosChannels.history.next') }}
      </Button>
    </nav>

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
            <GsTag :tone="batchTone[batch.status]">
              {{ $t(`gainosChannels.state.${batch.status}`) }}
            </GsTag>
            <span v-if="batch.summary.result_unknown" class="text-xs text-[var(--gs-warn-fg)]">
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
                  @click="askWithdraw(item)"
                >
                  {{ $t('gainosChannels.history.withdraw') }}
                </Button>
                <Button
                  v-if="item.status === 'result_unknown' && canManage(item)"
                  size="small"
                  type="primary"
                  :loading="actingOn === item.taskId"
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

    <!-- R3 Instagram / TikTok 手动删除指引弹窗 -->
    <Modal
      :open="Boolean(manualDeleteTarget)"
      :title="manualDeleteTarget ? $t('gainosChannels.history.manualDeleteTitle', { platform: platformLabel(manualDeleteTarget.provider) }) : ''"
      :ok-text="$t('gainosChannels.history.manualDeleteConfirm')"
      :cancel-text="$t('gainosChannels.cancel')"
      :confirm-loading="deleteBusy"
      :closable="!deleteBusy"
      :mask-closable="!deleteBusy"
      :keyboard="!deleteBusy"
      :cancel-button-props="{ disabled: deleteBusy }"
      @cancel="!deleteBusy && (manualDeleteTarget = null)"
      @ok="confirmManualDelete"
    >
      <div v-if="manualDeleteTarget" class="grid gap-3">
        <strong class="break-words">{{ accountLabel(manualDeleteTarget.channelAccountId) }}</strong>
        <PublishExcerpt :text="manualDeleteTarget.text || $t('gainosChannels.publishing.noText')" />
        <Alert v-if="deleteModalError" :message="deleteModalError" type="error" show-icon />
        <p class="m-0 text-sm leading-relaxed text-[var(--gs-fg-2)]">
          {{ $t('gainosChannels.history.manualDeleteGuide', { platform: platformLabel(manualDeleteTarget.provider) }) }}
        </p>
        <div v-if="manualDeleteTarget.resultUrl" class="flex items-center">
          <a
            :href="manualDeleteTarget.resultUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="ph-btn ph-btn--accent"
          >
            <IconifyIcon icon="lucide:external-link" class="size-3.5" aria-hidden="true" />
            <span>{{ $t('gainosChannels.history.manualDeleteOpenOriginal') }}</span>
          </a>
        </div>
      </div>
    </Modal>

    <!-- 三页签互动与详情抽屉（数据概览 / 评论互动 / 发布内容与设置） -->
    <PostEngagementDrawer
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
  margin: 0 auto;
  display: grid;
  gap: 16px;
  width: 100%;
  max-width: var(--gs-page-max);
  padding: 0 var(--gs-page-pad) 48px;
}

.ph-select-box {
  position: relative;
  display: inline-flex;
  align-items: center;
  height: 32px;
  max-width: 100%;
  min-width: min(148px, 100%);
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: var(--gs-surface);
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.ph-select-box--account {
  width: 196px;
}

.ph-select-box:hover:not(.is-disabled) {
  border-color: var(--gs-border-strong);
}

.ph-select-box:focus-within {
  border-color: var(--gs-accent);
  box-shadow: var(--gs-shadow-focus);
}

.ph-select-box.is-disabled {
  opacity: 0.55;
  background: var(--gs-surface-2);
}

.ph-select-box__icon {
  position: absolute;
  left: 10px;
  width: 14px;
  height: 14px;
  color: var(--gs-fg-muted);
  pointer-events: none;
}

.ph-select-box__arrow {
  position: absolute;
  right: 9px;
  width: 14px;
  height: 14px;
  color: var(--gs-fg-muted);
  pointer-events: none;
}

.ph-native-select {
  appearance: none;
  width: 100%;
  height: 100%;
  padding: 0 28px 0 30px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--gs-fg);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.ph-native-select:focus {
  outline: none;
}

.ph-native-select:disabled {
  cursor: not-allowed;
}

.ph-date-range {
  max-width: 100%;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: var(--gs-surface);
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.ph-date-range:hover {
  border-color: var(--gs-border-strong);
}

.ph-date-range:focus-within {
  border-color: var(--gs-accent);
  box-shadow: var(--gs-shadow-focus);
}

.ph-date-range__icon {
  width: 14px;
  height: 14px;
  color: var(--gs-fg-muted);
  flex-shrink: 0;
}

.ph-date-range__sep {
  font-size: 12px;
  color: var(--gs-fg-muted);
}

.ph-date-field {
  flex: 1 1 auto;
  min-width: 0;
  height: 26px;
  border: 0;
  background: transparent;
  color: var(--gs-fg);
  font: inherit;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.ph-date-field:focus {
  outline: none;
}

.ph-skeleton-list {
  display: grid;
  gap: 12px;
}

.ph-skeleton-card {
  display: grid;
  gap: 12px;
  padding: 18px 20px;
  border: 1px solid var(--gs-border);
  border-radius: 12px;
  background: var(--gs-surface);
}

.ph-skeleton-head {
  display: flex;
  align-items: center;
  gap: 12px;
}

.ph-skeleton-lines {
  display: grid;
  gap: 6px;
  flex: 1 1 auto;
}

.ph-skel {
  display: block;
  border-radius: 6px;
  background: var(--gs-surface-2);
}

.ph-skel--avatar {
  width: 38px;
  height: 38px;
  border-radius: 10px;
}

.ph-skel--title {
  width: 180px;
  height: 15px;
}

.ph-skel--sub {
  width: 240px;
  height: 12px;
}

.ph-skel--body {
  width: 78%;
  height: 14px;
}

.ph-skel--foot {
  width: 100%;
  height: 30px;
}

/* —— 列表流与卡片 —— */
.ph-stream-wrap {
  position: relative;
}

.ph-list {
  margin: 0;
  padding: 0;
  list-style: none;
  border-radius: 10px;
  background: var(--gs-surface);
  box-shadow: var(--gs-shadow-card);
}

.ph-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  padding: 16px;
  overflow-wrap: anywhere;
}

.ph-card:first-child { border-start-start-radius: 10px; border-start-end-radius: 10px; }
.ph-card:last-child { border-end-start-radius: 10px; border-end-end-radius: 10px; }
.ph-card + .ph-card { border-top: 1px solid var(--gs-divider); }
.ph-card:hover, .ph-card:focus-within { background: var(--gs-surface-2); }

.ph-card__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.ph-identity {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  flex: 1 1 280px;
}

.ph-avatar-slot {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.ph-avatar-slot.is-muted {
  opacity: 0.65;
}

.ph-identity__body {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.ph-identity__title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.ph-account-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--gs-fg);
  line-height: 20px;
}

.ph-kind-badge {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border-radius: 6px;
  background: var(--gs-surface-2);
  color: var(--gs-fg-muted);
  font-size: 11px;
  font-weight: 500;
}

.ph-meta-line {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--gs-fg-muted);
}

.ph-meta-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.ph-meta-sep {
  color: var(--gs-border-strong);
}

.ph-self-tag {
  display: inline-flex;
  align-items: center;
  height: 17px;
  padding: 0 6px;
  border-radius: 9999px;
  background: var(--gs-accent-soft);
  color: var(--gs-accent-fg);
  font-size: 10px;
  font-weight: 600;
}

.ph-batch-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 28px;
  max-width: 100%;
  flex-wrap: wrap;
  padding: 4px 10px;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: var(--gs-surface-3);
  color: var(--gs-fg-2);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 140ms ease, background-color 140ms ease, color 140ms ease;
}

.ph-batch-chip:hover {
  border-color: var(--gs-border-strong);
  background: var(--gs-surface-2);
  color: var(--gs-fg);
}

.ph-batch-chip:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 1px;
}

/* —— 正文与平台选项微标签 —— */
.ph-card__body {
  min-width: 0;
  display: grid;
  gap: 8px;
  align-content: start;
}
.ph-card.is-deleted { color: var(--gs-fg-muted); }
@container (min-width: 840px) {
  .ph-card { grid-template-columns: minmax(0, 1fr) minmax(300px, 36%); }
  .ph-card__head { align-content: start; }
  .ph-card__foot { grid-column: 1 / -1; }
}

.ph-option-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.ph-option-chip {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border: 1px solid var(--gs-border);
  border-radius: 6px;
  background: var(--gs-surface-3);
  color: var(--gs-fg-2);
  font-size: 11px;
  font-weight: 500;
}

.ph-inline-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 11px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.5;
}

.ph-inline-alert.is-danger {
  background: var(--gs-danger-bg);
  color: var(--gs-danger-fg);
  border: 1px solid var(--gs-danger-border);
}

.ph-inline-alert.is-warning {
  background: var(--gs-warn-bg);
  color: var(--gs-warn-fg);
  border: 1px solid color-mix(in srgb, var(--gs-warn) 26%, transparent);
}

/* —— 底栏：指标与统一操作按钮 —— */
.ph-card__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding-top: 10px;
  border-top: 1px solid var(--gs-divider);
}

.ph-metrics-bar {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  min-height: 28px;
}

.ph-stat {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--gs-fg-muted);
}

.ph-stat__icon {
  width: 13.5px;
  height: 13.5px;
  color: var(--gs-fg-muted);
  opacity: 0.8;
}

.ph-stat__label {
  font-size: 11.5px;
  color: var(--gs-fg-muted);
}

.ph-stat__val {
  font-weight: 600;
  color: var(--gs-fg);
}

.ph-stat--interactive {
  padding: 3px 8px;
  margin: -3px -4px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  font: inherit;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}

.ph-stat--interactive:hover {
  background: var(--gs-accent-soft);
  color: var(--gs-accent-fg);
}

.ph-stat--interactive:hover .ph-stat__icon,
.ph-stat--interactive:hover .ph-stat__label,
.ph-stat--interactive:hover .ph-stat__val {
  color: var(--gs-accent-fg);
}

.ph-metrics-pending {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--gs-fg-muted);
}

.ph-action-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.ph-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
  padding: 0 11px;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: var(--gs-surface);
  color: var(--gs-fg-2);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  text-decoration: none;
  cursor: pointer;
  white-space: nowrap;
  transition: border-color 140ms ease, background-color 140ms ease, color 140ms ease;
}

.ph-btn:hover:not(:disabled) {
  border-color: var(--gs-border-strong);
  background: var(--gs-surface-3);
  color: var(--gs-fg);
}

.ph-btn:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 1px;
}

.ph-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.ph-btn--accent {
  border-color: var(--gs-accent-soft-border);
  background: var(--gs-accent-soft);
  color: var(--gs-accent-fg);
  font-weight: 600;
}

.ph-btn--accent:hover:not(:disabled) {
  border-color: var(--gs-accent);
  background: color-mix(in srgb, var(--gs-accent-soft) 72%, var(--gs-accent) 12%);
  color: var(--gs-accent-fg);
}

.ph-btn--danger {
  border-color: var(--gs-danger-border);
  background: var(--gs-danger-bg);
  color: var(--gs-danger-fg);
}

.ph-btn--danger:hover:not(:disabled) {
  border-color: var(--gs-danger);
  background: color-mix(in srgb, var(--gs-danger-bg) 80%, var(--gs-danger) 12%);
  color: var(--gs-danger-fg);
}

/* 统一删除按钮：常态沉稳克制，悬浮时柔和警示红，不再黑红割裂 */
.ph-btn--subtle-danger {
  border-color: transparent;
  background: transparent;
  color: var(--gs-fg-muted);
}

.ph-btn--subtle-danger:hover:not(:disabled) {
  border-color: var(--gs-danger-border);
  background: var(--gs-danger-bg);
  color: var(--gs-danger-fg);
}

.ph-pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding-top: 4px;
}

.ph-pager__num {
  min-width: 24px;
  text-align: center;
  font-size: 12px;
  font-weight: 600;
  color: var(--gs-fg-muted);
}
@media (prefers-reduced-motion: reduce) {
  .ph-select-box,
  .ph-date-range,
  .ph-stream-wrap,
  .ph-card,
  .ph-batch-chip,
  .ph-stat--interactive,
  .ph-btn {
    transition: none;
  }
}
@container (max-width: 560px) {
  .ph-select-box { flex: 1 1 136px; min-width: 0; }
  .ph-date-range { width: 100%; }
}
@media (pointer: coarse) {
  .ph-btn, .ph-select-box, .ph-date-range, .ph-batch-chip { min-height: 40px; }
}
</style>
