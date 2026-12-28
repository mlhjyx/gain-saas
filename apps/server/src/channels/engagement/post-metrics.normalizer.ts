import { isRecord, type EngagementProvider } from './upload-post-engagement.client.js';

export interface NormalizedCoreMetrics {
  readonly viewsCount: number | null;
  readonly reachCount: number | null;
  readonly likesCount: number | null;
  readonly commentsCount: number | null;
  readonly sharesCount: number | null;
  readonly savesCount: number | null;
}

export interface NormalizedPostAnalytics {
  readonly provider: EngagementProvider;
  readonly upstreamPostId: string | null;
  readonly core: NormalizedCoreMetrics;
  readonly missingFields: Record<string, string>;
  readonly platformMetrics: Record<string, unknown>;
  readonly fromSnapshot: boolean;
  readonly snapshotNotice: string | null;
  readonly liveLimitReason: string | null;
  readonly asOf: Date;
  readonly nextRefreshAt: Date | null;
  readonly errorMessage: string | null;
  readonly reauthRequired: boolean;
}

export interface NormalizedFacebookInsights {
  readonly postMediaView: number | null;
  readonly reactionsByType: Record<string, number>;
  readonly clicksByType: Record<string, number>;
  readonly videoViewTimeMs: number | null;
  readonly videoRetentionGraph: Record<string, number> | null;
}

function booleanField(...values: unknown[]): boolean | null {
  const flags = values.filter((v): v is boolean => typeof v === 'boolean');
  return flags.length && flags.every(flag => flag === flags[0]) ? flags[0]! : null;
}

export interface NormalizedComment {
  /** Timestamp of the provider read, distinct from the comment creation date. */
  readonly observedAt?: Date;
  readonly externalCommentId: string;
  readonly parentExternalId: string | null;
  readonly authorExternalId: string | null;
  readonly authorHandle: string | null;
  readonly authorDisplayName: string | null;
  readonly authorAvatarUrl: string | null;
  readonly bodyText: string;
  readonly likeCount: number | null;
  readonly replyCount: number | null;
  readonly isHidden: boolean | null;
  readonly isPinned: boolean | null;
  readonly commentedAt: Date;
  readonly platformExtra: Record<string, unknown>;
}

export function postAnalyticsEntry(
  provider: EngagementProvider, body: Readonly<Record<string, unknown>>,
): Record<string, unknown> | null {
  const platforms = isRecord(body.platforms) ? body.platforms : null;
  return platforms && isRecord(platforms[provider]) ? platforms[provider] : null;
}

// Status and timestamps may be reported on either the envelope or the platform row.
// Do not promote a cached, conflicting or malformed observation to fresh platform data.
export function snapshotMarker(source: Readonly<Record<string, unknown>>): boolean {
  return [source.from_snapshot, source.fromSnapshot, source.from_cache, source.fromCache, source.cached]
    .some(flag => flag !== undefined && flag !== false)
    || [source.served_from, source.servedFrom, source.source, source.post_metrics_source]
      .some(value => typeof value === 'string' && /^(?:snapshot|cache|snapshot_cache|cached)$/i.test(value))
    || source.quota_exceeded === true || Boolean(source.live_limit_reason);
}

export function engagementObservation(
  provider: EngagementProvider, body: Readonly<Record<string, unknown>>, receivedAt: Date,
) {
  const entry = postAnalyticsEntry(provider, body);
  const scopes = [body, body.post, entry, entry?.post].filter(isRecord);
  let asOf = receivedAt;
  for (const scope of scopes) {
    if ((scope.success !== undefined && scope.success !== true) || scope.error || scope.error_code || scope.error_type
      || scope.error_message || scope.post_metrics_error || scope.pending || scope.deleted || scope.removed || scope.failed
      || scope.reauth_required || scope.needs_reconnect || (Array.isArray(scope.errors) ? scope.errors.length : scope.errors)
      || (typeof scope.status === 'string' && /^(?:deleted|removed|failed|pending|processing|queued|error)$/i.test(scope.status))) {
      return null;
    }
    for (const raw of [scope.as_of, scope.asOf]) {
      if (raw === undefined) continue;
      const measured = parseTimestamp(raw);
      if (!measured || measured.getTime() > receivedAt.getTime()) return null;
      if (measured < asOf) asOf = measured;
    }
  }
  return { asOf, fromSnapshot: scopes.some(snapshotMarker) };
}

