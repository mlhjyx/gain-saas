import { Injectable } from '@nestjs/common';
import { ChannelDatabase } from '../persistence/channel-database.js';
import type { PublishExecutionRoute } from '../publishing/publish-execution.types.js';

interface Heartbeat {
  last_seen_at: Date;
  stopped_at: Date | null;
  fresh: boolean;
  live_processes: number;
}

@Injectable()
export class ChannelRuntimeRepository {
  constructor(private readonly database: ChannelDatabase) {}

  async heartbeat(workerId: string, routes: readonly PublishExecutionRoute[]): Promise<void> {
    await this.database.query(`
      INSERT INTO channels.worker_heartbeats AS heartbeat (worker_id, last_seen_at, publish_execution_routes)
      VALUES ($1, clock_timestamp(), $2::jsonb)
      ON CONFLICT (worker_id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at,
        publish_execution_routes = EXCLUDED.publish_execution_routes
      WHERE heartbeat.stopped_at IS NULL
    `, [workerId, JSON.stringify(routes)]);
  }

  async stopHeartbeat(workerId: string): Promise<void> {
    await this.database.query(`
      INSERT INTO channels.worker_heartbeats (worker_id, last_seen_at, stopped_at)
      VALUES ($1, clock_timestamp(), clock_timestamp())
      ON CONFLICT (worker_id) DO UPDATE SET stopped_at = EXCLUDED.stopped_at
    `, [workerId]);
  }

  async latestHeartbeat(timeoutMs: number): Promise<Heartbeat | null> {
    const { rows } = await this.database.query<Heartbeat>(`
      SELECT last_seen_at, stopped_at,
             (stopped_at IS NULL AND last_seen_at > clock_timestamp() - ($1::bigint * interval '1 millisecond')) AS fresh,
             (SELECT count(*)::integer FROM channels.worker_heartbeats
               WHERE stopped_at IS NULL AND last_seen_at > clock_timestamp() - ($1::bigint * interval '1 millisecond')) AS live_processes
        FROM channels.worker_heartbeats
       ORDER BY (stopped_at IS NULL) DESC, last_seen_at DESC
       LIMIT 1
    `, [timeoutMs]);
    return rows[0] ?? null;
  }

  async reclaimExpiredAccountLeases(): Promise<number> {
    const { rowCount } = await this.database.query(`
      WITH expired AS (
        SELECT workspace_id, channel_account_id, lease_id
          FROM channels.account_runtime_leases
         WHERE lease_expires_at <= clock_timestamp()
         ORDER BY lease_expires_at
         LIMIT 50
         FOR UPDATE SKIP LOCKED
      )
      DELETE FROM channels.account_runtime_leases AS lease
      USING expired
      WHERE lease.workspace_id = expired.workspace_id AND lease.channel_account_id = expired.channel_account_id
        AND lease.lease_id = expired.lease_id
    `);
    return rowCount ?? 0;
  }

  async getPublishWorkerState(route: PublishExecutionRoute, freshnessMs: number) {
    const { provider, executionAdapter, capabilityVersion } = route;
    const { rows: [worker] } = await this.database.query<{
      registered: boolean; live_processes: number; state: 'missing' | 'ready' | 'stopped' | 'stale';
    }>(`
      WITH compatible AS (
        SELECT last_seen_at, stopped_at,
               (stopped_at IS NULL AND last_seen_at > now() - ($4::bigint * interval '1 millisecond')) AS live
          FROM channels.worker_heartbeats WHERE publish_execution_routes @> $5::jsonb
      )
      SELECT EXISTS (
        SELECT 1 FROM channels.publish_execution_contracts
         WHERE provider = $1 AND execution_adapter = $2 AND capability_version = $3
      ) AS registered,
      (SELECT count(*)::integer FROM compatible WHERE live) AS live_processes,
      COALESCE((SELECT CASE WHEN live THEN 'ready' WHEN stopped_at IS NOT NULL THEN 'stopped' ELSE 'stale' END
                  FROM compatible ORDER BY (stopped_at IS NULL) DESC, last_seen_at DESC LIMIT 1), 'missing') AS state
    `, [provider, executionAdapter, capabilityVersion, freshnessMs, JSON.stringify([route])]);
    return { state: worker.state, liveProcesses: worker.live_processes,
      executionContract: worker.registered && worker.live_processes > 0 ? 'ready' as const : 'missing' as const };
  }

