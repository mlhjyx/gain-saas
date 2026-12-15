<script lang="ts" setup>
import type { ChannelAccount, PublishRow, PublishTask } from '#/api/channels';
import type { GainosUserInfo } from '#/api/core/user';
import type { HistoryQuickView } from './use-publish-history';

import { computed, onMounted, ref, shallowRef } from 'vue';
import { useRouter } from 'vue-router';
import { Alert, Button, Modal, Select } from 'ant-design-vue';

import { IconifyIcon } from '@vben/icons';
import { preferences } from '@vben/preferences';
import { useUserStore } from '@vben/stores';

import { channelError, channelErrorText, channelsApi } from '#/api/channels';
import GsCard from '#/components/gainos/ui/gs-card.vue';
import GsEmpty from '#/components/gainos/ui/gs-empty.vue';
import GsPage from '#/components/gainos/ui/gs-page.vue';
import GsSegmented from '#/components/gainos/ui/gs-segmented.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import GsToolbar from '#/components/gainos/ui/gs-toolbar.vue';
import { useChannelCapabilities } from '#/composables/use-channel-capabilities';
import { useChannelRefresh } from '#/composables/use-channel-refresh';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
import ChannelPlatformIcon from '#/views/settings/channel-platform-icon.vue';

import PostEngagementDrawer from './post-engagement-drawer.vue';
import {
  platformLabel,
  setPublishPrefill,
  summarizePlatformOptions,
} from './publish-shared';
import { usePublishHistory } from './use-publish-history';

defineOptions({ name: 'PublishingHistory' });

const router = useRouter();
const userStore = useUserStore();
const { ensureLoaded, isAdmin } = useWorkspaceAccess();
const { publishing, refresh: refreshCapabilities } = useChannelCapabilities();
const history = usePublishHistory();
const {
  accountFilter,
  actingOn,
  batch,
  batchId,
  detailError,
  fromDate,
  hasActiveFilters,
  listError,
  loading,
  nextCursor,
  page,
  providerFilter,
  quickView,
  rows,
  statusFilter,
  toDate,
} = history;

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

/** 始终按 taskId 取最新版本的任务，确保跨窗口删除/SSE 刷新实时进入只读态（B3）。 */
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

const platformChoices = computed(() => [
  { label: $t('gainosChannels.history.filterPlatform'), value: '' },
  { label: $t('gainosChannels.platform.facebook'), value: 'facebook' },
  { label: $t('gainosChannels.platform.instagram'), value: 'instagram' },
  { label: $t('gainosChannels.platform.tiktok'), value: 'tiktok' },
  { label: $t('gainosChannels.platform.x'), value: 'x' },
]);

const accountChoices = computed(() => [
  { label: $t('gainosChannels.history.filterAccount'), value: '' },
  ...accounts.value
    .filter((a) => !providerFilter.value || a.provider === providerFilter.value)
    .map((a) => ({ label: `${a.displayName} (${platformLabel(a.provider)})`, value: a.id })),
]);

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

function accountById(id: string) {
  return accounts.value.find((a) => a.id === id);
}

function accountLabel(id: string) {
  return accountById(id)?.displayName ?? $t('gainosChannels.targetUnknown');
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
  return new Intl.DateTimeFormat(preferences.app.locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value));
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

