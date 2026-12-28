import { ContentEvidenceService } from '../../content-evidence/content-evidence.service.js';
import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { ChannelDatabase } from '../persistence/channel-database.js';
import type { BatchContentType, NormalizedPublishBatch, PlatformOptions, PublishTargetMedia } from './publish-batch-policy.js';
import { publishBatchError } from './publish-batch-errors.js';
import { publishAccountDailyQuotaScope, X_PUBLISH_DAILY_QUOTA_SCOPE } from './publish-quota.js';
import { publicPublishResult, STALE_DELETE_SQL, summarizePublishResults, type PublishResultRow } from './publish-result-view.js';

const batchOperation = 'content.publish.batch.create';

interface BatchRow {
  id: string;
  actor_id: string;
  request_hash: string;
  status: string;
  resource_version: string;
  created_at: Date;
  updated_at: Date;
}

interface BatchSnapshot extends BatchRow {
  tasks: PublishResultRow[];
}

export interface BatchAccount {
  id: string;
  provider: string;
  status: string;
  health_status: string;
  risk_status: string;
  unbound_at: Date | null;
  unbind_requested_at: Date | null;
  execution_adapter: string | null;
  capability_version: string | null;
  authorization_id: string | null;
  authorization_status: string | null;
  upstream_profile_username: string | null;
  destination_ref_ciphertext: string | null;
  platform_enabled: boolean;
}

export interface BatchAsset extends PublishTargetMedia {
  id: string;
  objectId: string;
  sha256Hex: string;
}

export interface FrozenPublishTarget {
  accountId: string;
  provider: string;
  executionAdapter: string;
  constraintVersion: string;
  text: string;
  contentType: BatchContentType;
  assets: readonly BatchAsset[];
  options: PlatformOptions;
  destination: Readonly<{
    authorizationId: string;
    upstreamProfileUsername: string;
    destinationRefCiphertext: string;
  }>;
}

type AcceptedBatch = Readonly<{
  actorId: string;
  evidenceDraftId?: string;
  keyHash: string;
  requestHash: string;
  intent: NormalizedPublishBatch;
  targets: readonly FrozenPublishTarget[];
}>;

interface QuerySource {
  query<Row extends QueryResultRow>(sql: string, params: unknown[]): Promise<QueryResult<Row>>;
}

@Injectable()
export class PublishBatchRepository {
  constructor(private readonly evidence: ContentEvidenceService, private readonly database: ChannelDatabase) {}

  async findByKey(workspaceId: string, keyHash: string, client?: PoolClient) {
    if (!client && !this.database.configured) return undefined;
    const row = await this.snapshot(client, workspaceId, 'idempotency_key', keyHash);
    return row ? { requestHash: row.request_hash, batch: this.publicBatch(row) } : undefined;
  }

  async get(workspaceId: string, id: string) {
    if (!this.database.configured) return undefined;
    const row = await this.snapshot(undefined, workspaceId, 'id', id);
    return row ? this.publicBatch(row) : undefined;
  }

  async loadAccounts(client: PoolClient, workspaceId: string, ids: readonly string[]): Promise<readonly BatchAccount[]> {
    const { rows } = await client.query<BatchAccount>(`
      SELECT account.id, account.provider, account.status, account.health_status, account.risk_status,
             account.unbound_at, account.unbind_requested_at, account.execution_adapter, account.capability_version,
             account.authorization_id, authz.status AS authorization_status,
             coalesce(flag.enabled, false) AS platform_enabled,
             upstream.upstream_profile_username,
             coalesce(destination.destination_ref_ciphertext, account_ref.upstream_account_ref_ciphertext)
               AS destination_ref_ciphertext
        FROM channels.channel_accounts AS account
        LEFT JOIN channels.platform_flags AS flag
          ON flag.workspace_id = account.workspace_id AND flag.provider = account.provider
        LEFT JOIN channels.platform_authorizations AS authz
          ON authz.workspace_id = account.workspace_id AND authz.id = account.authorization_id
        LEFT JOIN channels.platform_authorization_upstream_mappings AS upstream
          ON upstream.workspace_id = account.workspace_id AND upstream.authorization_id = account.authorization_id
         AND upstream.adapter = account.execution_adapter AND upstream.deleted_at IS NULL
        LEFT JOIN channels.platform_account_destination_mappings AS destination
          ON destination.workspace_id = account.workspace_id AND destination.channel_account_id = account.id
         AND destination.authorization_id = account.authorization_id AND destination.deleted_at IS NULL
        LEFT JOIN channels.platform_account_upstream_mappings AS account_ref
          ON account_ref.workspace_id = account.workspace_id AND account_ref.channel_account_id = account.id
         AND account_ref.adapter = account.execution_adapter AND account_ref.deleted_at IS NULL
       WHERE account.workspace_id = $1 AND account.id = ANY($2::uuid[])
       ORDER BY array_position($2::uuid[], account.id)
       FOR SHARE OF account
    `, [workspaceId, ids]);
    return rows;
  }

