import { adminRequest, ApiError, isId, time, type AdminConsoleRole, type AdminPlatformAction, type AdminPlatformRole, type AdminRole, type Decision, type Grant, type Identity, type Inspection, type Proposal } from './desk';
import { computed, ref, shallowRef } from 'vue';

const VALID_CONSOLE_ROLES = new Set<AdminConsoleRole>(['super_admin', 'ops_support', 'finance_audit']);
const ROLE_LABELS: Record<AdminRole, string> = {
  super_admin: '超级管理员',
  operator: '运营与客服 · 运营',
  support: '运营与客服 · 客服',
  reviewer: '运营与客服 · 原复核',
  finance: '只读财务/审计',
};
const CONSOLE_ROLE_LABELS: Record<AdminConsoleRole, string> = {
  super_admin: '超级管理员',
  ops_support: '运营与客服',
  finance_audit: '只读财务/审计',
};
export function roleLabel(entry: Pick<Grant, 'role' | 'consoleRole'>) {
  return ROLE_LABELS[entry.role] ?? CONSOLE_ROLE_LABELS[entry.consoleRole] ?? '管理岗位';
}
export function consoleRoleLabel(consoleRole: AdminConsoleRole) {
  return CONSOLE_ROLE_LABELS[consoleRole] ?? '管理岗位';
}

export interface Company {
  id: string;
  name: string;
  customer: string;
  owner: string;
  role: string;
  companyUsed?: number;
  companyLimit: number;
  spaceUsed: number;
  spaceLimit: number;
  configured?: number;
  version: number;
}
export const statusLabels = {
  blocked: '受阻', unknown: '待核实', delayed: '同步延迟', verified: '已验证',
};
export interface Issue {
  id: string;
  workspace: string;
  title: string;
  kind: 'quota' | 'cost' | 'version' | 'receipt' | 'missing';
  state: keyof typeof statusLabels;
  time: string;
  source: string;
  message: string;
  decision?: {label: string; used: number; limit: number}[];
  next: string;
}
interface Money { currency: string; units: string; scale: number }
interface Cost {
  attemptCount: number;
  deliveryCount: number;
  unknownCount: number;
  settled: Money[];
  receivable: Money | null;
}
interface Desk { companies: Company[]; issues: Issue[]; replay: Cost[] }

export const rehearsal = import.meta.env.DEV && import.meta.env.MODE === 'rehearsal';
export const profiles = rehearsal ? [
  { id: 'support', label: '客服', scope: '单一空间' },
  { id: 'operator', label: '运营', scope: '两个空间' },
] : [];
const key = 'gain.admin.readonly.profile';
const scopeKey = 'gain.admin.readonly.scope';
const data = shallowRef<Desk>();
const role = ref('');
const selected = ref('');
let pending: AbortController | undefined;
let generation = 0;
const identity = shallowRef<Identity>();
export const session = computed(() => rehearsal ? profiles.find(p => p.id === role.value)
  : identity.value && { label: identity.value.user.email });