function taskStatusBadge(task: PublishRow): { label: string; tone: 'danger' | 'info' | 'neutral' | 'success' | 'warning' } {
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

function onQuickViewChange(value: string) {
  quickView.value = value as HistoryQuickView;
  if (quickView.value === 'attention') statusFilter.value = '';
  history.resetAndLoad();
}

function onFilterChange() {
  if (statusFilter.value && quickView.value === 'attention') {
    quickView.value = 'all';
  }
  history.resetAndLoad();
}

function onProviderChange(val: unknown) {
  providerFilter.value = typeof val === 'string' ? val : '';
  if (accountFilter.value) {
    const acc = accountById(accountFilter.value);
    if (acc && providerFilter.value && acc.provider !== providerFilter.value) {
      accountFilter.value = '';
    }
  }
  onFilterChange();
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

function openBatchTaskDrawer(row: PublishRow) {
  const existing = rows.value.find((r) => r.taskId === row.taskId);
  if (existing) {
    openDrawer(existing, 'analytics');
    return;
  }
  // B5：非当前页任务按 taskId 拉取真实详情，不伪造空正文与空素材
  engagementInitialTab.value = 'analytics';
  engagementTaskId.value = row.taskId;
  fetchedDrawerTask.value = null;
  engagementOpen.value = true;
  void loadDrawerTaskDetail(row.taskId);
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
    accounts.value = next;
  } catch (error) {
    if (request === accountRequest && !accounts.value.length) {
      listError.value = channelError(error);
    }
  }
}

async function refreshAll() {
  await Promise.all([refreshCapabilities(true), refreshAccounts(), history.load(), history.loadBatch()]);
}

function handleEngagementUpdated() {
  void history.load();
  if (batchId.value) void history.loadBatch();
}

useChannelRefresh(refreshAll, (event) => {
  if (event.resourceType === 'channel_account') {
    void refreshAccounts();
  } else {
    void history.change(event);
    if (event.resourceType === 'publish_task' && engagementOpen.value && engagementTaskId.value === event.resourceId) {
      void loadDrawerTaskDetail(event.resourceId);
      engagementRefreshSignal.value += 1;
    }
  }
});

onMounted(() => {
  void ensureLoaded();
  void refreshAll();
});
</script>

<template>
  <main class="ph-page">
    <GsPage
      :title="$t('gainosChannels.history.title')"
      :subtitle="$t('gainosChannels.history.subtitle')"
    >
      <template #actions>
        <Button :loading="loading" @click="refreshAll">
          {{ $t('gainosChannels.refresh') }}
        </Button>
        <Button v-if="publishing" type="primary" @click="router.push('/publishing')">
          {{ $t('gainosChannels.history.newPost') }}
        </Button>
      </template>
    </GsPage>

    <!-- 筛选工具栏 -->
    <GsToolbar>
      <GsSegmented
        :model-value="quickView"
        :ariaLabel="$t('gainosChannels.history.title')"
        :options="quickOptions"
        @update:model-value="onQuickViewChange"
      />

      <div class="ph-filters">
        <div class="ph-filter-item">
          <Select
            :value="providerFilter"
            :options="platformChoices"
            :aria-label="$t('gainosChannels.history.filterPlatform')"
            size="small"
            @change="onProviderChange"
          />
        </div>
        <div class="ph-filter-item ph-filter-item--wide">
          <Select
            :value="accountFilter"
            :options="accountChoices"
            :aria-label="$t('gainosChannels.history.filterAccount')"
            size="small"
            @change="(v) => { accountFilter = typeof v === 'string' ? v : ''; onFilterChange(); }"
          />
        </div>
        <div class="ph-filter-item">
          <Select
            :value="statusFilter"
            :options="statusChoices"
            :aria-label="$t('gainosChannels.history.filterStatus')"
            :disabled="quickView === 'attention'"
            size="small"
            @change="(v) => { statusFilter = typeof v === 'string' ? v : ''; onFilterChange(); }"
          />
        </div>
        <input
          v-model="fromDate"
          type="date"
          class="ph-date-input"
          :aria-label="$t('gainosChannels.history.filterFrom')"
          @change="onFilterChange"
        />
        <input
          v-model="toDate"
          type="date"
          class="ph-date-input"
          :aria-label="$t('gainosChannels.history.filterTo')"
          @change="onFilterChange"
        />
        <Button v-if="hasActiveFilters" size="small" type="link" @click="history.clearFilters()">
          {{ $t('gainosChannels.history.clearFilters') }}
        </Button>
      </div>
    </GsToolbar>

    <Alert v-if="listError" :message="listError" type="error" show-icon closable @close="listError = ''" />
    <Alert v-if="detailError && !batchId && !deleteTarget && !manualDeleteTarget" :message="detailError" type="error" show-icon closable @close="detailError = ''" />

    <!-- 主列表：按单平台帖子任务扁平呈现 -->
    <GsCard v-if="loading && !rows.length">
      <p role="status" class="m-0 text-sm text-[var(--gs-fg-muted)]">{{ $t('gainosChannels.loading') }}</p>
    </GsCard>

    <GsCard v-else-if="!rows.length">
      <GsEmpty
        :title="$t('gainosChannels.history.empty')"
        :description="$t('gainosChannels.history.subtitle')"
      >
        <template #actions>
          <Button v-if="hasActiveFilters" @click="history.clearFilters()">
            {{ $t('gainosChannels.history.clearFilters') }}
          </Button>
          <Button v-if="publishing" type="primary" @click="router.push('/publishing')">
            {{ $t('gainosChannels.history.newPost') }}
          </Button>
        </template>
      </GsEmpty>
    </GsCard>

    <ul v-else class="ph-list">
      <li
        v-for="task in rows"
        :key="task.taskId"
        class="ph-row"
        :class="{ 'is-deleted': Boolean(task.deletedAt) }"
      >
        <div class="ph-row__top">
          <div class="ph-row__identity">
            <ChannelPlatformIcon :provider="task.provider" size="md" :muted="Boolean(task.deletedAt)" />
            <div class="ph-row__who">
              <div class="ph-row__title-line">
                <span class="ph-row__account">{{ accountLabel(task.channelAccountId) }}</span>
                <GsTag tone="neutral">{{ platformLabel(task.provider) }}</GsTag>
                <GsTag tone="neutral">{{ contentTypeLabel(task.contentType) }}</GsTag>
                <GsTag :tone="taskStatusBadge(task).tone">{{ taskStatusBadge(task).label }}</GsTag>
              </div>
              <div class="ph-row__meta">
                <span>
                  {{ $t('gainosChannels.history.publisher', { name: publisherLabel(task) }) }}
                  <span v-if="currentUserId && task.actorId === currentUserId" class="ph-self-pill">
                    {{ $t('gainosChannels.history.publisherSelf') }}
                  </span>
                </span>
                <span aria-hidden="true">·</span>
                <span class="tabular-nums">{{ formatDate(task.createdAt) }}</span>
                <template v-if="task.deletedAt">
                  <span aria-hidden="true">·</span>
                  <span>
                    {{ $t('gainosChannels.history.deletedMeta', {
                      actor: task.deletedByName || $t('gainosChannels.history.publisherUnknown'),
                      time: formatDate(task.deletedAt),
                    }) }}
                  </span>
                </template>
                <template v-else-if="task.cancelledAt">
                  <span aria-hidden="true">·</span>
                  <span>
                    {{ $t('gainosChannels.history.withdrawnMeta', {
                      actor: task.cancelledByName || $t('gainosChannels.history.publisherUnknown'),
                      time: formatDate(task.cancelledAt),
                    }) }}
                  </span>
                </template>
              </div>
            </div>
          </div>

          <Button
            v-if="(task.batchTaskCount ?? 1) > 1"
            size="small"
            type="default"
            @click="history.showBatch(task.batchId)"
          >
            {{ $t('gainosChannels.history.batchGroup', { count: task.batchTaskCount }) }}
          </Button>
        </div>

        <!-- 正文摘要 + 已生效平台设置标签 -->
        <p class="ph-row__text">
          {{ task.text || $t('gainosChannels.publishing.noText') }}
        </p>

        <div v-if="summarizePlatformOptions(task.provider, task.platformOptions, true).length" class="ph-row__chips">
          <GsTag
            v-for="chip in summarizePlatformOptions(task.provider, task.platformOptions, true)"
            :key="chip.key"
            tone="info"
          >
            {{ chip.label }}
          </GsTag>
        </div>

        <!-- 错误原因（发布失败 / 需处理 / 删帖失败） -->
        <Alert
          v-if="task.errorCode && (task.status === 'failed' || task.status === 'action_required')"
          :message="$t('gainosChannels.history.errorReason', { reason: channelErrorText(task.errorCode) })"
          type="error"
          show-icon
        />
        <Alert
          v-else-if="task.deleteState === 'delete_failed' && task.deleteErrorCode"
          :message="$t('gainosChannels.history.deleteErrorReason', { reason: channelErrorText(task.deleteErrorCode) })"
          type="warning"
          show-icon
        />

        <!-- 互动指标条 + 状态化操作栏 -->
        <div class="ph-row__footer">
          <div v-if="task.status === 'succeeded'" class="ph-metrics">
            <template v-if="task.metricsSummary?.asOf">
              <span class="ph-metric tabular-nums">
                {{ $t('gainosChannels.engagement.summaryViews', { n: formatCompactCount(task.metricsSummary.viewsCount) }) }}
              </span>
              <span class="ph-metric tabular-nums">
                {{ $t('gainosChannels.engagement.summaryLikes', { n: formatCompactCount(task.metricsSummary.likesCount) }) }}
              </span>
              <button
                type="button"
                class="ph-metric ph-metric--btn tabular-nums"
                @click="openDrawer(task, 'comments')"
              >
                {{ $t('gainosChannels.engagement.summaryComments', { n: formatCompactCount(task.metricsSummary.commentsCount) }) }}
              </button>
              <span class="ph-metric tabular-nums">
                {{ $t('gainosChannels.engagement.summaryShares', { n: formatCompactCount(task.metricsSummary.sharesCount) }) }}
              </span>
            </template>
            <span v-else-if="!task.deletedAt" class="ph-metric-muted">
              {{ $t('gainosChannels.history.metricsPending') }}
            </span>
          </div>
          <div v-else />

          <div class="ph-actions">
            <!-- R4 撤回（未开始向平台提交） -->
            <Button
              v-if="isWithdrawable(task) && canManage(task)"
              size="small"
              danger
              :loading="actingOn === task.taskId"
              @click="askWithdraw(task)"
            >
              {{ $t('gainosChannels.history.withdraw') }}
            </Button>

            <!-- 待确认结果核对 -->
            <Button
              v-if="task.status === 'result_unknown' && canManage(task)"
              size="small"
              type="primary"
              :loading="actingOn === task.taskId"
              @click="handleReconcile(task)"
            >
              {{ $t('gainosChannels.history.checkResult') }}
            </Button>

            <!-- 失败或需处理：带内容去编辑 -->
            <Button
              v-if="publishing && (task.status === 'failed' || task.status === 'action_required')"
              size="small"
              @click="editWithContent(task)"
            >
              {{ $t('gainosChannels.history.editWithContent') }}
            </Button>

            <!-- 成功（含已删除的历史快照）查看数据与设置抽屉 -->
            <Button
              v-if="task.status === 'succeeded'"
              size="small"
              @click="openDrawer(task, 'analytics')"
            >
              {{ task.deletedAt ? $t('gainosChannels.history.viewArchiveData') : $t('gainosChannels.engagement.openButton') }}
            </Button>

            <!-- 查看原帖链接（仅未删除且存在 URL 时） -->
            <a
              v-if="task.status === 'succeeded' && !task.deletedAt && task.resultUrl"
              :href="task.resultUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="ph-ext-link"
            >
              <span>{{ $t('gainosChannels.history.viewPost') }}</span>
              <IconifyIcon icon="lucide:external-link" class="size-3.5" />
            </a>
            <span
              v-else-if="task.status === 'succeeded' && !task.deletedAt && !task.resultUrl"
              class="ph-no-link"
            >
              {{ $t('gainosChannels.history.noPublicUrl') }}
            </span>

            <!-- R3 Facebook / X 远程删除 -->
            <Button
              v-if="isRemoteDeletable(task) && canManage(task)"
              size="small"
              danger
              type="text"
              :loading="actingOn === task.taskId"
              @click="openDeleteModal(task)"
            >
              {{ $t('gainosChannels.history.deleteFromPlatform') }}
            </Button>

            <!-- R3 Instagram / TikTok 手动删除指引 -->
            <Button
              v-if="isManualDeletable(task) && canManage(task)"
              size="small"
              type="text"
              :loading="actingOn === task.taskId"
              @click="openManualDeleteModal(task)"
            >
              {{ $t('gainosChannels.history.manualDelete') }}
            </Button>

            <!-- R3 误标恢复（仅 manual_deleted） -->
            <Button
              v-if="task.deleteState === 'manual_deleted' && canManage(task)"
              size="small"
              type="link"
              :loading="actingOn === task.taskId"
              @click="askUndoManualDelete(task)"
            >
              {{ $t('gainosChannels.history.undoManualDelete') }}
            </Button>
          </div>
        </div>
      </li>
    </ul>

    <!-- 分页 -->
    <nav
      v-if="rows.length || page > 1"
      class="ph-pager"
      :aria-label="$t('gainosChannels.history.pages')"
    >
      <Button size="small" :disabled="loading || page <= 1" @click="history.move(-1)">
        {{ $t('gainosChannels.history.previous') }}
      </Button>
      <span class="text-xs text-[var(--gs-fg-muted)] tabular-nums">{{ page }}</span>
      <Button size="small" :disabled="loading || !nextCursor" @click="history.move(1)">
        {{ $t('gainosChannels.history.next') }}
      </Button>
    </nav>

    <!-- 同批发布详情弹窗 -->
    <Modal
      :open="Boolean(batchId)"
      :title="$t('gainosChannels.history.details')"
      :footer="null"
      :width="640"
      @cancel="history.showBatch(null)"
    >
      <div class="grid gap-3">
        <Alert v-if="detailError" :message="detailError" type="error" show-icon />
        <p v-if="!batch" role="status" class="m-0 text-sm text-[var(--gs-fg-muted)]">{{ $t('gainosChannels.loading') }}</p>
        <template v-else>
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
                    {{ accountLabel(item.channelAccountId) }}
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
                <Button
                  v-if="item.status === 'succeeded'"
                  size="small"
                  @click="openBatchTaskDrawer(item)"
                >
                  {{ $t('gainosChannels.engagement.openButton') }}
                </Button>
              </div>
            </li>
          </ul>
        </template>
      </div>
    </Modal>

    <!-- R3 Facebook / X 永久删除二次确认弹窗 -->
    <Modal
      :open="Boolean(deleteTarget)"
      :title="deleteTarget ? $t('gainosChannels.history.deleteConfirmTitle', { platform: platformLabel(deleteTarget.provider) }) : ''"
      :ok-text="$t('gainosChannels.history.deleteConfirmButton')"
      :cancel-text="$t('gainosChannels.cancel')"
      :ok-button-props="{ danger: true }"
      :confirm-loading="deleteBusy"
      @cancel="deleteTarget = null"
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
      @cancel="manualDeleteTarget = null"
      @ok="confirmManualDelete"
    >
      <div v-if="manualDeleteTarget" class="grid gap-3">
        <Alert v-if="deleteModalError" :message="deleteModalError" type="error" show-icon />
        <p class="m-0 text-sm text-[var(--gs-fg-2)]">
          {{ $t('gainosChannels.history.manualDeleteGuide', { platform: platformLabel(manualDeleteTarget.provider) }) }}
        </p>
        <div v-if="manualDeleteTarget.resultUrl" class="flex items-center">
          <a
            :href="manualDeleteTarget.resultUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="ph-ext-link"
          >
            <span>{{ $t('gainosChannels.history.manualDeleteOpenOriginal') }}</span>
            <IconifyIcon icon="lucide:external-link" class="size-3.5" />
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
  margin: 0 auto;
  display: grid;
  gap: 16px;
  width: 100%;
  max-width: var(--gs-page-max);
  padding: 0 var(--gs-page-pad) 48px;
}

