import type { BatchContentType } from './publish-batch-policy.js';

export type PublishTaskStatus = 'queued' | 'preparing' | 'uploading' | 'submitting'
  | 'succeeded' | 'failed' | 'action_required' | 'result_unknown' | 'cancelled';

export interface PublishResultRow {
  id: string;
  channel_account_id: string;
  provider: string;
  content_type: BatchContentType;
  status: PublishTaskStatus;
  progress_stage: PublishTaskStatus;
  error_code: string | null;
  resource_version: string;
  result_public_url: string | null;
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
  return {
    taskId: row.id,
    channelAccountId: row.channel_account_id,
    provider: row.provider,
    contentType: row.content_type,
    status: row.status,
    progressStage: row.progress_stage,
    errorCode: row.error_code,
    resourceVersion: Number(row.resource_version),
    resultUrl: row.status === 'succeeded' ? publicResultUrl(row.provider, row.result_public_url) : null,
  };
}

export function summarizePublishResults(rows: readonly PublishResultRow[]) {
  const counts: Record<PublishTaskStatus, number> = {
    queued: 0, preparing: 0, uploading: 0, submitting: 0, succeeded: 0,
    failed: 0, action_required: 0, result_unknown: 0, cancelled: 0,
  };
  for (const row of rows) counts[row.status] += 1;
  return { total: rows.length, ...counts };
}
