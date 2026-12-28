import { Injectable } from '@nestjs/common';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';

interface QueryExecutor {
  query<Row extends QueryResultRow>(sql: string, params?: unknown[]): Promise<QueryResult<Row>>;
}
import { decryptPii, encryptPii } from '../../shared/pii-crypto.js';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { isRecoveryHeld } from '../../shared/recovery-hold.js';
import type { ChannelProvider } from '../accounts/account-platforms.js';
import type { BindingTarget, UploadPostBindingSync } from '../accounts/upload-post-binding-sync.js';
import { ChannelDatabase } from '../persistence/channel-database.js';
import type {
  NormalizedComment,
  NormalizedCoreMetrics,
  NormalizedFacebookInsights,
} from './post-metrics.normalizer.js';
import { publicResultUrl, STALE_DELETE_SQL, UNKNOWN_DELETE_CODES } from '../publishing/publish-result-view.js';
import {
  matchesPublicationPostId, nativePlatformPostId, presencePostId, readPublicationIdentity, temporaryTikTokId,
  type PostIdentity, type PresenceEvidence, type PublicationIdentity,
} from './post-presence.js';
import { isRecord, type EngagementProvider } from './upload-post-engagement.client.js';
import {
  mergeTrendPoint,
  reconcileCurrentIntoTrendPoints,
  toHistoryPoints,
  type PostMetricHistoryPoint,
} from './post-trend-points.js';

const PUBLISH_RESULT_PURPOSE = 'channels:publishing:result';
const SYNC_LEASE_SECONDS = 90;
const UNKNOWN_DELETE_SQL = `COALESCE((task.delete_state = 'delete_failed'
  AND task.delete_error_code IN ('${UNKNOWN_DELETE_CODES.join("', '")}')) OR ${STALE_DELETE_SQL}, false)`;

// The worker must skip unavailable targets in the selection, before taking a lease.
const SYNC_CANDIDATE_JOINS = `
  JOIN channels.platform_flags AS flag
    ON flag.workspace_id = account.workspace_id AND flag.provider = account.provider AND flag.enabled
  JOIN channels.platform_authorizations AS auth
    ON auth.workspace_id = account.workspace_id AND auth.id = account.authorization_id
   AND auth.provider = account.provider AND auth.status = 'connected'
  JOIN channels.platform_authorization_upstream_mappings AS mapping
    ON mapping.workspace_id = account.workspace_id AND mapping.authorization_id = auth.id
   AND mapping.adapter = 'upload_post' AND mapping.deleted_at IS NULL AND mapping.profile_ready_at IS NOT NULL`;
const ACTIVE_SYNC_ACCOUNT = `account.status = 'connected' AND account.unbound_at IS NULL
  AND account.unbind_requested_at IS NULL AND account.risk_status <> 'disabled'
  AND account.health_status <> 'unavailable' AND binding.status = 'active' AND binding.publishing_enabled`;

const SYNC_IDENTITY_PROJECTION = `task.result_reference_ciphertext, task.result_public_url, task.frozen_target, task.content_type,
  statement_timestamp()::text AS observed_at,
  (SELECT LEAST(m.comments_count, 2147483647)::text FROM channels.post_metrics_current AS m
    WHERE m.workspace_id = task.workspace_id AND m.task_id = task.id AND m.comments_count IS NOT NULL) AS metrics_comment_count,
  jsonb_build_array(account.xmin::text, mapping.xmin::text, dest.xmin::text)::text AS binding_revision`;

export interface SyncTarget {
  readonly contentType: string;
  readonly workspaceId: string;
  readonly taskId: string;
  readonly provider: EngagementProvider;
  readonly channelAccountId: string;
  readonly upstreamProfileUsername: string;
  readonly facebookPageId: string | null;
  readonly upstreamRequestId: string;
  readonly upstreamPostId: string | null;
  readonly publishedPostId: string | null;
  readonly canConfirmPostId: boolean;
  readonly temporaryPostId: string | null;
  readonly publication: PublicationIdentity;
  readonly syncStatePostId: string | null;
  readonly bindingRevision: string;
  readonly observedAt: string;
  readonly publishedAt: Date;
  readonly metricsCooldownUntil: Date | null;
  readonly lastSyncedCommentCount: number;
  readonly metricsCommentCount: number | null;
  readonly commentsCursor: string | null;
  readonly xSinceReplyId: string | null;
  readonly xPendingNewestId: string | null;
  readonly fbInsightsJson: Record<string, unknown> | null;
  readonly fbInsightsCachedAt: Date | null;
  readonly xEngagementsJson: Record<string, unknown> | null;
  readonly xEngagementsCachedAt: Date | null;
  readonly consecutiveFailures: number;
  readonly accountCapabilities: readonly string[];
  readonly accountStatus: string;
  readonly leaseToken: string | null;
  readonly isDeleted: boolean;
  readonly awaitingDeletionCheck: boolean;
}

export interface PresenceTarget extends PostIdentity {
  taskId: string;
  accountId: string;
  revision: string;
  leaseToken: string | null;
  busy: boolean;
  permalink: string | null;
  recentMetrics: boolean;
  awaitingDeletionCheck: boolean;
}

interface PresenceTargetRow {
  task_id: string;
  provider: EngagementProvider;
  account_id: string;
  profile: string;
  upstream_post_id: string | null;
  upstream_request_id: string | null;
  result_reference_ciphertext: string | null;
  result_public_url: string | null;
  frozen_target: unknown;
  destination_ref_ciphertext: string | null;
  revision: string;
  lease_token: string | null;
  busy: boolean;
  recent_metrics: boolean;
  awaiting_deletion_check: boolean;
}

export interface QuotaStatus {
  readonly usedUnits: number;
  readonly softLimit: number;
  readonly pausedUntil: Date | null;
}

export interface StoredPostAnalytics {
  readonly taskId: string;
  readonly provider: EngagementProvider;
  readonly contentType: string;
  readonly status: string;
  readonly resultUrl: string | null;
  readonly publishedAt: string;
  readonly accountId: string;
  readonly accountDisplayName: string;
  readonly accountStatus: string;
  readonly accountCapabilities: readonly string[];
  readonly upstreamPostId: string | null;
  readonly core: NormalizedCoreMetrics | null;
  readonly missingFields: Record<string, string>;
  readonly platformMetrics: Record<string, unknown>;
  readonly facebookInsights: NormalizedFacebookInsights | null;
  readonly facebookInsightsCachedAt: string | null;
  readonly sync: {
    readonly status: string;
    readonly errorCode: string | null;
    readonly asOf: string | null;
    readonly cooldownUntil: string | null;
    readonly fromSnapshot: boolean;
    readonly snapshotNotice: string | null;
  };
  readonly history: PostMetricHistoryPoint[];
}

export interface StoredPostComment {
  readonly id: string;
  readonly taskId: string;
  readonly provider: EngagementProvider;
  readonly parentCommentId: string | null;
  readonly parentExternalId: string | null;
  readonly externalCommentId: string;
  readonly authorHandle: string | null;
  readonly authorDisplayName: string | null;
  readonly authorAvatarUrl: string | null;
  readonly bodyText: string;
  readonly likeCount: number;
  readonly replyCount: number;
  readonly isHidden: boolean;
  readonly isPinned: boolean;
  readonly isLikedByAccount: boolean;
  readonly isOwnComment: boolean;
  readonly privateRepliedAt: string | null;
  readonly platformExtra: Record<string, unknown>;
  readonly commentedAt: string;
}

interface RawSyncTargetRow {
  content_type: string;
  workspace_id: string;
  task_id: string;
  provider: EngagementProvider;
  channel_account_id: string;
  upstream_profile_username: string;
  destination_ref_ciphertext: string | null;
  upstream_request_id: string;
  upstream_post_id: string | null;
  result_reference_ciphertext: string | null;
  result_public_url: string | null;
  frozen_target: unknown;
  binding_revision: string;
  observed_at: string;
  published_at: Date;
  metrics_cooldown_until: Date | null;
  last_synced_comment_count: number;
  metrics_comment_count: string | null;
  comments_cursor: string | null;
  x_since_reply_id: string | null;
  x_pending_newest_id: string | null;
  fb_insights_json: Record<string, unknown> | null;
  fb_insights_cached_at: Date | null;
  x_engagements_json: Record<string, unknown> | null;
  x_engagements_cached_at: Date | null;
  consecutive_failures: number;
  upstream_capabilities: unknown;
  account_status: string;
  lease_token: string | null;
  is_deleted?: boolean | null;
  awaiting_deletion_check?: boolean | null;
}

interface BackfillCandidateRow {
  workspace_id: string;
  task_id: string;
  provider: EngagementProvider;
  channel_account_id: string;
  upstream_request_id: string;
  result_reference_ciphertext: string | null;
  published_at: Date;
}

@Injectable()
export class PostEngagementRepository {
  constructor(
    private readonly database: ChannelDatabase,
    private readonly crypto: PiiCryptoService,
  ) {}

  get configured(): boolean {
    return this.database.configured;
  }

  hasMigration25(): Promise<boolean> {
    return this.database.hasMigration(25);
  }

  async reservePresenceRefresh(workspaceId: string, client: PoolClient): Promise<boolean> {
    const { rowCount } = await client.query(`
      INSERT INTO channels.upstream_quota_usage (utc_date, scope_key, used_units, soft_limit, paused_until)
      VALUES ((now() AT TIME ZONE 'UTC')::date, $1, 1, 1, clock_timestamp() + interval '30 seconds')
      ON CONFLICT (utc_date, scope_key) DO UPDATE SET paused_until = EXCLUDED.paused_until, updated_at = now()
       WHERE channels.upstream_quota_usage.paused_until <= clock_timestamp()
    `, ['upload_post:presence:workspace:' + workspaceId]);
    return rowCount === 1;
  }

  async listPresenceTargets(
    workspaceId: string, taskIds: readonly string[], client?: PoolClient,
  ): Promise<PresenceTarget[]> {
    if (!taskIds.length || !this.database.configured) return [];
    if (!await this.database.hasMigration(25, client) || !await this.database.hasMigration(28, client)) return [];
    const executor: QueryExecutor = client ?? this.database;
    const { rows } = await executor.query<PresenceTargetRow>(`
      SELECT task.id AS task_id, task.provider, account.id AS account_id,
             mapping.upstream_profile_username AS profile,
             state.upstream_post_id, COALESCE(state.upstream_request_id, attempt.upstream_request_id) AS upstream_request_id,
             task.result_reference_ciphertext, task.result_public_url, task.frozen_target, dest.destination_ref_ciphertext,
             jsonb_build_array(task.resource_version, account.xmin::text, auth.xmin::text,
               mapping.xmin::text, dest.xmin::text, state.xmin::text)::text AS revision,
             CASE WHEN state.lease_expires_at > clock_timestamp() THEN state.lease_token::text END AS lease_token,
             COALESCE(state.lease_expires_at > clock_timestamp(), false) AS busy,
             ${UNKNOWN_DELETE_SQL} AS awaiting_deletion_check,
             COALESCE(state.last_sync_status = 'ok' AND metrics.source = 'platform_api'
               AND NOT metrics.from_snapshot
               AND metrics.metrics_as_of BETWEEN clock_timestamp() - interval '5 minutes' AND clock_timestamp()
               AND COALESCE(metrics.views_count, metrics.reach_count, metrics.likes_count, metrics.comments_count,
                 metrics.shares_count, metrics.saves_count) IS NOT NULL, false) AS recent_metrics
        FROM channels.publish_tasks AS task
        JOIN channels.workspace_bindings AS binding ON binding.workspace_id = task.workspace_id AND binding.status = 'active'
        JOIN channels.channel_accounts AS account ON account.workspace_id = task.workspace_id
          AND account.id = task.channel_account_id AND account.provider = task.provider
          AND ${ACTIVE_SYNC_ACCOUNT}
        ${SYNC_CANDIDATE_JOINS}
        LEFT JOIN channels.platform_account_destination_mappings AS dest ON dest.workspace_id = account.workspace_id
          AND dest.channel_account_id = account.id AND dest.authorization_id = auth.id AND dest.deleted_at IS NULL
        LEFT JOIN channels.post_sync_state AS state ON state.workspace_id = task.workspace_id AND state.task_id = task.id
          AND state.provider = task.provider AND state.channel_account_id = account.id
        LEFT JOIN channels.post_metrics_current AS metrics ON metrics.workspace_id = state.workspace_id AND metrics.task_id = state.task_id
        LEFT JOIN LATERAL (
          SELECT upstream_request_id FROM channels.publish_attempts
           WHERE workspace_id = task.workspace_id AND task_id = task.id AND status = 'succeeded'
             AND upstream_request_id IS NOT NULL
           ORDER BY updated_at DESC, id DESC LIMIT 1
        ) AS attempt ON state.task_id IS NULL
       WHERE task.workspace_id = $1 AND task.id = ANY($2::uuid[])
         AND task.provider IN ('facebook', 'instagram', 'tiktok', 'x')
         AND task.status = 'succeeded' AND task.execution_adapter = 'upload_post' AND task.deleted_at IS NULL
         AND (task.delete_state IS DISTINCT FROM 'deleting' OR ${STALE_DELETE_SQL})
         AND task.delete_error_code IS DISTINCT FROM 'DELETE_IDENTITY_CHANGED'
    `, [workspaceId, taskIds]);
    return rows.flatMap((row) => {
      const referenceId = row.upstream_request_id && this.extractStoredPostId(
        workspaceId, row.provider, row.result_reference_ciphertext, row.upstream_request_id,
      );
      if (row.upstream_post_id && row.upstream_post_id !== referenceId) return [];
      const publication = readPublicationIdentity(workspaceId, row.provider, row, this.crypto);
      const postId = presencePostId(publication, referenceId);
      if (!postId || postId === row.upstream_request_id) return [];
      return [{
        taskId: row.task_id, accountId: row.account_id, provider: row.provider, profile: row.profile,
        postId, publication, revision: row.revision, leaseToken: row.lease_token, busy: row.busy,
        permalink: publicResultUrl(row.provider, row.result_public_url), recentMetrics: row.recent_metrics,
        awaitingDeletionCheck: row.awaiting_deletion_check,
      }];
    });
  }

