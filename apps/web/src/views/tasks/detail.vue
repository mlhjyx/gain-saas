<script lang="ts" setup>
import DeliveryTarget from './delivery-target.vue';
import DispatchStatus from '#/views/tasks/dispatch-status.vue';
import { dispatchLabel, isDispatchPending, useDiscoveryIntent, useDiscoveryPlan } from '#/composables/discovery-intent';
/**
 * 任务详情（v3.0 ch07 P5b-06 + Wave B4）：/tasks/:taskId
 * 接入 B1 单任务查询 GET /api/tasks/:taskId 与 PATCH /api/tasks/:taskId（改名 / 暂停 / 恢复 / 归档）。
 * 严格遵循 archived 不可逆规则（后端禁止已归档任务恢复、暂停或发起新执行）。
 */
import type { AcquisitionTaskView, DiscoveryEstimate, Icp, TaskRunView } from '#/api/gainos';
import { continuationTargets, type DiscoveryDeliveryTarget } from '#/api/execution-body';

import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { preferences } from '@vben/preferences';

import { Alert, Button, Input, Modal, Space, Table } from 'ant-design-vue';

import { $t } from '#/locales';

import { formatDateTime, glossaryStatus, statusClass } from '@gain-saas/shared';

import AsyncSection from '#/components/gainos/async-section.vue';
import { dispatchFailure, planActionError } from './plan-action-error';
import QueryPlanSummary from './query-plan-summary.vue';
import ErrorNotice from '#/components/error-notice.vue';
import PageContainer from '#/components/gainos/page-container.vue';
import PageHeader from '#/components/gainos/page-header.vue';
import { notifyChainChanged } from '#/composables/use-main-chain-progress';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';

import { failureText, gainosApi } from '#/api/gainos';
import { newAttemptId } from '#/utils/attempt-id';
import { feedback } from '#/feedback';

import {
  isRunInProgress,
  sourcingPlansLocation,
  sourcingRunLocation,
  taskStatusLabelKey,
} from '../runs/sourcing-navigation';

defineOptions({ name: 'TaskDetail' });

const route = useRoute();
const dispatch = useDiscoveryIntent();
const router = useRouter();
const taskId = computed(() => String(route.params.taskId ?? ''));
const { can, ensureLoaded } = useWorkspaceAccess();

const task = ref<AcquisitionTaskView | null>(null);
const icps = ref<Icp[]>([]);
const loading = ref(true);
const error = ref<{ next?: string; title: string } | null>(null);
const notice = ref<string | null>(null);
const retrying = ref(false);
const retryDialog = ref(false);
const retryTarget = ref<DiscoveryDeliveryTarget>(100);
const retryError = ref<ReturnType<typeof failureText> | null>(null);
const retryWaiting = ref<string | null>(null);
const moreDialog = ref(false);
const moreRun = ref<TaskRunView | null>(null);
const moreTarget = ref<DiscoveryDeliveryTarget>(100);
const moreEstimate = ref<DiscoveryEstimate | null>(null);
const moreLoading = ref(false);
const moreSubmitting = ref(false);
const moreError = ref<ReturnType<typeof failureText> | null>(null);

const editingName = ref(false);
const nameDraft = ref('');
const nameError = ref('');
const updating = ref(false);

const icpNameMap = computed(() => new Map(icps.value.map((icp) => [icp.id, icp.name])));
const taskIcpName = computed(() => {
  const id = task.value?.icpId;
  if (!id) return '';
  return icpNameMap.value.get(id) || $t('gainosP0.tasks.profileFallback');
});

const isArchived = computed(() => task.value?.status === 'archived');
const isPaused = computed(() => task.value?.status === 'paused');

const runs = computed<TaskRunView[]>(() =>
  [...(task.value?.runs ?? [])].sort((a, b) =>
    String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')),
  ),
);

const latestRun = computed(() => runs.value[0] ?? null);

