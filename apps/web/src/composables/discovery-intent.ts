import type { AcquisitionTaskView, TaskRunView } from '#/api/gainos';
import { $t } from '#/locales';
import { gainosApi } from '#/api/gainos';
import { useWorkspaceAccess } from './use-workspace-access';

const prefix = 'gainos:discovery-intent:';
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
export const isDispatchPending = (state?: string | null) => ['DISPATCHING', 'VERIFYING', 'REVIEW'].includes(state ?? '');
type DispatchDisplay = Pick<TaskRunView, 'status' | 'dispatchState' | 'historicalUnverified'>;
export function dispatchLabel(row: DispatchDisplay, engineLabel: (status: string) => string) {
  if (isDispatchPending(row.dispatchState)) return $t('gainosBuyerJourney.sourcing.dispatchPending');
  if (row.historicalUnverified) return $t('gainosBuyerJourney.sourcing.dispatchHistory');
  return engineLabel(row.status);
}

const changes = new EventTarget();
export const intentChanges = changes;

interface Intent { attemptId: string; taskRunId?: string }
function read(key: string): Intent | null {
  const raw = localStorage.getItem(key);
  if (!raw) return null;
  const item = JSON.parse(raw) as Intent;
  if (!uuid.test(item.attemptId) || (item.taskRunId && !uuid.test(item.taskRunId))) throw new Error('Invalid discovery intent');
  return item;
}

export function useDiscoveryIntent() {
  const { ensureLoaded } = useWorkspaceAccess();
  async function namespace() {
    const context = await ensureLoaded();
    if (!context?.user.id || !context.workspace.id) throw new Error('Workspace identity unavailable');
    return prefix + context.user.id + ':' + context.workspace.id + ':';
  }
  async function start(taskId: string, planId: string) {
    const key = await namespace() + taskId + ':' + planId;
    function allocate() {
      const intent = read(key) ?? { attemptId: crypto.randomUUID() };
      localStorage.setItem(key, JSON.stringify(intent));
      return intent;
    }
    const intent = navigator.locks ? await navigator.locks.request(key, allocate) : allocate();
    const result = await gainosApi.startAcquisitionTaskRun(taskId, planId, intent.attemptId);
    if (read(key)?.attemptId === intent.attemptId) {
      if (result.runId || result.dispatchState === 'REJECTED') localStorage.removeItem(key);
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
  return { start, savedHandles, settle(key: string, id: string) {
    if (read(key)?.taskRunId === id) localStorage.removeItem(key);
  } };
}
