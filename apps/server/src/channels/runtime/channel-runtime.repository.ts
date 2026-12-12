import { Injectable } from '@nestjs/common';
import { ChannelDatabase, ChannelDatabaseError } from '../persistence/channel-database.js';
import type { PublishExecutionRoute } from '../publishing/publish-execution.types.js';

export interface HeartbeatSummaryRow {
  worker_id: string;
  last_seen_at: Date;
  stopped_at: Date | null;
  fresh: boolean;
  live_processes: number;
  stale_processes: number;
}

// The existing jsonb array also carries one tagged, non-route record.
// Old heartbeats have no such record and prove liveness only.
const capabilityKind = 'channel-worker/capabilities-v1';
export interface ChannelWorkerCapabilities {
  chatDeliveryReadyByConfig: boolean;
  contentEvidenceConfigured: boolean;
}

function decodeHeartbeat(value: unknown) {
  const entries: Record<string,unknown>[] = Array.isArray(value)
    ? value.filter(item => item && typeof item === 'object' && !Array.isArray(item)) : [];
  const markers = entries.filter(item => item.kind === capabilityKind);
  const marker = markers.length === 1 ? markers[0] : null;
  const capabilities = marker && typeof marker.chatDeliveryReadyByConfig === 'boolean'
    && typeof marker.contentEvidenceConfigured === 'boolean'
    ? { chatDeliveryReadyByConfig: marker.chatDeliveryReadyByConfig, contentEvidenceConfigured: marker.contentEvidenceConfigured }
    : null;
  const publishExecutionRoutes = entries.flatMap(({kind,provider,executionAdapter,capabilityVersion}) =>
    kind === undefined && typeof provider === 'string' && typeof executionAdapter === 'string'
      && typeof capabilityVersion === 'string' ? [{ provider, executionAdapter, capabilityVersion }] : []);
  return { capabilities, publishExecutionRoutes };
}

export interface ChannelWorkerProcessView {
  capabilities: ChannelWorkerCapabilities | null;
  workerId: string;
  state: 'ready' | 'stopped' | 'stale';
  lastSeenAt: string;
  stoppedAt: string | null;
  ageMs: number;
  publishExecutionRoutes: PublishExecutionRoute[];
}

export interface PublishQueueSnapshot {
  pending: number;
  queued: number;
  inFlight: number;
  oldestPendingAt: string | null;
  oldestQueuedAt: string | null;
  retryScheduled: number;
  nextRetryAt: string | null;
  submittedResultUnknown: number;
  assetsAwaitingCleanup: number;
  activeLeases: number;
  expiredLeases: number;
}

export interface PublishSubmissionSnapshot {
  submittedAttempts: number;
  succeededTasks: number;
  failedTasks: number;
  actionRequiredTasks: number;
  resultUnknownTasks: number;
  lastSubmissionStartedAt: string | null;
  lastSucceededAt: string | null;
  lastFailureAt: string | null;
  lastErrorCode: string | null;
}

export interface ChatRuntimeQueueSnapshot {
  commands: {
    pending: number;
    oldestPendingAt: string | null;
    expiredLeases: number;
    submitted: number;
    accepted: number;
    failed: number;
    resultUnknown: number;
    lastSubmissionStartedAt: string | null;
    lastAcceptedAt: string | null;
    lastErrorCode: string | null;
  };
  deliveries: {
    pending: number;
    oldestPendingAt: string | null;
    expiredLeases: number;
    submissionStarted: number;
    submitted: number;
    failed: number;
    actionRequired: number;
    resultUnknown: number;
    lastSubmissionStartedAt: string | null;
    lastSubmittedAt: string | null;
    lastErrorCode: string | null;
  };
  webhookReceipts: {
    pending: number;
    retryableFailed: number;
    oldestPendingAt: string | null;
    nextRetryAt: string | null;
    projected: number;
    ignored: number;
    lastProcessedAt: string | null;
    lastErrorCode: string | null;
  };
  stagingOrphans: {
    pending: number;
    oldestPendingAt: string | null;
    nextRetryAt: string | null;
    lastErrorCode: string | null;
  };
}

export interface CleanupQueueSnapshot {
  pending: number;
  failed: number;
  completed: number;
  oldestPendingAt: string | null;
  nextRetryAt: string | null;
  lastErrorCode: string | null;
}

