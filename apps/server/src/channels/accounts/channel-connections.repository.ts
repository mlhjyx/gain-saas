import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { channelDatabaseErrorCode } from '../persistence/channel-database.js';
import { accountPlatform, type ChannelProvider } from './account-platforms.js';
import type { AccountActor } from './account-access.service.js';
import { accountError, accountNotFound, connectionExpired, idempotencyConflict } from './channel-account-errors.js';
import { auditAccount, selectedAccount } from './channel-account.models.js';

const attemptSelect = `
  SELECT attempt.id, attempt.provider, attempt.authorization_id, attempt.initiating_actor_id, attempt.initiating_session_id,
         attempt.request_hash, attempt.status, attempt.snapshot_version, attempt.expires_at,
         attempt.resource_version, attempt.error_code, attempt.reauthorize_account_id,
         attempt.expires_at > clock_timestamp() AS current,
         attempt.recovery_expires_at > clock_timestamp() AS recoverable,
         authz.status AS authorization_status,
         mapping.upstream_profile_username, mapping.profile_ready_at IS NOT NULL AS profile_ready,
         mapping.profile_create_started_at IS NOT NULL AS profile_creation_attempted
    FROM channels.platform_account_connection_attempts AS attempt
    JOIN channels.platform_authorizations AS authz
      ON authz.workspace_id = attempt.workspace_id AND authz.id = attempt.authorization_id
    JOIN channels.platform_authorization_upstream_mappings AS mapping
      ON mapping.workspace_id = attempt.workspace_id AND mapping.authorization_id = attempt.authorization_id
`;

export type AttemptRow = {
  id: string;
  provider: string;
  authorization_id: string;
  initiating_actor_id: string;
  initiating_session_id: string | null;
  request_hash: string;
  status: string;
  snapshot_version: string;
  expires_at: Date;
  resource_version: string;
  error_code: string | null;
  current: boolean;
  recoverable: boolean;
  reauthorize_account_id: string | null;
  authorization_status: string;
  upstream_profile_username: string;
  profile_ready: boolean;
  profile_creation_attempted: boolean;
};

export type SealedDestination = {
  display_name: string;
  destination_ref_ciphertext: string;
  fingerprint: string;
};

type ProfileReservation = {
  id: string;
  username: string;
  created: boolean;
};

type SelectInput = { ids: readonly string[]; snapshotVersion: number; key: string; requestHash: string };
type SelectionResult = { accountId: string; disposition: 'created' | 'existing' };
type SelectionReplay = {
  accounts?: readonly SelectionResult[];
  accountId?: string;
  disposition?: 'created' | 'existing';
};
type CandidateRow = { display_name: string; destination_ref_ciphertext: string; fingerprint: string };

@Injectable()
export class ChannelConnectionsRepository {
  async reserve(client: PoolClient, actor: AccountActor, input: { provider: string; key: string; requestHash: string }) {
    const { rows: [existing] } = await client.query<AttemptRow>(`
      ${attemptSelect} WHERE attempt.workspace_id = $1 AND attempt.idempotency_key = $2
    `, [actor.workspaceId, input.key]);
    if (existing) {
      this.requireOwner(actor, existing);
      if (existing.request_hash !== input.requestHash) throw idempotencyConflict();
      return existing;
    }
    const platform = accountPlatform(input.provider);

    const id = randomUUID();
    const authorizationId = randomUUID();
    const profile = await this.reserveUploadPostProfile(
      client,
      actor.workspaceId,
      platform.provider,
      'gainos_' + authorizationId.replaceAll('-', ''),
    );
    await client.query(`
      INSERT INTO channels.platform_authorizations (workspace_id, id, provider, execution_adapter, capability_version)
      VALUES ($1, $2, $3, $4, $5)
    `, [actor.workspaceId, authorizationId, platform.provider, platform.executionAdapter, platform.capabilityVersion]);
    await client.query(`
      INSERT INTO channels.platform_authorization_upstream_mappings
        (workspace_id, authorization_id, adapter, upstream_profile_username, profile_id, profile_ready_at)
      VALUES ($1, $2, 'upload_post', $3, $4, CASE WHEN $5 THEN NULL ELSE clock_timestamp() END)
    `, [actor.workspaceId, authorizationId, profile.username, profile.id, profile.created]);
    await this.insertAttempt(client, actor, {
      id, authorizationId, key: input.key, requestHash: input.requestHash, provider: platform.provider,
    });
    await auditAccount(client, actor.workspaceId, actor.userId, platform.provider + '.authorization.started', id);
    return this.requireAttempt(client, actor, id);
  }

