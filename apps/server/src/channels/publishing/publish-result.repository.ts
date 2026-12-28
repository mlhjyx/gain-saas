import { Injectable } from '@nestjs/common';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { decryptPii } from '../../shared/pii-crypto.js';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { presencePostId, readPublicationIdentity } from '../engagement/post-presence.js';
import { ChannelDatabase } from '../persistence/channel-database.js';
import { publishBatchError, publishBatchNotFound } from './publish-batch-errors.js';
import { refreshPublishBatch } from './publish-batch-status.js';
import { isRecord } from './upload-post-publish-client.js';
import type { PublishExecutionRoute } from './publish-execution.types.js';
import {
  isUnknownDeleteResult, publicPublishResult, publicResultUrl, STALE_DELETE_SQL,
  type PublishDeleteState, type PublishResultRow, type PublishTaskStatus,
} from './publish-result-view.js';

const PUBLISH_RESULT_PURPOSE = 'channels:publishing:result';
const WITHDRAWABLE_STATUSES: readonly PublishTaskStatus[] = ['queued', 'preparing', 'uploading'];
const ATTENTION_STATUS = "task.status IN ('failed', 'action_required', 'result_unknown')";
const PROGRESS_STATUS = "task.status IN ('queued', 'preparing', 'uploading', 'submitting')";
const EMPTY_HISTORY = { items: [], nextCursor: null, counts: { all: 0, attention: 0, progress: 0, finished: 0 } };

interface TaskDetailRow extends PublishResultRow {
  batch_id: string;
  batch_task_count: number;
  batch_status: null | string;
  batch_version: null | string;
  body: string;
  asset_ids: string[];
  created_at: Date;
  updated_at: Date;
}

type TaskListRow = {
  total_count: string;
  attention_count: string;
  progress_count: string;
  finished_count: string;
  next_cursor: string | null;
} & ({ id: null } | (TaskDetailRow & { matches_filter?: boolean }));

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

export interface DeleteTarget {
  readonly taskId: string;
  readonly provider: 'facebook' | 'x';
  readonly profileUsername: string;
  readonly upstreamPostId: string;
  readonly deletingVersion: number;
  readonly bindingRevision: string;
}

interface PostDeletionRow {
  delete_error_code: string | null;
  id: string;
  actor_id: string;
  provider: string;
  status: PublishTaskStatus;
  delete_state: PublishDeleteState | null;
  delete_interrupted: boolean;
  updated_at: Date;
  frozen_target: unknown;
  result_public_url: string | null;
  result_reference_ciphertext: string | null;
  upstream_post_id: string | null;
  upstream_request_id: string | null;
  sync_request_id: string | null;
  mapped_profile: string | null;
  destination_ref_ciphertext: string | null;
  binding_revision: string;
}

interface ReadQuery {
  query<Row extends QueryResultRow>(sql: string, params: unknown[]): Promise<QueryResult<Row>>;
}

export type PublishHistoryStatusFilter =
  | PublishTaskStatus
  | 'attention'
  | 'deleted';

export interface PublishTaskFilters {
  batchId: string | null;
  actorId: string | null;
  provider: string | null;
  accountId: string | null;
  status: PublishHistoryStatusFilter | null;
  from: Date | null;
  to: Date | null;
  toExclusive?: boolean;
  cursor: string | null;
  limit: number;
  groupBy?: 'batch' | 'account';
  view?: 'all' | 'attention' | 'progress' | 'finished';
}

