<script setup lang="ts">
import { computed, nextTick, onScopeDispose, reactive, ref, shallowRef, watch } from 'vue';
import { useRoute } from 'vue-router';

import { ApiError, isId, time } from '../../api/desk';
import { canManageGovernance, governanceError, purgeConsequence, useGovernanceApi } from '../../api/governance';

interface Approval {
  id: string;
  reason: string;
  requestedBy: string;
  requestedAt: string;
  approvedBy: string | null;
  approvedAt: string | null;
  expiresAt: string;
}

interface Eligibility {
  cooldownDays: number;
  inactiveSince: string | null;
  eligibleAt: string | null;
  remainingDays: number | null;
  blockedBy: 'active' | 'cooldown' | 'unknown' | 'purged' | null;
  canExecute: boolean;
  configured: boolean;
  canRequestApproval: boolean;
  canApproveRequest: boolean;
  approvalPendingForOtherExecutor: boolean;
  approvalReady: boolean;
  approval: Approval | null;
}

interface Receipt {
  id: string;
  workspaceId: string;
  status: string;
  requestedBy: string;
  exceptionApprovalId: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
  enginePurgeReceiptId: string | null;
  enginePurgeStatus: string | null;
  errorCode: string | null;
  revokedSessions: number;
  deletedCounts: Record<string, number>;
  canRetry: boolean;
}

interface PurgeDetail {
  workspace: { id: string; name: string; status: string };
  eligibility: Eligibility;
  receipt: Receipt | null;
}

type Danger = 'approve' | 'execute' | 'retry';
type Action = Danger | 'request';
type Preview = { kind: Danger; detail: PurgeDetail; reference?: string; consequence: string };
type Submission = {
  pending: boolean;
  message: string;
  requestId?: string;
  failed?: boolean;
  rechecked?: boolean;
  awaiting?: (result: PurgeDetail) => boolean;
};

const route = useRoute();
const api = useGovernanceApi();
const initialId = isId(route.query.workspace) ? route.query.workspace.toLowerCase() : '';
const query = ref(initialId);
const targetId = ref('');
const detail = shallowRef<PurgeDetail>();
const loading = ref(false);
const error = ref('');
const reason = ref('');
const reasonError = ref('');
const nameInput = ref('');
const dialog = ref<HTMLDialogElement>();
const preview = shallowRef<Preview>();
const submissions = reactive(new Map<string, Submission>());
const submission = computed(() => submissions.get(targetId.value));
let readVersion = 0;
let disposed = false;

const approval = computed(() => detail.value?.eligibility.approval);
const receipt = computed(() => detail.value?.receipt);
const matchesQuery = computed(() => query.value.trim().toLowerCase() === targetId.value);
const actionsEnabled = computed(() =>
  Boolean(
    api.active() &&
    canManageGovernance.value &&
    detail.value &&
    matchesQuery.value &&
    !loading.value &&
    !submission.value?.pending &&
    !submission.value?.awaiting,
  ),
);
const canRequest = computed(() => Boolean(detail.value?.eligibility.canRequestApproval && !receipt.value));
const canApprove = computed(() =>
  Boolean(detail.value?.eligibility.canApproveRequest && approval.value && !receipt.value),
);
const canExecute = computed(() => {
  const current = detail.value;
  if (!current || current.receipt || !current.workspace.name) return false;
  const { eligibility } = current;
  if (!eligibility.canExecute || !eligibility.configured) return false;
  if (!eligibility.blockedBy) return true;
  return (
    (eligibility.blockedBy === 'cooldown' || eligibility.blockedBy === 'unknown') &&
    eligibility.approvalReady &&
    Boolean(eligibility.approval)
  );
});
const canRetry = computed(() =>
  Boolean(
    detail.value?.eligibility.canExecute &&
    detail.value.eligibility.configured &&
    receipt.value?.canRetry &&
    receipt.value.updatedAt &&
    (receipt.value.status === 'FAILED' || receipt.value.enginePurgeStatus === 'FAILED'),
  ),
);

const cooldownText = computed(() => {
  const eligibility = detail.value?.eligibility;
  if (!eligibility) return '';
  switch (eligibility.blockedBy) {
    case 'active':
      return '企业须先停用或归档。';
    case 'unknown':
      return '停用时间不明。提前清理须由有资格的执行人申请，并由另一名有资格的人员批准。';
    case 'cooldown':
      return '冷静期尚未结束。提前清理须由有资格的执行人申请，并由另一名有资格的人员批准。';
    case 'purged':
      return '首次清理已执行，请核对清理回执。';
    default:
      return '已达到冷静期要求。';
  }
});

