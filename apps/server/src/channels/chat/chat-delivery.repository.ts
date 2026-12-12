import { Injectable } from '@nestjs/common';
import { ChannelDatabase } from '../persistence/channel-database.js';

export type ClaimedCommand = {
  workspace_id: string;
  id: string;
  conversation_id: string;
  content_cipher: string;
  connection_generation: string | null;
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
                 command.content_cipher, command.connection_generation::text, command.attempt_count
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

  async markCommandSubmissionStartedInTransaction(
    client: { query: (sql: string, params: unknown[]) => Promise<{ rowCount: number | null }> },
    workspaceId: string, commandId: string, workerId: string, attemptCount: number,
  ): Promise<boolean> {
    const result = await client.query(`
      UPDATE channels.chat_commands
         SET submission_started_at = now(), status = 'processing', heartbeat_at = now(), updated_at = now()
       WHERE workspace_id = $1 AND id = $2 AND lease_owner = $3 AND attempt_count = $4
         AND status = 'processing' AND submission_started_at IS NULL AND lease_expires_at > now()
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
  async recoverExpiredCommands(): Promise<Array<{ workspace_id: string; id: string; status: string }>> {
    return this.database.transaction(async (client) => {
      const { rows } = await client.query<{ workspace_id: string; id: string; status: string }>(`
        UPDATE channels.chat_commands
           SET status = 'result_unknown', error_code = 'DELIVERY_RESULT_UNKNOWN', result_unknown_at = now(),
               lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
               resource_version = resource_version + 1, updated_at = now()
         WHERE status = 'processing' AND submission_started_at IS NOT NULL AND lease_expires_at < now()
         RETURNING workspace_id, id, status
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

  async claimDelivery(workerId: string, leaseSeconds = 90): Promise<ClaimedDelivery | null> {
    const { rows: [row] } = await this.database.query<ClaimedDelivery>(`
      WITH candidate AS (
        SELECT workspace_id, id FROM channels.chat_platform_deliveries AS queued
         WHERE submission_started_at IS NULL
           AND (status = 'queued' OR (status = 'preparing' AND lease_expires_at < now()))
           -- A Chatwoot event may beat the command acceptance transaction.
           -- Give it the normal lease window; never guess an unbound target.
           AND (queued.command_id IS NOT NULL OR queued.created_at <= now() - ($2 || ' seconds')::interval OR EXISTS (
             SELECT 1 FROM channels.chat_messages AS message
             JOIN channels.chat_commands AS command
               ON command.workspace_id = message.workspace_id AND command.conversation_id = queued.conversation_id
              AND command.upstream_message_id = message.chatwoot_message_id AND command.status = 'accepted'
             WHERE message.workspace_id = queued.workspace_id AND message.id = queued.message_id
           ))
         ORDER BY created_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED
      )
      UPDATE channels.chat_platform_deliveries AS delivery
         SET status = 'preparing', lease_owner = $1, error_code = NULL,
             lease_expires_at = now() + ($2 || ' seconds')::interval,
             heartbeat_at = now(), attempt_count = attempt_count + 1, updated_at = now()
        FROM candidate
       WHERE delivery.workspace_id = candidate.workspace_id AND delivery.id = candidate.id
       RETURNING delivery.workspace_id, delivery.id, delivery.channel_account_id, delivery.conversation_id,
                 delivery.message_id, delivery.command_id, delivery.connection_generation::text,
                 delivery.attempt_count
    `, [workerId, leaseSeconds]);
    return row ?? null;
  }

  async markDeliverySubmittingInTransaction(
    client: { query: (sql: string, params: unknown[]) => Promise<{ rowCount: number | null }> },
    workspaceId: string, deliveryId: string, workerId: string, attemptCount: number,
  ): Promise<boolean> {
    const result = await client.query(`
      UPDATE channels.chat_platform_deliveries
         SET status = 'submitting', submission_started_at = now(), heartbeat_at = now(), updated_at = now()
       WHERE workspace_id = $1 AND id = $2 AND lease_owner = $3 AND attempt_count = $4
         AND status = 'preparing' AND submission_started_at IS NULL AND lease_expires_at > now()
    `, [workspaceId, deliveryId, workerId, attemptCount]);
    return result.rowCount === 1;
  }

  async markDeliverySubmitting(workspaceId: string, deliveryId: string, workerId: string, attemptCount: number): Promise<boolean> {
    const { rowCount } = await this.database.query(`
      UPDATE channels.chat_platform_deliveries
         SET status = 'submitting', submission_started_at = now(), heartbeat_at = now(), updated_at = now()
       WHERE workspace_id = $1 AND id = $2 AND lease_owner = $3 AND attempt_count = $4
         AND status = 'preparing' AND submission_started_at IS NULL AND lease_expires_at > now()
    `, [workspaceId, deliveryId, workerId, attemptCount]);
    return rowCount === 1;
  }

  /** 已写设备提交标记却宕机的投递转结果待确认，并同步消息显示。 */
  async recoverExpiredDeliveries(): Promise<Array<{ workspace_id: string; id: string; message: DeliveryMessageView | null }>> {
    return this.database.transaction(async (client) => {
      const { rows: deliveries } = await client.query<{ workspace_id: string; id: string; message_id: string }>(`
        UPDATE channels.chat_platform_deliveries
           SET status = 'result_unknown', error_code = 'DELIVERY_RESULT_UNKNOWN',
               lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
               resource_version = resource_version + 1, updated_at = now()
         WHERE status = 'submitting' AND submission_started_at IS NOT NULL AND lease_expires_at < now()
         RETURNING workspace_id, id, message_id
      `);
      const result = [];
      for (const delivery of deliveries) {
        const { rows: [message] } = await client.query<DeliveryMessageView>(`
          UPDATE channels.chat_messages
             SET delivery_status = 'result_unknown', resource_version = resource_version + 1, updated_at = now()
           WHERE workspace_id = $1 AND id = $2
           RETURNING id, conversation_id, chatwoot_message_id::text, delivery_status, resource_version::text
        `, [delivery.workspace_id, delivery.message_id]);
        result.push({ workspace_id: delivery.workspace_id, id: delivery.id, message: message ?? null });
      }
      return result;
    });
  }

  async markDeliveryTerminal(
    workspaceId: string, deliveryId: string, workerId: string, attemptCount: number,
    status: 'submitted' | 'failed' | 'action_required' | 'result_unknown', errorCode?: string,
  ): Promise<DeliveryMessageView | null> {
    return this.database.transaction(async (client) => {
      const { rows: [delivery] } = await client.query<{ message_id: string }>(`
        UPDATE channels.chat_platform_deliveries
           SET status = $5, error_code = $6, lease_owner = NULL, lease_expires_at = NULL,
               heartbeat_at = NULL, resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2 AND lease_owner = $3 AND attempt_count = $4
           AND lease_expires_at > clock_timestamp()
           AND ((status = 'preparing' AND submission_started_at IS NULL AND $5 IN ('failed','action_required'))
             OR (status = 'submitting' AND submission_started_at IS NOT NULL))
         RETURNING message_id
      `, [workspaceId, deliveryId, workerId, attemptCount, status, errorCode ?? null]);
      if (!delivery) return null;
      const messageStatus = status === 'submitted' ? 'submitted_to_device'
        : status === 'action_required' ? 'action_required'
          : status === 'failed' ? 'failed' : 'result_unknown';
      const { rows: [message] } = await client.query<DeliveryMessageView>(`
        UPDATE channels.chat_messages
           SET delivery_status = $3, resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2
         RETURNING id, conversation_id, chatwoot_message_id::text, delivery_status, resource_version::text
      `, [workspaceId, delivery.message_id, messageStatus]);
      return message ?? null;
    });
  }

  async deliveryUpstream(workspaceId: string, deliveryId: string): Promise<{
    conversation_id: string; message_id: string; chatwoot_conversation_id: string; chatwoot_message_id: string;
      verified_command_id: string; verified_content_cipher: string;
  } | null> {
    const { rows } = await this.database.query<{
      conversation_id: string; message_id: string; chatwoot_conversation_id: string; chatwoot_message_id: string;
      verified_command_id: string; verified_content_cipher: string;
    }>(`
      SELECT delivery.conversation_id, delivery.message_id,
             conversation.chatwoot_conversation_id::text, message.chatwoot_message_id::text,
             command.id AS verified_command_id, command.content_cipher AS verified_content_cipher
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