  async applyPresence(
    workspaceId: string, expected: PresenceTarget, evidence: Exclude<PresenceEvidence, { kind: 'unknown' }>,
    externalClient?: PoolClient,
    liveMeasurement?: Date,
  ): Promise<boolean> {
    const run = async (client: PoolClient) => {
      const binding = await client.query(`
        SELECT 1 FROM channels.workspace_bindings
         WHERE workspace_id = $1 AND status = 'active' FOR SHARE
      `, [workspaceId]);
      if (!binding.rowCount) return false;
      const task = await client.query(`
        SELECT 1 FROM channels.publish_tasks
         WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE
      `, [workspaceId, expected.taskId]);
      if (!task.rowCount) return false;
      await client.query(`
        SELECT 1 FROM channels.post_sync_state WHERE workspace_id = $1 AND task_id = $2 FOR UPDATE
      `, [workspaceId, expected.taskId]);
      await client.query(`
        SELECT 1
          FROM channels.channel_accounts AS account
          JOIN channels.platform_authorizations AS auth ON auth.workspace_id = account.workspace_id
            AND auth.id = account.authorization_id
          JOIN channels.platform_authorization_upstream_mappings AS mapping ON mapping.workspace_id = account.workspace_id
            AND mapping.authorization_id = auth.id AND mapping.adapter = 'upload_post'
         WHERE account.workspace_id = $1 AND account.id = $2
         FOR SHARE OF account, auth, mapping
      `, [workspaceId, expected.accountId]);
      await client.query(`
        SELECT 1 FROM channels.platform_account_destination_mappings
         WHERE workspace_id = $1 AND channel_account_id = $2 FOR SHARE
      `, [workspaceId, expected.accountId]);
      const [current] = await this.listPresenceTargets(workspaceId, [expected.taskId], client);
      if (!current || current.permalink !== expected.permalink || current.revision !== expected.revision || current.leaseToken !== expected.leaseToken
        || current.postId !== expected.postId || current.profile !== expected.profile
        || current.provider !== expected.provider || current.accountId !== expected.accountId) return false;

      if (evidence.kind === 'present') {
        if (current.awaitingDeletionCheck) {
          // Only an explicit, matching live result under the same manual lease can release the hold.
          if (!(liveMeasurement instanceof Date) || !Number.isFinite(liveMeasurement.getTime())
            || !expected.awaitingDeletionCheck || !expected.leaseToken || !current.busy) return false;
          const resolved = await client.query(`
            UPDATE channels.publish_tasks AS task
               SET delete_state = NULL, delete_error_code = NULL, deleted_by = NULL,
                   resource_version = resource_version + 1, updated_at = clock_timestamp()
             WHERE task.workspace_id = $1 AND task.id = $2 AND task.deleted_at IS NULL AND ${UNKNOWN_DELETE_SQL}
               AND $3::timestamptz > task.updated_at
               AND $3::timestamptz BETWEEN clock_timestamp() - interval '5 minutes' AND clock_timestamp()
               AND EXISTS (
                 SELECT 1 FROM channels.post_sync_state AS owned
                  WHERE owned.workspace_id = task.workspace_id AND owned.task_id = task.id
                    AND owned.lease_token = $4::uuid AND owned.lease_owner LIKE 'manual:%'
                    AND owned.lease_expires_at > clock_timestamp()
               )
               AND NOT EXISTS (
                 SELECT 1 FROM channels.post_metrics_current AS newer
                  WHERE newer.workspace_id = task.workspace_id AND newer.task_id = task.id AND newer.metrics_as_of > $3
               )
          `, [workspaceId, expected.taskId, liveMeasurement, expected.leaseToken]);
          if (!resolved.rowCount) return false;
          await this.writeAudit(workspaceId, 'system', 'publish_task.presence_confirmed', expected.taskId, 'OK', client);
          return true;
        }
        if (!evidence.permalink) return true;
        await client.query(`
          UPDATE channels.publish_tasks SET result_public_url = $3,
                 resource_version = resource_version + 1, updated_at = clock_timestamp()
           WHERE workspace_id = $1 AND id = $2 AND result_public_url IS NULL
        `, [workspaceId, expected.taskId, evidence.permalink]);
        return true;
      }
      await client.query(`
        UPDATE channels.publish_tasks SET delete_state = 'deleted_missing', deleted_at = clock_timestamp(),
               deleted_by = NULL, delete_error_code = NULL, resource_version = resource_version + 1,
               updated_at = clock_timestamp()
         WHERE workspace_id = $1 AND id = $2
      `, [workspaceId, expected.taskId]);
      await client.query(`
        UPDATE channels.post_sync_state SET metrics_next_sync_at = NULL, comments_next_sync_at = NULL,
               lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
         WHERE workspace_id = $1 AND task_id = $2
      `, [workspaceId, expected.taskId]);
      await this.writeAudit(workspaceId, 'system', 'publish_task.presence_removed', expected.taskId, 'UPSTREAM_POST_DELETED', client);
      return true;
    };
    return externalClient ? run(externalClient) : this.database.transaction(run);
  }

  /**
   * 为所有已成功但尚未建档的 Upload-Post 发布任务补建 `post_sync_state`。
   */
  async backfillMissingSyncStates(limit = 50): Promise<number> {
    if (!this.database.configured) return 0;
    const hasV28 = await this.database.hasMigration(28);
    const notDeleted = hasV28 ? 'AND task.deleted_at IS NULL' : '';
    const { rows } = await this.database.query<BackfillCandidateRow>(`
      SELECT sub.workspace_id, sub.task_id, sub.provider, sub.channel_account_id,
             sub.upstream_request_id, sub.result_reference_ciphertext, sub.published_at
        FROM (
          SELECT DISTINCT ON (task.workspace_id, task.id)
                 task.workspace_id, task.id AS task_id, task.provider, task.channel_account_id,
                 attempt.upstream_request_id, task.result_reference_ciphertext, attempt.updated_at AS published_at
            FROM channels.publish_tasks AS task
            JOIN channels.publish_attempts AS attempt
              ON attempt.workspace_id = task.workspace_id AND attempt.task_id = task.id
             AND attempt.status = 'succeeded' AND attempt.upstream_request_id IS NOT NULL
            JOIN channels.channel_accounts AS account
              ON account.workspace_id = task.workspace_id AND account.id = task.channel_account_id
           WHERE task.status = 'succeeded'
             ${notDeleted}
             AND task.execution_adapter = 'upload_post'
             AND task.provider IN ('facebook', 'instagram', 'tiktok', 'x')
             AND NOT EXISTS (
               SELECT 1 FROM channels.post_sync_state AS state
                WHERE state.workspace_id = task.workspace_id AND state.task_id = task.id
             )
           ORDER BY task.workspace_id, task.id, attempt.updated_at DESC
        ) AS sub
       ORDER BY sub.published_at DESC
       LIMIT $1
    `, [limit]);
    return this.insertBackfillRows(rows);
  }

  /**
   * Webhook 抢跑于 Worker 周期时，按签名正文中的 Upload-Post profile 定向补建缺失的 sync_state。
   */
  async backfillMissingSyncStatesForProfile(profileUsername: string, limit = 20): Promise<number> {
    if (!this.database.configured) return 0;
    const hasV28 = await this.database.hasMigration(28);
    const notDeleted = hasV28 ? 'AND task.deleted_at IS NULL' : '';
    const { rows } = await this.database.query<BackfillCandidateRow>(`
      SELECT sub.workspace_id, sub.task_id, sub.provider, sub.channel_account_id,
             sub.upstream_request_id, sub.result_reference_ciphertext, sub.published_at
        FROM (
          SELECT DISTINCT ON (task.workspace_id, task.id)
                 task.workspace_id, task.id AS task_id, task.provider, task.channel_account_id,
                 attempt.upstream_request_id, task.result_reference_ciphertext, attempt.updated_at AS published_at
            FROM channels.publish_tasks AS task
            JOIN channels.publish_attempts AS attempt
              ON attempt.workspace_id = task.workspace_id AND attempt.task_id = task.id
             AND attempt.status = 'succeeded' AND attempt.upstream_request_id IS NOT NULL
            JOIN channels.channel_accounts AS account
              ON account.workspace_id = task.workspace_id AND account.id = task.channel_account_id
            JOIN channels.workspace_bindings AS binding
              ON binding.workspace_id = task.workspace_id AND binding.status = 'active'
            JOIN channels.platform_authorization_upstream_mappings AS mapping
              ON mapping.workspace_id = account.workspace_id
             AND mapping.authorization_id = account.authorization_id
             AND mapping.adapter = 'upload_post'
             AND mapping.deleted_at IS NULL
             AND mapping.upstream_profile_username = $1
           WHERE task.status = 'succeeded'
             ${notDeleted}
             AND task.execution_adapter = 'upload_post'
             AND task.provider IN ('facebook', 'instagram', 'tiktok', 'x')
             AND NOT EXISTS (
               SELECT 1 FROM channels.post_sync_state AS state
                WHERE state.workspace_id = task.workspace_id AND state.task_id = task.id
             )
           ORDER BY task.workspace_id, task.id, attempt.updated_at DESC
        ) AS sub
       ORDER BY sub.published_at DESC
       LIMIT $2
    `, [profileUsername, limit]);
    return this.insertBackfillRows(rows);
  }

  private async insertBackfillRows(rows: readonly BackfillCandidateRow[]): Promise<number> {
    if (!rows.length) return 0;
    let inserted = 0;
    const now = Date.now();
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    for (const row of rows) {
      const upstreamPostId = this.extractStoredPostId(
        row.workspace_id,
        row.provider,
        row.result_reference_ciphertext,
        row.upstream_request_id,
      );
      const ageMs = Math.max(0, now - row.published_at.getTime());
      const initialDelayMs = row.provider === 'tiktok' ? 30 * 60_000 : 10 * 60_000;
      const metricsNextSyncAt = ageMs > thirtyDaysMs
        ? null
        : new Date(Math.max(now, row.published_at.getTime() + initialDelayMs));
      const res = await this.database.query(`
        INSERT INTO channels.post_sync_state (
          workspace_id, task_id, provider, channel_account_id,
          upstream_request_id, upstream_post_id, published_at, metrics_next_sync_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (workspace_id, task_id) DO NOTHING
      `, [
        row.workspace_id, row.task_id, row.provider, row.channel_account_id,
        row.upstream_request_id, upstreamPostId, row.published_at, metricsNextSyncAt,
      ]);
      inserted += res.rowCount ?? 0;
    }
    return inserted;
  }

  /**
   * 按执行容量即时单条领取待同步指标任务，并绑定唯一租约令牌（lease_token）。
   */
  async claimNextDueMetric(workerId: string, leaseToken: string, skipX: boolean): Promise<SyncTarget | null> {
    if (!this.database.configured) return null;
    const hasV28 = await this.database.hasMigration(28);
    const taskJoin = `JOIN channels.publish_tasks AS task ON task.workspace_id = state.workspace_id
      AND task.id = state.task_id AND task.provider = state.provider AND task.channel_account_id = state.channel_account_id
      AND task.status = 'succeeded' AND task.execution_adapter = 'upload_post'
      ${hasV28 ? `AND task.deleted_at IS NULL AND task.delete_state IS DISTINCT FROM 'deleting'
        AND task.delete_error_code IS DISTINCT FROM 'DELETE_IDENTITY_CHANGED' AND NOT ${UNKNOWN_DELETE_SQL}` : ''}`;
    return this.database.transaction(async (client) => {
      const { rows: [row] } = await client.query<RawSyncTargetRow>(`
        WITH picked AS (
          SELECT state.workspace_id, state.task_id
            FROM channels.post_sync_state AS state
            ${taskJoin}
            JOIN channels.channel_accounts AS account
              ON account.workspace_id = state.workspace_id AND account.id = state.channel_account_id
            JOIN channels.workspace_bindings AS binding
              ON binding.workspace_id = state.workspace_id
            ${SYNC_CANDIDATE_JOINS}
           WHERE state.metrics_next_sync_at IS NOT NULL
             AND state.metrics_next_sync_at <= now()
             AND (state.lease_expires_at IS NULL OR state.lease_expires_at <= now())
             AND account.provider = state.provider AND account.execution_adapter = 'upload_post'
             AND ${ACTIVE_SYNC_ACCOUNT}
             AND (NOT $3::boolean OR state.provider <> 'x')
           ORDER BY state.metrics_next_sync_at ASC, state.workspace_id, state.task_id
           LIMIT 1
           FOR UPDATE OF state SKIP LOCKED
        ),
        leased AS (
          UPDATE channels.post_sync_state AS state
             SET lease_owner = $1,
                 lease_token = $2::uuid,
                 lease_expires_at = now() + ($4::integer * interval '1 second'),
                 updated_at = now()
            FROM picked
           WHERE state.workspace_id = picked.workspace_id AND state.task_id = picked.task_id
          RETURNING state.*
        )
        SELECT leased.workspace_id, leased.task_id, leased.provider, leased.channel_account_id,
               mapping.upstream_profile_username, dest.destination_ref_ciphertext,
               leased.upstream_request_id, leased.upstream_post_id, leased.published_at,
               leased.metrics_cooldown_until, leased.last_synced_comment_count,
               leased.comments_cursor, leased.x_since_reply_id, leased.x_pending_newest_id,
               leased.fb_insights_json, leased.fb_insights_cached_at,
               leased.x_engagements_json, leased.x_engagements_cached_at,
               leased.consecutive_failures, account.upstream_capabilities, account.status AS account_status,
               leased.lease_token::text, ${SYNC_IDENTITY_PROJECTION}
          FROM leased
          JOIN channels.publish_tasks AS task ON task.workspace_id = leased.workspace_id AND task.id = leased.task_id
          JOIN channels.channel_accounts AS account
            ON account.workspace_id = leased.workspace_id AND account.id = leased.channel_account_id
          JOIN channels.platform_authorization_upstream_mappings AS mapping
            ON mapping.workspace_id = account.workspace_id
           AND mapping.authorization_id = account.authorization_id
           AND mapping.adapter = 'upload_post'
           AND mapping.deleted_at IS NULL
          LEFT JOIN channels.platform_account_destination_mappings AS dest
            ON dest.workspace_id = account.workspace_id
           AND dest.channel_account_id = account.id
           AND dest.authorization_id = account.authorization_id
           AND dest.deleted_at IS NULL
      `, [workerId, leaseToken, skipX, SYNC_LEASE_SECONDS]);
      return row ? this.mapSyncTarget(row) : null;
    });
  }

