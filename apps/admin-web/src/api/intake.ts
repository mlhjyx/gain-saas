import { onScopeDispose } from 'vue';
import { activeUserId, endSession, intakeRole, loginNotice, scope, session } from './admin';
import { adminRequest, ApiError, isId, type Identity } from './desk';

export const stages = {
  received: '待受理', reviewing: '核实中', needs_info: '待补件', pending_review: '待复核',
  approved: '已通过核实', rejected: '已驳回', disputed: '有争议',
};
export const kinds = { initial: '首次申请', transfer: '管理权移交', recovery: '管理权恢复', dispute: '管理权争议' };
export const actions = {
  take: '受理并归类', request_info: '要求补件', submit: '提交复核', approve_direct: '直接核实通过', flag: '标记争议',
  request_resolution: '申请解除争议', resolve: '复核解除争议',
  approve: '通过核实', reject: '驳回并关闭', return: '退回重审',
  execute: '正式执行', reopen: '撤回批准并重新核实',
};
export type Action = keyof typeof actions;
export type Kind = keyof typeof kinds;
export interface Summary {
  reference: string;
  stage: keyof typeof stages;
  kind: Kind;
  version: number;
  submittedAt: string;
  updatedAt: string;
  handlerId: string | null;
}
export interface Queue { items: Summary[]; total: number; page: number; pageSize: number }
export interface Evidence {
  legalName: string;
  region: string;
  registrationNumber: string;
  subjectProof: string;
  authorityProof: string;
  successor: string;
  acceptanceProof: string;
  initiatorProof?: string;
  workspaceId?: string;
}
export interface Detail extends Summary {
  companyName: string;
  email: string;
  region: string | null;
  registrationNumber: string | null;
  supplements: { text: string; createdAt: string }[];
  history: { action: Action | 'supplement'; actorId: string | null; at: string; version: number; reason: string | null }[];
  reason: string | null;
  evidence: Evidence | null;
  handlerValid: boolean;
  independentReviewRequired: boolean;
  resolutionRequested: boolean;
  targetWorkspaceId: string | null;
  execution?: { state: 'waiting' | 'ready' | 'completed'; workspaceId?: string; executedAt?: string; canReopen?: true };
}
export type Decision =
  | { action: 'take'; kind: Kind }
  | { action: 'submit'; evidence: Evidence }
  | { action: 'approve_direct'; evidence: Evidence; reason: string }
  | { action: Exclude<Action, 'take' | 'submit' | 'approve_direct'>; reason: string };

export function tone(stage: Summary['stage']) {
  if (stage === 'approved') return 'verified';
  if (stage === 'rejected' || stage === 'disputed') return 'blocked';
  return stage === 'needs_info' || stage === 'pending_review' ? 'unknown' : '';
}

export const referencePattern = /^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-4[a-fA-F0-9]{3}-[89aAbB][a-fA-F0-9]{3}-[a-fA-F0-9]{12}$/;
export function validReference(value: unknown): value is string {
  return typeof value === 'string' && referencePattern.test(value);
}

export function validSummary(row: Summary) {
  return validReference(row.reference) && Object.hasOwn(stages, row.stage) && Object.hasOwn(kinds, row.kind) &&
    Number.isInteger(row.version) && row.version >= 1 && (row.handlerId === null || isId(row.handlerId));
}

export function own(row: Summary) {
  return !!row.handlerId && row.handlerId.toLowerCase() === activeUserId.value?.toLowerCase();
}

export function canHandleDirectly(row: Detail) {
  return row.independentReviewRequired === false && row.kind === 'initial' && !row.targetWorkspaceId &&
    !row.history.some(h => h.action === 'flag' || h.action === 'request_resolution' || h.action === 'resolve');
}

export function permitted(row: Detail): Action[] {
  if (row.stage === 'approved') {
    if (row.execution?.state === 'completed') return [];
    const e = row.evidence;
    const evidenceReady = Boolean(
      e &&
      [e.legalName, e.region, e.registrationNumber, e.successor, e.subjectProof, e.authorityProof, e.acceptanceProof,
        ...(row.kind === 'transfer' ? [e.initiatorProof ?? ''] : [])]
        .every(value => typeof value === 'string' && value.trim()),
    );
    if (intakeRole.value === 'handler') {
      if (row.execution?.state === 'ready' && canHandleDirectly(row) && own(row) && row.handlerValid && evidenceReady) {
        return row.execution.canReopen === true ? ['execute', 'reopen'] : ['execute'];
      }
      if (row.execution?.state === 'waiting' && row.execution.canReopen === true) return ['reopen'];
      return [];
    }
    if (row.execution?.state !== 'ready' || intakeRole.value !== 'reviewer' || !row.handlerId ||
      !row.handlerValid || own(row) || row.kind === 'dispute' || !evidenceReady ||
      (row.kind !== 'initial' && !row.targetWorkspaceId)) return [];
    return ['execute'];
  }
  if (row.stage === 'disputed') {
    if (intakeRole.value === 'handler' && (!row.resolutionRequested || !row.handlerValid)) return ['request_resolution'];
    if (intakeRole.value === 'reviewer' && row.resolutionRequested === true && row.handlerValid &&
      row.handlerId && !own(row)) return ['resolve'];
    return [];
  }
  if (intakeRole.value === 'handler') {
    if (row.stage === 'reviewing' && own(row) && row.handlerValid) {
      if (row.kind === 'dispute') return ['take', 'request_info', 'flag'];
      if (canHandleDirectly(row)) {
        return ['approve_direct', 'submit', 'request_info', 'flag', 'take'];
      }
      return ['submit', 'request_info', 'flag', 'take'];
    }
    if (['received', 'reviewing', 'needs_info'].includes(row.stage) ||
      (row.stage === 'pending_review' && !row.handlerValid)) return ['take'];
  }
  if (intakeRole.value === 'reviewer' && row.stage === 'pending_review' && row.handlerId && !own(row)) {
    if (!row.handlerValid || !row.evidence || row.kind === 'dispute') return [];
    return ['approve', 'return', 'reject', 'flag'];
  }
  return [];
}

// The router remounts each view on navigation and refresh. Ignore late responses,
// including permission failures from a previous session.
export function useIntake() {
  const controller = new AbortController();
  const current = session.value;
  onScopeDispose(() => controller.abort());
  const active = () => !controller.signal.aborted && !!intakeRole.value && !scope.value && current === session.value;
  async function request<T>(suffix: string, body?: object) {
    if (!active()) return;
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
      const data = await adminRequest<T>('/applications' + suffix, signal, body);
      if (active()) return data;
    } catch (err) {
      if (!active()) return;
      if (err instanceof ApiError && [401, 403].includes(err.status)) {
        // A 403 can be limited to one existing company. Keep the queue only if
        // the server still recognizes this operator and intake assignment.
        if (err.status === 403) {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
          const identity = await adminRequest<Identity>('/session', signal).catch(() => null);
          if (!active()) return;
          if (identity?.user?.id === activeUserId.value && identity?.intakeRole === intakeRole.value) throw err;
        }
        endSession();
        loginNotice.value = '管理会话或企业核实授权已变更，请重新登录。';
      } else throw err;
    }
  }
  return { active, request };
}
