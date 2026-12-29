<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { activeUserId } from '../../api/admin';
import { ApiError, time } from '../../api/desk';
import { canReviewDispatch, resourceError } from '../../api/resources';
import {
  useWorkspaceResourceApi, type DispatchAction, type DispatchReceipt,
  type DispatchReview, type DispatchView,
} from '../../api/resource-workspace';

const props = defineProps<{ workspaceId: string }>();
const workspaceId = props.workspaceId;
const api = useWorkspaceResourceApi(workspaceId);
const canReview = computed(() => props.workspaceId === workspaceId && canReviewDispatch.value && !!activeUserId.value);

const tabs: Record<DispatchView, string> = {
  open: '待处置', abandoned: '放弃记录', receipts: '异常回执',
};
const actionLabels = {
  claim: '认领', recheck: '安排重查', 'authorize-resume': '授权恢复', abandon: '放弃待核并解锁',
};
const receiptReasons: Record<string, string> = {
  LATE_ADMISSION: '迟到受理', LATE_REJECTION: '迟到拒绝', LATE_COMPLETION: '迟到完成',
  BINDING_CONFLICT: '原单绑定冲突', RESULT_CONFLICT: '结果冲突', EVENT_CHANGED: '事件内容变化',
  UNVERIFIED_ORIGIN: '原单来源待核实', LEGACY_UNPROVEN: '历史记录缺少证明',
};
const reviewReasons: Record<string, string> = {
  NOT_SEEN: '引擎未查到原请求',
  LOOKUP_UNAVAILABLE: '引擎回执暂不可核对',
  BINDING_CONFLICT: '回执与原任务绑定冲突',
};
type Confirmation = Exclude<DispatchAction['action'], 'claim'>;
const view = ref<DispatchView>('open');
const reviews = shallowRef<DispatchReview[]>([]);
const receipts = shallowRef<DispatchReceipt[]>([]);
const cursor = ref<string | null>(null);
const loaded = ref(false);
const needsRefresh = ref(false);
const selected = shallowRef<{ row: DispatchReview; action: Confirmation }>();
const reason = ref('');
const originalBindingVerified = ref(false);
const v4KeyRetained = ref(false);
const noDeletionOrPurge = ref(false);
const senderStoppedVerified = ref(false);
const readError = ref('');
const writeError = ref('');
const feedback = ref('');
const busy = ref(false);
const loading = ref(false);
let scope = 0;

const reasonValid = computed(() => {
  const value = reason.value.trim();
  return !!value && value.length <= 500 && !/[\p{Cc}\p{Cf}]/u.test(value);
});
const resumeVerified = computed(() =>
  originalBindingVerified.value && v4KeyRetained.value && noDeletionOrPurge.value,
);
const cannotAct = computed(() => loading.value || busy.value || needsRefresh.value || !loaded.value);
const canConfirm = computed(() => {
  if (!selected.value || cannotAct.value || !canReview.value) return false;
  switch (selected.value.action) {
    case 'authorize-resume': return resumeVerified.value;
    case 'recheck': return senderStoppedVerified.value;
    case 'abandon': return reasonValid.value;
  }
});

function isCurrent(expected: number) {
  return scope === expected && canReview.value && api.active();
}

function clearConfirmation() {
  selected.value = undefined;
  reason.value = '';
  originalBindingVerified.value = false;
  v4KeyRetained.value = false;
  noDeletionOrPurge.value = false;
  senderStoppedVerified.value = false;
}

function clearRows() {
  reviews.value = receipts.value = [];
  loaded.value = false;
  cursor.value = null;
}

async function load(more = false) {
  if (!canReview.value || !api.active() || loading.value || selected.value) return;
  if (more && (!cursor.value || needsRefresh.value)) return;
  const current = scope;
  const currentView = view.value;
  const after = more ? cursor.value : null;
  if (!more) clearRows();
  loading.value = true;
  readError.value = '';
  try {
    if (currentView === 'receipts') {
      const page = await api.receipts(after);
      if (!isCurrent(current)) return;
      receipts.value = more ? receipts.value.concat(page.data) : page.data;
      cursor.value = page.nextCursor;
    } else {
      const page = await api.reviews(currentView, after);
      if (!isCurrent(current)) return;
      reviews.value = more ? reviews.value.concat(page.data) : page.data;
      cursor.value = page.nextCursor;
    }
    loaded.value = true;
    needsRefresh.value = false;
  } catch (error) {
    if (!isCurrent(current)) return;
    if (error instanceof ApiError && [401, 403].includes(error.status)) clearRows();
    readError.value = '读取复核记录失败。' + resourceError(error);
  } finally {
    if (isCurrent(current)) loading.value = false;
  }
}

