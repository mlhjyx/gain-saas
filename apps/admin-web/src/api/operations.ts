import { computed, onScopeDispose, ref, shallowRef } from 'vue';
import { endSession, loginNotice, platformActions, platformRole, scope, session } from './admin';
import { adminRequest, ApiError } from './desk';

export const canReadOperations = computed(
  () => platformRole.value === 'super_admin' && platformActions.value.includes('platform.operations.read'),
);
export const canExportOperations = computed(
  () => canReadOperations.value && platformActions.value.includes('platform.operations.export'),
);
export function accountTarget(userId: string, status: 'active' | 'disabled') {
  return {
    targetId: userId,
    targetLabel: '客户账号 ' + userId,
    consequence:
      status === 'disabled'
        ? '停用该账号，撤销其在所有企业的登录会话并断开实时连接。所有企业均受影响。'
        : '恢复该账号在所有企业的登录资格，不恢复已撤销的会话，不变更任职或企业权限。',
  };
}
const classLabels = { live: '实际业务', test: '测试', demo: '演示', unclassified: '未分类' };
export function classificationTarget(workspaceId: string, next: keyof typeof classLabels) {
  return {
    targetId: workspaceId,
    targetLabel: '企业空间 ' + workspaceId,
    consequence:
      '将此企业的跟进分类确认为“' +
      classLabels[next] +
      '”。即使分类相同也会产生新版本，旧记录不能沿用原资格。' +
      (next === 'live' ? '后续记录仍须符合原业务条件才能进入实际跟进。' : '后续记录不能作为实际业务跟进来源。'),
  };
}
export function replayTarget(workspaceId: string, eventId: string, generation: number) {
  return {
    targetId: eventId,
    targetLabel: '企业 ' + workspaceId + ' 的隔离事件',
    consequence:
      '按原事件 ' +
      eventId +
      ' 和当前代次 ' +
      generation +
      ' 重新排队。只处理该企业的原单，处理成功会更新企业业务记录。排队不代表成功。',
  };
}

export const canManageAccounts = computed(
  () => canReadOperations.value && platformActions.value.includes('platform.operations.account'),
);
export const canManageFollowupClass = computed(
  () => canReadOperations.value && platformActions.value.includes('platform.operations.classify'),
);
export const canReplayOperations = computed(
  () => canReadOperations.value && platformActions.value.includes('platform.operations.replay'),
);

export type ExportKind = 'sources' | 'entities' | 'fetches' | 'leads';
export function operationsError(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'HIGH_RISK_CONFIRMATION_REQUIRED':
        return '请重新核对操作对象、范围及后果。';
      case 'OPERATIONS_TARGET_CHANGED':
        return '账号已变更，请重新查询并核对。';
      case 'EMPLOYMENT_REVIEW_REQUIRED':
        return '需要先办理账号激活或任职复核，无法在这里直接启用。';
      case 'FOLLOWUP_CLASS_CONFLICT':
        return '企业已归档或分类版本已变化，请先刷新核对。';
      case 'EVENT_REPLAY_DISABLED':
        return '后台重放开关已关闭，未重新排队。';
      case 'REPLAY_IN_PROGRESS':
        return '原单已在排队，请查询原回执。';
      case 'OPERATION_KEY_REUSED':
        return '原办理编号已用于其他内容，请核对原单和历史。';
      case 'GENERATION_CONFLICT':
        return '事件处理代次已变化，请刷新后核对。';
      case 'OPERATIONS_INVALID_ACTION':
        return '请核对办理内容、对象编号和当前版本。';
      case 'OPERATIONS_UNCONFIRMED':
        return '办理结果暂未确认，请先刷新并核对原记录和审计。';
      case 'EXPORT_AUDIT_UNAVAILABLE':
        return '导出审计不可用，没有生成下载。';
      case 'EXPORT_RATE_LIMITED':
        return '本账号已达到每小时导出上限，请稍后再试。';
      case 'OPERATIONS_INVALID_FILTER':
        return '请核对筛选内容。如果查询战役指标，起止时间最多相隔 365 天。';
      case 'OPERATIONS_INVALID_EXPORT':
        return '导出条件无效，请重新选择企业和筛选项。';
      case 'WORKSPACE_NOT_FOUND':
        return '企业空间不存在或已完成清理。';
      case 'EVENT_NOT_FOUND':
        return '在当前企业中未找到这条事件。';
      case 'OPS_NOT_CONFIGURED':
        return '运营数据库尚未配置，暂时无法读取。';
      case 'INVALID_CURSOR':
        return '翻页位置已失效，请从第一页重新查询。';
    }
    if (error.status === 403) return '当前账号没有此项平台权限。';
    if (error.status === 404) return '未找到对应记录，请核对企业和编号。';
    if (error.status === 400 || error.status === 422) return '筛选条件无效，请核对后再试。';
    if (error.status === 409) return '当前状态不允许此操作，请刷新后核对原单和历史。';
    if (error.status === 429) return '请求过于频繁，请稍后再试。';
  }
  return '暂时无法读取结果，请稍后重试。';
}

