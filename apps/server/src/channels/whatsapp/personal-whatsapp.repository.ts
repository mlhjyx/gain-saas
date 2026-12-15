import { Injectable, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ChannelDatabase, channelDatabaseErrorCode } from '../persistence/channel-database.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';

export type WhatsappAccountRow = {
  id: string;
  provider: string;
  display_name: string;
  status: string;
  health_status: string;
  risk_status: string;
  capability_version: string;
  resource_version: string;
  unbind_requested_at: Date | null;
  unbound_at: Date | null;
  external_identifier: string | null;
  connection_generation: string;
  chatwoot_inbox_id: string | null;
};

export type WhatsappSessionRow = {
  workspace_id: string;
  channel_account_id: string;
  generation: string;
  status: string;
  qr_expires_at: Date | null;
  connected_at: Date | null;
  disconnected_at: Date | null;
  revoked_at: Date | null;
  close_reason: string | null;
};

export type WhatsappWorkspaceContext = {
  status: string;
  personal_whatsapp_enabled: boolean;
  chat_provisioning_state: string;
  chatwoot_account_id: string | null;
  chatwoot_token_cipher: string | null;
  chatwoot_inbox_id: string | null;
};

const accountColumns = `id, provider, display_name, status, health_status, risk_status, capability_version,
  resource_version, unbind_requested_at, unbound_at, external_identifier,
  connection_generation::text, chatwoot_inbox_id::text`;

const sessionColumns = `workspace_id, channel_account_id, generation::text, status, qr_expires_at,
  connected_at, disconnected_at, revoked_at, close_reason`;

export type WhatsappPublicAccountSnapshot = {
  id: string;
  provider: 'whatsapp';
  displayName: string;
  connectionStatus: string;
  healthStatus: string;
  riskStatus: string;
  externalIdentifier: string | null;
  generation: number;
  resourceVersion: number;
  unbindPending: boolean;
};

export type ConnectOutcome =
  | { kind: 'connected'; account: WhatsappAccountRow }
  | { kind: 'occupied' }
  | { kind: 'mismatch' }
  | { kind: 'stale' };

@Injectable()
export class PersonalWhatsappRepository {
  private readonly logger = new Logger(PersonalWhatsappRepository.name);

  constructor(private readonly database: ChannelDatabase) {}

  async workspaceContext(workspaceId: string): Promise<WhatsappWorkspaceContext | null> {
    const workspace = channelWorkspaceId(workspaceId);
    if (!workspace || !this.database.configured) return null;
    const { rows: [row] } = await this.database.query<WhatsappWorkspaceContext>(`
      SELECT status, personal_whatsapp_enabled, chat_provisioning_state,
             chatwoot_account_id::text, chatwoot_token_cipher, chatwoot_inbox_id::text
        FROM channels.workspace_bindings WHERE workspace_id = $1
    `, [workspace]);
    return row ?? null;
  }

  async list(workspaceId: string): Promise<WhatsappAccountRow[]> {
    if (!this.database.configured) return [];
    const { rows } = await this.database.query<WhatsappAccountRow>(`
      SELECT ${accountColumns}
        FROM channels.channel_accounts
       WHERE workspace_id = $1 AND provider = 'whatsapp' AND unbound_at IS NULL
       ORDER BY created_at DESC, id
    `, [workspaceId]);
    return rows;
  }

