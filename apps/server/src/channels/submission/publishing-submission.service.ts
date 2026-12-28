import { Injectable } from '@nestjs/common';
import { ChannelDatabase } from '../persistence/channel-database.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';
import { refreshPublishBatch } from '../publishing/publish-batch-status.js';
import { publishAccountDailyQuotaScope, X_PUBLISH_DAILY_QUOTA_SCOPE } from '../publishing/publish-quota.js';
import { WorkspaceSubmissionGate, type SubmissionDecision } from './workspace-submission-gate.js';

export const publishLeaseTtlMs = 90_000;
const unknownResultCode = 'PUBLISH_RESULT_UNKNOWN';

export interface PublishingSubmissionLease {
  workspaceId: string;
  actorId: string;
  createdAt: Date;
  taskId: string;
  attemptId: string;
  accountId: string;
  workerId: string;
  accountLeaseId: string;
  provider: string;
  executionAdapter: string;
  capabilityVersion: string;
}

interface SubmissionMarker {
  upstreamRequestId: string;
  startedAt: Date;
  resourceVersion: string;
}

@Injectable()
export class PublishingSubmissionService {
  constructor(private readonly gate: WorkspaceSubmissionGate, private readonly database: ChannelDatabase) {}

  async markStarted(lease: PublishingSubmissionLease): Promise<SubmissionDecision<SubmissionMarker>> {
    return this.gate.withActiveWorkspace<SubmissionMarker>(lease.workspaceId, async (client, workspace) => {
      const { workspaceId } = workspace;
      const { taskId, attemptId, accountId, workerId, accountLeaseId, provider, executionAdapter, capabilityVersion } = lease;
      const { rows: [flag] } = await client.query<{ enabled: boolean }>(`
        SELECT enabled FROM channels.platform_flags WHERE workspace_id = $1 AND provider = $2 FOR UPDATE
      `, [workspaceId, provider]);
      if (!workspace.publishingEnabled || !flag?.enabled) return { status: 'denied', reason: 'publishing_disabled' };

      const { rows: [account] } = await client.query<{ authorization_id: string | null }>(`
        SELECT authorization_id FROM channels.channel_accounts
         WHERE workspace_id = $1 AND id = $2 AND provider = $3 AND execution_adapter = $4
           AND status = 'connected' AND unbound_at IS NULL AND unbind_requested_at IS NULL
           AND risk_status <> 'disabled' AND health_status <> 'unavailable'
         FOR UPDATE
      `, [workspaceId, accountId, provider, executionAdapter]);
      if (!account) return { status: 'denied', reason: 'account_unavailable' };

      const { rows: [task] } = await client.query<{
        status: string; actor_id: string; created_at: Date; provider: string; execution_adapter: string; constraint_version: string;
        assets_frozen: boolean; submitted: boolean; quota_day_changed: boolean; frozen_authorization_id: string | null;
        frozen_profile: string | null;
      }>(`
        SELECT task.status, task.actor_id, task.created_at, task.provider, task.execution_adapter, task.constraint_version, task.assets_frozen,
               (task.created_at AT TIME ZONE 'UTC')::date <> (now() AT TIME ZONE 'UTC')::date AS quota_day_changed,
               task.frozen_target ->> 'authorizationId' AS frozen_authorization_id,
               task.frozen_target ->> 'upstreamProfileUsername' AS frozen_profile,
               EXISTS (
                 SELECT 1 FROM channels.publish_attempts AS prior
                  WHERE prior.workspace_id = task.workspace_id AND prior.task_id = task.id
                    AND prior.submission_started_at IS NOT NULL
               ) AS submitted
          FROM channels.publish_tasks AS task
         WHERE task.workspace_id = $1 AND task.id = $2 AND task.channel_account_id = $3
         FOR UPDATE OF task
      `, [workspaceId, taskId, accountId]);
      if (task?.submitted) return { status: 'denied', reason: 'already_submitted' };
      if (task?.status !== 'uploading' || !task.assets_frozen) return { status: 'denied', reason: 'attempt_unavailable' };
      if (task.actor_id !== lease.actorId || task.created_at.getTime() !== lease.createdAt.getTime()) {
        return { status: 'denied', reason: 'publisher_unavailable' };
      }
      if (task.provider !== provider || task.execution_adapter !== executionAdapter
        || task.constraint_version !== capabilityVersion) {
        return { status: 'denied', reason: 'contract_unavailable' };
      }

      if (!task.frozen_authorization_id || !task.frozen_profile || account.authorization_id !== task.frozen_authorization_id) {
        return { status: 'denied', reason: 'account_unavailable' };
      }
      const { rowCount: authorization } = await client.query(`
        SELECT auth.id FROM channels.platform_authorizations AS auth
          JOIN channels.platform_authorization_upstream_mappings AS mapping
            ON mapping.workspace_id = auth.workspace_id AND mapping.authorization_id = auth.id
           AND mapping.adapter = auth.execution_adapter AND mapping.deleted_at IS NULL
         WHERE auth.workspace_id = $1 AND auth.id = $2 AND auth.provider = $3 AND auth.execution_adapter = $4
           AND auth.status = 'connected' AND mapping.upstream_profile_username = $5
         FOR SHARE OF auth, mapping
      `, [workspaceId, account.authorization_id, provider, executionAdapter, task.frozen_profile]);
      if (authorization !== 1) return { status: 'denied', reason: 'account_unavailable' };

      const { rowCount: contract } = await client.query(`
        SELECT 1 FROM channels.publish_execution_contracts
         WHERE provider = $1 AND execution_adapter = $2 AND capability_version = $3
      `, [provider, executionAdapter, capabilityVersion]);
      if (!contract) return { status: 'denied', reason: 'contract_unavailable' };

      const { rowCount: attempt } = await client.query(`
        SELECT id FROM channels.publish_attempts
         WHERE workspace_id = $1 AND id = $2 AND task_id = $3 AND status = 'uploading'
           AND lease_owner = $4 AND account_lease_id = $5 AND submission_started_at IS NULL
         FOR UPDATE
      `, [workspaceId, attemptId, taskId, workerId, accountLeaseId]);
      if (!attempt) return { status: 'denied', reason: 'attempt_unavailable' };

      const { rowCount: accountLease } = await client.query(`
        SELECT lease_id FROM channels.account_runtime_leases
         WHERE workspace_id = $1 AND channel_account_id = $2 AND lease_owner = $3
           AND lease_id = $4 AND lease_kind = 'publish'
         FOR UPDATE
      `, [workspaceId, accountId, workerId, accountLeaseId]);
      if (!accountLease) return { status: 'denied', reason: 'lease_unavailable' };

      // Acceptance reserved the task on its creation day. Reacquire only after
      // a UTC day change, inside the transaction that claims the first submission.
      const reservedScopes: string[] = [];
      if (await this.database.hasMigration(25, client)) {
        const scopes = [publishAccountDailyQuotaScope(provider, accountId)];
        if (provider === 'x') scopes.push(X_PUBLISH_DAILY_QUOTA_SCOPE);
        const { rows } = await client.query<{ scope_key: string; blocked: boolean }>(`
          SELECT scope_key, (COALESCE(paused_until > now(), false)
            OR ($2::boolean AND used_units + 1 > soft_limit)) AS blocked
          FROM channels.upstream_quota_usage
          WHERE utc_date = (now() AT TIME ZONE 'UTC')::date AND scope_key = ANY($1::text[])
          ORDER BY scope_key FOR UPDATE
        `, [scopes, task.quota_day_changed]);
        if (rows.some(row => row.blocked)) return { status: 'denied', reason: 'publish_quota_exhausted' };
        if (task.quota_day_changed) reservedScopes.push(...rows.map(row => row.scope_key));
      }

      const { rows: [marker] } = await client.query<{
        upstream_request_id: string; submission_started_at: Date; lease_expires_at: Date;
      }>(`
        WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS at)
        UPDATE channels.publish_attempts AS attempt
           SET status = 'submitting', submission_started_at = stamp.at, upstream_request_id = attempt.id::text,
               heartbeat_at = stamp.at, updated_at = stamp.at,
               lease_expires_at = LEAST(task.execution_deadline_at, stamp.at + $5::integer * interval '1 millisecond')
          FROM stamp, channels.publish_tasks AS task, channels.account_runtime_leases AS account_lease
         WHERE attempt.workspace_id = $1 AND attempt.id = $2 AND attempt.task_id = $3
           AND task.workspace_id = attempt.workspace_id AND task.id = attempt.task_id
           AND account_lease.workspace_id = task.workspace_id AND account_lease.channel_account_id = task.channel_account_id
           AND account_lease.lease_id = $4 AND attempt.lease_expires_at > stamp.at
           AND account_lease.lease_expires_at > stamp.at AND task.execution_deadline_at > stamp.at
           AND (stamp.at AT TIME ZONE 'UTC')::date = (now() AT TIME ZONE 'UTC')::date
         RETURNING attempt.upstream_request_id, attempt.submission_started_at, attempt.lease_expires_at
      `, [workspaceId, attemptId, taskId, accountLeaseId, publishLeaseTtlMs]);
      if (!marker) return { status: 'denied', reason: 'lease_unavailable' };

      if (reservedScopes.length) {
        const charged = await client.query(`
          UPDATE channels.upstream_quota_usage SET used_units = used_units + 1, updated_at = now()
          WHERE utc_date = (now() AT TIME ZONE 'UTC')::date AND scope_key = ANY($1::text[])
            AND used_units + 1 <= soft_limit AND (paused_until IS NULL OR paused_until <= now())
        `, [reservedScopes]);
        if (charged.rowCount !== reservedScopes.length) throw new Error('PUBLISH_QUOTA_RESERVATION_CONFLICT');
      }
      const renewedLease = await client.query(`
        UPDATE channels.account_runtime_leases SET heartbeat_at = $4, lease_expires_at = $5
         WHERE workspace_id = $1 AND channel_account_id = $2 AND lease_id = $3
      `, [workspaceId, accountId, accountLeaseId, marker.submission_started_at, marker.lease_expires_at]);
      if (renewedLease.rowCount !== 1) throw new Error('PUBLISH_SUBMISSION_TRANSITION_CONFLICT');
      const { rows: [updated] } = await client.query<{ resource_version: string }>(`
        UPDATE channels.publish_tasks SET status = 'submitting', progress_stage = 'submitting',
               resource_version = resource_version + 1, updated_at = $3
         WHERE workspace_id = $1 AND id = $2
         RETURNING resource_version
      `, [workspaceId, taskId, marker.submission_started_at]);
      if (!updated) throw new Error('PUBLISH_SUBMISSION_TRANSITION_CONFLICT');

      return {
        status: 'granted',
        value: {
          upstreamRequestId: marker.upstream_request_id,
          startedAt: marker.submission_started_at,
          resourceVersion: updated.resource_version,
        },
      };
    }, { actorId: lease.actorId, createdAt: lease.createdAt });
  }