function refresh() {
  feedback.value = writeError.value = '';
  void load();
}

function ownsReview(row: DispatchReview) {
  return !!row.claimedBy && row.claimedBy === activeUserId.value;
}

function unresolved(row: DispatchReview) {
  return !row.closedAt && !row.run.engineRunId &&
    ['DISPATCHING', 'VERIFYING', 'REVIEW'].includes(row.run.dispatchState);
}

function sendHeld(row: DispatchReview) {
  return row.reason === 'SEND_LEASE_EXPIRED' || row.run.dispatchError === 'SEND_LEASE_EXPIRED';
}

function allows(row: DispatchReview, action: DispatchAction['action']) {
  if (!unresolved(row)) return false;
  if (action === 'abandon') return row.canAbandon && !sendHeld(row);
  if (row.claimedBy && !ownsReview(row)) return false;
  if (action === 'claim') return !row.claimedBy;
  if (action === 'recheck') return !sendHeld(row) || ownsReview(row);
  return ownsReview(row) && !sendHeld(row) && !row.authorizedAt && row.run.dispatchState === 'REVIEW'
    && row.run.misses >= 2 && row.run.dispatchError === 'NOT_SEEN'
    && !!row.run.effectiveAttemptId && !!row.run.engineRequestSha256;
}

function canActOn(row: DispatchReview, action: DispatchAction['action']) {
  return canReview.value && api.active() && view.value === 'open' && !cannotAct.value &&
    reviews.value.includes(row) && allows(row, action);
}

function choose(row: DispatchReview, action: DispatchAction['action']) {
  if (selected.value || !canActOn(row, action)) return;
  feedback.value = writeError.value = '';
  const expectedVersion = row.run.dispatchVersion;
  if (action === 'claim' || (action === 'recheck' && !sendHeld(row))) {
    void submit(row, { action, expectedVersion });
    return;
  }
  clearConfirmation();
  selected.value = { row, action };
}

function confirm() {
  const choice = selected.value;
  if (!choice || !canConfirm.value) return;
  const expectedVersion = choice.row.run.dispatchVersion;
  switch (choice.action) {
    case 'abandon':
      return submit(choice.row, { action: choice.action, expectedVersion, reason: reason.value.trim() });
    case 'recheck':
      return submit(choice.row, { action: choice.action, expectedVersion, senderStoppedVerified: true });
    case 'authorize-resume':
      return submit(choice.row, {
        action: choice.action, expectedVersion,
        originalBindingVerified: true, v4KeyRetained: true, noDeletionOrPurge: true,
      });
  }
}

async function submit(row: DispatchReview, body: DispatchAction) {
  if (!canActOn(row, body.action) || body.expectedVersion !== row.run.dispatchVersion) return;
  // Closing the confirmation before sending prevents a second submission from the same choice.
  clearConfirmation();
  busy.value = true;
  needsRefresh.value = true;
  const current = scope;
  try {
    const result = await api.act(row.taskRunId, body);
    if (!isCurrent(current)) return;
    if (result.taskRunId !== row.taskRunId || result.dispatchVersion !== body.expectedVersion + 1) throw new Error();
    const messages = {
      claim: '已认领。',
      recheck: '已安排回执重查。可稍后刷新查看结果。',
      'authorize-resume': '已记录恢复授权。原发起人可在工作台按条件恢复。',
      abandon: '已放弃待核并解锁。可在放弃记录中核对。',
    };
    feedback.value = '原任务 ' + row.taskRunId + ' · ' + messages[body.action];
    await load();
  } catch (error) {
    if (!isCurrent(current)) return;
    clearRows();
    const uncertain = !(error instanceof ApiError) || error.status === 408 || error.status >= 500;
    writeError.value = uncertain
      ? '原任务 ' + row.taskRunId + ' 的操作结果待核对。请刷新原单及历史记录。'
      : '操作失败，请刷新核对原单状态和版本。' + resourceError(error);
  } finally {
    if (isCurrent(current)) busy.value = false;
  }
}

function changeView(next: DispatchView) {
  if (!busy.value && !selected.value) view.value = next;
}

watch([canReview, activeUserId], () => {
  if (view.value === 'open') reset();
  else view.value = 'open';
}, { flush: 'sync' });
watch(view, reset, { immediate: true, flush: 'sync' });

function reset() {
  scope++;
  clearConfirmation();
  clearRows();
  busy.value = loading.value = needsRefresh.value = false;
  feedback.value = readError.value = writeError.value = '';
  void load();
}
</script>