export const activeUserId = computed(() => identity.value?.user.id);
function authorizedIntake(payload?: Identity) {
  const role = payload?.intakeRole;
  return (role === 'handler' || role === 'reviewer') && isId(payload?.user?.id) ? role : undefined;
}
function authorizedPlatform(payload?: Identity): AdminPlatformRole | undefined {
  const role = payload?.platformRole;
  return (role === 'super_admin' || role === 'ops_support') &&
    Array.isArray(payload?.platformActions) && isId(payload?.user?.id) ? role : undefined;
}
export const intakeRole = computed(() => authorizedIntake(identity.value));
export const platformRole = computed(() => authorizedPlatform(identity.value));
export const platformActions = computed<AdminPlatformAction[]>(() =>
  platformRole.value && Array.isArray(identity.value?.platformActions) ? identity.value.platformActions : [],
);
export const canReadCooperation = computed(() => platformActions.value.includes('platform.cooperation.read'));
export const canEraseCooperation = computed(() =>
  platformRole.value === 'super_admin' && platformActions.value.includes('platform.cooperation.erase'),
);
export const canReadProviderHealth = computed(() => platformActions.value.includes('platform.provider_health.read'));
export const canRefreshProviderHealth = computed(() => platformActions.value.includes('platform.provider_health.refresh'));
export const canManagePlatformWorkspaces = computed(() =>
  platformRole.value === 'super_admin' && platformActions.value.includes('platform.workspaces.manage'),
);
export const inspection = shallowRef<Inspection>();
export const grant = computed(() => identity.value?.workspaces.find(w => w.id === selected.value));
export const grants = computed(() => identity.value?.workspaces ?? []);
export const intakeOnly = computed(() => !!intakeRole.value && !grants.value.length && !platformRole.value);
export const platformOnly = computed(() => !!platformRole.value && !grants.value.length && !intakeRole.value);
export const scopes = computed(() => rehearsal ? companies.value : grants.value);
export const recentScopes = ref<string[]>([]);
export const disabled = ref(false);
export const loginNotice = ref('');
export const readNotice = ref('');
export const writeNotice = ref('');
export const saving = ref(false);
let expiryTimer: number | undefined;
let latestRequest = '';
const savedScope = 'gain.admin.scope';
const sessionChange = !rehearsal && typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel('gain.admin.session') : undefined;
if (sessionChange) sessionChange.onmessage = () => { if (identity.value) expire(); };
// Keep uncertain submissions local to this session. A repeated preview of the
// same frozen inputs must reuse its key until the operation is accounted for.
const uncertain = new Map<string, Proposal>();
export function proposalFor(workspace: string, fields: Omit<Proposal, 'operationId'>): Proposal {
  const prior = uncertain.get(workspace);
  if (prior && prior.snapshot === fields.snapshot && prior.expectedVersion === fields.expectedVersion &&
      prior.maxPerCompany === fields.maxPerCompany && prior.maxPerWorkspace === fields.maxPerWorkspace &&
      prior.maxBytesPerWorkspace === fields.maxBytesPerWorkspace &&
      prior.reason === fields.reason) return prior;
  return { ...fields, operationId: crypto.randomUUID() };
}
export const busy = ref(false);
export const unavailable = ref(false);
export const scope = computed(() => selected.value);
export const companies = computed(() => data.value?.companies ?? []);
export const issues = computed(() => (data.value?.issues ?? []).filter(row =>
  (!selected.value || selected.value === row.workspace) &&
  companies.value.some(c => c.id === row.workspace)));
export const replay = computed(() => data.value?.replay ?? []);
export function company(id: unknown) {
  if (selected.value && id !== selected.value) return undefined;
  return companies.value.find(c => c.id === id);
}
export function switchScope(id: string) {
  if (!rehearsal) {
    if (saving.value || !identity.value || (id && !grants.value.some(w => w.id === id))) return;
    if (id) recentScopes.value = [id, ...recentScopes.value.filter(key => key !== id)].slice(0, 5);
    resetDesk();
    selected.value = id;
    sessionStorage.setItem(savedScope, id);
    return;
  }
  if (id && !companies.value.some(c => c.id === id)) return;
  if (rehearsal) sessionStorage.setItem(scopeKey, id);
  selected.value = id;
}
export function resetDesk() {
  generation++;
  pending?.abort();
  inspection.value = undefined;
  data.value = undefined;
  readNotice.value = '';
  writeNotice.value = '';
  busy.value = saving.value = false;
  latestRequest = '';
}

export function endSession() {
  resetDesk();
  window.clearTimeout(expiryTimer);
  identity.value = undefined;
  recentScopes.value = [];
  uncertain.clear();
  role.value = '';
  selected.value = '';
  unavailable.value = false;
  if (rehearsal) {
    sessionStorage.removeItem(key);
    sessionStorage.removeItem(scopeKey);
  }
}
export async function openSession(id: string, previousScope = '') {
  endSession();
  if (!rehearsal || !profiles.some(p => p.id === id)) return false;
  const current = generation;
  const controller = new AbortController();
  pending = controller;
  busy.value = true;
  const timer = window.setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch('/api/admin/v1/desk', {
      headers: { 'x-sample-role': id }, signal: controller.signal, cache: 'no-store',
      credentials: 'omit', redirect: 'error',
    });
    if (!response.ok) throw new Error();
    const result: Desk = await response.json();
    if (current !== generation) return false;
    if (![result.companies, result.issues, result.replay].every(Array.isArray)) throw new Error();
    if (previousScope && !result.companies.some(c => c.id === previousScope)) return false;
    sessionStorage.setItem(scopeKey, previousScope);
    sessionStorage.setItem(key, id);
    selected.value = previousScope;
    data.value = result;
    role.value = id;
    return true;
  } catch {
    if (current === generation) unavailable.value = true;
    return false;
  } finally {
    window.clearTimeout(timer);
    if (current === generation) busy.value = false;
  }
}
export async function restoreSession() {
  if (!rehearsal) return authenticate();
  const id = sessionStorage.getItem(key);
  if (id) await openSession(id, sessionStorage.getItem(scopeKey) ?? '');
}