  /**
   * 按执行容量即时单条领取待同步评论任务，并绑定唯一租约令牌（lease_token）。
   */
  async claimNextDueComment(workerId: string, leaseToken: string, skipX: boolean): Promise<SyncTarget | null> {
    if (!this.database.configured) return null;
    const hasV28 = await this.database.hasMigration(28);
    const taskJoin = `JOIN channels.publish_tasks AS task ON task.workspace_id = state.workspace_id
      AND task.id = state.task_id AND task.provider = state.provider AND task.channel_account_id = state.channel_account_id
      AND task.status = 'succeeded' AND task.execution_adapter = 'upload_post'
      ${hasV28 ? `AND task.deleted_at IS NULL AND task.delete_state IS DISTINCT FROM 'deleting'
        AND task.delete_error_code IS DISTINCT FROM 'DELETE_IDENTITY_CHANGED' AND NOT ${UNKNOWN_DELETE_SQL}` : ''}`;
    return this.database.transaction(async (client) => {
      const { rows: [row] } = await client.query<RawSyncTargetRow>(`
        WITH picked AS (
          SELECT state.workspace_id, state.task_id
            FROM channels.post_sync_state AS state
            ${taskJoin}
            JOIN channels.channel_accounts AS account
              ON account.workspace_id = state.workspace_id AND account.id = state.channel_account_id
            JOIN channels.workspace_bindings AS binding
              ON binding.workspace_id = state.workspace_id
            ${SYNC_CANDIDATE_JOINS}
           WHERE state.comments_next_sync_at IS NOT NULL
             AND state.comments_next_sync_at <= now()
             AND state.upstream_post_id IS NOT NULL
             AND (state.provider <> 'tiktok' OR state.upstream_post_id ~ '^[0-9]{1,32}$')
             AND (state.lease_expires_at IS NULL OR state.lease_expires_at <= now())
             AND account.provider = state.provider AND account.execution_adapter = 'upload_post'
             AND ${ACTIVE_SYNC_ACCOUNT}
             AND (NOT $3::boolean OR state.provider <> 'x')
           ORDER BY state.comments_next_sync_at ASC, state.workspace_id, state.task_id
           LIMIT 1
           FOR UPDATE OF state SKIP LOCKED
        ),
        leased AS (
          UPDATE channels.post_sync_state AS state
             SET lease_owner = $1,
                 lease_token = $2::uuid,
                 lease_expires_at = now() + ($4::integer * interval '1 second'),
                 updated_at = now()
            FROM picked
           WHERE state.workspace_id = picked.workspace_id AND state.task_id = picked.task_id
          RETURNING state.*
        )
        SELECT leased.workspace_id, leased.task_id, leased.provider, leased.channel_account_id,
               mapping.upstream_profile_username, dest.destination_ref_ciphertext,
               leased.upstream_request_id, leased.upstream_post_id, leased.published_at,
               leased.metrics_cooldown_until, leased.last_synced_comment_count,
               leased.comments_cursor, leased.x_since_reply_id, leased.x_pending_newest_id,
               leased.fb_insights_json, leased.fb_insights_cached_at,
               leased.x_engagements_json, leased.x_engagements_cached_at,
               leased.consecutive_failures, account.upstream_capabilities, account.status AS account_status,
               leased.lease_token::text, ${SYNC_IDENTITY_PROJECTION}
          FROM leased
          JOIN channels.publish_tasks AS task ON task.workspace_id = leased.workspace_id AND task.id = leased.task_id
          JOIN channels.channel_accounts AS account
            ON account.workspace_id = leased.workspace_id AND account.id = leased.channel_account_id
          JOIN channels.platform_authorization_upstream_mappings AS mapping
            ON mapping.workspace_id = account.workspace_id
           AND mapping.authorization_id = account.authorization_id
           AND mapping.adapter = 'upload_post'
           AND mapping.deleted_at IS NULL
          LEFT JOIN channels.platform_account_destination_mappings AS dest
            ON dest.workspace_id = account.workspace_id
           AND dest.channel_account_id = account.id
           AND dest.authorization_id = account.authorization_id
           AND dest.deleted_at IS NULL
      `, [workerId, leaseToken, skipX, SYNC_LEASE_SECONDS]);
      return row ? this.mapSyncTarget(row) : null;
    });
  }

  async releaseLease(workspaceId: string, taskId: string, leaseToken: string): Promise<void> {
    if (!this.database.configured) return;
    await this.database.query(`
      UPDATE channels.post_sync_state
         SET lease_owner = NULL,
             lease_token = NULL,
             lease_expires_at = NULL,
             updated_at = now()
       WHERE workspace_id = $1 AND task_id = $2 AND lease_token = $3::uuid
    `, [workspaceId, taskId, leaseToken]);
  }

  /**
   * 在 ChannelTenantWrite 事务内原子锁行、校验冷却并签发本次手动刷新的租约令牌。
   */
  async prepareManualRefreshInTx(
    client: PoolClient,
    workspaceId: string,
    taskId: string,
    actorId: string,
    leaseToken: string,
  ): Promise<
    | { kind: 'not_found' }
    | { kind: 'deleted' }
    | { kind: 'cooldown'; cooldownUntil: Date }
    | { kind: 'busy' }
    | { kind: 'ready'; target: SyncTarget }
  > {
    const hasV28 = await this.database.hasMigration(28, client);
    if (hasV28) {
      const { rows: [taskState] } = await client.query<{ deleted_at: Date | null }>(`
        SELECT deleted_at FROM channels.publish_tasks WHERE workspace_id = $1 AND id = $2
      `, [workspaceId, taskId]);
      if (taskState?.deleted_at) return { kind: 'deleted' };
    }
    await this.ensureSingleSyncStateInTx(client, workspaceId, taskId);
    const { rows: [locked] } = await client.query<{
      metrics_cooldown_until: Date | null;
      lease_expires_at: Date | null;
    }>(`
      SELECT metrics_cooldown_until, lease_expires_at
        FROM channels.post_sync_state
       WHERE workspace_id = $1 AND task_id = $2
       FOR UPDATE
    `, [workspaceId, taskId]);
    if (!locked) return { kind: 'not_found' };

    const now = Date.now();
    if (locked.metrics_cooldown_until && locked.metrics_cooldown_until.getTime() > now) {
      return { kind: 'cooldown', cooldownUntil: locked.metrics_cooldown_until };
    }
    if (locked.lease_expires_at && locked.lease_expires_at.getTime() > now) {
      return { kind: 'busy' };
    }

    await client.query(`
      UPDATE channels.post_sync_state
         SET lease_owner = $3,
             lease_token = $4::uuid,
             lease_expires_at = now() + ($5::integer * interval '1 second'),
             updated_at = now()
       WHERE workspace_id = $1 AND task_id = $2
    `, [workspaceId, taskId, `manual:${actorId}`, leaseToken, SYNC_LEASE_SECONDS]);

    const target = await this.readSyncTargetWithExecutor(client, workspaceId, taskId);
    if (target) return { kind: 'ready', target };
    await client.query(`
      UPDATE channels.post_sync_state
         SET lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = now()
       WHERE workspace_id = $1 AND task_id = $2 AND lease_token = $3::uuid
    `, [workspaceId, taskId, leaseToken]);
    return { kind: 'not_found' };
  }

  async getSyncTarget(workspaceId: string, taskId: string, client?: PoolClient, lock = false): Promise<SyncTarget | null> {
    if (!client && !this.database.configured) return null;
    if (client) {
      await this.ensureSingleSyncStateInTx(client, workspaceId, taskId);
      return this.readSyncTargetWithExecutor(client, workspaceId, taskId, lock);
    }
    await this.database.transaction((tx) => this.ensureSingleSyncStateInTx(tx, workspaceId, taskId));
    return this.readSyncTargetWithExecutor(this.database, workspaceId, taskId);
  }

  private async readSyncTargetWithExecutor(
    executor: PoolClient | ChannelDatabase,
    workspaceId: string,
    taskId: string,
    lock = false,
  ): Promise<SyncTarget | null> {
    const hasV28 = await this.database.hasMigration(28, executor instanceof ChannelDatabase ? undefined : executor);
    const query: QueryExecutor = executor;
    const deletedExpr = hasV28 ? `(task.deleted_at IS NOT NULL OR task.delete_state IS NOT DISTINCT FROM 'deleting'
      OR task.delete_error_code IS NOT DISTINCT FROM 'DELETE_IDENTITY_CHANGED' OR ${UNKNOWN_DELETE_SQL})` : 'false';
    const { rows: [row] } = await query.query<RawSyncTargetRow>(`
      SELECT state.workspace_id, state.task_id, state.provider, state.channel_account_id,
             mapping.upstream_profile_username, dest.destination_ref_ciphertext,
             state.upstream_request_id, state.upstream_post_id, state.published_at,
             state.metrics_cooldown_until, state.last_synced_comment_count,
             state.comments_cursor, state.x_since_reply_id, state.x_pending_newest_id,
             state.fb_insights_json, state.fb_insights_cached_at,
             state.x_engagements_json, state.x_engagements_cached_at,
             state.consecutive_failures, account.upstream_capabilities, CASE WHEN account.unbound_at IS NULL AND account.unbind_requested_at IS NULL
               AND account.risk_status <> 'disabled' AND account.health_status <> 'unavailable'
               AND auth.status = 'connected' AND flag.enabled AND binding.publishing_enabled AND binding.status = 'active'
               AND mapping.profile_ready_at IS NOT NULL AND account.execution_adapter = 'upload_post'
               THEN account.status ELSE 'disabled' END AS account_status,
             state.lease_token::text, ${SYNC_IDENTITY_PROJECTION},
             ${deletedExpr} AS is_deleted,
             ${hasV28 ? UNKNOWN_DELETE_SQL : 'false'} AS awaiting_deletion_check
        FROM channels.post_sync_state AS state
        JOIN channels.publish_tasks AS task
          ON task.workspace_id = state.workspace_id AND task.id = state.task_id
        JOIN channels.channel_accounts AS account
          ON account.workspace_id = state.workspace_id AND account.id = state.channel_account_id
        JOIN channels.workspace_bindings AS binding ON binding.workspace_id = account.workspace_id
        JOIN channels.platform_flags AS flag ON flag.workspace_id = account.workspace_id AND flag.provider = account.provider
        JOIN channels.platform_authorizations AS auth
          ON auth.workspace_id = account.workspace_id AND auth.id = account.authorization_id AND auth.provider = account.provider
        JOIN channels.platform_authorization_upstream_mappings AS mapping
          ON mapping.workspace_id = account.workspace_id
         AND mapping.authorization_id = account.authorization_id
         AND mapping.adapter = 'upload_post'
         AND mapping.deleted_at IS NULL
        LEFT JOIN channels.platform_account_destination_mappings AS dest
          ON dest.workspace_id = account.workspace_id
         AND dest.channel_account_id = account.id
         AND dest.authorization_id = account.authorization_id
         AND dest.deleted_at IS NULL
       WHERE state.workspace_id = $1 AND state.task_id = $2 AND task.status = 'succeeded'
         AND task.provider = state.provider AND account.provider = state.provider AND task.channel_account_id = account.id
       ${lock ? 'FOR SHARE OF task, account, mapping, auth, flag, binding FOR UPDATE OF state' : ''}
    `, [workspaceId, taskId]);
    return row ? this.mapSyncTarget(row) : null;
  }

  /**
   * 仅在已验证的签名正文携带 Upload-Post profile 时，严格按 (adapter='upload_post', profile, active binding, provider, post_id) 归属任务。
   */
  async findTaskByUpstreamPost(
    provider: EngagementProvider,
    upstreamPostId: string,
    profileUsername: string,
  ): Promise<{ workspaceId: string; taskId: string; channelAccountId: string; upstreamRequestId: string } | null> {
    if (!this.database.configured) return null;
    const hasV28 = await this.database.hasMigration(28);
    const taskJoin = hasV28
      ? 'AND task.deleted_at IS NULL' : '';
    const { rows } = await this.database.query<{
      workspace_id: string;
      task_id: string;
      channel_account_id: string;
      upstream_request_id: string;
      result_reference_ciphertext: string | null;
      result_public_url: string | null;
      frozen_target: unknown;
      destination_ref_ciphertext: string | null;
    }>(`
      SELECT state.workspace_id, state.task_id, state.channel_account_id,
             state.upstream_request_id, task.result_reference_ciphertext, task.result_public_url,
             task.frozen_target, dest.destination_ref_ciphertext
        FROM channels.post_sync_state AS state
        JOIN channels.publish_tasks AS task ON task.workspace_id = state.workspace_id AND task.id = state.task_id
          AND task.provider = state.provider AND task.channel_account_id = state.channel_account_id
          ${taskJoin}
        JOIN channels.channel_accounts AS account
          ON account.workspace_id = state.workspace_id AND account.id = state.channel_account_id
         AND account.unbound_at IS NULL
        JOIN channels.workspace_bindings AS binding
          ON binding.workspace_id = state.workspace_id AND binding.status = 'active'
        JOIN channels.platform_authorization_upstream_mappings AS mapping
          ON mapping.workspace_id = account.workspace_id
         AND mapping.authorization_id = account.authorization_id
         AND mapping.adapter = 'upload_post'
         AND mapping.deleted_at IS NULL
         AND mapping.upstream_profile_username = $3
        LEFT JOIN channels.platform_account_destination_mappings AS dest
          ON dest.workspace_id = account.workspace_id AND dest.channel_account_id = account.id
         AND dest.authorization_id = account.authorization_id AND dest.deleted_at IS NULL
       WHERE state.provider = $1
         AND state.upstream_post_id = $2
       LIMIT 2
    `, [provider, upstreamPostId, profileUsername]);
    if (rows.length !== 1) return null;
    const row = rows[0]!;
    const publishedPostId = nativePlatformPostId(provider, this.extractStoredPostId(
      row.workspace_id, provider, row.result_reference_ciphertext, row.upstream_request_id,
    ));
    if (!publishedPostId || publishedPostId !== upstreamPostId
      || !matchesPublicationPostId(readPublicationIdentity(row.workspace_id, provider, row, this.crypto), publishedPostId)) return null;
    return { workspaceId: row.workspace_id, taskId: row.task_id, channelAccountId: row.channel_account_id,
      upstreamRequestId: row.upstream_request_id };
  }

  /**
   * 判断某个已知活跃的 Upload-Post profile 最近 24 小时是否存在尚未索引平台帖子 ID 的任务。
   * 用于区分“回调早于发布回填（应返回 503 触发重试）”与“外部帖子/历史孤儿（返回 200 ignored）”。
   */
  async hasRecentUnindexedTaskForProfile(profileUsername: string, provider: EngagementProvider): Promise<boolean> {
    if (!this.database.configured) return false;
    const { rows } = await this.database.query<{ exists: boolean }>(`
      SELECT EXISTS (
        SELECT 1
          FROM channels.publish_tasks AS task
          JOIN channels.channel_accounts AS account
            ON account.workspace_id = task.workspace_id AND account.id = task.channel_account_id
           AND account.unbound_at IS NULL
          JOIN channels.workspace_bindings AS binding
            ON binding.workspace_id = task.workspace_id AND binding.status = 'active'
          JOIN channels.platform_authorization_upstream_mappings AS mapping
            ON mapping.workspace_id = account.workspace_id
           AND mapping.authorization_id = account.authorization_id
           AND mapping.adapter = 'upload_post'
           AND mapping.deleted_at IS NULL
           AND mapping.upstream_profile_username = $1
          LEFT JOIN channels.post_sync_state AS state
            ON state.workspace_id = task.workspace_id AND state.task_id = task.id
         WHERE task.provider = $2
           AND task.execution_adapter = 'upload_post'
           AND task.status IN ('submitting', 'result_unknown', 'succeeded')
           AND task.updated_at >= now() - interval '24 hours'
           AND (state.task_id IS NULL OR state.upstream_post_id IS NULL)
      ) AS exists
    `, [profileUsername, provider]);
    return rows[0]?.exists === true;
  }