const selectedPlanId = computed(() => typeof route.query.plan === 'string' ? route.query.plan : latestRun.value?.planId ?? undefined);
const review = useDiscoveryPlan(dispatch, () => {
  const planId = latestRun.value?.planId;
  return retryDialog.value && task.value?.id === taskId.value && planId
    ? { planId, taskId: taskId.value, profileId: task.value.icpId } : undefined;
});
const { managed, preview: scopePreview, checking: checkingScope, canConfirm: canConfirmScope, canExecute: canExecuteScope,
  busy: confirmingScope, confirmationUnknown, receipt: scopeReceipt, failure: scopeFailure } = review;
const scopeAllowsRetry = computed(() => !checkingScope.value && !confirmingScope.value && !confirmationUnknown.value
  && (managed.value === false || (managed.value === true && canExecuteScope.value)));

const canRetry = computed(() => {
  if (loading.value || updating.value || !can('acquisition.run') || task.value?.status !== 'active' || retryWaiting.value) return false;
  const run = latestRun.value;
  if (!run || (run.historicalUnverified && !run.intentId)) return false;
  return (
    !runs.value.some((entry) => isDispatchPending(entry.dispatchState) || isRunInProgress(entry.status)) &&
    ['FAILED', 'PARTIAL', 'CANCELLED'].includes(run.status) &&
    Boolean(run.planId)
  );
});

function taskStatusBadgeClass(status?: string): string {
  if (status === 'active') return statusClass('success');
  if (status === 'paused') return statusClass('warning');
  return statusClass('neutral');
}

function runStatusLabel(status?: string): string {
  if (status == null) return '—';
  return glossaryStatus('run', status, preferences.app.locale)?.label ??
    $t(status === 'QUEUED' ? 'gainosBuyerJourney.sourcing.queued' : 'gainosBuyerJourney.sourcing.unknownStatus');
}

function runBadgeClass(status?: string): string {
  return statusClass(
    glossaryStatus('run', status, preferences.app.locale)?.tone ?? 'neutral',
  );
}

function triggerLabel(trigger?: string): string {
  const key = `gainos.tasks.trigger.${trigger ?? 'manual'}` as Parameters<typeof $t>[0];
  const translated = $t(key);
  return translated === key ? (trigger ?? '—') : translated;
}

let loadSequence = 0;
async function load(): Promise<void> {
  const id = taskId.value;
  if (!id) return;
  const sequence = ++loadSequence;
  const identity = dispatch.identityVersion.value;
  const isCurrent = () => taskId.value === id && sequence === loadSequence && identity === dispatch.identityVersion.value;
  loading.value = true;
  error.value = null;
  try {
    const [detail, icpList] = await Promise.all([
      gainosApi.getTask(id),
      gainosApi.icps().catch(() => [] as Icp[]),
    ]);
    if (!isCurrent()) return;
    icps.value = Array.isArray(icpList) ? icpList : [];
    task.value = detail && typeof detail === 'object' && 'id' in detail ? detail : null;
    if (!task.value) {
      error.value = {
        title: $t('gainos.tasks.notFoundTitle'),
        next: $t('gainos.tasks.notFoundNext'),
      };
    }
  } catch (err) {
    if (!isCurrent()) return;
    error.value = failureText(err);
    task.value = null;
  } finally {
    if (isCurrent()) loading.value = false;
  }
}

function startRename(): void {
  if (!task.value) return;
  nameDraft.value = task.value.name;
  nameError.value = '';
  editingName.value = true;
}

function cancelRename(): void {
  editingName.value = false;
  nameError.value = '';
}

async function saveRename(): Promise<void> {
  if (!task.value || updating.value) return;
  const trimmed = nameDraft.value.trim();
  if (!trimmed) {
    nameError.value = $t('gainosB4.tasks.renameRequired');
    return;
  }
  if (trimmed === task.value.name) {
    editingName.value = false;
    return;
  }
  updating.value = true;
  const current = task.value;
  const identity = dispatch.identityVersion.value;
  const isCurrent = () => taskId.value === current.id && identity === dispatch.identityVersion.value;
  nameError.value = '';
  notice.value = null;
  try {
    const updated = await gainosApi.updateTask(current.id, { name: trimmed });
    if (!isCurrent()) return;
    task.value = updated && typeof updated === 'object' && 'id' in updated ? updated : { ...current, name: trimmed };
    editingName.value = false;
    notice.value = $t('gainosB4.tasks.renameDone');
    feedback.message.success($t('gainosB4.tasks.renameDone'));
  } catch (err) {
    if (!isCurrent()) return;
    const fail = failureText(err);
    nameError.value = fail.title;
    feedback.message.error(fail.title);
  } finally {
    if (isCurrent()) updating.value = false;
  }
}