export function normalizePostAnalyticsResponse(
  provider: EngagementProvider,
  body: Readonly<Record<string, unknown>>,
  fallbackNow: Date = new Date(),
): NormalizedPostAnalytics | null {
  const entry = postAnalyticsEntry(provider, body);
  if (!entry) return null;

  const reauthRequired = body.needs_reconnect === true || body.reauth_required === true
    || entry.needs_reconnect === true
    || entry.reauth_required === true
    || (typeof entry.message === 'string' && /reauth required/i.test(entry.message));
  const errorMessage = nonEmptyString(entry.post_metrics_error) ?? nonEmptyString(entry.error_message);
  const rawMetrics = isRecord(entry.post_metrics) ? entry.post_metrics : null;
  const upstreamPostId = nonEmptyString(entry.platform_post_id);
  const observation = engagementObservation(provider, body, fallbackNow);
  const fromSnapshot = observation?.fromSnapshot ?? false;
  const snapshotNotice = nonEmptyString(entry.notice) ?? nonEmptyString(body.notice);
  const liveLimitReason = nonEmptyString(entry.live_limit_reason) ?? nonEmptyString(body.live_limit_reason);
  const asOf = observation?.asOf ?? fallbackNow;
  const nextRefreshAt = parseTimestamp(entry.next_refresh_at ?? body.next_refresh_at);
  const missingFields = extractStringMap(entry.missing);

  if (!reauthRequired && (!observation || !rawMetrics || Object.keys(rawMetrics).length === 0)) return null;
  if (!rawMetrics) {
    return {
      provider,
      upstreamPostId,
      core: { viewsCount: null, reachCount: null, likesCount: null, commentsCount: null, sharesCount: null, savesCount: null },
      missingFields,
      platformMetrics: {},
      fromSnapshot,
      snapshotNotice,
      liveLimitReason,
      asOf,
      nextRefreshAt,
      errorMessage,
      reauthRequired,
    };
  }

  const normalized = normalizeMetricsObject(provider, rawMetrics, missingFields);
  if (!reauthRequired && Object.values(normalized.core).every(value => value === null)
    && !Object.keys(normalized.platformMetrics).length) return null;
  return {
    provider,
    upstreamPostId,
    core: normalized.core,
    missingFields: normalized.missingFields,
    platformMetrics: normalized.platformMetrics,
    fromSnapshot,
    snapshotNotice,
    liveLimitReason,
    asOf,
    nextRefreshAt,
    errorMessage,
    reauthRequired,
  };
}

