import { computed, onScopeDispose } from 'vue';
import { adminRequest, ApiError, isId } from './desk';
import { endSession, grant, loginNotice, platformActions, platformRole, scope, session } from './admin';

export const canReadResources = computed(() => platformActions.value.includes('platform.resources.read'));
export const canManageResources = computed(() => platformRole.value === 'super_admin' &&
  platformActions.value.includes('platform.resources.manage'));
export const canReviewChannels = computed(() => platformActions.value.includes('platform.channels.review'));
export const canReviewDispatch = computed(() => grant.value?.actions.includes('dispatch.review') === true);
export const resourcePath = '/resources/providers';

export function sourceDeleteConsequence(key: string) {
  return '永久删除监控源“' + key + '”，所有企业将无法再使用该监控源。';
}

export function resourceError(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'RESOURCE_CHANGED': return '记录已变化，请刷新后重新核对。';
      case 'HIGH_RISK_CONFIRMATION_REQUIRED': return '请重新核对操作对象与影响，确认后再提交。';
      case 'SCHEDULE_CHANGE_UNCONFIRMED': return '无法确认计划变更结果，请先核对计划与操作记录。';
      case 'RESOURCE_AUDIT_UNAVAILABLE': return '操作审计暂不可用，本次没有执行。';
      case 'RESOURCE_OUTCOME_UNCONFIRMED': return '操作结果待核对，请先查原记录。';
      case 'SCHEDULE_TRIGGER_UNCONFIRMED': return '无法确认是否已触发调度，请先查看执行记录，再决定是否重新触发。';
      case 'SCHEDULE_WORKFLOW_RETIRED': return '该工作流已退役，不能恢复或触发。';
      case 'SCHEDULE_WORKFLOW_TYPE_UNAVAILABLE': return '无法确认工作流类型，请先核对调度详情。';
      case 'TEMPORAL_UNAVAILABLE': return '暂时无法核对调度服务。若已提交操作，请先查看执行记录。';
      case 'HAS_DATA': return '该监控源已有历史数据，不能删除，可以改为归档。';
      case 'DUPLICATE': return '编号已存在，请核对输入或查看原记录。';
      case 'CHANNEL_RECORD_VERSION_CONFLICT': return '记录内容已更新，本次复核未生效。请重新打开后逐条核对。';
      case 'CHANNEL_MANIFEST_CHANGED': return '渠道配置已更新，请重新打开再编辑。';
      case 'RESOURCE_CONFIG_PROTECTED': return '配置包含受保护的字段，请只调整可见设置。';
    }
    if (error.status === 401) return '管理会话已过期，请重新登录。';
    if (error.status === 403) return '当前账号没有这项操作权限。';
    if (error.status === 404) return '没有找到对应的记录，请核对编号。';
    if (error.status === 409) return '当前状态不允许此操作，请刷新并核对原记录。';
    if (error.status === 413) return '提交内容过大，请减少本次记录数或配置内容。';
    if (error.status === 400 || error.status === 422) return '提交内容不符合要求，请检查编号、配置和必填字段。';
    if (error.status === 429) return '操作过于频繁，请先核对上次结果。';
  }
  return '暂时无法确认结果。若已提交变更，请先核对原记录，不要重复提交。';
}

export function withResourceRequestId(message: string, error: unknown): string {
  return error instanceof ApiError && error.requestId
    ? message + ' 核对编号 ' + error.requestId
    : message;
}

// Keep component requests scoped to their original session and workspace.
export function useResourceApi(workspaceId?: string) {
  const controller = new AbortController();
  const initial = session.value;
  onScopeDispose(() => controller.abort());
  const active = () => !controller.signal.aborted && !!initial && session.value === initial &&
    (workspaceId === undefined
      ? !scope.value && canReadResources.value
      : isId(workspaceId) && workspaceId === scope.value && grant.value?.actions.includes('diagnose') === true);
  const root = '/ops/resources' + (workspaceId === undefined ? '' : '/workspaces/' + workspaceId);
  async function request<T>(suffix: string, body?: object, method?: 'GET' | 'POST' | 'PATCH'): Promise<T> {
    if (!active()) throw new ApiError(403);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(50_000)]);
      const result = await adminRequest<{data:T}>(root + suffix, signal, body, method);
      if (!active()) throw new DOMException('View changed', 'AbortError');
      if (!result || result.data == null) throw new ApiError(502);
      return result.data;
    } catch (error) {
      if (active() && error instanceof ApiError && error.status === 401) {
        endSession();
        loginNotice.value = '管理会话或授权已改变，请重新登录。';
      }
      throw error;
    }
  }
  return { active, request };
}
