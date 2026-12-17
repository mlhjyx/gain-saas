import type { AcquisitionTaskView, TaskRunView } from '#/api/gainos';
import { $t } from '#/locales';
import { gainosApi } from '#/api/gainos';
import { mintAttemptId } from '#/views/runs/sourcing-navigation';
import { useWorkspaceAccess } from './use-workspace-access';

const prefix = 'gainos:discovery-intent:';
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
export const isDispatchPending = (state?: string | null) => ['DISPATCHING', 'VERIFYING', 'REVIEW'].includes(state ?? '');
type DispatchDisplay = Pick<TaskRunView, 'status' | 'dispatchState' | 'historicalUnverified'>;
export function dispatchLabel(row: DispatchDisplay, engineLabel: (status: string) => string) {
  if (row.dispatchState === 'ABANDONED_UNVERIFIED') return $t('gainosBuyerJourney.sourcing.abandoned');
  if (row.dispatchState === 'LATE_ACCEPTED') return $t('gainosBuyerJourney.sourcing.lateAccepted');
  if (isDispatchPending(row.dispatchState)) return $t('gainosBuyerJourney.sourcing.dispatchBadge');
  if (row.historicalUnverified) return $t('gainosBuyerJourney.sourcing.dispatchHistory');
  return engineLabel(row.status);
}

const changes = new EventTarget();
export const intentChanges = changes;

interface Intent { attemptId: string; taskRunId?: string }
function read(key: string): Intent | null {
  const raw = localStorage.getItem(key);
  if (!raw) return null;
  try {
    const item = JSON.parse(raw) as Intent;
    if (uuid.test(item.attemptId) && (!item.taskRunId || uuid.test(item.taskRunId))) return item;
  } catch { /* Corrupt entries cannot identify an intent. */ }
  localStorage.removeItem(key);
  return null;
}

export function finishedIntent(row: { dispatchState?: string | null; status: string }) {
  return !isDispatchPending(row.dispatchState) && (['REJECTED', 'ABANDONED_UNVERIFIED', 'LATE_ACCEPTED'].includes(row.dispatchState ?? '')
    || ['DONE','PARTIAL','FAILED','CANCELLED'].includes(row.status));
}

export function useDiscoveryIntent() {
  const { ensureLoaded } = useWorkspaceAccess();
  async function namespace() {
    const context = await ensureLoaded();
    if (!context?.user.id || !context.workspace.id) throw new Error('Workspace identity unavailable');
    return prefix + context.user.id + ':' + context.workspace.id + ':';
  }
  // Do not generate anything on page load. Only an explicit retry for the
  // same actor, workspace and profile revision may reuse an unacknowledged ID.
  async function generation(profileId: string, version: number) {
    const key = (await namespace()) + 'generate:' + profileId + ':' + version;
    const stored = sessionStorage.getItem(key);
    const attemptId = stored && uuid.test(stored) ? stored : mintAttemptId();
    sessionStorage.setItem(key, attemptId);
    return {
      attemptId,
      finish() {
        if (sessionStorage.getItem(key) === attemptId) sessionStorage.removeItem(key);
      },
    };
  }
  async function start(taskId: string, planId: string, isCurrent: () => boolean = () => true) {
    const key = await namespace() + taskId + ':' + planId;
    async function allocate() {
      if (!isCurrent()) throw new Error('Selection changed');
      let intent = read(key);
      if (intent) {
        // Resolve the original actor's key even if the browser lost the SaaS response or the row left the recent list.
        const original = await gainosApi.taskIntent(taskId, intent.attemptId);
        if (original && finishedIntent(original)) intent = null;
      }
      if (!isCurrent()) throw new Error('Selection changed');
      intent ??= { attemptId: mintAttemptId() };
      localStorage.setItem(key, JSON.stringify(intent));
      return intent;
    }
    const intent = navigator.locks ? await navigator.locks.request(key, allocate) : await allocate();
    if (!isCurrent()) throw new Error('Selection changed');
    let result;
    try {
      result = await gainosApi.startAcquisitionTaskRun(taskId, planId, intent.attemptId);
    } catch (error) {
      const original = await gainosApi.taskIntent(taskId, intent.attemptId).catch(() => undefined);
      const code = (error as { response?: { data?: { error?: { code?: string } } } })?.response?.data?.error?.code;
      const rejected = original === null && ['VALIDATION_ERROR','TASK_ARCHIVED','MANUFACTURER_NETWORK_NOT_AVAILABLE',
        'TASK_ATTEMPT_REQUEST_CONFLICT','DISPATCH_EXPLICIT_KEY_REQUIRED','DISCOVERY_DISPATCH_PENDING'].includes(code ?? '');
      if (read(key)?.attemptId === intent.attemptId) {
        if (rejected || (original && finishedIntent(original))) localStorage.removeItem(key);
        else if (original) localStorage.setItem(key, JSON.stringify({ ...intent, taskRunId: original.taskRunId }));
      }
      changes.dispatchEvent(new Event('change'));
      throw error;
    }
    if (read(key)?.attemptId === intent.attemptId) {
      if (finishedIntent(result) || (result.runId && !isDispatchPending(result.dispatchState))) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify({ ...intent, taskRunId: result.taskRunId }));
    }
    changes.dispatchEvent(new Event('change'));
    return result;
  }
  async function savedHandles(tasks: AcquisitionTaskView[], taskId?: string) {
    const scope = await namespace();
    const saved: Array<{ taskId: string; id: string; key: string }> = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(scope)) continue;
      const [task] = key.slice(scope.length).split(':');
      if (!task || (taskId && task !== taskId)) continue;
      const intent = read(key);
      if (intent && !intent.taskRunId) {
        const bound = tasks.find(t => t.id === task)?.runs.find(run => run.intentId === intent.attemptId);
        if (bound) {
          intent.taskRunId = bound.id;
          localStorage.setItem(key, JSON.stringify(intent));
        }
      }
      if (intent?.taskRunId) saved.push({ taskId: task, id: intent.taskRunId, key });
    }
    return saved;
  }
  return { generation, start, savedHandles, settle(key: string, id: string) {
    if (read(key)?.taskRunId === id) localStorage.removeItem(key);
  } };
}
