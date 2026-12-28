import { decryptPii } from '../../shared/pii-crypto.js';
import type { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { destinationPurpose } from '../accounts/channel-account.models.js';
import { publicResultUrl } from '../publishing/publish-result-view.js';
import { engagementObservation, postAnalyticsEntry, snapshotMarker as isSnapshot } from './post-metrics.normalizer.js';
import { isRecord, type EngagementProvider, type UploadPostHttpResult } from './upload-post-engagement.client.js';

export type PresenceEvidence =
  | { kind: 'present'; permalink: string | null }
  | { kind: 'removed' }
  | { kind: 'unknown' };

export interface PostIdentity {
  provider: EngagementProvider;
  profile: string;
  postId: string;
  publication?: PublicationIdentity;
}

// Use the same identity vocabulary for publication, readback, presence and deletion.
export const postIdFields = ['platform_post_id', 'platformPostId', 'post_id', 'postId'] as const;
export const postLinkFields = ['url', 'post_url', 'postUrl', 'post_link', 'postLink', 'permalink_url', 'permalinkUrl', 'permalink'] as const;

const UNKNOWN_PRESENCE: PresenceEvidence = { kind: 'unknown' };
const explicitDeletion = new Set(['post_deleted', 'post_already_deleted']);
const deletionKeys = new Set([
  'platform', 'user', 'platform_post_id', 'post_id', 'error_type', 'error_code', 'code',
  'success', 'deleted', 'from_snapshot',
]);

// These are upload handles, never TikTok post IDs. Legacy tasks sometimes saved one in both columns.
export function temporaryTikTokId(provider: string, value: unknown): value is string {
  return provider === 'tiktok' && typeof value === 'string' && /^[vp]_pub_(?:file|url)~[a-z0-9._~-]+$/i.test(value);
}

export function nativePlatformPostId(provider: EngagementProvider, value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const pattern = provider === 'facebook' ? /^[0-9]{1,32}(?:_[0-9]{1,32})?$/ : /^[0-9]{1,32}$/;
  return pattern.test(value) ? value : null;
}

interface PublicationIdentitySource {
  result_public_url: string | null;
  destination_ref_ciphertext: string | null;
  frozen_target: unknown;
}

export interface PublicationIdentity {
  readonly provider: EngagementProvider;
  readonly linkPostId: string | null;
  readonly facebookPageId: string | null;
  readonly conflict: boolean;
}

export function permalinkIdentity(provider: EngagementProvider, url: string | null) {
  if (!url) return { postId: null, pageId: null };
  const path = new URL(url).pathname.split('/').filter(Boolean);
  const postId = path.at(-1)!;
  if (provider !== 'facebook') return { postId, pageId: null };

  if (path.length === 1) {
    const [page, post] = postId.split('_');
    return { postId: post!, pageId: page! };
  }
  return { postId, pageId: /^[0-9]+$/.test(path[0]!) ? path[0]! : null };
}

function facebookPageId(workspaceId: string, ciphertext: unknown, crypto: Pick<PiiCryptoService, 'requireKeyring'>): string | null {
  if (typeof ciphertext !== 'string') return null;
  try {
    const clear: unknown = JSON.parse(decryptPii(crypto.requireKeyring(), workspaceId, ciphertext, destinationPurpose('facebook')));
    return isRecord(clear) && clear.provider === 'facebook' && typeof clear.destinationRef === 'string'
      && /^[0-9]{1,32}$/.test(clear.destinationRef) ? clear.destinationRef : null;
  } catch {
    return null;
  }
}

export function readPublicationIdentity(
  workspaceId: string, provider: EngagementProvider, source: PublicationIdentitySource,
  crypto: Pick<PiiCryptoService, 'requireKeyring'>,
): PublicationIdentity {
  const link = permalinkIdentity(provider, publicResultUrl(provider, source.result_public_url));
  if (provider !== 'facebook') {
    return { provider, linkPostId: link.postId, facebookPageId: null, conflict: false };
  }

  const page = facebookPageId(workspaceId, source.destination_ref_ciphertext, crypto);
  const frozenReference = isRecord(source.frozen_target) ? source.frozen_target.destinationRefCiphertext : undefined;
  const frozenPage = frozenReference === undefined ? null : facebookPageId(workspaceId, frozenReference, crypto);
  return {
    provider, linkPostId: link.postId, facebookPageId: page,
    conflict: !page || (frozenReference !== undefined && frozenPage !== page) || (link.pageId !== null && link.pageId !== page),
  };
}

export function matchesPublicationPostId(publication: PublicationIdentity, id: string | null): boolean {
  if (publication.conflict) return false;
  if (id === null) return true;
  if (!nativePlatformPostId(publication.provider, id)) return false;
  // Instagram URLs identify a shortcode, not a numeric media ID.
  if (publication.provider === 'instagram') return true;
  const [first, second] = id.split('_');
  const pageMatches = second === undefined || first === publication.facebookPageId;
  return pageMatches && (publication.linkPostId === null || publication.linkPostId === (second ?? first));
}

export function presencePostId(publication: PublicationIdentity, id: string | null): string | null {
  if (!id || !matchesPublicationPostId(publication, id)) return null;
  return publication.provider !== 'facebook' || id.includes('_') ? id : null;
}

// A response can describe the same post in multiple places. Collect all the
// evidence before deciding whether it matches, conflicts, or is unrelated.
function identityEvidence(provider: EngagementProvider, body: Readonly<Record<string, unknown>>, includeRootId: boolean) {
  const entry = postAnalyticsEntry(provider, body);
  const ids = new Set<string>();
  const pages = new Set<string>();
  const links = new Set<string>();
  let invalid = false;
  const add = (set: Set<string>, value: unknown) => {
    if (value == null) return;
    if (typeof value === 'string' && value.trim()) set.add(value.trim());
    else if (Number.isSafeInteger(value)) set.add(String(value));
    else invalid = true;
  };
  const scopes = [body, entry, body.post, entry?.post].filter(isRecord);
  for (const scope of scopes) {
    if (scope.post !== undefined && (!isRecord(scope.post) || scope === body.post || scope === entry?.post)) invalid = true;
    if (includeRootId || scope !== body) add(ids, scope.id);
    for (const key of postIdFields) add(ids, scope[key]);
    if (provider === 'instagram') {
      add(ids, scope.media_id);
      add(ids, scope.mediaId);
      for (const value of [scope.shortcode, scope.short_code, scope.shortCode]) {
        if (value == null) continue;
        if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{5,40}$/.test(value)) invalid = true;
        else links.add(value);
      }
    }
    if (provider === 'facebook') {
      for (const value of [scope.page_id, scope.facebook_page_id, scope.pageId, scope.facebookPageId]) add(pages, value);
    }
    for (const key of postLinkFields) {
      const raw = scope[key];
      if (typeof raw !== 'string') continue;
      const parsed = URL.parse(raw);
      if (!parsed) continue;
      // Query parameters can identify a Facebook story. Read all occurrences,
      // including duplicates, without making these URLs eligible for display.
      if (provider === 'facebook' && ['www.facebook.com', 'facebook.com', 'm.facebook.com'].includes(parsed.hostname)) {
        for (const [key, value] of parsed.searchParams) {
          if (['id', 'page_id', 'facebook_page_id'].includes(key)) add(pages, value);
          if (['story_fbid', 'fbid', 'post_id', 'v'].includes(key)) add(links, value);
        }
      }
      const url = publicResultUrl(provider, raw.trim().split(/[?#]/, 1)[0] ?? null);
      if (url) {
        const link = permalinkIdentity(provider, url);
        add(links, link.postId);
        add(pages, link.pageId);
      }
    }
  }
  return { ids, links, pages, scopes, invalid };
}

type ExpectedPost = Omit<PostIdentity, 'postId'> & { postId: string | null };

export function contradictsIdentity(
  expected: ExpectedPost, body: Readonly<Record<string, unknown>>, requestId?: string, includeRootId = false,
): boolean {
  const { ids, links, pages, scopes, invalid } = identityEvidence(expected.provider, body, includeRootId);
  const parts = expected.postId?.split('_');
  const page = expected.publication?.facebookPageId ?? (parts?.length === 2 ? parts[0] : null);
  const linkId = expected.publication?.linkPostId ?? (expected.provider === 'instagram' ? null : parts?.at(-1));
  if (invalid || ids.size > 1 || links.size > 1 || pages.size > 1) return true;
  if (ids.size && (!expected.postId || !ids.has(expected.postId))) return true;
  if (pages.size && (!page || !pages.has(page))) return true;
  if (links.size && linkId && !links.has(linkId)) return true;
  for (const scope of scopes) {
    for (const platform of [scope.platform, scope.provider]) {
      if (platform === undefined) continue;
      if (typeof platform !== 'string') return true;
      const name = platform.trim().toLowerCase();
      if (name !== expected.provider && !(expected.provider === 'x' && name === 'twitter')) return true;
    }
    if ([scope.user, scope.profile_username, scope.profileUsername].some(user =>
      user !== undefined && user !== expected.profile)) return true;
    if (requestId && [scope.request_id, scope.requestId].some(id => id !== undefined && id !== requestId)) return true;
  }
  return false;
}

function refersToPost(post: PostIdentity, item: Record<string, unknown>): boolean {
  const { ids, links } = identityEvidence(post.provider, item, true);
  const linkId = post.publication?.linkPostId ?? (post.provider === 'instagram' ? null : post.postId.split('_').at(-1));
  return ids.has(post.postId) || Boolean(linkId && links.has(linkId));
}

export function resolveMetricsPostIdentity(
  response: UploadPostHttpResult,
  target: {
    provider: EngagementProvider; profile: string; requestId: string; publishedAt: Date;
    publishedPostId: string | null; syncPostId: string | null; canConfirmPostId: boolean;
    publication: PublicationIdentity;
  },
): { postId: string | null; confirmedPostId: boolean; confirmedUrl?: string | null } | null {
  const entry = postAnalyticsEntry(target.provider, response.body);
  const receivedId = nativePlatformPostId(target.provider, entry?.platform_post_id);
  if (entry?.platform_post_id != null && (!receivedId || receivedId === target.requestId)) return null;
  const expected = target.publishedPostId ?? target.syncPostId;
  const postId = expected ?? receivedId;
  if (!matchesPublicationPostId(target.publication, postId)
    || (target.publishedPostId && target.syncPostId && target.publishedPostId !== target.syncPostId)
    || contradictsIdentity({ ...target, postId }, response.body, target.requestId)) return null;

  if (target.publishedPostId) return { postId: target.publishedPostId, confirmedPostId: false };
  if (!receivedId) return { postId: null, confirmedPostId: false };

  // Missing IDs may only be learned from a current result for the original upload request.
  const observed = engagementObservation(target.provider, response.body, new Date());
  if (!observed || observed.fromSnapshot || observed.asOf < target.publishedAt) return null;
  const responsePost = isRecord(response.body.post) ? response.body.post : null;
  const responseRequestId = responsePost?.request_id ?? response.body.request_id ?? response.body.requestId;
  const responseProfile = responsePost?.profile_username ?? response.body.profile_username ?? response.body.user;
  const presence = classifyAnalyticsPresence({ ...target, postId: receivedId }, response);
  if (!target.canConfirmPostId || !presencePostId(target.publication, receivedId)
    || responseRequestId !== target.requestId || responseProfile !== target.profile
    || entry?.success !== true || entry?.post_metrics_source !== 'platform_api'
    || presence.kind !== 'present') return null;
  return { postId: receivedId, confirmedPostId: true, confirmedUrl: presence.permalink };
}

function validatedPermalink(post: PostIdentity, value: unknown): string | null {
  const url = publicResultUrl(post.provider, typeof value === 'string' ? value : null);
  if (!url || post.provider === 'instagram') return url;
  const link = permalinkIdentity(post.provider, url);
  const [first, second] = post.postId.split('_');
  return link.postId === (second ?? first) && (link.pageId === null || link.pageId === first) ? url : null;
}

// Only a clean list miss can fall back to a single-post lookup. Conflicting evidence stays unknown.
export function mediaListMiss(post: PostIdentity, response: UploadPostHttpResult): boolean {
  const { body } = response;
  return response.status === 200 && !response.fromCache && body.success === true &&
    !isSnapshot(body) && !body.error && !body.error_code && !body.error_type &&
    !body.needs_reconnect && !body.reauth_required && !contradictsIdentity(post, body) &&
    Array.isArray(body.media) && body.media.every(item =>
      isRecord(item) && typeof item.id === 'string' && item.id.length > 0 && !refersToPost(post, item));
}

export function classifyMediaPresence(post: PostIdentity, response: UploadPostHttpResult): PresenceEvidence {
  const { status, body } = response;
  if (response.fromCache || status !== 200 || body.success !== true || isSnapshot(body) || body.error || body.error_code
    || body.needs_reconnect || body.reauth_required || (body.user !== undefined && body.user !== post.profile)
    || (body.platform !== undefined && body.platform !== post.provider) || !Array.isArray(body.media)) return UNKNOWN_PRESENCE;
  const entries = body.media.filter((entry) => isRecord(entry) && refersToPost(post, entry));
  if (entries.length !== 1 || entries[0].id !== post.postId || isSnapshot(entries[0]) || entries[0].deleted || entries[0].error) return UNKNOWN_PRESENCE;
  if (contradictsIdentity(post, entries[0], undefined, true) || contradictsIdentity(post, body)) return UNKNOWN_PRESENCE;
  return { kind: 'present', permalink: validatedPermalink(post, entries[0].permalink) };
}

export function classifyAnalyticsPresence(post: PostIdentity, response: UploadPostHttpResult): PresenceEvidence {
  const { status, body } = response;
  if (response.fromCache || isSnapshot(body) || contradictsIdentity(post, body)) return UNKNOWN_PRESENCE;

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
  const observation = engagementObservation(post.provider, body, new Date());
  if (!observation || observation.fromSnapshot || status !== 200 || body.success === false || body.error || body.error_type || body.error_code
    || body.needs_reconnect || body.reauth_required || !entry || isSnapshot(entry) || entry.success === false
    || entry.platform_post_id !== post.postId || entry.post_metrics_error || entry.error_message
    || entry.error || entry.error_type || entry.error_code || entry.needs_reconnect || entry.reauth_required
    || entry.private === true || entry.deleted === true || entry.pending === true
    || !isRecord(entry.post_metrics) || Object.keys(entry.post_metrics).length === 0) return UNKNOWN_PRESENCE;
  return { kind: 'present', permalink: validatedPermalink(post, entry.post_url) };
}