  async saveMetricsSnapshot(params: Readonly<{
    workspaceId: string;
    taskId: string;
    provider: EngagementProvider;
    upstreamPostId: string | null;
    core: NormalizedCoreMetrics;
    missingFields: Record<string, string>;
    platformMetrics: Record<string, unknown>;
    fromSnapshot: boolean;
    snapshotNotice: string | null;
    asOf: Date;
    source: 'platform_api' | 'webhook_checkpoint' | 'snapshot_cache';
    nextSyncAt: Date | null;
    cooldownUntil: Date | null;
    triggerCommentsSync: boolean;
    nextCommentsFallbackAt: Date | null;
    leaseToken?: string | null;
    preserveLease?: boolean;
    expectedIdentity?: SyncTarget;
    confirmedPostId?: boolean;
    confirmedUrl?: string | null;
  }>, externalClient?: PoolClient): Promise<boolean> {
    const run = async (client: PoolClient): Promise<boolean> => {
      const hasV28 = await this.database.hasMigration(28, client);
      const expected = params.expectedIdentity;
      if (expected) {
        const binding = await client.query(`
          SELECT 1 FROM channels.workspace_bindings WHERE workspace_id = $1 AND status = 'active' FOR SHARE
        `, [params.workspaceId]);
        if (!binding.rowCount) return false;
      }

      const { rows: [task] } = await client.query<{
        result_reference_ciphertext: string | null; provider: string;
      }>(`
        SELECT result_reference_ciphertext, provider FROM channels.publish_tasks
         WHERE workspace_id = $1 AND id = $2 AND status = 'succeeded'
           ${hasV28 ? "AND deleted_at IS NULL AND delete_state IS DISTINCT FROM 'deleting'" : ''}
         FOR ${params.confirmedPostId ? 'UPDATE' : 'SHARE'}
      `, [params.workspaceId, params.taskId]);
      if (!task || task.provider !== params.provider) return false;

      const hasV26 = await this.database.hasMigration(26, client);
      const { rows: [stateRow] } = await client.query<{
        published_at: Date; lease_token: string | null; lease_current: boolean;
        upstream_request_id: string; upstream_post_id: string | null;
      }>(`
        SELECT published_at, lease_token, upstream_request_id, upstream_post_id,
               COALESCE(lease_expires_at > clock_timestamp(), false) AS lease_current
          FROM channels.post_sync_state
         WHERE workspace_id = $1 AND task_id = $2
         FOR UPDATE
      `, [params.workspaceId, params.taskId]);
      if (!stateRow || (params.leaseToken && (!stateRow.lease_current || stateRow.lease_token !== params.leaseToken))) return false;
      const current = await this.readSyncTargetWithExecutor(client, params.workspaceId, params.taskId, true);
      if (!current || current.provider !== params.provider || current.accountStatus !== 'connected' || current.isDeleted) return false;
      if (expected) {
        if (current.publication.linkPostId !== expected.publication.linkPostId
          || current.bindingRevision !== expected.bindingRevision
          || current.upstreamProfileUsername !== expected.upstreamProfileUsername
          || current.channelAccountId !== expected.channelAccountId
          || current.upstreamRequestId !== expected.upstreamRequestId
          || current.publishedPostId !== expected.publishedPostId
          || current.temporaryPostId !== expected.temporaryPostId
          || current.canConfirmPostId !== expected.canConfirmPostId
          || current.syncStatePostId !== expected.syncStatePostId) return false;
      }
      const publishedPostId = nativePlatformPostId(params.provider, this.extractStoredPostId(
        params.workspaceId, params.provider, task.result_reference_ciphertext, stateRow.upstream_request_id,
      ));
      const incoming = params.upstreamPostId;
      if (!matchesPublicationPostId(current.publication, publishedPostId ?? current.syncStatePostId)
        || !matchesPublicationPostId(current.publication, incoming)) return false;
      if ((current.syncStatePostId && incoming && current.syncStatePostId !== incoming)
        || (publishedPostId && [current.syncStatePostId, incoming].some((id) => id && id !== publishedPostId))) return false;

      // Upgrade a missing reference only after the live result is tied to the original upload request.
      const learnPostId = incoming && !publishedPostId && params.confirmedPostId && expected?.canConfirmPostId && params.leaseToken;
      if (incoming && !publishedPostId && (!learnPostId || !presencePostId(current.publication, incoming)
        || params.fromSnapshot || params.source !== 'platform_api' || params.asOf < stateRow.published_at)) return false;

      let isStaleMetrics = false;
      if (hasV26) {
        const publishedAt = stateRow?.published_at ?? params.asOf;
        const { rows: [existing] } = await client.query<{
          views_count: string | null;
          reach_count: string | null;
          likes_count: string | null;
          comments_count: string | null;
          shares_count: string | null;
          saves_count: string | null;
          metrics_as_of: Date;
          trend_points: unknown;
        }>(`
          SELECT views_count::text, reach_count::text, likes_count::text,
                 comments_count::text, shares_count::text, saves_count::text,
                 metrics_as_of, trend_points
            FROM channels.post_metrics_current
           WHERE workspace_id = $1 AND task_id = $2
           FOR UPDATE
        `, [params.workspaceId, params.taskId]);

        const existingCore: NormalizedCoreMetrics | null = existing ? {
          viewsCount: nullableBigIntNumber(existing.views_count),
          reachCount: nullableBigIntNumber(existing.reach_count),
          likesCount: nullableBigIntNumber(existing.likes_count),
          commentsCount: nullableBigIntNumber(existing.comments_count),
          sharesCount: nullableBigIntNumber(existing.shares_count),
          savesCount: nullableBigIntNumber(existing.saves_count),
        } : null;
        const reconciled = reconcileCurrentIntoTrendPoints(
          existing?.trend_points,
          publishedAt,
          existing?.metrics_as_of ?? null,
          existingCore,
        );
        const nextTrendPoints = mergeTrendPoint(reconciled, publishedAt, params.asOf, params.core);
        const trendJson = JSON.stringify(nextTrendPoints);

        isStaleMetrics = Boolean(existing && params.asOf.getTime() < existing.metrics_as_of.getTime());
        if (isStaleMetrics) {
          await client.query(`
            UPDATE channels.post_metrics_current
               SET trend_points = $3::jsonb,
                   updated_at = now()
             WHERE workspace_id = $1 AND task_id = $2
          `, [params.workspaceId, params.taskId, trendJson]);
        } else {
          await client.query(`
            INSERT INTO channels.post_metrics_current (
              workspace_id, task_id, provider, views_count, reach_count, likes_count,
              comments_count, shares_count, saves_count, missing_fields, platform_metrics,
              trend_points, from_snapshot, snapshot_notice, metrics_as_of, source, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb, $13, $14, $15, $16, now())
            ON CONFLICT (workspace_id, task_id) DO UPDATE SET
              views_count = COALESCE(EXCLUDED.views_count, channels.post_metrics_current.views_count),
              reach_count = COALESCE(EXCLUDED.reach_count, channels.post_metrics_current.reach_count),
              likes_count = COALESCE(EXCLUDED.likes_count, channels.post_metrics_current.likes_count),
              comments_count = COALESCE(EXCLUDED.comments_count, channels.post_metrics_current.comments_count),
              shares_count = COALESCE(EXCLUDED.shares_count, channels.post_metrics_current.shares_count),
              saves_count = COALESCE(EXCLUDED.saves_count, channels.post_metrics_current.saves_count),
              missing_fields = EXCLUDED.missing_fields,
              platform_metrics = channels.post_metrics_current.platform_metrics || EXCLUDED.platform_metrics,
              trend_points = EXCLUDED.trend_points,
              from_snapshot = EXCLUDED.from_snapshot,
              snapshot_notice = EXCLUDED.snapshot_notice,
              metrics_as_of = EXCLUDED.metrics_as_of,
              source = EXCLUDED.source,
              updated_at = now()
            WHERE EXCLUDED.metrics_as_of >= channels.post_metrics_current.metrics_as_of
          `, [
            params.workspaceId, params.taskId, params.provider,
            params.core.viewsCount, params.core.reachCount, params.core.likesCount,
            params.core.commentsCount, params.core.sharesCount, params.core.savesCount,
            JSON.stringify(params.missingFields), JSON.stringify(params.platformMetrics),
            trendJson, params.fromSnapshot, params.snapshotNotice, params.asOf, params.source,
          ]);
        }
      } else {
        await client.query(`
          INSERT INTO channels.post_metrics_current (
            workspace_id, task_id, provider, views_count, reach_count, likes_count,
            comments_count, shares_count, saves_count, missing_fields, platform_metrics,
            from_snapshot, snapshot_notice, metrics_as_of, source, updated_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, $14, $15, now())
          ON CONFLICT (workspace_id, task_id) DO UPDATE SET
            views_count = COALESCE(EXCLUDED.views_count, channels.post_metrics_current.views_count),
            reach_count = COALESCE(EXCLUDED.reach_count, channels.post_metrics_current.reach_count),
            likes_count = COALESCE(EXCLUDED.likes_count, channels.post_metrics_current.likes_count),
            comments_count = COALESCE(EXCLUDED.comments_count, channels.post_metrics_current.comments_count),
            shares_count = COALESCE(EXCLUDED.shares_count, channels.post_metrics_current.shares_count),
            saves_count = COALESCE(EXCLUDED.saves_count, channels.post_metrics_current.saves_count),
            missing_fields = EXCLUDED.missing_fields,
            platform_metrics = channels.post_metrics_current.platform_metrics || EXCLUDED.platform_metrics,
            from_snapshot = EXCLUDED.from_snapshot,
            snapshot_notice = EXCLUDED.snapshot_notice,
            metrics_as_of = EXCLUDED.metrics_as_of,
            source = EXCLUDED.source,
            updated_at = now()
          WHERE EXCLUDED.metrics_as_of >= channels.post_metrics_current.metrics_as_of
        `, [
          params.workspaceId, params.taskId, params.provider,
          params.core.viewsCount, params.core.reachCount, params.core.likesCount,
          params.core.commentsCount, params.core.sharesCount, params.core.savesCount,
          JSON.stringify(params.missingFields), JSON.stringify(params.platformMetrics),
          params.fromSnapshot, params.snapshotNotice, params.asOf, params.source,
        ]);

        const bucketAt = new Date(params.asOf);
        bucketAt.setUTCMinutes(0, 0, 0);
        await client.query(`
          INSERT INTO channels.post_metrics_history (
            workspace_id, task_id, bucket_at, views_count, reach_count, likes_count,
            comments_count, shares_count, saves_count, captured_at, source
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
          ON CONFLICT (workspace_id, task_id, bucket_at) DO UPDATE SET
            views_count = COALESCE(EXCLUDED.views_count, channels.post_metrics_history.views_count),
            reach_count = COALESCE(EXCLUDED.reach_count, channels.post_metrics_history.reach_count),
            likes_count = COALESCE(EXCLUDED.likes_count, channels.post_metrics_history.likes_count),
            comments_count = COALESCE(EXCLUDED.comments_count, channels.post_metrics_history.comments_count),
            shares_count = COALESCE(EXCLUDED.shares_count, channels.post_metrics_history.shares_count),
            saves_count = COALESCE(EXCLUDED.saves_count, channels.post_metrics_history.saves_count),
            captured_at = EXCLUDED.captured_at,
            source = EXCLUDED.source
          WHERE EXCLUDED.captured_at >= channels.post_metrics_history.captured_at
        `, [
          params.workspaceId, params.taskId, bucketAt,
          params.core.viewsCount, params.core.reachCount, params.core.likesCount,
          params.core.commentsCount, params.core.sharesCount, params.core.savesCount,
          params.asOf, params.source,
        ]);
      }

      if (isStaleMetrics) {
        if (!params.preserveLease && params.leaseToken) {
          await client.query(`
            UPDATE channels.post_sync_state
               SET lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL,
                   metrics_next_sync_at = CASE WHEN $4::timestamptz IS NULL THEN NULL
                     ELSE GREATEST(metrics_next_sync_at, $4) END,
                   metrics_cooldown_until = GREATEST(metrics_cooldown_until, $5::timestamptz),
                   updated_at = now()
             WHERE workspace_id = $1 AND task_id = $2 AND lease_token = $3::uuid
          `, [params.workspaceId, params.taskId, params.leaseToken, params.nextSyncAt, params.cooldownUntil]);
        }
        return true;
      }

      if (learnPostId) {
        const reference = encryptPii(
          this.crypto.requireKeyring(), params.workspaceId, `${params.provider}:${incoming}`, PUBLISH_RESULT_PURPOSE,
        );
        await client.query(`
          UPDATE channels.publish_tasks SET result_reference_ciphertext = $3,
                 result_public_url = COALESCE(result_public_url, $4),
                 resource_version = resource_version + 1, updated_at = clock_timestamp()
           WHERE workspace_id = $1 AND id = $2
        `, [params.workspaceId, params.taskId, reference, publicResultUrl(params.provider, params.confirmedUrl ?? null)]);
        if (current.temporaryPostId) {
          await client.query(`
            UPDATE channels.post_sync_state SET upstream_post_id = $3
             WHERE workspace_id = $1 AND task_id = $2 AND upstream_post_id = $4
          `, [params.workspaceId, params.taskId, incoming, current.temporaryPostId]);
        }
      }

      if (params.preserveLease) {
        await client.query(`
          UPDATE channels.post_sync_state
             SET upstream_post_id = COALESCE(upstream_post_id, $3),
                 metrics_next_sync_at = $4,
                 comments_next_sync_at = CASE
                   WHEN $5::boolean THEN now()
                   WHEN $6::timestamptz IS NOT NULL AND (comments_next_sync_at IS NULL OR comments_next_sync_at > $6) THEN $6
                   ELSE comments_next_sync_at
                 END,
                 last_sync_status = CASE WHEN $7::boolean THEN 'snapshot' ELSE 'ok' END,
                 last_error_code = NULL,
                 consecutive_failures = 0,
                 updated_at = now()
           WHERE workspace_id = $1 AND task_id = $2
        `, [
          params.workspaceId, params.taskId, params.upstreamPostId,
          params.nextSyncAt, params.triggerCommentsSync, params.nextCommentsFallbackAt, params.fromSnapshot,
        ]);
      } else {
        await client.query(`
          UPDATE channels.post_sync_state
             SET upstream_post_id = COALESCE(upstream_post_id, $3),
                 metrics_next_sync_at = $4,
                 metrics_cooldown_until = COALESCE($5, metrics_cooldown_until),
                 comments_next_sync_at = CASE
                   WHEN $6::boolean THEN now()
                   WHEN $7::timestamptz IS NOT NULL AND (comments_next_sync_at IS NULL OR comments_next_sync_at > $7) THEN $7
                   ELSE comments_next_sync_at
                 END,
                 last_sync_status = CASE WHEN $8::boolean THEN 'snapshot' ELSE 'ok' END,
                 last_error_code = NULL,
                 consecutive_failures = 0,
                 lease_owner = NULL,
                 lease_token = NULL,
                 lease_expires_at = NULL,
                 updated_at = now()
           WHERE workspace_id = $1 AND task_id = $2
             AND ($9::uuid IS NULL OR lease_token = $9::uuid)
        `, [
          params.workspaceId, params.taskId, params.upstreamPostId,
          params.nextSyncAt, params.cooldownUntil,
          params.triggerCommentsSync, params.nextCommentsFallbackAt, params.fromSnapshot,
          params.leaseToken ?? null,
        ]);
      }
      return true;
    };

    return externalClient ? run(externalClient) : this.database.transaction(run);
  }

