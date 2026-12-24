import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ChannelDatabase } from '../persistence/channel-database.js';
import type { BridgeSendItemResult } from '../whatsapp/personal-whatsapp-bridge.client.js';

export type ClaimedCommand = {
  workspace_id: string;
  id: string;
  conversation_id: string;
  actor_id: string;
  content_cipher: string;
  connection_generation: string | null;
  reply_mode: string;
  quote_version_id: string | null;
  quote_dispatch_id: string | null;
  attempt_count: number;
};

export type CommandAttachment = {
  id: string;
  object_key: string;
  filename: string;
  mime_type: string;
  byte_length: string;
  sha256: string;
};

export type ClaimedDelivery = {
  workspace_id: string;
  id: string;
  channel_account_id: string;
  conversation_id: string;
  message_id: string;
  command_id: string | null;
  quote_dispatch_id: string | null;
  connection_generation: string | null;
  attempt_count: number;
};

export type DeliveryMessageView = {
  id: string;
  conversation_id: string;
  chatwoot_message_id: string;
  delivery_status: string;
  resource_version: string;
};

export type PrecreateDeliveryItemInput = {
  itemIndex: number;
  itemKind: 'text' | 'image' | 'audio' | 'video' | 'document';
  commandAttachmentId?: string | null;
  filename?: string | null;
  mimeType?: string | null;
  sha256?: string | null;
};

@Injectable()
export class ChatDeliveryRepository {
  constructor(private readonly database: ChannelDatabase) {}

  // Keep the pre-submit phase, but stop the worker heartbeat from renewing
  // the lease. The normal expired-lease claim path can then resume this row.
  async deferCommand(workspaceId: string, id: string, workerId: string, attempt: number,
    reason: 'CONTENT_EVIDENCE_UNAVAILABLE' | 'CHAT_SUBMISSION_CHECK_UNAVAILABLE' = 'CONTENT_EVIDENCE_UNAVAILABLE',
  ): Promise<boolean> {
    const { rowCount } = await this.database.query(`
      UPDATE channels.chat_commands
         SET lease_owner = NULL, heartbeat_at = NULL, lease_expires_at = now() + interval '30 seconds',
             error_code = $5, updated_at = now(), resource_version = resource_version + 1
       WHERE workspace_id = $1 AND id = $2 AND lease_owner = $3 AND attempt_count = $4
         AND status = 'processing' AND submission_started_at IS NULL AND lease_expires_at > clock_timestamp()
    `, [workspaceId, id, workerId, attempt, reason]);
    return rowCount === 1;
  }

  async deferDelivery(workspaceId: string, id: string, workerId: string, attempt: number,
    reason: 'CONTENT_EVIDENCE_UNAVAILABLE' | 'CHAT_SUBMISSION_CHECK_UNAVAILABLE' = 'CONTENT_EVIDENCE_UNAVAILABLE',
  ): Promise<boolean> {
    const { rowCount } = await this.database.query(`
      UPDATE channels.chat_platform_deliveries
         SET lease_owner = NULL, heartbeat_at = NULL, lease_expires_at = now() + interval '30 seconds',
             error_code = $5, updated_at = now(), resource_version = resource_version + 1
       WHERE workspace_id = $1 AND id = $2 AND lease_owner = $3 AND attempt_count = $4
         AND status = 'preparing' AND submission_started_at IS NULL AND lease_expires_at > clock_timestamp()
    `, [workspaceId, id, workerId, attempt, reason]);
    return rowCount === 1;
  }

  async claimCommand(workerId: string, leaseSeconds = 90): Promise<ClaimedCommand | null> {
    const { rows: [row] } = await this.database.query<ClaimedCommand>(`
      WITH candidate AS (
        SELECT workspace_id, id FROM channels.chat_commands
         WHERE submission_started_at IS NULL
           AND (status = 'queued' OR (status = 'processing' AND lease_expires_at < now()))
         ORDER BY created_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED
      )
      UPDATE channels.chat_commands AS command
         SET status = 'processing', lease_owner = $1, error_code = NULL,
             lease_expires_at = now() + ($2 || ' seconds')::interval,
             heartbeat_at = now(), attempt_count = attempt_count + 1, updated_at = now()
        FROM candidate
       WHERE command.workspace_id = candidate.workspace_id AND command.id = candidate.id
       RETURNING command.workspace_id, command.id, command.conversation_id,
                 command.actor_id, command.content_cipher, command.connection_generation::text,
                 command.reply_mode, command.quote_version_id, command.quote_dispatch_id,
                 command.attempt_count
    `, [workerId, leaseSeconds]);
    return row ?? null;
  }

  async commandAttachments(workspaceId: string, commandId: string): Promise<CommandAttachment[]> {
    const { rows } = await this.database.query<CommandAttachment>(`
      SELECT id, object_key, filename, mime_type, byte_length::text, sha256
        FROM channels.chat_command_attachments
       WHERE workspace_id = $1 AND command_id = $2 AND cleanup_status = 'staged'
       ORDER BY position
    `, [workspaceId, commandId]);
    return rows;
  }

  /** 读取命令提交时记录的全部附件元数据（不受 staging cleanup_status 影响，供出站投递准确还原 MIME 与原名）。 */
  async commandAttachmentsAll(workspaceId: string, commandId: string): Promise<CommandAttachment[]> {
    const { rows } = await this.database.query<CommandAttachment>(`
      SELECT id, object_key, filename, mime_type, byte_length::text, sha256
        FROM channels.chat_command_attachments
       WHERE workspace_id = $1 AND command_id = $2
       ORDER BY position
    `, [workspaceId, commandId]);
    return rows;
  }