  async reserveReauthorization(
    client: PoolClient,
    actor: AccountActor,
    input: { accountId: string; authorizationId: string; requestHash: string },
  ) {
    const { rows: [existing] } = await client.query<AttemptRow>(`
      ${attemptSelect}
       WHERE attempt.workspace_id = $1 AND attempt.reauthorize_account_id = $2
         AND attempt.initiating_actor_id = $3 AND attempt.initiating_session_id = $4
         AND attempt.status = 'authorization_required' AND attempt.expires_at > clock_timestamp()
       ORDER BY attempt.created_at DESC LIMIT 1
    `, [actor.workspaceId, input.accountId, actor.userId, actor.jti]);
    if (existing) return existing;

    const { rows: [account] } = await client.query<{ provider: string }>(`
      SELECT provider FROM channels.channel_accounts WHERE workspace_id = $1 AND id = $2
    `, [actor.workspaceId, input.accountId]);
    if (!account) throw accountNotFound();
    const platform = accountPlatform(account.provider);
    const id = randomUUID();
    await this.insertAttempt(client, actor, {
      id,
      authorizationId: input.authorizationId,
      key: 'reauthorize:' + id,
      requestHash: input.requestHash,
      provider: platform.provider,
      accountId: input.accountId,
    });
    await auditAccount(client, actor.workspaceId, actor.userId, platform.provider + '.reauthorization.started', id);
    return this.requireAttempt(client, actor, id);
  }

  async requireAttempt(client: PoolClient, actor: AccountActor, id: string) {
    const { rows: [attempt] } = await client.query<AttemptRow>(`
      ${attemptSelect}
       WHERE attempt.workspace_id = $1 AND attempt.id = $2
         AND attempt.initiating_actor_id = $3 AND attempt.initiating_session_id = $4
    `, [actor.workspaceId, id, actor.userId, actor.jti]);
    if (!attempt) throw accountNotFound();
    return attempt;
  }

  async claimProfileCreation(client: PoolClient, actor: AccountActor, attempt: AttemptRow) {
    if (!attempt.current || attempt.status !== 'authorization_required' || attempt.authorization_status !== 'pending'
      || attempt.profile_ready || attempt.reauthorize_account_id) return null;
    const claimId = randomUUID();
    const claimed = await client.query(`
      UPDATE channels.platform_authorization_upstream_mappings
         SET profile_create_claim_id = $3, profile_create_started_at = clock_timestamp(), updated_at = now()
       WHERE workspace_id = $1 AND authorization_id = $2 AND profile_ready_at IS NULL AND deleted_at IS NULL
         AND (profile_create_started_at IS NULL OR profile_create_started_at < clock_timestamp() - interval '90 seconds')
    `, [actor.workspaceId, attempt.authorization_id, claimId]);
    return claimed.rowCount === 1 ? claimId : null;
  }

  async recordReadyProfile(client: PoolClient, actor: AccountActor, attempt: AttemptRow, claimId: string) {
    if (!attempt.current || attempt.status !== 'authorization_required' || attempt.authorization_status !== 'pending') {
      throw connectionExpired();
    }
    const updated = await client.query(`
      UPDATE channels.platform_authorization_upstream_mappings
         SET profile_ready_at = clock_timestamp(), updated_at = now()
       WHERE workspace_id = $1 AND authorization_id = $2 AND profile_create_claim_id = $3 AND deleted_at IS NULL
    `, [actor.workspaceId, attempt.authorization_id, claimId]);
    if (updated.rowCount !== 1) throw connectionExpired();
    return this.requireAttempt(client, actor, attempt.id);
  }

