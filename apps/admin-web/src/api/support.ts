import { computed, onScopeDispose, ref, shallowRef } from 'vue';
import { endSession, grant, loginNotice, scope } from './admin';
import { adminRequest, ApiError, time } from './desk';

export interface Acquisition {
  taskId: string; taskRunId: string | null; planId: string | null; engineRunId: string | null;
  memberId: string | null; requestId: string | null; attempt: number | null;
  startedAt: string | null; finishedAt: string | null; status: string; dispatch: string | null;
  admission: 'accepted' | 'rejected' | 'unknown';
  reason: 'entitlement' | 'balance' | 'permission' | 'capacity' | 'source_denied' | 'source_failed'
    | 'dispatch_unknown' | 'other_rejection' | 'conflict' | 'unknown' | 'none';
  explanation: string; next: string; owner: string | null; reviewAt: string | null;
  cost: 'charged' | 'not_charged' | 'pending' | 'unknown'; salesVisible: boolean | null;
  earlyAdopted: number | null; deliveries: number | null; projects: number | null; corrections: number | null;
  evidence: {kind: string; source: string; reference: string; at: string; version: string; isolated: boolean}[];
}
export interface Member {
  userId: string; email: string; role: string; status: string; accountStatus: string; joinedAt: string | null;
  quota: { observedAt: string | null; validUntil: string | null; mode: 'unknown' | 'inherit' | 'disabled' | 'limited' | 'unlimited'; source: string;
    limitBytes: string | null; usedBytes: string | null; reservedBytes: string | null;
    guaranteedBytes: string | null; remainingBytes: string | null };
}
export interface Ticket {
  isolated: boolean;
  id: string; taskRunId: string | null; requestId: string | null; reason: 'customer' | 'supplier' | 'handoff' | 'dispute' | 'unknown';
  ownerId: string; ownerActive: boolean; nextStep: string; reviewAt: string | null;
  state: 'waiting' | 'reviewed' | 'closed'; version: number; updatedAt: string;
  canClose: boolean; canManage: boolean; history: {action: string; actorId: string; at: string}[];
}
interface Money { currency: string; scale: number; units: string }
interface RecordBase {
  id: string; label: string; status: 'healthy' | 'degraded' | 'failed' | 'unknown' | 'verified';
  observedAt: string | null; reference: string | null; isolated: boolean;
}
interface Resource extends RecordBase {
  dataAt: string | null; owner: string | null; coverage: string | null; excluded: string | null;
  recovery: string | null; targetSeconds: number | null; actualSeconds: number | null;
  lossSeconds: number | null; drillAt: string | null; validUntil: string | null;
}
interface Cost extends RecordBase {
  validUntil: string | null;
  report: {
    attemptCount: number; deliveryCount: number; estimatedCount: number; unknownCount: number; pendingCount: number;
    settled: Money[]; receivable: Money | null;
    attempts: {attemptId: string; provider: string; status: 'unknown' | 'estimated' | 'free' | 'settled'; settled: Money[]; estimate?: Money}[];
  };
}
export interface AuditEntry {
  id: string;
  source: 'document' | 'support';
  action: string;
  actorId: string;
  reference: string | null;
  requestId?: string | null;
  taskRunId?: string | null;
  createdAt: string;
  summary: Record<string, string | number | boolean | null>;
}
interface Binding { taskId:string; taskRunId:string; engineRunId:string; planId:string }
interface Charges {reportedCharges:Money[];estimatedCharges:Money[];chargesTruncated:boolean}
interface DataOperation extends Charges {provider:string|null;action:string|null;operations:string;
  confirmedZeroOperations:string;missingCostOperations:string}