export interface WorkspacePersonalWhatsappState {
  bindingStatus: string | null;
  enabled: boolean;
  provisioningState: string;
  failureCode: string | null;
  connectedAccounts: number;
  activeDeviceSessions: number;
}

export interface ChannelWorkspacesOverview {
  total: number;
  active: number;
  disabled: number;
  publishingEnabled: number;
  publishingWithoutProvider: number;
  personalWhatsAppEnabled: number;
  chatProvisionedActive: number;
  enabledProviderCounts: Record<string, number>;
  items: Array<{
    workspaceId: string;
    status: string;
    publishingEnabled: boolean;
    personalWhatsAppEnabled: boolean;
    chatProvisioningState: string;
    enabledProviders: string[];
    connectedAccounts: number;
  }>;
}

@Injectable()
export class ChannelRuntimeRepository {
  constructor(private readonly database: ChannelDatabase) {}

  async heartbeat(workerId: string, routes: readonly PublishExecutionRoute[], capabilities: ChannelWorkerCapabilities): Promise<void> {
    const marker = {
      kind: capabilityKind,
      chatDeliveryReadyByConfig: capabilities.chatDeliveryReadyByConfig,
      contentEvidenceConfigured: capabilities.contentEvidenceConfigured,
    };
    const { rowCount } = await this.database.query(`
      INSERT INTO channels.worker_heartbeats AS heartbeat (worker_id, last_seen_at, publish_execution_routes)
      VALUES ($1, clock_timestamp(), $2::jsonb)
      ON CONFLICT (worker_id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at,
        publish_execution_routes = EXCLUDED.publish_execution_routes
      WHERE heartbeat.stopped_at IS NULL
    `, [workerId, JSON.stringify([...routes, marker])]);
    if (rowCount !== 1) throw new ChannelDatabaseError('CHANNEL_WORKER_HEARTBEAT_NOT_WRITTEN');
  }

  async stopHeartbeat(workerId: string): Promise<void> {
    await this.database.query(`
      INSERT INTO channels.worker_heartbeats (worker_id, last_seen_at, stopped_at)
      VALUES ($1, clock_timestamp(), clock_timestamp())
      ON CONFLICT (worker_id) DO UPDATE SET stopped_at = EXCLUDED.stopped_at
    `, [workerId]);
  }

  async latestHeartbeat(timeoutMs: number): Promise<HeartbeatSummaryRow | null> {
    const { rows } = await this.database.query<HeartbeatSummaryRow>(`
      SELECT worker_id, last_seen_at, stopped_at,
             (stopped_at IS NULL AND last_seen_at > clock_timestamp() - ($1::bigint * interval '1 millisecond')) AS fresh,
             (SELECT count(*)::integer FROM channels.worker_heartbeats
               WHERE stopped_at IS NULL AND last_seen_at > clock_timestamp() - ($1::bigint * interval '1 millisecond')) AS live_processes,
             (SELECT count(*)::integer FROM channels.worker_heartbeats
               WHERE stopped_at IS NULL AND last_seen_at <= clock_timestamp() - ($1::bigint * interval '1 millisecond')) AS stale_processes
        FROM channels.worker_heartbeats
       ORDER BY (stopped_at IS NULL AND last_seen_at > clock_timestamp() - ($1::bigint * interval '1 millisecond')) DESC,
                last_seen_at DESC
       LIMIT 1
    `, [timeoutMs]);
    return rows[0] ?? null;
  }