function expire() {
  endSession();
  loginNotice.value = '管理会话已过期或权限有变，请重新登录。';
}

export function endWorkspaceOpsSession(result = '') {
  sessionStorage.removeItem(savedScope);
  expire();
  if (result) loginNotice.value = result + ' ' + loginNotice.value;
}

export async function authenticate(credentials?: { email: string; password: string; code: string }) {
  if (rehearsal || busy.value) return false;
  endSession();
  loginNotice.value = '';
  busy.value = true;
  disabled.value = false;
  const current = generation;
  try {
    const payload = await adminRequest<Identity>(credentials ? '/auth/login' : '/session', AbortSignal.timeout(10000), credentials);
    if (generation !== current) return false;
    const lifetime = Date.parse(payload.expiresAt) - Date.now();
    if (!payload.user?.email || !Array.isArray(payload.workspaces) ||
      (!payload.workspaces.length && !authorizedIntake(payload) && !authorizedPlatform(payload)) || !(lifetime > 0) ||
      !payload.workspaces.every(w => isId(w.id) && VALID_CONSOLE_ROLES.has(w.consoleRole) && Array.isArray(w.actions))) throw new Error();
    const last = credentials || !payload.workspaces.length ? null : sessionStorage.getItem(savedScope);
    if (last && !payload.workspaces.some(w => w.id === last)) {
      loginNotice.value = '此前选择的空间已不可用，请重新登录。';
      sessionStorage.removeItem(savedScope);
      return false;
    }
    sessionStorage.setItem(savedScope, last || '');
    if (credentials) sessionChange?.postMessage('changed');
    identity.value = payload;
    selected.value = last || '';
    expiryTimer = window.setTimeout(expire, lifetime);
    return true;
  } catch (err) {
    if (generation === current) {
      disabled.value = err instanceof ApiError && err.disabled;
      loginNotice.value = err instanceof ApiError && err.status === 429 ? '操作频繁，请稍后再试。'
        : err instanceof ApiError && [400,401,403].includes(err.status)
          ? credentials ? '登录失败，请核对账号、密码、验证码及管理授权。' : ''
          : '暂时无法连接管理服务，请稍后再试。';
    }
    return false;
  } finally {
    if (generation === current) busy.value = false;
  }
}

export async function logout() {
  endSession();
  if (rehearsal) return;
  sessionStorage.removeItem(savedScope);
  sessionChange?.postMessage('changed');
  busy.value = true;
  loginNotice.value = '';
  try {
    await adminRequest('/auth/logout', AbortSignal.timeout(8000), {});
  } catch {
    loginNotice.value = '本页已清空。未确认服务端退出，请关闭管理页面并核实会话。';
  } finally {
    busy.value = false;
  }
}

const reason = { workspace: '空间资料份数', company: '公司资料份数', both: '空间与公司资料份数', bytes: '存储空间' };