const workspaceLabels: Record<string, string> = { ACTIVE: '启用', DISABLED: '停用', ARCHIVED: '归档' };
const receiptLabels: Record<string, string> = {
  PENDING: '排队中',
  RUNNING: '进行中',
  IN_PROGRESS: '进行中',
  FAILED: '失败',
  COMPLETED: '完成',
};
const titles: Record<Danger, string> = {
  approve: '批准提前清理',
  execute: '执行永久清理',
  retry: '按原回执重试',
};

function formatTime(value: string | null): string {
  return value ? time(value) : '暂无';
}

function purgePath(id: string): string {
  return `/workspaces/${encodeURIComponent(id)}/purge`;
}

function closeConfirmation() {
  preview.value = undefined;
  nameInput.value = '';
  if (dialog.value?.open) dialog.value.close();
}

function onDialogClose() {
  if (!dialog.value?.open) closeConfirmation();
}

async function fetchDetail(id: string): Promise<PurgeDetail | undefined> {
  const { data } = await api.request<PurgeDetail>(purgePath(id));
  if (data.workspace.id.toLowerCase() === id && (!data.receipt || data.receipt.workspaceId.toLowerCase() === id)) {
    return data;
  }
}

function reconcileSubmission(current: Submission | undefined, data: PurgeDetail) {
  if (current?.awaiting?.(data)) {
    current.awaiting = undefined;
    if (!current.failed) current.message = '已从原空间读回最新状态，请核对资格和回执。';
  }
}

async function load(id: string, manual = false) {
  if (!api.active()) return;
  closeConfirmation();
  if (targetId.value !== id) {
    targetId.value = id;
    reason.value = '';
    reasonError.value = '';
    detail.value = undefined;
  }
  const version = ++readVersion;
  error.value = '';
  loading.value = true;
  try {
    const data = await fetchDetail(id);
    if (disposed || version !== readVersion || !api.active()) return;
    detail.value = data;
    if (data) {
      const current = submissions.get(id);
      reconcileSubmission(current, data);
      if (manual && current?.failed && current.awaiting) current.rechecked = true;
    } else error.value = '清理资格或回执的空间编号与查询不符。';
  } catch (cause) {
    if (disposed || version !== readVersion || !api.active()) return;
    detail.value = undefined;
    error.value = governanceError(cause);
  } finally {
    if (!disposed && version === readVersion) loading.value = false;
  }
}

function findWorkspace() {
  const id = query.value.trim().toLowerCase();
  if (!isId(id)) {
    error.value = '请输入有效的工作空间编号（UUID）。';
    return;
  }
  query.value = id;
  void load(id);
}

function beginNewConfirmation() {
  const current = submission.value;
  if (
    !detail.value ||
    !matchesQuery.value ||
    !current?.rechecked ||
    !current.awaiting ||
    loading.value ||
    current.pending ||
    !current.failed ||
    !api.active()
  )
    return;
  // The acknowledgement is local. A further write must pass a fresh confirmation
  // and the server's identity, cooldown and original-receipt version checks.
  current.awaiting = undefined;
  current.message = '已重新读取原单，尚未再次提交。请核对当前状态。';
}

function refresh(manual = false) {
  if (targetId.value && matchesQuery.value && !submission.value?.pending) void load(targetId.value, manual);
}

function allowed(kind: Danger): boolean {
  if (kind === 'approve') return canApprove.value;
  if (kind === 'retry') return canRetry.value;
  return canExecute.value;
}

function approvalReference(kind: Danger): string | undefined {
  if (kind === 'retry') return receipt.value?.id;
  if (kind === 'approve' || detail.value?.eligibility.blockedBy) return approval.value?.id;
  return undefined;
}

function openConfirmation(kind: Danger) {
  if (!actionsEnabled.value || !allowed(kind) || !detail.value) return;
  const reference = approvalReference(kind);
  if (kind !== 'execute' && !reference) return;
  const current: Preview = { kind, detail: detail.value, reference, consequence: purgeConsequence(kind, reference) };
  nameInput.value = '';
  preview.value = current;
  void nextTick(() => {
    if (!disposed && preview.value === current && !dialog.value?.open) dialog.value?.showModal();
  });
}