  async loadAssets(client: PoolClient, workspaceId: string, ids: readonly string[]): Promise<readonly BatchAsset[]> {
    if (!ids.length) return [];
    const { rows } = await client.query<{
      id: string; object_id: string; kind: 'image' | 'video'; actual_mime_type: string;
      actual_size: string; actual_sha256: string; width: number | null; height: number | null;
      duration_ms: string | null;
    }>(`
      SELECT id, object_id, kind, actual_mime_type, actual_size, actual_sha256, width, height, duration_ms
        FROM channels.publish_assets
       WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND status = 'verified' AND NOT cleanup_required
         AND actual_mime_type = declared_mime_type AND actual_size = declared_size AND actual_sha256 = sha256
         AND (kind = 'video' OR (width IS NOT NULL AND height IS NOT NULL))
       ORDER BY array_position($2::uuid[], id)
       FOR SHARE
    `, [workspaceId, ids]);
    return rows.map((asset) => ({
      id: asset.id,
      objectId: asset.object_id,
      kind: asset.kind,
      mimeType: asset.actual_mime_type,
      byteLength: Number(asset.actual_size),
      sha256Hex: asset.actual_sha256,
      width: asset.width,
      height: asset.height,
      durationMs: asset.duration_ms === null ? null : Number(asset.duration_ms),
    }));
  }

  /**
   * 复用既有 v25 `channels.upstream_quota_usage` 核验并原子扣减已配置/已熔断的发布日配额。
   * 仅当当日已存在运营按真实套餐登记的限额行或上游触发的熔断行时生效，绝不发明默认数额；
   * 随外层渠道库事务提交或回滚，按字典序行锁（FOR UPDATE）防止并发超额与死锁。
   */
  async reservePublishQuotas(client: PoolClient, targets: readonly FrozenPublishTarget[]): Promise<void> {
    if (!targets.length) return;
    if (!await this.database.hasMigration(25, client)) return;

    const demands = new Map<string, number>();
    for (const target of targets) {
      const accountScope = publishAccountDailyQuotaScope(target.provider, target.accountId);
      demands.set(accountScope, (demands.get(accountScope) ?? 0) + 1);
      if (target.provider === 'x') {
        demands.set(X_PUBLISH_DAILY_QUOTA_SCOPE, (demands.get(X_PUBLISH_DAILY_QUOTA_SCOPE) ?? 0) + 1);
      }
    }
    const scopes = [...demands.keys()].sort();
    const { rows } = await client.query<{
      scope_key: string;
      used_units: string;
      soft_limit: string;
      paused_until: Date | null;
      current_at: Date;
    }>(`
      SELECT scope_key, used_units::text, soft_limit::text, paused_until, now() AS current_at
        FROM channels.upstream_quota_usage
       WHERE utc_date = (now() AT TIME ZONE 'UTC')::date
         AND scope_key = ANY($1::text[])
       ORDER BY scope_key
       FOR UPDATE
    `, [scopes]);
    if (!rows.length) return;

    for (const row of rows) {
      const units = demands.get(row.scope_key) ?? 0;
      if (units <= 0) continue;
      if (row.paused_until && row.paused_until.getTime() > row.current_at.getTime()) {
        throw publishBatchError(429, 'UPSTREAM_RATE_LIMITED', '当前平台今日发布额度已触发保护熔断，请明日再试');
      }
      const usedUnits = Number(row.used_units);
      const softLimit = Number(row.soft_limit);
      if (!Number.isFinite(usedUnits) || !Number.isFinite(softLimit) || usedUnits + units > softLimit) {
        throw publishBatchError(429, 'UPSTREAM_RATE_LIMITED', '当前平台今日发布配额已达上限，请明日再试');
      }
    }

    for (const row of rows) {
      const units = demands.get(row.scope_key) ?? 0;
      if (units <= 0) continue;
      const updated = await client.query(`
        UPDATE channels.upstream_quota_usage
           SET used_units = used_units + $2, updated_at = now()
         WHERE utc_date = (now() AT TIME ZONE 'UTC')::date
           AND scope_key = $1
           AND (paused_until IS NULL OR paused_until <= now())
           AND used_units + $2 <= soft_limit
        RETURNING used_units::text
      `, [row.scope_key, units]);
      if (updated.rowCount !== 1) {
        throw publishBatchError(429, 'UPSTREAM_RATE_LIMITED', '当前平台今日发布配额已达上限，请明日再试');
      }
    }
  }