export function normalizeMetricsObject(
  provider: EngagementProvider,
  raw: Readonly<Record<string, unknown>>,
  existingMissing: Readonly<Record<string, string>> = {},
): {
  core: NormalizedCoreMetrics;
  missingFields: Record<string, string>;
  platformMetrics: Record<string, unknown>;
} {
  const missingFields: Record<string, string> = { ...existingMissing };

  if (provider === 'facebook') {
    if (!('saves' in missingFields)) missingFields.saves = 'not_supported';
    const reactions = nonNegativeInt(raw.reactions);
    const likes = nonNegativeInt(raw.likes);
    return {
      core: {
        viewsCount: nonNegativeInt(raw.impressions) ?? nonNegativeInt(raw.views) ?? nonNegativeInt(raw.post_media_view),
        reachCount: nonNegativeInt(raw.reach),
        likesCount: reactions ?? likes,
        commentsCount: nonNegativeInt(raw.comments),
        sharesCount: nonNegativeInt(raw.shares),
        savesCount: null,
      },
      missingFields,
      platformMetrics: compactRecord({
        reactions,
        likes,
      }),
    };
  }

  if (provider === 'instagram') {
    return {
      core: {
        viewsCount: nonNegativeInt(raw.views) ?? nonNegativeInt(raw.impressions),
        reachCount: nonNegativeInt(raw.reach),
        likesCount: nonNegativeInt(raw.likes),
        commentsCount: nonNegativeInt(raw.comments),
        sharesCount: nonNegativeInt(raw.shares),
        savesCount: nonNegativeInt(raw.saves),
      },
      missingFields,
      platformMetrics: compactRecord({
        mediaProductType: nonEmptyString(raw.media_product_type),
        totalInteractions: nonNegativeInt(raw.total_interactions),
        follows: nonNegativeInt(raw.follows),
        profileVisits: nonNegativeInt(raw.profile_visits),
        crosspostedViews: nonNegativeInt(raw.crossposted_views),
        facebookViews: nonNegativeInt(raw.facebook_views),
        profileActivity: nonNegativeInt(raw.profile_activity),
        profileActivityBreakdown: extractNumberMap(raw.profile_activity_breakdown),
        reelsSkipRate: nonNegativeFloat(raw.reels_skip_rate),
      }),
    };
  }

  if (provider === 'tiktok') {
    // 实测同时返回 full_video_watched_rate (0..1) 与 completion_rate (0..100)，统一归一为 0..1 比率。
    const rawRate = nonNegativeFloat(raw.full_video_watched_rate);
    const rawPct = nonNegativeFloat(raw.completion_rate);
    const fullVideoWatchedRate = rawRate !== null
      ? (rawRate > 1 ? rawRate / 100 : rawRate)
      : rawPct !== null
        ? (rawPct > 1 ? rawPct / 100 : rawPct)
        : null;

    return {
      core: {
        viewsCount: nonNegativeInt(raw.views),
        reachCount: nonNegativeInt(raw.reach),
        likesCount: nonNegativeInt(raw.likes),
        commentsCount: nonNegativeInt(raw.comments),
        sharesCount: nonNegativeInt(raw.shares),
        savesCount: nonNegativeInt(raw.favorites),
      },
      missingFields,
      platformMetrics: compactRecord({
        mediaType: nonEmptyString(raw.media_type),
        newFollowers: nonNegativeInt(raw.new_followers),
        profileViews: nonNegativeInt(raw.profile_views),
        fullVideoWatchedRate,
        averageTimeWatchedSec: nonNegativeFloat(raw.average_time_watched) ?? nonNegativeFloat(raw.avg_watch_seconds),
        totalTimeWatchedSec: nonNegativeFloat(raw.total_time_watched) ?? nonNegativeFloat(raw.watch_time_seconds),
        isAiGenerated: typeof raw.is_ai_generated === 'boolean' ? raw.is_ai_generated : null,
        retention: normalizeTikTokTimeline(raw.retention),
        engagementLikes: normalizeTikTokTimeline(raw.engagement_likes),
        impressionSources: normalizeTikTokImpressionSources(raw.impression_sources),
        audienceTypes: normalizeTikTokAudienceTypes(raw.audience_types),
        audience: isRecord(raw.audience) ? raw.audience : null,
      }),
    };
  }

  // X (Twitter)
  if (!('reach' in missingFields)) missingFields.reach = 'not_supported';
  return {
    core: {
      viewsCount: nonNegativeInt(raw.impressions),
      reachCount: null,
      likesCount: nonNegativeInt(raw.likes),
      commentsCount: nonNegativeInt(raw.replies),
      sharesCount: nonNegativeInt(raw.reposts),
      savesCount: nonNegativeInt(raw.bookmarks),
    },
    missingFields,
    platformMetrics: compactRecord({
      quotes: nonNegativeInt(raw.quotes),
    }),
  };
}