  async markSyncFailure(params: Readonly<{
    expectedIdentity: SyncTarget;
    workspaceId: string;
    taskId: string;
    kind: 'metrics' | 'comments';
    status: 'reauth_required' | 'not_found' | 'rate_limited' | 'error';
    errorCode: string;
    nextRetryAt: Date | null;
    leaseToken?: string | null;
  }>): Promise<void> {
    const column = params.kind === 'metrics' ? 'metrics_next_sync_at' : 'comments_next_sync_at';
    const hasV28 = await this.database.hasMigration(28);
    const notDeleted = hasV28
      ? ` AND NOT EXISTS (SELECT 1 FROM channels.publish_tasks AS t WHERE t.workspace_id = $1 AND t.id = $2 AND t.deleted_at IS NOT NULL)`
      : '';
    await this.database.query(`
      UPDATE channels.post_sync_state
         SET ${column} = $3,
             last_sync_status = $4,
             last_error_code = $5,
             consecutive_failures = consecutive_failures + 1,
             lease_owner = NULL,
             lease_token = NULL,
             lease_expires_at = NULL,
             updated_at = now()
       WHERE workspace_id = $1 AND task_id = $2
         AND lease_token = $6::uuid AND lease_expires_at > clock_timestamp()${notDeleted}
         AND channel_account_id = $7 AND upstream_request_id = $8
         AND EXISTS (
           SELECT 1 FROM channels.channel_accounts AS account
             JOIN channels.workspace_bindings AS binding ON binding.workspace_id = account.workspace_id
             ${SYNC_CANDIDATE_JOINS}
             LEFT JOIN channels.platform_account_destination_mappings AS dest
               ON dest.workspace_id = account.workspace_id AND dest.channel_account_id = account.id
              AND dest.authorization_id = account.authorization_id AND dest.deleted_at IS NULL
            WHERE account.workspace_id = $1 AND account.id = $7 AND ${ACTIVE_SYNC_ACCOUNT}
              AND jsonb_build_array(account.xmin::text, mapping.xmin::text, dest.xmin::text)::text = $9
         )
    `, [params.workspaceId, params.taskId, params.nextRetryAt, params.status, params.errorCode, params.leaseToken ?? null,
      params.expectedIdentity.channelAccountId, params.expectedIdentity.upstreamRequestId, params.expectedIdentity.bindingRevision]);
  }

  async upsertComments(params: Readonly<{
    workspaceId: string;
    taskId: string;
    provider: EngagementProvider;
    comments: readonly NormalizedComment[];
    source: 'poll' | 'webhook' | 'local_write';
    syncedCommentCount?: number;
    commentsCursor?: string | null;
    updateCommentsCursor?: boolean;
    xSinceReplyId?: string | null;
    xPendingNewestId?: string | null;
    updateXPendingNewestId?: boolean;
    nextCommentsSyncAt?: Date | null;
    updateNextCommentsSyncAt?: boolean;
    leaseToken?: string | null;
    releaseLease?: boolean;
    expectedIdentity?: SyncTarget;
  }>, externalClient?: PoolClient): Promise<{
    written: number;
    insertedCount: number;
    applied: boolean;
    skippedReason?: 'deleted' | 'lease_lost';
  }> {
    const run = async (client: PoolClient): Promise<{
      written: number;
      insertedCount: number;
      applied: boolean;
      skippedReason?: 'deleted' | 'lease_lost';
    }> => {
      const expected = params.expectedIdentity;
      if (expected) {
        const binding = await client.query(`
          SELECT 1 FROM channels.workspace_bindings WHERE workspace_id = $1 AND status = 'active' FOR SHARE
        `, [params.workspaceId]);
        if (!binding.rowCount) return { written: 0, insertedCount: 0, applied: false, skippedReason: 'lease_lost' };
      }

      const hasV28 = await this.database.hasMigration(28, client);
      if (hasV28) {
        const { rows: [taskRow] } = await client.query<{ deleted_at: Date | null }>(`
          SELECT deleted_at FROM channels.publish_tasks
           WHERE workspace_id = $1 AND id = $2 FOR SHARE
        `, [params.workspaceId, params.taskId]);
        if (!taskRow || taskRow.deleted_at) {
          return { written: 0, insertedCount: 0, applied: false, skippedReason: 'deleted' };
        }
      }
      if (params.leaseToken) {
        const { rows: [owned] } = await client.query<{ ok: number }>(`
          SELECT 1 AS ok FROM channels.post_sync_state
           WHERE workspace_id = $1 AND task_id = $2 AND lease_token = $3::uuid
             AND lease_expires_at > clock_timestamp()
           FOR UPDATE
        `, [params.workspaceId, params.taskId, params.leaseToken]);
        if (!owned) {
          return { written: 0, insertedCount: 0, applied: false, skippedReason: 'lease_lost' };
        }
      }
      if (expected) {
        const current = await this.readSyncTargetWithExecutor(client, params.workspaceId, params.taskId, true);
        if (!current || current.isDeleted || current.accountStatus !== 'connected' || !current.upstreamPostId
          || current.upstreamPostId !== expected.upstreamPostId || current.upstreamRequestId !== expected.upstreamRequestId
          || current.provider !== expected.provider || current.channelAccountId !== expected.channelAccountId
          || current.upstreamProfileUsername !== expected.upstreamProfileUsername || current.bindingRevision !== expected.bindingRevision) {
          return { written: 0, insertedCount: 0, applied: false, skippedReason: 'lease_lost' };
        }
      }


      let written = 0;
      let insertedCount = 0;
      const touchedParents = new Set<string>();
      for (const comment of params.comments) {
        const { rows: [resRow] } = await client.query<{ inserted: boolean }>(`
          INSERT INTO channels.post_comments (
            workspace_id, task_id, provider, external_comment_id, parent_external_id,
            author_external_id, author_handle, author_display_name, author_avatar_url,
            body_text, like_count, reply_count, is_hidden, is_pinned,
            platform_extra, commented_at, source, updated_at
          )
          VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::integer, 0), COALESCE($12::integer, 0),
            COALESCE($13::boolean, false), COALESCE($14::boolean, false), $15::jsonb, $16, $17, now()
          )
          ON CONFLICT (workspace_id, task_id, external_comment_id) DO UPDATE SET
            parent_external_id = COALESCE(EXCLUDED.parent_external_id, channels.post_comments.parent_external_id),
            author_external_id = COALESCE(EXCLUDED.author_external_id, channels.post_comments.author_external_id),
            author_handle = COALESCE(EXCLUDED.author_handle, channels.post_comments.author_handle),
            author_display_name = COALESCE(EXCLUDED.author_display_name, channels.post_comments.author_display_name),
            author_avatar_url = COALESCE(EXCLUDED.author_avatar_url, channels.post_comments.author_avatar_url),
            body_text = CASE WHEN EXCLUDED.body_text <> '' THEN EXCLUDED.body_text ELSE channels.post_comments.body_text END,
            like_count = COALESCE($11::integer, channels.post_comments.like_count),
            reply_count = COALESCE($12::integer, channels.post_comments.reply_count),
            is_hidden = COALESCE($13::boolean, channels.post_comments.is_hidden),
            is_pinned = COALESCE($14::boolean, channels.post_comments.is_pinned),
            platform_extra = channels.post_comments.platform_extra || EXCLUDED.platform_extra,
            updated_at = now()
          WHERE channels.post_comments.deleted_at IS NULL AND EXCLUDED.source <> 'webhook'
            AND (EXCLUDED.source <> 'poll'
              OR channels.post_comments.updated_at <= LEAST($18::timestamptz, $19::timestamptz))
            AND channels.post_comments.provider = EXCLUDED.provider
            AND (channels.post_comments.parent_external_id IS NULL OR EXCLUDED.parent_external_id IS NULL
              OR channels.post_comments.parent_external_id = EXCLUDED.parent_external_id)
          RETURNING (xmax = 0) AS inserted
        `, [
          params.workspaceId, params.taskId, params.provider, comment.externalCommentId, comment.parentExternalId,
          comment.authorExternalId, comment.authorHandle, comment.authorDisplayName, comment.authorAvatarUrl,
          comment.bodyText, comment.likeCount, comment.replyCount, comment.isHidden, comment.isPinned,
          JSON.stringify(comment.platformExtra), comment.commentedAt, params.source, expected?.observedAt ?? null, comment.observedAt ?? null,
        ]);
        if (!resRow) continue;
        if (comment.parentExternalId) touchedParents.add(comment.parentExternalId);
        written += 1;
        if (resRow?.inserted) insertedCount += 1;
      }

      for (const parentExternalId of touchedParents) {
        await client.query(`
          UPDATE channels.post_comments AS parent
             SET reply_count = GREATEST(parent.reply_count, (
                   SELECT count(*)::integer FROM channels.post_comments AS child
                    WHERE child.workspace_id = parent.workspace_id
                      AND child.task_id = parent.task_id
                      AND child.parent_external_id = parent.external_comment_id
                      AND child.deleted_at IS NULL
                 )),
                 updated_at = now()
           WHERE parent.workspace_id = $1 AND parent.task_id = $2 AND parent.external_comment_id = $3 AND parent.deleted_at IS NULL
        `, [params.workspaceId, params.taskId, parentExternalId]);
      }

      if (
        params.releaseLease
        || params.syncedCommentCount !== undefined
        || params.updateCommentsCursor
        || params.xSinceReplyId !== undefined
        || params.updateXPendingNewestId
        || params.updateNextCommentsSyncAt
      ) {
        await client.query(`
          UPDATE channels.post_sync_state
             SET last_synced_comment_count = COALESCE($3::integer, last_synced_comment_count),
                 comments_cursor = CASE WHEN $4::boolean THEN $5 ELSE comments_cursor END,
                 x_since_reply_id = COALESCE($6, x_since_reply_id),
                 x_pending_newest_id = CASE WHEN $7::boolean THEN $8 ELSE x_pending_newest_id END,
                 comments_next_sync_at = CASE WHEN $9::boolean THEN $10 ELSE comments_next_sync_at END,
                 lease_owner = CASE WHEN $11::boolean THEN NULL ELSE lease_owner END,
                 lease_token = CASE WHEN $11::boolean THEN NULL ELSE lease_token END,
                 lease_expires_at = CASE WHEN $11::boolean THEN NULL ELSE lease_expires_at END,
                 updated_at = now()
           WHERE workspace_id = $1 AND task_id = $2
             AND ($12::uuid IS NULL OR lease_token = $12::uuid)
        `, [
          params.workspaceId, params.taskId,
          params.syncedCommentCount === undefined ? null : Math.min(2_147_483_647, params.syncedCommentCount),
          params.updateCommentsCursor === true,
          params.commentsCursor ?? null,
          params.xSinceReplyId ?? null,
          params.updateXPendingNewestId === true,
          params.xPendingNewestId ?? null,
          params.updateNextCommentsSyncAt === true,
          params.nextCommentsSyncAt ?? null,
          params.releaseLease === true,
          params.leaseToken ?? null,
        ]);
      }
      return { written, insertedCount, applied: true };
    };

    return externalClient ? run(externalClient) : this.database.transaction(run);
  }

  /**
   * 原子写入 Webhook 回执（显式使用 v19 允许状态 'projected'）与指标快照，防止回执提交后业务失败丢重试。
   */
  async applyWebhookAnalytics(params: Readonly<{
    workspaceId: string;
    taskId: string;
    provider: EngagementProvider;
    eventId: string;
    upstreamRequestId: string;
    profileUsername: string;
    channelAccountId: string;
    upstreamPostId: string;
    core: NormalizedCoreMetrics;
    missingFields: Record<string, string>;
    platformMetrics: Record<string, unknown>;
    asOf: Date;
    nextSyncAt: Date | null;
    triggerCommentsSync: boolean;
    nextCommentsFallbackAt: Date | null;
  }>): Promise<'processed' | 'duplicate' | 'ignored'> {
    return this.database.transaction(async (client) => {
      const current = await this.readSyncTargetWithExecutor(client, params.workspaceId, params.taskId, true);
      if (!current || current.isDeleted || current.accountStatus !== 'connected'
        || current.provider !== params.provider || current.channelAccountId !== params.channelAccountId
        || current.upstreamProfileUsername !== params.profileUsername || current.upstreamPostId !== params.upstreamPostId
        || current.upstreamRequestId !== params.upstreamRequestId) {
        const logged = await recordWebhookReceiptInTx(client, params.workspaceId, params.eventId, 'post_analytics_updated', 'ignored');
        return logged ? 'ignored' : 'duplicate';
      }
      const inserted = await recordWebhookReceiptInTx(
        client,
        params.workspaceId,
        params.eventId,
        'post_analytics_updated',
        'projected',
      );
      if (!inserted) return 'duplicate';

      const saved = await this.saveMetricsSnapshot({
        workspaceId: params.workspaceId,
        taskId: params.taskId,
        provider: params.provider,
        expectedIdentity: current,
        upstreamPostId: params.upstreamPostId,
        core: params.core,
        missingFields: params.missingFields,
        platformMetrics: params.platformMetrics,
        fromSnapshot: false,
        snapshotNotice: null,
        asOf: params.asOf,
        source: 'webhook_checkpoint',
        nextSyncAt: params.nextSyncAt,
        cooldownUntil: null,
        triggerCommentsSync: params.triggerCommentsSync,
        nextCommentsFallbackAt: params.nextCommentsFallbackAt,
        preserveLease: true,
      }, client);
      if (!saved) {
        await client.query(`
          UPDATE channels.webhook_receipts SET status = 'ignored'
           WHERE workspace_id = $1 AND source = 'upload_post' AND event_id = $2
        `, [params.workspaceId, params.eventId]);
        return 'ignored';
      }
      return 'processed';
    });
  }

  /**
   * 原子写入 Webhook 回执与评论，计数由平台指标快照同步。
   */
  async applyWebhookComment(params: Readonly<{
    workspaceId: string;
    taskId: string;
    provider: EngagementProvider;
    eventId: string;
    upstreamRequestId: string;
    profileUsername: string;
    channelAccountId: string;
    upstreamPostId: string;
    comment: NormalizedComment;
  }>): Promise<'processed' | 'duplicate' | 'ignored'> {
    return this.database.transaction(async (client) => {
      const current = await this.readSyncTargetWithExecutor(client, params.workspaceId, params.taskId, true);
      if (!current || current.isDeleted || current.accountStatus !== 'connected'
        || current.provider !== params.provider || current.channelAccountId !== params.channelAccountId
        || current.upstreamProfileUsername !== params.profileUsername || current.upstreamPostId !== params.upstreamPostId
        || current.upstreamRequestId !== params.upstreamRequestId) {
        const logged = await recordWebhookReceiptInTx(client, params.workspaceId, params.eventId, 'comment_received', 'ignored');
        return logged ? 'ignored' : 'duplicate';
      }
      const inserted = await recordWebhookReceiptInTx(
        client,
        params.workspaceId,
        params.eventId,
        'comment_received',
        'projected',
      );
      if (!inserted) return 'duplicate';

      const { insertedCount, applied } = await this.upsertComments({
        workspaceId: params.workspaceId,
        taskId: params.taskId,
        provider: params.provider,
        expectedIdentity: current,
        comments: [params.comment],
        source: 'webhook',
      }, client);

      // A metrics checkpoint may already include this comment. Never add a delta to
      // an absolute platform count; a normal metrics refresh will reconcile it.
      if (!applied || !insertedCount) {
        await client.query(`
          UPDATE channels.webhook_receipts SET status = 'ignored'
           WHERE workspace_id = $1 AND source = 'upload_post' AND event_id = $2
        `, [params.workspaceId, params.eventId]);
        return 'ignored';
      }
      return 'processed';
    });
  }

