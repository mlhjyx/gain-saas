import { Injectable } from '@nestjs/common';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { ChannelDatabase } from '../persistence/channel-database.js';
import { refreshPublishBatch } from './publish-batch-status.js';
import type { PublishExecutionRoute } from './publish-execution.types.js';
import { publicPublishResult, publicResultUrl, type PublishResultRow } from './publish-result-view.js';

interface TaskDetailRow extends PublishResultRow {
  batch_id: string;
  body: string;
  asset_ids: string[];
  created_at: Date;
  updated_at: Date;
}

interface ReconciliationRow {
  id: string;
  upstream_request_id: string;
  provider: string;
  execution_adapter: string;
  constraint_version: string;
  frozen_target: unknown;
}

export interface ReconciliationTarget extends PublishExecutionRoute {
  attemptId: string;
  requestId: string;
  frozenTarget: unknown;
}

interface ReadQuery {
  query<Row extends QueryResultRow>(sql: string, params: unknown[]): Promise<QueryResult<Row>>;
}

export interface PublishTaskFilters {
  batchId: string | null;
  cursor: string | null;
  limit: number;
}

const baseDetailProjection = `
  task.id, task.batch_id, task.channel_account_id, task.provider, task.content_type,
  task.status, task.progress_stage, task.error_code, task.resource_version, task.result_public_url,
  task.body, task.created_at, task.updated_at,
  ARRAY(SELECT asset_id FROM channels.publish_task_assets AS binding
         WHERE binding.workspace_id = task.workspace_id AND binding.task_id = task.id
         ORDER BY binding.asset_order, binding.role, binding.asset_id) AS asset_ids
`;

const engagementDetailProjection = `
  task.id, task.batch_id, task.channel_account_id, task.provider, task.content_type,
  task.status, task.progress_stage, task.error_code, task.resource_version, task.result_public_url,
  task.body, task.created_at, task.updated_at,
  metrics.views_count::text AS metrics_views_count,
  metrics.reach_count::text AS metrics_reach_count,
  metrics.likes_count::text AS metrics_likes_count,
  metrics.comments_count::text AS metrics_comments_count,
  metrics.shares_count::text AS metrics_shares_count,
  metrics.saves_count::text AS metrics_saves_count,
  metrics.from_snapshot AS metrics_from_snapshot,
  metrics.metrics_as_of AS metrics_as_of,
  sync_state.last_sync_status AS metrics_sync_status,
  ARRAY(SELECT asset_id FROM channels.publish_task_assets AS binding
         WHERE binding.workspace_id = task.workspace_id AND binding.task_id = task.id
         ORDER BY binding.asset_order, binding.role, binding.asset_id) AS asset_ids
`;

const detailJoins = `
  LEFT JOIN channels.post_metrics_current AS metrics
    ON metrics.workspace_id = task.workspace_id AND metrics.task_id = task.id
  LEFT JOIN channels.post_sync_state AS sync_state
    ON sync_state.workspace_id = task.workspace_id AND sync_state.task_id = task.id
`;

@Injectable()
export class PublishResultRepository {
  constructor(private readonly database: ChannelDatabase) {}

