import { Injectable, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ChannelDatabase, channelDatabaseErrorCode } from '../persistence/channel-database.js';
import type { AccountActor } from './account-access.service.js';
import { accountError, accountNotFound, accountStorageUnavailable, idempotencyConflict } from './channel-account-errors.js';
import { type AccountRow, auditAccount, publicAccount, publicAccountColumns, selectedAccount } from './channel-account.models.js';

type BoundAccount = AccountRow & {
  authorization_id: string;
  account_fingerprint: string;
  unbound_at: Date | null;
};

type AccountMutationOptions = {
  expectedResourceVersion?: number;
  idempotencyKey?: string;
  requestHash?: string;
};

type PublicAccountSnapshot = ReturnType<typeof publicAccount>;

type PrepareUnbindResult =
  | { replayed: true; snapshot: PublicAccountSnapshot }
  | { replayed: false; account: BoundAccount };

@Injectable()
export class ChannelAccountsRepository {
  private readonly logger = new Logger(ChannelAccountsRepository.name);

  constructor(private readonly database: ChannelDatabase) {}

  async list(workspaceId: string) {
    if (!this.database.configured) return [];
    try {
      const { rows } = await this.database.query<AccountRow>(`
        SELECT ${publicAccountColumns},
               (account.status IN ('disconnected', 'action_required') AND EXISTS (
                 SELECT 1 FROM channels.platform_authorization_upstream_mappings AS m
                  WHERE m.workspace_id = account.workspace_id AND m.authorization_id = account.authorization_id
                    AND m.adapter = 'upload_post' AND m.profile_ready_at IS NULL AND m.deleted_at IS NULL
               )) AS profile_missing
          FROM channels.channel_accounts AS account
         WHERE account.workspace_id = $1 AND account.unbound_at IS NULL
           AND (
             EXISTS (
               SELECT 1 FROM channels.workspace_bindings AS binding
               JOIN channels.platform_flags AS flag ON flag.workspace_id = binding.workspace_id
               WHERE binding.workspace_id = account.workspace_id AND binding.status = 'active'
                 AND binding.publishing_enabled AND flag.provider = account.provider AND flag.enabled
             )
             OR (
               account.provider = 'whatsapp' AND EXISTS (
                 SELECT 1 FROM channels.workspace_bindings AS binding
                 WHERE binding.workspace_id = account.workspace_id AND binding.status = 'active'
                   AND binding.personal_whatsapp_enabled
               )
             )
           )
         ORDER BY account.created_at DESC, account.id
      `, [workspaceId]);
      return rows.map(publicAccount);
    } catch (error) {
      this.logger.warn('渠道账号列表读取失败 ' + channelDatabaseErrorCode(error));
      throw accountStorageUnavailable();
    }
  }

  async reauthorizable(client: PoolClient, workspaceId: string, accountId: string) {
    const account = await this.lockAccount(client, workspaceId, accountId);
    if (account.unbound_at || account.unbind_requested_at || account.status === 'disabled') {
      throw accountError(409, 'ACCOUNT_NOT_CONNECTED', '该账号已停用或解绑');
    }
    return account;
  }

  async recordReauthorization(client: PoolClient, actor: AccountActor, account: BoundAccount, verified: boolean) {
    const status = verified ? 'connected' : 'action_required';
    const health = verified ? 'healthy' : 'degraded';
    await client.query(`
      UPDATE channels.channel_accounts
         SET status = $3, health_status = $4, resource_version = resource_version + 1, updated_at = now(),
             capabilities_checked_at = NULL, upstream_capabilities = '[]'::jsonb
       WHERE workspace_id = $1 AND id = $2
    `, [actor.workspaceId, account.id, status, health]);
    // One Facebook credential may own other working Pages. A failed Page proof is local to this target.
    if (verified || account.provider !== 'facebook') await client.query(`
      UPDATE channels.platform_authorizations
         SET status = $3, resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2
    `, [actor.workspaceId, account.authorization_id, status]);
    if (verified) {
      // Re-open only synchronization paused by expired authorization, within the normal sync window.
      await client.query(`
        UPDATE channels.post_sync_state AS state
           SET last_sync_status = 'pending', last_error_code = NULL, consecutive_failures = 0,
               lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL,
               metrics_next_sync_at = now(), comments_next_sync_at = now(), updated_at = now()
          FROM channels.publish_tasks AS task
         WHERE state.workspace_id = $1 AND state.channel_account_id = $2 AND state.last_sync_status = 'reauth_required'
           AND state.published_at >= now() - interval '7 days'
           AND task.workspace_id = state.workspace_id AND task.id = state.task_id AND task.status = 'succeeded'
           AND task.deleted_at IS NULL AND task.delete_state IS DISTINCT FROM 'deleting'
      `, [actor.workspaceId, account.id]);
    }
    await auditAccount(client, actor.workspaceId, actor.userId, account.provider + '.reauthorization.checked',
      account.id, verified ? 'OK' : 'DESTINATION_MISSING');
    return selectedAccount(client, actor.workspaceId, account.id);
  }