  async markResultUnknown(requestedWorkspaceId: string, taskId: string, attemptId: string): Promise<boolean> {
    const workspaceId = channelWorkspaceId(requestedWorkspaceId);
    if (!workspaceId) return false;
    return this.database.transaction(async (client) => {
      const { rows: [task] } = await client.query<{ channel_account_id: string; batch_id: string }>(`
        SELECT channel_account_id, batch_id FROM channels.publish_tasks
         WHERE workspace_id = $1 AND id = $2 AND status = 'submitting' FOR UPDATE
      `, [workspaceId, taskId]);
      if (!task) return false;

      const { rows: [previous] } = await client.query<{ account_lease_id: string | null }>(`
        UPDATE channels.publish_attempts SET status = 'result_unknown', error_code = $4,
               lease_owner = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
         WHERE workspace_id = $1 AND task_id = $2 AND id = $3
           AND status = 'submitting' AND submission_started_at IS NOT NULL
         RETURNING account_lease_id
      `, [workspaceId, taskId, attemptId, unknownResultCode]);
      if (!previous) return false;

      await client.query(`
        UPDATE channels.publish_tasks SET status = 'result_unknown', progress_stage = 'result_unknown',
               error_code = $3, resource_version = resource_version + 1, updated_at = clock_timestamp()
         WHERE workspace_id = $1 AND id = $2
      `, [workspaceId, taskId, unknownResultCode]);
      if (previous.account_lease_id) {
        await client.query(`
          DELETE FROM channels.account_runtime_leases WHERE workspace_id = $1 AND channel_account_id = $2 AND lease_id = $3
        `, [workspaceId, task.channel_account_id, previous.account_lease_id]);
      }
      await refreshPublishBatch(client, workspaceId, task.batch_id);
      return true;
    });
  }
}
