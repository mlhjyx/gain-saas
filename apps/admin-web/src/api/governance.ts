import { computed, onScopeDispose } from 'vue';
import { endSession, loginNotice, platformActions, platformRole, scope, session } from './admin';
import { ApiError, adminRequest, isId } from './desk';
import { resourceError } from './resources';

export const canReadGovernance = computed(
  () => platformRole.value === 'super_admin' && platformActions.value.includes('platform.governance.read'),
);
export const canManageGovernance = computed(
  () => canReadGovernance.value && platformActions.value.includes('platform.governance.manage'),
);

export function useGovernanceApi() {
  const initial = session.value;
  const controller = new AbortController();
  onScopeDispose(() => controller.abort());
  const active = () =>
    !controller.signal.aborted && !!initial && session.value === initial && !scope.value && canReadGovernance.value;
  async function request<T>(suffix: string, body?: object) {
    if (!active() || (body !== undefined && !canManageGovernance.value)) throw new ApiError(403);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(50_000)]);
      const result = await adminRequest<{ data: T; requestId?: string }>('/ops/governance' + suffix, signal, body);
      if (!active()) throw new DOMException('View changed', 'AbortError');
      if (!result || result.data == null) throw new ApiError(502);
      return result;
    } catch (error) {
      if (active() && error instanceof ApiError && error.status === 401) {
        endSession();
        loginNotice.value = '会话或权限已变化，请重新登录。';
      }
      throw error;
    }
  }
  return { active, request };
}

const messages: Record<string, string> = {
  GOVERNANCE_TARGET_CHANGED: '操作对象或状态已变化，请重新读取并确认。',
  GOVERNANCE_OUTCOME_UNCONFIRMED: '操作结果待核对。请先刷新并查阅审计记录。',
  GOVERNANCE_REJECTED: '引擎拒绝了这次变更，请刷新后核对当前状态。',
  INVALID_GOVERNANCE_INPUT: '请核对编号、筛选条件及必填项。',
  AGENT_RESPONSE_INVALID: '暂时无法核对运营代理状态，请稍后刷新。',
  WORKSPACE_PURGE_REASON_PRIVATE: '理由请只填写工单号或必要的业务依据，不要包含邮箱或个人资料。',
  WORKSPACE_PURGE_REASON_REQUIRED: '请填写 1 至 500 字的单行申请理由。',
  WORKSPACE_PURGE_EXCEPTION_UNAVAILABLE: '当前空间不适用提前清理，请重新查询清理资格。',
  WORKSPACE_PURGE_FORBIDDEN: '当前账号不在清理执行名单内。',
  WORKSPACE_PURGE_APPROVER_REQUIRED: '当前账号没有提前审批资格。',
  WORKSPACE_PURGE_APPROVAL_INVALID: '批准已过期、已使用或不属于该企业，请重新核对。',
  WORKSPACE_PURGE_SELF_APPROVAL: '提前清理需要另一名有资格的负责人批准。',
  WORKSPACE_PURGE_APPROVAL_PENDING: '已有提前清理申请，请查看原申请。',
  WORKSPACE_PURGE_IDENTITY_REVIEW_REQUIRED: '涉及企业主档或受保护身份，须先核实数据保留要求。没有执行清理。',
  WORKSPACE_PURGE_COOLDOWN: '还未满足等待期或缺少可靠的停用时间，请核对提前审批。',
  WORKSPACE_PURGE_REQUIRES_INACTIVE: '仅可清理已停用或已归档的企业空间。',
  WORKSPACE_PURGE_STATE_MISMATCH: '空间状态或清理原单已变化，请刷新后核对。',
  WORKSPACE_PURGE_NOT_CONFIGURED: '清理服务尚未配置，未发起清理。',
  WORKSPACE_PURGE_IN_PROGRESS: '正在清理，请查看原回执。',
  WORKSPACE_PURGE_ALREADY_STARTED: '该空间已经进入清理流程，请查看原回执。',
  ENGINE_PURGE_RECEIPT_INVALID: '引擎回执无法与原单核对，请查看本地记录和引擎状态。',
  ENGINE_PURGE_UNREACHABLE: '暂时联系不上清理引擎。请查原回执，核对本地清理结果。',
  CONFIRM_NAME_MISMATCH: '空间全名不匹配，本次没有执行清理。',
};
export function governanceError(error: unknown) {
  const message = error instanceof ApiError && error.code ? messages[error.code] : undefined;
  const reference = error instanceof ApiError && isId(error.requestId) ? ' 核对编号 ' + error.requestId : '';
  return (message ?? resourceError(error)) + reference;
}

export function purgeConsequence(kind: 'approve' | 'execute' | 'retry', reference?: string): string {
  if (kind === 'approve')
    return '批准提前清理申请 ' + reference + '，申请人可在批准有效期内执行清理。本次不删除数据。';
  if (kind === 'retry')
    return '继续处理清理回执 ' + reference + '，仅重试原单未完成的引擎清理。已删除的数据无法恢复。';
  return (
    '永久清理该企业空间的数据并撤销登录，已删除的数据无法恢复。' +
    (reference ? '使用提前批准 ' + reference + '。' : '')
  );
}
