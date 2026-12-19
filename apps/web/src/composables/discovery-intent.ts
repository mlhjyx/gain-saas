import type {
  AcquisitionTaskView,
  ConfirmationProjection,
  ConfirmationReceipt,
  ConfirmScopeInput,
  DispatchHandle,
  DispatchResult,
  TaskRunView,
  WorkspaceContextView,
} from '#/api/gainos';

import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { useUserStore } from '@vben/stores';

import { gainosApi } from '#/api/gainos';
import { $t } from '#/locales';
import { confirmationProjection, DiscoveryIntentNotice } from '#/views/tasks/plan-action-error';
import { mintAttemptId } from '#/views/runs/sourcing-navigation';

import { notifyChainChanged } from './use-main-chain-progress';
import { useWorkspaceAccess } from './use-workspace-access';

const prefix = 'gainos:discovery-intent:';
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const digest = /^[a-f0-9]{64}$/;
export const intentChanges = new EventTarget();
export const isDispatchPending = (state?: string | null) => ['DISPATCHING', 'VERIFYING', 'REVIEW'].includes(state ?? '');

type DispatchDisplay = Pick<TaskRunView, 'status' | 'dispatchState' | 'historicalUnverified'>;
export function dispatchLabel(row: DispatchDisplay, engineLabel: (status: string) => string) {
  if (row.dispatchState === 'ABANDONED_UNVERIFIED') return $t('gainosBuyerJourney.sourcing.abandoned');
  if (row.dispatchState === 'LATE_ACCEPTED') return $t('gainosBuyerJourney.sourcing.lateAccepted');
  if (isDispatchPending(row.dispatchState)) return $t('gainosBuyerJourney.sourcing.dispatchBadge');
  if (row.historicalUnverified) return $t('gainosBuyerJourney.sourcing.dispatchHistory');
  return engineLabel(row.status);
}

export function finishedIntent(row: { dispatchState?: string | null; status: string }) {
  return !isDispatchPending(row.dispatchState) && (['REJECTED', 'ABANDONED_UNVERIFIED', 'LATE_ACCEPTED'].includes(row.dispatchState ?? '')
    || ['DONE', 'PARTIAL', 'FAILED', 'CANCELLED'].includes(row.status));
}

interface ExecutionIntent { attemptId: string; taskRunId?: string; confirmationId?: string }
interface ConfirmationIntent extends ConfirmScopeInput { acknowledged?: boolean }
interface RecoveryIntent { operationKey: string; expectedVersion: number }

function insist(isCurrent: () => boolean) {
  if (!isCurrent()) throw new DiscoveryIntentNotice('selectionChanged');
}

function read<T>(key: string, validate: (value: T) => boolean): T | null {
  try {
    const item = JSON.parse(localStorage.getItem(key) ?? 'null') as T | null;
    return item && validate(item) ? item : null;
  } catch {
    return null;
  }
}

function save(key: string, value: object) {
  localStorage.setItem(key, JSON.stringify(value));
}

function readExecution(key: string) {
  return read<ExecutionIntent>(key, (item) => uuid.test(item.attemptId)
    && (item.taskRunId === undefined || uuid.test(item.taskRunId))
    && (item.confirmationId === undefined || uuid.test(item.confirmationId)));
}

function readConfirmation(key: string) {
  return read<ConfirmationIntent>(key, (item) => uuid.test(item.confirmationAttemptId)
    && Number.isSafeInteger(item.expectedVersion) && digest.test(item.seenScopeDigest)
    && ['confirm', 'reconfirm'].includes(item.action));
}

function httpStatus(error: unknown) {
  return (error as { response?: { status?: number } })?.response?.status;
}

function errorCode(error: unknown) {
  const data = (error as { response?: { data?: { error?: { code?: string }; meta?: { engineCode?: string } } } })?.response?.data;
  return data?.error?.code ?? data?.meta?.engineCode ?? '';
}