  async listWorkers(timeoutMs: number, limit = 20): Promise<ChannelWorkerProcessView[]> {
    const { rows } = await this.database.query<{
      worker_id: string;
      state: 'ready' | 'stopped' | 'stale';
      last_seen_at: Date;
      stopped_at: Date | null;
      age_ms: number;
      publish_execution_routes: unknown;
    }>(`
      SELECT worker_id,
             CASE
               WHEN stopped_at IS NULL AND last_seen_at > clock_timestamp() - ($1::bigint * interval '1 millisecond') THEN 'ready'
               WHEN stopped_at IS NOT NULL THEN 'stopped'
               ELSE 'stale'
             END AS state,
             last_seen_at,
             stopped_at,
             GREATEST(0, floor(extract(epoch FROM (clock_timestamp() - last_seen_at)) * 1000))::double precision AS age_ms,
             publish_execution_routes
        FROM channels.worker_heartbeats
       ORDER BY (stopped_at IS NULL AND last_seen_at > clock_timestamp() - ($1::bigint * interval '1 millisecond')) DESC,
                last_seen_at DESC
       LIMIT $2
    `, [timeoutMs, limit]);
    return rows.map((row) => ({
      workerId: row.worker_id,
      state: row.state,
      lastSeenAt: row.last_seen_at.toISOString(),
      stoppedAt: row.stopped_at?.toISOString() ?? null,
      ageMs: row.age_ms,
      ...decodeHeartbeat(row.publish_execution_routes),
    }));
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
               (stopped_at IS NULL AND last_seen_at > clock_timestamp() - ($4::bigint * interval '1 millisecond')) AS live
          FROM channels.worker_heartbeats WHERE publish_execution_routes @> $5::jsonb
      )
      SELECT EXISTS (
        SELECT 1 FROM channels.publish_execution_contracts
         WHERE provider = $1 AND execution_adapter = $2 AND capability_version = $3
      ) AS registered,
      (SELECT count(*)::integer FROM compatible WHERE live) AS live_processes,
      COALESCE((SELECT CASE WHEN live THEN 'ready' WHEN stopped_at IS NOT NULL THEN 'stopped' ELSE 'stale' END
                  FROM compatible ORDER BY live DESC, last_seen_at DESC LIMIT 1), 'missing') AS state
    `, [provider, executionAdapter, capabilityVersion, freshnessMs, JSON.stringify([route])]);
    return {
      state: worker.state,
      liveProcesses: worker.live_processes,
      executionContract: worker.registered && worker.live_processes > 0 ? 'ready' as const : 'missing' as const,
    };
  }

  async getQueueSnapshot(workspaceId?: string): Promise<PublishQueueSnapshot> {
    const scope = workspaceId ?? null;
    const { rows } = await this.database.query<{
      pending: number;
      queued: number;
      in_flight: number;
      oldest_pending_at: Date | null;
      oldest_queued_at: Date | null;
      retry_scheduled: number;
      next_retry_at: Date | null;
      submitted_result_unknown: number;
      assets_awaiting_cleanup: number;
      active_leases: number;
      expired_leases: number;
    }>(`
      SELECT (count(*) FILTER (
                WHERE task.status IN ('queued', 'preparing', 'uploading', 'submitting')
              ))::integer AS pending,
             (count(*) FILTER (WHERE task.status = 'queued'))::integer AS queued,
             (count(*) FILTER (
                WHERE task.status IN ('preparing', 'uploading', 'submitting')
              ))::integer AS in_flight,
             min(task.created_at) FILTER (
               WHERE task.status IN ('queued', 'preparing', 'uploading', 'submitting')
             ) AS oldest_pending_at,
             min(task.created_at) FILTER (WHERE task.status = 'queued') AS oldest_queued_at,
             (SELECT count(*)::integer FROM channels.publish_attempts AS attempt
               WHERE ($1::text IS NULL OR attempt.workspace_id = $1)
                 AND attempt.status = 'queued'
                 AND (attempt.attempt_no > 1 OR attempt.retry_reason_code IS NOT NULL OR attempt.available_at > clock_timestamp())
             ) AS retry_scheduled,
             (SELECT min(attempt.available_at) FROM channels.publish_attempts AS attempt
               WHERE ($1::text IS NULL OR attempt.workspace_id = $1)
                 AND attempt.status = 'queued'
                 AND (attempt.attempt_no > 1 OR attempt.retry_reason_code IS NOT NULL OR attempt.available_at > clock_timestamp())
             ) AS next_retry_at,
             (count(*) FILTER (
                WHERE task.status = 'result_unknown' AND EXISTS (
                  SELECT 1 FROM channels.publish_attempts AS attempt
                   WHERE attempt.workspace_id = task.workspace_id AND attempt.task_id = task.id
                     AND attempt.submission_started_at IS NOT NULL
                )
              ))::integer AS submitted_result_unknown,
             (SELECT count(*)::integer FROM channels.publish_assets
               WHERE ($1::text IS NULL OR workspace_id = $1) AND cleanup_required) AS assets_awaiting_cleanup,
             (SELECT count(*)::integer FROM channels.account_runtime_leases
               WHERE ($1::text IS NULL OR workspace_id = $1) AND lease_expires_at > clock_timestamp()) AS active_leases,
             (
               (SELECT count(*)::integer FROM channels.publish_attempts AS attempt
                 WHERE ($1::text IS NULL OR attempt.workspace_id = $1)
                   AND attempt.status IN ('preparing', 'uploading', 'submitting')
                   AND attempt.lease_expires_at IS NOT NULL
                   AND attempt.lease_expires_at <= clock_timestamp())
               +
               (SELECT count(*)::integer FROM channels.account_runtime_leases
                 WHERE ($1::text IS NULL OR workspace_id = $1)
                   AND lease_expires_at <= clock_timestamp())
             )::integer AS expired_leases
        FROM channels.publish_tasks AS task
       WHERE ($1::text IS NULL OR task.workspace_id = $1)
    `, [scope]);
    const row = rows[0];
    return {
      pending: row.pending,
      queued: row.queued,
      inFlight: row.in_flight,
      oldestPendingAt: row.oldest_pending_at?.toISOString() ?? null,
      oldestQueuedAt: row.oldest_queued_at?.toISOString() ?? null,
      retryScheduled: row.retry_scheduled,
      nextRetryAt: row.next_retry_at?.toISOString() ?? null,
      submittedResultUnknown: row.submitted_result_unknown,
      assetsAwaitingCleanup: row.assets_awaiting_cleanup,
      activeLeases: row.active_leases,
      expiredLeases: row.expired_leases,
    };
  }

  async getPublishingSubmissionSnapshot(workspaceId?: string): Promise<PublishSubmissionSnapshot> {
    const scope = workspaceId ?? null;
    const { rows: [row] } = await this.database.query<{
      submitted_attempts: number;
      succeeded_tasks: number;
      failed_tasks: number;
      action_required_tasks: number;
      result_unknown_tasks: number;
      last_submission_started_at: Date | null;
      last_succeeded_at: Date | null;
      last_failure_at: Date | null;
      last_error_code: string | null;
    }>(`
      SELECT (SELECT count(*)::integer FROM channels.publish_attempts AS attempt
               WHERE ($1::text IS NULL OR attempt.workspace_id = $1)
                 AND attempt.submission_started_at IS NOT NULL) AS submitted_attempts,
             (count(*) FILTER (WHERE task.status = 'succeeded'))::integer AS succeeded_tasks,
             (count(*) FILTER (WHERE task.status = 'failed'))::integer AS failed_tasks,
             (count(*) FILTER (WHERE task.status = 'action_required'))::integer AS action_required_tasks,
             (count(*) FILTER (WHERE task.status = 'result_unknown'))::integer AS result_unknown_tasks,
             (SELECT max(attempt.submission_started_at) FROM channels.publish_attempts AS attempt
               WHERE ($1::text IS NULL OR attempt.workspace_id = $1)
                 AND attempt.submission_started_at IS NOT NULL) AS last_submission_started_at,
             max(task.updated_at) FILTER (WHERE task.status = 'succeeded') AS last_succeeded_at,
             max(task.updated_at) FILTER (
               WHERE task.status IN ('failed', 'action_required', 'result_unknown')
             ) AS last_failure_at,
             (SELECT err.error_code
                FROM (
                  SELECT error_code, updated_at FROM channels.publish_tasks
                   WHERE ($1::text IS NULL OR workspace_id = $1) AND error_code IS NOT NULL
                  UNION ALL
                  SELECT COALESCE(error_code, retry_reason_code) AS error_code, updated_at
                    FROM channels.publish_attempts
                   WHERE ($1::text IS NULL OR workspace_id = $1)
                     AND (error_code IS NOT NULL OR retry_reason_code IS NOT NULL)
                ) AS err
               ORDER BY err.updated_at DESC
               LIMIT 1) AS last_error_code
        FROM channels.publish_tasks AS task
       WHERE ($1::text IS NULL OR task.workspace_id = $1)
    `, [scope]);
    return {
      submittedAttempts: row.submitted_attempts,
      succeededTasks: row.succeeded_tasks,
      failedTasks: row.failed_tasks,
      actionRequiredTasks: row.action_required_tasks,
      resultUnknownTasks: row.result_unknown_tasks,
      lastSubmissionStartedAt: row.last_submission_started_at?.toISOString() ?? null,
      lastSucceededAt: row.last_succeeded_at?.toISOString() ?? null,
      lastFailureAt: row.last_failure_at?.toISOString() ?? null,
      lastErrorCode: row.last_error_code,
    };
  }

  async getChatRuntimeSnapshot(workspaceId?: string): Promise<ChatRuntimeQueueSnapshot> {
    const scope = workspaceId ?? null;
    const [commandsRes, deliveriesRes, receiptsRes, orphansRes] = await Promise.all([
      this.database.query<{
        pending: number;
        oldest_pending_at: Date | null;
        expired_leases: number;
        submitted: number;
        accepted: number;
        failed: number;
        result_unknown: number;
        last_submission_started_at: Date | null;
        last_accepted_at: Date | null;
        last_error_code: string | null;
      }>(`
        SELECT (count(*) FILTER (WHERE status IN ('queued', 'processing')))::integer AS pending,
               min(created_at) FILTER (WHERE status IN ('queued', 'processing')) AS oldest_pending_at,
               (count(*) FILTER (
                 WHERE status = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at <= clock_timestamp()
               ))::integer AS expired_leases,
               (count(*) FILTER (WHERE submission_started_at IS NOT NULL))::integer AS submitted,
               (count(*) FILTER (WHERE status = 'accepted'))::integer AS accepted,
               (count(*) FILTER (WHERE status = 'failed'))::integer AS failed,
               (count(*) FILTER (WHERE status = 'result_unknown'))::integer AS result_unknown,
               max(submission_started_at) AS last_submission_started_at,
               max(accepted_at) AS last_accepted_at,
               (SELECT error_code FROM channels.chat_commands
                 WHERE ($1::text IS NULL OR workspace_id = $1) AND error_code IS NOT NULL
                 ORDER BY updated_at DESC LIMIT 1) AS last_error_code
          FROM channels.chat_commands
         WHERE ($1::text IS NULL OR workspace_id = $1)
      `, [scope]),
      this.database.query<{
        pending: number;
        oldest_pending_at: Date | null;
        expired_leases: number;
        submission_started: number;
        submitted: number;
        failed: number;
        action_required: number;
        result_unknown: number;
        last_submission_started_at: Date | null;
        last_submitted_at: Date | null;
        last_error_code: string | null;
      }>(`
        SELECT (count(*) FILTER (WHERE status IN ('queued', 'preparing', 'submitting')))::integer AS pending,
               min(created_at) FILTER (WHERE status IN ('queued', 'preparing', 'submitting')) AS oldest_pending_at,
               (count(*) FILTER (
                 WHERE status IN ('preparing', 'submitting')
                   AND lease_expires_at IS NOT NULL AND lease_expires_at <= clock_timestamp()
               ))::integer AS expired_leases,
               (count(*) FILTER (WHERE submission_started_at IS NOT NULL))::integer AS submission_started,
               (count(*) FILTER (WHERE status = 'submitted'))::integer AS submitted,
               (count(*) FILTER (WHERE status = 'failed'))::integer AS failed,
               (count(*) FILTER (WHERE status = 'action_required'))::integer AS action_required,
               (count(*) FILTER (WHERE status = 'result_unknown'))::integer AS result_unknown,
               max(submission_started_at) AS last_submission_started_at,
               max(updated_at) FILTER (WHERE status = 'submitted') AS last_submitted_at,
               (SELECT error_code FROM channels.chat_platform_deliveries
                 WHERE ($1::text IS NULL OR workspace_id = $1) AND error_code IS NOT NULL
                 ORDER BY updated_at DESC LIMIT 1) AS last_error_code
          FROM channels.chat_platform_deliveries
         WHERE ($1::text IS NULL OR workspace_id = $1)
      `, [scope]),
      this.database.query<{
        pending: number;
        retryable_failed: number;
        oldest_pending_at: Date | null;
        next_retry_at: Date | null;
        projected: number;
        ignored: number;
        last_processed_at: Date | null;
        last_error_code: string | null;
      }>(`
        SELECT (count(*) FILTER (WHERE status IN ('pending', 'processing')))::integer AS pending,
               (count(*) FILTER (WHERE status = 'failed' AND payload_ciphertext IS NOT NULL))::integer AS retryable_failed,
               min(received_at) FILTER (
                 WHERE status IN ('pending', 'processing')
                    OR (status = 'failed' AND payload_ciphertext IS NOT NULL)
               ) AS oldest_pending_at,
               min(next_attempt_at) FILTER (
                 WHERE status = 'failed' AND payload_ciphertext IS NOT NULL
               ) AS next_retry_at,
               (count(*) FILTER (WHERE status = 'projected'))::integer AS projected,
               (count(*) FILTER (WHERE status = 'ignored'))::integer AS ignored,
               max(processed_at) AS last_processed_at,
               (SELECT last_error_code FROM channels.webhook_receipts
                 WHERE ($1::text IS NULL OR workspace_id = $1) AND last_error_code IS NOT NULL
                 ORDER BY updated_at DESC LIMIT 1) AS last_error_code
          FROM channels.webhook_receipts
         WHERE ($1::text IS NULL OR workspace_id = $1)
      `, [scope]),
      this.database.query<{
        pending: number;
        oldest_pending_at: Date | null;
        next_retry_at: Date | null;
        last_error_code: string | null;
      }>(`
        SELECT (count(*) FILTER (WHERE cleaned_at IS NULL))::integer AS pending,
               min(created_at) FILTER (WHERE cleaned_at IS NULL) AS oldest_pending_at,
               min(next_attempt_at) FILTER (WHERE cleaned_at IS NULL) AS next_retry_at,
               (SELECT last_error_code FROM channels.chat_staging_orphans
                 WHERE ($1::text IS NULL OR workspace_id = $1) AND last_error_code IS NOT NULL
                 ORDER BY updated_at DESC LIMIT 1) AS last_error_code
          FROM channels.chat_staging_orphans
         WHERE ($1::text IS NULL OR workspace_id = $1)
      `, [scope]),
    ]);

    const cmd = commandsRes.rows[0];
    const del = deliveriesRes.rows[0];
    const rec = receiptsRes.rows[0];
    const orp = orphansRes.rows[0];
    return {
      commands: {
        pending: cmd.pending,
        oldestPendingAt: cmd.oldest_pending_at?.toISOString() ?? null,
        expiredLeases: cmd.expired_leases,
        submitted: cmd.submitted,
        accepted: cmd.accepted,
        failed: cmd.failed,
        resultUnknown: cmd.result_unknown,
        lastSubmissionStartedAt: cmd.last_submission_started_at?.toISOString() ?? null,
        lastAcceptedAt: cmd.last_accepted_at?.toISOString() ?? null,
        lastErrorCode: cmd.last_error_code,
      },
      deliveries: {
        pending: del.pending,
        oldestPendingAt: del.oldest_pending_at?.toISOString() ?? null,
        expiredLeases: del.expired_leases,
        submissionStarted: del.submission_started,
        submitted: del.submitted,
        failed: del.failed,
        actionRequired: del.action_required,
        resultUnknown: del.result_unknown,
        lastSubmissionStartedAt: del.last_submission_started_at?.toISOString() ?? null,
        lastSubmittedAt: del.last_submitted_at?.toISOString() ?? null,
        lastErrorCode: del.last_error_code,
      },
      webhookReceipts: {
        pending: rec.pending,
        retryableFailed: rec.retryable_failed,
        oldestPendingAt: rec.oldest_pending_at?.toISOString() ?? null,
        nextRetryAt: rec.next_retry_at?.toISOString() ?? null,
        projected: rec.projected,
        ignored: rec.ignored,
        lastProcessedAt: rec.last_processed_at?.toISOString() ?? null,
        lastErrorCode: rec.last_error_code,
      },
      stagingOrphans: {
        pending: orp.pending,
        oldestPendingAt: orp.oldest_pending_at?.toISOString() ?? null,
        nextRetryAt: orp.next_retry_at?.toISOString() ?? null,
        lastErrorCode: orp.last_error_code,
      },
    };
  }

  async getCleanupQueueSnapshot(workspaceId?: string): Promise<CleanupQueueSnapshot> {
    const scope = workspaceId ?? null;
    const { rows: [row] } = await this.database.query<{
      pending: number;
      failed: number;
      completed: number;
      oldest_pending_at: Date | null;
      next_retry_at: Date | null;
      last_error_code: string | null;
    }>(`
      SELECT (count(*) FILTER (WHERE status IN ('pending', 'running')))::integer AS pending,
             (count(*) FILTER (WHERE status = 'failed'))::integer AS failed,
             (count(*) FILTER (WHERE status = 'completed'))::integer AS completed,
             min(requested_at) FILTER (WHERE status <> 'completed') AS oldest_pending_at,
             min(next_attempt_at) FILTER (WHERE status <> 'completed') AS next_retry_at,
             (SELECT error_code FROM channels.cleanup_requests
               WHERE ($1::text IS NULL OR workspace_id = $1) AND error_code IS NOT NULL
               ORDER BY updated_at DESC LIMIT 1) AS last_error_code
        FROM channels.cleanup_requests
       WHERE ($1::text IS NULL OR workspace_id = $1)
    `, [scope]);
    return {
      pending: row.pending,
      failed: row.failed,
      completed: row.completed,
      oldestPendingAt: row.oldest_pending_at?.toISOString() ?? null,
      nextRetryAt: row.next_retry_at?.toISOString() ?? null,
      lastErrorCode: row.last_error_code,
    };
  }

  async getWorkspacePersonalWhatsappState(workspaceId: string): Promise<WorkspacePersonalWhatsappState> {
    const { rows: [row] } = await this.database.query<{
      binding_status: string | null;
      enabled: boolean;
      provisioning_state: string;
      failure_code: string | null;
      connected_accounts: number;
      active_device_sessions: number;
    }>(`
      SELECT binding.status AS binding_status,
             (binding.status = 'active' AND binding.personal_whatsapp_enabled) AS enabled,
             binding.chat_provisioning_state AS provisioning_state,
             binding.chat_failure_code AS failure_code,
             (SELECT count(*)::integer FROM channels.channel_accounts AS account
               WHERE account.workspace_id = binding.workspace_id
                 AND account.provider = 'whatsapp'
                 AND account.status = 'connected'
                 AND account.unbound_at IS NULL
                 AND account.unbind_requested_at IS NULL) AS connected_accounts,
             (SELECT count(*)::integer FROM channels.channel_device_sessions AS session
               JOIN channels.channel_accounts AS account
                 ON account.workspace_id = session.workspace_id
                AND account.id = session.channel_account_id
                AND account.connection_generation = session.generation
               WHERE session.workspace_id = binding.workspace_id
                 AND session.status = 'connected'
                 AND session.revoked_at IS NULL
                 AND account.unbound_at IS NULL) AS active_device_sessions
        FROM channels.workspace_bindings AS binding
       WHERE binding.workspace_id = $1
    `, [workspaceId]);
    if (!row) {
      return {
        bindingStatus: null,
        enabled: false,
        provisioningState: 'not_started',
        failureCode: null,
        connectedAccounts: 0,
        activeDeviceSessions: 0,
      };
    }
    return {
      bindingStatus: row.binding_status,
      enabled: row.enabled,
      provisioningState: row.provisioning_state,
      failureCode: row.failure_code,
      connectedAccounts: row.connected_accounts,
      activeDeviceSessions: row.active_device_sessions,
    };
  }

  async getWorkspacesOverview(limit = 50): Promise<ChannelWorkspacesOverview> {
    const [totalsRes, providerRes, itemsRes] = await Promise.all([
      this.database.query<{
        total: number;
        active: number;
        disabled: number;
        publishing_enabled: number;
        personal_whatsapp_enabled: number;
        chat_provisioned_active: number;
        publishing_without_provider: number;
      }>(`
        SELECT count(*)::integer AS total,
               (count(*) FILTER (WHERE status = 'active'))::integer AS active,
               (count(*) FILTER (WHERE status = 'disabled'))::integer AS disabled,
               (count(*) FILTER (WHERE status = 'active' AND publishing_enabled))::integer AS publishing_enabled,
               (count(*) FILTER (WHERE status = 'active' AND publishing_enabled AND NOT EXISTS (
                 SELECT 1 FROM channels.platform_flags AS f WHERE f.workspace_id = binding.workspace_id AND f.enabled
               )))::integer AS publishing_without_provider,
               (count(*) FILTER (WHERE status = 'active' AND personal_whatsapp_enabled))::integer AS personal_whatsapp_enabled,
               (count(*) FILTER (
                 WHERE status = 'active' AND personal_whatsapp_enabled AND chat_provisioning_state = 'active'
               ))::integer AS chat_provisioned_active
          FROM channels.workspace_bindings AS binding
      `),
      this.database.query<{ provider: string; count: number }>(`
        SELECT flag.provider, count(*)::integer AS count
          FROM channels.platform_flags AS flag
          JOIN channels.workspace_bindings AS binding ON binding.workspace_id = flag.workspace_id
         WHERE binding.status = 'active' AND binding.publishing_enabled AND flag.enabled
         GROUP BY flag.provider
         ORDER BY flag.provider
      `),
      this.database.query<{
        workspace_id: string;
        status: string;
        publishing_enabled: boolean;
        personal_whatsapp_enabled: boolean;
        chat_provisioning_state: string;
        enabled_providers: string[];
        connected_accounts: number;
      }>(`
        SELECT binding.workspace_id,
               binding.status,
               binding.publishing_enabled,
               binding.personal_whatsapp_enabled,
               binding.chat_provisioning_state,
               COALESCE(ARRAY(
                 SELECT flag.provider FROM channels.platform_flags AS flag
                  WHERE flag.workspace_id = binding.workspace_id AND flag.enabled
                  ORDER BY flag.provider
               ), ARRAY[]::text[]) AS enabled_providers,
               (SELECT count(*)::integer FROM channels.channel_accounts AS account
                 WHERE account.workspace_id = binding.workspace_id
                   AND account.status = 'connected'
                   AND account.unbound_at IS NULL) AS connected_accounts
          FROM channels.workspace_bindings AS binding
         ORDER BY binding.updated_at DESC, binding.workspace_id
         LIMIT $1
      `, [limit]),
    ]);
    const totals = totalsRes.rows[0];
    const enabledProviderCounts: Record<string, number> = {};
    for (const row of providerRes.rows) {
      enabledProviderCounts[row.provider] = row.count;
    }
    return {
      total: totals.total,
      active: totals.active,
      disabled: totals.disabled,
      publishingEnabled: totals.publishing_enabled,
      publishingWithoutProvider: totals.publishing_without_provider,
      personalWhatsAppEnabled: totals.personal_whatsapp_enabled,
      chatProvisionedActive: totals.chat_provisioned_active,
      enabledProviderCounts,
      items: itemsRes.rows.map((row) => ({
        workspaceId: row.workspace_id,
        status: row.status,
        publishingEnabled: row.publishing_enabled,
        personalWhatsAppEnabled: row.personal_whatsapp_enabled,
        chatProvisioningState: row.chat_provisioning_state,
        enabledProviders: row.enabled_providers,
        connectedAccounts: row.connected_accounts,
      })),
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
      taskId: string;
      batchId: string;
      status: string;
      errorCode: string | null;
      resourceVersion: string;
      createdAt: Date;
      updatedAt: Date;
      submitted: boolean;
      activeLease: boolean;
      attemptCount: number;
      latestAttemptStatus: string | null;
      retryReasonCode: string | null;
      availableAt: Date | null;
      submissionStartedAt: Date | null;
    }>(`
      SELECT task.id AS "taskId", task.batch_id AS "batchId", task.status, task.error_code AS "errorCode",
             task.resource_version::text AS "resourceVersion", task.created_at AS "createdAt",
             task.updated_at AS "updatedAt",
             EXISTS (SELECT 1 FROM channels.publish_attempts AS attempt
                      WHERE attempt.workspace_id = task.workspace_id AND attempt.task_id = task.id
                        AND attempt.submission_started_at IS NOT NULL) AS submitted,
             EXISTS (SELECT 1 FROM channels.publish_attempts AS attempt
                      WHERE attempt.workspace_id = task.workspace_id AND attempt.task_id = task.id
                        AND attempt.lease_expires_at > clock_timestamp()) AS "activeLease",
             (SELECT count(*)::integer FROM channels.publish_attempts AS attempt
               WHERE attempt.workspace_id = task.workspace_id AND attempt.task_id = task.id) AS "attemptCount",
             latest.status AS "latestAttemptStatus",
             latest.retry_reason_code AS "retryReasonCode",
             latest.available_at AS "availableAt",
             latest.submission_started_at AS "submissionStartedAt"
        FROM channels.publish_tasks AS task
        LEFT JOIN LATERAL (
          SELECT status, retry_reason_code, available_at, submission_started_at
            FROM channels.publish_attempts AS attempt
           WHERE attempt.workspace_id = task.workspace_id AND attempt.task_id = task.id
           ORDER BY attempt.attempt_no DESC
           LIMIT 1
        ) AS latest ON true
       WHERE task.workspace_id = $1 AND task.id = $2
    `, [workspaceId, taskId]);
    return row ? { ...row, resourceVersion: Number(row.resourceVersion) } : null;
  }
}