.ph-filters {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-left: auto;
}

.ph-filter-item {
  width: 126px;
}

.ph-filter-item :deep(.ant-select) {
  width: 100%;
}

.ph-filter-item--wide {
  width: 170px;
}

.ph-date-input {
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--gs-border-strong);
  border-radius: 6px;
  background: var(--gs-surface);
  color: var(--gs-fg);
  font: inherit;
  font-size: 12px;
}

.ph-date-input:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 1px;
}

.ph-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  gap: 12px;
}

.ph-row {
  display: grid;
  gap: 10px;
  padding: 16px 18px;
  border: 1px solid var(--gs-border);
  border-radius: 12px;
  background: var(--gs-surface);
  box-shadow: var(--gs-shadow-card);
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.ph-row:hover {
  border-color: var(--gs-border-strong);
}

.ph-row.is-deleted {
  background: var(--gs-surface-3);
}

.ph-row__top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.ph-row__identity {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  flex: 1 1 260px;
}

.ph-row__who {
  display: grid;
  gap: 3px;
  min-width: 0;
}

.ph-row__title-line {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.ph-row__account {
  font-size: 14px;
  font-weight: 600;
  color: var(--gs-fg);
}

.ph-row__meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--gs-fg-muted);
}

.ph-self-pill {
  display: inline-flex;
  align-items: center;
  margin-left: 4px;
  padding: 0 6px;
  border-radius: 9999px;
  background: var(--gs-accent-soft);
  color: var(--gs-accent-fg);
  font-size: 11px;
  font-weight: 600;
}

.ph-row__text {
  margin: 0;
  font-size: 13px;
  line-height: 1.55;
  color: var(--gs-fg-2);
  white-space: pre-wrap;
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.ph-row__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.ph-row__footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding-top: 8px;
  border-top: 1px solid var(--gs-divider);
}

.ph-metrics {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.ph-metric {
  font-size: 12px;
  color: var(--gs-fg-muted);
}

.ph-metric--btn {
  padding: 2px 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--gs-accent-fg);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 140ms ease;
}

.ph-metric--btn:hover {
  background: var(--gs-accent-soft);
}

.ph-metric-muted {
  font-size: 12px;
  color: var(--gs-fg-subtle);
}

.ph-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.ph-ext-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  font-weight: 500;
  color: var(--gs-accent-fg);
  text-decoration: none;
}

.ph-ext-link:hover {
  text-decoration: underline;
  text-underline-offset: 2px;
}

.ph-no-link {
  font-size: 12px;
  color: var(--gs-fg-subtle);
}

.ph-pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding-top: 4px;
}
</style>