  async disable(client: PoolClient, actor: AccountActor, accountId: string, options?: AccountMutationOptions) {
    if (options?.idempotencyKey && options.requestHash) {
      const replay = await this.findIdempotentSnapshot(client, actor.workspaceId, 'channel_account.disable', options.idempotencyKey, options.requestHash);
      if (replay) return replay;
    }
    const account = await this.lockAccount(client, actor.workspaceId, accountId);
    if (account.unbound_at) throw accountNotFound();
    this.assertResourceVersion(account.resource_version, options?.expectedResourceVersion);
    if (account.status !== 'disabled') {
      await client.query(`
        UPDATE channels.channel_accounts
           SET status = 'disabled', health_status = 'unavailable',
               resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2
      `, [actor.workspaceId, accountId]);
      await auditAccount(client, actor.workspaceId, actor.userId, account.provider + '.account.disabled', accountId);
    }
    const snapshot = await selectedAccount(client, actor.workspaceId, accountId);
    if (options?.idempotencyKey && options.requestHash) {
      await this.recordIdempotentSnapshot(client, actor.workspaceId, 'channel_account.disable', options.idempotencyKey, options.requestHash, accountId, snapshot);
    }
    return snapshot;
  }

  async prepareUnbind(
    client: PoolClient,
    actor: AccountActor,
    accountId: string,
    options?: AccountMutationOptions,
  ): Promise<PrepareUnbindResult> {
    if (options?.idempotencyKey && options.requestHash) {
      const replay = await this.findIdempotentSnapshot(client, actor.workspaceId, 'channel_account.unbind', options.idempotencyKey, options.requestHash);
      if (replay) return { replayed: true, snapshot: replay };
    }
    const account = await this.lockAccount(client, actor.workspaceId, accountId);
    if (account.unbound_at || account.unbind_requested_at) {
      const snapshot = publicAccount(account);
      if (options?.idempotencyKey && options.requestHash) {
        await this.recordIdempotentSnapshot(client, actor.workspaceId, 'channel_account.unbind', options.idempotencyKey, options.requestHash, accountId, snapshot);
      }
      return { replayed: false, account };
    }
    this.assertResourceVersion(account.resource_version, options?.expectedResourceVersion);
    const { rows: [tasks] } = await client.query<{ active: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM channels.publish_tasks
         WHERE workspace_id = $1 AND channel_account_id = $2
           AND status IN ('queued', 'preparing', 'uploading', 'submitting', 'result_unknown')
      ) AS active
    `, [actor.workspaceId, account.id]);
    if (tasks.active) throw accountError(409, 'ACCOUNT_HAS_ACTIVE_TASKS', '该账号还有在途或待确认发布任务');

    const { rows: [group] } = await client.query<{ shared: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM channels.channel_accounts
         WHERE workspace_id = $1 AND authorization_id = $2 AND id <> $3 AND unbound_at IS NULL
      ) AS shared
    `, [actor.workspaceId, account.authorization_id, account.id]);
    if (group.shared) {
      await completeAccountUnbind(client, actor.workspaceId, [account.id]);
      await auditAccount(client, actor.workspaceId, actor.userId, account.provider + '.account.unbound', accountId);
      const updated = await this.lockAccount(client, actor.workspaceId, accountId);
      if (options?.idempotencyKey && options.requestHash) {
        await this.recordIdempotentSnapshot(client, actor.workspaceId, 'channel_account.unbind', options.idempotencyKey, options.requestHash, accountId, publicAccount(updated));
      }
      return { replayed: false, account: updated };
    }

