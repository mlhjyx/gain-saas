<script setup lang="ts">
import { marketLabel, stoppedStateKey } from './presentation';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useSessionStore } from '@/stores/session';
import { dispatchOutcome, type PendingRun, type DispatchHandle } from '@/api/domains/sourcing';
import { createUuidV4, isUnknownOutcomeError } from '@/utils/id';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Loader2,
  Play,
  RefreshCw,
  SearchCheck,
  ShieldCheck,
  Sparkles,
} from '@lucide/vue';
import { CheckboxIndicator, CheckboxRoot } from 'reka-ui';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  DISCOVERY_DELIVERY_TARGETS,
  sourcingApi,
  type ConfirmationPreview,
  type DiscoveryDeliveryTarget,
  type DispatchResult,
  type SourcingTask,
} from '@/api/domains/sourcing';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { toast, UiBadge, UiButton, UiDialog, UiSelect, type SelectOption } from '@/components/ui';
import { ROUTES } from '@/router/navigation';
import { useBgTasksStore } from '@/stores/bgTasks';

const open = defineModel<boolean>('open', { default: false });

const props = defineProps<{
  task: SourcingTask | null;
  icpId: string | null;
}>();

const emit = defineEmits<{
  started: [result: DispatchResult];
}>();

const write = useWriteIntent();
const { t, locale } = useI18n();
const queryClient = useQueryClient();
const bgTasksStore = useBgTasksStore();

const effectiveIcpId = computed(() => props.task?.icpId ?? props.icpId ?? null);

// ── 查询计划列表 ──
const plansQuery = useQuery({
  queryKey: computed(() => queryKeys.sourcing.queryPlans(effectiveIcpId.value ?? 'none')),
  queryFn: ({ signal }) => sourcingApi.listQueryPlans(effectiveIcpId.value!, signal),
  enabled: computed(() => open.value && Boolean(effectiveIcpId.value)),
  staleTime: 15_000,
});

const plans = computed(() => plansQuery.data.value ?? []);
const selectedPlanId = ref<string>('');
const deliveryTarget = ref<DiscoveryDeliveryTarget>(200);
const scopeConfirmedChecked = ref(false);

// ── 同一用户意图粒度 UUID 幂等键（遇超时/断网/RESULT_UNKNOWN 严禁自动换新键！） ──
const confirmationAttemptId = ref<string>(createUuidV4());
const runIdempotencyKey = ref<string>(createUuidV4());
const lockedConfirmationId = ref<string | null>(null);

type DialogPhase = 'idle' | 'confirming' | 'starting' | 'result_unknown';
const phase = ref<DialogPhase>('idle');
const unknownErrorMessage = ref<string | null>(null);
const intentCheckStatus = ref<'idle' | 'checking' | 'resolved_running' | 'resolved_missing' | 'still_pending' | 'error'>('idle');
const lastCheckedIntent = ref<DispatchResult | null>(null);
const generatingPlan = ref(false);

const session = useSessionStore();
const generation = session.sessionGeneration;
const pendingRuns = session.sessionResource('pending-runs', () => new Map<string, PendingRun>());
const slot = computed(() => props.task?.id + ':' + selectedPlanId.value);
const resumable = ref<DispatchHandle | null>(null);
const checkedSlot = ref('');
let checkId = 0;
function restoreIntent(intent: PendingRun) {
  phase.value = 'result_unknown';
  runIdempotencyKey.value = intent.key;
  lockedConfirmationId.value = intent.confirmationId ?? null;
  if (intent.confirmationAttemptId) confirmationAttemptId.value = intent.confirmationAttemptId;
  if (intent.target) deliveryTarget.value = intent.target;
}

watch([open, () => props.task], ([visible, task]) => {
  if (!visible || !task) return;
  selectedPlanId.value = task.pendingIntent?.planId ?? task.selectedPlanId ?? '';
  if (task.pendingIntent && pendingRuns.get(slot.value)?.key !== task.pendingIntent.intentId) {
    pendingRuns.set(slot.value, { key: task.pendingIntent.intentId });
  }
  phase.value = 'idle';
}, { flush: 'sync' });