async function togglePause(): Promise<void> {
  if (!task.value || isArchived.value || updating.value) return;
  const nextStatus: 'active' | 'paused' = isPaused.value ? 'active' : 'paused';
  const current = task.value;
  const identity = dispatch.identityVersion.value;
  const isCurrent = () => taskId.value === current.id && identity === dispatch.identityVersion.value;
  updating.value = true;
  notice.value = null;
  try {
    const updated = await gainosApi.updateTask(current.id, { status: nextStatus });
    if (!isCurrent()) return;
    task.value = updated && typeof updated === 'object' && 'id' in updated ? updated : { ...current, status: nextStatus };
    if (nextStatus === 'paused') retryDialog.value = false;
    const msg = nextStatus === 'paused' ? $t('gainosB4.tasks.pausedDone') : $t('gainosB4.tasks.resumedDone');
    notice.value = msg;
    feedback.message.success(msg);
  } catch (err) {
    if (isCurrent()) feedback.message.error(failureText(err).title);
  } finally {
    if (isCurrent()) updating.value = false;
  }
}

function confirmArchive(): void {
  if (!task.value || isArchived.value || updating.value) return;
  const targetId = task.value.id;
  const identity = dispatch.identityVersion.value;
  const isCurrent = () => taskId.value === targetId && identity === dispatch.identityVersion.value;
  feedback.confirm({
    title: $t('gainosB4.tasks.archiveConfirmTitle'),
    content: $t('gainosB4.tasks.archiveConfirmContent'),
    okText: $t('gainosB4.tasks.archiveConfirmOk'),
    cancelText: $t('gainos.common.cancel'),
    okType: 'danger',
    onOk: async () => {
      if (!isCurrent() || updating.value) return;
      updating.value = true;
      notice.value = null;
      try {
        const updated = await gainosApi.updateTask(targetId, { status: 'archived' });
        if (!isCurrent()) return;
        task.value =
          updated && typeof updated === 'object' && 'id' in updated
            ? updated
            : task.value
              ? { ...task.value, status: 'archived' }
              : null;
        editingName.value = false;
        notice.value = $t('gainosB4.tasks.archivedDone');
        feedback.message.success($t('gainosB4.tasks.archivedDone'));
      } catch (err) {
        if (isCurrent()) feedback.message.error(failureText(err).title);
      } finally {
        if (isCurrent()) updating.value = false;
      }
    },
  });
}

const moreTargets = computed(() => moreRun.value && moreEstimate.value
  ? continuationTargets(moreRun.value.status, moreEstimate.value.sourceTarget) : []);
let estimateSequence = 0;
let moreActionId = '';

function canRequestMore(run: TaskRunView): boolean {
  const current = runs.value.find(item => item.id === run.id);
  return Boolean(!loading.value && task.value?.status === 'active' && can('acquisition.run') && run.runId && run.planId && run.ownRun
    && current?.ownRun && current.runId === run.runId && current.planId === run.planId && current.status === run.status
    && current.deliveryTarget === run.deliveryTarget
    && ['DONE', 'PARTIAL'].includes(run.status) && !(run.status === 'DONE' && run.deliveryTarget === 'all')
    && !runs.value.some(item => item.planId === run.planId && (isDispatchPending(item.dispatchState)
      || isRunInProgress(item.status) || (item.attempt ?? 1) > (run.attempt ?? 1))));
}