    await client.query(`
      UPDATE channels.channel_accounts
         SET status = 'disabled', health_status = 'unavailable', unbind_requested_at = now(),
             resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2
    `, [actor.workspaceId, accountId]);
    await client.query(`
      UPDATE channels.platform_authorizations
         SET status = 'cleanup_pending', resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2
    `, [actor.workspaceId, account.authorization_id]);
    await auditAccount(client, actor.workspaceId, actor.userId, account.provider + '.account.unbind_requested', accountId);
    const updated = await this.lockAccount(client, actor.workspaceId, accountId);
    if (options?.idempotencyKey && options.requestHash) {
      await this.recordIdempotentSnapshot(client, actor.workspaceId, 'channel_account.unbind', options.idempotencyKey, options.requestHash, accountId, publicAccount(updated));
    }
    return { replayed: false, account: updated };
  }

  private assertResourceVersion(actual: string, expected?: number) {
    if (expected !== undefined && Number(actual) !== expected) {
      throw accountError(409, 'ACCOUNT_VERSION_CONFLICT', '渠道账号状态已变化，请刷新后再试');
    }
  }

  private async findIdempotentSnapshot(
    client: PoolClient,
    workspaceId: string,
    operation: string,
    key: string,
    requestHash: string,
  ): Promise<PublicAccountSnapshot | null> {
    const { rows: [replay] } = await client.query<{ request_hash: string; result_summary: { snapshot?: PublicAccountSnapshot } }>(`
      SELECT request_hash, result_summary
        FROM channels.idempotency_records
       WHERE workspace_id = $1 AND operation = $2 AND idempotency_key = $3
    `, [workspaceId, operation, key]);
    if (!replay) return null;
    if (replay.request_hash !== requestHash) throw idempotencyConflict();
    return replay.result_summary.snapshot ?? null;
  }

  private async recordIdempotentSnapshot(
    client: PoolClient,
    workspaceId: string,
    operation: string,
    key: string,
    requestHash: string,
    accountId: string,
    snapshot: PublicAccountSnapshot,
  ): Promise<void> {
    await client.query(`
      INSERT INTO channels.idempotency_records
        (workspace_id, operation, idempotency_key, request_hash, resource_type, resource_id, result_summary)
      VALUES ($1, $2, $3, $4, 'channel_account', $5, $6::jsonb)
      ON CONFLICT (workspace_id, operation, idempotency_key) DO NOTHING
    `, [workspaceId, operation, key, requestHash, accountId, JSON.stringify({ snapshot })]);
  }

  private async lockAccount(client: PoolClient, workspaceId: string, accountId: string) {
    const { rows: [account] } = await client.query<BoundAccount>(`
      SELECT ${publicAccountColumns}, authorization_id, account_fingerprint, unbound_at
        FROM channels.channel_accounts
       WHERE workspace_id = $1 AND id = $2
       FOR UPDATE
    `, [workspaceId, accountId]);
    if (!account) throw accountNotFound();
    return account;
  }
}

export async function completeAccountUnbind(client: PoolClient, workspaceId: string, accountIds: string[]) {
  if (!accountIds.length) return;
  await client.query(`
    UPDATE channels.platform_account_destination_mappings SET deleted_at = now(), updated_at = now()
     WHERE workspace_id = $1 AND channel_account_id = ANY($2::uuid[]) AND deleted_at IS NULL
  `, [workspaceId, accountIds]);
  await client.query(`
    UPDATE channels.channel_accounts
       SET status = 'disconnected', health_status = 'degraded', unbound_at = now(), unbind_requested_at = NULL,
           resource_version = resource_version + 1, updated_at = now()
     WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND unbound_at IS NULL
  `, [workspaceId, accountIds]);
}
