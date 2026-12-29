<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowReactive, shallowRef, watch } from 'vue';
import { ApiError, time } from '../../api/desk';
import { canReplayOperations, operationsError, replayTarget, useOperationsApi } from '../../api/operations';

type EventView = 'quarantined' | 'queued';
type DateValue = string | null;

interface PlannerRow {
  jobId: string;
  campaignId: string;
  previousState: string | null;
  newState: string | null;
  reason: string | null;
  actorId: string | null;
  responsibleUserId: string | null;
  lastProgressAt: DateValue;
  detectedAt: DateValue;
  disposedAt: DateValue;
  inboxEventId: string | null;
  inboxStatus: string | null;
  lateSuccessAt: DateValue;
  lateSuccessAckAt: DateValue;
  lateFailureAt: DateValue;
  lateFailureCode: string | null;
  lateFailureEventAt: DateValue;
  lateFailureEventCode: string | null;
  lateFailureEventId: string | null;
}

interface EventRow {
  id: string;
  eventId: string;
  type: string | null;
  schemaVersion: number | null;
  status: string | null;
  error: string | null;
  attempts: number | null;
  generation: number | null;
  receivedAt: DateValue;
  ackedAt: DateValue;
  occurredAt: DateValue;
  quarantinedAt: DateValue;
  nextAttemptAt: DateValue;
  queuedSince?: DateValue;
}

interface EventDetail extends EventRow {
  payloadFormat: number | null;
  diagnostics: {
    payloadKind: string;
    redacted: boolean;
    redactionReason: string | null;
    keyCount: number;
    topLevelKeys: string[];
    aggregateIdKind: string;
  } | null;
  replay: {
    enabled: boolean;
    eligible: boolean;
    code: string | null;
    activeOperationId: string | null;
    queuedSince: DateValue;
  } | null;
}

interface ReplayReceipt {
  id: string;
  requestedBy: string | null;
  repairVersion: string | null;
  expectedGeneration: number | null;
  fromGeneration: number | null;
  toGeneration: number | null;
  previousStatus: string | null;
  previousAttempts: number | null;
  previousError: string | null;
  status: string | null;
  resultCode: string | null;
  attempts: number | null;
  auditId: string | null;
  createdAt: DateValue;
  completedAt: DateValue;
}

interface ReplayHistory {
  data: ReplayReceipt[];
  truncated: boolean;
  audits: { id: string; action: string; actorId: string | null; realm: string | null; at: DateValue }[];
  auditsTruncated: boolean;
}

const replayReasons = {
  DEPENDENCY_FIXED: '依赖已修复',
  PARSER_RELEASED: '解析器修复已发布',
  TRANSIENT_FAILURE: '临时故障已恢复',
} as const;
type ReplayReason = keyof typeof replayReasons;

interface ReplayIntent {
  workspaceId: string;
  eventId: string;
  body: {
    operationKey: string;
    expectedGeneration: number;
    reason: ReplayReason;
    ticketRef: string;
    repairVersion: 'passthrough-v1';
    confirmation: ReturnType<typeof replayTarget> & { confirmed: true };
  };
}

interface ReplayResult {
  id: string;
  eventId: string;
  status: string;
  resultCode: string | null;
  auditId: string;
  fromGeneration: number;
  toGeneration: number | null;
}

type ReplayAttempt =
  | { state: 'submitting'; intent: ReplayIntent }
  | { state: 'unknown'; intent: ReplayIntent; error: string }
  | { state: 'rejected'; error: string }
  | { state: 'received'; result: ReplayResult; expectedGeneration: number };

const props = defineProps<{ workspaceId: string }>();
const { active, manage, read } = useOperationsApi();

const jobId = ref('');
const planner = reactive({ rows: [] as PlannerRow[], next: null as string | null, loading: false, error: '' });
let plannerJob = '';
let plannerRequest = 0;

const view = ref<EventView>('quarantined');
const filters = reactive({ type: '', error: '', from: '', to: '' });
const events = reactive({ rows: [] as EventRow[], next: null as string | null, loading: false, error: '' });
const replayEnabled = ref<boolean | null>(null);
const eventTypes = ref<string[]>([]);
const typeOptions = computed(() => [...new Set([...eventTypes.value, filters.type].filter(Boolean))].sort());
let eventQuery: Record<string, string> = {};
let eventRequest = 0;

const selected = ref<string | null>(null);
const detailHeading = ref<HTMLHeadingElement | null>(null);
const eventRefreshButton = ref<HTMLButtonElement | null>(null);
const detail = ref<EventDetail | null>(null);
const history = ref<ReplayHistory | null>(null);
const detailLoading = ref(false);
const detailError = ref('');
const historyError = ref('');
const detailWorkspace = ref('');
let detailRequest = 0;
let detailTrigger: HTMLElement | null = null;