  async conversationCanonicalPeerHints(workspaceId: string, conversationId: string): Promise<{
    pnJid: string | null;
    lidJid: string | null;
    personalSender: string | null;
  }> {
    const { rows: [row] } = await this.database.query<{
      pn_jid: string | null;
      lid_jid: string | null;
      personal_sender: string | null;
    }>(`
      SELECT pn_alias.alias_value AS pn_jid,
             lid_alias.alias_value AS lid_jid,
             personal.sender_identifier AS personal_sender
        FROM channels.chat_conversations AS conversation
        LEFT JOIN LATERAL (
          SELECT alias_value FROM channels.chat_conversation_peer_aliases AS a
           WHERE a.workspace_id = conversation.workspace_id
             AND a.conversation_id = conversation.id
             AND a.active = true AND a.alias_kind = 'pn_jid'
           ORDER BY a.updated_at DESC LIMIT 1
        ) AS pn_alias ON true
        LEFT JOIN LATERAL (
          SELECT alias_value FROM channels.chat_conversation_peer_aliases AS a
           WHERE a.workspace_id = conversation.workspace_id
             AND a.conversation_id = conversation.id
             AND a.active = true AND a.alias_kind = 'lid_jid'
           ORDER BY a.updated_at DESC LIMIT 1
        ) AS lid_alias ON true
        LEFT JOIN LATERAL (
          SELECT sender_identifier FROM channels.personal_conversations AS p
           WHERE p.workspace_id = conversation.workspace_id
             AND p.channel_id = conversation.channel_account_id
             AND p.chatwoot_conversation_id = conversation.chatwoot_conversation_id
           ORDER BY p.updated_at DESC LIMIT 1
        ) AS personal ON true
       WHERE conversation.workspace_id = $1 AND conversation.id = $2
    `, [workspaceId, conversationId]);
    return {
      pnJid: row?.pn_jid ?? null,
      lidJid: row?.lid_jid ?? null,
      personalSender: row?.personal_sender ?? null,
    };
  }

  async commandPeer(workspaceId: string, conversationId: string): Promise<string | null> {
    const { rows: [row] } = await this.database.query<{ sender_identifier: string | null }>(`
      SELECT personal.sender_identifier
        FROM channels.chat_conversations AS conversation
        JOIN channels.personal_conversations AS personal
          ON personal.workspace_id = conversation.workspace_id
         AND personal.channel_id = conversation.channel_account_id
         AND personal.chatwoot_conversation_id = conversation.chatwoot_conversation_id
       WHERE conversation.workspace_id = $1 AND conversation.id = $2
       ORDER BY personal.updated_at DESC LIMIT 1
    `, [workspaceId, conversationId]);
    return row?.sender_identifier ?? null;
  }