watch(plans, list => {
  if (open.value && !selectedPlanId.value && list[0]) selectedPlanId.value = list[0].id;
});

watch([open, slot], async ([visible, current]) => {
  const request = ++checkId;
  checkedSlot.value = '';
  scopeConfirmedChecked.value = false;
  unknownErrorMessage.value = null;
  intentCheckStatus.value = 'idle';
  lastCheckedIntent.value = null;
  resumable.value = null;
  lockedConfirmationId.value = null;
  if (!visible || !props.task || !selectedPlanId.value) return;
  phase.value = 'idle';
  const saved = pendingRuns.get(current);
  if (saved) {
    restoreIntent(saved);
    checkedSlot.value = current;
    return;
  }
  try {
    const detail = await sourcingApi.getTask(props.task.id, selectedPlanId.value);
    if (request !== checkId || generation !== session.sessionGeneration) return;
    if (detail.pendingIntent) {
      const intent = { key: detail.pendingIntent.intentId };
      pendingRuns.set(current, intent);
      restoreIntent(intent);
      lastCheckedIntent.value = detail.pendingIntent;
    } else {
      confirmationAttemptId.value = createUuidV4();
      runIdempotencyKey.value = createUuidV4();
    }
    checkedSlot.value = current;
  } catch {
    if (request === checkId) toast.error(t('sourcing.runDialog.unknownCheckFailed'));
  }
});

const dispatchMessage = computed(() => {
  const pending = props.task?.pendingIntent;
  const state = lastCheckedIntent.value?.dispatchState ??
    (pending?.intentId === runIdempotencyKey.value ? pending.dispatchState : null);
  if (state === 'REVIEW') return t('sourcing.runDialog.review');
  if (state === 'VERIFYING') return t('sourcing.runDialog.verifying');
  if (state === 'DISPATCHING') return t('sourcing.runDialog.dispatching');
  return t('sourcing.runDialog.unknownStillPending');
});

function planStatusLabel(status: string) {
  switch (status.toUpperCase()) {
    case 'DRAFT': return t('sourcing.header.profileDraftTag');
    case 'ACTIVE': return t('sourcing.runDialog.planActive');
    case 'READY':
    case 'GENERATED': return t('sourcing.runDialog.planReady');
    case 'APPROVED':
    case 'CONFIRMED': return t('sourcing.runDialog.planConfirmed');
    case 'ARCHIVED': return t('sourcing.tasks.statusArchived');
    case 'EXPIRED': return t('sourcing.runDialog.planExpired');
    case 'FAILED': return t('sourcing.runDialog.planFailed');
    default: return t('sourcing.runDialog.planPending');
  }
}

function sourceLabel(source: string) {
  switch (source.toLowerCase()) {
    case 'web':
    case 'web_search':
    case 'search': return t('sourcing.runDialog.searchSource');
    case 'maps':
    case 'map': return t('sourcing.runDialog.mapsSource');
    case 'trade_data': return t('sourcing.runDialog.tradeSource');
    default: return source;
  }
}

const planOptions = computed<SelectOption[]>(() =>
  plans.value.map((plan) => ({
    value: plan.id,
    label: t('sourcing.runDialog.planItemLabel', {
      version: plan.version,
      count: Array.isArray(plan.queries) ? plan.queries.length : 0,
      status: planStatusLabel(plan.status),
    }),
  })),
);

// ── 4 字段 + seenScopeDigest 范围确认预览 ──
const previewQuery = useQuery<ConfirmationPreview>({
  queryKey: computed(() => queryKeys.sourcing.confirmationPreview(selectedPlanId.value || 'none')),
  queryFn: ({ signal }) => sourcingApi.previewQueryPlanConfirmation(selectedPlanId.value, signal),
  enabled: computed(() => open.value && Boolean(selectedPlanId.value)),
  staleTime: 0,
});

const preview = computed(() => previewQuery.data.value ?? null);

const hasAvailabilityWarnings = computed(() => {
  const cur = preview.value?.currentConfirmation;
  if (!cur) return false;
  return Boolean(
    (cur.sourceDegradations && cur.sourceDegradations.length > 0) ||
      (cur.missingMarkets && cur.missingMarkets.length > 0) ||
      (cur.missingSources && cur.missingSources.length > 0) ||
      (cur.availability && cur.availability !== 'READY'),
  );
});

