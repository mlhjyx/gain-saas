<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue';
import {
  activeUserId, canManagePlatformWorkspaces, endWorkspaceOpsSession, grant, grants, saving,
} from '../api/admin';
import { ApiError, time } from '../api/desk';
import {
  diagnoseWorkspace, getWorkspaceDetail, updateWorkspaceStatus, workspaceStatusConsequence, workspaceStatusLabels as labels,
  type WorkspaceDetail, type WorkspaceDiagnoseResult, type WorkspaceStatus,
} from '../api/workspace-ops';

const props = defineProps<{ workspaceId: string; workspaceName?: string; platformView?: boolean }>();
const statuses: WorkspaceStatus[] = ['ACTIVE', 'DISABLED', 'ARCHIVED'];
const checkLabels = { ok: '正常', warn: '需核对', error: '异常', unknown: '未知' };
const platformAccess = computed(() => props.platformView && canManagePlatformWorkspaces.value);
const workspaceGrant = computed(() => !props.platformView && grant.value?.id === props.workspaceId
  ? grant.value : undefined);
const canRead = computed(() => platformAccess.value || workspaceGrant.value?.actions.includes('diagnose') === true);
const workspaceSuper = computed(() => workspaceGrant.value?.consoleRole === 'super_admin' &&
  workspaceGrant.value.actions.includes('high_risk.emergency') && workspaceGrant.value.actions.includes('platform.manage'));
const canChangeStatus = computed(() => platformAccess.value || workspaceSuper.value);
const detail = shallowRef<WorkspaceDetail>();
const diagnosis = shallowRef<WorkspaceDiagnoseResult>();
const targetName = computed(() => detail.value?.workspace.name ?? props.workspaceName ?? '');
const purgeConfirmed = ref(false);
const purged = computed(() => purgeConfirmed.value || detail.value?.workspace.statusNote === 'PURGED');
const note = ref('');
const noteError = computed(() => {
  const value = note.value.trim();
  if (value.toUpperCase() === 'PURGED') return '备注不能填写 PURGED。';
  if (value.length > 300 || /[\p{Cc}\p{Cf}]/u.test(value)) return '请填写不超过 300 字的单行备注。';
  return '';
});
const intendedStatus = ref<Exclude<WorkspaceStatus, 'ACTIVE'>>();
const confirmed = ref(false);
const cancelButton = ref<HTMLButtonElement>();
const consequence = computed(() => intendedStatus.value
  ? workspaceStatusConsequence(intendedStatus.value, targetName.value) : '');

type RequestKind = 'detail' | 'diagnose' | 'status';
const pending = reactive({ detail: false, diagnose: false, status: false });
const errors = reactive({ detail: '', diagnose: '', status: '' });
const feedback = ref('');
const requiresFreshDetail = ref(false);
const requests = new Map<RequestKind, { sequence: number; controller: AbortController }>();
let sequence = 0;

function cancelRequest(kind: RequestKind) {
  const request = requests.get(kind);
  request?.controller.abort();
  if (kind === 'status' && request) saving.value = false;
  requests.delete(kind);
  pending[kind] = false;
}