  /** 已验签的断开通知只触发只读核查。乱序通知不能覆盖已经恢复的绑定。 */
  async applyWebhookBindingChange(
    username: string, provider: ChannelProvider, eventId: string, sync: UploadPostBindingSync,
    event: 'social_account_disconnected' | 'social_account_reauth_required',
  ) {
    const { rows: [owner] } = await this.database.query<{ workspace_id: string }>(`
      SELECT workspace_id FROM channels.upload_post_profiles
       WHERE adapter = 'upload_post' AND upstream_profile_username = $1 AND deleted_at IS NULL
    `, [username]);
    const workspaceId = owner?.workspace_id;
    if (!workspaceId || isRecoveryHeld(workspaceId)) return { status: 'ignored', workspaceId, affected: [] };
    const profile = await this.database.transaction(c => sync.targets(c, workspaceId, { username }));
    const targets = profile.filter(account => account.provider === provider);
    if (!targets.length) return { status: 'ignored', workspaceId, affected: [] };
    const evidence = await sync.inspect(targets);
    if (evidence.some(item => item.verdict === 'unknown')) return { status: 'unverified', workspaceId, affected: [] };
    // Only a verified profile-wide loss can affect sibling platforms. Use their pre-read versions too.
    if (evidence.length && evidence.every(item => item.verdict === 'profile_missing')) {
      for (const target of profile) {
        if (target.provider !== provider) evidence.push({ target, verdict: 'profile_missing' });
      }
    }
    return this.database.transaction(async client => {
      const binding = await client.query(`
        SELECT workspace_id FROM channels.workspace_bindings
        WHERE workspace_id = $1 AND status = 'active' AND publishing_enabled FOR UPDATE
      `, [workspaceId]);
      if (!binding.rowCount || isRecoveryHeld(workspaceId)) return { status: 'ignored', workspaceId, affected: [] };
      const inserted = await recordWebhookReceiptInTx(
        client, workspaceId, eventId, event, 'projected',
      );
      if (!inserted) return { status: 'duplicate', workspaceId, affected: [] };
      const { affected } = await sync.apply(client, workspaceId, 'webhook:upload_post', evidence);
      return { status: affected.length ? 'processed' : 'ignored', workspaceId, affected };
    });
  }

  async saveFacebookInsightsCache(
    workspaceId: string,
    taskId: string,
    insights: NormalizedFacebookInsights,
    capturedAt: Date,
    externalClient?: PoolClient,
  ): Promise<void> {
    const run = async (client: PoolClient) => {
      const hasV28 = await this.database.hasMigration(28, client);
      if (hasV28) {
        const { rows: [taskRow] } = await client.query<{ deleted_at: Date | null }>(`
          SELECT deleted_at FROM channels.publish_tasks
           WHERE workspace_id = $1 AND id = $2 FOR SHARE
        `, [workspaceId, taskId]);
        if (!taskRow || taskRow.deleted_at) return;
      }
      const hasV26 = await this.database.hasMigration(26, client);
      const { rows: [stateRow] } = await client.query<{ published_at: Date }>(`
        UPDATE channels.post_sync_state
           SET fb_insights_json = $3::jsonb,
               fb_insights_cached_at = now(),
               updated_at = now()
         WHERE workspace_id = $1 AND task_id = $2
        RETURNING published_at
      `, [workspaceId, taskId, JSON.stringify(insights)]);

      if (hasV26 && insights.postMediaView !== null) {
        const { rows: [cur] } = await client.query<{
          views_count: string | null;
          reach_count: string | null;
          likes_count: string | null;
          comments_count: string | null;
          shares_count: string | null;
          saves_count: string | null;
          metrics_as_of: Date;
          trend_points: unknown;
        }>(`
          SELECT views_count::text, reach_count::text, likes_count::text,
                 comments_count::text, shares_count::text, saves_count::text,
                 metrics_as_of, trend_points
            FROM channels.post_metrics_current
           WHERE workspace_id = $1 AND task_id = $2
           FOR UPDATE
        `, [workspaceId, taskId]);
        if (cur) {
          if (capturedAt.getTime() >= cur.metrics_as_of.getTime()) {
            const publishedAt = stateRow?.published_at ?? capturedAt;
            const currentCore: NormalizedCoreMetrics = {
              viewsCount: nullableBigIntNumber(cur.views_count),
              reachCount: nullableBigIntNumber(cur.reach_count),
              likesCount: nullableBigIntNumber(cur.likes_count),
              commentsCount: nullableBigIntNumber(cur.comments_count),
              sharesCount: nullableBigIntNumber(cur.shares_count),
              savesCount: nullableBigIntNumber(cur.saves_count),
            };
            const reconciled = reconcileCurrentIntoTrendPoints(
              cur.trend_points,
              publishedAt,
              cur.metrics_as_of,
              currentCore,
            );
            const nextTrend = mergeTrendPoint(reconciled, publishedAt, capturedAt, {
              viewsCount: insights.postMediaView,
              reachCount: null,
              likesCount: null,
              commentsCount: null,
              sharesCount: null,
              savesCount: null,
            });
            await client.query(`
              UPDATE channels.post_metrics_current
                 SET views_count = COALESCE($3, views_count),
                     platform_metrics = platform_metrics || $4::jsonb,
                     trend_points = $5::jsonb,
                     updated_at = now()
               WHERE workspace_id = $1 AND task_id = $2
            `, [workspaceId, taskId, insights.postMediaView, JSON.stringify(insights), JSON.stringify(nextTrend)]);
            return;
          }
          await client.query(`
            UPDATE channels.post_metrics_current
               SET views_count = COALESCE(views_count, $3),
                   platform_metrics = platform_metrics || $4::jsonb,
                   updated_at = now()
             WHERE workspace_id = $1 AND task_id = $2
          `, [workspaceId, taskId, insights.postMediaView, JSON.stringify(insights)]);
          return;
        }
      }

      await client.query(`
        UPDATE channels.post_metrics_current
           SET views_count = COALESCE($3, views_count),
               platform_metrics = platform_metrics || $4::jsonb,
               updated_at = now()
         WHERE workspace_id = $1 AND task_id = $2
      `, [workspaceId, taskId, insights.postMediaView, JSON.stringify(insights)]);
    };
    if (externalClient) await run(externalClient);
    else await this.database.transaction(run);
  }

  async saveXEngagementsCache(
    workspaceId: string,
    taskId: string,
    kind: string,
    payload: unknown,
    externalClient?: PoolClient,
  ): Promise<void> {
    const executor: QueryExecutor = externalClient ?? this.database;
    const hasV28 = await this.database.hasMigration(28, externalClient);
    const notDeletedClause = hasV28
      ? ` AND NOT EXISTS (SELECT 1 FROM channels.publish_tasks AS t WHERE t.workspace_id = $1 AND t.id = $2 AND t.deleted_at IS NOT NULL)`
      : '';
    await executor.query(`
      UPDATE channels.post_sync_state
         SET x_engagements_json = COALESCE(x_engagements_json, '{}'::jsonb) || jsonb_build_object($3::text, $4::jsonb),
             x_engagements_cached_at = now(),
             updated_at = now()
       WHERE workspace_id = $1 AND task_id = $2${notDeletedClause}
    `, [workspaceId, taskId, kind, JSON.stringify(payload)]);
  }

  async readQuotaStatus(scopeKey: string, defaultSoftLimit: number): Promise<QuotaStatus> {
    if (!this.database.configured) {
      return { usedUnits: 0, softLimit: defaultSoftLimit, pausedUntil: null };
    }
    const { rows: [row] } = await this.database.query<{
      used_units: string;
      soft_limit: string;
      paused_until: Date | null;
    }>(`
      SELECT used_units::text, soft_limit::text, paused_until
        FROM channels.upstream_quota_usage
       WHERE utc_date = (now() AT TIME ZONE 'UTC')::date AND scope_key = $1
    `, [scopeKey]);
    if (!row) return { usedUnits: 0, softLimit: defaultSoftLimit, pausedUntil: null };
    return {
      usedUnits: Number(row.used_units),
      softLimit: Number(row.soft_limit),
      pausedUntil: row.paused_until,
    };
  }

  /**
   * 原子预留 X 读预算额度：检查 paused_until 与 soft_limit 并在单条 SQL 中扣减，消除并发超额窗口。
   */
  async reserveQuota(scopeKey: string, reserveUnits: number, softLimit: number, client?: PoolClient): Promise<boolean> {
    if (!this.database.configured) return false;
    const safeReserve = Number.isFinite(reserveUnits) && reserveUnits > 0 ? reserveUnits : 0;
    if (safeReserve > softLimit) return false;
    const executor: QueryExecutor = client ?? this.database;
    const { rows } = await executor.query<{ used_units: string }>(`
      INSERT INTO channels.upstream_quota_usage (utc_date, scope_key, used_units, soft_limit, updated_at)
      VALUES ((now() AT TIME ZONE 'UTC')::date, $1, $2, $3, now())
      ON CONFLICT (utc_date, scope_key) DO UPDATE SET
        used_units = channels.upstream_quota_usage.used_units + EXCLUDED.used_units,
        soft_limit = EXCLUDED.soft_limit,
        updated_at = now()
      WHERE (channels.upstream_quota_usage.paused_until IS NULL OR channels.upstream_quota_usage.paused_until <= now())
        AND channels.upstream_quota_usage.used_units + EXCLUDED.used_units <= EXCLUDED.soft_limit
      RETURNING used_units::text
    `, [scopeKey, safeReserve, softLimit]);
    return rows.length === 1;
  }

  /**
   * 结算已预留额度（例如返回历史快照或 0 条回复实耗 $0 时全额退还，或上游 429 时立即熔断至次日 UTC）。
   */
  async settleQuota(
    scopeKey: string,
    reservedUnits: number,
    actualUnits: number,
    softLimit: number,
    pausedUntil: Date | null = null,
  ): Promise<void> {
    if (!this.database.configured) return;
    const safeReserved = Number.isFinite(reservedUnits) && reservedUnits > 0 ? reservedUnits : 0;
    const safeActual = Number.isFinite(actualUnits) && actualUnits > 0 ? actualUnits : 0;
    await this.database.query(`
      INSERT INTO channels.upstream_quota_usage (utc_date, scope_key, used_units, soft_limit, paused_until, updated_at)
      VALUES ((now() AT TIME ZONE 'UTC')::date, $1, $2, $3, $4, now())
      ON CONFLICT (utc_date, scope_key) DO UPDATE SET
        used_units = GREATEST(0, channels.upstream_quota_usage.used_units - $5 + $2),
        soft_limit = $3,
        paused_until = COALESCE($4, channels.upstream_quota_usage.paused_until),
        updated_at = now()
    `, [scopeKey, safeActual, softLimit, pausedUntil, safeReserved]);
  }

  async applyTikTokCapabilityCheck(
    workspaceId: string,
    target: BindingTarget,
    sync: UploadPostBindingSync,
    verdict: ReturnType<UploadPostBindingSync['compare']>,
    capabilities: readonly string[] | null,
  ) {
    if (verdict === 'unknown' || (verdict === 'matched' && !capabilities) || isRecoveryHeld(workspaceId)) return null;
    return this.database.transaction(async (client) => {
      const binding = await client.query(`
        SELECT 1 FROM channels.workspace_bindings
         WHERE workspace_id = $1 AND status = 'active' AND publishing_enabled FOR UPDATE
      `, [workspaceId]);
      if (!binding.rowCount || isRecoveryHeld(workspaceId)) return null;
      if (verdict !== 'matched') {
        const result = await sync.apply(client, workspaceId, 'channel_worker', [{ target, verdict }]);
        return result.affected.length ? result.affected : null;
      }
      const { rowCount } = await client.query(`
        UPDATE channels.channel_accounts AS account
           SET upstream_capabilities = $3::jsonb, capabilities_checked_at = now(), updated_at = now()
          FROM channels.platform_authorizations AS auth, channels.platform_authorization_upstream_mappings AS mapping,
               channels.platform_flags AS flag
         WHERE account.workspace_id = $1 AND account.id = $2 AND account.provider = 'tiktok'
           AND account.authorization_id = $4 AND account.resource_version = $5 AND account.status = 'connected'
           AND account.unbound_at IS NULL AND account.unbind_requested_at IS NULL
           AND account.risk_status <> 'disabled' AND account.health_status <> 'unavailable'
           AND flag.provider = account.provider AND flag.workspace_id = account.workspace_id AND flag.enabled
           AND auth.workspace_id = account.workspace_id AND auth.id = account.authorization_id
           AND auth.status = 'connected' AND auth.resource_version = $6 AND auth.provider = account.provider
           AND mapping.workspace_id = account.workspace_id AND mapping.authorization_id = auth.id
           AND mapping.profile_id = $7 AND mapping.upstream_profile_username = $8
           AND mapping.adapter = 'upload_post' AND mapping.deleted_at IS NULL AND mapping.profile_ready_at IS NOT NULL
      `, [workspaceId, target.id, JSON.stringify([...new Set(capabilities)]), target.authorization_id,
        target.resource_version, target.authorization_version, target.profile_id, target.username]);
      return rowCount ? [] : null;
    });
  }

  async writeAudit(
    workspaceId: string,
    actorId: string,
    action: string,
    targetId: string | null,
    resultCode: string,
    externalClient?: PoolClient,
  ): Promise<void> {
    const executor: QueryExecutor = externalClient ?? this.database;
    await executor.query(`
      INSERT INTO channels.audit_log (workspace_id, actor_id, action, target_id, result_code)
      VALUES ($1, $2, $3, $4, $5)
    `, [workspaceId, actorId, action, targetId, resultCode]);
  }