function buildProjection(hasEngagement: boolean, hasV28: boolean, batchTaskCount = `(
  SELECT count(*)::int FROM channels.publish_tasks AS sibling
   WHERE sibling.workspace_id = task.workspace_id AND sibling.batch_id = task.batch_id
     ${hasV28 ? 'AND (sibling.deleted_at IS NULL) = (task.deleted_at IS NULL)' : ''}
)`): string {
  const v28Cols = hasV28
    ? `, task.delete_state, task.deleted_at, task.deleted_by, task.delete_error_code, task.cancelled_at, task.cancelled_by,
         ${STALE_DELETE_SQL} AS delete_interrupted`
    : '';
  const metricsCols = hasEngagement
    ? `, metrics.views_count::text AS metrics_views_count,
         metrics.reach_count::text AS metrics_reach_count,
         metrics.likes_count::text AS metrics_likes_count,
         metrics.comments_count::text AS metrics_comments_count,
         metrics.shares_count::text AS metrics_shares_count,
         metrics.saves_count::text AS metrics_saves_count,
         metrics.from_snapshot AS metrics_from_snapshot,
         metrics.metrics_as_of AS metrics_as_of,
         sync_state.last_sync_status AS metrics_sync_status`
    : '';
  return `
    task.id, task.actor_id, task.batch_id, task.channel_account_id, task.provider, task.content_type,
    task.status, task.progress_stage, task.error_code, task.resource_version, task.result_public_url,
    task.platform_options, task.body, task.created_at, task.updated_at${v28Cols}${metricsCols},
    ${batchTaskCount} AS batch_task_count,
    batch.status AS batch_status, batch.resource_version AS batch_version,
    ARRAY(SELECT asset_id FROM channels.publish_task_assets AS binding
           WHERE binding.workspace_id = task.workspace_id AND binding.task_id = task.id
           ORDER BY binding.asset_order, binding.role, binding.asset_id) AS asset_ids
  `;
}

const detailJoins = `
  LEFT JOIN channels.post_metrics_current AS metrics
    ON metrics.workspace_id = task.workspace_id AND metrics.task_id = task.id
  LEFT JOIN channels.post_sync_state AS sync_state
    ON sync_state.workspace_id = task.workspace_id AND sync_state.task_id = task.id
`;

@Injectable()
export class PublishResultRepository {
  constructor(
    private readonly database: ChannelDatabase,
    private readonly crypto: PiiCryptoService,
  ) {}