export function normalizeFacebookInsightsResponse(
  body: Readonly<Record<string, unknown>>,
): NormalizedFacebookInsights {
  const data = Array.isArray(body.data) ? body.data : [];
  let postMediaView: number | null = null;
  let reactionsByType: Record<string, number> = {};
  let clicksByType: Record<string, number> = {};
  let videoViewTimeMs: number | null = null;
  let videoRetentionGraph: Record<string, number> | null = null;

  for (const metric of data) {
    if (!isRecord(metric) || typeof metric.name !== 'string') continue;
    const values = Array.isArray(metric.values) ? metric.values : [];
    const latest = values.length > 0 && isRecord(values[values.length - 1]) ? values[values.length - 1]!.value : undefined;
    if (metric.name === 'post_media_view') {
      postMediaView = nonNegativeInt(latest);
    } else if (metric.name === 'post_reactions_by_type_total') {
      reactionsByType = extractNumberMap(latest) ?? {};
    } else if (metric.name === 'post_clicks_by_type') {
      clicksByType = extractNumberMap(latest) ?? {};
    } else if (metric.name === 'post_video_view_time') {
      videoViewTimeMs = nonNegativeInt(latest);
    } else if (metric.name === 'post_video_retention_graph') {
      videoRetentionGraph = extractFloatMap(latest);
    }
  }
  return { postMediaView, reactionsByType, clicksByType, videoViewTimeMs, videoRetentionGraph };
}