const startRefusals = new Set([
  'VALIDATION_ERROR', 'TASK_ARCHIVED', 'MANUFACTURER_NETWORK_NOT_AVAILABLE',
  'TASK_ATTEMPT_REQUEST_CONFLICT', 'DISPATCH_EXPLICIT_KEY_REQUIRED', 'DISCOVERY_DISPATCH_PENDING',
  'DISCOVERY_EXECUTION_IN_PROGRESS', 'TASK_PAUSED', 'WORKSPACE_PURGING',
  'MANAGED_ADMISSION_UNAVAILABLE', 'CONFIRMATION_REQUIRED', 'PLAN_SCOPE_CHANGED', 'VERSION_CONFLICT',
  'REQUIRED_SOURCE_UNAVAILABLE', 'SOURCE_INVENTORY_UNKNOWN', 'ICP_MARKET_SCOPE_CHANGED',
  'ICP_PRODUCT_SCOPE_INVALIDATED', 'ICP_DOCUMENT_SOURCE_STALE', 'NO_APPROVED_CLAIMS', 'ICP_SNAPSHOT_INVALID',
  'CONFIRMATION_BINDING_CONFLICT', 'CONFIRMATION_CHAIN_INVALID', 'SOURCE_SCOPE_UNPROVEN',
  'FORBIDDEN', 'TASK_NOT_FOUND', 'NOT_FOUND', 'CONFIRMATION_STALE', 'INVALID_PLAN', 'INVALID_STATE',
  'DISCOVERY_ATTEMPT_REQUEST_CONFLICT', 'EXECUTION_COST_UNPROVEN',
]);

function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  return navigator.locks ? navigator.locks.request(key, work) : work();
}

function receiptMatches(receipt: ConfirmationReceipt | undefined, planId: string, input: ConfirmScopeInput) {
  return receipt?.planId === planId && receipt.confirmationAttemptId === input.confirmationAttemptId
    && receipt.expectedVersion === input.expectedVersion && receipt.seenScopeDigest === input.seenScopeDigest;
}

function confirmationAction(preview: ConfirmationProjection) {
  return preview.status === 'DRAFT' ? 'confirm' : 'reconfirm';
}

function sameConfirmationInput(saved: ConfirmScopeInput, preview: ConfirmationProjection) {
  return saved.expectedVersion === preview.planVersion && saved.seenScopeDigest === preview.seenScopeDigest
    && saved.action === confirmationAction(preview);
}

async function readReceipt(planId: string, input: ConfirmScopeInput) {
  try {
    const receipt = await gainosApi.readQueryPlanConfirmation(planId, input.confirmationAttemptId);
    return receiptMatches(receipt, planId, input) ? receipt : undefined;
  } catch (error) {
    return httpStatus(error) === 404 ? null : undefined;
  }
}

function availableConfirmation(preview: ConfirmationProjection | null, member: boolean) {
  const current = preview?.currentConfirmation;
  return member && preview?.canExecute === true && current?.state === 'VALID' && current.summary
    && (current.availability === 'READY' || current.availability === 'DEGRADED')
    && Number.isSafeInteger(current.confirmedVersion) && current.confirmationId && uuid.test(current.confirmationId)
    ? current.confirmationId : undefined;
}

async function getPreview(planId: string) {
  try {
    const preview = await gainosApi.previewQueryPlanConfirmation(planId);
    if (preview?.planId !== planId) throw new DiscoveryIntentNotice('reviewChanged');
    return { preview, failure: null };
  } catch (error) {
    return { preview: confirmationProjection(error, planId), failure: error };
  }
}

