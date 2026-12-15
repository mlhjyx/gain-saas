/**
 * 主链路进度：完善档案 → 设定买家画像 → 确认寻源方案 → 等待寻源 → 判断线索。
 *
 * 底部的进度浮窗用这一份数据。进度是跨页面的，所以不放在某个页面里；只在主流程页面取
 * （公司档案、买家画像、挖掘任务、运行页、买家线索），离开就停。
 *
 * 刷新时机：页面切换到主流程页面、每 30 秒、以及关键操作之后。关键操作（激活画像、确认方案、发起寻源、
 * 判断线索……）通过 `window` 上的 `gainos:chain-changed` 事件通知，页面不用知道浮窗的存在。
 */
import { ref } from 'vue';

import { gainosApi, type AcquisitionTaskView, type CompanyCompleteness, type TaskRunView } from '#/api/gainos';
import { realtimeEventBus, type VisibilityTaskHandle } from '#/composables/use-realtime-events';
import { acquisitionStep, type AcquisitionProgress } from '#/utils/acquisition-step';

export const CHAIN_CHANGED_EVENT = 'gainos:chain-changed';

/** 主流程页面：进度浮窗只在这些路径（及其子路径）下显示。 */
const FLOW_PATHS = ['/companies', '/find-buyers', '/tasks', '/runs', '/leads'];

/** 每一步对应的页面（下标 = 步骤 - 1）。第 2、3 步都在买家画像页的工作区里完成。 */
export const STEP_PATHS = ['/companies', '/find-buyers', '/find-buyers', '/tasks', '/leads'] as const;

/** 运行还没到终态的状态：这些之外（RUNNING、排队中……）都算还在跑。 */
const TERMINAL_RUN_STATUSES = new Set(['CANCELLED', 'CANCELED', 'COMPLETED', 'DONE', 'FAILED', 'PARTIAL', 'TIMEOUT']);
const FALLBACK_DISCONNECTED_INTERVAL = 60_000;
const MAX_ACTIVE_ICPS_TO_INSPECT = 10;
const MAX_COMPANIES_FOR_COMPLETENESS = 5;