export function normalizeUnifiedComments(
  provider: EngagementProvider,
  rawList: unknown,
  parentExternalIdOverride: string | null = null,
): NormalizedComment[] {
  if (!Array.isArray(rawList)) return [];
  const results: NormalizedComment[] = [];
  for (const item of rawList) {
    if (!isRecord(item)) continue;
    const id = nonEmptyString(item.id) ?? nonEmptyString(item.comment_id);
    if (!id) continue;

    if (provider === 'facebook') {
      const from = isRecord(item.from) ? item.from : null;
      const parent = isRecord(item.parent) ? nonEmptyString(item.parent.id) : nonEmptyString(item.parent_id);
      results.push({
        externalCommentId: id,
        parentExternalId: parentExternalIdOverride ?? parent,
        authorExternalId: from ? nonEmptyString(from.id) : null,
        authorHandle: null,
        authorDisplayName: from ? nonEmptyString(from.name) : null,
        authorAvatarUrl: null,
        bodyText: typeof item.message === 'string' ? item.message : typeof item.text === 'string' ? item.text : '',
        likeCount: nonNegativeInt32(item.like_count),
        replyCount: nonNegativeInt32(item.comment_count),
        isHidden: booleanField(item.is_hidden, item.hidden),
        isPinned: null,
        commentedAt: parseTimestamp(item.created_time ?? item.timestamp) ?? new Date(),
        platformExtra: compactRecord({
          permalinkUrl: safeHttpsUrl(item.permalink_url),
          canHide: typeof item.can_hide === 'boolean' ? item.can_hide : null,
          attachment: isRecord(item.attachment) ? item.attachment : null,
        }),
      });
      continue;
    }

    if (provider === 'instagram') {
      const user = isRecord(item.user) ? item.user : null;
      const username = nonEmptyString(item.username) ?? (user ? nonEmptyString(user.username) : null);
      results.push({
        externalCommentId: id,
        parentExternalId: parentExternalIdOverride ?? nonEmptyString(item.parent_id),
        authorExternalId: user ? nonEmptyString(user.id) : null,
        authorHandle: username,
        authorDisplayName: username,
        authorAvatarUrl: null,
        bodyText: typeof item.text === 'string' ? item.text : '',
        likeCount: nonNegativeInt32(item.like_count),
        replyCount: nonNegativeInt32(item.reply_count),
        isHidden: booleanField(item.hidden),
        isPinned: null,
        commentedAt: parseTimestamp(item.timestamp) ?? new Date(),
        platformExtra: {},
      });
      continue;
    }

    if (provider === 'tiktok') {
      const user = isRecord(item.user) ? item.user : null;
      const handle = nonEmptyString(item.username) ?? (user ? nonEmptyString(user.username) : null);
      const displayName = nonEmptyString(item.display_name) ?? (user ? nonEmptyString(user.display_name) : null) ?? handle;
      results.push({
        externalCommentId: id,
        parentExternalId: parentExternalIdOverride ?? nonEmptyString(item.parent_comment_id) ?? nonEmptyString(item.parent_id),
        authorExternalId: nonEmptyString(item.unique_identifier) ?? nonEmptyString(item.user_id) ?? (user ? nonEmptyString(user.id) : null),
        authorHandle: handle,
        authorDisplayName: displayName,
        authorAvatarUrl: safeHttpsUrl(item.profile_image ?? (user ? user.avatar : null)),
        bodyText: typeof item.text === 'string' ? item.text : '',
        likeCount: nonNegativeInt32(item.likes) ?? nonNegativeInt32(item.like_count),
        replyCount: nonNegativeInt32(item.replies) ?? nonNegativeInt32(item.reply_count),
        isHidden: item.status === 'HIDDEN' ? true : booleanField(item.hidden),
        isPinned: booleanField(item.pinned, item.is_pinned),
        commentedAt: parseTimestamp(item.create_time ?? item.timestamp) ?? new Date(),
        platformExtra: compactRecord({
          status: nonEmptyString(item.status),
        }),
      });
      continue;
    }

    // X unified comments fallback
    const author = isRecord(item.author) ? item.author : isRecord(item.user) ? item.user : null;
    results.push({
      externalCommentId: id,
      parentExternalId: parentExternalIdOverride ?? nonEmptyString(item.in_reply_to_status_id) ?? nonEmptyString(item.parent_id),
      authorExternalId: author ? nonEmptyString(author.id) : nonEmptyString(item.author_id),
      authorHandle: author ? nonEmptyString(author.username) : nonEmptyString(item.username),
      authorDisplayName: author ? nonEmptyString(author.name) : null,
      authorAvatarUrl: author ? safeHttpsUrl(author.profile_image_url) : null,
      bodyText: typeof item.text === 'string' ? item.text : '',
      likeCount: nonNegativeInt32(item.like_count) ?? (isRecord(item.public_metrics) ? nonNegativeInt32(item.public_metrics.like_count) : null),
      replyCount: nonNegativeInt32(item.reply_count) ?? (isRecord(item.public_metrics) ? nonNegativeInt32(item.public_metrics.reply_count) : null),
      isHidden: booleanField(item.hidden),
      isPinned: null,
      commentedAt: parseTimestamp(item.created_at ?? item.timestamp) ?? new Date(),
      platformExtra: compactRecord({
        url: safeHttpsUrl(item.url),
      }),
    });
  }
  return results;
}

export function extractNextCommentsCursor(body: Readonly<Record<string, unknown>>): string | null {
  const pagination = isRecord(body.pagination) ? body.pagination : null;
  if (pagination) {
    if (pagination.has_more === false) return null;
    const next = nonEmptyString(pagination.next_cursor) ?? nonEmptyString(pagination.after);
    if (next) return next;
  }
  const paging = isRecord(body.paging) ? body.paging : null;
  const cursors = paging && isRecord(paging.cursors) ? paging.cursors : null;
  if (cursors) {
    const after = nonEmptyString(cursors.after);
    if (after && paging?.next) return after;
  }
  return nonEmptyString(body.next_cursor);
}