export function useDiscoveryIntent() {
  const access = useWorkspaceAccess();
  const user = useUserStore();
  const identityVersion = ref(0);
  watch(() => [user.userInfo?.userId, user.userInfo?.workspaceId, user.userInfo?.roles?.join(',')].join(':'),
    () => identityVersion.value++, { flush: 'sync' });
  watch(() => {
    const context = access.context.value;
    return context ? [context.user.id, context.workspace.id, context.workspace.role].join(':') : '';
  }, (_, previous) => {
    if (previous) identityVersion.value++;
  }, { flush: 'sync' });
  watch(access.loaded, (loaded) => { if (!loaded) identityVersion.value++; }, { flush: 'sync' });
  onScopeDispose(() => { identityVersion.value++; });

  async function capture(selected: () => boolean = () => true, force = false) {
    const version = identityVersion.value;
    const isCurrent = () => version === identityVersion.value && selected();
    function matchesIdentity(context: WorkspaceContextView | null) {
      const info = user.userInfo;
      const cached = access.context.value;
      return !!context?.user.id && !!context.workspace.id && context.user.id === info?.userId
        && (!info.workspaceId || context.workspace.id === info.workspaceId)
        && (!cached || (cached.user.id === context.user.id && cached.workspace.id === context.workspace.id));
    }
    insist(isCurrent);
    let context = await access.ensureLoaded(force);
    insist(isCurrent);
    if (!force && context && !matchesIdentity(context)) {
      context = await access.ensureLoaded(true);
      insist(isCurrent);
    }
    if (!context || !matchesIdentity(context)) throw new DiscoveryIntentNotice('selectionChanged');
    const actor = context.user.id;
    const workspace = context.workspace.id;
    const scope = prefix + context.user.id + ':' + context.workspace.id + ':';
    const managed = context.confirmationPreviewSupported === true;
    const member = () => access.can('acquisition.run');
    async function check(force = false) {
      insist(isCurrent);
      const latest = await access.ensureLoaded(force);
      insist(isCurrent);
      if (!latest || !matchesIdentity(latest) || latest.user.id !== actor || latest.workspace.id !== workspace) {
        throw new DiscoveryIntentNotice('selectionChanged');
      }
      if ((latest.confirmationPreviewSupported === true) !== managed) throw new DiscoveryIntentNotice('reviewChanged');
    }
    return { scope, managed, member, isCurrent, check };
  }

  async function generation(profileId: string, version: number) {
    const session = await capture();
    await session.check(true);
    const key = session.scope + 'generate:' + profileId + ':' + version;
    const stored = sessionStorage.getItem(key);
    const attemptId = stored && uuid.test(stored) ? stored : mintAttemptId();
    sessionStorage.setItem(key, attemptId);
    return {
      attemptId,
      finish() {
        if (session.isCurrent() && sessionStorage.getItem(key) === attemptId) sessionStorage.removeItem(key);
      },
    };
  }

  async function start(taskId: string, planId: string, selected: () => boolean, reviewed?: ConfirmationProjection | null, profileId?: string | null, options?: import('#/api/execution-body').ExecutionFeatureOptions) {
    const session = await capture(selected);
    const key = session.scope + taskId + ':' + planId;
    return serialized(key, async () => {
      await session.check(true);
      const task = await gainosApi.getTask(taskId, planId);
      await session.check();
      if (task?.id !== taskId) throw new DiscoveryIntentNotice('selectionChanged');
      const original = await resolveExecution(key, task, planId, session.isCurrent);
      if (original) return original;
      if (task.status !== 'active' || (profileId && task.icpId && task.icpId !== profileId)
        || !session.member() || session.managed !== Boolean(reviewed)) throw new DiscoveryIntentNotice('reviewChanged');
      const confirmationId = session.managed ? availableConfirmation(reviewed ?? null, true) : undefined;
      if (session.managed) {
        const latest = (await getPreview(planId)).preview;
        await session.check();
        if (!confirmationId || confirmationId !== availableConfirmation(latest, session.member())
          || latest?.planVersion !== reviewed?.planVersion
          || JSON.stringify(latest?.currentConfirmation) !== JSON.stringify(reviewed?.currentConfirmation)) {
          throw new DiscoveryIntentNotice('reviewChanged');
        }
      }
      // A tab without Web Locks may have persisted its attempt during the preview read.
      if (readExecution(key)) {
        const concurrent = await resolveExecution(key, task, planId, session.isCurrent);
        if (concurrent) return concurrent;
      }
      insist(session.isCurrent);
      const intent = { attemptId: mintAttemptId(), confirmationId };
      save(key, intent);
      try {
        const result = confirmationId
          ? await gainosApi.startConfirmedAcquisitionTaskRun(taskId, planId, intent.attemptId, confirmationId, options)
          : await gainosApi.startAcquisitionTaskRun(taskId, planId, intent.attemptId, options);
        insist(session.isCurrent);
        acknowledgeExecution(key, intent, result);
        return result;
      } catch (error) {
        await session.check();
        const result = await gainosApi.taskIntent(taskId, intent.attemptId).catch(() => undefined);
        insist(session.isCurrent);
        if (result) {
          acknowledgeExecution(key, intent, result);
          return result;
        }
        // Only explicit pre-dispatch failures with a successful empty lookup release this key.
        if (result === null && [400, 403, 404, 409, 422, 503].includes(httpStatus(error) ?? 0)
          && startRefusals.has(errorCode(error))) {
          if (readExecution(key)?.attemptId === intent.attemptId) localStorage.removeItem(key);
          throw error;
        }
        throw new DiscoveryIntentNotice('executionUnknown');
      } finally {
        if (session.isCurrent()) intentChanges.dispatchEvent(new Event('change'));
      }
    });
  }

  function acknowledgeExecution(key: string, intent: ExecutionIntent, result: DispatchResult) {
    if (readExecution(key)?.attemptId !== intent.attemptId) return;
    if (finishedIntent(result) || (result.runId && !isDispatchPending(result.dispatchState))) localStorage.removeItem(key);
    else save(key, { ...intent, taskRunId: result.taskRunId });
  }

  async function resolveExecution(key: string, task: AcquisitionTaskView, planId: string, isCurrent: () => boolean) {
    const intent = readExecution(key);
    const pending = task.pendingIntent;
    if (pending?.planId === planId && uuid.test(pending.intentId) && isDispatchPending(pending.dispatchState)) {
      if (!intent) save(key, { attemptId: pending.intentId, taskRunId: pending.taskRunId });
      else if (pending.intentId === intent.attemptId) acknowledgeExecution(key, intent, pending);
      return pending;
    }
    if (!intent) return null;
    const original = await gainosApi.taskIntent(task.id, intent.attemptId).catch(() => undefined);
    insist(isCurrent);
    if (!original) throw new DiscoveryIntentNotice('executionUnknown');
    acknowledgeExecution(key, intent, original);
    return original;
  }

  async function checkConfirmationTask(taskId: string, planId: string, session: Awaited<ReturnType<typeof capture>>) {
    const task = await gainosApi.getTask(taskId, planId);
    await session.check();
    if (task?.id !== taskId) throw new DiscoveryIntentNotice('selectionChanged');
    if (task.pendingIntent?.planId === planId && isDispatchPending(task.pendingIntent.dispatchState)) {
      throw new DiscoveryIntentNotice('executionPending');
    }
    const saved = readExecution(session.scope + taskId + ':' + planId);
    if (!saved) return;
    const original = await gainosApi.taskIntent(taskId, saved.attemptId).catch(() => undefined);
    await session.check();
    if (!original) throw new DiscoveryIntentNotice('executionUnknown');
    if (isDispatchPending(original.dispatchState)) throw new DiscoveryIntentNotice('executionPending');
  }

  async function savedHandles(tasks: AcquisitionTaskView[], selected: { taskId?: string; planId?: string }, isCurrent: () => boolean) {
    const session = await capture(isCurrent);
    const scope = session.scope;
    const saved: Array<{ taskId: string; id: string; key?: string }> = [];
    let unknown = false;
    let recovered = false;
    const resolved: string[] = [];
    if (selected.taskId && selected.planId) {
      const { taskId, planId } = selected;
      const task = await gainosApi.getTask(taskId, planId);
      await session.check();
      const pending = task.pendingIntent;
      if (task.id === taskId && pending?.planId === planId && isDispatchPending(pending.dispatchState)) {
        saved.push({ taskId, id: pending.taskRunId });
      }
    }
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(scope)) keys.push(key);
    }
    for (const key of keys) {
      const [task, plan, extra] = key.slice(scope.length).split(':');
      if (extra || !task || !plan || (selected.taskId && task !== selected.taskId)) continue;
      const intent = readExecution(key);
      if (!intent) continue;
      const bound = tasks.find((entry) => entry.id === task)?.runs?.find((run) => run.intentId === intent.attemptId);
      const id = intent.taskRunId ?? bound?.id;
      if (id) {
        if (!intent.taskRunId) {
          save(key, { ...intent, taskRunId: id });
          recovered = true;
        }
        saved.push({ taskId: task, id, key });
        continue;
      }
      const row = await gainosApi.taskIntent(task, intent.attemptId).catch(() => undefined);
      insist(session.isCurrent);
      if (!row) {
        unknown = true;
        continue;
      }
      acknowledgeExecution(key, intent, row);
      recovered = true;
      saved.push({ taskId: task, id: row.taskRunId, key });
      if (finishedIntent(row) || (row.runId && !isDispatchPending(row.dispatchState))) resolved.push(row.taskRunId);
    }
    return { saved, unknown, recovered, resolved };
  }

  async function resume(row: DispatchHandle, selected: () => boolean) {
    const session = await capture(selected);
    const key = session.scope + 'resume:' + row.taskId + ':' + row.taskRunId;
    return serialized(key, async () => {
      await session.check(true);
      const current = await gainosApi.taskRun(row.taskId, row.taskRunId);
      await session.check();
      const previous = read<RecoveryIntent>(key, (item) => uuid.test(item.operationKey) && Number.isSafeInteger(item.expectedVersion));
      if (current.taskRunId !== row.taskRunId || current.taskId !== row.taskId) throw new DiscoveryIntentNotice('selectionChanged');
      if (!isDispatchPending(current.dispatchState)) {
        localStorage.removeItem(key);
        return current;
      }
      if (!session.member() || !current.canResume || current.dispatchVersion !== row.dispatchVersion) return current;
      if (previous && previous.expectedVersion !== current.dispatchVersion) return current;
      const operation = previous ?? { operationKey: mintAttemptId(), expectedVersion: current.dispatchVersion };
      if (!previous) save(key, operation);
      try {
        const result = await gainosApi.resumeDispatch(row.taskId, row.taskRunId, operation.operationKey, operation.expectedVersion);
        insist(session.isCurrent);
        if (!isDispatchPending(result.dispatchState)) localStorage.removeItem(key);
        return result;
      } catch (error) {
        await session.check();
        const result = await gainosApi.taskRun(row.taskId, row.taskRunId).catch(() => undefined);
        insist(session.isCurrent);
        if (result && !isDispatchPending(result.dispatchState)) {
          localStorage.removeItem(key);
          return result;
        }
        if (result && (!result.canResume || result.dispatchVersion !== operation.expectedVersion)) return result;
        if (result?.canResume && [400, 403, 409].includes(httpStatus(error) ?? 0)) throw error;
        throw new DiscoveryIntentNotice('recoveryUnknown');
      }
    });
  }

  return { capture, checkConfirmationTask, generation, identityVersion, start, savedHandles, resume, settle(key: string, id: string) {
    if (readExecution(key)?.taskRunId === id) localStorage.removeItem(key);
  } };
}