function confirm() {
  const current = preview.value;
  if (
    !current ||
    !dialog.value?.open ||
    !actionsEnabled.value ||
    current.detail !== detail.value ||
    !allowed(current.kind) ||
    current.reference !== approvalReference(current.kind)
  )
    return;
  const { workspace } = current.detail;
  if (current.kind === 'execute' && nameInput.value !== workspace.name) return;
  if (
    current.kind !== 'retry' &&
    current.reference &&
    (!approval.value || Date.parse(approval.value.expiresAt) <= Date.now())
  ) {
    refresh();
    return;
  }
  const confirmation = {
    confirmed: true,
    targetId: workspace.id,
    targetLabel: workspace.name,
    consequence: current.consequence,
  };
  closeConfirmation();
  if (current.kind === 'approve' && current.reference) {
    void submit(current.kind, current.detail, `/approvals/${encodeURIComponent(current.reference)}/approve`, {
      confirmation,
    });
  } else if (current.kind === 'retry' && current.reference && current.detail.receipt) {
    void submit(current.kind, current.detail, '/retry', {
      confirmation,
      receiptId: current.reference,
      expectedUpdatedAt: current.detail.receipt.updatedAt,
    });
  } else if (current.kind === 'execute') {
    void submit(current.kind, current.detail, '', {
      confirmation,
      confirmName: workspace.name,
      ...(current.reference ? { approvalId: current.reference } : {}),
    });
  }
}

function requestApproval() {
  if (!actionsEnabled.value || !canRequest.value || !detail.value) return;
  const text = reason.value.trim();
  reasonError.value = '';
  if (!text || text.length > 500 || /[\p{Cc}\p{Cf}]/u.test(reason.value) || /[^\s@]+@[\p{L}\p{N}.-]+/u.test(text)) {
    reasonError.value = '请填写 1 至 500 字的单行理由，可使用工单编号，请勿填写邮箱或个人资料。';
    return;
  }
  void submit('request', detail.value, '/approvals', { reason: text });
}

function readbackObserved(kind: Action, before: PurgeDetail, after: PurgeDetail): boolean {
  if (kind === 'request') return Boolean(after.eligibility.approval);
  if (kind === 'approve')
    return Boolean(
      after.eligibility.approval?.id === before.eligibility.approval?.id && after.eligibility.approval?.approvedAt,
    );
  if (kind === 'execute') return Boolean(after.receipt);
  return Boolean(
    after.receipt?.id === before.receipt?.id &&
    (after.receipt?.status !== before.receipt?.status ||
      after.receipt?.enginePurgeStatus !== before.receipt?.enginePurgeStatus ||
      after.receipt?.updatedAt !== before.receipt?.updatedAt ||
      after.receipt?.completedAt !== before.receipt?.completedAt ||
      after.receipt?.errorCode !== before.receipt?.errorCode),
  );
}

async function submit(kind: Action, before: PurgeDetail, suffix: string, body: object) {
  const id = targetId.value;
  if (!actionsEnabled.value || detail.value !== before || before.workspace.id.toLowerCase() !== id) return;
  submissions.set(id, { pending: true, message: '正在提交，完成后将核对原空间。' });
  try {
    const { requestId } = await api.request<unknown>(purgePath(id) + suffix, body);
    if (disposed || !api.active()) return;
    if (kind === 'request' && targetId.value === id) reason.value = '';
    submissions.set(id, {
      pending: false,
      requestId,
      message: '提交已受理，请以原空间的资格和回执为准。',
      awaiting: (after) => readbackObserved(kind, before, after),
    });
  } catch (cause) {
    if (disposed || !api.active()) return;
    const neverStarted =
      cause instanceof ApiError && cause.status === 503 && cause.code === 'WORKSPACE_PURGE_NOT_CONFIGURED';
    const uncertain =
      !neverStarted &&
      (!(cause instanceof ApiError) ||
        cause.status >= 500 ||
        cause.status === 408 ||
        cause.code === 'GOVERNANCE_OUTCOME_UNCONFIRMED');
    submissions.set(id, {
      pending: false,
      failed: true,
      message: governanceError(cause),
      awaiting: uncertain ? (after) => readbackObserved(kind, before, after) : undefined,
    });
  }
  if (disposed || !api.active()) return;
  if (targetId.value === id) {
    await load(id);
  } else {
    const current = submissions.get(id);
    try {
      const after = await fetchDetail(id);
      if (after && !disposed && api.active() && submissions.get(id) === current) reconcileSubmission(current, after);
    } catch {
      // 原空间的核对状态保留，切回后仍须查询。
    }
  }
}