  async getQueueSnapshot(workspaceId: string) {
    const { rows } = await this.database.query<{
      pending: number;
      oldest_pending_at: Date | null;
      submitted_result_unknown: number;
      assets_awaiting_cleanup: number;
      active_leases: number;
    }>(`
      SELECT (count(*) FILTER (
                WHERE task.status IN ('queued', 'preparing', 'uploading', 'submitting')
              ))::integer AS pending,
             min(task.created_at) FILTER (WHERE task.status = 'queued') AS oldest_pending_at,
             (count(*) FILTER (
                WHERE task.status = 'result_unknown' AND EXISTS (
                  SELECT 1 FROM channels.publish_attempts AS attempt
                   WHERE attempt.workspace_id = task.workspace_id AND attempt.task_id = task.id
                     AND attempt.submission_started_at IS NOT NULL
                )
              ))::integer AS submitted_result_unknown,
             (SELECT count(*)::integer FROM channels.publish_assets
               WHERE workspace_id = $1 AND cleanup_required) AS assets_awaiting_cleanup,
             (SELECT count(*)::integer FROM channels.account_runtime_leases
               WHERE workspace_id = $1 AND lease_expires_at > clock_timestamp()) AS active_leases
        FROM channels.publish_tasks AS task
       WHERE task.workspace_id = $1
    `, [workspaceId]);
    const row = rows[0];
    return {
      pending: row.pending,
      oldestPendingAt: row.oldest_pending_at?.toISOString() ?? null,
      submittedResultUnknown: row.submitted_result_unknown,
      assetsAwaitingCleanup: row.assets_awaiting_cleanup,
      activeLeases: row.active_leases,
    };
  }

  async getCleanupProgress(workspaceId: string, requestId: string) {
    const { rows } = await this.database.query<{
      scope: string; status: string; errorCode: string | null; requestedBy: string; requestedAt: Date;
      frozenAt: Date | null; completedAt: Date | null; updatedAt: Date; counts: Record<string, number>;
    }>(`
      SELECT kind AS scope, status, error_code AS "errorCode", requested_by AS "requestedBy",
             requested_at AS "requestedAt", frozen_at AS "frozenAt", completed_at AS "completedAt",
             updated_at AS "updatedAt", counts
        FROM channels.cleanup_requests
       WHERE workspace_id = $1 AND request_id = $2
       ORDER BY kind
    `, [workspaceId, requestId]);
    return rows;
  }

  async getPublishTaskDiagnostic(workspaceId: string, taskId: string) {
    const { rows: [row] } = await this.database.query<{
      taskId: string; batchId: string; status: string; resourceVersion: string; createdAt: Date;
      updatedAt: Date; submitted: boolean; activeLease: boolean;
    }>(`
      SELECT task.id AS "taskId", task.batch_id AS "batchId", task.status,
             task.resource_version::text AS "resourceVersion", task.created_at AS "createdAt",
             task.updated_at AS "updatedAt",
             EXISTS (SELECT 1 FROM channels.publish_attempts AS attempt
                      WHERE attempt.workspace_id = task.workspace_id AND attempt.task_id = task.id
                        AND attempt.submission_started_at IS NOT NULL) AS submitted,
             EXISTS (SELECT 1 FROM channels.publish_attempts AS attempt
                      WHERE attempt.workspace_id = task.workspace_id AND attempt.task_id = task.id
                        AND attempt.lease_expires_at > clock_timestamp()) AS "activeLease"
        FROM channels.publish_tasks AS task
       WHERE task.workspace_id = $1 AND task.id = $2
    `, [workspaceId, taskId]);
    return row ? { ...row, resourceVersion: Number(row.resourceVersion) } : null;
  }
}