function continuationError(error: unknown) {
  const failure = planActionError(error, 'launch');
  switch (failure.code) {
    case 'DISCOVERY_MORE_TARGET_NOT_GREATER':
    case 'DISCOVERY_MORE_SOURCE_TARGET_UNKNOWN':
    case 'CONTACT_RESUME_SCOPE_INVALID':
      return { ...failure, title: $t('gainosBuyerJourney.sourcing.moreResumeUnavailable') };
    case 'DISCOVERY_RESULT_VERSION_CHANGED':
    case 'DISCOVERY_MORE_SOURCE_BINDING_INVALID':
    case 'DISCOVERY_MORE_RESUME_BINDING_CONFLICT':
      return { ...failure, title: $t('gainosBuyerJourney.sourcing.moreChanged') };
    case 'DISCOVERY_EXECUTION_IN_PROGRESS':
      return { ...failure, title: $t('gainosBuyerJourney.sourcing.progressBlocked') };
    default:
      return failure;
  }
}

async function loadMoreEstimate(target?: DiscoveryDeliveryTarget): Promise<void> {
  const run = moreRun.value;
  const id = taskId.value;
  if (!run?.runId || !canRequestMore(run) || moreSubmitting.value) return;
  const seq = ++estimateSequence;
  const current = () => seq === estimateSequence && moreRun.value?.id === run.id && taskId.value === id;
  moreEstimate.value = null;
  moreLoading.value = true;
  moreError.value = null;
  try {
    const estimate = await gainosApi.discoveryRunEstimate(id, run.id, target);
    if (!current()) return;
    if (estimate.sourceRunId !== run.runId || (run.deliveryTarget !== undefined && estimate.sourceTarget !== run.deliveryTarget)
        || (target !== undefined && estimate.target !== target)
        || !continuationTargets(run.status, estimate.sourceTarget).includes(estimate.target)) {
      moreError.value = { title: $t('gainosBuyerJourney.sourcing.moreResumeUnavailable'), why: undefined, next: undefined };
      return;
    }
    moreEstimate.value = estimate;
    moreTarget.value = estimate.target;
    moreActionId = newAttemptId();
  } catch (err) {
    if (current()) moreError.value = continuationError(err);
  } finally {
    if (current()) moreLoading.value = false;
  }
}

function openMore(run: TaskRunView): void {
  if (!canRequestMore(run) || moreSubmitting.value) return;
  moreRun.value = run;
  moreEstimate.value = null;
  moreDialog.value = true;
  void loadMoreEstimate();
}

async function submitMore(): Promise<void> {
  const run = moreRun.value;
  const id = taskId.value;
  const estimate = moreEstimate.value;
  if (!run?.runId || !estimate || moreLoading.value || moreSubmitting.value || moreError.value || !canRequestMore(run)
      || estimate.target !== moreTarget.value || !moreTargets.value.includes(estimate.target)) return;
  const identity = dispatch.identityVersion.value;
  const current = () => taskId.value === id && dispatch.identityVersion.value === identity && moreRun.value?.id === run.id;
  moreSubmitting.value = true;
  try {
    const session = await dispatch.capture(current);
    await session.check(true);
    if (!current() || !session.member() || !canRequestMore(run)) return;
    const result = await gainosApi.requestMoreDiscovery(id, run.id, {
      actionId: moreActionId, resultVersion: estimate.resultVersion,
      deliveryTarget: estimate.target, resumeRunId: run.runId,
    }).catch(async error => {
      if (!current()) throw error;
      const saved = await gainosApi.taskIntent(id, moreActionId).catch(() => undefined);
      if (saved) return saved;
      throw error;
    });
    if (!current()) return;
    if (result.dispatchState === 'REJECTED') {
      moreError.value = dispatchFailure(result);
      await load();
      return;
    }
    moreDialog.value = false;
    moreRun.value = null;
    moreEstimate.value = null;
    notifyChainChanged();
    if (result.runId) {
      await router.push(sourcingRunLocation(result.runId, 'progress'));
    } else {
      notice.value = $t('gainosBuyerJourney.sourcing.moreSubmitted');
      await load();
    }
  } catch (err) {
    if (current()) {
      moreError.value = continuationError(err);
      await load();
    }
  } finally {
    if (dispatch.identityVersion.value === identity && taskId.value === id) moreSubmitting.value = false;
  }
}