function describe(d: Decision, result: Inspection): Issue {
  const name = result.current.companies.find(c => c.companyId === d.companyId)?.name ?? d.companyId;
  return {
    id: d.requestId, workspace: result.current.workspaceId, title: reason[d.dimension] + '不足',
    kind: 'quota', state: 'blocked', time: time(d.decidedAt), source: '企业资料上传',
    message: name + ' 的申请受阻，命中' + reason[d.dimension] + '限制。判定时执行版本为 v' + d.version + '。' +
      (d.dimension === 'bytes' && d.workspaceBytes && d.requestedBytes && d.maxBytesPerWorkspace
        ? '当时空间已用及预占 ' + d.workspaceBytes + ' B，申请 ' + d.requestedBytes + ' B，上限 ' + d.maxBytesPerWorkspace + ' B。' : ''),
    decision: [
      {label:'空间份数',used:d.workspaceCount,limit:d.maxPerWorkspace},
      {label:'公司份数',used:d.companyCount,limit:d.maxPerCompany},
    ],
    next: d.dimension === 'bytes' ? '检查存储用量。调整份数无法解决字节不足。'
      : '核对现有权益、在传文件和执行版本。确认额度生效后，请原成员从原任务重试并验证文件可读。',
  };
}

export async function inspect(requestId = '') {
  const w = grant.value;
  if (!w || rehearsal) return;
  const previousNotice = writeNotice.value;
  resetDesk();
  writeNotice.value = previousNotice;
  latestRequest = requestId;
  if (!w.actions.includes('diagnose')) {
    readNotice.value = w.actions.includes('cost.read') || w.actions.includes('audit.read')
      ? '当前岗位为只读财务/审计，请从 AI 质量与成本、资金与工单（只读）或审计日志查看。'
      : '当前岗位没有诊断权限。';
    return;
  }
  if (requestId && !isId(requestId)) {
    readNotice.value = '请核对完整的上传请求号。';
    return;
  }
  const seq = generation;
  const controller = new AbortController();
  pending = controller;
  busy.value = true;
  const timer = window.setTimeout(() => controller.abort(), 12000);
  try {
    const query = requestId ? '?requestId=' + requestId : '';
    const result = await adminRequest<Inspection>('/desk/' + w.id + query, controller.signal);
    if (seq !== generation) return;
    const s = result.current;
    if (s.workspaceId !== w.id || (s.decision && s.decision.requestId !== requestId) ||
        !Array.isArray(s.recent) || !Array.isArray(s.companies) || !Array.isArray(result.changes)) throw new Error();
    const rows = s.recent.map(d => describe(d, result));
    if (requestId) {
      const found = s.decision;
      rows.splice(0, rows.length, found ? describe(found, result) : {
        id: requestId, workspace: w.id, title:'缺少原始判定', kind:'missing', state:'unknown',
        source:'企业资料上传', time:'未知', message:'当前空间没有查到对应拒绝记录，无法确认当时的原因。',
        next:'请核对空间和请求号。当前用量不能证明当时的判定。',
      });
    }
    const previous = uncertain.get(w.id);
    if (previous && (result.changes.some(row => row.id === previous.operationId) ||
        result.history?.some(entry => entry.operationId === previous.operationId))) uncertain.delete(w.id);
    data.value = { companies: [{
      id:w.id, name:w.name, customer:'工作空间', role:w.role, owner:'未提供',
      companyLimit:s.maxPerCompany, spaceUsed:s.workspaceCount, spaceLimit:s.maxPerWorkspace,
      configured:result.configured?.maxDocumentsPerCompany, version:s.version,
    }], issues:rows, replay:[] };
    inspection.value = result;
  } catch (err) {
    if (seq !== generation) return;
    if (err instanceof ApiError && [401,403].includes(err.status)) return expire();
    readNotice.value = '无法取得当前空间的执行回执，请稍后重查。';
  } finally {
    window.clearTimeout(timer);
    if (seq === generation) busy.value = false;
  }
}