export function normalizeXSearchReplies(
  body: Readonly<Record<string, unknown>>,
  rootTweetId: string,
): { comments: NormalizedComment[]; newestId: string | null; nextToken: string | null; estimatedCostUsd: number } {
  const data = Array.isArray(body.data) ? body.data : [];
  const includes = isRecord(body.includes) ? body.includes : null;
  const usersList = includes && Array.isArray(includes.users) ? includes.users : [];
  const usersById = new Map<string, Record<string, unknown>>();
  for (const user of usersList) {
    if (isRecord(user) && typeof user.id === 'string') usersById.set(user.id, user);
  }

  const comments: NormalizedComment[] = [];
  for (const item of data) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id === rootTweetId) continue;
    const authorId = nonEmptyString(item.author_id);
    const author = authorId ? usersById.get(authorId) : undefined;
    const metrics = isRecord(item.public_metrics) ? item.public_metrics : null;
    const refs = Array.isArray(item.referenced_tweets) ? item.referenced_tweets : [];
    const repliedRef = refs.find((r): r is Record<string, unknown> => isRecord(r) && r.type === 'replied_to' && typeof r.id === 'string');
    const parentId = repliedRef && repliedRef.id !== rootTweetId ? String(repliedRef.id) : null;
    const username = author ? nonEmptyString(author.username) : null;

    comments.push({
      externalCommentId: item.id,
      parentExternalId: parentId,
      authorExternalId: authorId,
      authorHandle: username,
      authorDisplayName: author ? nonEmptyString(author.name) : username,
      authorAvatarUrl: author ? safeHttpsUrl(author.profile_image_url) : null,
      bodyText: typeof item.text === 'string' ? item.text : '',
      likeCount: metrics ? (nonNegativeInt32(metrics.like_count)) : null,
      replyCount: metrics ? (nonNegativeInt32(metrics.reply_count)) : null,
      isHidden: null,
      isPinned: null,
      commentedAt: parseTimestamp(item.created_at) ?? new Date(),
      platformExtra: compactRecord({
        lang: nonEmptyString(item.lang),
        verifiedType: author ? nonEmptyString(author.verified_type) : null,
        url: username ? `https://x.com/${username}/status/${item.id}` : null,
        publicMetrics: metrics,
      }),
    });
  }

  const meta = isRecord(body.meta) ? body.meta : null;
  const pagination = isRecord(body.pagination) ? body.pagination : null;
  const newestId = meta ? nonEmptyString(meta.newest_id) : null;
  const nextToken = (meta ? nonEmptyString(meta.next_token) : null)
    ?? (pagination ? nonEmptyString(pagination.next_cursor) : null)
    ?? nonEmptyString(body.next_token)
    ?? nonEmptyString(body.next_cursor);
  const billing = isRecord(body.billing) ? body.billing : null;
  const estimatedCostUsd = billing ? (nonNegativeFloat(billing.estimated_cost_usd) ?? 0) : 0;
  return { comments, newestId, nextToken, estimatedCostUsd };
}

export function normalizeXMentionsForConversation(
  body: Readonly<Record<string, unknown>>,
): { byConversation: Map<string, NormalizedComment[]>; estimatedCostUsd: number } {
  const mentions = Array.isArray(body.mentions) ? body.mentions : [];
  const byConversation = new Map<string, NormalizedComment[]>();
  for (const item of mentions) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.conversation_id !== 'string') continue;
    if (item.id === item.conversation_id) continue;
    const author = isRecord(item.author) ? item.author : null;
    const metrics = isRecord(item.public_metrics) ? item.public_metrics : null;
    const comment: NormalizedComment = {
      externalCommentId: item.id,
      parentExternalId: null,
      authorExternalId: author ? nonEmptyString(author.id) : null,
      authorHandle: author ? nonEmptyString(author.username) : null,
      authorDisplayName: author ? nonEmptyString(author.name) : null,
      authorAvatarUrl: null,
      bodyText: typeof item.text === 'string' ? item.text : '',
      likeCount: metrics ? (nonNegativeInt32(metrics.like_count)) : null,
      replyCount: metrics ? (nonNegativeInt32(metrics.reply_count)) : null,
      isHidden: null,
      isPinned: null,
      commentedAt: parseTimestamp(item.created_at) ?? new Date(),
      platformExtra: compactRecord({
        url: safeHttpsUrl(item.url),
        verifiedType: author ? nonEmptyString(author.verified_type) : null,
        followersCount: author ? nonNegativeInt(author.followers_count) : null,
      }),
    };
    const list = byConversation.get(item.conversation_id) ?? [];
    list.push(comment);
    byConversation.set(item.conversation_id, list);
  }
  const billing = isRecord(body.billing) ? body.billing : null;
  const estimatedCostUsd = billing ? (nonNegativeFloat(billing.estimated_cost_usd) ?? 0) : 0;
  return { byConversation, estimatedCostUsd };
}