function closeMore(): void {
  if (moreSubmitting.value) return;
  ++estimateSequence;
  moreDialog.value = false;
  moreRun.value = null;
  moreEstimate.value = null;
  moreError.value = null;
}

async function retryLatest(): Promise<void> {
  const run = latestRun.value;
  const id = taskId.value;
  if (!run?.planId || retrying.value || !canRetry.value || !scopeAllowsRetry.value) return;
  const reviewed = scopePreview.value;
  const identity = dispatch.identityVersion.value;
  const isCurrent = () => taskId.value === id && dispatch.identityVersion.value === identity && retryDialog.value;
  retrying.value = true;
  notice.value = null;
  retryError.value = null;
  try {
    await load();
    if (!isCurrent()) return;
    if (!canRetry.value || latestRun.value?.id !== run.id || scopePreview.value !== reviewed) {
      retryError.value = { title: $t('gainos.runs.retryUnavailable'), why: undefined, next: undefined };
      return;
    }
    const result = await dispatch.start(id, run.planId, isCurrent, reviewed, task.value?.icpId, { deliveryTarget: retryTarget.value });
    if (!isCurrent()) return;
    if (result.dispatchState === 'REJECTED') {
      retryError.value = dispatchFailure(result);
      await load();
      return;
    }
    retryDialog.value = false;
    notifyChainChanged();
    if (result.runId) {
      await router.push(sourcingRunLocation(result.runId, 'progress'));
      return;
    }
    retryWaiting.value = isDispatchPending(result.dispatchState) || isRunInProgress(result.status) ? result.taskRunId : null;
    notice.value = retryWaiting.value ? $t('gainosBuyerJourney.sourcing.outcomeUnknown') : null;
    await load();
  } catch (err) {
    if (!isCurrent()) return;
    retryError.value = planActionError(err, 'launch');
    if (managed.value) await review.refresh();
  } finally {
    if (taskId.value === id && dispatch.identityVersion.value === identity) retrying.value = false;
  }
}

onMounted(() => {
  void ensureLoaded();
  void load();
});
watch([taskId, dispatch.identityVersion], () => {
  task.value = null;
  icps.value = [];
  notice.value = null;
  retrying.value = false;
  editingName.value = false;
  nameDraft.value = '';
  nameError.value = '';
  updating.value = false;
  moreSubmitting.value = false;
  retryDialog.value = false;
  retryError.value = null;
  retryWaiting.value = null;
  moreDialog.value = false;
  moreRun.value = null;
  moreEstimate.value = null;
  moreError.value = null;
  void load();
}, { flush: 'sync' });

function refreshDispatch(settled: string[] = []) {
  if (retryWaiting.value && settled.includes(retryWaiting.value)) {
    retryWaiting.value = null;
    notice.value = null;
  }
  if (retryError.value?.code === 'executionUnknown') retryError.value = null;
  void load();
  void review.refresh();
}

const runColumns = computed(() => [
  { key: 'attempt', dataIndex: 'attempt', title: $t('gainos.tasks.colAttempt'), width: 90 },
  { key: 'status', dataIndex: 'status', title: $t('gainos.tasks.colRunStatus'), width: 140 },
  { key: 'trigger', dataIndex: 'trigger', title: $t('gainos.tasks.colTrigger'), width: 110 },
  { key: 'startedAt', dataIndex: 'startedAt', title: $t('gainos.tasks.colStarted'), width: 170 },
  { key: 'finishedAt', dataIndex: 'finishedAt', title: $t('gainos.tasks.colFinished'), width: 170 },
  { key: 'actions', dataIndex: 'actions', title: '', width: 190 },
]);
</script>