export function isFlowPath(path: string): boolean {
  return FLOW_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/** 页面在关键操作成功后调用：进度浮窗会立刻重新取数。 */
export function notifyChainChanged(): void {
  window.dispatchEvent(new Event(CHAIN_CHANGED_EVENT));
}

const step = ref(1);
const activeIcpId = ref<null | string>(null);
const latestRunId = ref<null | string>(null);
const running = ref(false);
/** 至少取到一次数据后才显示浮窗，免得先画在第 1 步再跳走。 */
const loaded = ref(false);
let unsubscribeSse: (() => void) | null = null;
let fallbackTask: VisibilityTaskHandle | null = null;
let requestSeq = 0;

function asArray<T>(value: T[] | { data?: T[] } | null | undefined): T[] {
  if (Array.isArray(value)) return value;
  const inner = (value as { data?: T[] } | undefined)?.data;
  return Array.isArray(inner) ? inner : [];
}

function unwrap<T>(value: T | { data?: T } | null | undefined): T | null {
  if (!value || typeof value !== 'object') return null;
  if ('data' in value && value.data !== undefined) return value.data ?? null;
  return value as T;
}

function isRunningStatus(status?: string | null): boolean {
  return !TERMINAL_RUN_STATUSES.has(String(status ?? '').toUpperCase());
}

async function refresh(): Promise<void> {
  const request = ++requestSeq;
  const [companiesRes, icpsRes] = await Promise.allSettled([
    gainosApi.companies({ silentErrorToast: true }),
    gainosApi.icps(),
  ]);
  if (request !== requestSeq) return;
  const companyRows = asArray(companiesRes.status === 'fulfilled' ? companiesRes.value : null);
  const icpRows = asArray(icpsRes.status === 'fulfilled' ? icpsRes.value : null);
  const activeIcps = icpRows.filter((icp) => icp.status === 'ACTIVE');

  // 只要工作空间内已有生效中的买家画像（包括通过关联卖家建档并激活的画像），就直接进入第 3–5 步判定，
  // 不因主建档或关联卖家仍处于 DRAFT/REVIEW 而误停在第 1 步。
  if (activeIcps.length > 0) {
    const scopedIcps = activeIcps.slice(0, MAX_ACTIVE_ICPS_TO_INSPECT);
    const [tasksRes, ...planResults] = await Promise.allSettled([
      gainosApi.acquisitionTasks(),
      ...scopedIcps.map((icp) => gainosApi.queryPlans(icp.id)),
    ]);
    if (request !== requestSeq) return;

    const allTasks: AcquisitionTaskView[] =
      tasksRes.status === 'fulfilled' ? asArray(tasksRes.value) : [];
    const tasksReady = tasksRes.status === 'fulfilled';
    const runsByIcp = new Map<string, TaskRunView[]>();
    const activeIcpIds = new Set(scopedIcps.map((icp) => icp.id));
    for (const task of allTasks) {
      const targetIcpId =
        task.icpId && activeIcpIds.has(task.icpId)
          ? task.icpId
          : !task.icpId && scopedIcps.length === 1
            ? scopedIcps[0]!.id
            : null;
      if (!targetIcpId) continue;
      const bucket = runsByIcp.get(targetIcpId) ?? [];
      bucket.push(...(task.runs ?? []));
      runsByIcp.set(targetIcpId, bucket);
    }

    let bestStep = 3;
    let bestIcpId = scopedIcps[0]!.id;
    let bestIcpLatestAt = -1;
    const allActiveRuns: TaskRunView[] = [];

    scopedIcps.forEach((icp, index) => {
      const planRes = planResults[index];
      const icpRuns = runsByIcp.get(icp.id) ?? [];
      allActiveRuns.push(...icpRuns);
      const progress: AcquisitionProgress = {
        plans: planRes?.status === 'fulfilled' ? asArray(planRes.value) : undefined,
        runs: tasksReady ? icpRuns : undefined,
      };
      const candidateStep = acquisitionStep(progress);
      const latestAt = icpRuns.reduce(
        (max, run) => Math.max(max, Date.parse(run.startedAt ?? '') || 0),
        0,
      );
      if (
        candidateStep > bestStep ||
        (candidateStep === bestStep && latestAt > bestIcpLatestAt)
      ) {
        bestStep = candidateStep;
        bestIcpId = icp.id;
        bestIcpLatestAt = latestAt;
      }
    });

    const sortedRuns = [...allActiveRuns].sort(
      (a, b) => (Date.parse(b.startedAt ?? '') || 0) - (Date.parse(a.startedAt ?? '') || 0),
    );
    const activeRunning = sortedRuns.find((run) => isRunningStatus(run?.status));
    const latestRun = activeRunning ?? sortedRuns[0];
    setProgress(
      bestStep,
      bestIcpId,
      latestRun?.runId ?? null,
      Boolean(activeRunning),
    );
    return;
  }

  // 第 1–2 步：任一公司档案已确认、已创建过画像初稿，或已有已核准事实即视为跨过第 1 步。
  const hasReadyProfile =
    companyRows.some((company) => company.status === 'ACTIVE') || icpRows.length > 0;
  if (hasReadyProfile) {
    setProgress(2, null, null, false);
    return;
  }

  const companyIds = companyRows
    .map((company) => company.id)
    .filter((id): id is string => Boolean(id))
    .slice(0, MAX_COMPANIES_FOR_COMPLETENESS);
  if (companyIds.length > 0) {
    const completenessRes = await Promise.allSettled(
      companyIds.map((id) => gainosApi.companyCompleteness(id)),
    );
    if (request !== requestSeq) return;
    const anyApprovedFacts = completenessRes.some(
      (res) =>
        res.status === 'fulfilled' &&
        (unwrap<CompanyCompleteness>(res.value)?.approvedClaims ?? 0) > 0,
    );
    if (anyApprovedFacts) {
      setProgress(2, null, null, false);
      return;
    }
  }

  setProgress(1, null, null, false);
}

function setProgress(next: number, icpId: null | string, runId: null | string, isRunning: boolean): void {
  step.value = next;
  activeIcpId.value = icpId;
  latestRunId.value = runId;
  running.value = isRunning;
  loaded.value = true;
}

/** 正在使用这份数据的浮窗实例数：布局重挂时会出现旧实例还没卸载、新实例已挂上的瞬间，按实例计数避免互相拆台。 */
let users = 0;

function start(): void {
  users += 1;
  if (users > 1) return;
  void refresh();
  if (!unsubscribeSse) {
    unsubscribeSse = realtimeEventBus.subscribe(
      ['discovery.progress', 'document.status', 'enrichment.ready'],
      () => void refresh(),
    );
  }
  if (!fallbackTask) {
    fallbackTask = realtimeEventBus.registerVisibilityTask({
      intervalMs: null,
      disconnectedIntervalMs: FALLBACK_DISCONNECTED_INTERVAL,
      syncOnVisible: true,
      tick: () => refresh(),
    });
  }
  window.addEventListener(CHAIN_CHANGED_EVENT, refresh);
}

function stop(): void {
  users = Math.max(0, users - 1);
  if (users > 0) return;
  unsubscribeSse?.();
  unsubscribeSse = null;
  fallbackTask?.stop();
  fallbackTask = null;
  requestSeq += 1;
  window.removeEventListener(CHAIN_CHANGED_EVENT, refresh);
}

/** PR-UI1：主流程进度已收敛至侧栏底部轻芯片，不再占用主内容区底部高度，--gs-flow-bar-h 恒为 0px。 */
export const FLOW_BAR_HEIGHT = 0;

function writeBarHeight(height: number): void {
  document.documentElement.style.setProperty('--gs-flow-bar-h', `${height}px`);
}

function enterSpace(): void {
  writeBarHeight(0);
}
function leaveSpace(): void {
  writeBarHeight(0);
}

/** 共享的进度状态。`start` / `stop` 由进度浮窗在挂载、卸载时调用（只在主流程页面挂载）。 */
export function useMainChainProgress() {
  return {
    activeIcpId,
    barHeight: FLOW_BAR_HEIGHT,
    enterSpace,
    latestRunId,
    leaveSpace,
    loaded,
    refresh,
    running,
    setSpaceHeight: writeBarHeight,
    start,
    step,
    stepCount: STEP_PATHS.length,
    stop,
  };
}