export function parseTimestamp(raw: unknown): Date | null {
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
    const parsed = new Date(ms);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // 规范化 Meta 返回的 `+0000` 时区后缀，并为上游无时区 ISO 时间统一补 `Z`（避免按宿主机本地时区偏移）
  const normalized = trimmed
    .replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
    .replace(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/, '$1T$2Z');
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function normalizeTikTokTimeline(raw: unknown): Array<{ second: number; rate: number }> | null {
  if (!Array.isArray(raw)) return null;
  const points: Array<{ second: number; rate: number }> = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const second = Number(item.second);
    const rate = nonNegativeFloat(item.percentage);
    if (Number.isFinite(second) && second >= 0 && rate !== null) {
      points.push({ second: Math.trunc(second), rate: rate > 1 ? rate / 100 : rate });
    }
  }
  points.sort((a, b) => a.second - b.second);
  return points.length > 0 ? points : null;
}

function normalizeTikTokImpressionSources(raw: unknown): Array<{ source: string; rate: number }> | null {
  if (!Array.isArray(raw)) return null;
  const items: Array<{ source: string; rate: number }> = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const source = nonEmptyString(item.impression_source) ?? nonEmptyString(item.source);
    const rate = nonNegativeFloat(item.percentage);
    if (source && rate !== null) items.push({ source, rate: rate > 1 ? rate / 100 : rate });
  }
  return items.length > 0 ? items : null;
}

function normalizeTikTokAudienceTypes(raw: unknown): Array<{ type: string; rate: number }> | null {
  if (!Array.isArray(raw)) return null;
  const items: Array<{ type: string; rate: number }> = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    // 实测返回键名为 `type`（而非文档示例里的 `audience_type`），两者均兼容。
    const type = nonEmptyString(item.type) ?? nonEmptyString(item.audience_type);
    const rate = nonNegativeFloat(item.percentage);
    if (type && rate !== null) items.push({ type, rate: rate > 1 ? rate / 100 : rate });
  }
  return items.length > 0 ? items : null;
}

const MAX_PG_INT32 = 2_147_483_647;

function nonNegativeInt(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    const truncated = Math.trunc(raw);
    return Number.isSafeInteger(truncated) ? truncated : Number.MAX_SAFE_INTEGER;
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    try {
      const big = BigInt(raw.trim());
      return big > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(big);
    } catch {
      return null;
    }
  }
  return null;
}

function nonNegativeInt32(raw: unknown): number | null {
  const n = nonNegativeInt(raw);
  if (n === null) return null;
  return n > MAX_PG_INT32 ? MAX_PG_INT32 : n;
}

function nonNegativeFloat(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw.trim());
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

function nonEmptyString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function safeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2048 || /[\x00-\x20\x7f]/.test(raw)) return null;
  const parsed = URL.parse(raw);
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  return parsed.toString();
}

function extractStringMap(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === 'string' && key.length <= 64) out[key] = val;
  }
  return out;
}

function extractNumberMap(raw: unknown): Record<string, number> | null {
  if (!isRecord(raw)) return null;
  const out: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw)) {
    const num = nonNegativeInt(val);
    if (num !== null) out[key] = num;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function extractFloatMap(raw: unknown): Record<string, number> | null {
  if (!isRecord(raw)) return null;
  const out: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw)) {
    const num = nonNegativeFloat(val);
    if (num !== null) out[key] = num;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function compactRecord(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(input)) {
    if (val !== null && val !== undefined) out[key] = val;
  }
  return out;
}