<template>
  <section v-if="canReview" class="panel pad stack dispatch-reviews" data-testid="dispatch-reviews"
    :data-workspace-id="workspaceId" :aria-busy="loading || busy">
    <h3>寻源任务复核</h3>
    <p class="dispatch-muted">每项操作只影响当前企业的这一笔原任务。</p>
    <div class="dispatch-toolbar" role="group" aria-label="任务复核记录类型">
      <button v-for="(label, key) in tabs" :key="key" type="button" class="small-button"
        :aria-pressed="view === key" :data-testid="'dispatch-view-' + key" :disabled="busy || !!selected"
        @click="changeView(key)">{{ label }}</button>
      <button type="button" class="small-button" data-testid="dispatch-review-refresh"
        :disabled="busy || loading || !!selected" @click="refresh">{{ loading ? '读取中…' : '重新读取' }}</button>
    </div>
    <p v-if="feedback" role="status" data-testid="dispatch-review-feedback">{{ feedback }}</p>
    <p v-if="writeError" role="alert" data-testid="dispatch-review-write-error">{{ writeError }}</p>
    <p v-if="readError" role="alert" data-testid="dispatch-review-read-error">{{ readError }}</p>
    <p v-if="loaded && !reviews.length && !receipts.length">当前没有记录。</p>

    <article v-for="row in reviews" :key="row.taskRunId" class="dispatch-record stack"
      data-testid="dispatch-review-row" :data-task-run-id="row.taskRunId" :data-dispatch-version="row.run.dispatchVersion">
      <h4>原任务运行 <code>{{ row.taskRunId }}</code></h4>
      <div class="dispatch-toolbar">
        <span v-if="row.lateAcceptedAt">放弃后迟到受理 · {{ time(row.lateAcceptedAt) }} · {{ row.lateEngineStatus }}</span>
        <span v-else-if="row.abandonedAt">已放弃待核 · {{ time(row.abandonedAt) }}</span>
        <span v-else-if="sendHeld(row)">发送超时且未收到回执，原任务仍占用。</span>
        <span v-else-if="row.run.dispatchError && reviewReasons[row.run.dispatchError]">{{ reviewReasons[row.run.dispatchError] }}</span>
        <span v-else>待核处置 · {{ time(row.openedAt) }}</span>
        <span>版本 {{ row.run.dispatchVersion }}</span>
      </div>
      <p v-if="row.lateAcceptedAt && row.run.engineRunId">引擎运行编号 <code>{{ row.run.engineRunId }}</code></p>
      <template v-if="!row.closedAt">
        <p v-if="row.memberLeft">原发起人已离开企业。</p>
        <p v-else-if="row.abandonAfter && !sendHeld(row)">最早解锁时间 {{ time(row.abandonAfter) }}</p>
        <p v-if="row.claimedBy">{{ ownsReview(row) ? '你已认领' : '其他运营人员已认领' }}</p>
        <p v-if="row.authorizedAt" data-testid="dispatch-resume-authorized">已授权恢复 · {{ time(row.authorizedAt) }}</p>
        <p v-if="row.run.dispatchError === 'NOT_SEEN'">查无原请求次数 {{ row.run.misses }}</p>
        <p v-if="sendHeld(row)">原请求尝试编号 <code>{{ row.run.effectiveAttemptId }}</code></p>
        <div v-if="view === 'open'" class="dispatch-toolbar">
          <button v-if="allows(row, 'claim')" type="button" class="small-button" data-testid="dispatch-review-claim"
            :disabled="cannotAct || !!selected" @click="choose(row, 'claim')">认领</button>
          <button v-if="allows(row, 'recheck')" type="button" class="small-button" data-testid="dispatch-review-recheck"
            :disabled="cannotAct || !!selected" @click="choose(row, 'recheck')">重查</button>
          <button v-if="allows(row, 'authorize-resume')" type="button" class="small-button" data-testid="dispatch-review-authorize-resume"
            :disabled="cannotAct || !!selected" @click="choose(row, 'authorize-resume')">授权恢复</button>
          <button v-if="unresolved(row) && !sendHeld(row)" type="button" class="small-button" data-testid="dispatch-review-abandon"
            :disabled="!allows(row, 'abandon') || cannotAct || !!selected" @click="choose(row, 'abandon')">放弃待核并解锁</button>
        </div>
      </template>

      <section v-if="selected?.row === row" class="dispatch-confirm stack"
        data-testid="dispatch-review-confirmation" :data-action="selected.action" aria-label="确认任务复核">
        <h4>确认{{ actionLabels[selected.action] }}</h4>
        <p>当前企业的原任务 <code>{{ row.taskRunId }}</code> · 版本 {{ row.run.dispatchVersion }}</p>
        <template v-if="selected.action === 'authorize-resume'">
          <p>授权后，原发起人可在工作台按条件恢复原任务。此操作不会重新发送任务。</p>
          <p>原请求尝试编号 <code>{{ row.run.effectiveAttemptId }}</code></p>
          <p>原请求摘要（SHA-256） <code>{{ row.run.engineRequestSha256 }}</code></p>
          <label class="dispatch-check"><input v-model="originalBindingVerified" type="checkbox"
            data-testid="dispatch-review-original-binding">我已核实原请求与原任务运行的绑定。</label>
          <label class="dispatch-check"><input v-model="v4KeyRetained" type="checkbox"
            data-testid="dispatch-review-v4-key">我已核实原 v4 幂等键仍保留。</label>
          <label class="dispatch-check"><input v-model="noDeletionOrPurge" type="checkbox"
            data-testid="dispatch-review-no-deletion">我已核实未发生影响恢复的删除或清理。</label>
        </template>
        <template v-else-if="selected.action === 'recheck'">
          <p>重查只安排回执核对。核对期间，原任务仍会占用。</p>
          <p>原请求尝试编号 <code>{{ row.run.effectiveAttemptId }}</code></p>
          <label class="dispatch-check"><input v-model="senderStoppedVerified" type="checkbox"
            data-testid="dispatch-review-sender-stopped">我已核实原发送进程已停止处理该尝试，且无进行中的写回。</label>
        </template>
        <template v-else>
          <p>引擎仍可能受理原请求。重新发起可能产生两次运行，解锁理由将写入审计。</p>
          <label class="field dispatch-reason">
            解锁理由（必填，最多 500 字）
            <input v-model="reason" type="text" maxlength="500" data-testid="dispatch-abandon-reason" required>
          </label>
        </template>
        <div class="dispatch-toolbar">
          <button type="button" class="small-button" data-testid="dispatch-review-cancel" @click="clearConfirmation">取消</button>
          <button type="button" class="primary" data-testid="dispatch-review-confirm" :disabled="!canConfirm" @click="confirm">
            {{ selected.action === 'abandon' ? '接受风险并解锁' : actionLabels[selected.action] }}
          </button>
        </div>
      </section>
    </article>

    <article v-for="receipt in receipts" :key="receipt.id" class="dispatch-record stack" data-testid="dispatch-receipt-row">
      <h4>{{ receiptReasons[receipt.reason] ?? receipt.reason }} · {{ time(receipt.createdAt) }}</h4>
      <div v-if="receipt.priorStatus || receipt.status" class="dispatch-toolbar">
        <span v-if="receipt.priorStatus">原状态 {{ receipt.priorStatus }}</span>
        <span v-if="receipt.status">回执状态 {{ receipt.status }}</span>
      </div>
      <p>回执记录编号 <code>{{ receipt.id }}</code></p>
      <p v-if="receipt.taskRunId">原任务运行编号 <code>{{ receipt.taskRunId }}</code></p>
      <p v-if="receipt.taskId">任务编号 <code>{{ receipt.taskId }}</code></p>
      <p v-if="receipt.runId">引擎运行编号 <code>{{ receipt.runId }}</code></p>
      <p v-if="receipt.eventId">事件编号 <code>{{ receipt.eventId }}</code></p>
    </article>

    <div v-if="cursor">
      <button type="button" class="small-button" data-testid="dispatch-review-more"
        :disabled="cannotAct || !!selected" @click="load(true)">加载更多</button>
    </div>
  </section>
</template>

<style scoped>
.dispatch-reviews { min-width: 0; overflow-wrap: anywhere; }
.dispatch-muted { color: var(--muted); }
.dispatch-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.dispatch-toolbar [aria-pressed="true"] { font-weight: 700; border-color: currentColor; }
.dispatch-record { padding-top: 12px; border-top: 1px solid var(--edge); }
.dispatch-confirm { border: 1px solid var(--edge); border-radius: 8px; padding: 12px; }
.dispatch-check { display: flex; align-items: flex-start; gap: 8px; }
.dispatch-check input { flex: none; }
.dispatch-reason { display: grid; gap: 6px; min-width: 0; }
.dispatch-reason input { min-width: 0; width: 100%; box-sizing: border-box; }
[role="alert"] { color: var(--alert); }
</style>
