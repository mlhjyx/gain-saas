<script setup lang="ts">
import { marketLabel, stoppedStateKey } from './presentation';
import { buyerRoles } from './scope';
import { checkedPreview, confirmationStep, estimate, receiptMatches } from './confirmation';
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
  type QueryPlanItem,
  type SourcingTask,
} from '@/api/domains/sourcing';
import {
  evaluatePlanPackGuard,
  toVerticalPackSnapshot,
  verticalPackOptionKey,
  type VerticalPackSnapshot,
} from '@/api/domains/vertical-packs';
import { isSmallBatchDiscoveryDeliveryTarget } from '../../../../../packages/shared/src/discovery-delivery';
import VerticalPackSelector from './VerticalPackSelector.vue';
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
const { t, locale, te } = useI18n();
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

const plans = computed(() => (plansQuery.data.value ?? []).filter(plan => plan.icpId === effectiveIcpId.value));
const selectedPlanId = ref<string>('');
const selectedPlan = computed<QueryPlanItem | null>(
  () => plans.value.find(plan => plan.id === selectedPlanId.value) ?? null,
);
const desiredVerticalPack = ref<VerticalPackSnapshot | null>(null);
const defaultDeliveryTarget = 20;
const deliveryTarget = ref<DiscoveryDeliveryTarget>(defaultDeliveryTarget);
const scopeConfirmedChecked = ref(false);

// ── 同一用户意图粒度 UUID 幂等键（遇超时/断网/RESULT_UNKNOWN 严禁自动换新键！） ──
const confirmationAttemptId = ref<string>(createUuidV4());
const runIdempotencyKey = ref<string>(createUuidV4());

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
  if (intent.confirmationAttemptId) confirmationAttemptId.value = intent.confirmationAttemptId;
  if (intent.target) deliveryTarget.value = intent.target;
}

watch([open, () => props.task], ([visible, task], [wasVisible, prevTask]) => {
  if (!visible || !task) {
    if (!visible) desiredVerticalPack.value = null;
    return;
  }
  if (task.id !== prevTask?.id) desiredVerticalPack.value = null;
  if (!wasVisible || task.id !== prevTask?.id) deliveryTarget.value = defaultDeliveryTarget;
  selectedPlanId.value = task.pendingIntent?.planId ?? task.selectedPlanId ?? '';
  if (task.pendingIntent && pendingRuns.get(slot.value)?.key !== task.pendingIntent.intentId) {
    pendingRuns.set(slot.value, { key: task.pendingIntent.intentId });
  }
  phase.value = 'idle';
}, { flush: 'sync' });

watch(plans, list => {
  if (open.value && !selectedPlanId.value && list[0]) selectedPlanId.value = list[0].id;
});