  async list(workspaceId: string, filters: PublishTaskFilters) {
    if (!this.database.configured) return EMPTY_HISTORY;
    const { batchId, actorId, provider, accountId, status, from, to, cursor, limit, view = 'all' } = filters;
    const grouped = filters.groupBy === 'batch';
    const [hasEngagement, hasV28] = await Promise.all([
      this.database.hasMigration(25),
      this.database.hasMigration(28),
    ]);
    const projection = buildProjection(hasEngagement, hasV28, grouped ? 'unit.batch_task_count' : undefined);
    const joins = hasEngagement ? detailJoins : '';

    const conditions: string[] = ['task.workspace_id = $1'];
    const params: unknown[] = [workspaceId];
    const addParam = (val: unknown) => {
      params.push(val);
      return `$${params.length}`;
    };

    if (batchId) conditions.push(`task.batch_id = ${addParam(batchId)}::uuid`);
    if (actorId) conditions.push(`task.actor_id = ${addParam(actorId)}`);
    if (provider) conditions.push(`task.provider = ${addParam(provider)}`);
    if (accountId) conditions.push(`task.channel_account_id = ${addParam(accountId)}::uuid`);
    if (from) conditions.push(`task.created_at >= ${addParam(from)}::timestamptz`);
    if (to) conditions.push(`task.created_at ${filters.toExclusive ? '<' : '<='} ${addParam(to)}::timestamptz`);

    if (!hasV28 && status === 'deleted') return EMPTY_HISTORY;
    const visibility = hasV28
      ? `task.deleted_at IS ${status === 'deleted' ? 'NOT ' : ''}NULL`
      : 'true';
    conditions.push(visibility);

    if (status === 'attention') {
      // The legacy status filter includes active tasks. The attention view is narrower.
      conditions.push(`(${PROGRESS_STATUS} OR ${ATTENTION_STATUS})`);
    } else if (status && status !== 'deleted') {
      conditions.push(`task.status = ${addParam(status)}`);
    }

    const baseFilters = conditions.join(' AND ');
    // Deletion has its own lifecycle after a successful publish (available since v28).
    const attention = hasV28
      ? `(${ATTENTION_STATUS} OR task.delete_state = 'delete_failed' OR ${STALE_DELETE_SQL})` : ATTENTION_STATUS;
    const progress = hasV28 ? `(${PROGRESS_STATUS} OR task.delete_state = 'deleting')` : PROGRESS_STATUS;
    const unitView = `CASE
      WHEN ${grouped ? `bool_or(${attention})` : attention} THEN 'attention'
      WHEN ${grouped ? `bool_or(${progress})` : progress} THEN 'progress'
      ELSE 'finished'
    END`;
    // Filters nominate batches. Classification and target counts use the visible tasks in each nominated batch.
    const units = grouped ? `
      SELECT batch.id, batch.created_at, count(*)::int AS batch_task_count, ${unitView} AS view
        FROM (
          SELECT DISTINCT task.batch_id FROM channels.publish_tasks AS task WHERE ${baseFilters}
        ) AS matched
        JOIN channels.publish_batches AS batch ON batch.workspace_id = $1 AND batch.id = matched.batch_id
        JOIN channels.publish_tasks AS task ON task.workspace_id = batch.workspace_id AND task.batch_id = batch.id
       WHERE ${visibility}
       GROUP BY batch.id, batch.created_at
    ` : `
      SELECT task.id, task.created_at, ${unitView} AS view
        FROM channels.publish_tasks AS task WHERE ${baseFilters}
    `;

    const pageConditions: string[] = [];
    if (view !== 'all') pageConditions.push(`unit.view = ${addParam(view)}`);
    if (cursor) {
      const anchorTable = grouped ? 'publish_batches' : 'publish_tasks';
      pageConditions.push(`(unit.created_at, unit.id) < (
        SELECT anchor.created_at, anchor.id FROM channels.${anchorTable} AS anchor
         WHERE anchor.workspace_id = $1 AND anchor.id = ${addParam(cursor)}::uuid
      )`);
    }
    const pageFilter = pageConditions.length ? `WHERE ${pageConditions.join(' AND ')}` : '';
    const pageLimit = `${addParam(limit)}::int`;
    const unitTaskKey = grouped ? 'task.batch_id' : 'task.id';
    const matchesFilter = grouped ? `, (${baseFilters}) AS matches_filter` : '';

    // Keep counts and page on the same snapshot and return counts even when there are no page rows.
    const { rows } = await this.database.query<TaskListRow>(`
      WITH history_units AS ${grouped ? 'MATERIALIZED' : 'NOT MATERIALIZED'} (${units}),
      counts AS (
        SELECT count(*) AS total_count,
               count(*) FILTER (WHERE view = 'attention') AS attention_count,
               count(*) FILTER (WHERE view = 'progress') AS progress_count,
               count(*) FILTER (WHERE view = 'finished') AS finished_count
          FROM history_units
      ),
      page_candidates AS (
        SELECT unit.* FROM history_units AS unit ${pageFilter}
         ORDER BY unit.created_at DESC, unit.id DESC
         LIMIT (${pageLimit} + 1)
      ),
      page_units AS (
        SELECT * FROM page_candidates ORDER BY created_at DESC, id DESC LIMIT ${pageLimit}
      ),
      page_tasks AS (
        SELECT ${projection}, unit.created_at AS unit_created_at, unit.id AS unit_id${matchesFilter}
          FROM page_units AS unit
          JOIN channels.publish_tasks AS task ON task.workspace_id = $1 AND ${unitTaskKey} = unit.id
          LEFT JOIN channels.publish_batches AS batch
            ON batch.workspace_id = task.workspace_id AND batch.id = task.batch_id${joins}
         WHERE ${visibility}
      )
      SELECT page_tasks.*, counts.*,
             CASE WHEN (SELECT count(*) FROM page_candidates) > ${pageLimit}
               THEN (SELECT id FROM page_units ORDER BY created_at, id LIMIT 1)
             END AS next_cursor
        FROM counts LEFT JOIN page_tasks ON true
       ORDER BY unit_created_at DESC, unit_id DESC, page_tasks.created_at DESC, page_tasks.id DESC
    `, params);
    const [metadata] = rows;
    const items = rows.flatMap((row) => row.id === null ? [] : [{
      ...publicDetail(row),
      ...(row.matches_filter === undefined ? {} : { matchesFilter: row.matches_filter }),
    }]);
    return {
      items,
      nextCursor: metadata.next_cursor,
      counts: {
        all: Number(metadata.total_count),
        attention: Number(metadata.attention_count),
        progress: Number(metadata.progress_count),
        finished: Number(metadata.finished_count),
      },
    };
  }