<template>
  <PageContainer>
    <DispatchStatus v-if="task" :key="task.id + task.status" :task-id="task.id" :plan-id="selectedPlanId" :tasks="[task]"
      @settled="refreshDispatch" @recovered="refreshDispatch()" />
    <PageHeader
      :title="task?.name ?? $t('gainosBuyerJourney.sourcing.taskManagement')"
    >
      <template #actions>
        <Space :size="8" wrap>
          <Button @click="router.push({ name: 'Tasks', query: { tab: 'manage' } })">
            {{ $t('gainos.tasks.backToList') }}
          </Button>
          <RouterLink v-if="task?.icpId" :to="sourcingPlansLocation(task.icpId)" class="td__link">
            {{ $t('gainosBuyerJourney.sourcing.plans') }}
          </RouterLink>
          <Button
            v-if="task && !isArchived && !editingName"
            :disabled="updating"
            data-gs="task-rename-btn"
            @click="startRename"
          >
            {{ $t('gainosB4.tasks.rename') }}
          </Button>
          <Button
            v-if="task && !isArchived"
            :loading="updating"
            data-gs="task-toggle-pause"
            @click="togglePause"
          >
            {{ isPaused ? $t('gainosB4.tasks.resume') : $t('gainosB4.tasks.pause') }}
          </Button>
          <Button
            v-if="task && !isArchived"
            :disabled="updating || runs.some(r => isDispatchPending(r.dispatchState))"
            danger
            data-gs="task-archive-btn"
            @click="confirmArchive"
          >
            {{ $t('gainosB4.tasks.archive') }}
          </Button>
          <Button
            v-if="canRetry"
            type="primary"
            :disabled="retrying"
            :loading="retrying"
            @click="retryTarget = 100; retryDialog = true; retryError = null"
          >
            {{ retrying ? $t('gainos.tasks.retrying') : $t('gainos.tasks.retryLast') }}
          </Button>
        </Space>
      </template>
    </PageHeader>

    <Alert v-if="notice" :message="notice" role="status" show-icon type="success" />
    <Alert
      v-if="task && isArchived"
      :message="$t('gainosB4.tasks.archivedReadonlyHint')"
      data-gs="task-archived-hint"
      show-icon
      type="info"
    />

    <AsyncSection
      :error="error"
      :loading="loading"
      :loading-text="$t('gainos.common.loading')"
      :retry-text="$t('gainos.common.retry')"
      @retry="load"
    >
      <template v-if="task">
        <section v-if="editingName" class="tkd__card" data-gs="task-rename-form">
          <div class="tkd__rename-row">
            <Input
              v-model:value="nameDraft"
              :disabled="updating"
              :maxlength="200"
              :placeholder="$t('gainosB4.tasks.renamePlaceholder')"
              class="flex-1"
              data-gs="task-rename-input"
              @press-enter="saveRename"
            />
            <Button
              :loading="updating"
              data-gs="task-rename-save"
              type="primary"
              @click="saveRename"
            >
              {{ $t('gainosB4.tasks.save') }}
            </Button>
            <Button :disabled="updating" data-gs="task-rename-cancel" @click="cancelRename">
              {{ $t('gainos.common.cancel') }}
            </Button>
          </div>
          <p v-if="nameError" class="tkd__error" role="alert">{{ nameError }}</p>
        </section>

        <section class="tkd__card">
          <dl class="tkd__facts">
            <dt>{{ $t('gainos.tasks.colStatus') }}</dt>
            <dd>
              <span class="gs-badge" :class="taskStatusBadgeClass(task.status)" data-gs="task-status-badge">
                {{ $t(taskStatusLabelKey(task.status)) }}
              </span>
            </dd>
            <dt>{{ $t('gainos.tasks.icp') }}</dt>
            <dd>
              <RouterLink
                v-if="task.icpId"
                class="tkd__link"
                :to="{ name: 'FindBuyers', query: { icp: task.icpId } }"
              >
                {{ taskIcpName }}
              </RouterLink>
              <span v-else>—</span>
            </dd>
            <dt>{{ $t('gainos.tasks.createdAt') }}</dt>
            <dd>{{ formatDateTime(task.createdAt) || '—' }}</dd>
            <dt>{{ $t('gainos.tasks.colLastRun') }}</dt>
            <dd>{{ formatDateTime(task.lastRunAt) || $t('gainos.tasks.never') }}</dd>
            <dt>{{ $t('gainos.tasks.runsCount') }}</dt>
            <dd>{{ task.runCount ?? runs.length }}</dd>
          </dl>
        </section>

        <section class="tkd__card">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h2>{{ $t('gainos.tasks.runHistory') }}</h2>
            <Button data-gs="history-refresh" :loading="loading" @click="load">{{ $t('gainos.common.refresh') }}</Button>
          </div>
          <Table
            v-if="runs.length > 0"
            :columns="runColumns"
            :data-source="runs"
            :pagination="false"
            :scroll="{ x: 760 }"
            row-key="id"
            size="small"
          >
            <template #bodyCell="{ column, record }">
              <template v-if="column.key === 'attempt'">#{{ record.attempt ?? 1 }}</template>
              <template v-else-if="column.key === 'status'">
                <span class="gs-badge" :class="runBadgeClass(record.status)">
                  {{ dispatchLabel(record as TaskRunView, runStatusLabel) }}
                </span>
              </template>
              <template v-else-if="column.key === 'trigger'">{{ triggerLabel(record.trigger) }}</template>
              <template v-else-if="column.key === 'startedAt'">{{ formatDateTime(record.startedAt) || '—' }}</template>
              <template v-else-if="column.key === 'finishedAt'">{{ formatDateTime(record.finishedAt) || '—' }}</template>
              <template v-else-if="column.key === 'actions'">
                <Space :size="8" wrap>
                  <RouterLink
                    v-if="record.runId"
                    class="tkd__link"
                    :to="{ name: 'DiscoveryRun', params: { runId: record.runId } }"
                  >
                    {{ $t('gainos.tasks.viewRun') }}
                  </RouterLink>
                  <Button
                    v-if="canRequestMore(record as TaskRunView)"
                    size="small"
                    data-gs="task-continuation"
                    @click="openMore(record as TaskRunView)"
                  >
                    {{ $t(record.status === 'PARTIAL' ? 'gainosBuyerJourney.sourcing.resumeAction' : 'gainosBuyerJourney.sourcing.moreAction') }}
                  </Button>
                  <span v-if="!record.runId" class="tkd__muted">—</span>
                </Space>
              </template>
            </template>
          </Table>
          <p v-else class="tkd__muted">{{ $t('gainos.tasks.noRunYet') }}</p>
        </section>
      </template>
    </AsyncSection>
    <Modal
      :open="retryDialog"
      :title="$t('gainosBuyerJourney.sourcing.retryTitle')"
      :ok-text="$t('gainosBuyerJourney.sourcing.restart')"
      :cancel-text="$t('gainos.common.cancel')"
      :confirm-loading="retrying"
      :ok-button-props="{ disabled: !scopeAllowsRetry || !canRetry }"
      :closable="!retrying"
      :mask-closable="!retrying"
      :keyboard="!retrying"
      @cancel="!retrying && (retryDialog = false)"
      @ok="retryLatest"
    >
      <p>{{ $t('gainosBuyerJourney.sourcing.retryConfirm') }}</p>
      <DeliveryTarget v-model="retryTarget" :disabled="retrying" />
      <QueryPlanSummary v-if="managed !== false" managed :review="scopePreview" :receipt="scopeReceipt"
        :failure="scopeFailure" :checking="checkingScope" :confirming="confirmingScope" :can-confirm="canConfirmScope && !retrying"
        :confirmation-unknown="confirmationUnknown" @confirm="review.confirm" @refresh="review.refresh(true)" />
      <ErrorNotice v-if="retryError" v-bind="retryError" />
    </Modal>
    <Modal
      :open="moreDialog"
      :title="$t(moreRun?.status === 'PARTIAL' ? 'gainosBuyerJourney.sourcing.resumeTitle' : 'gainosBuyerJourney.sourcing.moreTitle')"
      :ok-text="$t(moreRun?.status === 'PARTIAL' ? 'gainosBuyerJourney.sourcing.resumeConfirm' : 'gainosBuyerJourney.sourcing.moreConfirm')"
      :cancel-text="$t('gainos.common.cancel')"
      :confirm-loading="moreSubmitting"
      :ok-button-props="{ disabled: moreLoading || !moreEstimate || Boolean(moreError) || !moreRun || !canRequestMore(moreRun) }"
      :closable="!moreSubmitting"
      :mask-closable="!moreSubmitting"
      :keyboard="!moreSubmitting"
      @cancel="closeMore"
      @ok="submitMore"
    >
      <p>{{ $t(moreRun?.status === 'PARTIAL' ? 'gainosBuyerJourney.sourcing.resumeDescription' : 'gainosBuyerJourney.sourcing.moreDescription') }}</p>
      <DeliveryTarget v-if="moreEstimate" :model-value="moreTarget" :targets="moreTargets"
        :disabled="moreLoading || moreSubmitting || Boolean(moreError)" @update:model-value="loadMoreEstimate" />
      <p v-if="moreLoading" class="tkd__muted">{{ $t('gainosBuyerJourney.sourcing.moreLoading') }}</p>
      <dl v-if="moreEstimate" class="tkd__facts">
        <dt>{{ $t('gainosBuyerJourney.sourcing.originalTarget') }}</dt>
        <dd>{{ moreEstimate.sourceTarget === 'all' ? $t('gainosBuyerJourney.sourcing.deliveryTargetAll') : moreEstimate.sourceTarget }}</dd>
        <dt>{{ $t('gainosBuyerJourney.sourcing.estimateCost') }}</dt>
        <dd>{{ moreEstimate.estimatedCostCents === null ? $t('gainosBuyerJourney.sourcing.unknownCoverage') : `${moreEstimate.estimatedCostCents}¢` }}</dd>
        <dt>{{ $t('gainosBuyerJourney.sourcing.estimateDuration') }}</dt>
        <dd>{{ moreEstimate.estimatedDurationSeconds ? `${moreEstimate.estimatedDurationSeconds.lower}–${moreEstimate.estimatedDurationSeconds.upper}s` : $t('gainosBuyerJourney.sourcing.unknownCoverage') }}</dd>
        <dt>{{ $t('gainosBuyerJourney.sourcing.estimateSource') }}</dt>
        <dd>{{ $t(`gainosBuyerJourney.sourcing.estimateSources.${moreEstimate.source}`) }}</dd>
      </dl>
      <p v-if="moreEstimate" class="tkd__muted">{{ $t('gainosBuyerJourney.sourcing.estimateNote') }}</p>
      <ErrorNotice v-if="moreError" v-bind="moreError" />
      <Button v-if="moreError" :disabled="moreSubmitting" @click="closeMore(); load()">
        {{ $t('gainosBuyerJourney.sourcing.refreshHistory') }}
      </Button>
    </Modal>
  </PageContainer>
