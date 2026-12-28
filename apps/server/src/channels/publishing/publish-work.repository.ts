import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ChannelDatabase } from '../persistence/channel-database.js';
import { publishLeaseTtlMs } from '../submission/publishing-submission.service.js';
import { WorkspaceSubmissionGate } from '../submission/workspace-submission-gate.js';
import type { BatchContentType } from './publish-batch-policy.js';
import { refreshPublishBatch } from './publish-batch-status.js';
import { publishAccountDailyQuotaScope, X_PUBLISH_DAILY_QUOTA_SCOPE } from './publish-quota.js';
import { publicResultUrl } from './publish-result-view.js';
import type { FrozenPublishAsset, PublishCompletion, PublishExecutionRoute, PublishWork } from './publish-execution.types.js';

const executionBudgetMs = 15 * 60_000;
const maximumAttempts = 3;
const candidateLimit = 24;
const claimableStatuses = ['preparing', 'uploading'];

type PreSubmitDisposition = 'defer' | 'retryable' | 'failed' | 'action_required';
type FinishStatus = 'queued' | 'succeeded' | 'failed' | 'action_required' | 'result_unknown';

interface Candidate {
  workspace_id: string;
  task_id: string;
  account_id: string;
  attempt_id: string;
  available_at: string;
}

interface TaskRow {
  workspace_id: string;
  id: string;
  batch_id: string;
  actor_id: string;
  created_at: Date;
  channel_account_id: string;
  provider: string;
  execution_adapter: string;
  constraint_version: string;
  content_type: BatchContentType;
  body: string;
  platform_options: unknown;
  frozen_target: unknown;
  assets_frozen: boolean;
  status: string;
  execution_deadline_at: Date | null;
}

interface AttemptRow {
  id: string;
  attempt_no: number;
  status: string;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  account_lease_id: string | null;
  submission_started_at: Date | null;
  upstream_request_id: string | null;
}

interface LockedWork {
  task: TaskRow;
  attempt: AttemptRow;
  now: Date;
}

@Injectable()
export class PublishWorkRepository {
  constructor(private readonly database: ChannelDatabase, private readonly gate: WorkspaceSubmissionGate) {}

  async claimNext(workerId: string, routes: readonly PublishExecutionRoute[]): Promise<PublishWork | undefined> {
    if (!routes.length) return;
    const ineligibleSpaces = new Set<string>();
    let cursor: Candidate | undefined;
    for (;;) {
      const rows: readonly Candidate[] = await this.candidates(routes, [...ineligibleSpaces], cursor);
      for (const candidate of rows) {
        if (ineligibleSpaces.has(candidate.workspace_id)) continue;
        const decision = await this.gate.withActiveWorkspace(candidate.workspace_id, async (client, workspace) => {
          if (!workspace.publishingEnabled) return { status: 'denied', reason: 'publishing_disabled' };
          const work = await this.claim(client, candidate, workerId);
          return { status: 'granted', value: work };
        });
        if (decision.status !== 'granted') ineligibleSpaces.add(candidate.workspace_id);
        else if (decision.value) return decision.value;
      }
      if (rows.length < candidateLimit) return;
      cursor = rows.at(-1);
    }
  }

