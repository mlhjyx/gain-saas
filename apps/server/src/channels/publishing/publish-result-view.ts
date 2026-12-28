import type { BatchContentType } from './publish-batch-policy.js';

export type PublishTaskStatus = 'queued' | 'preparing' | 'uploading' | 'submitting'
  | 'succeeded' | 'failed' | 'action_required' | 'result_unknown' | 'cancelled';

export type PublishDeleteState = 'deleting' | 'deleted' | 'deleted_missing' | 'manual_deleted' | 'delete_failed';

// Existing rows may predate the dedicated code. None of these responses proves a refusal.
export const UNKNOWN_DELETE_CODES = ['DELETE_RESULT_UNKNOWN', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_RESPONSE_TOO_LARGE'] as const;
export function isUnknownDeleteResult(code: string | null | undefined): boolean {
  return UNKNOWN_DELETE_CODES.some(candidate => candidate === code);
}

// In-flight work is only exposed for a read-only presence check after the request's lifetime.
export const STALE_DELETE_SQL = "(task.delete_state = 'deleting' AND task.updated_at <= statement_timestamp() - interval '30 seconds')";

export interface PublishMetricsSummary {
  readonly viewsCount: number | null;
  readonly reachCount: number | null;
  readonly likesCount: number | null;
  readonly commentsCount: number | null;
  readonly sharesCount: number | null;
  readonly savesCount: number | null;
  readonly fromSnapshot: boolean;
  readonly asOf: string | null;
  readonly syncStatus: string | null;
}

export interface PublishResultRow {
  id: string;
  actor_id?: string | null;
  channel_account_id: string;
  provider: string;
  content_type: BatchContentType;
  status: PublishTaskStatus;
  progress_stage: PublishTaskStatus;
  error_code: string | null;
  resource_version: string;
  result_public_url: string | null;
  platform_options?: Record<string, unknown> | null;
  delete_state?: PublishDeleteState | null;
  delete_interrupted?: boolean;
  deleted_at?: Date | string | null;
  deleted_by?: string | null;
  delete_error_code?: string | null;
  cancelled_at?: Date | string | null;
  cancelled_by?: string | null;
  metrics_views_count?: string | null;
  metrics_reach_count?: string | null;
  metrics_likes_count?: string | null;
  metrics_comments_count?: string | null;
  metrics_shares_count?: string | null;
  metrics_saves_count?: string | null;
  metrics_from_snapshot?: boolean | null;
  metrics_as_of?: Date | null;
  metrics_sync_status?: string | null;
}

const resultLinkPolicies: Readonly<Record<string, { hosts: readonly string[]; path: RegExp }>> = {
  x: {
    hosts: ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'],
    path: /^\/(?:[a-z0-9_]+\/status|i\/web\/status)\/[0-9]+\/?$/i,
  },
  tiktok: {
    hosts: ['www.tiktok.com', 'tiktok.com'],
    path: /^\/@[a-z0-9_.]+\/(?:video|photo)\/[0-9]+\/?$/i,
  },
  instagram: {
    hosts: ['www.instagram.com', 'instagram.com'],
    path: /^\/(?:p|reel)\/[a-z0-9_-]{5,40}\/?$/i,
  },
  linkedin: {
    hosts: ['www.linkedin.com', 'linkedin.com'],
    path: /^\/(?:feed\/update\/urn:li:(?:activity|share|ugcPost):[0-9]+|posts\/[a-z0-9_-]+-activity-[0-9]+-[a-z0-9_-]+)\/?$/i,
  },
  facebook: {
    hosts: ['www.facebook.com', 'facebook.com', 'm.facebook.com'],
    // Upload-Post returns both /<page>/posts/<id> and the compact
    // /<page-id>_<post-id> form for Page posts.
    path: /^\/(?:[a-z0-9._-]+\/(?:posts|videos)\/[0-9]+|[0-9]+_[0-9]+)\/?$/i,
  },
};

export function publicResultUrl(provider: string, raw: string | null): string | null {
  // Facebook v1 retains the result reference privately.
  const policy = Object.hasOwn(resultLinkPolicies, provider) ? resultLinkPolicies[provider] : undefined;
  if (!policy || !raw || raw.length > 2048 || /[\x00-\x20\x7f\\?#]/.test(raw)) return null;
  const url = URL.parse(raw);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
    || !policy.hosts.includes(url.hostname) || !policy.path.test(url.pathname)) return null;
  return url.toString();
}

export function publicPublishResult(row: PublishResultRow) {
  const hasMetrics = row.metrics_as_of !== null && row.metrics_as_of !== undefined;
  const metricsSummary: PublishMetricsSummary | null = row.status === 'succeeded' && (hasMetrics || row.metrics_sync_status)
    ? {
      viewsCount: parseOptionalCount(row.metrics_views_count),
      reachCount: parseOptionalCount(row.metrics_reach_count),
      likesCount: parseOptionalCount(row.metrics_likes_count),
      commentsCount: parseOptionalCount(row.metrics_comments_count),
      sharesCount: parseOptionalCount(row.metrics_shares_count),
      savesCount: parseOptionalCount(row.metrics_saves_count),
      fromSnapshot: row.metrics_from_snapshot === true,
      asOf: row.metrics_as_of ? row.metrics_as_of.toISOString() : null,
      syncStatus: row.metrics_sync_status ?? null,
    }
    : null;
  const deletedAt = toOptionalIso(row.deleted_at);
  const deletionUnknown = (row.delete_state === 'deleting' && row.delete_interrupted === true)
    || (row.delete_state === 'delete_failed' && isUnknownDeleteResult(row.delete_error_code));
  const cancelledAt = toOptionalIso(row.cancelled_at);
  const platformOptions = row.platform_options && typeof row.platform_options === 'object' && !Array.isArray(row.platform_options)
    ? row.platform_options
    : {};
  return {
    taskId: row.id,
    actorId: row.actor_id ?? null,
    actorName: null as string | null,
    channelAccountId: row.channel_account_id,
    provider: row.provider,
    contentType: row.content_type,
    status: row.status,
    progressStage: row.progress_stage,
    errorCode: row.error_code,
    resourceVersion: Number(row.resource_version),
    resultUrl: row.status === 'succeeded' ? publicResultUrl(row.provider, row.result_public_url) : null,
    platformOptions,
    deleteState: deletionUnknown ? 'delete_failed' as const : row.delete_state ?? null,
    deletedAt,
    deletedBy: row.deleted_by ?? null,
    deletedByName: null as string | null,
    deleteErrorCode: deletionUnknown ? 'DELETE_RESULT_UNKNOWN' : row.delete_error_code ?? null,
    cancelledAt,
    cancelledBy: row.cancelled_by ?? null,
    cancelledByName: null as string | null,
    metricsSummary,
  };
}

function toOptionalIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function parseOptionalCount(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  try {
    const big = BigInt(trimmed);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
    return Number(big);
  } catch {
    return null;
  }
}

export function summarizePublishResults(rows: readonly PublishResultRow[]) {
  const counts: Record<PublishTaskStatus, number> = {
    queued: 0, preparing: 0, uploading: 0, submitting: 0, succeeded: 0,
    failed: 0, action_required: 0, result_unknown: 0, cancelled: 0,
  };
  for (const row of rows) counts[row.status] += 1;
  return { total: rows.length, ...counts };
}
