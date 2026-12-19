import { publicResultUrl } from '../publishing/publish-result-view.js';
import { postAnalyticsEntry } from './post-metrics.normalizer.js';
import { isRecord, type EngagementProvider, type UploadPostHttpResult } from './upload-post-engagement.client.js';

export type PresenceEvidence =
  | { kind: 'present'; permalink: string | null }
  | { kind: 'removed' }
  | { kind: 'unknown' };

export interface PostIdentity {
  provider: EngagementProvider;
  profile: string;
  postId: string;
}

const UNKNOWN_PRESENCE: PresenceEvidence = { kind: 'unknown' };
const explicitDeletion = new Set(['post_deleted', 'post_already_deleted']);
const deletionKeys = new Set([
  'platform', 'user', 'platform_post_id', 'post_id', 'error_type', 'error_code', 'code',
  'success', 'deleted', 'from_snapshot',
]);

function isSnapshot(body: Readonly<Record<string, unknown>>): boolean {
  return (body.from_snapshot !== undefined && body.from_snapshot !== false)
    || body.served_from === 'snapshot'
    || body.quota_exceeded === true
    || Boolean(body.live_limit_reason);
}

export function nativePresencePostId(
  provider: EngagementProvider, id: string | null, facebookPageId: string | null,
): string | null {
  if (!id) return null;
  if (provider !== 'facebook') return /^[0-9]{1,32}$/.test(id) ? id : null;
  return facebookPageId && /^[0-9]+_[0-9]+$/.test(id) && id.startsWith(facebookPageId + '_') ? id : null;
}

function validatedPermalink(post: PostIdentity, value: unknown): string | null {
  const url = publicResultUrl(post.provider, typeof value === 'string' ? value : null);
  if (!url || post.provider === 'instagram') return url;
  const tail = new URL(url).pathname.split('/').filter(Boolean).at(-1);
  if (post.provider === 'facebook') {
    return tail === post.postId || tail === post.postId.split('_')[1] ? url : null;
  }
  return tail === post.postId ? url : null;
}

export function classifyMediaPresence(post: PostIdentity, response: UploadPostHttpResult): PresenceEvidence {
  const { status, body } = response;
  if (response.fromCache || status !== 200 || body.success !== true || isSnapshot(body) || body.error || body.error_code
    || body.needs_reconnect || body.reauth_required || (body.user !== undefined && body.user !== post.profile)
    || (body.platform !== undefined && body.platform !== post.provider) || !Array.isArray(body.media)) return UNKNOWN_PRESENCE;
  const entries = body.media.filter((entry) => isRecord(entry) && entry.id === post.postId);
  if (entries.length !== 1 || isSnapshot(entries[0]) || entries[0].deleted || entries[0].error) return UNKNOWN_PRESENCE;
  return { kind: 'present', permalink: validatedPermalink(post, entries[0].permalink) };
}

export function classifyAnalyticsPresence(post: PostIdentity, response: UploadPostHttpResult): PresenceEvidence {
  const { status, body } = response;
  if (response.fromCache || isSnapshot(body) || (body.user !== undefined && body.user !== post.profile)
    || (body.platform !== undefined && body.platform !== post.provider)) return UNKNOWN_PRESENCE;

  // Generic not-found codes also cover permissions, private posts and invalid accounts.
  // Only an explicit terminal deletion with complete identity can override a published result.
  if (status === 404 || status === 410) {
    const codes = [body.error_type, body.error_code, body.code].filter((code) => code !== undefined);
    if (codes.length && codes.every((code) => typeof code === 'string' && explicitDeletion.has(code))
      && Object.keys(body).every((key) => deletionKeys.has(key))
      && body.platform === post.provider && body.user === post.profile
      && (body.platform_post_id ?? body.post_id) === post.postId
      && (body.platform_post_id === undefined || body.platform_post_id === post.postId)
      && (body.post_id === undefined || body.post_id === post.postId)
      && (body.success === undefined || body.success === false)
      && (body.deleted === undefined || body.deleted === true)) return { kind: 'removed' };
    return UNKNOWN_PRESENCE;
  }

  const entry = postAnalyticsEntry(post.provider, body);
  if (status !== 200 || body.success === false || body.error || body.error_type || body.error_code
    || body.needs_reconnect || body.reauth_required || !entry || isSnapshot(entry) || entry.success === false
    || entry.platform_post_id !== post.postId || entry.post_metrics_error || entry.error_message
    || entry.error || entry.error_type || entry.error_code || entry.needs_reconnect || entry.reauth_required
    || !isRecord(entry.post_metrics) || Object.keys(entry.post_metrics).length === 0) return UNKNOWN_PRESENCE;
  return { kind: 'present', permalink: validatedPermalink(post, entry.post_url) };
}
