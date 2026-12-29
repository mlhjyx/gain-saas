import { computed, onScopeDispose, ref, shallowRef } from 'vue';
import { endSession, loginNotice, platformActions, platformRole, scope, session } from './admin';
import { adminRequest, ApiError } from './desk';

export const canReadOperations = computed(
  () => platformRole.value === 'super_admin' && platformActions.value.includes('platform.operations.read'),
);
export const canExportOperations = computed(
  () => canReadOperations.value && platformActions.value.includes('platform.operations.export'),
);
export type ExportKind = 'sources' | 'entities' | 'fetches' | 'leads';
export function operationsError(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.code) {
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
  return { active, read, download };
}