  private async candidates(
    routes: readonly PublishExecutionRoute[], ineligibleSpaces: readonly string[], cursor?: Candidate,
  ): Promise<readonly Candidate[]> {
    const { rows } = await this.database.query<Candidate>(`
      SELECT attempt.workspace_id, attempt.task_id, attempt.id AS attempt_id, account.id AS account_id,
             attempt.available_at::text AS available_at
        FROM channels.publish_attempts AS attempt
        JOIN channels.publish_tasks AS task ON task.workspace_id = attempt.workspace_id AND task.id = attempt.task_id
        JOIN channels.workspace_bindings AS binding ON binding.workspace_id = task.workspace_id
        JOIN channels.platform_flags AS flag ON flag.workspace_id = task.workspace_id AND flag.provider = task.provider
        JOIN channels.channel_accounts AS account ON account.workspace_id = task.workspace_id AND account.id = task.channel_account_id
        JOIN jsonb_to_recordset($1::jsonb) AS route(provider text, "executionAdapter" text, "capabilityVersion" text)
          ON task.provider = route.provider AND task.execution_adapter = route."executionAdapter"
         AND task.constraint_version = route."capabilityVersion"
       WHERE attempt.status = 'queued' AND task.status = 'queued' AND attempt.available_at <= now()
         AND attempt.submission_started_at IS NULL AND task.assets_frozen AND task.frozen_target IS NOT NULL
         AND binding.status = 'active' AND binding.publishing_enabled AND flag.enabled
         AND account.status = 'connected' AND account.unbound_at IS NULL AND account.unbind_requested_at IS NULL
         AND account.risk_status <> 'disabled' AND account.health_status <> 'unavailable'
         AND ($2::timestamptz IS NULL OR (attempt.available_at, attempt.workspace_id, attempt.id) > ($2, $3::text, $4::uuid))
         AND NOT (attempt.workspace_id = ANY($6::text[]))
         AND NOT EXISTS (
           SELECT 1 FROM channels.account_runtime_leases AS lease
            WHERE lease.workspace_id = task.workspace_id AND lease.channel_account_id = task.channel_account_id
              AND lease.lease_expires_at > now()
         )
       ORDER BY attempt.available_at, attempt.workspace_id, attempt.id
       LIMIT $5
    `, [JSON.stringify(routes), cursor?.available_at ?? null, cursor?.workspace_id ?? null, cursor?.attempt_id ?? null, candidateLimit, ineligibleSpaces]);
    return rows;
  }