watch([open, slot], async ([visible, current], [wasOpen]) => {
  const request = ++checkId;
  checkedSlot.value = '';
  scopeConfirmedChecked.value = false;
  unknownErrorMessage.value = null;
  intentCheckStatus.value = 'idle';
  lastCheckedIntent.value = null;
  resumable.value = null;
  if (!visible || !props.task || !selectedPlanId.value) return;
  phase.value = 'idle';
  const saved = pendingRuns.get(current);
  if (saved) {
    restoreIntent(saved);
    checkedSlot.value = current;
    return;
  }
  try {
    // The parent just read this exact task and plan before opening. A plan
    // change in an open dialog must check for a pending intent again.
    const detail = !wasOpen && props.task.selectedPlanId === selectedPlanId.value
      ? props.task : await sourcingApi.getTask(props.task.id, selectedPlanId.value);
    if (request !== checkId || generation !== session.sessionGeneration) return;
    if (detail.id !== props.task.id || detail.icpId !== props.task.icpId ||
      (detail.pendingIntent && detail.pendingIntent.planId !== selectedPlanId.value)) throw new Error('Task changed');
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
    case 'EXECUTED': return t('sourcing.runDialog.planExecuted');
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
    case 'manufacturer_network': return t('sourcing.runDialog.manufacturerSource');
    case 'trade_data': return t('sourcing.runDialog.tradeSource');
    default: {
      const key = 'sourcing.history.sources.' + source.toLowerCase();
      return /^[a-z0-9_]+$/i.test(source) && te(key) ? t(key) : source;
    }
  }
}

const planOptions = computed<SelectOption[]>(() =>
  plans.value.map((plan) => {
    const summary = t('sourcing.runDialog.planItemLabel', {
      version: plan.version,
      count: Array.isArray(plan.queries) ? plan.queries.length : 0,
      status: planStatusLabel(plan.status),
    });
    // Different plans can share a revision number and query count.
    const pack = plan.verticalPackSnapshot;
    const label = pack ? `${pack.profileId} · v${pack.version} · ${pack.digest.slice(0, 8)} · ${summary} · ${plan.id.slice(0, 8)}` : summary;
    return { value: plan.id, label };
  }),
);

// ── 4 字段 + seenScopeDigest 范围确认预览 ──
const previewQuery = useQuery<ConfirmationPreview>({
  queryKey: computed(() => queryKeys.sourcing.confirmationPreview(selectedPlanId.value || 'none')),
  queryFn: ({ signal }) => sourcingApi.previewQueryPlanConfirmation(selectedPlanId.value, signal),
  enabled: computed(() => open.value && Boolean(selectedPlanId.value)),
  staleTime: 0,
  retry: (failureCount, error) => (!(error instanceof ApiError) || error.status !== 409) && failureCount < 1,
});

const previewConflict = computed(() => {
  const error = previewQuery.error?.value;
  return error instanceof ApiError && error.status === 409 ? error : null;
});

const activePlanSnapshot = computed(() => selectedPlan.value?.verticalPackSnapshot ?? null);
const preview = computed(() => selectedPlan.value
  ? checkedPreview(previewQuery.data.value, selectedPlanId.value, session.companyId, activePlanSnapshot.value)
  : null);

watch(
  [open, () => selectedPlan.value?.id],
  ([visible, planId], [wasVisible, prevPlanId]) => {
    if (!visible || generatingPlan.value) return;
    if (planId && (!wasVisible || planId !== prevPlanId)) {
      desiredVerticalPack.value = activePlanSnapshot.value;
    }
  },
  { flush: 'sync' },
);

const packGuard = computed(() =>
  evaluatePlanPackGuard({
    hasPlans: plans.value.length > 0,
    selectedPlanSnapshot: activePlanSnapshot.value,
    desiredSnapshot: desiredVerticalPack.value,
    generatingPlan: generatingPlan.value,
  }),
);

watch(
  () => packGuard.value.hasPendingPackChange,
  (changed) => {
    if (changed) scopeConfirmedChecked.value = false;
  },
  { flush: 'sync' },
);

function resetVerticalPackSelection() {
  desiredVerticalPack.value = activePlanSnapshot.value;
}
const roleLimit = computed(() => preview.value?.summary.buyerRoleLimit?.map(role =>
  buyerRoles.some(code => code === role) ? t('sourcing.start.roles.' + role) : role).join(' · '));
const scopeChanged = ref(false);
watch([() => preview.value?.seenScopeDigest, () => preview.value?.planVersion,
  () => preview.value?.summary.estimatedCostCents, deliveryTarget], () => {
  if (phase.value !== 'idle' || !scopeConfirmedChecked.value) return;
  scopeConfirmedChecked.value = false;
  scopeChanged.value = true;
}, { flush: 'sync' });
watch([open, slot, scopeConfirmedChecked], () => {
  if (!open.value || scopeConfirmedChecked.value) scopeChanged.value = false;
});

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

const mayLaunch = computed(() => confirmationStep(preview.value) !== null);
const canGeneratePlan = computed(() =>
  open.value && generation === session.sessionGeneration && Boolean(effectiveIcpId.value) &&
  phase.value === 'idle' && !generatingPlan.value,
);
const canSubmitLaunch = computed(() => {
  if (!open.value || !props.task || props.task.status !== 'active' || !selectedPlanId.value || !preview.value ||
      generation !== session.sessionGeneration || effectiveIcpId.value !== props.icpId ||
      plansQuery.isError.value || !plans.value.some(plan => plan.id === selectedPlanId.value)) return false;
  if (generatingPlan.value || previewQuery.isFetching.value || previewQuery.isError.value || phase.value === 'confirming' || phase.value === 'starting') return false;
  if (phase.value === 'result_unknown' || packGuard.value.blocksOldPlanConfirmation) return false;
  return checkedSlot.value === slot.value && preview.value.planId === selectedPlanId.value && mayLaunch.value && scopeConfirmedChecked.value;
});

function formatUsdCents(cents: number | null | undefined): string {
  if (typeof cents !== 'number' || estimate(cents) === null) {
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
  const profile = effectiveIcpId.value;
  if (!profile || !canGeneratePlan.value) return;
  generatingPlan.value = true;
  scopeConfirmedChecked.value = false;
  const originTask = props.task?.id;
  const requestedSnapshot = desiredVerticalPack.value
    ? toVerticalPackSnapshot(desiredVerticalPack.value)
    : undefined;
  const writePayload = {
    icpId: profile,
    ...(requestedSnapshot ? { verticalPackSnapshot: requestedSnapshot } : {}),
  };
  const writeSlot = `plan:${profile}:${requestedSnapshot ? verticalPackOptionKey(requestedSnapshot) : 'none'}`;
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
    const created = await write(writeSlot, writePayload, (input, key) =>
      sourcingApi.createQueryPlan(input.icpId, key, {
        verticalPackSnapshot: input.verticalPackSnapshot,
        signal: controller.signal,
      }),
    );
    if (generation !== session.sessionGeneration) return;
    bgTasksStore.updateTask(bgTaskId, {
      status: 'succeeded',
      progress: 100,
      stageLabel: t('sourcing.runDialog.generatePlanSuccess'),
    });
    toast.success(t('sourcing.runDialog.generatePlanSuccess'));
    queryClient.setQueryData<QueryPlanItem[]>(queryKeys.sourcing.queryPlans(profile), (prev) => [
      created,
      ...(prev ?? []).filter((plan) => plan.id !== created.id),
    ]);
    await queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.queryPlans(profile) });
    if (open.value && generation === session.sessionGeneration && originTask === props.task?.id &&
      profile === effectiveIcpId.value && created.icpId === profile) {
      scopeConfirmedChecked.value = false;
      selectedPlanId.value = created.id;
      desiredVerticalPack.value = created.verticalPackSnapshot ?? null;
    }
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
  if (!open.value || generation !== session.sessionGeneration || !props.task || !selectedPlanId.value || !preview.value) return;
  const currentPreview = preview.value;
  const step = confirmationStep(currentPreview);
  if (packGuard.value.blocksOldPlanConfirmation || !step || currentPreview.planId !== selectedPlanId.value || previewQuery.isFetching.value || previewQuery.isError.value) return;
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
    let confirmationId = saved?.confirmationId ?? null;

    // Step 1: 若本轮尚未持有已确认凭据，先调用严格 4 字段 + seenScopeDigest 确认接口
    if (!confirmationId) {
      if ('confirmationId' in step) {
        confirmationId = step.confirmationId;
      } else {
        phase.value = 'confirming';
        const receipt = await sourcingApi.confirmQueryPlanScope(currentPreview.planId, {
          action: step.action,
          expectedVersion: currentPreview.planVersion,
          seenScopeDigest: currentPreview.seenScopeDigest,
          confirmationAttemptId: intent.confirmationAttemptId!,
        });
        if (!receiptMatches(receipt, currentPreview, intent.confirmationAttemptId!)) {
          throw new ApiError({ status: 200, code: 'RESULT_UNKNOWN', message: 'Unconfirmed search scope' });
        }
        confirmationId = receipt.confirmationId;
      }
      intent.confirmationId = confirmationId;
      if (generation !== session.sessionGeneration || current !== slot.value || !open.value) return;
      if (packGuard.value.blocksOldPlanConfirmation || !preview.value ||
          preview.value.seenScopeDigest !== currentPreview.seenScopeDigest) {
        throw new ApiError({ status: 200, code: 'RESULT_UNKNOWN', message: 'Search scope changed during confirmation' });
      }
    }

    // Step 2: 携带同一用户意图 UUID runIdempotencyKey 调用 202 幂等运行触发
    phase.value = 'starting';
    const result = await sourcingApi.startTaskRun(taskId, {
      planId: currentPreview.planId,
      idempotencyKey: intent.key,
      ...(confirmationId ? { confirmationId } : {}),
      deliveryTarget: intent.target,
      ...(isSmallBatchDiscoveryDeliveryTarget(intent.target) ? { deliveryMode: 'SMALL_BATCH_PILOT' } : {}),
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
    // The result route will refresh the invalidated run. Avoid reloading the
    // closing confirmation form and its preview on a successful submission.
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all, refetchType: 'none' });
    emit('started', result);
    open.value = false;
  } catch (err) {
    if (generation !== session.sessionGeneration || current !== slot.value) return;
    if (!isUnknownOutcomeError(err)) {
      pendingRuns.delete(current);
      scopeConfirmedChecked.value = false;
    }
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
        <details class="min-w-0 text-xs text-ink-muted">
          <summary class="cursor-pointer">{{ t('sourcing.directory.identifier') }}</summary>
          <p class="mt-1 font-mono" data-gs="sourcing-run-idempotency-key">
            {{ t('sourcing.runDialog.idempotencyBadge', { key: formatDigest(runIdempotencyKey) }) }}
          </p>
          <p v-if="preview" :title="preview.seenScopeDigest" data-gs="sourcing-run-scope-digest">
            {{ t('sourcing.runDialog.scopeDigestLabel') }} · {{ formatDigest(preview.seenScopeDigest) }}
          </p>
        </details>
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

          <div v-else-if="plansQuery.isError.value" class="flex items-center justify-between gap-2 text-xs text-cinnabar-ink" role="alert">
            {{ t('sourcing.runDialog.previewError') }}
            <UiButton variant="outline" size="xs" @click="plansQuery.refetch()">{{ t('sourcing.runDialog.previewRetry') }}</UiButton>
          </div>
          <div
            v-else-if="plans.length === 0"
            class="rounded-md border border-border-default bg-tray-warm/65 p-4 space-y-3"
            data-gs="sourcing-run-no-plan"
          >
            <p class="font-display text-sm font-semibold text-ink-primary">
              {{ t('sourcing.runDialog.planEmptyTitle') }}
            </p>
            <p class="text-xs leading-relaxed text-ink-secondary">
              {{ t('sourcing.runDialog.planEmptyDesc') }}
            </p>
            <VerticalPackSelector
              v-model="desiredVerticalPack"
              :enabled="open"
              :disabled="generatingPlan || phase !== 'idle'"
            />
            <UiButton
              variant="primary"
              size="xs"
              :loading="generatingPlan"
              :disabled="!canGeneratePlan"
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

          <div v-else class="space-y-3">
            <UiSelect
              v-model="selectedPlanId"
              :disabled="phase !== 'idle' || generatingPlan"
              :options="planOptions"
              :placeholder="t('sourcing.runDialog.planPlaceholder')"
              class="h-9 w-full"
              data-gs="sourcing-run-plan-select"
            />
            <VerticalPackSelector
              v-if="selectedPlan"
              mode="readonly"
              :enabled="open"
              :snapshot="activePlanSnapshot"
            />
            <div class="rounded-md border border-border-subtle bg-tray-warm/45 p-3 space-y-2.5">
              <VerticalPackSelector
                v-model="desiredVerticalPack"
                :enabled="open"
                :disabled="generatingPlan || phase !== 'idle'"
              />
              <div
                v-if="packGuard.hasPendingPackChange"
                class="gs-panel-brass space-y-2 px-3 py-2.5 text-xs"
                role="status"
                data-gs="sourcing-pack-change-guard"
              >
                <p class="leading-relaxed text-brass-ink">
                  {{ t('sourcing.verticalPack.pendingSwitchNotice') }}
                </p>
                <div class="flex flex-wrap items-center gap-2">
                  <UiButton
                    variant="primary"
                    size="xs"
                    :loading="generatingPlan"
                    :disabled="!canGeneratePlan"
                    data-gs="sourcing-generate-new-plan-btn"
                    @click="handleGenerateQueryPlan"
                  >
                    <Sparkles class="size-3.5" />
                    {{
                      generatingPlan
                        ? t('sourcing.runDialog.generatingPlan')
                        : t('sourcing.verticalPack.generateWithPackBtn')
                    }}
                  </UiButton>
                  <UiButton
                    variant="outline"
                    size="xs"
                    :disabled="generatingPlan"
                    data-gs="sourcing-reset-pack-selection-btn"
                    @click="resetVerticalPackSelection"
                  >
                    {{ t('sourcing.verticalPack.resetSelectionBtn') }}
                  </UiButton>
                </div>
              </div>
              <div v-else class="flex justify-end">
                <UiButton
                  variant="outline"
                  size="xs"
                  :loading="generatingPlan"
                  :disabled="!canGeneratePlan"
                  data-gs="sourcing-generate-new-plan-btn"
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
            </div>
          </div>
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
            v-else-if="previewQuery.isError.value || !preview"
            class="gs-panel-cinnabar flex flex-wrap items-start justify-between gap-3 px-4 py-3"
            role="alert"
            data-gs="sourcing-run-preview-error"
          >
            <div class="min-w-0 space-y-1 text-xs">
              <span class="font-medium">{{ t('sourcing.runDialog.previewError') }}</span>
              <template v-if="previewConflict">
                <p>{{ previewConflict.message }}</p>
                <code class="break-all" data-gs="sourcing-run-preview-error-code">{{ previewConflict.code }}</code>
                <details v-if="previewConflict.details !== undefined" class="space-y-1">
                  <summary>{{ t('sourcing.runDialog.previewErrorDetails') }}</summary>
                  <pre class="max-h-48 overflow-auto whitespace-pre-wrap break-all" data-gs="sourcing-run-preview-error-details">{{ JSON.stringify(previewConflict.details, null, 2) }}</pre>
                </details>
              </template>
            </div>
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
              </div>
            </div>
            <dl class="space-y-2 text-[13px] leading-relaxed">
              <div class="scope-item">
                <dt>{{ t('sourcing.start.product') }}</dt>
                <dd>{{ preview.summary.confirmedProducts.join(' · ') || t('sourcing.directory.unreported') }}</dd>
              </div>
              <div class="scope-item">
                <dt>{{ t('sourcing.start.market') }}</dt>
                <dd>{{ preview.summary.markets.map(market => marketLabel(market, locale)).join(' · ') || t('sourcing.directory.unreported') }}</dd>
              </div>
              <div class="scope-item">
                <dt>{{ t('sourcing.directory.roles') }}</dt>
                <dd>{{ roleLimit || t(preview.summary.buyerRoleLimit === null ? 'sourcing.directory.unlimited' : 'sourcing.directory.unreported') }}</dd>
              </div>
              <div class="scope-item">
                <dt>{{ t('sourcing.runDialog.scopeSources') }}</dt>
                <dd>{{ preview.summary.sources.map(sourceLabel).join(' · ') || t('sourcing.directory.unreported') }}</dd>
              </div>
            </dl>
            <div v-for="item in preview.requirements" :key="item.offeringId" class="space-y-1 rounded-lg bg-shell p-3 text-xs leading-relaxed [overflow-wrap:anywhere]">
              <strong>{{ item.productName }} · {{ item.targetCategory }}</strong>
              <p v-if="item.representativeModel">{{ t('sourcing.requirements.model') }} · {{ item.representativeModel }}</p>
              <p v-if="item.mustHave.length">{{ t('sourcing.requirements.required') }} · {{ item.mustHave.join(' · ') }}</p>
              <p v-if="item.acceptableAlternatives.length">{{ t('sourcing.requirements.alternatives') }} · {{ item.acceptableAlternatives.join(' · ') }}</p>
              <p v-if="item.verifyLater.length">{{ t('sourcing.requirements.verify') }} · {{ item.verifyLater.join(' · ') }}</p>
            </div>
            <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-secondary">
              <span>{{ t('sourcing.runDialog.scopeQueryCount') }} · {{ preview.summary.queryCount }}</span>
              <span>{{ t('sourcing.runDialog.scopeRuleCount') }} · {{ preview.summary.ruleCount }}</span>
              <span>{{ t('sourcing.runDialog.scopeExclusionCount') }} · {{ preview.summary.exclusionCount }}</span>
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
                  :aria-pressed="deliveryTarget === tier"
                  :disabled="phase !== 'idle' || generatingPlan"
                  @click="deliveryTarget = tier"
                >
                  {{ formatDeliveryTarget(tier) }}
                </button>
              </div>
            </div>

            <dl class="grid grid-cols-2 gap-4 rounded-lg bg-shell p-3 text-xs text-ink-secondary">
              <div>
                <dt>{{ t('sourcing.runDialog.scopeEstVolume') }}</dt>
                <dd class="gs-tabular mt-1 text-base font-semibold text-ink-primary">
                  {{ estimate(preview.summary.estimatedVolume) ?? t('sourcing.runDialog.scopeNotEstimated') }}
                </dd>
              </div>
              <div>
                <dt>{{ t('sourcing.runDialog.scopeEstCost') }}</dt>
                <dd class="gs-tabular mt-1 text-base font-semibold text-ink-primary" data-gs="sourcing-scope-cost">
                  {{ formatUsdCents(preview.summary.estimatedCostCents) }}
                </dd>
              </div>
            </dl>
            <p v-if="estimate(preview.summary.estimatedCostCents) === null" class="text-xs leading-relaxed text-brass-ink">
              {{ t('sourcing.directory.unknownCost') }}
            </p>
            <p v-if="scopeChanged" role="status" class="text-xs text-brass-ink">{{ t('sourcing.directory.changed') }}</p>

            <!-- 显式确认勾选 -->
            <div v-if="mayLaunch" class="pt-1">
              <label class="flex cursor-pointer items-start gap-2.5 rounded-sm border border-border-subtle bg-tray-warm/60 px-3 py-2.5">
                <CheckboxRoot
                  v-model="scopeConfirmedChecked"
                  :disabled="phase !== 'idle' || previewQuery.isFetching.value || packGuard.blocksOldPlanConfirmation"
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

<style scoped>
.scope-item { display: flex; justify-content: space-between; gap: 1rem; }
.scope-item dt { color: var(--gs-ink-secondary); flex-shrink: 0; }
.scope-item dd { text-align: right; overflow-wrap: anywhere; font-weight: 500; }
</style>