  async candidates(client: PoolClient, workspaceId: string, attempt: AttemptRow) {
    const { rows } = await client.query<{
      id: string; display_name: string; availability: 'available' | 'connected_here' | 'unavailable';
    }>(`
      SELECT candidate.id, candidate.display_name,
             CASE WHEN account.id IS NULL THEN 'available'
                  WHEN account.workspace_id = candidate.workspace_id THEN 'connected_here'
                  ELSE 'unavailable' END AS availability
        FROM channels.platform_authorization_destination_candidates AS candidate
        LEFT JOIN channels.channel_accounts AS account
          ON account.provider = $4 AND account.account_fingerprint = candidate.fingerprint
         AND account.unbound_at IS NULL
       WHERE candidate.workspace_id = $1 AND candidate.authorization_id = $2 AND candidate.snapshot_version = $3
         AND candidate.expires_at > clock_timestamp()
       ORDER BY candidate.display_name, candidate.id
    `, [workspaceId, attempt.authorization_id, attempt.snapshot_version, attempt.provider]);
    return rows.map((row) => ({ id: row.id, displayName: row.display_name, availability: row.availability }));
  }

  async multiPageEnabled(client: PoolClient, workspaceId: string): Promise<boolean> {
    const { rows } = await client.query<{ enabled: boolean }>(`
      SELECT facebook_multi_page_enabled AS enabled
        FROM channels.workspace_bindings WHERE workspace_id = $1
    `, [workspaceId]);
    return rows[0]?.enabled === true;
  }

  async profileShared(client: PoolClient, workspaceId: string, authorizationId: string): Promise<boolean> {
    const { rows: [row] } = await client.query<{ shared: boolean }>(`
      SELECT EXISTS (
        SELECT 1
          FROM channels.platform_authorization_upstream_mappings AS mapping
          JOIN channels.platform_authorization_upstream_mappings AS other_mapping
            ON other_mapping.workspace_id = mapping.workspace_id
           AND other_mapping.profile_id = mapping.profile_id
           AND other_mapping.authorization_id <> mapping.authorization_id
           AND other_mapping.deleted_at IS NULL
         WHERE mapping.workspace_id = $1 AND mapping.authorization_id = $2 AND mapping.deleted_at IS NULL
      ) AS shared
    `, [workspaceId, authorizationId]);
    return row?.shared === true;
  }

  async saveSnapshot(client: PoolClient, actor: AccountActor, attempt: AttemptRow, candidates: readonly SealedDestination[]) {
    if (!attempt.recoverable || attempt.authorization_status !== 'pending'
      || !['authorization_required', 'destination_selection_required'].includes(attempt.status)) {
      throw connectionExpired();
    }
    const { rows: [version] } = await client.query<{ snapshot_version: string; expires_at: Date }>(`
      UPDATE channels.platform_account_connection_attempts
         SET status = 'destination_selection_required', snapshot_version = snapshot_version + 1,
             expires_at = least(recovery_expires_at, clock_timestamp() + interval '30 minutes'),
             resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2 AND recovery_expires_at > clock_timestamp()
       RETURNING snapshot_version, expires_at
    `, [actor.workspaceId, attempt.id]);
    if (!version) throw connectionExpired();
    await client.query(`
      INSERT INTO channels.platform_authorization_destination_candidates (
        workspace_id, authorization_id, display_name, destination_ref_ciphertext,
        fingerprint, fingerprint_key_version, snapshot_version, discovered_at, expires_at
      )
      SELECT $1, $2, candidate.display_name, candidate.destination_ref_ciphertext, candidate.fingerprint,
             1, $3, now(), $4
        FROM jsonb_to_recordset($5::jsonb)
          AS candidate(display_name text, destination_ref_ciphertext text, fingerprint text)
    `, [actor.workspaceId, attempt.authorization_id, version.snapshot_version, version.expires_at, JSON.stringify(candidates)]);
    return this.requireAttempt(client, actor, attempt.id);
  }