async function run<T>(
  kind: RequestKind, timeout: number, load: (id: string, signal: AbortSignal) => Promise<T>,
  accept: (data: T) => void, errorMessage: string,
) {
  cancelRequest(kind);
  const id = props.workspaceId;
  const user = activeUserId.value;
  if (!canRead.value || !user) return;
  const controller = new AbortController();
  const current = ++sequence;
  requests.set(kind, { controller, sequence: current });
  const isCurrent = () => requests.get(kind)?.sequence === current &&
    id === props.workspaceId && user === activeUserId.value && canRead.value;
  pending[kind] = true;
  if (kind === 'status') saving.value = true;
  errors[kind] = '';
  try {
    const data = await load(id, AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]));
    if (isCurrent()) accept(data);
  } catch (err) {
    if (!isCurrent()) return;
    if (err instanceof ApiError) {
      if (err.status === 401) {
        const result = feedback.value;
        reset();
        endWorkspaceOpsSession(result);
        return;
      }
      if (err.status === 403 || err.status === 404) {
        const result = feedback.value;
        reset();
        feedback.value = result;
        errors[kind] = err.status === 403 ? '当前账号没有执行此操作的权限，请刷新核对授权。'
          : '未找到该工作空间，请返回列表核对。';
        return;
      }
      if (kind === 'status') {
        if (err.status === 409 && err.code === 'WORKSPACE_ALREADY_PURGED') {
          purgeConfirmed.value = true;
          errors.status = '该工作空间已进入物理清理（PURGED），不可再修改状态。';
          return;
        }
        if (err.status === 409 && err.code === 'WORKSPACE_CONFIRMATION_CHANGED') {
          requiresFreshDetail.value = true;
          errors.status = '工作空间名称已变化，本次未更改状态。请刷新详情后重新核对目标空间。';
          return;
        }
        if (err.status === 400) {
          requiresFreshDetail.value = true;
          errors.status = '状态变更未通过校验或二次确认不匹配，请刷新后重试。';
          return;
        }
      }
    }
    if (kind === 'status') requiresFreshDetail.value = true;
    errors[kind] = errorMessage;
  } finally {
    if (isCurrent()) cancelRequest(kind);
  }
}

function refresh() {
  closeConfirmation();
  return run('detail', 17_000, getWorkspaceDetail, value => {
    detail.value = value;
    requiresFreshDetail.value = false;
  }, '暂时无法读取工作空间详情，请刷新重试。');
}

function diagnose() {
  diagnosis.value = undefined;
  return run('diagnose', 22_000, diagnoseWorkspace, value => { diagnosis.value = value; }, '暂时无法完成排查，请稍后重试。');
}

function closeConfirmation() {
  intendedStatus.value = undefined;
  confirmed.value = false;
}

function reset() {
  cancelRequest('detail');
  cancelRequest('diagnose');
  cancelRequest('status');
  detail.value = undefined;
  diagnosis.value = undefined;
  purgeConfirmed.value = false;
  note.value = '';
  feedback.value = '';
  requiresFreshDetail.value = false;
  errors.detail = errors.diagnose = errors.status = '';
  closeConfirmation();
}

function canUpdate(status: WorkspaceStatus) {
  return canChangeStatus.value && detail.value && !purged.value && detail.value.workspace.status !== status &&
    !pending.detail && !pending.status && !saving.value && !requiresFreshDetail.value && !errors.detail && !noteError.value;
}

function selectStatus(status: WorkspaceStatus) {
  if (!canUpdate(status)) return;
  if (status === 'ACTIVE') {
    closeConfirmation();
    void submitStatus(status);
    return;
  }
  intendedStatus.value = status;
  confirmed.value = false;
  feedback.value = errors.status = '';
  void nextTick(() => cancelButton.value?.focus());
}

async function submitStatus(status: WorkspaceStatus) {
  if (!canUpdate(status) || (status !== 'ACTIVE' && (!confirmed.value || intendedStatus.value !== status))) return;
  const statusNote = note.value.trim();
  const authorizationWillChange = status !== 'ACTIVE' && grants.value.some(w => w.id === props.workspaceId);
  const confirmation = {
    targetId: props.workspaceId,
    targetLabel: targetName.value,
    consequence: consequence.value,
    confirmed: true as const,
  };
  closeConfirmation();
  cancelRequest('diagnose');
  diagnosis.value = undefined;
  errors.diagnose = feedback.value = '';
  await run('status', 17_000, (id, signal) => updateWorkspaceStatus(id,
    status === 'ACTIVE' ? { status, note: statusNote } : { status, note: statusNote, confirmation }, signal),
  result => {
    feedback.value = '工作空间已' + labels[result.workspace.status] + '。';
    if (result.auditMirrored === false) feedback.value += '操作已留档，管理端审计列表暂未同步，请勿重复操作。';
    note.value = '';
    if (authorizationWillChange) return endWorkspaceOpsSession(feedback.value);
    detail.value = undefined;
    void refresh();
  }, '未能确认状态更新，请刷新详情核对当前状态。');
}