  async list(workspaceId: string, filters: PublishTaskFilters) {
    if (!this.database.configured) return { items: [], nextCursor: null };
    const { batchId, cursor, limit } = filters;
    const hasEngagement = await this.database.hasMigration(25);
    const projection = hasEngagement ? engagementDetailProjection : baseDetailProjection;
    const joins = hasEngagement ? detailJoins : '';
    const { rows } = await this.database.query<TaskDetailRow>(`
      SELECT ` + projection + ` FROM channels.publish_tasks AS task` + joins + `
       WHERE task.workspace_id = $1 AND ($2::uuid IS NULL OR task.batch_id = $2)
         AND ($3::uuid IS NULL OR (task.created_at, task.id) < (
           SELECT anchor.created_at, anchor.id FROM channels.publish_tasks AS anchor
            WHERE anchor.workspace_id = $1 AND anchor.id = $3 AND ($2::uuid IS NULL OR anchor.batch_id = $2)
         ))
       ORDER BY task.created_at DESC, task.id DESC
       LIMIT $4
    `, [workspaceId, batchId, cursor, limit + 1]);
    const items = rows.slice(0, limit).map(publicDetail);
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.taskId : null };
  }

  async get(workspaceId: string, taskId: string, client?: PoolClient) {
    if (!client && !this.database.configured) return undefined;
    const query: ReadQuery = client ?? this.database;
    const hasEngagement = await this.database.hasMigration(25);
    const projection = hasEngagement ? engagementDetailProjection : baseDetailProjection;
    const joins = hasEngagement ? detailJoins : '';
    const { rows: [row] } = await query.query<TaskDetailRow>(`
      SELECT ` + projection + ` FROM channels.publish_tasks AS task` + joins + `
       WHERE task.workspace_id = $1 AND task.id = $2
    `, [workspaceId, taskId]);
    return row ? publicDetail(row) : undefined;
  }

  async original(client: PoolClient, workspaceId: string, taskId: string): Promise<ReconciliationTarget | undefined> {
    const { rows: [row] } = await client.query<ReconciliationRow>(`
      SELECT attempt.id, attempt.upstream_request_id, task.provider, task.execution_adapter,
             task.constraint_version, task.frozen_target
        FROM channels.publish_tasks AS task JOIN channels.publish_attempts AS attempt
          ON attempt.workspace_id = task.workspace_id AND attempt.task_id = task.id
       WHERE task.workspace_id = $1 AND task.id = $2 AND task.status = 'result_unknown'
         AND task.assets_frozen AND task.frozen_target IS NOT NULL
         AND attempt.status = 'result_unknown' AND attempt.submission_started_at IS NOT NULL
         AND attempt.upstream_request_id = attempt.id::text
    `, [workspaceId, taskId]);
    return row ? {
      attemptId: row.id,
      requestId: row.upstream_request_id,
      provider: row.provider,
      executionAdapter: row.execution_adapter,
      capabilityVersion: row.constraint_version,
      frozenTarget: row.frozen_target,
    } : undefined;
  }

  async promote(
    client: PoolClient, workspaceId: string, taskId: string, actorId: string, original: ReconciliationTarget,
    referenceCiphertext: string, publicUrl: string | null = null,
  ): Promise<void> {
    const { rows: [task] } = await client.query<{ batch_id: string }>(`
      SELECT batch_id FROM channels.publish_tasks
       WHERE workspace_id = $1 AND id = $2 AND status = 'result_unknown'
         AND provider = $3 AND execution_adapter = $4 AND constraint_version = $5
       FOR UPDATE
    `, [workspaceId, taskId, original.provider, original.executionAdapter, original.capabilityVersion]);
    if (!task) return;

    const updated = await client.query(`
      UPDATE channels.publish_attempts
         SET status = 'succeeded', error_code = NULL, updated_at = clock_timestamp()
       WHERE workspace_id = $1 AND task_id = $2 AND id = $3
         AND upstream_request_id = $4 AND submission_started_at IS NOT NULL AND status = 'result_unknown'
    `, [workspaceId, taskId, original.attemptId, original.requestId]);
    if (updated.rowCount !== 1) return;

    const resultUrl = publicResultUrl(original.provider, publicUrl);
    await client.query(`
      UPDATE channels.publish_tasks
         SET status = 'succeeded', progress_stage = 'succeeded', error_code = NULL,
             result_reference_ciphertext = $3, result_public_url = $4,
             resource_version = resource_version + 1, updated_at = clock_timestamp()
       WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, taskId, referenceCiphertext, resultUrl]);
    await refreshPublishBatch(client, workspaceId, task.batch_id);
    await client.query(`
      INSERT INTO channels.audit_log (workspace_id, actor_id, action, target_id, result_code)
      VALUES ($1, $2, 'publish_task.reconciled', $3, 'OK')
    `, [workspaceId, actorId, taskId]);
  }
}

function publicDetail(row: TaskDetailRow) {
  return {
    ...publicPublishResult(row),
    batchId: row.batch_id,
    text: row.body,
    assetIds: row.asset_ids,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