  async save(client: PoolClient, workspaceId: string, input: AcceptedBatch) {
    const batchId = randomUUID();
    const content = { ...input.intent.content, ...(input.intent.platformAssetIds
      ? { platformAssetIds: input.intent.platformAssetIds } : {}) };
    await client.query(`
      INSERT INTO channels.publish_batches (workspace_id, id, actor_id, idempotency_key, request_hash, content, platform_options)
      VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
    `, [workspaceId, batchId, input.actorId, input.keyHash, input.requestHash, JSON.stringify(content),
      JSON.stringify(input.intent.platformOptions)]);

    const targets = input.targets.map((target, index) => ({
      id: randomUUID(),
      account_id: target.accountId,
      provider: target.provider,
      adapter: target.executionAdapter,
      version: target.constraintVersion,
      text: target.text,
      content_type: target.contentType,
      options: target.options,
      position: index + 1,
      destination: target.destination,
      task_key: batchId + ':' + (index + 1),
    }));
    // The channel transaction may commit before the main transaction. Persist
    // the requirement with the task so a missing binding never becomes a legacy post.
    for (const [index, target] of input.targets.entries()) {
      const task = targets[index]!;
      const bound = await this.evidence.bind({ workspaceId, userId: input.actorId }, {
        purpose: 'social', id: task.id, text: target.text,
        target: [target.accountId, target.provider, target.destination, target.options],
        attachments: target.assets.map(asset => [asset.objectId, asset.sha256Hex]),
      }, input.evidenceDraftId);
      if (bound) task.destination = Object.assign({}, target.destination, { evidenceRequired: true });
    }
    const tasks = await client.query(`
      INSERT INTO channels.publish_tasks (
        workspace_id, id, batch_id, channel_account_id, provider, execution_adapter, constraint_version,
        actor_id, idempotency_key, request_hash, content_type, title, body, platform_options, target_order, frozen_target
      )
      SELECT $1, target.id, $2, target.account_id, target.provider, target.adapter, target.version,
             $3, target.task_key, $4, target.content_type, '', target.text, target.options, target.position, target.destination
        FROM jsonb_to_recordset($5::jsonb) AS target(
          id uuid, account_id uuid, provider text, adapter text, version text, text text,
          content_type text, options jsonb, position smallint, destination jsonb, task_key text
        )
    `, [workspaceId, batchId, input.actorId, input.requestHash, JSON.stringify(targets)]);
    if (tasks.rowCount !== targets.length) throw new Error('CHANNEL_PUBLISH_BATCH_INSERT_INCOMPLETE');

    const assets = input.targets.flatMap((target, targetIndex) => target.assets.map((asset, index) => ({
      task_id: targets[targetIndex]!.id,
      asset_id: asset.id, object_id: asset.objectId, sha256: asset.sha256Hex,
      size: asset.byteLength, mime_type: asset.mimeType, role: asset.kind, position: index + 1,
    })));
    if (assets.length) {
      const links = await client.query(`
        INSERT INTO channels.publish_task_assets (
          workspace_id, task_id, asset_id, role, asset_order, frozen_object_id, frozen_sha256, frozen_size, frozen_mime_type
        )
        SELECT task.workspace_id, task.id, asset.asset_id, asset.role, asset.position,
               asset.object_id, asset.sha256, asset.size, asset.mime_type
          FROM channels.publish_tasks AS task
          JOIN jsonb_to_recordset($3::jsonb) AS asset(
            task_id uuid, asset_id uuid, object_id uuid, sha256 text, size bigint, mime_type text, role text, position smallint
          ) ON asset.task_id = task.id
         WHERE task.workspace_id = $1 AND task.batch_id = $2
      `, [workspaceId, batchId, JSON.stringify(assets)]);
      if (links.rowCount !== assets.length) throw new Error('CHANNEL_PUBLISH_BATCH_ASSETS_INCOMPLETE');
    }

    const frozen = await client.query(`
      UPDATE channels.publish_tasks SET assets_frozen = true WHERE workspace_id = $1 AND batch_id = $2
    `, [workspaceId, batchId]);
    if (frozen.rowCount !== targets.length) throw new Error('CHANNEL_PUBLISH_BATCH_FREEZE_INCOMPLETE');
    const attempts = await client.query(`
      INSERT INTO channels.publish_attempts (workspace_id, task_id, attempt_no, status)
      SELECT workspace_id, id, 1, 'queued' FROM channels.publish_tasks WHERE workspace_id = $1 AND batch_id = $2
    `, [workspaceId, batchId]);
    if (attempts.rowCount !== targets.length) throw new Error('CHANNEL_PUBLISH_BATCH_ATTEMPTS_INCOMPLETE');

    await client.query(`
      INSERT INTO channels.idempotency_records (
        workspace_id, operation, idempotency_key, request_hash, resource_type, resource_id, result_summary
      )
      VALUES ($1, $2, $3, $4, 'publish_batch', $5, jsonb_build_object('taskCount', $6::integer))
    `, [workspaceId, batchOperation, input.keyHash, input.requestHash, batchId, targets.length]);
    await client.query(`
      INSERT INTO channels.audit_log (workspace_id, actor_id, action, target_id, result_code)
      VALUES ($1, $2, 'publish_batch.created', $3, 'OK')
    `, [workspaceId, input.actorId, batchId]);
    const accepted = await this.snapshot(client, workspaceId, 'id', batchId);
    if (!accepted) throw new Error('CHANNEL_PUBLISH_BATCH_INSERT_INCOMPLETE');
    return this.publicBatch(accepted);
  }