interface ModelGroup {
  truncated:boolean;
  rows: (Charges & {task:string|null; provider:string|null; model:string|null; operation:string|null; calls:string;
    inputTokens:string|null; outputTokens:string|null; providerReportedUsd:string|null;
    estimatedUsd:string|null; unclassifiedUsd:string|null; missingCostCalls:string; unprovenModelCalls:string;confirmedZeroCalls:string})[];
}
interface SourceRow {
  sourceClass:string; providersTruncated:boolean; providers:string[]; queries:string; recordCount:string; acceptedCount:string;
  duplicateCount:string; usageQuantity:string; recordedCostCents:string|null; quarantinedCount:string; rejectedCount:string;
}
interface YieldRow {
  provider:string; recordCount:string; newQualifiedCount:string;
  observedCostMicrousd:string|null; costPerNewQualifiedMicrousd:string|null;
}
export interface Results {
  'cost-report': {
    asOf:string; validUntil:string|null; completeRun:boolean; run:Binding|null; truncated:boolean; incomplete:number;
    undated:number; unbound:number; totals:Money[];
    entries:{id:string; reference:string; dataAt:string|null; isolated:boolean; settled:Money[];
      attempts:{id:string;provider:string;amounts:Money[]}[]}[];
  };
  quality: {
    run:Binding|null; effectiveBuyers:number|null; finished:boolean;
    engine: {pendingModelCalls:string; models:ModelGroup; run:{status:string; ambiguousModelTraces:string; models:ModelGroup|null; sources:SourceRow[]|null;
      dataOperations:DataOperation[]|null; dataOperationsTruncated:boolean; sourcesTruncated:boolean; sourceYields:YieldRow[]|null; sourceYieldsTruncated:boolean}}|null;
    email: {eligibleSent:number; replies:number; definition:string;
      hardBounce:{value:number|null;numerator:number|null;denominator:number|null;reason?:string}}|null;
    outcomes:{deliveredBuyers:number|null; smtpAccepted:number|null; smtpHardRejected:number|null;
      attributedHardBounces:number|null; observedHumanReplies:number|null}|null;
  };
  acquisition: {
    observedAt: string; truncated: boolean; items: Acquisition[];
    sales: {inboundOnly: number; multiProjectBuyers: number; corrections: number} | null;
  };
  people: {
    workspace: {id: string; name: string}; people: Member[]; hasMore: boolean;
    storage: {source: 'workspace' | 'platform'; limitBytes: string; maxDocuments: number; maxPerCompany: number};
  };
  cases: { cases: Ticket[]; owners: {id: string; label: string; expiresAt:string}[]; hasMore: boolean };
  evidence: { truncated: boolean; incomplete: number; asOf: string; sources: Resource[]; databases: Resource[]; backups: Resource[]; costs: Cost[] };
  audit: {
    workspaceId: string; asOf: string; readOnly: boolean; canEmergency: boolean;
    previewLimit?: number; truncated: boolean; nextCursor?: string | null; items: AuditEntry[];
  };
}

export const canDiagnose = computed(() => !!grant.value?.actions.includes('diagnose'));
export const canReadCosts = computed(() => !!grant.value?.actions.includes('cost.read'));
export const canReadAudit = computed(() => !!grant.value?.actions.includes('audit.read'));
export const isSuperAdmin = computed(() => grant.value?.consoleRole === 'super_admin');
export const isReadOnlyFinance = computed(() => grant.value?.consoleRole === 'finance_audit' && !canDiagnose.value);

export const consoles = [
  { key: 'customers', title: '客户与开通' },
  { key: 'ops', title: '数据源与渠道运维' },
  { key: 'quality', title: 'AI 质量与成本' },
  { key: 'billing', title: '资金与工单' },
  { key: 'governance', title: '空间操作审计' },
] as const;
export type ConsoleKey = (typeof consoles)[number]['key'];

export const domains = {
  customers: '客户与开通',
  ops: '数据源与渠道运维',
  quality: 'AI 质量与成本',
  billing: '资金与工单',
  governance: '空间操作审计',
  desk: '客户与开通',
  people: '客户与开通 · 成员',
  acquisition: '客户与开通 · 获客诊断',
  rules: '客户与开通 · 空间策略',
  sources: '数据源与渠道运维 · 来源',
  provider_health: '数据源与渠道运维 · 服务商健康',
  storage: '数据源与渠道运维 · 存储备份',
  channel: '数据源与渠道运维 · 企业任务与渠道诊断',
  model: 'AI 质量与成本 · 模型费用',
  finance: 'AI 质量与成本 · 费用凭证',
  cases: '资金与工单 · 工单跟进',
  payment: '资金与工单 · 资金流水',
  subscription: '客户与开通 · 权益',
  search: '授权搜索',
};
export type Domain = keyof typeof domains;