const replayForm = ref(false);
const reason = ref<ReplayReason | ''>('');
const ticket = ref('');
const validTicket = computed(() => /^[A-Za-z0-9][A-Za-z0-9._#-]{1,63}$/.test(ticket.value.trim()));
const replayDialog = ref<HTMLDialogElement | null>(null);
const replayReview = shallowRef<ReplayIntent | null>(null);
const attempts = shallowReactive(new Map<string, ReplayAttempt>());
const currentAttempt = computed(() =>
  selected.value ? attempts.get(eventPath(props.workspaceId, selected.value)) : undefined,
);
const currentResult = computed(() => {
  const attempt = currentAttempt.value;
  if (attempt?.state !== 'received') return null;
  return history.value?.data?.find((item) => item.id === attempt.result.id) ?? attempt.result;
});
const validReplayGeneration = computed(() => {
  const generation = detail.value?.generation;
  return typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 0 && generation <= 2_147_483_646
    ? generation
    : null;
});
const canReplay = computed(
  () =>
    active() &&
    canReplayOperations.value &&
    !detailLoading.value &&
    !!history.value &&
    detailWorkspace.value === props.workspaceId &&
    detail.value?.eventId === selected.value &&
    detail.value?.status === 'QUARANTINED' &&
    validReplayGeneration.value !== null &&
    detail.value.replay?.enabled === true &&
    detail.value.replay.eligible === true &&
    !detail.value.replay.activeOperationId,
);
const canStartReplay = computed(() => {
  if (!canReplay.value) return false;
  const attempt = currentAttempt.value;
  if (attempt?.state === 'submitting' || attempt?.state === 'unknown') return false;
  return attempt?.state !== 'received' || validReplayGeneration.value !== attempt.expectedGeneration;
});
const canRetryReplay = computed(() => {
  const attempt = currentAttempt.value;
  return canReplay.value && attempt?.state === 'unknown' && validReplayGeneration.value === attempt.intent.body.expectedGeneration;
});

const states: Record<string, string> = {
  PENDING: '待处理',
  RUNNING: '运行中',
  NEEDS_HUMAN: '待人工处理',
  APPLIED: '已生成业务结果',
  QUARANTINED: '隔离中',
  QUEUED: '排队中',
  SUCCEEDED: '已成功',
  FAILED: '失败',
  REJECTED: '已拒绝',
  ALREADY_APPLIED: '已处理过',
};
const auditActions: Record<string, string> = {
  'event_quarantine.view': '查看事件',
  'event_quarantine.replays.view': '查看重放历史',
  'event_quarantine.replay.queued': '重放已排队',
  'event_quarantine.replay.key_conflict': '重放操作键冲突',
  'event_quarantine.replay.already_applied': '事件已处理',
  'event_quarantine.replay.rejected': '重放被拒绝',
  'event_quarantine.replay.succeeded': '重放成功',
  'event_quarantine.replay.failed': '重放失败',
};

function state(value?: string | null) {
  return value ? (Object.hasOwn(states, value) ? states[value] : value) : '未知';
}

function dateTime(value?: DateValue) {
  return value && Number.isFinite(Date.parse(value)) ? time(value) : '—';
}

function errorCode(value?: string | null) {
  if (!value) return '—';
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : '旧记录未提供标准错误码';
}

function workspacePath() {
  return '/workspaces/' + encodeURIComponent(props.workspaceId);
}

function eventPath(workspaceId: string, eventId: string) {
  return '/workspaces/' + encodeURIComponent(workspaceId) + '/event-quarantine/' + encodeURIComponent(eventId);
}

function replayFeedback(status: string | null) {
  if (status === 'QUEUED') return '重放已排队，等待后台处理。';
  if (status === 'SUCCEEDED') return '原事件重放成功。';
  if (status === 'ALREADY_APPLIED') return '原事件已经处理过，本次无需再次处理。';
  return `重放结果 · ${state(status)}`;
}

async function loadPlanner(more = false) {
  if (!active() || (more && (!planner.next || planner.loading))) return;
  const request = ++plannerRequest;
  const query: Record<string, string> = {};
  if (more && planner.next) query.after = planner.next;
  if (plannerJob) query.jobId = plannerJob;
  if (!more) {
    planner.rows = [];
    planner.next = null;
  }
  planner.loading = true;
  planner.error = '';
  try {
    const page = await read<{ items: PlannerRow[]; next: string | null }>(
      workspacePath() + '/campaign-plan-recoveries',
      query,
    );
    if (request !== plannerRequest || !active()) return;
    const known = new Set(planner.rows.map((row) => row.jobId));
    planner.rows.push(...page.items.filter((row) => !known.has(row.jobId)));
    planner.next = plannerJob ? null : page.next;
  } catch (err) {
    if (request === plannerRequest && active()) planner.error = operationsError(err);
  } finally {
    if (request === plannerRequest) planner.loading = false;
  }
}

function searchPlanner() {
  plannerJob = jobId.value.trim();
  void loadPlanner();
}

function closeDetail(restoreFocus = false) {
  ++detailRequest;
  resetReplayForm();
  selected.value = null;
  detailWorkspace.value = '';
  detail.value = null;
  history.value = null;
  detailLoading.value = false;
  detailError.value = historyError.value = '';
  if (restoreFocus) (detailTrigger?.isConnected ? detailTrigger : eventRefreshButton.value)?.focus();
  detailTrigger = null;
}

async function loadEvents(more = false, preserveDetail = false) {
  if (!active() || (more && (!events.next || events.loading))) return;
  const request = ++eventRequest;
  const query = { ...eventQuery };
  if (more && events.next) query.after = events.next;
  if (!more) {
    if (!preserveDetail) closeDetail();
    events.rows = [];
    events.next = null;
  }
  events.loading = true;
  events.error = '';
  try {
    const page = await read<{ data: EventRow[]; nextCursor: string | null; replayableTypes: string[]; replayEnabled: boolean }>(
      workspacePath() + '/event-quarantine',
      query,
    );
    if (request !== eventRequest || !active()) return;
    const known = new Set(events.rows.map((row) => row.id));
    events.rows.push(...page.data.filter((row) => !known.has(row.id)));
    events.next = page.nextCursor;
    replayEnabled.value = page.replayEnabled ?? null;
    eventTypes.value = [
      ...new Set([
        ...eventTypes.value,
        ...(page.replayableTypes ?? []),
        ...page.data.flatMap((row) => (row.type ? [row.type] : [])),
      ]),
    ];
  } catch (err) {
    if (request === eventRequest && active()) events.error = operationsError(err);
  } finally {
    if (request === eventRequest) events.loading = false;
  }
}

function searchEvents() {
  const query: Record<string, string> = { view: view.value };
  const error = filters.error.trim().toUpperCase();
  if (filters.type) query.type = filters.type;
  if (error) query.error = error;
  const from = filters.from ? new Date(filters.from) : null;
  const to = filters.to ? new Date(filters.to) : null;
  if (
    (from && !Number.isFinite(from.getTime())) ||
    (to && !Number.isFinite(to.getTime())) ||
    (from && to && from > to)
  ) {
    ++eventRequest;
    closeDetail();
    events.rows = [];
    events.next = null;
    events.loading = false;
    events.error = '请输入有效的隔离时间范围，且开始时间不得晚于结束时间。';
    return;
  }
  if (from) query.from = from.toISOString();
  if (to) query.to = to.toISOString();
  eventQuery = query;
  void loadEvents();
}

function changeView(next: EventView) {
  if (next === view.value) return;
  view.value = next;
  searchEvents();
}

function openDetail(eventId: string, event: MouseEvent) {
  if (!active()) return;
  closeDetail();
  detailTrigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  selected.value = eventId;
  void refreshDetail(true);
}

async function refreshDetail(focus = false) {
  const eventId = selected.value;
  const workspaceId = props.workspaceId;
  if (!eventId || !active()) return;
  resetReplayForm();
  const request = ++detailRequest;
  detail.value = null;
  detailWorkspace.value = '';
  history.value = null;
  detailError.value = historyError.value = '';
  detailLoading.value = true;
  if (focus) {
    void nextTick(() => {
      if (request === detailRequest) detailHeading.value?.focus();
    });
  }
  const path = eventPath(workspaceId, eventId);
  const [one, replays] = await Promise.allSettled([read<EventDetail>(path), read<ReplayHistory>(path + '/replays')]);
  if (request !== detailRequest || !active() || workspaceId !== props.workspaceId || selected.value !== eventId) return;
  if (one.status === 'fulfilled' && one.value.eventId === eventId) {
    detail.value = one.value;
    detailWorkspace.value = workspaceId;
  } else detailError.value = operationsError(one.status === 'rejected' ? one.reason : new ApiError(502));
  if (replays.status === 'fulfilled') history.value = replays.value;
  else historyError.value = operationsError(replays.reason);
  const attempt = attempts.get(path);
  // A later generation supersedes the uncertain request. Never reuse its key for
  // the new generation, and retain it if either part of the readback failed.
  if (attempt?.state === 'unknown' && history.value && detail.value?.eventId === eventId &&
      typeof detail.value.generation === 'number' && detail.value.generation > attempt.intent.body.expectedGeneration) {
    attempts.delete(path);
  }
  detailLoading.value = false;
}

function closeReplayReview() {
  replayDialog.value?.close();
  replayReview.value = null;
}

function resetReplayForm() {
  closeReplayReview();
  replayForm.value = false;
  reason.value = '';
  ticket.value = '';
}

function showReplayReview(intent: ReplayIntent) {
  replayReview.value = intent;
  void nextTick(() => {
    if (replayReview.value === intent && !replayDialog.value?.open) replayDialog.value?.showModal();
  });
}

function prepareReplay() {
  const eventId = selected.value;
  const generation = validReplayGeneration.value;
  if (!canStartReplay.value || !replayForm.value || !eventId || generation === null || !reason.value || !validTicket.value)
    return;
  const workspaceId = props.workspaceId;
  showReplayReview({
    workspaceId,
    eventId,
    body: {
      operationKey: crypto.randomUUID(),
      expectedGeneration: generation,
      reason: reason.value,
      ticketRef: ticket.value.trim(),
      repairVersion: 'passthrough-v1',
      confirmation: { ...replayTarget(workspaceId, eventId, generation), confirmed: true },
    },
  });
}

function reviewRetry() {
  const attempt = currentAttempt.value;
  if (canRetryReplay.value && attempt?.state === 'unknown') showReplayReview(attempt.intent);
}

async function confirmReplay() {
  const intent = replayReview.value;
  if (
    !intent ||
    !canReplay.value ||
    intent.workspaceId !== props.workspaceId ||
    intent.eventId !== selected.value ||
    intent.body.expectedGeneration !== validReplayGeneration.value
  ) {
    return;
  }
  const attempt = currentAttempt.value;
  if (attempt?.state === 'unknown' ? attempt.intent !== intent : !canStartReplay.value) return;
  const path = eventPath(intent.workspaceId, intent.eventId);
  attempts.set(path, { state: 'submitting', intent });
  resetReplayForm();
  detailHeading.value?.focus();
  try {
    const result = await manage<ReplayResult>(path + '/replays', intent.body);
    if (result.eventId !== intent.eventId) throw new ApiError(502);
    if (active()) attempts.set(path, { state: 'received', result, expectedGeneration: intent.body.expectedGeneration });
  } catch (error) {
    if (!active()) return;
    const message = operationsError(error);
    const uncertain = !(error instanceof ApiError) || error.status >= 500 || error.status === 408;
    attempts.set(path, uncertain ? { state: 'unknown', intent, error: message } : { state: 'rejected', error: message });
  }
  if (active() && intent.workspaceId === props.workspaceId && intent.eventId === selected.value) {
    void refreshDetail();
    void loadEvents(false, true);
  }
}

function reset() {
  ++plannerRequest;
  ++eventRequest;
  closeDetail();
  Object.assign(planner, { rows: [], next: null, loading: false, error: '' });
  Object.assign(events, { rows: [], next: null, loading: false, error: '' });
  jobId.value = '';
  plannerJob = '';
  view.value = 'quarantined';
  Object.assign(filters, { type: '', error: '', from: '', to: '' });
  eventTypes.value = [];
  replayEnabled.value = null;
}

watch(
  [() => props.workspaceId, active],
  () => {
    reset();
    void loadPlanner();
    searchEvents();
  },
  { immediate: true, flush: 'sync' },
);
onBeforeUnmount(reset);
</script>

<template>
  <div v-if="active()" class="stack recovery" data-testid="recovery-queue">
    <section class="panel pad stack" aria-labelledby="recovery-planner-title" data-testid="recovery-planner">
      <div>
        <h2 id="recovery-planner-title">规划作业恢复</h2>
        <p>后台自动处置超时作业，此处仅供查询。留空可查看没有指定负责人的处置记录。</p>
      </div>
      <form class="filters" @submit.prevent="searchPlanner">
        <label class="field"
          >作业 ID
          <input v-model="jobId" maxlength="36" placeholder="输入完整作业 ID" data-testid="recovery-planner-job-id" />
        </label>
        <div class="controls">
          <button class="primary" type="submit" data-testid="recovery-planner-search">查询</button>
          <button
            class="small-button"
            type="button"
            :disabled="planner.loading"
            data-testid="recovery-planner-refresh"
            @click="searchPlanner"
          >
            刷新
          </button>
        </div>
      </form>
      <p v-if="planner.loading" role="status">正在读取规划恢复记录…</p>
      <p v-if="planner.error" role="alert" data-testid="recovery-planner-error">{{ planner.error }}</p>
      <p v-else-if="!planner.loading && !planner.rows.length" data-testid="recovery-planner-empty">
        没有符合条件的规划恢复记录。
      </p>
      <ul v-if="planner.rows.length" class="records">
        <li v-for="row in planner.rows" :key="row.jobId" data-testid="recovery-planner-row">
          <dl class="record-grid">
            <div>
              <dt>作业 ID</dt>
              <dd>
                <code>{{ row.jobId }}</code>
              </dd>
            </div>
            <div>
              <dt>活动 ID</dt>
              <dd>
                <code>{{ row.campaignId }}</code>
              </dd>
            </div>
            <div>
              <dt>自动处置</dt>
              <dd>
                {{ row.responsibleUserId ? '已通知负责人' : '已转入运营处置队列' }} · {{ dateTime(row.disposedAt) }}
              </dd>
            </div>
            <div>
              <dt>处置结果</dt>
              <dd>
                {{ state(row.previousState) }} → {{ state(row.newState) }} · <code>{{ errorCode(row.reason) }}</code>
              </dd>
            </div>
          </dl>
          <details class="subrecord">
            <summary data-testid="recovery-planner-detail">处置详情</summary>
            <dl class="record-grid">
              <div>
                <dt>最后进展</dt>
                <dd>{{ dateTime(row.lastProgressAt) }}</dd>
              </div>
              <div>
                <dt>发现超时</dt>
                <dd>{{ dateTime(row.detectedAt) }}</dd>
              </div>
              <div>
                <dt>后台执行者</dt>
                <dd>
                  <code>{{ row.actorId || '—' }}</code>
                </dd>
              </div>
              <div>
                <dt>负责人 ID</dt>
                <dd>
                  <code>{{ row.responsibleUserId || '—' }}</code>
                </dd>
              </div>
              <div>
                <dt>收件事件 ID</dt>
                <dd>
                  <code>{{ row.inboxEventId || '—' }}</code>
                </dd>
              </div>
              <div>
                <dt>收件处理状态</dt>
                <dd>{{ state(row.inboxStatus) }}</dd>
              </div>
              <div>
                <dt>迟到成功回调</dt>
                <dd>{{ dateTime(row.lateSuccessAt) }}</dd>
              </div>
              <div>
                <dt>迟到成功确认</dt>
                <dd>{{ dateTime(row.lateSuccessAckAt) }}</dd>
              </div>
              <div>
                <dt>迟到失败回调</dt>
                <dd>
                  {{ dateTime(row.lateFailureAt) }} · <code>{{ errorCode(row.lateFailureCode) }}</code>
                </dd>
              </div>
              <div>
                <dt>迟到失败事件</dt>
                <dd>
                  {{ dateTime(row.lateFailureEventAt) }} · <code>{{ errorCode(row.lateFailureEventCode) }}</code>
                </dd>
              </div>
              <div v-if="row.lateFailureEventId">
                <dt>迟到失败事件 ID</dt>
                <dd>
                  <code>{{ row.lateFailureEventId }}</code>
                </dd>
              </div>
            </dl>
          </details>
        </li>
      </ul>
      <button
        v-if="planner.next"
        class="small-button more"
        type="button"
        :disabled="planner.loading"
        data-testid="recovery-planner-more"
        @click="loadPlanner(true)"
      >
        加载更多规划记录
      </button>
    </section>

    <section class="panel pad stack" aria-labelledby="recovery-event-title" data-testid="recovery-events">
      <div>
        <h2 id="recovery-event-title">事件隔离队列</h2>
        <p>查看待处理事件、排队状态和历史结果。平台超管可对符合条件的隔离事件按原单重放。</p>
      </div>
      <p v-if="(detail?.replay?.enabled ?? replayEnabled) === false" role="status" data-testid="recovery-replay-disabled">
        后台重放功能已停用。
      </p>
      <div class="controls" role="group" aria-label="队列状态">
        <button
          :class="view === 'quarantined' ? 'primary' : 'small-button'"
          type="button"
          :aria-pressed="view === 'quarantined'"
          data-testid="recovery-event-quarantined"
          @click="changeView('quarantined')"
        >
          待处理（隔离中）
        </button>
        <button
          :class="view === 'queued' ? 'primary' : 'small-button'"
          type="button"
          :aria-pressed="view === 'queued'"
          data-testid="recovery-event-queued"
          @click="changeView('queued')"
        >
          排队重放
        </button>
      </div>
      <form class="filters" @submit.prevent="searchEvents">
        <label class="field"
          >事件类型
          <select v-model="filters.type" data-testid="recovery-event-type">
            <option value="">全部类型</option>
            <option v-for="type in typeOptions" :key="type" :value="type">{{ type }}</option>
          </select>
        </label>
        <label class="field"
          >错误码
          <input
            v-model="filters.error"
            maxlength="64"
            placeholder="如 PROJECTION_FAILED"
            data-testid="recovery-event-error-code"
          />
        </label>
        <label class="field"
          >隔离开始时间
          <input v-model="filters.from" type="datetime-local" data-testid="recovery-event-from" />
        </label>
        <label class="field"
          >隔离结束时间
          <input v-model="filters.to" type="datetime-local" data-testid="recovery-event-to" />
        </label>
        <div class="controls">
          <button class="primary" type="submit" data-testid="recovery-event-search">筛选</button>
          <button
            ref="eventRefreshButton"
            class="small-button"
            type="button"
            :disabled="events.loading"
            data-testid="recovery-event-refresh"
            @click="searchEvents"
          >
            刷新
          </button>
        </div>
      </form>
      <p v-if="events.loading" role="status">正在读取事件…</p>
      <p v-if="events.error" role="alert" data-testid="recovery-event-error">{{ events.error }}</p>
      <p v-else-if="!events.loading && !events.rows.length" data-testid="recovery-event-empty">
        没有符合条件的事件。
      </p>
      <ul v-if="events.rows.length" class="records">
        <li v-for="row in events.rows" :key="row.id" data-testid="recovery-event-row">
          <div class="row-head">
            <strong
              ><code>{{ row.eventId }}</code></strong
            >
            <button
              class="small-button"
              type="button"
              :aria-expanded="selected === row.eventId"
              :aria-controls="selected === row.eventId ? 'recovery-event-detail' : undefined"
              data-testid="recovery-event-open"
              @click="openDetail(row.eventId, $event)"
            >
              查看详情
            </button>
          </div>
          <dl class="record-grid">
            <div>
              <dt>事件类型</dt>
              <dd>
                {{ row.type || '未知' }}<span v-if="row.schemaVersion != null"> · v{{ row.schemaVersion }}</span>
              </dd>
            </div>
            <div>
              <dt>原始错误码</dt>
              <dd>
                <code>{{ errorCode(row.error) }}</code>
              </dd>
            </div>
            <div>
              <dt>处理次数 / 代次</dt>
              <dd>{{ row.attempts ?? '—' }} / {{ row.generation ?? '—' }}</dd>
            </div>
            <div>
              <dt>{{ view === 'queued' ? '排队开始' : '隔离时间' }}</dt>
              <dd>{{ dateTime(view === 'queued' ? row.queuedSince : row.quarantinedAt) }}</dd>
            </div>
            <div>
              <dt>确认收件</dt>
              <dd>{{ dateTime(row.ackedAt) }}</dd>
            </div>
          </dl>
        </li>
      </ul>
      <button
        v-if="events.next"
        class="small-button more"
        type="button"
        :disabled="events.loading"
        data-testid="recovery-event-more"
        @click="loadEvents(true)"
      >
        加载更多事件
      </button>

      <section
        v-if="selected"
        id="recovery-event-detail"
        class="event-detail stack"
        :aria-busy="detailLoading"
        aria-labelledby="recovery-detail-title"
        data-testid="recovery-event-detail"
      >
        <div class="row-head">
          <div>
            <h3 id="recovery-detail-title" ref="detailHeading" tabindex="-1">事件详情</h3>
            <code>{{ selected }}</code>
          </div>
          <div class="controls">
            <button
              class="small-button"
              type="button"
              :disabled="detailLoading"
              data-testid="recovery-replay-refresh"
              @click="refreshDetail()"
            >
              核对原单和历史
            </button>
            <button class="small-button" type="button" data-testid="recovery-event-close" @click="closeDetail(true)">
              收起详情
            </button>
          </div>
        </div>
        <p v-if="detailLoading" role="status">正在读取事件详情和重放历史…</p>
        <p v-if="detailError" role="alert" data-testid="recovery-event-detail-error">{{ detailError }}</p>
        <template v-if="detail">
          <dl class="record-grid">
            <div>
              <dt>事件类型</dt>
              <dd>{{ detail.type || '未知' }}</dd>
            </div>
            <div>
              <dt>格式版本</dt>
              <dd>{{ detail.schemaVersion ?? '未知' }}</dd>
            </div>
            <div>
              <dt>投影状态</dt>
              <dd>{{ state(detail.status) }}</dd>
            </div>
            <div>
              <dt>原始错误码</dt>
              <dd>
                <code>{{ errorCode(detail.error) }}</code>
              </dd>
            </div>
            <div>
              <dt>处理次数 / 代次</dt>
              <dd>{{ detail.attempts ?? '—' }} / {{ detail.generation ?? '—' }}</dd>
            </div>
            <div>
              <dt>发生时间</dt>
              <dd>{{ dateTime(detail.occurredAt) }}</dd>
            </div>
            <div>
              <dt>收件时间</dt>
              <dd>{{ dateTime(detail.receivedAt) }}</dd>
            </div>
            <div>
              <dt>确认收件</dt>
              <dd>{{ dateTime(detail.ackedAt) }}</dd>
            </div>
            <div>
              <dt>隔离时间</dt>
              <dd>{{ dateTime(detail.quarantinedAt) }}</dd>
            </div>
            <div>
              <dt>下次后台处理</dt>
              <dd>{{ dateTime(detail.nextAttemptAt) }}</dd>
            </div>
            <div>
              <dt>载荷格式</dt>
              <dd>{{ detail.payloadFormat ?? '旧格式' }}</dd>
            </div>
          </dl>
          <div v-if="detail.diagnostics">
            <h4>脱敏诊断</h4>
            <dl class="record-grid">
              <div>
                <dt>载荷类型</dt>
                <dd>{{ detail.diagnostics.payloadKind || '未知' }}</dd>
              </div>
              <div>
                <dt>已脱敏</dt>
                <dd>
                  {{ detail.diagnostics.redacted ? '是' : '否'
                  }}<template v-if="detail.diagnostics.redacted && detail.diagnostics.redactionReason">
                    · <code>{{ errorCode(detail.diagnostics.redactionReason) }}</code></template
                  >
                </dd>
              </div>
              <div>
                <dt>顶层字段数</dt>
                <dd>{{ detail.diagnostics.keyCount ?? '未知' }}</dd>
              </div>
              <div>
                <dt>聚合 ID 格式</dt>
                <dd>{{ detail.diagnostics.aggregateIdKind || '未知' }}</dd>
              </div>
              <div v-if="detail.diagnostics.redacted === false">
                <dt>顶层字段名</dt>
                <dd>
                  <code>{{ detail.diagnostics.topLevelKeys?.join(', ') || '—' }}</code>
                </dd>
              </div>
            </dl>
          </div>
          <div v-if="detail.replay" data-testid="recovery-event-replay-status">
            <strong>后台重放状态</strong>
            <p v-if="detail.replay.activeOperationId">
              已排队，等待后台处理 · {{ dateTime(detail.replay.queuedSince) }}
            </p>
            <p v-if="!detail.replay.enabled">后台重放功能已停用</p>
            <p v-if="!detail.replay.eligible">
              事件暂不符合重放条件 · <code>{{ errorCode(detail.replay.code) }}</code>
            </p>
            <p v-else-if="detail.status === 'QUARANTINED' && validReplayGeneration === null">原单代次无效，暂无法重放。</p>
            <p v-else-if="detail.replay.enabled && !detail.replay.activeOperationId && detail.status === 'QUARANTINED'">
              符合后台重放条件
            </p>
          </div>
        </template>
        <p v-if="currentAttempt?.state === 'submitting'" role="status" data-testid="recovery-replay-pending">
          正在提交原单重放…
        </p>
        <div v-else-if="currentAttempt?.state === 'unknown'" class="stack" data-testid="recovery-replay-unknown">
          <p role="alert">重放结果尚未确认。{{ currentAttempt.error }} 请核对原单和重放历史。</p>
          <div v-if="canRetryReplay" class="controls">
            <button class="small-button" type="button" data-testid="recovery-replay-retry" @click="reviewRetry">
              核对后重试原请求
            </button>
          </div>
        </div>
        <p v-else-if="currentAttempt?.state === 'rejected'" role="alert" data-testid="recovery-replay-error">
          重放请求未通过。{{ currentAttempt.error }}
        </p>
        <div v-else-if="currentResult" role="status" class="stack" data-testid="recovery-replay-result">
          <strong>{{ replayFeedback(currentResult.status) }}</strong>
          <dl class="record-grid">
            <div>
              <dt>结果码</dt>
              <dd><code>{{ errorCode(currentResult.resultCode) }}</code></dd>
            </div>
            <div>
              <dt>代次变化</dt>
              <dd>{{ currentResult.fromGeneration ?? '—' }} → {{ currentResult.toGeneration ?? '—' }}</dd>
            </div>
            <div>
              <dt>审计 ID</dt>
              <dd><code>{{ currentResult.auditId || '—' }}</code></dd>
            </div>
          </dl>
        </div>
        <template v-if="canStartReplay">
          <div v-if="!replayForm" class="controls">
            <button class="primary" type="button" data-testid="recovery-replay-start" @click="replayForm = true">
              按原单重放
            </button>
          </div>
          <form v-else class="filters" data-testid="recovery-replay-form" @submit.prevent="prepareReplay">
            <label class="field">
              重放原因
              <select v-model="reason" required data-testid="recovery-replay-reason">
                <option value="" disabled>请选择原因</option>
                <option v-for="(label, value) in replayReasons" :key="value" :value="value">{{ label }}</option>
              </select>
            </label>
            <label class="field">
              工单号
              <input v-model="ticket" required maxlength="64" placeholder="如 OPS-2048" data-testid="recovery-replay-ticket" />
            </label>
            <div class="controls">
              <button class="primary" type="submit" :disabled="!reason || !validTicket" data-testid="recovery-replay-review">
                核对并确认
              </button>
              <button class="small-button" type="button" data-testid="recovery-replay-form-cancel" @click="resetReplayForm">
                取消
              </button>
            </div>
            <p v-if="ticket && !validTicket" role="alert">工单号须为 2–64 位，以字母或数字开头，可含点、下划线、井号及连字符。</p>
          </form>
        </template>
        <dialog
          ref="replayDialog"
          aria-labelledby="recovery-replay-confirm-title"
          data-testid="recovery-replay-confirmation"
          @cancel.prevent="closeReplayReview"
        >
          <div v-if="replayReview" class="stack">
            <h4 id="recovery-replay-confirm-title">确认按原单重放</h4>
            <dl class="record-grid">
              <div><dt>企业空间</dt><dd><code>{{ replayReview.workspaceId }}</code></dd></div>
              <div><dt>原事件</dt><dd><code>{{ replayReview.eventId }}</code></dd></div>
              <div><dt>原单代次</dt><dd>{{ replayReview.body.expectedGeneration }}</dd></div>
              <div><dt>重放原因</dt><dd>{{ replayReasons[replayReview.body.reason] }}</dd></div>
              <div><dt>工单号</dt><dd><code>{{ replayReview.body.ticketRef }}</code></dd></div>
            </dl>
            <p>{{ replayReview.body.confirmation.consequence }}</p>
            <div class="controls">
              <button class="small-button" type="button" autofocus data-testid="recovery-replay-cancel" @click="closeReplayReview">
                取消
              </button>
              <button class="primary" type="button" :disabled="!canReplay" data-testid="recovery-replay-confirm" @click="confirmReplay">
                确认重放
              </button>
            </div>
          </div>
        </dialog>
        <p v-if="historyError" role="alert" data-testid="recovery-event-history-error">
          重放历史读取失败 · {{ historyError }}
        </p>
        <template v-if="history">
          <h4>重放记录</h4>
          <p v-if="!history.data?.length" data-testid="recovery-replay-empty">还没有重放记录。</p>
          <ul v-else class="records">
            <li v-for="item in history.data" :key="item.id" data-testid="recovery-replay-row">
              <dl class="record-grid">
                <div>
                  <dt>发起时间</dt>
                  <dd>{{ dateTime(item.createdAt) }}</dd>
                </div>
                <div>
                  <dt>完成时间</dt>
                  <dd>{{ dateTime(item.completedAt) }}</dd>
                </div>
                <div>
                  <dt>运营人员</dt>
                  <dd>
                    <code>{{ item.requestedBy || '—' }}</code>
                  </dd>
                </div>
                <div>
                  <dt>修复版本</dt>
                  <dd>
                    <code>{{ item.repairVersion || '—' }}</code>
                  </dd>
                </div>
                <div>
                  <dt>重放状态</dt>
                  <dd>{{ state(item.status) }}</dd>
                </div>
                <div>
                  <dt>结果码</dt>
                  <dd>
                    <code>{{ errorCode(item.resultCode) }}</code>
                  </dd>
                </div>
                <div>
                  <dt>代次变化</dt>
                  <dd>
                    {{ item.fromGeneration ?? '—' }} → {{ item.toGeneration ?? '—' }}（预期
                    {{ item.expectedGeneration ?? '—' }}）
                  </dd>
                </div>
                <div>
                  <dt>处理次数</dt>
                  <dd>{{ item.attempts ?? '—' }}</dd>
                </div>
                <div>
                  <dt>重放前状态</dt>
                  <dd>
                    {{ state(item.previousStatus) }} · <code>{{ errorCode(item.previousError) }}</code>
                  </dd>
                </div>
                <div>
                  <dt>重放前处理次数</dt>
                  <dd>{{ item.previousAttempts ?? '—' }}</dd>
                </div>
                <div>
                  <dt>审计 ID</dt>
                  <dd>
                    <code>{{ item.auditId || '—' }}</code>
                  </dd>
                </div>
              </dl>
            </li>
          </ul>
          <p v-if="history.truncated">重放记录只显示最近 100 条。</p>
          <h4>查看与操作审计</h4>
          <p v-if="!history.audits?.length">还没有审计记录。</p>
          <ul v-else class="records">
            <li v-for="item in history.audits" :key="item.id" data-testid="recovery-audit-row">
              <dl class="record-grid">
                <div>
                  <dt>执行时间</dt>
                  <dd>{{ dateTime(item.at) }}</dd>
                </div>
                <div>
                  <dt>动作</dt>
                  <dd>{{ Object.hasOwn(auditActions, item.action) ? auditActions[item.action] : '事件隔离审计' }}</dd>
                </div>
                <div>
                  <dt>执行者</dt>
                  <dd>
                    <code>{{ item.actorId || '—' }}</code>
                  </dd>
                </div>
                <div>
                  <dt>审计 ID</dt>
                  <dd>
                    <code>{{ item.id }}</code>
                  </dd>
                </div>
              </dl>
            </li>
          </ul>
          <p v-if="history.auditsTruncated">审计记录只显示最近 100 条。</p>
        </template>
      </section>
    </section>
  </div>
</template>

<style scoped>
.recovery {
  overflow-wrap: anywhere;
}
.recovery h2,
.recovery h3,
.recovery h4,
.recovery p {
  margin: 0;
}
.recovery h2 + p {
  margin-top: 6px;
  color: var(--muted);
}
.filters {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 205px), 1fr));
  gap: 12px;
  align-items: end;
}
.filters select {
  width: 100%;
  min-width: 0;
  padding: 10px 12px;
  color: inherit;
  background: var(--sheet);
  border: 1px solid #b4c4ce;
  border-radius: 7px;
  font: inherit;
}
.controls {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.records {
  margin: 0;
  padding: 0;
  list-style: none;
}
.records > li {
  border-top: 1px solid var(--edge);
  padding: 12px 0;
}
.records > li:last-child {
  padding-bottom: 0;
}
.record-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 185px), 1fr));
  gap: 10px 16px;
  margin: 0;
}
.record-grid dt {
  color: var(--muted);
  font-size: 13px;
}
.record-grid dd {
  margin: 2px 0 0;
}
.row-head {
  display: flex;
  justify-content: space-between;
  gap: 8px 16px;
  flex-wrap: wrap;
  align-items: start;
}
.records .row-head {
  margin-bottom: 10px;
}
.subrecord {
  margin-top: 12px;
}
.subrecord summary {
  color: var(--accent);
  cursor: pointer;
  width: fit-content;
}
.subrecord[open] summary,
h4 + .record-grid {
  margin-bottom: 6px;
}
.more {
  justify-self: start;
}
.event-detail {
  border: 1px solid var(--edge);
  border-radius: 8px;
  padding: 14px;
}
.recovery dialog {
  box-sizing: border-box;
  width: min(510px, 92vw);
  padding: 24px;
  border: 1px solid var(--edge);
  border-radius: 8px;
  color: var(--ink);
  background: var(--sheet);
  overflow-wrap: anywhere;
}
.recovery dialog::backdrop {
  background: #142b4160;
}
.recovery [role='alert'] {
  color: var(--alert);
}
</style>