  async providerOf(workspaceId: string, accountId: string): Promise<string | null> {
    if (!this.database.configured) return null;
    const { rows: [row] } = await this.database.query<{ provider: string }>(`
      SELECT provider FROM channels.channel_accounts WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, accountId]);
    return row?.provider ?? null;
  }

  async get(workspaceId: string, accountId: string): Promise<WhatsappAccountRow | null> {
    if (!this.database.configured) return null;
    const { rows: [row] } = await this.database.query<WhatsappAccountRow>(`
      SELECT ${accountColumns} FROM channels.channel_accounts
       WHERE workspace_id = $1 AND id = $2 AND provider = 'whatsapp'
    `, [workspaceId, accountId]);
    return row ?? null;
  }

  async create(workspaceId: string, actorId: string, displayName: string): Promise<WhatsappAccountRow> {
    return this.database.transaction(async (client) => {
      await this.lockBinding(client, workspaceId);
      const { rows: [row] } = await client.query<WhatsappAccountRow>(`
        INSERT INTO channels.channel_accounts
          (workspace_id, provider, execution_adapter, capability_version, display_name,
           status, risk_status, health_status)
        VALUES ($1, 'whatsapp', 'personal_bridge', 'whatsapp-chat-v1', $2, 'pending', 'non_official_risk', 'unavailable')
        RETURNING ${accountColumns}
      `, [workspaceId, displayName]);
      await this.audit(client, workspaceId, actorId, 'personal_whatsapp.account_created', row.id);
      return row;
    });
  }

  /**
   * 发起扫码会话：锁定账号，递增连接世代并关闭旧的未撤销会话。
   */
  async beginSession(
    workspaceId: string,
    accountId: string,
    actorId: string,
    action: 'connect' | 'rescan',
  ): Promise<{ account: WhatsappAccountRow; generation: number; priorGeneration: number }> {
    return this.database.transaction(async (client) => {
      await this.lockBinding(client, workspaceId);
      const account = await this.lockAccount(client, workspaceId, accountId);
      if (account.unbound_at || account.unbind_requested_at || account.status === 'disabled') {
        throw new Error('PERSONAL_WHATSAPP_ACCOUNT_UNBOUND');
      }
      const priorGeneration = Number(account.connection_generation);
      const generation = priorGeneration + 1;
      await client.query(`
        UPDATE channels.channel_device_sessions
           SET status = 'closed', revoked_at = now(), close_reason = $3, updated_at = now()
         WHERE workspace_id = $1 AND channel_account_id = $2 AND revoked_at IS NULL
      `, [workspaceId, accountId, action === 'rescan' ? 'rescan' : 'logout']);
      await client.query(`
        INSERT INTO channels.channel_device_sessions
          (workspace_id, channel_account_id, generation, status)
        VALUES ($1, $2, $3, 'starting')
      `, [workspaceId, accountId, generation]);
      const { rows: [updated] } = await client.query<WhatsappAccountRow>(`
        UPDATE channels.channel_accounts
           SET connection_generation = $3, status = 'pending', health_status = 'unavailable',
               resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2
        RETURNING ${accountColumns}
      `, [workspaceId, accountId, generation]);
      await this.audit(client, workspaceId, actorId, `personal_whatsapp.${action}_requested`, accountId);
      return { account: updated, generation, priorGeneration };
    });
  }

  async recordSessionStatus(
    workspaceId: string,
    accountId: string,
    generation: number,
    patch: { status: 'starting' | 'awaiting_qr' | 'error' | 'disconnected'; qrExpiresAt?: Date | null },
  ): Promise<void> {
    await this.database.query(`
      UPDATE channels.channel_device_sessions
         SET status = $4,
             qr_expires_at = COALESCE($5, qr_expires_at),
             updated_at = now()
       WHERE workspace_id = $1 AND channel_account_id = $2 AND generation = $3
         AND revoked_at IS NULL AND status IN ('starting', 'awaiting_qr')
    `, [workspaceId, accountId, generation, patch.status, patch.qrExpiresAt ?? null]);
  }

  /**
   * 连接成功后落私有设备身份：指纹全局唯一（活动账号），冲突只返回占用状态。
   * 指纹由服务层用受管密钥对 E.164 计算，数据库不存号码。
   */
  async connect(
    workspaceId: string,
    accountId: string,
    generation: number,
    actorId: string,
    identity: { resourceVersion: string; fingerprint: string; keyVersion: number; masked: string; displayName: string },
  ): Promise<ConnectOutcome> {
    return this.database.transaction(async (client) => {
      await this.lockBinding(client, workspaceId);
      const account = await this.lockAccount(client, workspaceId, accountId);
      if (account.unbound_at || account.unbind_requested_at || account.status === 'disabled'
        || Number(account.connection_generation) !== generation || account.resource_version !== identity.resourceVersion) {
        return { kind: 'stale' };
      }
      const { rows: [session] } = await client.query(`
        SELECT generation FROM channels.channel_device_sessions
         WHERE workspace_id = $1 AND channel_account_id = $2 AND generation = $3
           AND revoked_at IS NULL AND status <> 'closed' FOR UPDATE
      `, [workspaceId, accountId, generation]);
      if (!session) return { kind: 'stale' };
      // 重扫只恢复原号码。禁止把另一个号码接到原账号的收件箱和历史会话。
      if (account.account_fingerprint ? account.account_fingerprint !== identity.fingerprint : account.chatwoot_inbox_id) {
        await client.query(`
          UPDATE channels.channel_device_sessions
             SET status = 'closed', revoked_at = now(), close_reason = 'rescan', updated_at = now()
           WHERE workspace_id = $1 AND channel_account_id = $2 AND generation = $3
        `, [workspaceId, accountId, generation]);
        await client.query(`
          UPDATE channels.channel_accounts
             SET status = 'action_required', health_status = 'unavailable',
                 resource_version = resource_version + 1, updated_at = now()
           WHERE workspace_id = $1 AND id = $2
        `, [workspaceId, accountId]);
        await this.audit(client, workspaceId, actorId, 'personal_whatsapp.identity_rejected', accountId, 'DEVICE_IDENTITY_MISMATCH');
        return { kind: 'mismatch' };
      }
      const { rows: [conflict] } = await client.query<{ id: string }>(`
        SELECT id FROM channels.channel_accounts
         WHERE provider = 'whatsapp' AND account_fingerprint = $1 AND unbound_at IS NULL
           AND NOT (workspace_id = $2 AND id = $3)
         LIMIT 1
      `, [identity.fingerprint, workspaceId, accountId]);
      const markOccupied = async (): Promise<ConnectOutcome> => {
        await client.query(`
          UPDATE channels.channel_device_sessions
             SET status = 'closed', revoked_at = now(), close_reason = 'occupied', updated_at = now()
           WHERE workspace_id = $1 AND channel_account_id = $2 AND revoked_at IS NULL
        `, [workspaceId, accountId]);
        await client.query(`
          UPDATE channels.channel_accounts
             SET status = 'disabled', health_status = 'unavailable', unbound_at = now(),
                 resource_version = resource_version + 1, updated_at = now()
           WHERE workspace_id = $1 AND id = $2
        `, [workspaceId, accountId]);
        await this.audit(client, workspaceId, actorId, 'personal_whatsapp.occupancy_rejected', accountId, 'CHANNEL_ACCOUNT_OCCUPIED');
        return { kind: 'occupied' };
      };
      if (conflict) {
        return markOccupied();
      }
      await client.query('SAVEPOINT personal_whatsapp_connect_apply');
      let restoredFromId: string | null = null;
      let restoredInboxId: string | null = null;
      try {
        if (!account.account_fingerprint && !account.chatwoot_inbox_id) {
          const { rows: [prior] } = await client.query<{ id: string; chatwoot_inbox_id: string | null }>(`
            SELECT id, chatwoot_inbox_id::text
              FROM channels.channel_accounts
             WHERE workspace_id = $1 AND provider = 'whatsapp'
               AND account_fingerprint = $2 AND unbound_at IS NOT NULL
               AND id <> $3
             ORDER BY unbound_at DESC, updated_at DESC
             LIMIT 1
             FOR UPDATE
          `, [workspaceId, identity.fingerprint, accountId]);
          if (prior) {
            restoredFromId = prior.id;
            restoredInboxId = prior.chatwoot_inbox_id;
            // 先释放旧解绑记录的唯一 Inbox 与指纹槽位，再转移给本次重连的新活动账号。
            await client.query(`
              UPDATE channels.channel_accounts
                 SET chatwoot_inbox_id = NULL,
                     account_fingerprint = NULL,
                     fingerprint_key_version = NULL,
                     resource_version = resource_version + 1,
                     updated_at = now()
               WHERE workspace_id = $1 AND id = $2
            `, [workspaceId, prior.id]);
          }
        }
        await client.query(`
          UPDATE channels.channel_device_sessions
             SET status = 'connected', connected_at = now(), qr_expires_at = NULL, updated_at = now()
           WHERE workspace_id = $1 AND channel_account_id = $2 AND generation = $3
        `, [workspaceId, accountId, generation]);
        await client.query(`
          UPDATE channels.channel_accounts
             SET status = 'connected', health_status = 'healthy',
                 display_name = $4, external_identifier = $5,
                 account_fingerprint = $6, fingerprint_key_version = $7,
                 chatwoot_inbox_id = COALESCE($8::bigint, chatwoot_inbox_id),
                 resource_version = resource_version + 1, updated_at = now()
           WHERE workspace_id = $1 AND id = $2 AND connection_generation = $3
        `, [workspaceId, accountId, generation, identity.displayName, identity.masked,
          identity.fingerprint, identity.keyVersion, restoredInboxId]);
        if (restoredFromId) {
          // 迁移同工作空间历史会话、联系人和个人对话映射到新活动账号（chat_platform_deliveries 与 chat_conversation_peer_aliases 随外键级联）。
          // 首次重绑前若 origin_channel_account_id 为空则补填原账号，之后重绑不再覆写；
          // 刻意保留 chat_conversations.updated_at 原排序时间，避免重绑后所有会话落到同一时间戳影响列表排序与翻页。
          await client.query(`
            UPDATE channels.chat_conversations
               SET origin_channel_account_id = COALESCE(origin_channel_account_id, $2),
                   channel_account_id = $3,
                   resource_version = resource_version + 1
             WHERE workspace_id = $1 AND channel_account_id = $2
          `, [workspaceId, restoredFromId, accountId]);
          await client.query(`
            UPDATE channels.personal_conversations
               SET channel_id = $3, updated_at = now()
             WHERE workspace_id = $1 AND channel_id = $2
          `, [workspaceId, restoredFromId, accountId]);
          await client.query(`
            UPDATE channels.chat_participants
               SET channel_account_id = $3, resource_version = resource_version + 1, updated_at = now()
             WHERE workspace_id = $1 AND channel_account_id = $2
          `, [workspaceId, restoredFromId, accountId]);
          await client.query(`
            INSERT INTO channels.channel_account_rebind_links
              (workspace_id, previous_account_id, current_account_id, account_fingerprint, proof_kind)
            VALUES ($1, $2, $3, $4, 'verified_same_fingerprint')
            ON CONFLICT (workspace_id, previous_account_id) DO UPDATE
              SET current_account_id = EXCLUDED.current_account_id,
                  account_fingerprint = EXCLUDED.account_fingerprint,
                  proof_kind = EXCLUDED.proof_kind,
                  migrated_at = now()
          `, [workspaceId, restoredFromId, accountId, identity.fingerprint]);
          await client.query(`
            UPDATE channels.channel_account_rebind_links
               SET current_account_id = $3, migrated_at = now()
             WHERE workspace_id = $1
               AND current_account_id = $2
               AND previous_account_id <> $3
               AND account_fingerprint = $4
               AND proof_kind = 'verified_same_fingerprint'
          `, [workspaceId, restoredFromId, accountId, identity.fingerprint]);
          await this.audit(client, workspaceId, actorId, 'personal_whatsapp.history_restored', accountId);
        }
        await client.query('RELEASE SAVEPOINT personal_whatsapp_connect_apply');
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT personal_whatsapp_connect_apply');
        await client.query('RELEASE SAVEPOINT personal_whatsapp_connect_apply');
        if (channelDatabaseErrorCode(error) === '23505'
          && (error as { constraint?: string })?.constraint === 'channel_accounts_active_fingerprint_uniq') {
          return markOccupied();
        }
        throw error;
      }
      const { rows: [updated] } = await client.query<WhatsappAccountRow>(`
        SELECT ${accountColumns} FROM channels.channel_accounts WHERE workspace_id = $1 AND id = $2
      `, [workspaceId, accountId]);
      await this.audit(client, workspaceId, actorId, 'personal_whatsapp.connected', accountId);
      return { kind: 'connected', account: updated };
    });
  }

  async markStatus(
    workspaceId: string,
    accountId: string,
    actorId: string,
    input: { generation: number; resourceVersion?: string; status: 'pending' | 'disconnected' | 'action_required' | 'disabled'; health: 'healthy' | 'degraded' | 'unavailable'; action: string; closeReason?: string },
  ): Promise<WhatsappAccountRow> {
    return this.database.transaction(async (client) => {
      await this.lockBinding(client, workspaceId);
      const account = await this.lockAccount(client, workspaceId, accountId);
      if (account.unbound_at || account.unbind_requested_at || account.status === 'disabled'
        || Number(account.connection_generation) !== input.generation
        || (input.resourceVersion !== undefined && account.resource_version !== input.resourceVersion)) {
        throw new Error('PERSONAL_WHATSAPP_STALE_STATUS');
      }
      if (!input.closeReason) {
        const session = await client.query(`
          UPDATE channels.channel_device_sessions
             SET status = $4, disconnected_at = CASE WHEN $4 = 'disconnected' THEN now() ELSE disconnected_at END,
                 updated_at = now()
           WHERE workspace_id = $1 AND channel_account_id = $2 AND generation = $3 AND revoked_at IS NULL
        `, [workspaceId, accountId, input.generation,
          input.status === 'disconnected' ? 'disconnected' : input.status === 'pending' ? 'awaiting_qr' : 'error']);
        if (!session.rowCount) throw new Error('PERSONAL_WHATSAPP_STALE_STATUS');
      } else {
        await client.query(`
          UPDATE channels.channel_device_sessions
             SET status = 'closed', revoked_at = now(), close_reason = $3, updated_at = now()
           WHERE workspace_id = $1 AND channel_account_id = $2 AND revoked_at IS NULL
        `, [workspaceId, accountId, input.closeReason]);
      }
      const { rows: [updated] } = await client.query<WhatsappAccountRow>(`
        UPDATE channels.channel_accounts
           SET status = $3, health_status = $4,
               resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2 AND unbound_at IS NULL
        RETURNING ${accountColumns}
      `, [workspaceId, accountId, input.status, input.health]);
      if (!updated) throw new Error('PERSONAL_WHATSAPP_ACCOUNT_UNBOUND');
      await this.audit(client, workspaceId, actorId, input.action, account.id);
      return updated;
    });
  }

  async requestUnbind(
    workspaceId: string,
    accountId: string,
    actorId: string,
    guard?: { expectedResourceVersion?: number; idempotencyKey?: string; requestHash?: string },
  ): Promise<
    | { kind: 'not_found' }
    | { kind: 'version_conflict' }
    | { kind: 'idempotency_conflict' }
    | { kind: 'replayed'; snapshot: WhatsappPublicAccountSnapshot }
    | { kind: 'accepted'; account: WhatsappAccountRow }
  > {
    return this.database.transaction(async (client) => {
      await this.lockBinding(client, workspaceId);
      if (guard?.idempotencyKey && guard.requestHash) {
        const { rows: [replay] } = await client.query<{
          request_hash: string; result_summary: { snapshot?: WhatsappPublicAccountSnapshot };
        }>(`
          SELECT request_hash, result_summary
            FROM channels.idempotency_records
           WHERE workspace_id = $1 AND operation = 'personal_whatsapp.unbind' AND idempotency_key = $2
        `, [workspaceId, guard.idempotencyKey]);
        if (replay) {
          if (replay.request_hash !== guard.requestHash) return { kind: 'idempotency_conflict' };
          if (replay.result_summary.snapshot) return { kind: 'replayed', snapshot: replay.result_summary.snapshot };
        }
      }
      const { rows: [account] } = await client.query<WhatsappAccountRow & { account_fingerprint: string | null }>(`
        SELECT ${accountColumns}, account_fingerprint FROM channels.channel_accounts
         WHERE workspace_id = $1 AND id = $2 AND provider = 'whatsapp' FOR UPDATE
      `, [workspaceId, accountId]);
      if (!account || account.unbound_at) return { kind: 'not_found' };
      if (account.unbind_requested_at) return { kind: 'accepted', account };
      if (guard?.expectedResourceVersion !== undefined
        && Number(account.resource_version) !== guard.expectedResourceVersion) {
        return { kind: 'version_conflict' };
      }
      await client.query(`
        UPDATE channels.channel_device_sessions
           SET status = 'closed', revoked_at = now(), close_reason = 'unbind', updated_at = now()
         WHERE workspace_id = $1 AND channel_account_id = $2 AND revoked_at IS NULL
      `, [workspaceId, accountId]);
      const { rows: [updated] } = await client.query<WhatsappAccountRow>(`
        UPDATE channels.channel_accounts
           SET unbind_requested_at = COALESCE(unbind_requested_at, now()),
               status = 'disabled', health_status = 'unavailable',
               connection_generation = connection_generation + 1,
               resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2
        RETURNING ${accountColumns}
      `, [workspaceId, accountId]);
      await this.audit(client, workspaceId, actorId, 'personal_whatsapp.unbind_requested', account.id);
      if (guard?.idempotencyKey && guard.requestHash && updated) {
        const snapshot = {
          id: updated.id,
          provider: 'whatsapp',
          displayName: updated.display_name,
          connectionStatus: updated.status,
          healthStatus: updated.health_status,
          riskStatus: updated.risk_status,
          externalIdentifier: updated.external_identifier,
          generation: Number(updated.connection_generation),
          resourceVersion: Number(updated.resource_version),
          unbindPending: updated.unbind_requested_at !== null,
        };
        await client.query(`
          INSERT INTO channels.idempotency_records
            (workspace_id, operation, idempotency_key, request_hash, resource_type, resource_id, result_summary)
          VALUES ($1, 'personal_whatsapp.unbind', $2, $3, 'channel_account', $4, $5::jsonb)
          ON CONFLICT (workspace_id, operation, idempotency_key) DO NOTHING
        `, [workspaceId, guard.idempotencyKey, guard.requestHash, updated.id, JSON.stringify({ snapshot })]);
      }
      return { kind: 'accepted', account: updated! };
    });
  }

  async completeUnbind(workspaceId: string, accountId: string, actorId: string): Promise<WhatsappAccountRow | null> {
    return this.database.transaction(async (client) => {
      await client.query(`
        SELECT workspace_id FROM channels.workspace_bindings WHERE workspace_id = $1 FOR UPDATE
      `, [workspaceId]);
      const { rows: [account] } = await client.query<WhatsappAccountRow>(`
        SELECT ${accountColumns} FROM channels.channel_accounts
         WHERE workspace_id = $1 AND id = $2 AND provider = 'whatsapp' FOR UPDATE
      `, [workspaceId, accountId]);
      if (!account || account.unbound_at) return account ?? null;
      await client.query(`
        UPDATE channels.channel_device_sessions
           SET status = 'closed', revoked_at = now(), close_reason = 'unbind', updated_at = now()
         WHERE workspace_id = $1 AND channel_account_id = $2 AND revoked_at IS NULL
      `, [workspaceId, accountId]);
      const { rows: [updated] } = await client.query<WhatsappAccountRow>(`
        UPDATE channels.channel_accounts
           SET unbound_at = now(), unbind_requested_at = NULL,
               status = 'disabled', health_status = 'unavailable',
               resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2 AND unbound_at IS NULL
        RETURNING ${accountColumns}
      `, [workspaceId, accountId]);
      if (updated) {
        await this.audit(client, workspaceId, actorId, 'personal_whatsapp.unbound', account.id);
      }
      return updated ?? account;
    });
  }

  async listPendingUnbinds(limit = 5): Promise<Array<{ workspace_id: string; id: string }>> {
    if (!this.database.configured) return [];
    const { rows } = await this.database.query<{ workspace_id: string; id: string }>(`
      SELECT workspace_id, id
        FROM channels.channel_accounts
       WHERE provider = 'whatsapp' AND unbind_requested_at IS NOT NULL AND unbound_at IS NULL
       ORDER BY unbind_requested_at ASC, id
       LIMIT $1
    `, [limit]);
    return rows;
  }

  async clearInbox(workspaceId: string, accountId: string): Promise<void> {
    await this.database.query(`
      UPDATE channels.channel_accounts SET chatwoot_inbox_id = NULL, updated_at = now()
       WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, accountId]);
  }

  async recordInbox(
    workspaceId: string,
    accountId: string,
    inboxId: number,
    generation: number,
    expectedInboxId: number | null = null,
  ): Promise<void> {
    await this.database.transaction(async (client) => {
      await client.query(`
        SELECT workspace_id FROM channels.workspace_bindings WHERE workspace_id = $1 FOR UPDATE
      `, [workspaceId]);
      const updated = await client.query(`
        UPDATE channels.channel_accounts
           SET chatwoot_inbox_id = $3, resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2
           AND (chatwoot_inbox_id IS NULL OR ($5::bigint IS NOT NULL AND chatwoot_inbox_id = $5))
           AND connection_generation = $4 AND unbound_at IS NULL AND status = 'connected'
      `, [workspaceId, accountId, inboxId, generation, expectedInboxId]);
      // 当原 Chatwoot Inbox 被外部删除并替换为新 Inbox 时，清理绑定到失效 Inbox 的个人会话映射，
      // 并停用旧账号的对端别名映射，以便后续入站消息在新 Inbox 自动建立可用会话，同时历史 chat_conversations 保持只读可查。
      if (updated.rowCount === 1 && expectedInboxId !== null && expectedInboxId !== inboxId) {
        await client.query(`
          DELETE FROM channels.personal_conversations
           WHERE workspace_id = $1 AND channel_id = $2
        `, [workspaceId, accountId]);
        await client.query(`
          UPDATE channels.chat_conversation_peer_aliases
             SET active = false, updated_at = now()
           WHERE workspace_id = $1 AND channel_account_id = $2 AND active = true
        `, [workspaceId, accountId]);
      }
    });
  }

  /**
   * 返回同工作空间内通过 verified_same_fingerprint 连续重绑链关联的历史及当前账号 ID（绝不跨号、绝不跨空间）。
   */
  async listVerifiedAccountChain(workspaceId: string, accountId: string): Promise<string[]> {
    if (!this.database.configured) return [];
    const { rows } = await this.database.query<{ account_id: string }>(`
      WITH RECURSIVE seed AS (
        SELECT a.id,
               COALESCE(
                 a.account_fingerprint,
                 (SELECT l.account_fingerprint
                    FROM channels.channel_account_rebind_links AS l
                   WHERE l.workspace_id = a.workspace_id
                     AND l.previous_account_id = a.id
                     AND l.proof_kind = 'verified_same_fingerprint'
                   LIMIT 1)
               ) AS fingerprint
          FROM channels.channel_accounts AS a
         WHERE a.workspace_id = $1 AND a.id = $2
      ),
      chain(account_id, fingerprint, visited) AS (
        SELECT s.id, s.fingerprint, ARRAY[s.id]
          FROM seed AS s
        UNION
        SELECT CASE
                 WHEN link.previous_account_id = c.account_id THEN link.current_account_id
                 ELSE link.previous_account_id
               END AS account_id,
               link.account_fingerprint AS fingerprint,
               c.visited || CASE
                 WHEN link.previous_account_id = c.account_id THEN link.current_account_id
                 ELSE link.previous_account_id
               END
          FROM chain AS c
          JOIN channels.channel_account_rebind_links AS link
            ON link.workspace_id = $1
           AND link.proof_kind = 'verified_same_fingerprint'
           AND c.fingerprint IS NOT NULL
           AND link.account_fingerprint = c.fingerprint
           AND (link.previous_account_id = c.account_id OR link.current_account_id = c.account_id)
         WHERE NOT (
           (CASE
             WHEN link.previous_account_id = c.account_id THEN link.current_account_id
             ELSE link.previous_account_id
           END) = ANY(c.visited)
         )
           AND array_length(c.visited, 1) < 64
      )
      SELECT account_id
        FROM (SELECT DISTINCT account_id FROM chain) AS dedup
       ORDER BY (account_id = $2) DESC, account_id
    `, [workspaceId, accountId]);
    return rows.map((row) => row.account_id);
  }

  /**
   * 仅当两个账号在当前工作空间都有明确的业务号码指纹且彼此不同时，才能判定为换号（ACCOUNT_MISMATCH）；
   * 若任一账号缺少指纹或缺少同号重绑连续性记录，一律归类为缺少连续性证明（REBIND_PROOF_MISSING）。
   */
  async classifyAccountContinuityGap(
    workspaceId: string,
    currentAccountId: string,
    sourceAccountId: string,
  ): Promise<'ACCOUNT_MISMATCH' | 'REBIND_PROOF_MISSING'> {
    if (
      !this.database.configured
      || !/^[0-9a-f-]{36}$/i.test(currentAccountId)
      || !/^[0-9a-f-]{36}$/i.test(sourceAccountId)
    ) {
      return 'REBIND_PROOF_MISSING';
    }
    const { rows } = await this.database.query<{ account_id: string; fingerprint: string | null }>(`
      SELECT a.id AS account_id,
             COALESCE(
               a.account_fingerprint,
               (SELECT l.account_fingerprint
                  FROM channels.channel_account_rebind_links AS l
                 WHERE l.workspace_id = a.workspace_id
                   AND (l.previous_account_id = a.id OR l.current_account_id = a.id)
                   AND l.proof_kind = 'verified_same_fingerprint'
                 ORDER BY l.migrated_at DESC
                 LIMIT 1)
             ) AS fingerprint
        FROM channels.channel_accounts AS a
       WHERE a.workspace_id = $1
         AND a.id = ANY($2::uuid[])
    `, [workspaceId, [currentAccountId, sourceAccountId]]);
    const currentFp = rows.find((r) => r.account_id === currentAccountId)?.fingerprint ?? null;
    const sourceFp = rows.find((r) => r.account_id === sourceAccountId)?.fingerprint ?? null;
    if (currentFp && sourceFp && currentFp !== sourceFp) {
      return 'ACCOUNT_MISMATCH';
    }
    return 'REBIND_PROOF_MISSING';
  }

  private async lockBinding(client: PoolClient, workspaceId: string): Promise<void> {
    const { rows: [binding] } = await client.query(`
      SELECT status, personal_whatsapp_enabled, chat_provisioning_state
        FROM channels.workspace_bindings WHERE workspace_id = $1 FOR UPDATE
    `, [workspaceId]);
    if (!binding || binding.status !== 'active' || !binding.personal_whatsapp_enabled) {
      throw new Error('PERSONAL_WHATSAPP_NOT_ENABLED');
    }
  }

  private async lockAccount(client: PoolClient, workspaceId: string, accountId: string): Promise<WhatsappAccountRow & { account_fingerprint: string | null }> {
    const { rows: [row] } = await client.query<WhatsappAccountRow & { account_fingerprint: string | null }>(`
      SELECT ${accountColumns}, account_fingerprint FROM channels.channel_accounts
       WHERE workspace_id = $1 AND id = $2 AND provider = 'whatsapp' FOR UPDATE
    `, [workspaceId, accountId]);
    if (!row) throw new Error('PERSONAL_WHATSAPP_ACCOUNT_NOT_FOUND');
    return row;
  }

  private async audit(
    client: { query: (text: string, values?: readonly unknown[]) => Promise<unknown> },
    workspaceId: string,
    actorId: string,
    action: string,
    targetId: string,
    resultCode = 'OK',
  ): Promise<void> {
    await client.query(`
      INSERT INTO channels.audit_log (workspace_id, actor_id, action, target_id, result_code)
      VALUES ($1, $2, $3, $4, $5)
    `, [workspaceId, actorId, action, targetId, resultCode]);
  }
}