export function consoleForDomain(domain: Domain): ConsoleKey | 'search' {
  if (domain === 'search') return 'search';
  if (['customers', 'desk', 'people', 'acquisition', 'rules', 'subscription'].includes(domain)) return 'customers';
  if (['ops', 'sources', 'provider_health', 'storage', 'channel'].includes(domain)) return 'ops';
  if (['quality', 'model', 'finance'].includes(domain)) return 'quality';
  if (['billing', 'cases', 'payment'].includes(domain)) return 'billing';
  return 'governance';
}

export function allowed(domain: Domain) {
  if (domain === 'governance') return canReadAudit.value;
  if (domain === 'finance' || domain === 'model') return canReadCosts.value;
  if (domain === 'quality' || domain === 'billing' || domain === 'payment') {
    return canReadCosts.value || canDiagnose.value;
  }
  if (domain === 'search') return canReadCosts.value || canDiagnose.value || canReadAudit.value;
  return canDiagnose.value;
}
export function link(domain: Domain, id?: string | null) {
  return domain === 'desk' ? '/' : '/support/' + scope.value + '/' + domain + (id ? '/' + encodeURIComponent(id) : '');
}
export const when = (v: string | null) => v ? time(v) : '未知';
export const bytes = (v: string | null) => v == null ? '未知' : BigInt(v).toLocaleString('zh-CN') + ' B';
export function money(value?: Money | null) {
  if (!value) return '未知';
  const { currency, scale, units } = value;
  const digits = units.padStart(scale + 1, '0');
  return currency + ' ' + (scale ? digits.slice(0, -scale) + '.' + digits.slice(-scale) : digits);
}

// Each panel owns its request. Scope/route changes unmount it, even when a
// transport cannot cancel an already-dispatched request.
export function useSupport<T>() {
  const workspace = scope.value;
  const result = shallowRef<T>();
  const pending = ref(false);
  const error = ref('');
  let active: AbortController | undefined;
  function reset() {
    active?.abort();
    active = undefined;
    result.value = undefined;
    pending.value = false;
    error.value = '';
  }
  onScopeDispose(reset);

  async function load(
    endpoint: keyof Results | `cases/${string}`,
    q = '',
    body?: object,
    extraParams?: Record<string, string>,
  ) {
    const permitted = endpoint === 'cost-report' ? canReadCosts.value
      : endpoint === 'quality' ? canDiagnose.value && canReadCosts.value
      : endpoint === 'audit'
      ? canReadAudit.value
      : endpoint === 'evidence'
        ? (canDiagnose.value || canReadCosts.value)
        : canDiagnose.value;
    if (workspace !== grant.value?.id || !permitted) return;
    active?.abort();
    const controller = new AbortController();
    active = controller;
    pending.value = true;
    result.value = undefined;
    error.value = '';
    const timer = window.setTimeout(() => controller.abort(), endpoint === 'quality' ? 50000 : 15000);
    try {
      const params = new URLSearchParams();
      if (q) params.set('q', q);
      if (extraParams) {
        for (const [key, value] of Object.entries(extraParams)) {
          if (value) params.set(key, value);
        }
      }
      const queryString = params.toString();
      const suffix = queryString ? '?' + queryString : '';
      const data = await adminRequest<T & {workspaceId:string}>(
        '/support/' + workspace + '/' + endpoint + suffix, controller.signal, body);
      if (active !== controller || scope.value !== workspace) return;
      if (data.workspaceId !== workspace || (endpoint === 'people' &&
        (data as unknown as Results['people']).workspace.id !== workspace)) throw new Error();
      result.value = data;
      return data;
    } catch (err) {
      if (active !== controller || scope.value !== workspace) return;
      const status = err instanceof ApiError ? err.status : 0;
      if (status === 401 || (status === 403 && !body)) {
        endSession();
        loginNotice.value = '登录已失效，请重新登录。';
      } else if (status === 403) {
        error.value = '当前权限不允许此操作，请刷新并核对授权。';
      } else if (status === 409) {
        error.value = '记录或处理条件已变化，请刷新核对最新状态。';
      } else if (status === 400) {
        error.value = '请核对输入格式和编号。';
      } else if (status === 404) {
        error.value = '当前范围未找到可用记录。';
      } else {
        error.value = body
          ? '尚未确认操作结果，请先刷新工单核实，避免重复提交。'
          : '暂时未取得证据，请稍后再查。';
      }
    } finally {
      window.clearTimeout(timer);
      if (active === controller) pending.value = false;
    }
  }
  return {result, pending, error, load, reset};
}