export async function applyLimitDirect(input: Proposal) {
  const w = grant.value;
  if (!w || !inspection.value || busy.value || saving.value || !w.actions.includes('quota.change')) return;
  const id = input.operationId;
  if (!isId(id)) return;
  const seq = generation;
  saving.value = true;
  writeNotice.value = '';
  uncertain.set(w.id, input);
  try {
    const result = await adminRequest<{ state: string }>('/desk/' + w.id + '/apply', AbortSignal.timeout(15000), input);
    if (seq !== generation) return;
    const states: Record<string, string> = {
      pending: '已提交执行端，回执待核。请点击“只核对执行回执”，不要重复提交。',
      superseded: '原操作已失效或被新版本取代，请核对当前生效额度。',
      applied: '执行端已确认应用最新份数与总字节上限。仍需原成员重试并验证上传结果。',
    };
    if (result.state === 'applied' || result.state === 'superseded') uncertain.delete(w.id);
    writeNotice.value = (states[result.state] ?? '结果待核，请核对原操作。') + ' 操作号 ' + id;
  } catch (err) {
    if (seq !== generation) return;
    if (err instanceof ApiError && err.status === 401) return expire();
    writeNotice.value = (err instanceof ApiError && [400, 403, 404, 409].includes(err.status)
      ? '直接应用未通过，请核对空间授权、合同权益、预览版本、字节范围及待核记录。'
      : '未收到确定结果，请先核对执行回执，避免重复提交。') + ' 操作号 ' + id;
  } finally {
    if (seq === generation) {
      saving.value = false;
      await inspect(latestRequest);
    }
  }
}

export async function reconcileChange(id: string) {
  const w = grant.value;
  if (!w || !inspection.value || busy.value || saving.value ||
    (!w.actions.includes('quota.change') && !w.actions.includes('quota.approve')) || !isId(id)) return;
  const seq = generation;
  saving.value = true;
  writeNotice.value = '';
  try {
    const result = await adminRequest<{ state: string }>('/desk/' + w.id + '/changes/' + id + '/reconcile',
      AbortSignal.timeout(15000), {});
    if (seq !== generation) return;
    const states: Record<string, string> = {
      pending: '执行端尚未确认结果，请稍后再次核对回执。',
      superseded: '原操作已确认未生效或被新版本取代，可以重新发起调整。',
      applied: '已确认执行回执并同步最新工作空间配置。',
    };
    if (result.state === 'applied' || result.state === 'superseded') uncertain.delete(w.id);
    writeNotice.value = (states[result.state] ?? '结果待核，请核对原操作。') + ' 操作号 ' + id;
  } catch (err) {
    if (seq !== generation) return;
    if (err instanceof ApiError && err.status === 401) return expire();
    writeNotice.value = (err instanceof ApiError && [400, 403, 404, 409].includes(err.status)
      ? '无法核对该待核操作，请刷新核对当前权限和版本。'
      : '暂时无法读取执行回执，请稍后重试。') + ' 操作号 ' + id;
  } finally {
    if (seq === generation) {
      saving.value = false;
      await inspect(latestRequest);
    }
  }
}

export async function saveChange(input: Proposal | string) {
  const w = grant.value;
  const approve = typeof input === 'string';
  if (!w || !inspection.value || busy.value || saving.value ||
    !w.actions.includes(approve ? 'quota.approve' : 'quota.change')) return;
  const id = approve ? input : input.operationId;
  if (!isId(id)) return;
  const seq = generation;
  saving.value = true;
  writeNotice.value = '';
  if (!approve) uncertain.set(w.id, input);
  try {
    const result = await adminRequest<{ state: string }>('/desk/' + w.id + '/changes' + (approve ? '/' + id + '/approve' : ''),
      AbortSignal.timeout(15000), approve ? {} : input);
    if (seq !== generation) return;
    const states: Record<string,string> = {
      proposed:'申请已登记，等待另一人审批。经办人可正常退出。若经办人身份或目标空间授权发生变化，需重新申请。', pending:'已审批，执行结果待核。核对回执不会重新下发调整。', superseded:'原申请已失效或被新版本取代，请核对当前生效额度。',
      applied:'执行端已确认应用。仍需原成员重试并验证文件可读。',
    };
    if (!approve && Object.hasOwn(states, result.state)) uncertain.delete(w.id);
    writeNotice.value = (states[result.state] ?? '结果待核，请核对原操作。') + ' 操作号 ' + id;
  } catch (err) {
    if (seq !== generation) return;
    if (err instanceof ApiError && err.status === 401) return expire();
    writeNotice.value = (err instanceof ApiError && [400,403,404,409].includes(err.status)
      ? '操作未通过，请核对经办人身份、目标空间授权、预览版本、有效期及待核记录。'
      : '未收到确定结果，请先重查操作记录，避免重复提交。') + ' 操作号 ' + id;
  } finally {
    if (seq === generation) {
      saving.value = false;
      await inspect(latestRequest);
    }
  }
}