  private async snapshot(client: PoolClient | undefined, workspaceId: string, by: 'id' | 'idempotency_key', value: string) {
    const query: QuerySource = client ?? this.database;
    const hasV28 = await this.database.hasMigration(28, client);
    const v28Cols = hasV28
      ? `, delete_state, deleted_at, deleted_by, delete_error_code, cancelled_at, cancelled_by,
          ${STALE_DELETE_SQL} AS delete_interrupted`
      : '';
    const { rows: [row] } = await query.query<BatchSnapshot>(`
      SELECT batch.id, batch.actor_id, batch.request_hash, batch.status, batch.resource_version, batch.created_at, batch.updated_at,
             coalesce((
               SELECT jsonb_agg(to_jsonb(target) ORDER BY target.target_order NULLS LAST, target.created_at, target.id)
                 FROM (
                   SELECT id, actor_id, channel_account_id, provider, content_type, status, progress_stage, error_code,
                          resource_version::text, result_public_url, platform_options, target_order, created_at${v28Cols}
                     FROM channels.publish_tasks AS task
                    WHERE workspace_id = batch.workspace_id AND batch_id = batch.id
                 ) AS target
             ), '[]'::jsonb) AS tasks
        FROM channels.publish_batches AS batch
       WHERE batch.workspace_id = $1 AND batch.${by} = $2
    `, [workspaceId, value]);
    return row;
  }

  private publicBatch(row: BatchSnapshot) {
    return {
      batchId: row.id,
      actorId: row.actor_id,
      actorName: null as string | null,
      status: row.status,
      resourceVersion: Number(row.resource_version),
      summary: summarizePublishResults(row.tasks),
      tasks: row.tasks.map(publicPublishResult),
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }
}