function formatBytes(value: string | number | null) {
  if (value === null) return '未知';
  const bytes = typeof value === 'string' ? BigInt(value) : value;
  const exact = bytes.toLocaleString('zh-CN') + ' B';
  const size = Number(bytes);
  const mib = 1024 ** 2;
  const gib = 1024 ** 3;
  if (size < mib) return exact;
  const unit = size >= gib ? gib : mib;
  const display = (size / unit).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  return display + (unit === gib ? ' GiB' : ' MiB') + '（' + exact + '）';
}

watch([() => props.workspaceId, activeUserId, canRead], () => {
  reset();
  void refresh();
}, { immediate: true, flush: 'sync' });
watch(targetName, closeConfirmation, { flush: 'sync' });
watch(canChangeStatus, allowed => { if (!allowed) closeConfirmation(); }, { flush: 'sync' });
watch(purged, value => { if (value) closeConfirmation(); }, { flush: 'sync' });
onBeforeUnmount(reset);
</script>

<template>
  <div v-if="canRead" class="stack workspace-ops">
    <section class="panel pad stack">
      <header v-if="platformView">
        <h1>{{ targetName || '工作空间运行状态' }}</h1>
        <p class="code">{{ workspaceId }}</p>
      </header>
      <h2 v-else>工作空间运行状态</h2>
      <div class="actions">
        <button type="button" class="small-button" data-testid="ws-detail-refresh" :disabled="pending.detail || pending.status" @click="refresh">
          {{ pending.detail ? '正在读取…' : '刷新' }}
        </button>
        <button type="button" class="primary" data-testid="ws-diagnose-btn" :disabled="!detail || pending.detail || pending.diagnose || pending.status" @click="diagnose">
          {{ pending.diagnose ? '正在排查…' : '一键排查' }}
        </button>
      </div>
      <p v-if="pending.detail && !detail" role="status" data-testid="ws-detail-loading">正在读取工作空间详情…</p>
      <p v-if="errors.detail" role="alert" data-testid="ws-detail-error">{{ errors.detail }}</p>
      <dl v-if="detail" class="meta">
        <div><dt>当前状态</dt><dd data-testid="ws-current-status">{{ labels[detail.workspace.status] }}</dd></div>
        <div v-if="detail.workspace.statusNote"><dt>状态备注</dt><dd>{{ detail.workspace.statusNote }}</dd></div>
        <div><dt>调度注册</dt><dd>{{ detail.registry ? (detail.registry.enabled ? '已启用' : '已关闭') : '未注册' }}</dd></div>
        <div><dt>活跃会话</dt><dd>{{ detail.activeSessions }} 个</dd></div>
        <div><dt>成员概览</dt><dd>共 {{ detail.memberSummary.total }} 人，活跃 {{ detail.memberSummary.active }} 人，待激活 {{ detail.memberSummary.pendingActivation }} 人</dd></div>
        <div><dt>配置容量</dt><dd>空间 {{ detail.storageQuota.maxDocumentsPerWorkspace.toLocaleString('zh-CN') }} 份 / 公司 {{ detail.storageQuota.maxDocumentsPerCompany.toLocaleString('zh-CN') }} 份，空间 {{ formatBytes(detail.storageQuota.maxBytesPerWorkspace) }}</dd></div>
        <div>
          <dt>引擎侧摘要</dt>
          <dd v-if="detail.engine.available !== true">暂不可读</dd>
          <dd v-else-if="detail.engine.exists !== true">尚无空间记录</dd>
          <dd v-else>
            资料 {{ detail.engine.sellerDocuments?.total ?? '未知' }} 份，占用 {{ formatBytes(detail.engine.sellerDocuments?.totalBytes ?? null) }}，
            待上传 {{ detail.engine.sellerDocuments?.pendingUpload ?? '未知' }} 份
          </dd>
        </div>
      </dl>
      <p v-if="purged" role="alert">该工作空间已进入物理清理（PURGED），不可再变更状态。</p>
    </section>

    <p v-if="errors.diagnose" role="alert" data-testid="ws-diagnose-error">{{ errors.diagnose }}</p>
    <section v-if="diagnosis" class="panel pad stack" data-testid="ws-diagnose-result">
      <h2>排查结果</h2>
      <p>排查时间 {{ time(diagnosis.checkedAt) }}</p>
      <dl class="meta">
        <div><dt>成员与会话</dt><dd>活跃 {{ diagnosis.summary.activeMembers }} 人、待激活 {{ diagnosis.summary.pendingActivationMembers }} 人、活跃会话 {{ diagnosis.summary.activeSessions }} 个</dd></div>
        <div><dt>资料</dt><dd>共 {{ diagnosis.summary.totalDocuments ?? '未知' }} 份、占用 {{ formatBytes(diagnosis.summary.totalBytes) }}、待上传 {{ diagnosis.summary.pendingUpload ?? '未知' }} 份</dd></div>
        <div><dt>近期获客运行</dt><dd>共 {{ diagnosis.summary.recentRunsCount ?? '未知' }} 次、失败 {{ diagnosis.summary.failedRunsCount ?? '未知' }} 次</dd></div>
        <div><dt>引擎事件</dt><dd>待发布 {{ diagnosis.summary.unpublishedOutboxCount ?? '未知' }} 条、滞留 {{ diagnosis.summary.parkedOutboxCount ?? '未知' }} 条</dd></div>
      </dl>
      <ul class="stack checks">
        <li v-for="check in diagnosis.checks" :key="check.key" data-testid="ws-diagnose-check">
          <strong>{{ check.label }}</strong> · {{ checkLabels[check.status] }}
          <p>{{ check.summary }}</p>
        </li>
      </ul>
    </section>

    <section v-if="canChangeStatus" class="panel pad stack" data-testid="ws-status-panel" :aria-busy="pending.status">
      <h2>变更工作空间状态</h2>
      <label class="field">操作备注
        <input v-model="note" maxlength="300" data-testid="ws-status-note" :disabled="pending.status"
          :aria-invalid="!!noteError" :aria-describedby="noteError ? 'ws-note-error' : undefined" />
      </label>
      <p v-if="noteError" id="ws-note-error" role="alert">{{ noteError }}</p>
      <div class="actions">
        <button v-for="status in statuses" :key="status" type="button" class="small-button"
          :data-testid="'ws-status-btn-' + status" :disabled="!canUpdate(status) || !!intendedStatus" @click="selectStatus(status)">
          {{ status === 'ACTIVE' && detail?.workspace.status !== 'ACTIVE' ? '恢复启用' : labels[status] }}
        </button>
      </div>
      <section v-if="intendedStatus" class="stack confirm" data-testid="ws-status-confirm-card" aria-labelledby="ws-confirm-title">
        <h3 id="ws-confirm-title">确认{{ labels[intendedStatus] }}工作空间</h3>
        <p>{{ targetName }} · <span class="code">{{ workspaceId }}</span></p>
        <p>{{ consequence }}</p>
        <label class="inline"><input v-model="confirmed" type="checkbox" data-testid="ws-status-confirm-check" />我已核对目标空间并确认上述后果</label>
        <div class="actions">
          <button ref="cancelButton" type="button" class="small-button" data-testid="ws-status-cancel" @click="closeConfirmation">取消</button>
          <button type="button" class="primary danger" data-testid="ws-status-confirm-btn"
            :disabled="!confirmed || !canUpdate(intendedStatus)" @click="submitStatus(intendedStatus)">
            确认{{ labels[intendedStatus] }}
          </button>
        </div>
      </section>
      <p v-if="pending.status" role="status" data-testid="ws-status-loading">正在变更空间状态…</p>
      <p v-else-if="feedback || errors.status" :role="errors.status ? 'alert' : 'status'" data-testid="ws-status-feedback">{{ errors.status || feedback }}</p>
    </section>
  </div>
</template>

<style scoped>
.workspace-ops{overflow-wrap:anywhere}
.confirm{padding:16px;border:1px solid var(--alert);border-radius:8px}
.danger{background:var(--alert);color:white;border-color:var(--alert)}
[role=alert],.confirm h3{color:var(--alert)}
.checks{margin:0;padding:0;list-style:none}
.checks li{border-top:1px solid var(--edge);padding-top:10px}
</style>
