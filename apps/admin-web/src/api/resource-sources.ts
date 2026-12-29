import { ApiError } from './desk';
import { resourceError, sourceDeleteConsequence, useResourceApi } from './resources';

export type ProviderStatus = 'ENABLED' | 'DISABLED';
export type SourceStatus = 'ACTIVE' | 'PAUSED' | 'ARCHIVED';

export interface ResourceProvider {
  key: string;
  class: string;
  status: ProviderStatus;
  cost_per_call_cents: number | string | null;
  automation_status: 'RETIRED' | null;
}

export type SourceCadence = { kind: 'fixed'; everyMs: number } | { kind: 'adaptive' };

export interface MonitoredSource {
  id: string;
  provider_key: string;
  source_key: string;
  label: string;
  status: SourceStatus | 'RETIRED';
  region: string | null;
  series_key: string | null;
  sector_tags: string[] | null;
  cadence: SourceCadence | null;
  last_fetch_at: string | null;
  next_fetch_at: string | null;
  fetch_count: string;
  entity_count: string;
  last_fetch_status?: string | null;
}

export interface SourceDetail {
  source: MonitoredSource & {
    updated_at: string;
    config?: Record<string, unknown>;
    configHidden?: boolean;
    failed_fetch_count: string;
  };
  recentFetches: {
    id: string;
    status: string;
    started_at: string;
    finished_at: string | null;
    total: number | null;
    added: number | null;
    updated: number | null;
    removed: number | null;
    unchanged: number | null;
    cost_cents: number | string | null;
    parser_version: string | null;
    error: string | null;
  }[];
}

export interface SourcePatch {
  label?: string;
  config?: Record<string, unknown>;
  region?: string | null;
  seriesKey?: string | null;
  sectorTags?: string[] | null;
  cadence?: SourceCadence | null;
}

export interface SourceCreate {
  providerKey: string;
  sourceKey: string;
  label: string;
  config: Record<string, unknown>;
  region?: string;
  seriesKey?: string;
  sectorTags?: string[];
  cadence?: SourceCadence;
  nextFetchAt?: string;
}

export const providerStatuses: Record<ProviderStatus | 'RETIRED', string> = {
  ENABLED: '已启用',
  DISABLED: '已停用',
  RETIRED: '已退役',
};

export const sourceStatuses: Record<MonitoredSource['status'], string> = {
  ACTIVE: '启用',
  PAUSED: '暂停',
  ARCHIVED: '归档',
  RETIRED: '已退役',
};

export function sourceFetchStatus(status: string | null | undefined) {
  if (!status) return '—';
  const labels: Record<string, string> = {
    RUNNING: '进行中',
    SUCCEEDED: '成功',
    SUCCESS: '成功',
    FAILED: '失败',
    PARTIAL: '部分成功',
    SKIPPED: '跳过',
  };
  return labels[status] ?? status;
}

export function providerRetired(provider: ResourceProvider) {
  return provider.automation_status === 'RETIRED' ||
    provider.key === 'google_patents' || provider.key === 'web_watch';
}

export function sourceRetired(source: MonitoredSource) {
  return source.status === 'RETIRED' || source.provider_key === 'web_watch';
}

export function writeOutcomeUnknown(error: unknown) {
  if (!(error instanceof ApiError)) return true;
  if (error.code === 'RESOURCE_AUDIT_UNAVAILABLE') return false;
  return error.status >= 500 || error.status === 408;
}

export function sourceWriteError(error: unknown) {
  if (error instanceof ApiError && error.status === 409 && error.code === 'HAS_DATA') {
    return '该监控源已有抓取、实体或变更记录，不能删除。可保留历史并改为归档。';
  }
  if (error instanceof ApiError && error.status === 409 && error.code === 'DUPLICATE') {
    return '该监控源标识已存在，请核对列表或使用其他标识。';
  }
  return resourceError(error);
}

export function providerConsequence(key: string, status: ProviderStatus) {
  const verb = status === 'ENABLED' ? '启用' : '停用';
  return verb + '全平台数据源“' + key + '”，影响使用该数据源的所有企业。';
}

function sourcePath(id: string) {
  return '/sources/' + encodeURIComponent(id);
}

export function useSourceApi() {
  const { request, active } = useResourceApi();
  return {
    active,
    providers: () => request<ResourceProvider[]>('/providers'),
    setProviderStatus: (key: string, status: ProviderStatus) =>
      request<{ provider: { key: string; status: ProviderStatus }; note: string }>(
        '/providers/' + encodeURIComponent(key) + '/status', {
          status, confirmation: { confirmed:true, targetId:key, targetLabel:key, consequence:providerConsequence(key,status) },
        },
      ),
    sources: (status: MonitoredSource['status'] | '', search: string, limit: number) => {
      const params = new URLSearchParams({ limit: String(limit) });
      if (status) params.set('status', status);
      if (search) params.set('q', search);
      return request<MonitoredSource[]>('/sources?' + params.toString());
    },
    detail: (id: string) => request<SourceDetail>(sourcePath(id)),
    create: (body: SourceCreate) => request<{ source: { id: string } }>('/sources', body),
    update: (id: string, body: SourcePatch) =>
      request<{ source: { id: string } }>(sourcePath(id), body, 'PATCH'),
    setSourceStatus: (id: string, status: SourceStatus) =>
      request<{ source: { id: string } }>(sourcePath(id) + '/status', { status }),
    remove: (source: SourceDetail['source']) => request<{ deleted: string }>(sourcePath(source.id) + '/delete', {
      expectedUpdatedAt: source.updated_at,
      confirmation: {
        targetId: source.id,
        targetLabel: source.source_key,
        confirmed: true,
        consequence: sourceDeleteConsequence(source.source_key),
      },
    }),
  };
}