  async get(workspaceId: string, taskId: string, client?: PoolClient) {
    if (!client && !this.database.configured) return undefined;
    const query: ReadQuery = client ?? this.database;
    const [hasEngagement, hasV28] = await Promise.all([
      this.database.hasMigration(25, client),
      this.database.hasMigration(28, client),
    ]);
    const projection = buildProjection(hasEngagement, hasV28);
    const joins = hasEngagement ? detailJoins : '';
    const { rows: [row] } = await query.query<TaskDetailRow>(`
      SELECT ${projection}
        FROM channels.publish_tasks AS task
        LEFT JOIN channels.publish_batches AS batch
          ON batch.workspace_id = task.workspace_id AND batch.id = task.batch_id${joins}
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
  ): Promise<boolean> {
    const { rows: [task] } = await client.query<{ batch_id: string }>(`
      SELECT batch_id FROM channels.publish_tasks
       WHERE workspace_id = $1 AND id = $2 AND status = 'result_unknown'
         AND provider = $3 AND execution_adapter = $4 AND constraint_version = $5
       FOR UPDATE
    `, [workspaceId, taskId, original.provider, original.executionAdapter, original.capabilityVersion]);
    if (!task) return false;

    const updated = await client.query(`
      UPDATE channels.publish_attempts
         SET status = 'succeeded', error_code = NULL, updated_at = clock_timestamp()
       WHERE workspace_id = $1 AND task_id = $2 AND id = $3
         AND upstream_request_id = $4 AND submission_started_at IS NOT NULL AND status = 'result_unknown'
    `, [workspaceId, taskId, original.attemptId, original.requestId]);
    if (updated.rowCount !== 1) return false;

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
    return true;
  }

  /**
   * R4：撤回尚未越过 submission_started_at 的任务。
   * 锁顺序与 Worker 一致（task -> attempts -> lease），防止并发提交产生状态冲突。
   */
  async withdrawTask(
    client: PoolClient,
    workspaceId: string,
    taskId: string,
    actorId: string,
    isAdmin: boolean,
  ): Promise<{ task: ReturnType<typeof publicDetail>; alreadyCancelled: boolean }> {
    const { rows: [locked] } = await client.query<{
      id: string;
      batch_id: string;
      actor_id: string;
      channel_account_id: string;
      status: PublishTaskStatus;
    }>(`
      SELECT id, batch_id, actor_id, channel_account_id, status
        FROM channels.publish_tasks
       WHERE workspace_id = $1 AND id = $2
       FOR UPDATE
    `, [workspaceId, taskId]);
    if (!locked) throw publishBatchNotFound();
    if (!isAdmin && locked.actor_id !== actorId) {
      throw publishBatchError(403, 'FORBIDDEN', '只能撤回自己发起的发布任务');
    }
    if (locked.status === 'cancelled') {
      const existing = await this.get(workspaceId, taskId, client);
      if (!existing) throw publishBatchNotFound();
      return { task: existing, alreadyCancelled: true };
    }
    if (!WITHDRAWABLE_STATUSES.includes(locked.status)) {
      throw publishBatchError(409, 'PUBLISH_WITHDRAW_NOT_ALLOWED', '该任务已开始向平台提交或已结束，无法撤回');
    }

    const { rows: attempts } = await client.query<{
      id: string;
      status: string;
      submission_started_at: Date | null;
      account_lease_id: string | null;
    }>(`
      SELECT id, status, submission_started_at, account_lease_id
        FROM channels.publish_attempts
       WHERE workspace_id = $1 AND task_id = $2
       FOR UPDATE
    `, [workspaceId, taskId]);
    if (attempts.some((a) => a.submission_started_at !== null)) {
      throw publishBatchError(409, 'PUBLISH_WITHDRAW_NOT_ALLOWED', '该任务已开始向平台提交，无法撤回');
    }

    const leaseIds = attempts
      .map((a) => a.account_lease_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (leaseIds.length) {
      await client.query(`
        DELETE FROM channels.account_runtime_leases
         WHERE workspace_id = $1 AND channel_account_id = $2 AND lease_id = ANY($3::uuid[])
      `, [workspaceId, locked.channel_account_id, leaseIds]);
    }

    await client.query(`
      UPDATE channels.publish_attempts
         SET status = 'cancelled',
             lease_owner = NULL,
             lease_expires_at = NULL,
             account_lease_id = NULL,
             updated_at = clock_timestamp()
       WHERE workspace_id = $1 AND task_id = $2
         AND status IN ('queued', 'preparing', 'uploading')
         AND submission_started_at IS NULL
    `, [workspaceId, taskId]);

    const hasV28 = await this.database.hasMigration(28, client);
    if (hasV28) {
      await client.query(`
        UPDATE channels.publish_tasks
           SET status = 'cancelled',
               progress_stage = 'cancelled',
               error_code = NULL,
               cancelled_at = clock_timestamp(),
               cancelled_by = $3,
               resource_version = resource_version + 1,
               updated_at = clock_timestamp()
         WHERE workspace_id = $1 AND id = $2
      `, [workspaceId, taskId, actorId]);
    } else {
      await client.query(`
        UPDATE channels.publish_tasks
           SET status = 'cancelled',
               progress_stage = 'cancelled',
               error_code = NULL,
               resource_version = resource_version + 1,
               updated_at = clock_timestamp()
         WHERE workspace_id = $1 AND id = $2
      `, [workspaceId, taskId]);
    }

    await refreshPublishBatch(client, workspaceId, locked.batch_id);
    await client.query(`
      INSERT INTO channels.audit_log (workspace_id, actor_id, action, target_id, result_code)
      VALUES ($1, $2, 'publish_task.withdrawn', $3, 'OK')
    `, [workspaceId, actorId, taskId]);

    const updated = await this.get(workspaceId, taskId, client);
    if (!updated) throw publishBatchNotFound();
    return { task: updated, alreadyCancelled: false };
  }

  /**
   * R3 Phase 1：在事务内校验权限、平台能力、帖子编号，并将任务标为 deleting。
   */
  async beginDeleteTask(
    client: PoolClient,
    workspaceId: string,
    taskId: string,
    actorId: string,
    isAdmin: boolean,
  ): Promise<
    | { kind: 'already_deleted'; task: ReturnType<typeof publicDetail> }
    | { kind: 'in_progress'; task: ReturnType<typeof publicDetail> }
    | { kind: 'ready'; target: DeleteTarget }
  > {
    const hasV28 = await this.database.hasMigration(28, client);
    if (!hasV28) {
      throw publishBatchError(503, 'CHANNEL_STORAGE_UNAVAILABLE', '删帖功能所需数据库结构尚未就绪');
    }
    const row = await this.lockDeleteTask(client, workspaceId, taskId);
    if (!row) throw publishBatchNotFound();
    if (!isAdmin && row.actor_id !== actorId) {
      throw publishBatchError(403, 'FORBIDDEN', '只能删除自己发布的帖子');
    }
    if (row.delete_state === 'deleted' || row.delete_state === 'deleted_missing' || row.delete_state === 'manual_deleted') {
      const existing = await this.get(workspaceId, taskId, client);
      if (!existing) throw publishBatchNotFound();
      return { kind: 'already_deleted', task: existing };
    }
    if (row.status !== 'succeeded') {
      throw publishBatchError(409, 'PUBLISH_DELETE_NOT_ALLOWED', '只有已发布成功的帖子才能从平台删除');
    }
    if (row.provider !== 'facebook' && row.provider !== 'x') {
      throw publishBatchError(422, 'PUBLISH_DELETE_UNSUPPORTED', '该平台不支持通过接口删除，请在对应 App 中手动删除');
    }
    if (row.delete_error_code === 'DELETE_IDENTITY_CHANGED') {
      throw publishBatchError(409, 'DELETE_IDENTITY_CHANGED', '原帖信息或账号绑定已变化，请到平台核实删除结果');
    }
    if ((row.delete_state === 'delete_failed' && isUnknownDeleteResult(row.delete_error_code))
      || (row.delete_state === 'deleting' && row.delete_interrupted)) {
      throw publishBatchError(409, 'DELETE_RESULT_UNKNOWN', '上次删除的结果尚未确认，请先核对平台原帖');
    }
    if (row.delete_state === 'deleting') {
      const existing = await this.get(workspaceId, taskId, client);
      if (!existing) throw publishBatchNotFound();
      return { kind: 'in_progress', task: existing };
    }

    const profileUsername = row.mapped_profile;
    if (!profileUsername) {
      throw publishBatchError(409, 'ACCOUNT_NOT_CONNECTED', '无法定位该账号的平台连接信息');
    }
    if (!isRecord(row.frozen_target) || row.frozen_target.upstreamProfileUsername !== profileUsername
      || !row.upstream_request_id || (row.sync_request_id && row.sync_request_id !== row.upstream_request_id)) {
      throw publishBatchError(409, 'DELETE_IDENTITY_CHANGED', '原帖对应的发布档案或请求已变化，请到平台核实');
    }

    const upstreamPostId = this.deletePostId(workspaceId, row.provider, row);
    if (!upstreamPostId) {
      throw publishBatchError(409, 'UPSTREAM_POST_ID_MISSING', '尚未核实该发布记录对应的原帖编号');
    }

    const { rows: [updated] } = await client.query<{ resource_version: string }>(`
      UPDATE channels.publish_tasks
         SET delete_state = 'deleting',
             delete_error_code = NULL,
             resource_version = resource_version + 1,
             updated_at = clock_timestamp()
       WHERE workspace_id = $1 AND id = $2
       RETURNING resource_version::text
    `, [workspaceId, taskId]);

    return {
      kind: 'ready',
      target: {
        taskId: row.id,
        provider: row.provider,
        profileUsername,
        upstreamPostId,
        deletingVersion: Number(updated!.resource_version),
        bindingRevision: row.binding_revision,
      },
    };
  }

  private async lockDeleteTask(client: PoolClient, workspaceId: string, taskId: string) {
    const { rows: [row] } = await client.query<PostDeletionRow>(`
      SELECT task.id, task.actor_id, task.provider, task.status, task.delete_state, task.delete_error_code, task.updated_at,
             ${STALE_DELETE_SQL} AS delete_interrupted,
             task.frozen_target, task.result_public_url, task.result_reference_ciphertext,
             sync_state.upstream_post_id, sync_state.upstream_request_id AS sync_request_id,
             attempt.upstream_request_id,
             mapping.upstream_profile_username AS mapped_profile, dest.destination_ref_ciphertext,
             jsonb_build_array(account.xmin::text, auth.xmin::text, mapping.xmin::text, dest.xmin::text)::text AS binding_revision
        FROM channels.publish_tasks AS task
        LEFT JOIN channels.publish_attempts AS attempt
          ON attempt.workspace_id = task.workspace_id AND attempt.task_id = task.id
          AND attempt.status = 'succeeded' AND attempt.submission_started_at IS NOT NULL
          AND attempt.upstream_request_id = attempt.id::text
        LEFT JOIN channels.post_sync_state AS sync_state
          ON sync_state.workspace_id = task.workspace_id AND sync_state.task_id = task.id
          AND sync_state.channel_account_id = task.channel_account_id AND sync_state.provider = task.provider
        LEFT JOIN channels.channel_accounts AS account
          ON account.workspace_id = task.workspace_id AND account.id = task.channel_account_id
          AND account.provider = task.provider AND account.status = 'connected'
          AND account.unbound_at IS NULL AND account.unbind_requested_at IS NULL
        LEFT JOIN channels.platform_authorizations AS auth
          ON auth.workspace_id = account.workspace_id AND auth.id = account.authorization_id AND auth.status = 'connected'
        LEFT JOIN channels.platform_authorization_upstream_mappings AS mapping
          ON mapping.workspace_id = auth.workspace_id AND mapping.authorization_id = auth.id
          AND mapping.adapter = 'upload_post' AND mapping.deleted_at IS NULL
        LEFT JOIN channels.platform_account_destination_mappings AS dest
          ON dest.workspace_id = account.workspace_id AND dest.channel_account_id = account.id
          AND dest.authorization_id = auth.id AND dest.deleted_at IS NULL
       WHERE task.workspace_id = $1 AND task.id = $2
       FOR UPDATE OF task
    `, [workspaceId, taskId]);
    return row;
  }

  private deletePostId(workspaceId: string, provider: DeleteTarget['provider'], row: PostDeletionRow): string | null {
    const stored = this.extractStoredPostId(workspaceId, provider, row.result_reference_ciphertext, row.upstream_request_id);
    if (row.upstream_post_id && row.upstream_post_id !== stored) return null;
    return presencePostId(readPublicationIdentity(workspaceId, provider, row, this.crypto), stored);
  }

  /**
   * R3 Phase 3（成功/已不存在）：带操作版本 CAS 校验，记录删除人、时间与方式，并立即使在途同步租约失效。
   */
  async completeDeleteTask(
    client: PoolClient,
    workspaceId: string,
    taskId: string,
    actorId: string,
    outcome: 'deleted' | 'deleted_missing',
    expected: DeleteTarget,
  ): Promise<{ task: ReturnType<typeof publicDetail>; applied: boolean }> {
    const row = await this.lockDeleteTask(client, workspaceId, taskId);
    if (!row) throw publishBatchNotFound();
    if (row.provider !== expected.provider || row.mapped_profile !== expected.profileUsername
      || !row.upstream_request_id || (row.sync_request_id && row.sync_request_id !== row.upstream_request_id)
      || row.binding_revision !== expected.bindingRevision
      || this.deletePostId(workspaceId, expected.provider, row) !== expected.upstreamPostId) {
      // The platform already accepted the request. Only release our own version, never resend it.
      await this.failDeleteTask(client, workspaceId, taskId, 'DELETE_IDENTITY_CHANGED', expected.deletingVersion);
      const current = await this.get(workspaceId, taskId, client);
      if (!current) throw publishBatchNotFound();
      return { task: current, applied: false };
    }

    const res = await client.query(`
      UPDATE channels.publish_tasks
         SET delete_state = $3,
             deleted_at = coalesce(deleted_at, clock_timestamp()),
             deleted_by = $4,
             delete_error_code = NULL,
             resource_version = resource_version + 1,
             updated_at = clock_timestamp()
       WHERE workspace_id = $1 AND id = $2
         AND delete_state = 'deleting'
         AND resource_version = $5
    `, [workspaceId, taskId, outcome, actorId, expected.deletingVersion]);

    const applied = res.rowCount === 1;
    if (applied) {
      const hasEngagement = await this.database.hasMigration(25, client);
      if (hasEngagement) {
        await client.query(`
          UPDATE channels.post_sync_state
             SET metrics_next_sync_at = NULL,
                 comments_next_sync_at = NULL,
                 lease_owner = NULL,
                 lease_token = NULL,
                 lease_expires_at = NULL,
                 updated_at = now()
           WHERE workspace_id = $1 AND task_id = $2
        `, [workspaceId, taskId]);
      }

      await client.query(`
        INSERT INTO channels.audit_log (workspace_id, actor_id, action, target_id, result_code)
        VALUES ($1, $2, 'publish_task.deleted', $3, $4)
      `, [workspaceId, actorId, taskId, outcome === 'deleted_missing' ? 'ALREADY_MISSING' : 'OK']);
    }

    const updated = await this.get(workspaceId, taskId, client);
    if (!updated) throw publishBatchNotFound();
    return { task: updated, applied };
  }

  async failDeleteTask(
    client: PoolClient,
    workspaceId: string,
    taskId: string,
    errorCode: string,
    expectedVersion: number,
  ): Promise<boolean> {
    const res = await client.query(`
      UPDATE channels.publish_tasks
         SET delete_state = 'delete_failed',
             delete_error_code = $3,
             resource_version = resource_version + 1,
             updated_at = clock_timestamp()
       WHERE workspace_id = $1 AND id = $2
         AND delete_state = 'deleting'
         AND resource_version = $4
    `, [workspaceId, taskId, errorCode, expectedVersion]);
    return res.rowCount === 1;
  }

  /**
   * R3 手动删除确认与误标恢复（严格限定 Instagram / TikTok，禁止覆盖远程删除进行态或系统已验证终态）。
   */
  async setManualDeleteTask(
    client: PoolClient,
    workspaceId: string,
    taskId: string,
    actorId: string,
    isAdmin: boolean,
  ): Promise<{ task: ReturnType<typeof publicDetail>; changed: boolean }> {
    const hasV28 = await this.database.hasMigration(28, client);
    if (!hasV28) {
      throw publishBatchError(503, 'CHANNEL_STORAGE_UNAVAILABLE', '删帖确认所需数据库结构尚未就绪');
    }
    const { rows: [row] } = await client.query<{
      id: string;
      actor_id: string;
      provider: string;
      status: PublishTaskStatus;
      delete_state: PublishDeleteState | null;
    }>(`
      SELECT id, actor_id, provider, status, delete_state
        FROM channels.publish_tasks
       WHERE workspace_id = $1 AND id = $2
       FOR UPDATE
    `, [workspaceId, taskId]);
    if (!row) throw publishBatchNotFound();
    if (!isAdmin && row.actor_id !== actorId) {
      throw publishBatchError(403, 'FORBIDDEN', '只能操作自己发布的帖子');
    }
    if (row.status !== 'succeeded') {
      throw publishBatchError(409, 'PUBLISH_DELETE_NOT_ALLOWED', '只有已发布成功的帖子才能撤销人工标记');
    }
    if (row.provider !== 'instagram' && row.provider !== 'tiktok') {
      throw publishBatchError(422, 'PUBLISH_MANUAL_DELETE_UNSUPPORTED', '该平台支持直接删除，请使用从平台删除功能');
    }

    if (row.delete_state === null) {
      const existing = await this.get(workspaceId, taskId, client);
      if (!existing) throw publishBatchNotFound();
      return { task: existing, changed: false };
    }
    if (row.delete_state !== 'manual_deleted') {
      throw publishBatchError(409, 'PUBLISH_DELETE_NOT_REVERSIBLE', '系统已验证在平台删除的帖子不能恢复标记');
    }
    await client.query(`
      UPDATE channels.publish_tasks
         SET delete_state = NULL,
             deleted_at = NULL,
             deleted_by = NULL,
             delete_error_code = NULL,
             resource_version = resource_version + 1,
             updated_at = clock_timestamp()
       WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, taskId]);
    if (await this.database.hasMigration(25, client)) {
      await client.query(`
        UPDATE channels.post_sync_state
           SET metrics_next_sync_at = CASE WHEN published_at >= now() - interval '30 days' THEN now() ELSE NULL END,
               comments_next_sync_at = CASE WHEN upstream_post_id IS NOT NULL AND published_at >= now() - interval '30 days' THEN now() ELSE NULL END,
               updated_at = now()
         WHERE workspace_id = $1 AND task_id = $2
      `, [workspaceId, taskId]);
    }
    await client.query(`
      INSERT INTO channels.audit_log (workspace_id, actor_id, action, target_id, result_code)
      VALUES ($1, $2, 'publish_task.unmarked_deleted', $3, 'OK')
    `, [workspaceId, actorId, taskId]);

    const updated = await this.get(workspaceId, taskId, client);
    if (!updated) throw publishBatchNotFound();
    return { task: updated, changed: true };
  }

  private extractStoredPostId(
    workspaceId: string,
    provider: string,
    ciphertext: string | null,
    upstreamRequestId: string | null,
  ): string | null {
    if (!ciphertext) return null;
    try {
      const keyring = this.crypto.requireKeyring();
      const plain = decryptPii(keyring, workspaceId, ciphertext, PUBLISH_RESULT_PURPOSE);
      const prefix = `${provider}:`;
      if (!plain.startsWith(prefix)) return null;
      const value = plain.slice(prefix.length).trim();
      if (!value || (upstreamRequestId && value === upstreamRequestId)) return null;
      return value;
    } catch {
      return null;
    }
  }
}

function publicDetail(row: TaskDetailRow) {
  return {
    ...publicPublishResult(row),
    batchId: row.batch_id,
    batchTaskCount: Number(row.batch_task_count ?? 1),
    batchStatus: row.batch_status ?? undefined,
    batchVersion: row.batch_version == null ? undefined : Number(row.batch_version),
    text: row.body,
    assetIds: row.asset_ids,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