const canSubmitLaunch = computed(() => {
  if (!props.task || !selectedPlanId.value || !preview.value) return false;
  if (previewQuery.isFetching.value || previewQuery.isError.value || phase.value === 'confirming' || phase.value === 'starting') return false;
  if (phase.value === 'result_unknown') return false;
  return checkedSlot.value === slot.value && preview.value.planId === selectedPlanId.value && preview.value.canConfirm && scopeConfirmedChecked.value;
});

function formatUsdCents(cents: number | null | undefined): string {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) {
    return t('sourcing.runDialog.scopeNotEstimated');
  }
  return `$${(cents / 100).toFixed(2)}`;
}

function formatDigest(digest: string): string {
  if (digest.length <= 18) return digest;
  return `${digest.slice(0, 10)}…${digest.slice(-6)}`;
}

function formatDeliveryTarget(target: DiscoveryDeliveryTarget): string {
  return target === 'all'
    ? t('sourcing.tasks.runTargetAll')
    : t('sourcing.tasks.runTargetCount', { count: target });
}

// ── 240s 长耗时：生成新查询计划（接入 useBgTasksStore 顶栏胶囊） ──
async function handleGenerateQueryPlan() {
  if (!effectiveIcpId.value || generatingPlan.value) return;
  generatingPlan.value = true;
  const bgTaskId = `sourcing-query-plan-${effectiveIcpId.value}`;
  const controller = new AbortController();
  bgTasksStore.registerTask(
    {
      id: bgTaskId,
      kind: 'long-request',
      title: t('sourcing.runDialog.generatePlanBgTitle'),
      stageLabel: t('sourcing.runDialog.generatePlanBgStage'),
      progress: null,
      resultRoute: ROUTES.SOURCING_TASKS,
    },
    controller,
  );
  try {
    const created = await write(`plan:${effectiveIcpId.value}`, effectiveIcpId.value,
      (id, key) => sourcingApi.createQueryPlan(id, key, controller.signal));
    bgTasksStore.updateTask(bgTaskId, {
      status: 'succeeded',
      progress: 100,
      stageLabel: t('sourcing.runDialog.generatePlanSuccess'),
    });
    toast.success(t('sourcing.runDialog.generatePlanSuccess'));
    await queryClient.invalidateQueries({
      queryKey: queryKeys.sourcing.queryPlans(effectiveIcpId.value),
    });
    selectedPlanId.value = created.id;
  } catch (err) {
    if (err instanceof ApiError && err.isAborted) {
      bgTasksStore.updateTask(bgTaskId, { status: 'aborted' });
      return;
    }
    const msg = (err instanceof ApiError && err.userCopy?.title) || t('sourcing.runDialog.generatePlanFailed');
    bgTasksStore.updateTask(bgTaskId, { status: 'failed', errorMessage: msg });
    toast.error(msg);
  } finally {
    generatingPlan.value = false;
  }
}