  private async claim(client: PoolClient, candidate: Candidate, workerId: string): Promise<PublishWork | undefined> {
    const { workspace_id: workspaceId, task_id: taskId, attempt_id: attemptId, account_id: accountId } = candidate;
    // Account, task, attempt, lease is the lock order used by the submission gate as well.
    const account = await client.query(`
      SELECT account.id
        FROM channels.channel_accounts AS account
        JOIN channels.platform_flags AS flag ON flag.workspace_id = account.workspace_id AND flag.provider = account.provider
       WHERE account.workspace_id = $1 AND account.id = $2 AND flag.enabled
         AND account.status = 'connected' AND account.unbound_at IS NULL AND account.unbind_requested_at IS NULL
         AND account.risk_status <> 'disabled' AND account.health_status <> 'unavailable'
       FOR UPDATE OF account SKIP LOCKED
    `, [workspaceId, accountId]);
    if (!account.rowCount) return;

    const task = await this.lockTask(client, workspaceId, taskId);
    if (task?.status !== 'queued' || task.channel_account_id !== accountId || !task.assets_frozen || !task.frozen_target) return;
    const attempt = await this.lockAttempt(client, task, attemptId);
    if (attempt?.status !== 'queued' || attempt.submission_started_at !== null) return;
    const inFlight = await client.query(`
      SELECT 1 FROM channels.publish_tasks
       WHERE workspace_id = $1 AND channel_account_id = $2 AND status IN ('preparing', 'uploading', 'submitting')
       LIMIT 1
    `, [workspaceId, accountId]);
    if (inFlight.rowCount) return;

    const now = await this.clock(client);
    const state = { task, attempt, now };
    const deadline = task.execution_deadline_at ?? new Date(now.getTime() + executionBudgetMs);
    if (deadline <= now) {
      await this.recordFinish(client, state, 'failed', 'PUBLISH_EXECUTION_TIMEOUT');
      return;
    }

    const leaseId = randomUUID();
    const leaseExpiresAt = new Date(Math.min(now.getTime() + publishLeaseTtlMs, deadline.getTime()));
    const lease = await client.query(`
      INSERT INTO channels.account_runtime_leases AS existing (
        workspace_id, channel_account_id, lease_id, lease_kind, lease_owner, lease_expires_at, heartbeat_at
      ) VALUES ($1, $2, $3, 'publish', $4, $5, $6)
      ON CONFLICT (workspace_id, channel_account_id) DO UPDATE
        SET lease_id = EXCLUDED.lease_id, lease_kind = EXCLUDED.lease_kind, lease_owner = EXCLUDED.lease_owner,
            lease_expires_at = EXCLUDED.lease_expires_at, heartbeat_at = EXCLUDED.heartbeat_at
        WHERE existing.lease_expires_at <= EXCLUDED.heartbeat_at
    `, [workspaceId, accountId, leaseId, workerId, leaseExpiresAt, now]);
    if (lease.rowCount !== 1) return;

    await client.query(`
      UPDATE channels.publish_attempts SET status = 'preparing', lease_owner = $3, account_lease_id = $4,
             lease_expires_at = $5, heartbeat_at = $6, updated_at = $6
       WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, attemptId, workerId, leaseId, leaseExpiresAt, now]);
    await client.query(`
      UPDATE channels.publish_tasks SET status = 'preparing', progress_stage = 'preparing',
             execution_started_at = coalesce(execution_started_at, $3), execution_deadline_at = $4,
             resource_version = resource_version + 1, updated_at = $3
       WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, taskId, now, deadline]);
    await refreshPublishBatch(client, task.workspace_id, task.batch_id);
    return {
      workspaceId, taskId, attemptId, accountId, workerId, accountLeaseId: leaseId, batchId: task.batch_id,
      actorId: task.actor_id, createdAt: task.created_at,
      attemptNo: attempt.attempt_no, remainingMs: deadline.getTime() - now.getTime(), contentType: task.content_type,
      provider: task.provider, executionAdapter: task.execution_adapter, capabilityVersion: task.constraint_version,
      body: task.body, platformOptions: task.platform_options, frozenTarget: task.frozen_target,
    };
  }

  async assets(work: PublishWork): Promise<readonly FrozenPublishAsset[]> {
    const { rows } = await this.database.query<{
      frozen_object_id: string | null; frozen_mime_type: string | null; frozen_sha256: string | null;
      frozen_size: string | null; asset_order: number; role: string;
      width: number | null; height: number | null; duration_ms: string | null;
    }>(`
      SELECT link.frozen_object_id, link.frozen_mime_type, link.frozen_sha256, link.frozen_size,
             link.asset_order, link.role, asset.width, asset.height, asset.duration_ms
        FROM channels.publish_task_assets AS link
        LEFT JOIN channels.publish_assets AS asset
          ON asset.workspace_id = link.workspace_id AND asset.id = link.asset_id
       WHERE link.workspace_id = $1 AND link.task_id = $2
       ORDER BY link.asset_order, link.role
    `, [work.workspaceId, work.taskId]);
    return rows.map((asset) => ({
      objectId: asset.frozen_object_id, mimeType: asset.frozen_mime_type, sha256Hex: asset.frozen_sha256,
      byteLength: Number(asset.frozen_size), order: asset.asset_order, role: asset.role,
      width: asset.width, height: asset.height,
      durationMs: asset.duration_ms === null ? null : Number(asset.duration_ms),
    }));
  }

  startPreparingMedia(work: PublishWork): Promise<boolean> {
    return this.withOwnedWork(work, async (client, state) => {
      if (state.task.status !== 'preparing' || state.attempt.submission_started_at) return false;
      const { workspaceId, taskId, attemptId } = work;
      await client.query(`
        UPDATE channels.publish_attempts SET status = 'uploading', updated_at = $3 WHERE workspace_id = $1 AND id = $2
      `, [workspaceId, attemptId, state.now]);
      await client.query(`
        UPDATE channels.publish_tasks SET status = 'uploading', progress_stage = 'uploading',
               resource_version = resource_version + 1, updated_at = $3 WHERE workspace_id = $1 AND id = $2
      `, [workspaceId, taskId, state.now]);
      await refreshPublishBatch(client, state.task.workspace_id, state.task.batch_id);
      return true;
    });
  }

  heartbeat(work: PublishWork): Promise<boolean> {
    return this.withOwnedWork(work, async (client, { task, now }) => {
      const { workspaceId, attemptId, accountId, accountLeaseId } = work;
      const expires = new Date(Math.min(now.getTime() + publishLeaseTtlMs, task.execution_deadline_at!.getTime()));
      await client.query(`
        UPDATE channels.publish_attempts SET lease_expires_at = $3, heartbeat_at = $4 WHERE workspace_id = $1 AND id = $2
      `, [workspaceId, attemptId, expires, now]);
      await client.query(`
        UPDATE channels.account_runtime_leases SET lease_expires_at = $4, heartbeat_at = $5
         WHERE workspace_id = $1 AND channel_account_id = $2 AND lease_id = $3
      `, [workspaceId, accountId, accountLeaseId, expires, now]);
      return true;
    });
  }

  finishUnsubmitted(work: PublishWork, disposition: PreSubmitDisposition, errorCode: string): Promise<boolean> {
    return this.withOwnedWork(work, async (client, state) => {
      if (!claimableStatuses.includes(state.task.status) || state.attempt.submission_started_at) return false;
      if (disposition === 'retryable') await this.retryOrFail(client, state, errorCode);
      else if (disposition === 'defer') await this.defer(client, state);
      else await this.recordFinish(client, state, disposition, errorCode);
      return true;
    });
  }

  finishSubmitted(work: PublishWork, outcome: PublishCompletion): Promise<boolean> {
    return this.withOwnedWork(work, async (client, state) => {
      if (state.task.status !== 'submitting' || !state.attempt.submission_started_at
        || state.attempt.upstream_request_id !== work.attemptId) return false;
      await this.recordFinish(
        client, state, outcome.kind,
        outcome.kind === 'succeeded' ? null : outcome.errorCode,
        outcome.kind === 'succeeded' ? outcome.referenceCiphertext : null,
        outcome.kind === 'succeeded' ? outcome.publicUrl ?? null : null,
      );
      return true;
    });
  }

  /**
   * 仅检查当日是否已有生效中的日发布熔断（paused_until > now()）；不检查已由受理阶段预占的 used_units，
   * 避免最后一个合法在途任务自我误拦。
   */
  async isPublishQuotaPaused(provider: string, accountId: string): Promise<boolean> {
    if (!await this.database.hasMigration(25)) return false;
    const scopes = [publishAccountDailyQuotaScope(provider, accountId)];
    if (provider === 'x') scopes.push(X_PUBLISH_DAILY_QUOTA_SCOPE);
    const { rows } = await this.database.query<{ paused: boolean }>(`
      SELECT true AS paused
        FROM channels.upstream_quota_usage
       WHERE utc_date = (now() AT TIME ZONE 'UTC')::date
         AND scope_key = ANY($1::text[])
         AND paused_until IS NOT NULL
         AND paused_until > now()
       LIMIT 1
    `, [scopes]);
    return rows.length > 0;
  }

  /**
   * 真实上游返回日限额/402 预算拒收后，将对应发布作用域熔断至次日 UTC 零点；
   * X 仅熔断 `upload_post:x_publish_daily`，绝不影响 Facebook / Instagram / TikTok。
   */
  async pauseDailyPublishQuota(provider: string, accountId: string): Promise<void> {
    if (!await this.database.hasMigration(25)) return;
    const scopeKey = provider === 'x'
      ? X_PUBLISH_DAILY_QUOTA_SCOPE
      : publishAccountDailyQuotaScope(provider, accountId);
    await this.database.query(`
      INSERT INTO channels.upstream_quota_usage (utc_date, scope_key, used_units, soft_limit, paused_until, updated_at)
      SELECT utc_day, $1, 0, 0, (utc_day + 1)::timestamp AT TIME ZONE 'UTC', now()
        FROM (SELECT (now() AT TIME ZONE 'UTC')::date AS utc_day) AS quota_clock
      ON CONFLICT (utc_date, scope_key) DO UPDATE SET
        paused_until = GREATEST(
          COALESCE(channels.upstream_quota_usage.paused_until, EXCLUDED.paused_until),
          EXCLUDED.paused_until
        ),
        updated_at = now()
    `, [scopeKey]);
  }

  async recoverNextExpired(): Promise<{ workspaceId: string; taskId: string } | undefined> {
    return this.database.transaction(async (client) => {
      const { rows: [candidate] } = await client.query<Pick<Candidate, 'workspace_id' | 'task_id' | 'attempt_id'>>(`
        SELECT attempt.workspace_id, attempt.task_id, attempt.id AS attempt_id
          FROM channels.publish_attempts AS attempt
          JOIN channels.publish_tasks AS task ON task.workspace_id = attempt.workspace_id AND task.id = attempt.task_id
         WHERE attempt.lease_expires_at <= now() AND attempt.status IN ('preparing', 'uploading', 'submitting')
           AND task.status = attempt.status AND task.frozen_target IS NOT NULL
         ORDER BY attempt.lease_expires_at, attempt.workspace_id, attempt.id
         LIMIT 1
         FOR UPDATE OF task SKIP LOCKED
      `);
      if (!candidate) return;
      const task = await this.lockTask(client, candidate.workspace_id, candidate.task_id);
      if (!task) return;
      const attempt = await this.lockAttempt(client, task, candidate.attempt_id);
      const now = await this.clock(client);
      if (!attempt?.lease_expires_at || attempt.lease_expires_at > now || task.status !== attempt.status) return;

      const state = { task, attempt, now };
      if (attempt.submission_started_at) {
        await this.recordFinish(client, state, 'result_unknown', 'PUBLISH_RESULT_UNKNOWN');
      } else if (claimableStatuses.includes(task.status)) {
        await this.retryOrFail(client, state, 'PUBLISH_LEASE_EXPIRED');
      } else {
        return;
      }
      return { workspaceId: task.workspace_id, taskId: task.id };
    });
  }

  private async withOwnedWork(
    work: PublishWork,
    action: (client: PoolClient, state: LockedWork) => Promise<boolean>,
  ): Promise<boolean> {
    const { workspaceId, taskId, accountId, attemptId, workerId, accountLeaseId } = work;
    return this.database.transaction(async (client) => {
      const task = await this.lockTask(client, workspaceId, taskId);
      if (!task?.execution_deadline_at || task.channel_account_id !== accountId) return false;
      const attempt = await this.lockAttempt(client, task, attemptId);
      if (!attempt?.lease_expires_at || attempt.status !== task.status
        || attempt.lease_owner !== workerId || attempt.account_lease_id !== accountLeaseId) return false;

      const { rows: [lease] } = await client.query<{ lease_expires_at: Date }>(`
        SELECT lease_expires_at FROM channels.account_runtime_leases
         WHERE workspace_id = $1 AND channel_account_id = $2 AND lease_id = $3
           AND lease_owner = $4 AND lease_kind = 'publish'
         FOR UPDATE
      `, [workspaceId, accountId, accountLeaseId, workerId]);
      if (!lease) return false;
      const now = await this.clock(client);
      if (attempt.lease_expires_at <= now || lease.lease_expires_at <= now || task.execution_deadline_at <= now) return false;
      return action(client, { task, attempt, now });
    });
  }

  private async lockTask(client: PoolClient, workspaceId: string, taskId: string): Promise<TaskRow | undefined> {
    const { rows: [task] } = await client.query<TaskRow>(`
      SELECT workspace_id, id, batch_id, actor_id, created_at, channel_account_id, provider, execution_adapter, constraint_version,
             content_type, body, platform_options, frozen_target, assets_frozen, status, execution_deadline_at
        FROM channels.publish_tasks WHERE workspace_id = $1 AND id = $2 FOR UPDATE
    `, [workspaceId, taskId]);
    return task;
  }

  private async lockAttempt(client: PoolClient, task: TaskRow, attemptId: string): Promise<AttemptRow | undefined> {
    const { rows: [attempt] } = await client.query<AttemptRow>(`
      SELECT id, attempt_no, status, lease_owner, lease_expires_at, account_lease_id, submission_started_at, upstream_request_id
        FROM channels.publish_attempts
       WHERE workspace_id = $1 AND task_id = $2
       ORDER BY attempt_no DESC LIMIT 1 FOR UPDATE
    `, [task.workspace_id, task.id]);
    return attempt?.id === attemptId ? attempt : undefined;
  }

  private async clock(client: PoolClient): Promise<Date> {
    const { rows: [stamp] } = await client.query<{ at: Date }>('SELECT clock_timestamp() AS at');
    return stamp.at;
  }

  private async retryOrFail(client: PoolClient, state: LockedWork, errorCode: string): Promise<void> {
    const { task, attempt, now } = state;
    const nextAt = new Date(now.getTime() + (attempt.attempt_no === 1 ? 1_000 : 5_000));
    if (task.execution_deadline_at && nextAt >= task.execution_deadline_at) {
      await this.recordFinish(client, state, 'failed', 'PUBLISH_EXECUTION_TIMEOUT');
    } else if (attempt.attempt_no >= maximumAttempts) {
      await this.recordFinish(client, state, 'failed', 'PUBLISH_RETRY_EXHAUSTED');
    } else {
      await this.endAttempt(client, state, 'failed', errorCode);
      await client.query(`
        INSERT INTO channels.publish_attempts (workspace_id, task_id, attempt_no, status, available_at, retry_reason_code)
        VALUES ($1, $2, $3, 'queued', $4, $5)
      `, [task.workspace_id, task.id, attempt.attempt_no + 1, nextAt, errorCode]);
      await this.updateTask(client, state, 'queued', null, null);
      await this.audit(client, state, 'publish_attempt.retry_scheduled', errorCode);
    }
  }

  private async defer(client: PoolClient, state: LockedWork): Promise<void> {
    const { task, attempt, now } = state;
    await client.query(`
      UPDATE channels.publish_attempts SET status = 'queued', error_code = NULL, lease_owner = NULL,
             lease_expires_at = NULL, account_lease_id = NULL, available_at = $3::timestamptz + interval '1 second', updated_at = $3
       WHERE workspace_id = $1 AND id = $2
    `, [task.workspace_id, attempt.id, now]);
    await this.releaseLease(client, state);
    await this.updateTask(client, state, 'queued', null, null, true);
  }

  private async recordFinish(
    client: PoolClient, state: LockedWork, status: Exclude<FinishStatus, 'queued'>,
    errorCode: string | null, reference: string | null = null, publicUrl: string | null = null,
  ): Promise<void> {
    await this.endAttempt(client, state, status, errorCode);
    await this.updateTask(client, state, status, errorCode, reference, false, publicUrl);
    await this.audit(client, state, 'publish_attempt.finished', errorCode ?? 'OK');
  }

  private async endAttempt(
    client: PoolClient, state: LockedWork, status: Exclude<FinishStatus, 'queued'>, errorCode: string | null,
  ): Promise<void> {
    const { task, attempt, now } = state;
    await client.query(`
      UPDATE channels.publish_attempts SET status = $3, error_code = $4, lease_owner = NULL,
             lease_expires_at = NULL, updated_at = $5
       WHERE workspace_id = $1 AND id = $2
    `, [task.workspace_id, attempt.id, status, errorCode, now]);
    await this.releaseLease(client, state);
  }

  private async releaseLease(client: PoolClient, { task, attempt }: LockedWork): Promise<void> {
    if (!attempt.account_lease_id) return;
    await client.query(`
      DELETE FROM channels.account_runtime_leases
       WHERE workspace_id = $1 AND channel_account_id = $2 AND lease_id = $3 AND lease_kind = 'publish'
    `, [task.workspace_id, task.channel_account_id, attempt.account_lease_id]);
  }

  private async updateTask(
    client: PoolClient, { task, now }: LockedWork, status: FinishStatus, errorCode: string | null,
    reference: string | null, paused = false, publicUrl: string | null = null,
  ): Promise<void> {
    const resultUrl = status === 'succeeded' ? publicResultUrl(task.provider, publicUrl) : null;
    await client.query(`
      UPDATE channels.publish_tasks SET status = $3, progress_stage = $3, error_code = $4,
             result_reference_ciphertext = $5, result_public_url = $7, updated_at = $6,
             execution_deadline_at = CASE WHEN $8 THEN NULL ELSE execution_deadline_at END,
             resource_version = resource_version + 1
       WHERE workspace_id = $1 AND id = $2
    `, [task.workspace_id, task.id, status, errorCode, reference, now, resultUrl, paused]);
    await refreshPublishBatch(client, task.workspace_id, task.batch_id);
  }

  private async audit(client: PoolClient, { task }: LockedWork, action: string, code: string): Promise<void> {
    await client.query(`
      INSERT INTO channels.audit_log (workspace_id, actor_id, action, target_id, result_code)
      VALUES ($1, $2, $3, $4, $5)
    `, [task.workspace_id, task.actor_id, action, task.id, code]);
  }
}