watch(
  () => approval.value?.expiresAt,
  (expiresAt, _, cleanup) => {
    if (!expiresAt) return;
    const delay = Date.parse(expiresAt) - Date.now();
    if (delay <= 0 || !Number.isFinite(delay)) return;
    const timer = window.setTimeout(refresh, delay + 10);
    cleanup(() => window.clearTimeout(timer));
  },
);

onScopeDispose(() => {
  disposed = true;
  closeConfirmation();
});
if (initialId) void load(initialId);
</script>

<template>
  <section class="panel pad stack purge-panel" data-testid="purge-panel">
    <h2>工作空间清理</h2>
    <form class="purge-query" autocomplete="off" @submit.prevent="findWorkspace">
      <label class="field"
        >工作空间编号
        <input
          v-model="query"
          data-testid="purge-workspace-id"
          autocomplete="off"
          spellcheck="false"
          placeholder="输入工作空间 UUID"
        />
      </label>
      <button type="submit" class="small-button" data-testid="purge-lookup">查询清理资格</button>
    </form>

    <p v-if="loading" role="status">正在查询清理资格和回执…</p>
    <p v-if="error" class="notice blocked" data-testid="purge-error" role="alert">{{ error }}</p>
    <p
      v-if="submission"
      class="notice"
      :class="{ blocked: submission.failed }"
      data-testid="purge-submission"
      role="status"
    >
      {{ submission.message }}
      <template v-if="submission.requestId"> 核对编号 {{ submission.requestId }}</template>
      <template v-if="submission.awaiting"> 结果待核对。请刷新原空间的资格和回执，仍未确认时请查审计记录。</template>
    </p>
    <div v-if="targetId" class="actions">
      <button
        type="button"
        class="small-button"
        data-testid="purge-refresh"
        :disabled="loading || !matchesQuery || submission?.pending"
        @click="refresh(true)"
      >
        刷新资格和回执
      </button>
      <button
        v-if="detail && submission?.failed && submission.awaiting && submission.rechecked"
        type="button"
        class="small-button"
        data-testid="purge-recheck-confirm"
        :disabled="loading || !matchesQuery || submission.pending"
        @click="beginNewConfirmation"
      >
        已核对原单，重新确认操作
      </button>
    </div>

    <template v-if="detail">
      <dl class="meta">
        <div>
          <dt>企业名称</dt>
          <dd class="exact-name" data-testid="purge-workspace-name">{{ detail.workspace.name }}</dd>
        </div>
        <div>
          <dt>工作空间编号</dt>
          <dd class="code">{{ detail.workspace.id }}</dd>
        </div>
        <div>
          <dt>空间状态</dt>
          <dd>{{ workspaceLabels[detail.workspace.status] ?? '未知' }}</dd>
        </div>
        <div>
          <dt>冷静期</dt>
          <dd>{{ detail.eligibility.cooldownDays }} 天</dd>
        </div>
        <div>
          <dt>停用时间</dt>
          <dd>{{ formatTime(detail.eligibility.inactiveSince) }}</dd>
        </div>
        <div>
          <dt>冷静期结束时间</dt>
          <dd>{{ formatTime(detail.eligibility.eligibleAt) }}</dd>
        </div>
        <div v-if="detail.eligibility.remainingDays !== null">
          <dt>冷静期剩余天数</dt>
          <dd>{{ detail.eligibility.remainingDays }} 天</dd>
        </div>
      </dl>
      <p class="notice" data-testid="purge-eligibility">{{ cooldownText }}</p>
      <p v-if="!detail.eligibility.canExecute">当前账号没有清理执行资格。</p>
      <p v-if="!detail.eligibility.configured">清理服务尚未就绪，暂不可执行。</p>

      <section v-if="approval" class="purge-section stack" data-testid="purge-approval">
        <h3>提前清理申请</h3>
        <dl class="meta">
          <div>
            <dt>审批编号</dt>
            <dd class="code">{{ approval.id }}</dd>
          </div>
          <div>
            <dt>审批状态</dt>
            <dd>{{ approval.approvedAt ? '已批准' : '待另一名有资格的人员批准' }}</dd>
          </div>
          <div>
            <dt>申请人编号</dt>
            <dd class="code">{{ approval.requestedBy }}</dd>
          </div>
          <div>
            <dt>申请时间</dt>
            <dd>{{ formatTime(approval.requestedAt) }}</dd>
          </div>
          <div v-if="approval.approvedBy">
            <dt>批准人编号</dt>
            <dd class="code">{{ approval.approvedBy }}</dd>
          </div>
          <div v-if="approval.approvedAt">
            <dt>批准时间</dt>
            <dd>{{ formatTime(approval.approvedAt) }}</dd>
          </div>
          <div>
            <dt>有效截止时间</dt>
            <dd>{{ formatTime(approval.expiresAt) }}</dd>
          </div>
          <div>
            <dt>申请理由</dt>
            <dd>{{ approval.reason }}</dd>
          </div>
        </dl>
        <p v-if="detail.eligibility.approvalReady">申请已获批准，可由原申请人按此批准执行。</p>
        <div v-if="canApprove" class="actions">
          <button
            type="button"
            class="small-button danger"
            data-testid="purge-approve"
            :disabled="!actionsEnabled"
            @click="openConfirmation('approve')"
          >
            批准提前清理
          </button>
        </div>
      </section>
      <p v-else-if="detail.eligibility.approvalPendingForOtherExecutor">
        已有其他执行人的有效申请，由原申请人继续办理。
      </p>

      <form v-if="canRequest" class="purge-section stack" autocomplete="off" @submit.prevent="requestApproval">
        <label class="field"
          >提前清理理由
          <input
            v-model="reason"
            maxlength="500"
            data-testid="purge-approval-reason"
            placeholder="填写业务理由或工单编号，请勿填写个人资料"
          />
        </label>
        <p v-if="reasonError" class="notice blocked" role="alert">{{ reasonError }}</p>
        <div class="actions">
          <button
            type="submit"
            class="small-button"
            data-testid="purge-request-approval"
            :disabled="!actionsEnabled || !reason.trim()"
          >
            申请提前清理
          </button>
        </div>
      </form>

      <section v-if="receipt" class="purge-section stack" data-testid="purge-receipt">
        <h3>清理回执</h3>
        <dl class="meta">
          <div>
            <dt>回执编号</dt>
            <dd class="code" data-testid="purge-receipt-id">{{ receipt.id }}</dd>
          </div>
          <div>
            <dt>执行人编号</dt>
            <dd class="code">{{ receipt.requestedBy }}</dd>
          </div>
          <div v-if="receipt.exceptionApprovalId">
            <dt>提前批准编号</dt>
            <dd class="code" data-testid="purge-original-approval">{{ receipt.exceptionApprovalId }}</dd>
          </div>
          <div v-if="receipt.approvedBy">
            <dt>批准人编号</dt>
            <dd class="code" data-testid="purge-original-approver">{{ receipt.approvedBy }}</dd>
          </div>
          <div v-if="receipt.approvedAt">
            <dt>批准时间</dt>
            <dd>{{ formatTime(receipt.approvedAt) }}</dd>
          </div>
          <div>
            <dt>本地清理状态</dt>
            <dd data-testid="purge-local-status">{{ receiptLabels[receipt.status] ?? '待核对' }}</dd>
          </div>
          <div>
            <dt>引擎清理状态</dt>
            <dd data-testid="purge-engine-status">
              {{
                receipt.enginePurgeStatus ? (receiptLabels[receipt.enginePurgeStatus] ?? '待核对') : '暂无引擎状态'
              }}
            </dd>
          </div>
          <div v-if="receipt.enginePurgeReceiptId">
            <dt>引擎回执编号</dt>
            <dd class="code">{{ receipt.enginePurgeReceiptId }}</dd>
          </div>
          <div v-if="receipt.errorCode">
            <dt>失败核对码</dt>
            <dd class="code">{{ receipt.errorCode }}</dd>
          </div>
          <div>
            <dt>开始时间</dt>
            <dd>{{ formatTime(receipt.startedAt) }}</dd>
          </div>
          <div v-if="receipt.completedAt">
            <dt>本地完成时间</dt>
            <dd>{{ formatTime(receipt.completedAt) }}</dd>
          </div>
          <div>
            <dt>撤销会话数</dt>
            <dd>{{ receipt.revokedSessions }}</dd>
          </div>
          <div>
            <dt>本地已清理记录数</dt>
            <dd>{{ Object.values(receipt.deletedCounts).reduce((total, count) => total + count, 0) }}</dd>
          </div>
        </dl>
        <p
          v-if="receipt.status === 'COMPLETED' && receipt.enginePurgeStatus === 'COMPLETED'"
          class="notice"
          data-testid="purge-completed"
        >
          本地和引擎清理均已完成。
        </p>
        <p v-else-if="receipt.status === 'FAILED' || receipt.enginePurgeStatus === 'FAILED'" class="notice blocked">
          清理失败。请核对原回执，系统确认可重试时可沿原回执继续。
        </p>
        <p v-else>请刷新回执，核对本地和引擎清理进度。</p>
      </section>

      <div v-if="canExecute || canRetry" class="actions">
        <button
          v-if="canExecute"
          type="button"
          class="small-button danger"
          data-testid="purge-execute"
          :disabled="!actionsEnabled"
          @click="openConfirmation('execute')"
        >
          执行永久清理
        </button>
        <button
          v-if="canRetry"
          type="button"
          class="small-button danger"
          data-testid="purge-retry"
          :disabled="!actionsEnabled"
          @click="openConfirmation('retry')"
        >
          按原回执重试
        </button>
      </div>
    </template>

    <dialog
      ref="dialog"
      class="purge-dialog panel"
      aria-labelledby="purge-dialog-title"
      data-testid="purge-confirmation"
      @cancel.prevent="closeConfirmation"
      @close="onDialogClose"
    >
      <div v-if="preview" class="pad stack">
        <h3 id="purge-dialog-title">{{ titles[preview.kind] }}</h3>
        <dl class="meta">
          <div>
            <dt>企业名称</dt>
            <dd class="exact-name">{{ preview.detail.workspace.name }}</dd>
          </div>
          <div>
            <dt>工作空间编号</dt>
            <dd class="code">{{ preview.detail.workspace.id }}</dd>
          </div>
          <div v-if="preview.reference">
            <dt>{{ preview.kind === 'retry' ? '原回执编号' : '提前清理审批编号' }}</dt>
            <dd class="code" data-testid="purge-confirm-reference">{{ preview.reference }}</dd>
          </div>
        </dl>
        <p class="notice blocked exact-name" data-testid="purge-confirm-consequence">{{ preview.consequence }}</p>
        <label v-if="preview.kind === 'execute'" class="field"
          >手动输入完整企业名称以确认
          <input v-model="nameInput" data-testid="purge-confirm-name" autocomplete="off" spellcheck="false" />
        </label>
        <div class="actions">
          <button
            type="button"
            class="small-button"
            data-testid="purge-confirm-cancel"
            autofocus
            @click="closeConfirmation"
          >
            取消
          </button>
          <button
            type="button"
            class="small-button danger"
            data-testid="purge-confirm-commit"
            :disabled="!actionsEnabled || (preview.kind === 'execute' && nameInput !== preview.detail.workspace.name)"
            @click="confirm"
          >
            {{ titles[preview.kind] }}
          </button>
        </div>
      </div>
    </dialog>
  </section>
</template>

<style scoped>
.purge-panel,
.purge-dialog {
  overflow-wrap: anywhere;
}
.purge-query {
  display: flex;
  align-items: end;
  gap: 12px;
  flex-wrap: wrap;
}
.purge-query .field {
  flex: 1 1 260px;
}
.purge-section {
  border-top: 1px solid var(--edge);
  padding-top: 18px;
}
.purge-panel .notice.blocked {
  border-left-color: var(--alert);
  background: #ffede7;
}
.exact-name {
  white-space: pre-wrap;
}
.danger {
  border-color: var(--alert);
  color: var(--alert);
}
.danger:not(:disabled):hover {
  background: #ffede7;
}
.purge-dialog {
  width: min(560px, calc(100% - 24px));
  max-height: calc(100dvh - 24px);
  margin: auto;
  padding: 0;
  overflow: auto;
  color: var(--ink);
}
.purge-dialog::backdrop {
  background: #0b182960;
}
@media (max-width: 540px) {
  .purge-panel .meta {
    grid-template-columns: minmax(0, 1fr);
  }
  .purge-panel button {
    min-height: 44px;
  }
}
</style>