// ── 核心受控寻源确认与 202 幂等启动（严格保留同一 runIdempotencyKey） ──
async function executeConfirmAndStart() {
  if (!props.task || !selectedPlanId.value || !preview.value) return;
  const currentPreview = preview.value;
  if (currentPreview.planId !== selectedPlanId.value || previewQuery.isFetching.value || previewQuery.isError.value) return;
  const current = slot.value;
  const taskId = props.task.id;
  const saved = pendingRuns.get(current);
  if (!canSubmitLaunch.value && !(intentCheckStatus.value === 'resolved_missing' &&
      saved?.digest === currentPreview.seenScopeDigest && saved?.confirmationAttemptId && phase.value === 'result_unknown')) return;
  const intent: PendingRun = saved ?? { key: runIdempotencyKey.value,
    target: deliveryTarget.value, confirmationAttemptId: confirmationAttemptId.value,
    digest: currentPreview.seenScopeDigest };
  pendingRuns.set(current, intent);

  try {
    let confirmationId = lockedConfirmationId.value;

    // Step 1: 若本轮尚未持有已确认凭据，先调用严格 4 字段 + seenScopeDigest 确认接口
    if (!confirmationId) {
      if (
        currentPreview.currentConfirmation?.state === 'VALID' &&
        currentPreview.currentConfirmation.confirmationId &&
        currentPreview.canExecute
      ) {
        confirmationId = currentPreview.currentConfirmation.confirmationId;
      } else {
        phase.value = 'confirming';
        const action =
          currentPreview.currentConfirmation?.state === 'STALE' ? 'reconfirm' : 'confirm';
        const receipt = await sourcingApi.confirmQueryPlanScope(currentPreview.planId, {
          action,
          expectedVersion: currentPreview.planVersion,
          seenScopeDigest: currentPreview.seenScopeDigest,
          confirmationAttemptId: confirmationAttemptId.value,
        });
        confirmationId = receipt.confirmationId;
      }
      intent.confirmationId = confirmationId;
      if (generation !== session.sessionGeneration || current !== slot.value || !open.value) return;
      lockedConfirmationId.value = confirmationId;
    }

    // Step 2: 携带同一用户意图 UUID runIdempotencyKey 调用 202 幂等运行触发
    phase.value = 'starting';
    const result = await sourcingApi.startTaskRun(taskId, {
      planId: currentPreview.planId,
      idempotencyKey: intent.key,
      ...(confirmationId ? { confirmationId } : {}),
      deliveryTarget: intent.target,
    });

    if (generation !== session.sessionGeneration || current !== slot.value) return;
    if (dispatchOutcome(result) !== 'pending') pendingRuns.delete(current);
    if (dispatchOutcome(result) === 'failed') {
      toast.error(t('sourcing.runDialog.stopped', { state: t(stoppedStateKey(result.dispatchState ?? result.status)) }));
      open.value = false;
      return;
    }
    if (dispatchOutcome(result) === 'pending') {
      // 服务端返回未决派发态：保留原幂等键进入核查态，严禁换新键
      phase.value = 'result_unknown';
      lastCheckedIntent.value = result;
      intentCheckStatus.value = 'still_pending';
      void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
      return;
    }

    toast.success(
      result.replayed ? t('sourcing.runDialog.startReplayed') : t('sourcing.runDialog.startSuccess'),
    );
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
    emit('started', result);
    open.value = false;
  } catch (err) {
    if (generation !== session.sessionGeneration || current !== slot.value) return;
    if (!isUnknownOutcomeError(err)) pendingRuns.delete(current);
    if (isUnknownOutcomeError(err)) {
      // 红线 4 & 7：超时 / 断网 / RESULT_UNKNOWN 严禁换新 key 自动重试，立即进入原键核查态
      phase.value = 'result_unknown';
      unknownErrorMessage.value = err instanceof ApiError ? err.userCopy?.title ?? null : null;
      intentCheckStatus.value = 'idle';
      return;
    }
    phase.value = 'idle';
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.runDialog.startFailed'));
    void previewQuery.refetch();
  }
}

// ── 核查投递状态（调用 getTaskDispatchIntent，全程沿用同一个 runIdempotencyKey） ──
async function handleCheckDispatchIntent(resume = false, retryMore = false) {
  if (!props.task || phase.value !== 'result_unknown' || intentCheckStatus.value === 'checking') return;
  const current = slot.value;
  const saved = pendingRuns.get(current);
  if (!saved) return;
  const taskId = props.task.id;
  const handle = resumable.value;
  resumable.value = null;
  intentCheckStatus.value = 'checking';
  try {
    let result: DispatchResult | null;
    if (retryMore && saved.more) {
      result = await sourcingApi.requestMoreDiscovery(taskId, saved.more.run, saved.more.input);
    } else if (resume && handle?.canResume) {
      const attempt = saved.resume ??= { operationKey: createUuidV4(), expectedVersion: handle.dispatchVersion };
      try {
        result = await sourcingApi.resumeTaskRun(taskId, handle.taskRunId, attempt);
      } catch (error) {
        if (saved.resume === attempt && !isUnknownOutcomeError(error)) delete saved.resume;
        throw error;
      }
    } else {
      result = await sourcingApi.getTaskDispatchIntent(taskId, saved.key);
    }
    if (current !== slot.value || generation !== session.sessionGeneration) return;
    lastCheckedIntent.value = result;
    if (!result) {
      intentCheckStatus.value = 'resolved_missing';
      return;
    }
    const outcome = dispatchOutcome(result);
    if (outcome === 'pending') {
      intentCheckStatus.value = 'still_pending';
      if (result.dispatchState === 'REVIEW') {
        const fresh = await sourcingApi.getTaskRun(taskId, result.taskRunId);
        if (fresh.canResume && current === slot.value) resumable.value = fresh;
      }
      return;
    }
    pendingRuns.delete(current);
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
    if (outcome === 'started') {
      intentCheckStatus.value = 'resolved_running';
      toast.success(t('sourcing.runDialog.unknownResolvedRunning'));
      emit('started', result);
    } else toast.error(t('sourcing.runDialog.stopped', { state: t(stoppedStateKey(result.dispatchState ?? result.status)) }));
    open.value = false;
  } catch {
    intentCheckStatus.value = 'error';
    toast.error(t('sourcing.runDialog.unknownCheckFailed'));
  }
}
</script>