  async getTaskAnalytics(workspaceId: string, taskId: string): Promise<StoredPostAnalytics | null> {
    if (!this.database.configured) return null;
    const hasV26 = await this.database.hasMigration(26);
    const { rows: [row] } = await this.database.query<{
      task_id: string;
      provider: EngagementProvider;
      content_type: string;
      status: string;
      result_public_url: string | null;
      frozen_target: unknown;
      destination_ref_ciphertext: string | null;
      published_at: Date;
      channel_account_id: string;
      display_name: string;
      account_status: string;
      upstream_capabilities: unknown;
      upstream_post_id: string | null;
      upstream_request_id: string | null;
      result_reference_ciphertext: string | null;
      views_count: string | null;
      reach_count: string | null;
      likes_count: string | null;
      comments_count: string | null;
      shares_count: string | null;
      saves_count: string | null;
      missing_fields: Record<string, string> | null;
      platform_metrics: Record<string, unknown> | null;
      trend_points?: unknown;
      from_snapshot: boolean | null;
      snapshot_notice: string | null;
      metrics_as_of: Date | null;
      last_sync_status: string | null;
      last_error_code: string | null;
      metrics_cooldown_until: Date | null;
      fb_insights_json: NormalizedFacebookInsights | null;
      fb_insights_cached_at: Date | null;
    }>(`
      SELECT task.id AS task_id, task.provider, task.content_type, task.status, task.result_public_url, task.frozen_target, dest.destination_ref_ciphertext,
             COALESCE(
               state.published_at,
               (SELECT MAX(attempt.updated_at)
                  FROM channels.publish_attempts AS attempt
                 WHERE attempt.workspace_id = task.workspace_id
                   AND attempt.task_id = task.id
                   AND attempt.status = 'succeeded'),
               task.created_at
             ) AS published_at,
             task.channel_account_id, account.display_name,
             CASE WHEN account.status <> 'connected' THEN account.status
               WHEN EXISTS (
                 SELECT 1 FROM channels.workspace_bindings AS binding
                  JOIN channels.platform_flags AS flag ON flag.workspace_id = binding.workspace_id
                    AND flag.provider = account.provider AND flag.enabled
                  JOIN channels.platform_authorizations AS auth ON auth.workspace_id = binding.workspace_id
                    AND auth.id = account.authorization_id AND auth.provider = account.provider AND auth.status = 'connected'
                  JOIN channels.platform_authorization_upstream_mappings AS mapping
                    ON mapping.workspace_id = auth.workspace_id AND mapping.authorization_id = auth.id
                   AND mapping.deleted_at IS NULL AND mapping.profile_ready_at IS NOT NULL AND mapping.adapter = 'upload_post'
                  WHERE binding.workspace_id = task.workspace_id AND ${ACTIVE_SYNC_ACCOUNT}
                    AND account.provider = task.provider AND account.execution_adapter = 'upload_post'
               ) THEN 'connected' ELSE 'disabled' END AS account_status,
             account.upstream_capabilities, state.upstream_post_id, state.upstream_request_id, task.result_reference_ciphertext,
             metrics.views_count::text, metrics.reach_count::text, metrics.likes_count::text,
             metrics.comments_count::text, metrics.shares_count::text, metrics.saves_count::text,
             metrics.missing_fields, metrics.platform_metrics,
             ${hasV26 ? 'metrics.trend_points,' : 'NULL::jsonb AS trend_points,'}
             metrics.from_snapshot, metrics.snapshot_notice, metrics.metrics_as_of,
             state.last_sync_status, state.last_error_code, state.metrics_cooldown_until,
             state.fb_insights_json, state.fb_insights_cached_at
        FROM channels.publish_tasks AS task
        JOIN channels.channel_accounts AS account
          ON account.workspace_id = task.workspace_id AND account.id = task.channel_account_id
        LEFT JOIN channels.platform_account_destination_mappings AS dest
          ON dest.workspace_id = account.workspace_id AND dest.channel_account_id = account.id
         AND dest.authorization_id = account.authorization_id AND dest.deleted_at IS NULL
        LEFT JOIN channels.post_sync_state AS state
          ON state.workspace_id = task.workspace_id AND state.task_id = task.id
        LEFT JOIN channels.post_metrics_current AS metrics
          ON metrics.workspace_id = task.workspace_id AND metrics.task_id = task.id
       WHERE task.workspace_id = $1 AND task.id = $2
    `, [workspaceId, taskId]);
    if (!row) return null;

    const publishedPostId = row.upstream_request_id && nativePlatformPostId(row.provider, this.extractStoredPostId(
      workspaceId, row.provider, row.result_reference_ciphertext, row.upstream_request_id,
    ));
    const publication = readPublicationIdentity(workspaceId, row.provider, row, this.crypto);
    const hasMetrics = row.metrics_as_of !== null;
    const core = hasMetrics ? {
      viewsCount: nullableBigIntNumber(row.views_count),
      reachCount: nullableBigIntNumber(row.reach_count),
      likesCount: nullableBigIntNumber(row.likes_count),
      commentsCount: nullableBigIntNumber(row.comments_count),
      sharesCount: nullableBigIntNumber(row.shares_count),
      savesCount: nullableBigIntNumber(row.saves_count),
    } : null;

    let history: PostMetricHistoryPoint[];
    if (hasV26) {
      const reconciled = reconcileCurrentIntoTrendPoints(
        row.trend_points,
        row.published_at,
        row.metrics_as_of,
        core,
      );
      history = toHistoryPoints(reconciled);
    } else {
      const { rows: historyRows } = await this.database.query<{
        captured_at: Date;
        views_count: string | null;
        reach_count: string | null;
        likes_count: string | null;
        comments_count: string | null;
        shares_count: string | null;
        saves_count: string | null;
      }>(`
        SELECT captured_at, views_count::text, reach_count::text, likes_count::text,
               comments_count::text, shares_count::text, saves_count::text
          FROM channels.post_metrics_history
         WHERE workspace_id = $1 AND task_id = $2
         ORDER BY captured_at ASC
         LIMIT 120
      `, [workspaceId, taskId]);
      history = historyRows.map((h) => ({
        bucketAt: h.captured_at.toISOString(),
        viewsCount: nullableBigIntNumber(h.views_count),
        reachCount: nullableBigIntNumber(h.reach_count),
        likesCount: nullableBigIntNumber(h.likes_count),
        commentsCount: nullableBigIntNumber(h.comments_count),
        sharesCount: nullableBigIntNumber(h.shares_count),
        savesCount: nullableBigIntNumber(h.saves_count),
      }));
    }

    return {
      taskId: row.task_id,
      provider: row.provider,
      contentType: row.content_type,
      status: row.status,
      resultUrl: row.result_public_url,
      publishedAt: row.published_at.toISOString(),
      accountId: row.channel_account_id,
      accountDisplayName: row.display_name,
      accountStatus: row.account_status,
      accountCapabilities: parseCapabilities(row.upstream_capabilities),
      upstreamPostId: publishedPostId === row.upstream_post_id && matchesPublicationPostId(publication, publishedPostId)
        ? publishedPostId : null,
      core,
      missingFields: row.missing_fields ?? {},
      platformMetrics: row.platform_metrics ?? {},
      facebookInsights: row.fb_insights_json,
      facebookInsightsCachedAt: row.fb_insights_cached_at ? row.fb_insights_cached_at.toISOString() : null,
      sync: {
        status: row.last_sync_status ?? 'pending',
        errorCode: row.last_error_code,
        asOf: row.metrics_as_of ? row.metrics_as_of.toISOString() : null,
        cooldownUntil: row.metrics_cooldown_until ? row.metrics_cooldown_until.toISOString() : null,
        fromSnapshot: row.from_snapshot === true,
        snapshotNotice: row.snapshot_notice,
      },
      history,
    };
  }

  /**
   * 评论分页查询：游标锚点绑定当前线程（parentExternalId）与可见性筛选（includeHidden），不匹配时返回 cursorValid=false。
   */
  async listTaskComments(
    workspaceId: string,
    taskId: string,
    options: Readonly<{ parentExternalId: string | null; includeHidden: boolean; cursor: string | null; limit: number }>,
  ): Promise<{ items: StoredPostComment[]; nextCursor: string | null; cursorValid: boolean }> {
    if (!this.database.configured) return { items: [], nextCursor: null, cursorValid: true };

    let anchor: { is_pinned: boolean; commented_at: Date; id: string } | null = null;
    if (options.cursor) {
      const { rows: [anchorRow] } = await this.database.query<{
        is_pinned: boolean;
        commented_at: Date;
        id: string;
      }>(`
        SELECT is_pinned, commented_at, id
          FROM channels.post_comments
         WHERE workspace_id = $1
           AND task_id = $2
           AND id = $3::uuid
           AND deleted_at IS NULL
           AND (($4::text IS NULL AND parent_external_id IS NULL) OR parent_external_id = $4)
           AND ($5::boolean OR NOT is_hidden)
      `, [workspaceId, taskId, options.cursor, options.parentExternalId, options.includeHidden]);
      if (!anchorRow) return { items: [], nextCursor: null, cursorValid: false };
      anchor = anchorRow;
    }

    const { rows } = await this.database.query<{
      id: string;
      task_id: string;
      provider: EngagementProvider;
      parent_comment_id: string | null;
      parent_external_id: string | null;
      external_comment_id: string;
      author_handle: string | null;
      author_display_name: string | null;
      author_avatar_url: string | null;
      body_text: string;
      like_count: number;
      reply_count: number;
      is_hidden: boolean;
      is_pinned: boolean;
      is_liked_by_account: boolean;
      is_own_comment: boolean;
      private_replied_at: Date | null;
      platform_extra: Record<string, unknown>;
      commented_at: Date;
    }>(`
      SELECT c.id, c.task_id, c.provider, p.id AS parent_comment_id, c.parent_external_id,
             c.external_comment_id, c.author_handle, c.author_display_name, c.author_avatar_url,
             c.body_text, c.like_count, c.reply_count, c.is_hidden, c.is_pinned,
             c.is_liked_by_account, c.is_own_comment, c.private_replied_at, c.platform_extra, c.commented_at
        FROM channels.post_comments AS c
        LEFT JOIN channels.post_comments AS p
          ON p.workspace_id = c.workspace_id AND p.task_id = c.task_id
         AND p.external_comment_id = c.parent_external_id
       WHERE c.workspace_id = $1
         AND c.task_id = $2
         AND c.deleted_at IS NULL
         AND (($3::text IS NULL AND c.parent_external_id IS NULL) OR c.parent_external_id = $3)
         AND ($4::boolean OR NOT c.is_hidden)
         AND ($5::boolean OR (c.is_pinned, c.commented_at, c.id) < ($6::boolean, $7::timestamptz, $8::uuid))
       ORDER BY c.is_pinned DESC, c.commented_at DESC, c.id DESC
       LIMIT $9
    `, [
      workspaceId,
      taskId,
      options.parentExternalId,
      options.includeHidden,
      anchor === null,
      anchor ? anchor.is_pinned : false,
      anchor ? anchor.commented_at : new Date(0),
      anchor ? anchor.id : '00000000-0000-0000-0000-000000000000',
      options.limit + 1,
    ]);

    const items: StoredPostComment[] = rows.slice(0, options.limit).map((r) => ({
      id: r.id,
      taskId: r.task_id,
      provider: r.provider,
      parentCommentId: r.parent_comment_id,
      parentExternalId: r.parent_external_id,
      externalCommentId: r.external_comment_id,
      authorHandle: r.author_handle,
      authorDisplayName: r.author_display_name,
      authorAvatarUrl: r.author_avatar_url,
      bodyText: r.body_text,
      likeCount: r.like_count,
      replyCount: r.reply_count,
      isHidden: r.is_hidden,
      isPinned: r.is_pinned,
      isLikedByAccount: r.is_liked_by_account,
      isOwnComment: r.is_own_comment,
      privateRepliedAt: r.private_replied_at ? r.private_replied_at.toISOString() : null,
      platformExtra: r.platform_extra ?? {},
      commentedAt: r.commented_at.toISOString(),
    }));
    return { items, nextCursor: rows.length > options.limit ? items.at(-1)!.id : null, cursorValid: true };
  }

  async getCommentById(workspaceId: string, taskId: string, commentId: string, client?: PoolClient, lock = false): Promise<{
    id: string;
    externalCommentId: string;
    parentExternalId: string | null;
    replyCount: number;
    commentedAt: Date;
    isOwnComment: boolean;
    provider: EngagementProvider;
    privateRepliedAt: string | null;
  } | null> {
    if (!client && !this.database.configured) return null;
    const executor: QueryExecutor = client ?? this.database;
    const { rows: [row] } = await executor.query<{
      id: string;
      external_comment_id: string;
      parent_external_id: string | null;
      reply_count: number;
      commented_at: Date;
      is_own_comment: boolean;
      provider: EngagementProvider;
      private_replied_at: Date | null;
    }>(`
      SELECT id, provider, private_replied_at, external_comment_id, parent_external_id, reply_count, commented_at, is_own_comment
        FROM channels.post_comments
       WHERE workspace_id = $1 AND task_id = $2 AND id = $3 AND deleted_at IS NULL
       ${client && lock ? 'FOR UPDATE' : ''}
    `, [workspaceId, taskId, commentId]);
    return row ? {
      id: row.id,
      provider: row.provider,
      privateRepliedAt: row.private_replied_at?.toISOString() ?? null,
      externalCommentId: row.external_comment_id,
      parentExternalId: row.parent_external_id,
      replyCount: row.reply_count,
      commentedAt: row.commented_at,
      isOwnComment: row.is_own_comment,
    } : null;
  }

  /**
   * 评论/回复本地写穿（`source = 'local_write'`，`is_own_comment = true`），
   * 解决 TikTok ~10 秒索引延迟并让 UI 立即展示新发送的回复。
   */
  async insertLocalComment(params: Readonly<{
    workspaceId: string;
    taskId: string;
    provider: EngagementProvider;
    externalCommentId: string;
    parentExternalId: string | null;
    authorDisplayName: string | null;
    bodyText: string;
    commentedAt: Date;
  }>, client: PoolClient): Promise<StoredPostComment> {
    const { rows: [row] } = await client.query<{
      id: string;
      task_id: string;
      provider: EngagementProvider;
      parent_external_id: string | null;
      external_comment_id: string;
      author_handle: string | null;
      author_display_name: string | null;
      author_avatar_url: string | null;
      body_text: string;
      like_count: number;
      reply_count: number;
      is_hidden: boolean;
      is_pinned: boolean;
      is_liked_by_account: boolean;
      is_own_comment: boolean;
      private_replied_at: Date | null;
      platform_extra: Record<string, unknown>;
      commented_at: Date;
      inserted: boolean;
    }>(`
      INSERT INTO channels.post_comments (
        workspace_id, task_id, provider, external_comment_id, parent_external_id,
        author_display_name, body_text, is_own_comment, commented_at, source, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, 'local_write', now())
      ON CONFLICT (workspace_id, task_id, external_comment_id) DO UPDATE SET
        is_own_comment = true, updated_at = now()
      WHERE channels.post_comments.deleted_at IS NULL
        AND channels.post_comments.parent_external_id IS NOT DISTINCT FROM EXCLUDED.parent_external_id
        AND channels.post_comments.body_text = EXCLUDED.body_text
        AND channels.post_comments.provider = EXCLUDED.provider
      RETURNING id, task_id, provider, parent_external_id, external_comment_id,
                author_handle, author_display_name, author_avatar_url, body_text,
                like_count, reply_count, is_hidden, is_pinned, is_liked_by_account,
                is_own_comment, private_replied_at, platform_extra, commented_at,
                (xmax = 0) AS inserted
    `, [
      params.workspaceId,
      params.taskId,
      params.provider,
      params.externalCommentId,
      params.parentExternalId,
      params.authorDisplayName,
      params.bodyText,
      params.commentedAt,
    ]);

    if (!row) throw new Error('COMMENT_WRITE_UNCONFIRMED');
    let parentCommentId: string | null = null;
    if (params.parentExternalId) {
      const { rows: [parentRow] } = await client.query<{ id: string }>(`
        UPDATE channels.post_comments AS parent
           SET reply_count = GREATEST(parent.reply_count, (
                 SELECT count(*)::integer FROM channels.post_comments AS child
                  WHERE child.workspace_id = parent.workspace_id
                    AND child.task_id = parent.task_id
                    AND child.parent_external_id = parent.external_comment_id
                    AND child.deleted_at IS NULL
               )),
               updated_at = now()
         WHERE parent.workspace_id = $1
           AND parent.task_id = $2
           AND parent.external_comment_id = $3
        RETURNING parent.id
      `, [params.workspaceId, params.taskId, params.parentExternalId]);
      parentCommentId = parentRow?.id ?? null;
    }

    if (row?.inserted) {
      await client.query(`
        UPDATE channels.post_metrics_current
           SET comments_count = COALESCE(comments_count, 0) + 1,
               updated_at = now()
         WHERE workspace_id = $1 AND task_id = $2
      `, [params.workspaceId, params.taskId]);
    }

    return {
      id: row!.id,
      taskId: row!.task_id,
      provider: row!.provider,
      parentCommentId,
      parentExternalId: row!.parent_external_id,
      externalCommentId: row!.external_comment_id,
      authorHandle: row!.author_handle,
      authorDisplayName: row!.author_display_name,
      authorAvatarUrl: row!.author_avatar_url,
      bodyText: row!.body_text,
      likeCount: row!.like_count,
      replyCount: row!.reply_count,
      isHidden: row!.is_hidden,
      isPinned: row!.is_pinned,
      isLikedByAccount: row!.is_liked_by_account,
      isOwnComment: row!.is_own_comment,
      privateRepliedAt: row!.private_replied_at ? row!.private_replied_at.toISOString() : null,
      platformExtra: row!.platform_extra ?? {},
      commentedAt: row!.commented_at.toISOString(),
    };
  }