// Each panel owns its own request sequence. A slower response cannot replace
// the latest filters, and one unavailable service does not hide the rest.
export function useOperationsRead<T>(path: string) {
  const { active, read } = useOperationsApi();
  const data = shallowRef<T>();
  const error = ref('');
  const busy = ref(false);
  let version = 0;
  async function load(query: Record<string, string> = {}) {
    if (!active()) return;
    const current = ++version;
    busy.value = true;
    error.value = '';
    data.value = undefined;
    try {
      const rows = await read<T>(path, query);
      if (active() && version === current) data.value = rows;
    } catch (e) {
      if (active() && version === current) error.value = operationsError(e);
    } finally {
      if (version === current) busy.value = false;
    }
  }
  return { data, error, busy, load };
}

export function useOperationsApi() {
  const controller = new AbortController();
  const initial = session.value;
  onScopeDispose(() => controller.abort());
  const active = () =>
    !!initial && initial === session.value && !controller.signal.aborted && !scope.value && canReadOperations.value;
  async function request<T>(path: string, body?: object) {
    if (!active()) throw new ApiError(403);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(50_000)]);
      const value = await adminRequest<{ data: T }>('/ops/operations' + path, signal, body);
      if (!active()) throw new DOMException('View changed', 'AbortError');
      if (!value || value.data == null) throw new ApiError(502);
      return value.data;
    } catch (error) {
      if (active() && error instanceof ApiError && error.status === 401) {
        endSession();
        loginNotice.value = '会话或授权已变化，请重新登录。';
      }
      throw error;
    }
  }

  function read<T>(path: string, query: Record<string, string> = {}) {
    const values = Object.entries(query).filter(([, value]) => !!value);
    if (path === '/users') return request<T>(path, Object.fromEntries(values));
    return request<T>(path + (values.length ? '?' + new URLSearchParams(values).toString() : ''));
  }

  async function download(kind: ExportKind, query: Record<string, string> = {}) {
    if (!canExportOperations.value) throw new ApiError(403);
    const result = await request<{ filename: string; csv: string; atRowLimit: boolean }>('/export/' + kind, query);
    if (
      !result.filename?.startsWith(kind + '-') ||
      !/^[a-z]+-\d{4}-\d\d-\d\d\.csv$/.test(result.filename) ||
      typeof result.csv !== 'string' ||
      !result.csv.startsWith('\uFEFF')
    )
      throw new ApiError(502);
    if (!active() || !canExportOperations.value) throw new ApiError(403);
    const href = URL.createObjectURL(new Blob([result.csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    try {
      link.href = href;
      link.download = result.filename;
      document.body.appendChild(link);
      link.click();
    } finally {
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(href), 1000);
    }
    return { filename: result.filename, atRowLimit: result.atRowLimit === true };
  }
  async function manage<T>(path: string, body: object) {
    const allowed = /^\/users\/[0-9a-f-]{36}\/status$/i.test(path)
      ? canManageAccounts.value
      : /^\/workspaces\/[0-9a-f-]{36}\/followup-class$/i.test(path)
        ? canManageFollowupClass.value
        : /^\/workspaces\/[0-9a-f-]{36}\/event-quarantine\/[0-9a-f-]{36}\/replays$/i.test(path) &&
          canReplayOperations.value;
    if (!allowed) throw new ApiError(403);
    try {
      return await request<T>(path, body);
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) throw error;
      throw new ApiError(502, false, 'OPERATIONS_UNCONFIRMED');
    }
  }
  return { active, read, download, manage };
}