<template>
  <UiDialog
    v-model:open="open"
    :title="t('sourcing.runDialog.title')"
    :description="t('sourcing.runDialog.desc')"
    data-gs="sourcing-run-confirm-dialog"
  >
    <div class="space-y-5">
      <!-- 任务与幂等键锚点条 -->
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-4 text-sm">
        <div class="min-w-0">
          <span class="text-ink-muted">{{ t('sourcing.runDialog.taskLabel') }}：</span>
          <strong class="font-display text-base font-semibold text-ink-primary [overflow-wrap:anywhere]">{{ task?.name ?? '—' }}</strong>
        </div>
        <span
          class="font-mono text-[11px] text-ink-muted"
          data-gs="sourcing-run-idempotency-key"
        >
          {{ t('sourcing.runDialog.idempotencyBadge', { key: formatDigest(runIdempotencyKey) }) }}
        </span>
      </div>

      <!-- RESULT_UNKNOWN / 超时断网 投递核查保护面板（严禁换新键重试！） -->
      <section
        v-if="phase === 'result_unknown'"
        class="gs-panel-brass space-y-3.5 p-4"
        role="alert"
        data-gs="sourcing-run-unknown-panel"
      >
        <div class="flex items-start gap-2.5">
          <AlertTriangle class="mt-0.5 size-4 shrink-0 text-brass-accent" aria-hidden="true" />
          <div class="min-w-0 flex-1 space-y-1">
            <h3 class="font-display text-base font-semibold text-brass-ink">
              {{ t('sourcing.runDialog.unknownTitle') }}
            </h3>
            <p class="text-xs leading-relaxed text-brass-ink">
              {{ t('sourcing.runDialog.unknownDesc') }}
            </p>
            <p v-if="unknownErrorMessage" class="break-words text-xs text-brass-ink">
              {{ unknownErrorMessage }}
            </p>
          </div>
        </div>

        <!-- 核查结果反馈 -->
        <div
          v-if="intentCheckStatus === 'resolved_running'"
          class="gs-panel-pine flex items-center gap-2 px-3 py-2 text-xs font-medium"
          data-gs="sourcing-run-intent-resolved"
        >
          <CheckCircle2 class="size-4 shrink-0 text-pine-accent" aria-hidden="true" />
          <span>{{ t('sourcing.runDialog.unknownResolvedRunning') }}</span>
        </div>
        <div
          v-else-if="intentCheckStatus === 'resolved_missing'"
          class="rounded-sm border border-border-default bg-surface px-3 py-2 text-xs text-ink-primary"
          data-gs="sourcing-run-intent-missing"
        >
          {{ t('sourcing.runDialog.unknownResolvedMissing') }}
        </div>
        <div
          v-else-if="intentCheckStatus === 'still_pending' || (intentCheckStatus === 'idle' && (lastCheckedIntent?.dispatchState || task?.pendingIntent?.intentId === runIdempotencyKey))"
          class="border-t border-brass-border pt-3 text-sm font-semibold text-brass-ink"
          data-gs="sourcing-run-intent-pending"
        >
          {{ dispatchMessage }}
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <UiButton
            variant="primary"
            size="xs"
            :loading="intentCheckStatus === 'checking'"
            data-gs="sourcing-run-check-intent-btn"
            @click="handleCheckDispatchIntent()"
          >
            <SearchCheck class="size-3.5" />
            {{
              intentCheckStatus === 'checking'
                ? t('sourcing.runDialog.unknownChecking')
                : t('sourcing.runDialog.unknownCheckBtn')
            }}
          </UiButton>

          <UiButton v-if="resumable?.canResume" variant="outline" size="xs" @click="handleCheckDispatchIntent(true)">
            {{ t('sourcing.runDialog.resume') }}
          </UiButton>
          <UiButton v-if="intentCheckStatus === 'resolved_missing' && pendingRuns.get(slot)?.more"
            size="xs" @click="handleCheckDispatchIntent(false, true)">
            {{ t('sourcing.runDialog.unknownRetrySameKeyBtn') }}
          </UiButton>
          <!-- 仅当服务端明确返回 null（未收到）时，才允许复用同一原幂等键重试 -->
          <UiButton
            v-if="intentCheckStatus === 'resolved_missing' && pendingRuns.get(slot)?.confirmationAttemptId && pendingRuns.get(slot)?.digest === preview?.seenScopeDigest"
            variant="outline"
            size="xs"
            data-gs="sourcing-run-retry-same-key-btn"
            @click="executeConfirmAndStart"
          >
            <Play class="size-3.5" />
            {{ t('sourcing.runDialog.unknownRetrySameKeyBtn') }}
          </UiButton>
        </div>
      </section>

      <!-- 正常范围确认流 -->
      <template v-else>
        <!-- Step 1: 选择或生成查询计划 -->
        <div class="space-y-2">
          <label class="block text-xs font-medium text-ink-secondary">
            {{ t('sourcing.runDialog.planLabel') }}
          </label>

          <div
            v-if="plansQuery.isPending.value"
            class="h-9 w-full animate-pulse rounded-sm bg-surface-subtle"
          />

          <div
            v-else-if="plans.length === 0"
            class="rounded-md border border-border-default bg-tray-warm/65 p-4 space-y-2.5"
            data-gs="sourcing-run-no-plan"
          >
            <p class="font-display text-sm font-semibold text-ink-primary">
              {{ t('sourcing.runDialog.planEmptyTitle') }}
            </p>
            <p class="text-xs leading-relaxed text-ink-secondary">
              {{ t('sourcing.runDialog.planEmptyDesc') }}
            </p>
            <UiButton
              variant="primary"
              size="xs"
              :loading="generatingPlan"
              data-gs="sourcing-run-generate-plan-btn"
              @click="handleGenerateQueryPlan"
            >
              <Sparkles class="size-3.5" />
              {{
                generatingPlan
                  ? t('sourcing.runDialog.generatingPlan')
                  : t('sourcing.runDialog.generatePlanBtn')
              }}
            </UiButton>
          </div>

          <UiSelect
            v-else
            v-model="selectedPlanId" :disabled="phase !== 'idle'"
            :options="planOptions"
            :placeholder="t('sourcing.runDialog.planPlaceholder')"
            class="h-9 w-full"
            data-gs="sourcing-run-plan-select"
          />
        </div>

        <!-- Step 2: 4 字段 + seenScopeDigest 范围预览卡 -->
        <div v-if="selectedPlanId" class="space-y-3">
          <div
            v-if="previewQuery.isPending.value"
            class="flex items-center gap-2 rounded-md border border-border-subtle bg-shell px-4 py-5 text-xs text-ink-muted"
            data-gs="sourcing-run-preview-loading"
          >
            <Loader2 class="size-4 animate-spin text-brand-vivid" aria-hidden="true" />
            <span>{{ t('sourcing.runDialog.previewLoading') }}</span>
          </div>

          <div
            v-else-if="previewQuery.isError.value"
            class="gs-panel-cinnabar flex items-center justify-between gap-3 px-4 py-3"
          >
            <span class="text-xs font-medium">{{ t('sourcing.runDialog.previewError') }}</span>
            <UiButton variant="outline" size="xs" @click="previewQuery.refetch()">
              <RefreshCw class="size-3.5" />
              {{ t('sourcing.runDialog.previewRetry') }}
            </UiButton>
          </div>

          <div
            v-else-if="preview"
            class="space-y-4 border-t border-border-subtle pt-4"
            data-gs="sourcing-run-scope-preview"
          >
            <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-2.5">
              <div class="flex items-center gap-2">
                <ShieldCheck class="size-4 text-pine-accent" aria-hidden="true" />
                <h3 class="font-display text-sm font-semibold text-ink-primary">
                  {{ t('sourcing.runDialog.scopeTitle') }}
                </h3>
              </div>
              <div class="flex items-center gap-2">
                <UiBadge tone="neutral">
                  {{ t('sourcing.runDialog.scopeVersion', { version: preview.planVersion }) }}
                </UiBadge>
                <span
                  class="gs-evidence-tag"
                  :title="preview.seenScopeDigest"
                  data-gs="sourcing-run-scope-digest"
                >
                  {{ t('sourcing.runDialog.scopeDigestLabel') }}: {{ formatDigest(preview.seenScopeDigest) }}
                </span>
              </div>
            </div>

            <!-- 指标网格 -->
            <dl class="divide-y divide-border-subtle text-sm">
              <div class="flex items-baseline justify-between gap-3 py-2.5">
                <dt class="text-sm text-ink-secondary">{{ t('sourcing.runDialog.scopeQueryCount') }}</dt>
                <dd class="gs-tabular mt-0.5 font-semibold text-ink-primary">
                  {{ preview.summary.queryCount }}
                </dd>
              </div>
              <div class="flex items-baseline justify-between gap-3 py-2.5">
                <dt class="text-sm text-ink-secondary">{{ t('sourcing.runDialog.scopeRuleCount') }}</dt>
                <dd class="gs-tabular mt-0.5 font-semibold text-ink-primary">
                  {{ preview.summary.ruleCount }}
                </dd>
              </div>
              <div class="flex items-baseline justify-between gap-3 py-2.5">
                <dt class="text-sm text-ink-secondary">{{ t('sourcing.runDialog.scopeEstVolume') }}</dt>
                <dd class="gs-tabular mt-0.5 font-semibold text-ink-primary">
                  {{ preview.summary.estimatedVolume ?? '—' }}
                </dd>
              </div>
              <div class="flex items-baseline justify-between gap-3 py-2.5">
                <dt class="text-sm text-ink-secondary">{{ t('sourcing.runDialog.scopeEstCost') }}</dt>
                <dd class="gs-tabular mt-0.5 font-semibold text-ink-primary">
                  {{ formatUsdCents(preview.summary.estimatedCostCents) }}
                </dd>
              </div>
            </dl>

            <!-- 产品 / 市场 / 数据源芯片 -->
            <div class="space-y-2 text-xs">
              <div v-if="preview.summary.confirmedProducts.length > 0" class="flex flex-wrap items-center gap-1.5">
                <span class="text-ink-muted">{{ t('sourcing.runDialog.scopeProducts') }}：</span>
                <span
                  v-for="prod in preview.summary.confirmedProducts"
                  :key="prod"
                  class="gs-triad-slate"
                >
                  {{ prod }}
                </span>
              </div>
              <div v-if="preview.summary.markets.length > 0" class="flex flex-wrap items-center gap-1.5">
                <span class="text-ink-muted">{{ t('sourcing.runDialog.scopeMarkets') }}：</span>
                <span
                  v-for="mkt in preview.summary.markets"
                  :key="mkt"
                  class="gs-triad-amber"
                >
                  {{ marketLabel(mkt, locale) }}
                </span>
              </div>
              <div v-if="preview.summary.sources.length > 0" class="flex flex-wrap items-center gap-1.5">
                <span class="text-ink-muted">{{ t('sourcing.runDialog.scopeSources') }}：</span>
                <span
                  v-for="src in preview.summary.sources"
                  :key="src"
                  class="gs-badge gs-badge-maritime"
                >
                  {{ sourceLabel(src) }}
                </span>
              </div>
            </div>

            <!-- 降级 / 缺失边界提醒 -->
            <div v-if="hasAvailabilityWarnings" class="gs-panel-brass space-y-1 px-3 py-2.5 text-xs">
              <p class="font-semibold">{{ t('sourcing.runDialog.scopeDegradationTitle') }}</p>
              <p v-if="preview.currentConfirmation?.missingMarkets?.length">
                {{
                  t('sourcing.runDialog.scopeMissingMarkets', {
                    items: preview.currentConfirmation.missingMarkets.map(market => marketLabel(market, locale)).join(', '),
                  })
                }}
              </p>
              <p v-if="preview.currentConfirmation?.missingSources?.length">
                {{
                  t('sourcing.runDialog.scopeMissingSources', {
                    items: preview.currentConfirmation.missingSources.map(sourceLabel).join(', '),
                  })
                }}
              </p>
              <ul
                v-if="preview.currentConfirmation?.sourceDegradations?.length"
                class="list-disc pl-4"
              >
                <li
                  v-for="(note, idx) in preview.currentConfirmation.sourceDegradations"
                  :key="idx"
                >
                  {{ note }}
                </li>
              </ul>
            </div>

            <!-- 交付目标档位 -->
            <div class="space-y-1.5 border-t border-border-subtle pt-3">
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-medium text-ink-primary">
                  {{ t('sourcing.runDialog.deliveryTargetLabel') }}
                </span>
                <span class="text-[11px] text-ink-muted">
                  {{ t('sourcing.runDialog.deliveryTargetHint') }}
                </span>
              </div>
              <div class="flex flex-wrap gap-1.5">
                <button
                  v-for="tier in DISCOVERY_DELIVERY_TARGETS"
                  :key="String(tier)"
                  type="button"
                  class="cursor-pointer rounded-xs border px-2.5 py-1 text-xs font-medium transition-colors duration-150"
                  :class="
                    deliveryTarget === tier
                      ? 'border-brand-border bg-brand-tint text-brand-ink'
                      : 'border-border-default bg-surface text-ink-secondary hover:border-border-strong hover:text-ink-primary'
                  "
                  :data-gs="`sourcing-run-tier-${tier}`"
                  @click="deliveryTarget = tier"
                >
                  {{ formatDeliveryTarget(tier) }}
                </button>
              </div>
            </div>

            <!-- 显式确认勾选 -->
            <div v-if="preview.canConfirm" class="pt-1">
              <label class="flex cursor-pointer items-start gap-2.5 rounded-sm border border-border-subtle bg-tray-warm/60 px-3 py-2.5">
                <CheckboxRoot
                  v-model="scopeConfirmedChecked"
                  class="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-border-control bg-surface transition-colors data-[state=checked]:border-cta data-[state=checked]:bg-cta data-[state=checked]:text-cta-ink"
                  data-gs="sourcing-run-confirm-checkbox"
                >
                  <CheckboxIndicator>
                    <Check class="size-3 stroke-[2.5]" />
                  </CheckboxIndicator>
                </CheckboxRoot>
                <span class="text-xs leading-relaxed text-ink-primary">
                  {{ t('sourcing.runDialog.confirmCheckboxLabel') }}
                </span>
              </label>
            </div>
            <p v-else class="text-xs text-cinnabar-ink">
              {{ t('sourcing.runDialog.cannotConfirmHint') }}
            </p>
          </div>
        </div>
      </template>
    </div>

    <template #footer>
      <UiButton variant="outline" size="sm" @click="open = false">
        {{ t('sourcing.runDialog.closeBtn') }}
      </UiButton>
      <UiButton
        v-if="phase !== 'result_unknown'"
        variant="primary"
        size="sm"
        :disabled="!canSubmitLaunch"
        :loading="phase === 'confirming' || phase === 'starting'"
        data-gs="sourcing-run-submit-btn"
        @click="executeConfirmAndStart"
      >
        <Play class="size-3.5" />
        {{
          phase === 'confirming'
            ? t('sourcing.runDialog.submittingConfirm')
            : phase === 'starting'
              ? t('sourcing.runDialog.submittingStart')
              : t('sourcing.runDialog.submitBtn')
        }}
      </UiButton>
    </template>
  </UiDialog>
</template>