  async markPrivateReplied(workspaceId: string, taskId: string, commentId: string, client: PoolClient): Promise<string | null> {
    const { rows: [row] } = await client.query<{ private_replied_at: Date }>(`
      UPDATE channels.post_comments
         SET private_replied_at = now(),
             updated_at = now()
       WHERE workspace_id = $1 AND task_id = $2 AND id = $3 AND deleted_at IS NULL AND private_replied_at IS NULL
      RETURNING private_replied_at
    `, [workspaceId, taskId, commentId]);
    return row ? row.private_replied_at.toISOString() : null;
  }

  async applyCommentActionLocal(
    workspaceId: string,
    taskId: string,
    commentId: string,
    action: 'hide' | 'unhide' | 'like' | 'unlike' | 'pin' | 'unpin' | 'edit',
    editedBody: string | undefined,
    client: PoolClient,
  ): Promise<StoredPostComment | null> {
    let sql: string;
    let params: unknown[];
    switch (action) {
      case 'hide':
      case 'unhide':
        sql = `
          UPDATE channels.post_comments
             SET is_hidden = $4, updated_at = now()
           WHERE workspace_id = $1 AND task_id = $2 AND id = $3 AND deleted_at IS NULL
        `;
        params = [workspaceId, taskId, commentId, action === 'hide'];
        break;
      case 'like':
      case 'unlike':
        sql = `
          UPDATE channels.post_comments
             SET like_count = CASE
                   WHEN $4::boolean AND NOT is_liked_by_account THEN like_count + 1
                   WHEN NOT $4::boolean AND is_liked_by_account THEN GREATEST(0, like_count - 1)
                   ELSE like_count
                 END,
                 is_liked_by_account = $4,
                 updated_at = now()
           WHERE workspace_id = $1 AND task_id = $2 AND id = $3 AND deleted_at IS NULL
        `;
        params = [workspaceId, taskId, commentId, action === 'like'];
        break;
      case 'pin':
      case 'unpin':
        sql = `
          UPDATE channels.post_comments
             SET is_pinned = $4, updated_at = now()
           WHERE workspace_id = $1 AND task_id = $2 AND id = $3 AND deleted_at IS NULL
        `;
        params = [workspaceId, taskId, commentId, action === 'pin'];
        break;
      case 'edit':
        sql = `
          UPDATE channels.post_comments
             SET body_text = $4, updated_at = now()
           WHERE workspace_id = $1 AND task_id = $2 AND id = $3 AND deleted_at IS NULL
        `;
        params = [workspaceId, taskId, commentId, editedBody ?? ''];
        break;
    }
    await client.query(sql, params);
    return this.getStoredCommentById(workspaceId, taskId, commentId, client);
  }

  async getStoredCommentById(
    workspaceId: string, taskId: string, commentId: string, client: PoolClient,
  ): Promise<StoredPostComment | null> {
    const { rows: [r] } = await client.query<{
      id: string;
      task_id: string;
      provider: EngagementProvider;
      parent_comment_id: string | null;
      parent_external_id: string | null;
      external_comment_id: string;
      author_handle: string | null;
      author_display_name: string | null;
      author_avatar_url: string | null;
      body_text: string;
      like_count: number;
      reply_count: number;
      is_hidden: boolean;
      is_pinned: boolean;
      is_liked_by_account: boolean;
      is_own_comment: boolean;
      private_replied_at: Date | null;
      platform_extra: Record<string, unknown>;
      commented_at: Date;
    }>(`
      SELECT c.id, c.task_id, c.provider, p.id AS parent_comment_id, c.parent_external_id,
             c.external_comment_id, c.author_handle, c.author_display_name, c.author_avatar_url,
             c.body_text, c.like_count, c.reply_count, c.is_hidden, c.is_pinned,
             c.is_liked_by_account, c.is_own_comment, c.private_replied_at, c.platform_extra, c.commented_at
        FROM channels.post_comments AS c
        LEFT JOIN channels.post_comments AS p
          ON p.workspace_id = c.workspace_id AND p.task_id = c.task_id
         AND p.external_comment_id = c.parent_external_id
       WHERE c.workspace_id = $1 AND c.task_id = $2 AND c.id = $3 AND c.deleted_at IS NULL
    `, [workspaceId, taskId, commentId]);
    if (!r) return null;
    return {
      id: r.id,
      taskId: r.task_id,
      provider: r.provider,
      parentCommentId: r.parent_comment_id,
      parentExternalId: r.parent_external_id,
      externalCommentId: r.external_comment_id,
      authorHandle: r.author_handle,
      authorDisplayName: r.author_display_name,
      authorAvatarUrl: r.author_avatar_url,
      bodyText: r.body_text,
      likeCount: r.like_count,
      replyCount: r.reply_count,
      isHidden: r.is_hidden,
      isPinned: r.is_pinned,
      isLikedByAccount: r.is_liked_by_account,
      isOwnComment: r.is_own_comment,
      privateRepliedAt: r.private_replied_at ? r.private_replied_at.toISOString() : null,
      platformExtra: r.platform_extra ?? {},
      commentedAt: r.commented_at.toISOString(),
    };
  }

  async softDeleteCommentLocal(workspaceId: string, taskId: string, commentId: string, client: PoolClient): Promise<boolean> {
    const { rows: [deleted] } = await client.query<{ parent_external_id: string | null }>(`
      UPDATE channels.post_comments
         SET deleted_at = now(), updated_at = now()
       WHERE workspace_id = $1 AND task_id = $2 AND id = $3 AND deleted_at IS NULL
      RETURNING parent_external_id
    `, [workspaceId, taskId, commentId]);
    if (!deleted) return false;
    if (deleted.parent_external_id) {
      await client.query(`
        UPDATE channels.post_comments
           SET reply_count = GREATEST(0, reply_count - 1), updated_at = now()
         WHERE workspace_id = $1 AND task_id = $2 AND external_comment_id = $3
      `, [workspaceId, taskId, deleted.parent_external_id]);
    }
    await client.query(`
      UPDATE channels.post_metrics_current
         SET comments_count = GREATEST(0, COALESCE(comments_count, 0) - 1), updated_at = now()
       WHERE workspace_id = $1 AND task_id = $2
    `, [workspaceId, taskId]);
    return true;
  }

  async updatePostCommentsEnabledLocal(workspaceId: string, taskId: string, enabled: boolean, client: PoolClient): Promise<boolean> {
    // A moderator may change the setting before the first metrics pull. Don't stamp old counters as fresh.
    const { rowCount } = await client.query(`
      INSERT INTO channels.post_metrics_current (workspace_id, task_id, provider, platform_metrics, metrics_as_of, source)
      SELECT workspace_id, id, provider, jsonb_build_object('commentsEnabled', $3::boolean),
             created_at, 'platform_api'
        FROM channels.publish_tasks
       WHERE workspace_id = $1 AND id = $2 AND provider = 'instagram' AND status = 'succeeded'
         AND deleted_at IS NULL AND delete_state IS DISTINCT FROM 'deleting'
      ON CONFLICT (workspace_id, task_id) DO UPDATE SET
        platform_metrics = channels.post_metrics_current.platform_metrics || EXCLUDED.platform_metrics, updated_at = now()
    `, [workspaceId, taskId, enabled]);
    return rowCount === 1;
  }

  async getAccountDisplayName(workspaceId: string, accountId: string, client: PoolClient): Promise<string | null> {
    const { rows: [row] } = await client.query<{ display_name: string }>(`
      SELECT display_name FROM channels.channel_accounts
       WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, accountId]);
    return row?.display_name ?? null;
  }

  async listTikTokAccountsNeedingCapabilityCheck(limit = 2, deferred: string[] = []) {
    if (!this.database.configured) return [];
    const { rows } = await this.database.query<BindingTarget & { workspace_id: string }>(`
      SELECT account.workspace_id, account.id, account.provider, account.status, account.resource_version,
             account.account_fingerprint, account.fingerprint_key_version, account.authorization_id,
             auth.resource_version AS authorization_version, mapping.profile_id, mapping.upstream_profile_username AS username
        FROM channels.channel_accounts AS account
        JOIN channels.workspace_bindings AS binding ON binding.workspace_id = account.workspace_id
        ${SYNC_CANDIDATE_JOINS}
       WHERE account.provider = 'tiktok' AND account.execution_adapter = 'upload_post'
         AND ${ACTIVE_SYNC_ACCOUNT} AND NOT (account.id = ANY($2::uuid[]))
         AND (account.capabilities_checked_at IS NULL OR account.capabilities_checked_at < now() - interval '24 hours')
       ORDER BY account.capabilities_checked_at ASC NULLS FIRST, account.id
       LIMIT $1
    `, [limit, deferred]);
    return rows;
  }

  private async ensureSingleSyncStateInTx(client: PoolClient, workspaceId: string, taskId: string): Promise<void> {
    const hasV28 = await this.database.hasMigration(28, client);
    const deletedCol = hasV28 ? ', task.deleted_at' : '';
    const { rows: [row] } = await client.query<{
      provider: EngagementProvider;
      channel_account_id: string;
      upstream_request_id: string;
      result_reference_ciphertext: string | null;
      published_at: Date;
      deleted_at?: Date | null;
    }>(`
      SELECT task.provider, task.channel_account_id, attempt.upstream_request_id,
             task.result_reference_ciphertext, attempt.updated_at AS published_at${deletedCol}
        FROM channels.publish_tasks AS task
        JOIN channels.publish_attempts AS attempt
          ON attempt.workspace_id = task.workspace_id AND attempt.task_id = task.id
         AND attempt.status = 'succeeded' AND attempt.upstream_request_id IS NOT NULL
       WHERE task.workspace_id = $1 AND task.id = $2
         AND task.status = 'succeeded' AND task.execution_adapter = 'upload_post'
         AND task.provider IN ('facebook', 'instagram', 'tiktok', 'x')
         AND NOT EXISTS (
           SELECT 1 FROM channels.post_sync_state AS s
            WHERE s.workspace_id = task.workspace_id AND s.task_id = task.id
         )
       ORDER BY attempt.updated_at DESC
       LIMIT 1
    `, [workspaceId, taskId]);
    if (!row) return;
    const upstreamPostId = this.extractStoredPostId(
      workspaceId, row.provider, row.result_reference_ciphertext, row.upstream_request_id,
    );
    const nextSyncAt = row.deleted_at ? null : new Date();
    await client.query(`
      INSERT INTO channels.post_sync_state (
        workspace_id, task_id, provider, channel_account_id,
        upstream_request_id, upstream_post_id, published_at, metrics_next_sync_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (workspace_id, task_id) DO NOTHING
    `, [workspaceId, taskId, row.provider, row.channel_account_id, row.upstream_request_id, upstreamPostId, row.published_at, nextSyncAt]);
  }

  private mapSyncTarget(row: RawSyncTargetRow): SyncTarget {
    const publication = readPublicationIdentity(row.workspace_id, row.provider, row, this.crypto);
    const reference = this.readPublishedReference(row.workspace_id, row.provider, row.result_reference_ciphertext);
    const publishedPostId = nativePlatformPostId(row.provider, reference === row.upstream_request_id ? null : reference);
    const temporaryPostId = temporaryTikTokId(row.provider, reference)
      && (!row.upstream_post_id || row.upstream_post_id === reference) ? reference : null;
    return {
      workspaceId: row.workspace_id,
      taskId: row.task_id,
      provider: row.provider,
      channelAccountId: row.channel_account_id,
      upstreamProfileUsername: row.upstream_profile_username,
      contentType: row.content_type,
      facebookPageId: publication.conflict ? null : publication.facebookPageId,
      upstreamRequestId: row.upstream_request_id,
      upstreamPostId: (!row.upstream_post_id || row.upstream_post_id === publishedPostId)
        && matchesPublicationPostId(publication, publishedPostId) ? publishedPostId : null,
      publishedPostId,
      publication,
      canConfirmPostId: !row.result_reference_ciphertext || reference === row.upstream_request_id || temporaryPostId !== null,
      temporaryPostId,
      syncStatePostId: temporaryPostId ? null : row.upstream_post_id,
      bindingRevision: row.binding_revision,
      observedAt: row.observed_at,
      publishedAt: row.published_at,
      metricsCooldownUntil: row.metrics_cooldown_until,
      lastSyncedCommentCount: row.last_synced_comment_count,
      metricsCommentCount: nullableBigIntNumber(row.metrics_comment_count),
      commentsCursor: row.comments_cursor,
      xSinceReplyId: row.x_since_reply_id,
      xPendingNewestId: row.x_pending_newest_id,
      fbInsightsJson: row.fb_insights_json,
      fbInsightsCachedAt: row.fb_insights_cached_at,
      xEngagementsJson: row.x_engagements_json,
      xEngagementsCachedAt: row.x_engagements_cached_at,
      consecutiveFailures: row.consecutive_failures,
      accountCapabilities: parseCapabilities(row.upstream_capabilities),
      accountStatus: row.account_status,
      leaseToken: row.lease_token,
      isDeleted: row.is_deleted === true,
      awaitingDeletionCheck: row.awaiting_deletion_check === true,
    };
  }

  private extractStoredPostId(
    workspaceId: string,
    provider: EngagementProvider,
    ciphertext: string | null,
    upstreamRequestId: string,
  ): string | null {
    const value = this.readPublishedReference(workspaceId, provider, ciphertext);
    return value && value !== upstreamRequestId && !temporaryTikTokId(provider, value) ? value : null;
  }

  private readPublishedReference(workspaceId: string, provider: string, ciphertext: string | null): string | null {
    if (!ciphertext) return null;
    try {
      const keyring = this.crypto.requireKeyring();
      const plain = decryptPii(keyring, workspaceId, ciphertext, PUBLISH_RESULT_PURPOSE);
      const prefix = `${provider}:`;
      return plain.startsWith(prefix) ? plain.slice(prefix.length).trim() || null : null;
    } catch {
      return null;
    }
  }

}

async function recordWebhookReceiptInTx(
  client: PoolClient,
  workspaceId: string,
  eventId: string,
  eventKind: string,
  status: 'projected' | 'ignored',
): Promise<boolean> {
  const { rows } = await client.query<{ ok: number }>(`
    INSERT INTO channels.webhook_receipts (workspace_id, source, event_id, event_kind, status, processed_at)
    VALUES ($1, 'upload_post', $2, $3, $4, now())
    ON CONFLICT (workspace_id, source, event_id) DO NOTHING
    RETURNING 1 AS ok
  `, [workspaceId, eventId, eventKind, status]);
  return rows.length === 1;
}

function parseCapabilities(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function nullableBigIntNumber(raw: string | null): number | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  try {
    const big = BigInt(trimmed);
    return big > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(big);
  } catch {
    return null;
  }
}