  async select(
    client: PoolClient, actor: AccountActor, attemptId: string, input: SelectInput,
    pageCheck?: { username: string; fingerprints: ReadonlySet<string> },
  ) {
    const attempt = await this.requireAttempt(client, actor, attemptId);
    const platform = accountPlatform(attempt.provider);
    if (!platform.requiresDestination) {
      throw accountError(422, 'CONNECTION_OPTIONS_INVALID', '该平台授权后无需选择发布目标');
    }
    const selectOperation = platform.provider + '.destinations.select';
    const { rows: [replay] } = await client.query<{ request_hash: string; result_summary: SelectionReplay }>(`
      SELECT request_hash, result_summary
        FROM channels.idempotency_records WHERE workspace_id = $1 AND operation = $2 AND idempotency_key = $3
    `, [actor.workspaceId, selectOperation, input.key]);
    if (replay) {
      if (replay.request_hash !== input.requestHash) throw idempotencyConflict();
      const stored = replay.result_summary.accounts
        ?? (replay.result_summary.accountId
          ? [{ accountId: replay.result_summary.accountId, disposition: replay.result_summary.disposition ?? 'created' }]
          : []);
      return Promise.all(stored.map(async (result) => ({
        account: await selectedAccount(client, actor.workspaceId, result.accountId),
        disposition: result.disposition,
      })));
    }

    if (attempt.status !== 'destination_selection_required' || !attempt.current
      || Number(attempt.snapshot_version) !== input.snapshotVersion || attempt.authorization_status !== 'pending') {
      throw connectionExpired();
    }
    const { rows: candidates } = await client.query<CandidateRow & { id: string }>(`
      SELECT id, display_name, destination_ref_ciphertext, fingerprint
        FROM channels.platform_authorization_destination_candidates
       WHERE workspace_id = $1 AND authorization_id = $2 AND id = ANY($3::uuid[]) AND snapshot_version = $4
         AND expires_at > clock_timestamp()
       FOR UPDATE
    `, [actor.workspaceId, attempt.authorization_id, input.ids, input.snapshotVersion]);
    if (candidates.length !== input.ids.length) {
      throw accountError(422, 'CONNECTION_OPTIONS_INVALID', '选中的渠道候选无效');
    }
    if (!pageCheck || pageCheck.username !== attempt.upstream_profile_username
      || (platform.provider === 'linkedin' && candidates.length !== 1)
      || candidates.some(candidate => !pageCheck.fingerprints.has(candidate.fingerprint))) {
      throw accountError(409, 'CONNECTION_OPTIONS_INVALID', '主页授权或固定页已变化，请刷新后重新选择');
    }
    const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));

    const results: SelectionResult[] = [];
    for (const id of input.ids) {
      const candidate = byId.get(id);
      if (!candidate) throw accountError(422, 'CONNECTION_OPTIONS_INVALID', '选中的渠道候选无效');
      // 候选占用在事务内先于创建判断：任一候选被占用（含解绑清理中）则整批失败、零账号创建。
      const { rows: [occupied] } = await client.query<{ id: string }>(`
        SELECT id FROM channels.channel_accounts
         WHERE provider = $1 AND account_fingerprint = $2 AND unbound_at IS NULL
      `, [platform.provider, candidate.fingerprint]);
      if (occupied) throw accountError(409, 'DESTINATION_ALREADY_BOUND', '选中的渠道候选已被占用');

      let selection = await this.reviveUnboundAccount(
        client, actor.workspaceId, platform, attempt.authorization_id,
        candidate.display_name, candidate.fingerprint, '选中的渠道候选已被占用',
      );
      if (!selection) {
        const { rows: [created] } = await client.query<{ id: string }>(`
          INSERT INTO channels.channel_accounts (
            workspace_id, provider, authorization_id, execution_adapter, capability_version,
            display_name, status, account_fingerprint, fingerprint_key_version
          )
          VALUES ($1, $2, $3, $4, $5, $6, 'connected', $7, 1)
          ON CONFLICT (provider, account_fingerprint)
            WHERE account_fingerprint IS NOT NULL AND unbound_at IS NULL DO NOTHING
          RETURNING id
        `, [
          actor.workspaceId, platform.provider, attempt.authorization_id,
          platform.executionAdapter, platform.capabilityVersion, candidate.display_name, candidate.fingerprint,
        ]);
        if (!created) throw accountError(409, 'DESTINATION_ALREADY_BOUND', '选中的渠道候选已被占用');
        selection = { accountId: created.id, disposition: 'created' };
      }
      results.push(selection);
      await client.query(`
        INSERT INTO channels.platform_account_destination_mappings
          (workspace_id, channel_account_id, authorization_id, destination_ref_ciphertext)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (workspace_id, channel_account_id) DO UPDATE
          SET authorization_id = EXCLUDED.authorization_id,
              destination_ref_ciphertext = EXCLUDED.destination_ref_ciphertext,
              deleted_at = NULL, updated_at = now()
      `, [actor.workspaceId, selection.accountId, attempt.authorization_id, candidate.destination_ref_ciphertext]);
    }

    await client.query(`
      UPDATE channels.platform_authorizations
         SET status = 'connected', resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2
    `, [actor.workspaceId, attempt.authorization_id]);
    await client.query(`
      UPDATE channels.platform_authorization_destination_candidates
         SET selected_at = now() WHERE workspace_id = $1 AND authorization_id = $2 AND id = ANY($3::uuid[])
    `, [actor.workspaceId, attempt.authorization_id, input.ids]);
    await this.markConnected(client, actor.workspaceId, attempt.id);
    await client.query(`
      INSERT INTO channels.idempotency_records
        (workspace_id, operation, idempotency_key, request_hash, resource_type, resource_id, result_summary)
      VALUES ($1, $2, $3, $4, 'platform_connection_attempt', $5, $6::jsonb)
    `, [actor.workspaceId, selectOperation, input.key, input.requestHash, attempt.id, JSON.stringify({ accounts: results })]);
    for (const result of results) {
      await auditAccount(client, actor.workspaceId, actor.userId, platform.provider + '.destination.bound', result.accountId);
    }
    return Promise.all(results.map(async (result) => ({
      account: await selectedAccount(client, actor.workspaceId, result.accountId),
      disposition: result.disposition,
    })));
  }

  /**
   * 无需选择目标的平台（X）：授权确认后直接把当前账号绑定为发布账号。
   * 同工作空间曾解绑的同一账号会复用原 channel_account_id，保留发布历史与互动统计归属；
   * 同一授权下的重复回调也会幂等复用。
   */
  async bindDirectAccount(
    client: PoolClient,
    actor: AccountActor,
    attempt: AttemptRow,
    input: { displayName: string; destinationRefCiphertext: string; fingerprint: string },
  ) {
    const platform = accountPlatform(attempt.provider);
    if (platform.requiresDestination) throw accountError(422, 'CONNECTION_OPTIONS_INVALID', '该平台需要选择发布目标');
    const { rows: [active] } = await client.query<{
      id: string; workspace_id: string; authorization_id: string; unbind_requested_at: Date | null;
    }>(`
      SELECT id, workspace_id, authorization_id, unbind_requested_at
        FROM channels.channel_accounts
       WHERE provider = $1 AND account_fingerprint = $2 AND unbound_at IS NULL
       FOR UPDATE
    `, [platform.provider, input.fingerprint]);

    let result: SelectionResult;
    if (active) {
      if (active.workspace_id !== actor.workspaceId || active.authorization_id !== attempt.authorization_id
        || active.unbind_requested_at !== null) {
        throw accountError(409, 'DESTINATION_ALREADY_BOUND', '该渠道账号已被其他授权占用');
      }
      await client.query(`
        UPDATE channels.channel_accounts
           SET status = 'connected', health_status = 'healthy', display_name = $3,
               resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2
      `, [actor.workspaceId, active.id, input.displayName]);
      result = { accountId: active.id, disposition: 'existing' };
    } else {
      const revived = await this.reviveUnboundAccount(
        client, actor.workspaceId, platform, attempt.authorization_id,
        input.displayName, input.fingerprint, '该渠道账号已被其他授权占用',
      );
      if (revived) {
        result = revived;
      } else {
        const { rows: [created] } = await client.query<{ id: string }>(`
          INSERT INTO channels.channel_accounts (
            workspace_id, provider, authorization_id, execution_adapter, capability_version,
            display_name, status, account_fingerprint, fingerprint_key_version
          )
          VALUES ($1, $2, $3, $4, $5, $6, 'connected', $7, 1)
          ON CONFLICT (provider, account_fingerprint)
            WHERE account_fingerprint IS NOT NULL AND unbound_at IS NULL DO NOTHING
          RETURNING id
        `, [
          actor.workspaceId, platform.provider, attempt.authorization_id,
          platform.executionAdapter, platform.capabilityVersion, input.displayName, input.fingerprint,
        ]);
        if (!created) throw accountError(409, 'DESTINATION_ALREADY_BOUND', '该渠道账号已被其他授权占用');
        result = { accountId: created.id, disposition: 'created' };
      }
    }

    await client.query(`
      INSERT INTO channels.platform_account_destination_mappings
        (workspace_id, channel_account_id, authorization_id, destination_ref_ciphertext)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (workspace_id, channel_account_id) DO UPDATE
        SET authorization_id = EXCLUDED.authorization_id,
            destination_ref_ciphertext = EXCLUDED.destination_ref_ciphertext,
            deleted_at = NULL, updated_at = now()
    `, [actor.workspaceId, result.accountId, attempt.authorization_id, input.destinationRefCiphertext]);
    await client.query(`
      UPDATE channels.platform_authorizations
         SET status = 'connected', resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2
    `, [actor.workspaceId, attempt.authorization_id]);
    await this.markConnected(client, actor.workspaceId, attempt.id);
    await auditAccount(client, actor.workspaceId, actor.userId, platform.provider + '.account.bound', result.accountId);
    return [{ account: await selectedAccount(client, actor.workspaceId, result.accountId), disposition: result.disposition }];
  }

  async cancel(client: PoolClient, actor: AccountActor, attempt: AttemptRow) {
    if (attempt.error_code === 'CONNECTION_ATTEMPT_CANCELLED') return attempt;
    if (!['authorization_required', 'destination_selection_required'].includes(attempt.status)) throw connectionExpired();
    await client.query(`
      UPDATE channels.platform_account_connection_attempts SET status = 'expired',
             error_code = 'CONNECTION_ATTEMPT_CANCELLED', resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2
    `, [actor.workspaceId, attempt.id]);
    await auditAccount(client, actor.workspaceId, actor.userId,
      accountPlatform(attempt.provider).provider + '.authorization.cancelled', attempt.id);
    return this.requireAttempt(client, actor, attempt.id);
  }

  async markConnected(client: PoolClient, workspaceId: string, attemptId: string): Promise<void> {
    await client.query(`
      UPDATE channels.platform_account_connection_attempts
         SET status = 'connected', error_code = NULL, resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, attemptId]);
  }

  private async reviveUnboundAccount(
    client: PoolClient,
    workspaceId: string,
    platform: ReturnType<typeof accountPlatform>,
    authorizationId: string,
    displayName: string,
    fingerprint: string,
    occupiedMessage: string,
  ): Promise<SelectionResult | null> {
    const { rows: [prior] } = await client.query<{ id: string }>(`
      SELECT id FROM channels.channel_accounts
       WHERE workspace_id = $1 AND provider = $2 AND execution_adapter = $3
         AND account_fingerprint = $4 AND unbound_at IS NOT NULL
       ORDER BY unbound_at DESC, updated_at DESC
       LIMIT 1
       FOR UPDATE
    `, [workspaceId, platform.provider, platform.executionAdapter, fingerprint]);
    if (!prior) return null;

    await client.query('SAVEPOINT channel_account_revive');
    try {
      // 历史重授权记录通过 (workspace_id, reauthorize_account_id, authorization_id) 引用旧授权；
      // 账号已解绑后这些历史尝试不再有效，清空引用后方可切换到新授权并保留原 channel_account_id。
      await client.query(`
        UPDATE channels.platform_account_connection_attempts
           SET reauthorize_account_id = NULL, updated_at = now()
         WHERE workspace_id = $1 AND reauthorize_account_id = $2
      `, [workspaceId, prior.id]);
      await client.query(`
        DELETE FROM channels.platform_account_destination_mappings
         WHERE workspace_id = $1 AND channel_account_id = $2
      `, [workspaceId, prior.id]);
      await client.query(`
        UPDATE channels.channel_accounts
           SET authorization_id = $3,
               capability_version = $4,
               display_name = $5,
               status = 'connected',
               health_status = 'healthy',
               unbound_at = NULL,
               unbind_requested_at = NULL,
               upstream_capabilities = '[]'::jsonb,
               capabilities_checked_at = NULL,
               resource_version = resource_version + 1,
               updated_at = now()
         WHERE workspace_id = $1 AND id = $2
      `, [workspaceId, prior.id, authorizationId, platform.capabilityVersion, displayName]);
      // 切换授权后撤销旧互动同步租约，避免旧授权在途回写污染新授权状态，
      // 同时恢复仍在 7 天同步窗口内且此前因授权失效暂停的任务。
      await client.query(`
        UPDATE channels.post_sync_state
           SET lease_owner = NULL,
               lease_token = NULL,
               lease_expires_at = NULL,
               last_sync_status = CASE
                 WHEN last_sync_status = 'reauth_required' AND published_at >= now() - interval '7 days'
                 THEN 'pending' ELSE last_sync_status END,
               last_error_code = CASE
                 WHEN last_sync_status = 'reauth_required' AND published_at >= now() - interval '7 days'
                 THEN NULL ELSE last_error_code END,
               consecutive_failures = CASE
                 WHEN last_sync_status = 'reauth_required' AND published_at >= now() - interval '7 days'
                 THEN 0 ELSE consecutive_failures END,
               metrics_next_sync_at = CASE
                 WHEN last_sync_status = 'reauth_required' AND published_at >= now() - interval '7 days'
                 THEN COALESCE(metrics_next_sync_at, now()) ELSE metrics_next_sync_at END,
               comments_next_sync_at = CASE
                 WHEN last_sync_status = 'reauth_required' AND published_at >= now() - interval '7 days'
                 THEN COALESCE(comments_next_sync_at, now()) ELSE comments_next_sync_at END,
               updated_at = now()
         WHERE workspace_id = $1 AND channel_account_id = $2
      `, [workspaceId, prior.id]);
      await client.query('RELEASE SAVEPOINT channel_account_revive');
      return { accountId: prior.id, disposition: 'existing' };
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT channel_account_revive');
      await client.query('RELEASE SAVEPOINT channel_account_revive');
      if (channelDatabaseErrorCode(error) === '23505'
        && (error as { constraint?: string })?.constraint === 'channel_accounts_active_fingerprint_uniq') {
        throw accountError(409, 'DESTINATION_ALREADY_BOUND', occupiedMessage);
      }
      throw error;
    }
  }

  private requireOwner(actor: AccountActor, attempt: AttemptRow) {
    if (attempt.initiating_actor_id !== actor.userId || attempt.initiating_session_id !== actor.jti) throw accountNotFound();
  }

  private async reserveUploadPostProfile(
    client: PoolClient,
    workspaceId: string,
    provider: ChannelProvider,
    newUsername: string,
  ): Promise<ProfileReservation> {
    const { rows: [existing] } = await client.query<{ id: string; username: string }>(`
      SELECT profile.id, profile.upstream_profile_username AS username
        FROM channels.upload_post_profiles AS profile
       WHERE profile.workspace_id = $1 AND profile.adapter = 'upload_post' AND profile.deleted_at IS NULL
         AND EXISTS (
           SELECT 1
             FROM channels.platform_authorization_upstream_mappings AS ready_mapping
            WHERE ready_mapping.workspace_id = profile.workspace_id
              AND ready_mapping.profile_id = profile.id
              AND ready_mapping.deleted_at IS NULL
              AND ready_mapping.profile_ready_at IS NOT NULL
         )
         AND NOT EXISTS (
           SELECT 1
             FROM channels.platform_authorization_upstream_mappings AS mapping
             JOIN channels.platform_authorizations AS page_auth
               ON page_auth.workspace_id = mapping.workspace_id
              AND page_auth.id = mapping.authorization_id
            WHERE mapping.workspace_id = profile.workspace_id
              AND mapping.profile_id = profile.id
              AND mapping.deleted_at IS NULL
              AND page_auth.provider = $2
         )
         -- Another platform may still have an old ready flag after a profile-wide 404.
         AND NOT EXISTS (
           SELECT 1
             FROM channels.platform_authorization_upstream_mappings AS unavailable
            WHERE unavailable.workspace_id = profile.workspace_id AND unavailable.profile_id = profile.id
              AND unavailable.profile_ready_at IS NULL AND (
                EXISTS (
                  SELECT 1 FROM channels.channel_accounts a
                   WHERE a.workspace_id = unavailable.workspace_id AND a.authorization_id = unavailable.authorization_id
                     AND a.status = 'disconnected'
                ) OR EXISTS (
                  SELECT 1 FROM channels.platform_account_connection_attempts prior
                   WHERE prior.workspace_id = unavailable.workspace_id AND prior.authorization_id = unavailable.authorization_id
                     AND prior.status = 'connected'
                )
              )
         )
         AND NOT EXISTS (
           SELECT 1
             FROM channels.platform_authorization_upstream_mappings AS cleanup_mapping
             JOIN channels.platform_authorizations AS cleanup_authorization
               ON cleanup_authorization.workspace_id = cleanup_mapping.workspace_id
              AND cleanup_authorization.id = cleanup_mapping.authorization_id
            WHERE cleanup_mapping.workspace_id = profile.workspace_id
              AND cleanup_mapping.profile_id = profile.id
              AND cleanup_mapping.deleted_at IS NULL
              AND cleanup_authorization.status = 'cleanup_pending'
         )
       ORDER BY profile.created_at, profile.id
       LIMIT 1
       FOR UPDATE OF profile
    `, [workspaceId, provider]);
    if (existing) return { ...existing, created: false };

    const { rows: [created] } = await client.query<{ id: string; username: string }>(`
      INSERT INTO channels.upload_post_profiles (workspace_id, adapter, upstream_profile_username)
      VALUES ($1, 'upload_post', $2)
      RETURNING id, upstream_profile_username AS username
    `, [workspaceId, newUsername]);
    return { ...created, created: true };
  }

  private async insertAttempt(client: PoolClient, actor: AccountActor, input: {
    id: string; authorizationId: string; key: string; requestHash: string; provider: ChannelProvider; accountId?: string;
  }): Promise<void> {
    await client.query(`
      INSERT INTO channels.platform_account_connection_attempts (
        workspace_id, id, authorization_id, provider, initiating_actor_id, initiating_session_id,
        idempotency_key, request_hash, expires_at, recovery_expires_at, reauthorize_account_id
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + interval '24 hours', now() + interval '24 hours', $9)
    `, [
      actor.workspaceId, input.id, input.authorizationId, input.provider, actor.userId, actor.jti,
      input.key, input.requestHash, input.accountId ?? null,
    ]);
  }
}
