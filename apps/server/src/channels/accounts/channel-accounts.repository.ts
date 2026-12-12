import { Injectable, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ChannelDatabase, channelDatabaseErrorCode } from '../persistence/channel-database.js';
import type { AccountActor } from './account-access.service.js';
import { accountError, accountNotFound, accountStorageUnavailable } from './channel-account-errors.js';
import { type AccountRow, auditAccount, publicAccount, publicAccountColumns, selectedAccount } from './channel-account.models.js';

type BoundAccount = AccountRow & {
  authorization_id: string;
  account_fingerprint: string;
  unbound_at: Date | null;
};

@Injectable()
export class ChannelAccountsRepository {
  private readonly logger = new Logger(ChannelAccountsRepository.name);

  constructor(private readonly database: ChannelDatabase) {}

  async list(workspaceId: string) {
    if (!this.database.configured) return [];
    try {
      const { rows } = await this.database.query<AccountRow>(`
        SELECT ${publicAccountColumns}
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
         SET status = $3, health_status = $4, resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2
    `, [actor.workspaceId, account.id, status, health]);
    await client.query(`
      UPDATE channels.platform_authorizations
         SET status = $3, resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2
    `, [actor.workspaceId, account.authorization_id, status]);
    await auditAccount(client, actor.workspaceId, actor.userId, account.provider + '.reauthorization.checked',
      account.id, verified ? 'OK' : 'DESTINATION_MISSING');
    return selectedAccount(client, actor.workspaceId, account.id);
  }

  async disable(client: PoolClient, actor: AccountActor, accountId: string) {
    const account = await this.lockAccount(client, actor.workspaceId, accountId);
    if (account.unbound_at) throw accountNotFound();
    if (account.status !== 'disabled') {
      await client.query(`
        UPDATE channels.channel_accounts
           SET status = 'disabled', health_status = 'unavailable',
               resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2
      `, [actor.workspaceId, accountId]);
      await auditAccount(client, actor.workspaceId, actor.userId, account.provider + '.account.disabled', accountId);
    }
    return selectedAccount(client, actor.workspaceId, accountId);
  }

  async prepareUnbind(client: PoolClient, actor: AccountActor, accountId: string) {
    const account = await this.lockAccount(client, actor.workspaceId, accountId);
    if (account.unbound_at || account.unbind_requested_at) return account;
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
      return this.lockAccount(client, actor.workspaceId, accountId);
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
    return this.lockAccount(client, actor.workspaceId, accountId);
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