  async conversationUpstream(workspaceId: string, conversationId: string): Promise<{ chatwoot_conversation_id: string; channel_account_id: string } | null> {
    const { rows: [row] } = await this.database.query<{ chatwoot_conversation_id: string; channel_account_id: string }>(`
      SELECT chatwoot_conversation_id::text, channel_account_id
        FROM channels.chat_conversations WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, conversationId]);
    return row ?? null;
  }

  /** Both handoffs use the original command, never a later webhook or a replacement employee. */
  async lockSubmissionCommand(client: PoolClient, input: {
    workspaceId: string; commandId: string; actorId: string; conversationId: string;
    channelAccountId: string; generation: number; status: 'processing' | 'accepted';
  }): Promise<Date | null> {
    const { rows: [command] } = await client.query<{ created_at: Date }>(`
      SELECT command.created_at
        FROM channels.chat_commands AS command
        JOIN channels.chat_conversations AS conversation
          ON conversation.workspace_id = command.workspace_id AND conversation.id = command.conversation_id
        JOIN channels.workspace_bindings AS binding ON binding.workspace_id = command.workspace_id
        JOIN channels.channel_accounts AS account
          ON account.workspace_id = conversation.workspace_id AND account.id = conversation.channel_account_id
        JOIN channels.channel_device_sessions AS session
          ON session.workspace_id = account.workspace_id AND session.channel_account_id = account.id
         AND session.generation = account.connection_generation AND session.revoked_at IS NULL
       WHERE command.workspace_id = $1 AND command.id = $2 AND command.actor_id = $3
         AND command.conversation_id = $4 AND account.id = $5 AND account.connection_generation = $6
         AND command.connection_generation = account.connection_generation AND command.status = $7
         AND binding.status = 'active' AND binding.chat_provisioning_state = 'active'
         AND account.provider = 'whatsapp' AND account.execution_adapter = 'personal_bridge'
         AND account.unbound_at IS NULL AND account.unbind_requested_at IS NULL
         AND account.status = 'connected' AND session.status = 'connected'
       FOR SHARE OF command, conversation, account, session
    `, [input.workspaceId, input.commandId, input.actorId, input.conversationId,
      input.channelAccountId, input.generation, input.status]);
    return command?.created_at ?? null;
  }

  async markCommandSubmissionStartedInTransaction(
    client: { query: (sql: string, params: unknown[]) => Promise<{ rowCount: number | null }> },
    workspaceId: string, commandId: string, workerId: string, attemptCount: number,
  ): Promise<boolean> {
    const result = await client.query(`
      UPDATE channels.chat_commands
         SET submission_started_at = now(), status = 'processing', heartbeat_at = now(), updated_at = now()
       WHERE workspace_id = $1 AND id = $2 AND lease_owner = $3 AND attempt_count = $4
         AND status = 'processing' AND submission_started_at IS NULL AND lease_expires_at > clock_timestamp()
    `, [workspaceId, commandId, workerId, attemptCount]);
    return result.rowCount === 1;
  }

  async markCommandSubmissionStarted(workspaceId: string, commandId: string, workerId: string, attemptCount: number): Promise<boolean> {
    const { rowCount } = await this.database.query(`
      UPDATE channels.chat_commands
         SET submission_started_at = now(), status = 'processing', heartbeat_at = now(), updated_at = now()
       WHERE workspace_id = $1 AND id = $2 AND lease_owner = $3 AND attempt_count = $4
         AND status = 'processing' AND submission_started_at IS NULL
         AND lease_expires_at > now()
    `, [workspaceId, commandId, workerId, attemptCount]);
    return rowCount === 1;
  }

  async markCommandAccepted(workspaceId: string, commandId: string, workerId: string, attemptCount: number, upstreamMessageId: number): Promise<boolean> {
    const { rowCount } = await this.database.query(`
      UPDATE channels.chat_commands
         SET status = 'accepted', upstream_message_id = $5, accepted_at = now(),
             lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
             resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2 AND lease_owner = $3 AND attempt_count = $4
         AND status = 'processing' AND submission_started_at IS NOT NULL AND lease_expires_at > now()
    `, [workspaceId, commandId, workerId, attemptCount, upstreamMessageId]);
    return rowCount === 1;
  }

  async markCommandFailed(workspaceId: string, commandId: string, workerId: string, attemptCount: number, errorCode: string): Promise<boolean> {
    const { rowCount } = await this.database.query(`
      UPDATE channels.chat_commands
         SET status = 'failed', error_code = $5, lease_owner = NULL, lease_expires_at = NULL,
             heartbeat_at = NULL, resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2 AND lease_owner = $3 AND attempt_count = $4
         AND status = 'processing' AND submission_started_at IS NULL AND lease_expires_at > clock_timestamp()
    `, [workspaceId, commandId, workerId, attemptCount, errorCode]);
    return rowCount === 1;
  }

  async markCommandResultUnknown(workspaceId: string, commandId: string, workerId: string, attemptCount: number, errorCode: string): Promise<boolean> {
    const { rowCount } = await this.database.query(`
      UPDATE channels.chat_commands
         SET status = 'result_unknown', error_code = $5, result_unknown_at = now(),
             lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
             resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2 AND lease_owner = $3 AND attempt_count = $4
         AND status = 'processing' AND submission_started_at IS NOT NULL AND lease_expires_at > clock_timestamp()
    `, [workspaceId, commandId, workerId, attemptCount, errorCode]);
    return rowCount === 1;
  }

  /** 崩溃前未写提交标记的命令可重新领取；已写标记的过期命令转结果待确认。 */
  async recoverExpiredCommands(): Promise<Array<{ workspace_id: string; id: string; status: string; quote_dispatch_id: string | null }>> {
    return this.database.transaction(async (client) => {
      const { rows } = await client.query<{ workspace_id: string; id: string; status: string; quote_dispatch_id: string | null }>(`
        UPDATE channels.chat_commands
           SET status = 'result_unknown', error_code = 'DELIVERY_RESULT_UNKNOWN', result_unknown_at = now(),
               lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
               resource_version = resource_version + 1, updated_at = now()
         WHERE status = 'processing' AND submission_started_at IS NOT NULL AND lease_expires_at < now()
         RETURNING workspace_id, id, status, quote_dispatch_id
      `);
      return rows;
    });
  }

  async renewLeases(workerId: string, leaseSeconds = 90): Promise<void> {
    await this.database.query(`
      UPDATE channels.chat_commands
         SET lease_expires_at = now() + ($2 || ' seconds')::interval, heartbeat_at = now(), updated_at = now()
       WHERE lease_owner = $1 AND status = 'processing' AND lease_expires_at > now()
    `, [workerId, leaseSeconds]);
    await this.database.query(`
      UPDATE channels.chat_platform_deliveries
         SET lease_expires_at = now() + ($2 || ' seconds')::interval, heartbeat_at = now(), updated_at = now()
       WHERE lease_owner = $1 AND status IN ('preparing','submitting') AND lease_expires_at > now()
    `, [workerId, leaseSeconds]);
  }

  async markAttachmentStatus(workspaceId: string, attachmentId: string, status: 'deleted' | 'cleanup_required'): Promise<void> {
    await this.database.query(`
      UPDATE channels.chat_command_attachments
         SET cleanup_status = $3, cleanup_attempt_count = cleanup_attempt_count + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, attachmentId, status]);
  }

  async recordStagingOrphan(workspaceId: string, commandId: string | null, objectKey: string, reason: string): Promise<void> {
    await this.database.query(`
      INSERT INTO channels.chat_staging_orphans (workspace_id, command_id, object_key, reason)
      VALUES ($1, $2, $3, $4)
    `, [workspaceId, commandId, objectKey, reason]);
  }

  async accountForSubmission(workspaceId: string, channelAccountId: string) {
    const { rows: [row] } = await this.database.query<{
      status: string; connection_generation: string; unbound_at: Date | null;
      session_status: string | null; session_generation: string | null;
    }>(`
      SELECT account.status, account.connection_generation::text, account.unbound_at,
             session.status AS session_status, session.generation::text AS session_generation
        FROM channels.channel_accounts AS account
        LEFT JOIN channels.channel_device_sessions AS session
          ON session.workspace_id = account.workspace_id AND session.channel_account_id = account.id
         AND session.generation = account.connection_generation AND session.revoked_at IS NULL
       WHERE account.workspace_id = $1 AND account.id = $2
    `, [workspaceId, channelAccountId]);
    return row ?? null;
  }

  async channelAccountMeta(workspaceId: string, channelAccountId: string): Promise<{
    provider: string; status: string; generation: string;
  } | null> {
    const { rows: [row] } = await this.database.query<{ provider: string; status: string; generation: string }>(`
      SELECT provider, status, connection_generation::text AS generation
        FROM channels.channel_accounts WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, channelAccountId]);
    return row ?? null;
  }

  async enqueueOutgoingDelivery(input: {
    workspaceId: string; channelAccountId: string; conversationId: string; messageId: string;
    sourceEventId: string; commandId: string | null; generation: number | null;
  }): Promise<boolean> {
    const { rowCount } = await this.database.query(`
      INSERT INTO channels.chat_platform_deliveries
        (id, workspace_id, channel_account_id, conversation_id, message_id, source, source_event_id,
         status, command_id, connection_generation)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, 'chatwoot', $5, 'queued', $6, $7)
      ON CONFLICT (workspace_id, source, source_event_id) DO NOTHING
    `, [input.workspaceId, input.channelAccountId, input.conversationId, input.messageId,
      input.sourceEventId, input.commandId, input.generation]);
    return rowCount === 1;
  }

  async workspaceChatActive(workspaceId: string): Promise<boolean> {
    const { rows: [row] } = await this.database.query<{ active: boolean }>(`
      SELECT (status = 'active' AND personal_whatsapp_enabled AND chat_provisioning_state = 'active') AS active
        FROM channels.workspace_bindings WHERE workspace_id = $1
    `, [workspaceId]);
    return row?.active === true;
  }

  async commandConnectionGeneration(workspaceId: string, commandId: string): Promise<string | null> {
    const { rows: [row] } = await this.database.query<{ generation: string | null }>(`
      SELECT connection_generation::text AS generation FROM channels.chat_commands
       WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, commandId]);
    return row?.generation ?? null;
  }

  async commandIdForUpstreamMessage(workspaceId: string, upstreamMessageId: number): Promise<string | null> {
    const { rows: [row] } = await this.database.query<{ id: string }>(`
      SELECT id FROM channels.chat_commands
       WHERE workspace_id = $1 AND upstream_message_id = $2 AND status = 'accepted'
       ORDER BY accepted_at DESC LIMIT 1
    `, [workspaceId, upstreamMessageId]);
    return row?.id ?? null;
  }

  async commandMetaForUpstreamMessage(workspaceId: string, upstreamMessageId: number): Promise<{
    id: string;
    actor_id: string;
    connection_generation: string | null;
    status: string;
  } | null> {
    const { rows: [row] } = await this.database.query<{
      id: string;
      actor_id: string;
      connection_generation: string | null;
      status: string;
    }>(`
      SELECT id, actor_id, connection_generation::text, status
        FROM channels.chat_commands
       WHERE workspace_id = $1 AND upstream_message_id = $2 AND status = 'accepted'
       ORDER BY accepted_at DESC LIMIT 1
    `, [workspaceId, upstreamMessageId]);
    return row ?? null;
  }

  async commandMetaById(workspaceId: string, commandId: string): Promise<{
    id: string;
    conversation_id: string;
    actor_id: string;
    connection_generation: string | null;
    status: string;
  } | null> {
    if (!/^[0-9a-f-]{36}$/i.test(commandId)) return null;
    const { rows: [row] } = await this.database.query<{
      id: string;
      conversation_id: string;
      actor_id: string;
      connection_generation: string | null;
      status: string;
    }>(`
      SELECT id, conversation_id, actor_id, connection_generation::text, status
        FROM channels.chat_commands
       WHERE workspace_id = $1 AND id = $2::uuid
       LIMIT 1
    `, [workspaceId, commandId]);
    return row ?? null;
  }

  /**
   * P1-04：ChatCommandWorker 完成 markCommandAccepted 后，若 Chatwoot 回调已先一步投影出站消息
   * （甚至因缺少 source_id 暂落为 origin='unknown' 且未入队），主动补写归属并幂等补建设备投递。
   * 绝不触碰 origin='other_device' 或无 command_id 的 Chatwoot 后台手工出站消息。
   */
  async reconcileEarlyProjectedOutgoingMessage(input: {
    workspaceId: string;
    conversationId: string;
    channelAccountId: string;
    chatwootMessageId: number;
    commandId: string;
    actorId: string;
    commandGeneration: string | null;
    activeGeneration: number;
  }): Promise<{ message: DeliveryMessageView; enqueued: boolean } | null> {
    return this.database.transaction(async (client) => {
      const { rows: [existing] } = await client.query<{
        id: string;
        origin: string;
        command_id: string | null;
        author_user_id: string | null;
        delivery_status: string;
        resource_version: string;
      }>(`
        SELECT id, origin, command_id, author_user_id, delivery_status, resource_version::text
          FROM channels.chat_messages
         WHERE workspace_id = $1
           AND conversation_id = $2::uuid
           AND chatwoot_message_id = $3
           AND direction = 'outgoing'
         LIMIT 1
         FOR UPDATE
      `, [input.workspaceId, input.conversationId, input.chatwootMessageId]);
      if (!existing || existing.origin === 'other_device') return null;
      if (existing.command_id && existing.command_id !== input.commandId) return null;

      let messageView: DeliveryMessageView = {
        id: existing.id,
        conversation_id: input.conversationId,
        chatwoot_message_id: String(input.chatwootMessageId),
        delivery_status: existing.delivery_status,
        resource_version: existing.resource_version,
      };
      if (!existing.command_id || existing.origin === 'unknown' || !existing.author_user_id) {
        const { rows: [updated] } = await client.query<DeliveryMessageView>(`
          UPDATE channels.chat_messages
             SET command_id = COALESCE(command_id, $3::uuid),
                 origin = CASE WHEN origin = 'unknown' THEN 'saas_web' ELSE origin END,
                 author_user_id = COALESCE(author_user_id, $4),
                 resource_version = resource_version + 1,
                 updated_at = now()
           WHERE workspace_id = $1 AND id = $2::uuid
             AND direction = 'outgoing' AND origin <> 'other_device'
           RETURNING id, conversation_id, chatwoot_message_id::text, delivery_status, resource_version::text
        `, [input.workspaceId, existing.id, input.commandId, input.actorId]);
        if (updated) messageView = updated;
        await client.query(`
          UPDATE channels.chat_conversations
             SET last_message_origin = 'saas_web',
                 updated_at = now()
           WHERE workspace_id = $1 AND id = $2::uuid
             AND last_message_direction = 'outgoing'
             AND last_message_origin = 'unknown'
        `, [input.workspaceId, input.conversationId]);
      }

      const { rows: [account] } = await client.query<{
        provider: string;
        status: string;
        generation: string;
        workspace_active: boolean;
      }>(`
        SELECT account.provider, account.status, account.connection_generation::text AS generation,
               (binding.status = 'active' AND binding.personal_whatsapp_enabled AND binding.chat_provisioning_state = 'active') AS workspace_active
          FROM channels.channel_accounts AS account
          JOIN channels.workspace_bindings AS binding
            ON binding.workspace_id = account.workspace_id
         WHERE account.workspace_id = $1 AND account.id = $2::uuid AND account.unbound_at IS NULL
         LIMIT 1
      `, [input.workspaceId, input.channelAccountId]);

      let enqueued = false;
      if (
        account
        && account.workspace_active
        && account.provider === 'whatsapp'
        && account.status === 'connected'
        && (input.commandGeneration === null || input.commandGeneration === account.generation)
      ) {
        const inserted = await client.query(`
          INSERT INTO channels.chat_platform_deliveries
            (id, workspace_id, channel_account_id, conversation_id, message_id, source, source_event_id,
             status, command_id, connection_generation)
          VALUES (gen_random_uuid(), $1, $2::uuid, $3::uuid, $4::uuid, 'chatwoot', $5, 'queued', $6::uuid, $7)
          ON CONFLICT (workspace_id, source, source_event_id) DO NOTHING
        `, [
          input.workspaceId,
          input.channelAccountId,
          input.conversationId,
          messageView.id,
          'chatwoot:message:' + input.chatwootMessageId,
          input.commandId,
          Number(account.generation) || input.activeGeneration,
        ]);
        enqueued = inserted.rowCount === 1;
      }

      return { message: messageView, enqueued };
    });
  }

  async claimDelivery(workerId: string, leaseSeconds = 90): Promise<ClaimedDelivery | null> {
    const { rows: [row] } = await this.database.query<ClaimedDelivery>(`
      WITH candidate AS (
        SELECT queued.workspace_id, queued.id,
               command.id AS verified_command_id,
               command.quote_dispatch_id
          FROM channels.chat_platform_deliveries AS queued
          JOIN channels.chat_messages AS message
            ON message.workspace_id = queued.workspace_id
           AND message.id = queued.message_id
           AND message.conversation_id = queued.conversation_id
          JOIN channels.chat_commands AS command
            ON command.workspace_id = queued.workspace_id
           AND command.conversation_id = queued.conversation_id
           AND command.status = 'accepted'
           AND command.upstream_message_id = message.chatwoot_message_id
           AND (queued.command_id IS NULL OR queued.command_id = command.id)
         WHERE queued.submission_started_at IS NULL
           AND (queued.status = 'queued' OR (queued.status = 'preparing' AND queued.lease_expires_at < now()))
         ORDER BY queued.created_at
         LIMIT 1
         FOR UPDATE OF queued SKIP LOCKED
      )
      UPDATE channels.chat_platform_deliveries AS delivery
         SET status = 'preparing', lease_owner = $1, error_code = NULL,
             command_id = COALESCE(delivery.command_id, candidate.verified_command_id),
             lease_expires_at = now() + ($2 || ' seconds')::interval,
             heartbeat_at = now(), attempt_count = attempt_count + 1, updated_at = now()
        FROM candidate
       WHERE delivery.workspace_id = candidate.workspace_id AND delivery.id = candidate.id
       RETURNING delivery.workspace_id, delivery.id, delivery.channel_account_id, delivery.conversation_id,
                 delivery.message_id, delivery.command_id, candidate.quote_dispatch_id,
                 delivery.connection_generation::text, delivery.attempt_count
    `, [workerId, leaseSeconds]);
    return row ?? null;
  }

  async markDeliverySubmittingInTransaction(
    client: { query: (sql: string, params: unknown[]) => Promise<{ rowCount: number | null }> },
    workspaceId: string, deliveryId: string, workerId: string, attemptCount: number,
  ): Promise<boolean> {
    const result = await client.query(`
      UPDATE channels.chat_platform_deliveries AS delivery
         SET status = 'submitting', submission_started_at = now(), heartbeat_at = now(), updated_at = now(),
             origin_channel_account_id = delivery.channel_account_id,
             origin_account_fingerprint = account.account_fingerprint,
             connection_generation = COALESCE(delivery.connection_generation, account.connection_generation)
        FROM channels.channel_accounts AS account
       WHERE delivery.workspace_id = $1 AND delivery.id = $2
         AND delivery.lease_owner = $3 AND delivery.attempt_count = $4
         AND delivery.status = 'preparing' AND delivery.submission_started_at IS NULL AND delivery.lease_expires_at > clock_timestamp()
         AND account.workspace_id = delivery.workspace_id AND account.id = delivery.channel_account_id
         AND (delivery.connection_generation IS NULL OR delivery.connection_generation = account.connection_generation)
    `, [workspaceId, deliveryId, workerId, attemptCount]);
    return result.rowCount === 1;
  }

  async markDeliverySubmitting(workspaceId: string, deliveryId: string, workerId: string, attemptCount: number): Promise<boolean> {
    return this.database.transaction(async (client) => {
      await client.query('SELECT 1 FROM channels.workspace_bindings WHERE workspace_id = $1 FOR UPDATE', [workspaceId]);
      return this.markDeliverySubmittingInTransaction(client, workspaceId, deliveryId, workerId, attemptCount);
    });
  }

  async precreateDeliveryItems(
    workspaceId: string,
    deliveryId: string,
    commandId: string | null,
    items: ReadonlyArray<PrecreateDeliveryItemInput>,
  ): Promise<void> {
    const planSnapshot = items.map((item) => ({
      itemIndex: item.itemIndex,
      itemKind: item.itemKind,
      commandAttachmentId: item.commandAttachmentId ?? null,
    }));
    await this.database.transaction(async (client) => {
      await client.query(`
        UPDATE channels.chat_platform_deliveries
           SET planned_item_plan_json = $3::jsonb,
               updated_at = now()
         WHERE workspace_id = $1 AND id = $2
      `, [workspaceId, deliveryId, JSON.stringify(planSnapshot)]);
      for (const item of items) {
        await client.query(`
          INSERT INTO channels.chat_platform_delivery_items
            (id, workspace_id, delivery_id, command_id, item_index, item_kind,
             command_attachment_id, filename, mime_type, sha256, status,
             origin_channel_account_id, origin_connection_generation, origin_conversation_id)
          SELECT gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, 'submitting',
                 origin_channel_account_id, connection_generation, conversation_id
            FROM channels.chat_platform_deliveries
           WHERE workspace_id = $1 AND id = $2
          ON CONFLICT (workspace_id, delivery_id, item_index) DO NOTHING
        `, [
          workspaceId,
          deliveryId,
          commandId,
          item.itemIndex,
          item.itemKind,
          item.commandAttachmentId ?? null,
          item.filename ?? null,
          item.mimeType ?? null,
          item.sha256 ?? null,
        ]);
      }
    });
  }

  /**
   * P1-06：严格更新预创建的逐件投递项（必须在调用前通过计划结构校验）：
   * - 同时匹配 item_index 与 item_kind；
   * - 严禁补插未知项；任意一项更新行数不为 1 或 submitted 缺少非空 platform_message_id 时整体事务回滚。
   */
  async updateDeliveryItemResults(
    workspaceId: string,
    deliveryId: string,
    items: ReadonlyArray<BridgeSendItemResult>,
  ): Promise<void> {
    await this.database.transaction(async (client) => {
      for (const item of items) {
        const trimmedPlatformId = item.platformMessageId?.trim() || null;
        if (item.status === 'submitted' && !trimmedPlatformId) {
          throw new Error('DELIVERY_ITEM_PLATFORM_ID_MISSING');
        }
        const updated = await client.query(`
          UPDATE channels.chat_platform_delivery_items
             SET status = CASE WHEN status = 'submitted' THEN 'submitted' ELSE $5 END,
                 platform_message_id = COALESCE(platform_message_id, $6),
                 error_code = CASE WHEN status = 'submitted' THEN NULL ELSE $7 END,
                 submitted_at = CASE
                   WHEN status = 'submitted' OR $5 = 'submitted' THEN COALESCE(submitted_at, now())
                   ELSE submitted_at
                 END,
                 updated_at = now()
           WHERE workspace_id = $1
             AND delivery_id = $2
             AND item_index = $3
             AND item_kind = $4
             AND ($6::text IS NULL OR platform_message_id IS NULL OR platform_message_id = $6)
        `, [
          workspaceId,
          deliveryId,
          item.itemIndex,
          item.kind,
          item.status,
          trimmedPlatformId,
          item.errorCode ?? null,
        ]);
        if (updated.rowCount !== 1) {
          throw new Error('DELIVERY_ITEM_PLAN_MISMATCH');
        }
      }
    });
  }

  async markSubmittingItemsResultUnknown(
    workspaceId: string,
    deliveryId: string,
    errorCode: string,
  ): Promise<void> {
    await this.database.query(`
      UPDATE channels.chat_platform_delivery_items
         SET status = 'result_unknown', error_code = COALESCE(error_code, $3), updated_at = now()
       WHERE workspace_id = $1 AND delivery_id = $2 AND status IN ('queued', 'submitting')
    `, [workspaceId, deliveryId, errorCode]);
  }

  /** 已写设备提交标记却宕机的投递转结果待确认，并同步消息显示与会话异常标记。 */
  async recoverExpiredDeliveries(): Promise<Array<{
    workspace_id: string;
    id: string;
    command_id: string | null;
    quote_dispatch_id: string | null;
    message: DeliveryMessageView | null;
  }>> {
    return this.database.transaction(async (client) => {
      const { rows: deliveries } = await client.query<{
        workspace_id: string;
        id: string;
        conversation_id: string;
        message_id: string;
        command_id: string | null;
      }>(`
        UPDATE channels.chat_platform_deliveries
           SET status = 'result_unknown', error_code = 'DELIVERY_RESULT_UNKNOWN',
               lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
               resource_version = resource_version + 1, updated_at = now()
         WHERE status = 'submitting' AND submission_started_at IS NOT NULL AND lease_expires_at < now()
         RETURNING workspace_id, id, conversation_id, message_id, command_id
      `);
      const result = [];
      for (const delivery of deliveries) {
        let quoteDispatchId: string | null = null;
        if (delivery.command_id) {
          const { rows: [cmd] } = await client.query<{ quote_dispatch_id: string | null }>(`
            SELECT quote_dispatch_id
              FROM channels.chat_commands
             WHERE workspace_id = $1 AND id = $2::uuid
             LIMIT 1
          `, [delivery.workspace_id, delivery.command_id]);
          quoteDispatchId = cmd?.quote_dispatch_id ?? null;
        }
        await client.query(`
          UPDATE channels.chat_platform_delivery_items
             SET status = 'result_unknown', error_code = COALESCE(error_code, 'DELIVERY_RESULT_UNKNOWN'),
                 updated_at = now()
           WHERE workspace_id = $1 AND delivery_id = $2 AND status IN ('queued', 'submitting')
        `, [delivery.workspace_id, delivery.id]);
        const { rows: [message] } = await client.query<DeliveryMessageView>(`
          UPDATE channels.chat_messages
             SET delivery_status = 'result_unknown', resource_version = resource_version + 1, updated_at = now()
           WHERE workspace_id = $1 AND id = $2
           RETURNING id, conversation_id, chatwoot_message_id::text, delivery_status, resource_version::text
        `, [delivery.workspace_id, delivery.message_id]);
        await client.query(`
          UPDATE channels.chat_conversations
             SET has_delivery_issue = true, resource_version = resource_version + 1, updated_at = now()
           WHERE workspace_id = $1 AND id = $2
        `, [delivery.workspace_id, delivery.conversation_id]);
        result.push({
          workspace_id: delivery.workspace_id,
          id: delivery.id,
          command_id: delivery.command_id,
          quote_dispatch_id: quoteDispatchId,
          message: message ?? null,
        });
      }
      return result;
    });
  }

  async markDeliveryTerminal(
    workspaceId: string,
    deliveryId: string,
    workerId: string,
    attemptCount: number,
    status: 'submitted' | 'partially_submitted' | 'failed' | 'action_required' | 'result_unknown',
    errorCode?: string,
    firstPlatformMessageId?: string | null,
  ): Promise<DeliveryMessageView | null> {
    return this.database.transaction(async (client) => {
      const { rows: [delivery] } = await client.query<{ message_id: string; conversation_id: string }>(`
        UPDATE channels.chat_platform_deliveries
           SET status = $5, error_code = $6, lease_owner = NULL, lease_expires_at = NULL,
               heartbeat_at = NULL, resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2 AND lease_owner = $3 AND attempt_count = $4
           AND lease_expires_at > clock_timestamp()
           AND ((status = 'preparing' AND submission_started_at IS NULL AND $5 IN ('failed','action_required'))
             OR (status = 'submitting' AND submission_started_at IS NOT NULL))
         RETURNING message_id, conversation_id
      `, [workspaceId, deliveryId, workerId, attemptCount, status, errorCode ?? null]);
      if (!delivery) return null;
      const messageStatus = status === 'submitted' ? 'submitted_to_device'
        : status === 'partially_submitted' ? 'partially_submitted'
          : status === 'action_required' ? 'action_required'
            : status === 'failed' ? 'failed' : 'result_unknown';
      const { rows: [message] } = await client.query<DeliveryMessageView>(`
        UPDATE channels.chat_messages AS message
           SET delivery_status = $3,
               platform_message_id = COALESCE(message.platform_message_id, $4),
               origin_channel_account_id = CASE WHEN message.platform_message_id IS NULL AND $4::text IS NOT NULL
                 THEN delivery.origin_channel_account_id ELSE message.origin_channel_account_id END,
               connection_generation = CASE WHEN message.platform_message_id IS NULL AND $4::text IS NOT NULL
                 THEN delivery.connection_generation ELSE message.connection_generation END,
               account_fingerprint = CASE WHEN message.platform_message_id IS NULL AND $4::text IS NOT NULL
                 THEN delivery.origin_account_fingerprint ELSE message.account_fingerprint END,
               resource_version = message.resource_version + 1,
               updated_at = now()
          FROM channels.chat_platform_deliveries AS delivery
         WHERE message.workspace_id = $1 AND message.id = $2
           AND delivery.workspace_id = message.workspace_id AND delivery.id = $5
         RETURNING message.id, message.conversation_id, message.chatwoot_message_id::text,
                   message.delivery_status, message.resource_version::text
      `, [workspaceId, delivery.message_id, messageStatus, firstPlatformMessageId ?? null, deliveryId]);

      if (status === 'submitted') {
        await client.query(`
          UPDATE channels.chat_conversations
             SET has_delivery_issue = EXISTS (
                   SELECT 1 FROM channels.chat_messages
                    WHERE workspace_id = $1 AND conversation_id = $2
                      AND delivery_status IN ('failed', 'action_required', 'result_unknown', 'partially_submitted')
                 ),
                 updated_at = now()
           WHERE workspace_id = $1 AND id = $2
        `, [workspaceId, delivery.conversation_id]);
      } else {
        await client.query(`
          UPDATE channels.chat_conversations
             SET has_delivery_issue = true,
                 resource_version = resource_version + 1,
                 updated_at = now()
           WHERE workspace_id = $1 AND id = $2
        `, [workspaceId, delivery.conversation_id]);
      }

      return message ?? null;
    });
  }

  async deliveryUpstream(workspaceId: string, deliveryId: string): Promise<{
    conversation_id: string;
    message_id: string;
    chatwoot_conversation_id: string;
    chatwoot_message_id: string;
    verified_command_id: string;
    verified_content_cipher: string;
    verified_actor_id: string;
    verified_reply_mode: string;
    verified_quote_version_id: string | null;
    verified_quote_dispatch_id: string | null;
  } | null> {
    const { rows } = await this.database.query<{
      conversation_id: string;
      message_id: string;
      chatwoot_conversation_id: string;
      chatwoot_message_id: string;
      verified_command_id: string;
      verified_content_cipher: string;
      verified_actor_id: string;
      verified_reply_mode: string;
      verified_quote_version_id: string | null;
      verified_quote_dispatch_id: string | null;
    }>(`
      SELECT delivery.conversation_id, delivery.message_id,
             conversation.chatwoot_conversation_id::text, message.chatwoot_message_id::text,
             command.id AS verified_command_id, command.content_cipher AS verified_content_cipher,
             command.actor_id AS verified_actor_id, command.reply_mode AS verified_reply_mode,
             command.quote_version_id AS verified_quote_version_id,
             command.quote_dispatch_id AS verified_quote_dispatch_id
        FROM channels.chat_platform_deliveries AS delivery
        JOIN channels.chat_conversations AS conversation
          ON conversation.workspace_id = delivery.workspace_id AND conversation.id = delivery.conversation_id
        JOIN channels.chat_messages AS message
          ON message.workspace_id = delivery.workspace_id AND message.id = delivery.message_id
        JOIN channels.chat_commands AS command
          ON command.workspace_id = delivery.workspace_id AND command.conversation_id = delivery.conversation_id
         AND command.upstream_message_id = message.chatwoot_message_id AND command.status = 'accepted'
         AND (delivery.command_id IS NULL OR delivery.command_id = command.id)
       WHERE delivery.workspace_id = $1 AND delivery.id = $2
         AND conversation.channel_account_id = delivery.channel_account_id
         AND message.conversation_id = delivery.conversation_id
       LIMIT 2
    `, [workspaceId, deliveryId]);
    return rows.length === 1 ? rows[0]! : null;
  }

  async messageConversationPeer(workspaceId: string, conversationId: string): Promise<string | null> {
    return this.commandPeer(workspaceId, conversationId);
  }

  /**
   * P1-04 可恢复兜底（无队头阻塞，无损微秒游标）：
   * - 扫描 SQL 与实际可入队条件严格一致（工作空间活跃且启用 WhatsApp/Chat、账号已连接、连接代次一致）；
   * - 游标时间通过 PostgreSQL `to_char(... AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` 以无损微秒文本往返，
   *   彻底避免 JS Date 毫秒截断导致同毫秒多行游标停滞。
   */
  async reconcileUnqueuedAcceptedCommands(
    limit = 10,
    cursor?: { updatedAtIsoUs: string; id: string } | null,
  ): Promise<{
    items: Array<{ workspaceId: string; message: DeliveryMessageView; enqueued: boolean }>;
    nextCursor: { updatedAtIsoUs: string; id: string } | null;
  }> {
    const { rows: candidates } = await this.database.query<{
      workspace_id: string;
      conversation_id: string;
      channel_account_id: string;
      chatwoot_message_id: string;
      command_id: string;
      actor_id: string;
      connection_generation: string | null;
      active_generation: string;
      cursor_updated_at_us: string;
    }>(`
      SELECT c.workspace_id,
             c.conversation_id,
             conv.channel_account_id,
             m.chatwoot_message_id::text,
             c.id AS command_id,
             c.actor_id,
             c.connection_generation::text,
             acc.connection_generation::text AS active_generation,
             to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_updated_at_us
        FROM channels.chat_commands AS c
        JOIN channels.workspace_bindings AS binding
          ON binding.workspace_id = c.workspace_id
         AND binding.status = 'active'
         AND binding.personal_whatsapp_enabled
         AND binding.chat_provisioning_state = 'active'
        JOIN channels.chat_conversations AS conv
          ON conv.workspace_id = c.workspace_id AND conv.id = c.conversation_id
        JOIN channels.channel_accounts AS acc
          ON acc.workspace_id = conv.workspace_id AND acc.id = conv.channel_account_id
         AND acc.provider = 'whatsapp' AND acc.status = 'connected' AND acc.unbound_at IS NULL
         AND (c.connection_generation IS NULL OR c.connection_generation = acc.connection_generation)
        JOIN channels.chat_messages AS m
          ON m.workspace_id = c.workspace_id
         AND m.conversation_id = c.conversation_id
         AND m.chatwoot_message_id = c.upstream_message_id
         AND m.direction = 'outgoing'
         AND m.origin <> 'other_device'
       WHERE c.status = 'accepted'
         AND c.upstream_message_id IS NOT NULL
         AND c.updated_at >= now() - interval '24 hours'
         AND ($2::timestamptz IS NULL OR (c.updated_at, c.id) > ($2::timestamptz, $3::uuid))
         AND NOT EXISTS (
           SELECT 1 FROM channels.chat_platform_deliveries AS d
            WHERE d.workspace_id = c.workspace_id
              AND (d.message_id = m.id OR d.source_event_id = ('chatwoot:message:' || m.chatwoot_message_id::text))
         )
       ORDER BY c.updated_at ASC, c.id ASC
       LIMIT $1
    `, [limit, cursor?.updatedAtIsoUs ?? null, cursor?.id ?? null]);

    const items: Array<{ workspaceId: string; message: DeliveryMessageView; enqueued: boolean }> = [];
    for (const row of candidates) {
      const reconciled = await this.reconcileEarlyProjectedOutgoingMessage({
        workspaceId: row.workspace_id,
        conversationId: row.conversation_id,
        channelAccountId: row.channel_account_id,
        chatwootMessageId: Number(row.chatwoot_message_id),
        commandId: row.command_id,
        actorId: row.actor_id,
        commandGeneration: row.connection_generation,
        activeGeneration: Number(row.active_generation),
      }).catch(() => null);
      if (reconciled) {
        items.push({ workspaceId: row.workspace_id, message: reconciled.message, enqueued: reconciled.enqueued });
      }
    }
    const last = candidates[candidates.length - 1];
    const nextCursor = candidates.length >= limit && last
      ? {
          updatedAtIsoUs: last.cursor_updated_at_us,
          id: last.command_id,
        }
      : null;
    return { items, nextCursor };
  }

  /**
   * P1-03 跨库终态持续对账（无损微秒滚动游标 + 7 天窗口 + 覆盖投递终态与命令阶段终态）：
   * 游标时间使用 PostgreSQL 微秒 UTC 文本 `cursor_updated_at_us` 无损往返，彻底避免同毫秒多行游标停滞。
   */
  async listTerminalQuoteSyncCandidates(
    limit = 20,
    cursor?: { updatedAtIsoUs: string; syncId: string } | null,
  ): Promise<{
    rows: Array<{
      syncId: string;
      workspaceId: string;
      commandId: string;
      quoteDispatchId: string;
      deliveryStatus: 'submitted' | 'partially_submitted' | 'failed' | 'action_required' | 'result_unknown';
      errorCode: string | null;
      updatedAt: Date;
      cursorUpdatedAtUs: string;
      items: BridgeSendItemResult[];
    }>;
    nextCursor: { updatedAtIsoUs: string; syncId: string } | null;
  }> {
    const { rows } = await this.database.query<{
      sync_id: string;
      workspace_id: string;
      delivery_id: string | null;
      command_id: string;
      quote_dispatch_id: string;
      status: 'submitted' | 'partially_submitted' | 'failed' | 'action_required' | 'result_unknown';
      error_code: string | null;
      updated_at: Date;
      cursor_updated_at_us: string;
    }>(`
      WITH unified AS (
        SELECT d.id AS sync_id,
               d.workspace_id,
               d.id AS delivery_id,
               c.id AS command_id,
               c.quote_dispatch_id,
               d.status,
               d.error_code,
               d.updated_at
          FROM channels.chat_platform_deliveries AS d
          JOIN channels.chat_commands AS c
            ON c.workspace_id = d.workspace_id
           AND c.id = d.command_id
         WHERE c.quote_dispatch_id IS NOT NULL
           AND d.status IN ('submitted', 'partially_submitted', 'failed', 'action_required', 'result_unknown')
           AND d.updated_at >= now() - interval '7 days'
        UNION ALL
        SELECT c.id AS sync_id,
               c.workspace_id,
               NULL::uuid AS delivery_id,
               c.id AS command_id,
               c.quote_dispatch_id,
               c.status,
               c.error_code,
               c.updated_at
          FROM channels.chat_commands AS c
         WHERE c.quote_dispatch_id IS NOT NULL
           AND c.status IN ('failed', 'result_unknown')
           AND c.updated_at >= now() - interval '7 days'
           AND NOT EXISTS (
             SELECT 1 FROM channels.chat_platform_deliveries AS d
              WHERE d.workspace_id = c.workspace_id AND d.command_id = c.id
           )
      )
      SELECT sync_id, workspace_id, delivery_id, command_id, quote_dispatch_id, status, error_code, updated_at,
             to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_updated_at_us
        FROM unified
       WHERE ($2::timestamptz IS NULL OR (updated_at, sync_id) > ($2::timestamptz, $3::uuid))
       ORDER BY updated_at ASC, sync_id ASC
       LIMIT $1
    `, [limit, cursor?.updatedAtIsoUs ?? null, cursor?.syncId ?? null]);

    const result: Array<{
      syncId: string;
      workspaceId: string;
      commandId: string;
      quoteDispatchId: string;
      deliveryStatus: 'submitted' | 'partially_submitted' | 'failed' | 'action_required' | 'result_unknown';
      errorCode: string | null;
      updatedAt: Date;
      cursorUpdatedAtUs: string;
      items: BridgeSendItemResult[];
    }> = [];

    for (const row of rows) {
      const itemRows = row.delivery_id
        ? (
            await this.database.query<{
              item_index: number;
              item_kind: 'text' | 'image' | 'audio' | 'video' | 'document';
              filename: string | null;
              status: 'submitted' | 'failed' | 'result_unknown' | 'not_attempted';
              platform_message_id: string | null;
              error_code: string | null;
            }>(`
              SELECT item_index, item_kind, filename, status, platform_message_id, error_code
                FROM channels.chat_platform_delivery_items
               WHERE workspace_id = $1 AND delivery_id = $2
               ORDER BY item_index ASC
            `, [row.workspace_id, row.delivery_id])
          ).rows
        : [];
      result.push({
        syncId: row.sync_id,
        workspaceId: row.workspace_id,
        commandId: row.command_id,
        quoteDispatchId: row.quote_dispatch_id,
        deliveryStatus: row.status,
        errorCode: row.error_code,
        updatedAt: row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at),
        cursorUpdatedAtUs: row.cursor_updated_at_us,
        items: itemRows.map((it) => ({
          itemIndex: it.item_index,
          kind: it.item_kind,
          filename: it.filename,
          status: it.status,
          platformMessageId: it.platform_message_id,
          errorCode: it.error_code,
        })),
      });
    }
    const last = result[result.length - 1];
    const nextCursor = result.length >= limit && last
      ? { updatedAtIsoUs: last.cursorUpdatedAtUs, syncId: last.syncId }
      : null;
    return { rows: result, nextCursor };
  }

  async commandAttachmentsForCleanup(workspaceId: string, commandId: string): Promise<CommandAttachment[]> {
    const { rows } = await this.database.query<CommandAttachment>(`
      SELECT id, object_key, filename, mime_type, byte_length::text, sha256
        FROM channels.chat_command_attachments
       WHERE workspace_id = $1 AND command_id = $2 AND cleanup_status IN ('staged','cleanup_required')
       ORDER BY position
    `, [workspaceId, commandId]);
    return rows;
  }
}