type PlanTarget = { planId: string; taskId?: string; profileId?: string | null; version?: number };

export function useDiscoveryPlan(intents: ReturnType<typeof useDiscoveryIntent>, target: () => PlanTarget | undefined) {
  const selection = computed(() => {
    const current = target();
    return current ? JSON.stringify(current) : '';
  });
  const managed = ref<boolean | null>(null);
  const busy = ref(false);
  const preview = shallowRef<ConfirmationProjection | null>(null);
  const receipt = shallowRef<ConfirmationReceipt | null>(null);
  const failure = shallowRef<unknown>(null);
  const checking = ref(false);
  const confirmationUnknown = ref(false);
  const canConfirm = ref(false);
  const canExecute = ref(false);
  let sequence = 0;

  function rememberReceipt(key: string, input: ConfirmScopeInput, result: ConfirmationReceipt) {
    if (readConfirmation(key)?.confirmationAttemptId === input.confirmationAttemptId) {
      save(key, { ...input, acknowledged: true });
    }
    receipt.value = result;
    confirmationUnknown.value = false;
  }

  async function refresh(force = false) {
    const current = target();
    const token = ++sequence;
    const isCurrent = () => token === sequence;
    preview.value = null;
    canConfirm.value = false;
    canExecute.value = false;
    failure.value = null;
    if (!current) { checking.value = false; return; }
    checking.value = true;
    try {
      const session = await intents.capture(isCurrent, force);
      managed.value = session.managed;
      if (!session.managed) return;
      const result = await getPreview(current.planId);
      await session.check();
      preview.value = result.preview;
      failure.value = result.failure;
      canConfirm.value = session.member() && result.preview?.canConfirm === true
        && Boolean(result.preview.currentConfirmation && result.preview.currentConfirmation.state !== 'REDACTED')
        && Boolean(result.preview.summary && result.preview.seenScopeDigest && digest.test(result.preview.seenScopeDigest))
        && (result.preview.status === 'DRAFT' || (['READY', 'EXECUTED'].includes(result.preview.status)
          && (['NONE', 'STALE', 'LEGACY_V1'].includes(result.preview.currentConfirmation?.state ?? '')
            || result.preview.currentConfirmation?.availability === 'UNAVAILABLE')));
      canExecute.value = Boolean(availableConfirmation(result.preview, session.member()));
      if (current.taskId && (canExecute.value || canConfirm.value)) {
        try {
          await intents.checkConfirmationTask(current.taskId, current.planId, session);
        } catch (error) {
          await session.check();
          canExecute.value = false;
          canConfirm.value = false;
          if (!failure.value) failure.value = error;
        }
      }
      const key = session.scope + 'confirm:' + current.planId;
      const saved = readConfirmation(key);
      confirmationUnknown.value = Boolean(saved && !saved.acknowledged);
      if (saved && (!saved.acknowledged || receipt.value?.confirmationAttemptId !== saved.confirmationAttemptId)) {
        const found = await readReceipt(current.planId, saved);
        await session.check();
        if (found) {
          rememberReceipt(key, saved, found);
        } else if (!saved.acknowledged) {
          const reviewed = result.preview;
          const newer = reviewed && reviewed.planVersion > saved.expectedVersion;
          if (found === null && newer) confirmationUnknown.value = false;
          canConfirm.value = canConfirm.value && found === null && !!reviewed
            && (newer || sameConfirmationInput(saved, reviewed));
        }
      }
    } catch (error) {
      if (isCurrent()) failure.value = error;
    } finally {
      if (isCurrent()) {
        checking.value = false;
        if (force) intentChanges.dispatchEvent(new Event('change'));
      }
    }
  }

  watch([selection, intents.identityVersion], () => {
    const token = ++sequence;
    managed.value = null;
    preview.value = null;
    receipt.value = null;
    failure.value = null;
    canConfirm.value = false;
    canExecute.value = false;
    checking.value = Boolean(target());
    confirmationUnknown.value = false;
    busy.value = false;
    // Parent views clear their old selection in synchronous identity watchers.
    queueMicrotask(() => { if (token === sequence) void refresh(); });
  }, { immediate: true, flush: 'sync' });
  onScopeDispose(() => { ++sequence; });

  async function confirm() {
    const current = target();
    const reviewed = preview.value;
    if (!current || !reviewed || !canConfirm.value || busy.value || checking.value) return;
    const token = sequence;
    const identity = intents.identityVersion.value;
    const selectedKey = selection.value;
    const isCurrent = () => token === sequence;
    let attemptedId: string | undefined;
    busy.value = true;
    failure.value = null;
    try {
      const session = await intents.capture(isCurrent);
      const key = session.scope + 'confirm:' + current.planId;
      await serialized(key, async () => {
        await session.check(true);
        if (!session.managed || !session.member() || !reviewed.seenScopeDigest) throw new DiscoveryIntentNotice('reviewChanged');
        if (current.taskId) await intents.checkConfirmationTask(current.taskId, current.planId, session);
        const saved = readConfirmation(key);
        let retry: ConfirmationIntent | undefined;
        if (saved && !saved.acknowledged) {
          attemptedId = saved.confirmationAttemptId;
          const found = await readReceipt(current.planId, saved);
          await session.check();
          if (found) {
            rememberReceipt(key, saved, found);
            return;
          }
          if (found !== null) throw new DiscoveryIntentNotice('confirmationUnknown');
          if (sameConfirmationInput(saved, reviewed)) retry = saved;
          else if (reviewed.planVersion <= saved.expectedVersion) throw new DiscoveryIntentNotice('reviewChanged');
        }
        const { preview: latest, failure: previewFailure } = await getPreview(current.planId);
        await session.check();
        if (!latest?.canConfirm || !session.member() || latest.planVersion !== reviewed.planVersion
          || latest.seenScopeDigest !== reviewed.seenScopeDigest || latest.status !== reviewed.status) {
          throw previewFailure ?? new DiscoveryIntentNotice('reviewChanged');
        }
        const stored = readConfirmation(key);
        if (stored?.confirmationAttemptId !== saved?.confirmationAttemptId
          || stored?.acknowledged !== saved?.acknowledged) throw new DiscoveryIntentNotice('reviewChanged');
        insist(session.isCurrent);
        const input: ConfirmScopeInput = {
          action: confirmationAction(reviewed),
          expectedVersion: reviewed.planVersion,
          seenScopeDigest: reviewed.seenScopeDigest,
          confirmationAttemptId: retry?.confirmationAttemptId ?? mintAttemptId(),
        };
        attemptedId = input.confirmationAttemptId;
        save(key, input);
        receipt.value = null;
        let result: ConfirmationReceipt | undefined;
        try {
          result = await gainosApi.recordQueryPlanConfirmation(current.planId, input);
        } catch (error) {
          await session.check();
          const found = await readReceipt(current.planId, input);
          await session.check();
          if (found === null && !retry && [400, 403, 409].includes(httpStatus(error) ?? 0)) {
            if (readConfirmation(key)?.confirmationAttemptId === input.confirmationAttemptId) localStorage.removeItem(key);
            throw error;
          }
          if (!found && errorCode(error) === 'SOURCE_INVENTORY_UNKNOWN') throw error;
          result = found ?? undefined;
        }
        await session.check();
        if (!result || !receiptMatches(result, current.planId, input)) throw new DiscoveryIntentNotice('confirmationUnknown');
        rememberReceipt(key, input, result);
      });
      if (isCurrent()) {
        notifyChainChanged();
        await refresh();
      }
    } catch (error) {
      if (!isCurrent()) return;
      const refreshing = refresh();
      const refreshToken = sequence;
      await refreshing;
      if (sequence === refreshToken && intents.identityVersion.value === identity) {
        if (attemptedId && receipt.value?.confirmationAttemptId === attemptedId) notifyChainChanged();
        else if (!(error instanceof DiscoveryIntentNotice && error.reason === 'confirmationUnknown'
          && !confirmationUnknown.value)) failure.value = error;
      }
    } finally {
      if (selection.value === selectedKey && intents.identityVersion.value === identity) busy.value = false;
    }
  }

  return { managed, checking, busy, preview, receipt, failure, confirmationUnknown, canConfirm, canExecute, refresh, confirm };
}