</template>

<style scoped>
.tkd__card {
  border: 1px solid var(--gs-border);
  border-radius: 14px;
  background: var(--gs-surface);
  padding: 16px 18px;
  display: grid;
  gap: 12px;
}
.tkd__card h2 {
  margin: 0;
  font-size: 14.5px;
  font-weight: 650;
  color: var(--gs-fg);
}
.tkd__rename-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.tkd__error {
  margin: 0;
  font-size: 12.5px;
  color: var(--gs-danger-fg);
}
.tkd__facts {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 8px 16px;
  margin: 0;
  font-size: 13px;
}
.tkd__facts dt {
  color: var(--gs-fg-muted);
}
.tkd__facts dd {
  margin: 0;
  color: var(--gs-fg-2);
}
.tkd__link {
  color: var(--gs-accent-fg);
  font-weight: 600;
  text-decoration: none;
}
.tkd__link:hover {
  text-decoration: underline;
}
.tkd__muted {
  color: var(--gs-fg-subtle);
  font-size: 12.5px;
  margin: 0;
}
.tkd__field {
  display: grid;
  gap: 6px;
  margin: 10px 0;
  color: var(--gs-fg-muted);
  font-size: 13px;
}
.tkd__assumptions {
  margin: 10px 0 0;
  padding-left: 18px;
  color: var(--gs-fg-subtle);
  font-size: 12.5px;
}
</style>
