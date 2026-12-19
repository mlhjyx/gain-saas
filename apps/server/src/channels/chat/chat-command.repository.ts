import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ChannelDatabase } from '../persistence/channel-database.js';

export type ChatCommandConversation = {
  id: string;
  chatwoot_conversation_id: string;
  channel_account_id: string;
  connection_generation: string;
  account_status: string;
  peer_identifier: string | null;
  primary_pn_jid: string | null;
  primary_lid_jid: string | null;
};

export type ChatCommandRow = {
  id: string;
  conversation_id: string;
  actor_id: string;
  status: string;
  error_code: string | null;
  upstream_message_id: string | null;
  reply_mode: string;
  quote_version_id: string | null;
  quote_dispatch_id: string | null;
  quoted_source_message_id: string | null;
  created_at: Date;
  updated_at: Date;
  resource_version: string;
};

export type ChatCommandDeliveryItemRow = {
  item_index: number;
  item_kind: string;
  filename: string | null;
  status: string;
  platform_message_id: string | null;
  error_code: string | null;
  submitted_at: Date | null;
};

export type ChatCommandAttachmentInput = {
  id: string;
  objectKey: string;
  filename: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
};

@Injectable()
export class ChatCommandRepository {
  constructor(private readonly database: ChannelDatabase) {}

  async conversationForWrite(workspaceId: string, conversationId: string): Promise<ChatCommandConversation | null> {
    const { rows: [row] } = await this.database.query<ChatCommandConversation>(`
      SELECT conversation.id, conversation.chatwoot_conversation_id::text,
             conversation.channel_account_id,
             account.connection_generation::text,
             account.status AS account_status,
             (
               SELECT personal.sender_identifier
                 FROM channels.personal_conversations AS personal
                WHERE personal.workspace_id = conversation.workspace_id
                  AND personal.channel_id = conversation.channel_account_id
                  AND personal.chatwoot_conversation_id = conversation.chatwoot_conversation_id
                ORDER BY personal.updated_at DESC
                LIMIT 1
             ) AS peer_identifier,
             (
               SELECT alias.alias_value
                 FROM channels.chat_conversation_peer_aliases AS alias
                WHERE alias.workspace_id = conversation.workspace_id
                  AND alias.conversation_id = conversation.id
                  AND alias.active = true AND alias.alias_kind = 'pn_jid'
                ORDER BY alias.updated_at DESC
                LIMIT 1
             ) AS primary_pn_jid,
             (
               SELECT alias.alias_value
                 FROM channels.chat_conversation_peer_aliases AS alias
                WHERE alias.workspace_id = conversation.workspace_id
                  AND alias.conversation_id = conversation.id
                  AND alias.active = true AND alias.alias_kind = 'lid_jid'
                ORDER BY alias.updated_at DESC
                LIMIT 1
             ) AS primary_lid_jid
        FROM channels.chat_conversations AS conversation
        JOIN channels.channel_accounts AS account
          ON account.workspace_id = conversation.workspace_id AND account.id = conversation.channel_account_id
        JOIN channels.workspace_bindings AS binding
          ON binding.workspace_id = conversation.workspace_id
       WHERE conversation.workspace_id = $1 AND conversation.id = $2
         AND conversation.status <> 'resolved'
         AND binding.status = 'active' AND binding.personal_whatsapp_enabled
         AND binding.chat_provisioning_state = 'active'
         AND account.unbound_at IS NULL
         AND EXISTS (
           SELECT 1 FROM channels.channel_device_sessions AS session
            WHERE session.workspace_id = account.workspace_id
              AND session.channel_account_id = account.id
              AND session.generation = account.connection_generation
              AND session.revoked_at IS NULL AND session.status = 'connected'
         )
    `, [workspaceId, conversationId]);
    return row ?? null;
  }

  async findByIdempotency(workspaceId: string, key: string): Promise<{
    id: string;
    actorId: string;
    requestHash: string;
    conversationId: string;
    status: string;
    replyMode: string;
    quoteDispatchId: string | null;
    quoteVersionId: string | null;
  } | null> {
    const { rows: [row] } = await this.database.query<{
      id: string;
      actor_id: string;
      request_hash: string;
      conversation_id: string;
      status: string;
      reply_mode: string;
      quote_dispatch_id: string | null;
      quote_version_id: string | null;
    }>(`
      SELECT id, actor_id, request_hash, conversation_id, status, reply_mode, quote_dispatch_id, quote_version_id
        FROM channels.chat_commands
       WHERE workspace_id = $1 AND idempotency_key = $2
    `, [workspaceId, key]);
    return row
      ? {
          id: row.id,
          actorId: row.actor_id,
          requestHash: row.request_hash,
          conversationId: row.conversation_id,
          status: row.status,
          replyMode: row.reply_mode,
          quoteDispatchId: row.quote_dispatch_id,
          quoteVersionId: row.quote_version_id,
        }
      : null;
  }

  async getIncomingMessageForQuote(
    workspaceId: string,
    conversationId: string,
    messageId: string,
  ): Promise<{ id: string; chatwoot_message_id: string; chatwoot_conversation_id: string } | null> {
    const { rows: [row] } = await this.database.query<{
      id: string;
      chatwoot_message_id: string;
      chatwoot_conversation_id: string;
    }>(`
      SELECT m.id, m.chatwoot_message_id::text, c.chatwoot_conversation_id::text
        FROM channels.chat_messages AS m
        JOIN channels.chat_conversations AS c
          ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
       WHERE m.workspace_id = $1 AND m.conversation_id = $2
         AND m.id = $3 AND m.direction = 'incoming'
       LIMIT 1
    `, [workspaceId, conversationId, messageId]);
    return row ?? null;
  }

  async insertCommand(input: {
    workspaceId: string;
    commandId: string;
    conversationId: string;
    actorId: string;
    idempotencyKey: string;
    requestHash: string;
    contentCipher: string;
    connectionGeneration: number;
    replyMode: 'standard' | 'clarification' | 'evidence_draft' | 'quote';
    quoteVersionId: string | null;
    quoteDispatchId: string | null;
    quotedSourceMessageId: string | null;
    attachments: ChatCommandAttachmentInput[];
  }): Promise<ChatCommandRow> {
    return this.database.transaction(async (client) => {
      // 会话/账号/世代已在事务外校验；事务内仅做键与行写入，保持短事务。
      const { rows: [row] } = await client.query<ChatCommandRow>(`
        INSERT INTO channels.chat_commands
          (id, workspace_id, conversation_id, actor_id, idempotency_key, request_hash,
           content_cipher, status, attempt_count, connection_generation,
           reply_mode, quote_version_id, quote_dispatch_id, quoted_source_message_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', 0, $8, $9, $10, $11, $12)
        RETURNING id, conversation_id, actor_id, status, error_code, upstream_message_id::text,
                  reply_mode, quote_version_id, quote_dispatch_id, quoted_source_message_id,
                  created_at, updated_at, resource_version::text
      `, [
        input.commandId,
        input.workspaceId,
        input.conversationId,
        input.actorId,
        input.idempotencyKey,
        input.requestHash,
        input.contentCipher,
        input.connectionGeneration,
        input.replyMode,
        input.quoteVersionId,
        input.quoteDispatchId,
        input.quotedSourceMessageId,
      ]);
      if (!row) throw new Error('CHAT_COMMAND_INSERT_FAILED');
      for (const [position, attachment] of input.attachments.entries()) {
        await client.query(`
          INSERT INTO channels.chat_command_attachments
            (id, workspace_id, command_id, object_id, object_key, position, filename, mime_type,
             byte_length, sha256, cleanup_status)
          VALUES ($1, $2, $3, $1, $4, $5, $6, $7, $8, $9, 'staged')
        `, [attachment.id, input.workspaceId, input.commandId, attachment.objectKey, position,
          attachment.filename, attachment.mimeType, attachment.byteLength, attachment.sha256]);
      }
      return row;
    });
  }

  async commandById(workspaceId: string, commandId: string): Promise<ChatCommandRow | null> {
    const { rows: [row] } = await this.database.query<ChatCommandRow>(`
      SELECT command.id, command.conversation_id, command.actor_id, command.status, command.error_code,
             command.upstream_message_id::text, command.reply_mode,
             command.quote_version_id, command.quote_dispatch_id,
             command.quoted_source_message_id, command.created_at,
             command.updated_at, command.resource_version::text
        FROM channels.chat_commands AS command
       WHERE command.workspace_id = $1 AND command.id = $2
    `, [workspaceId, commandId]);
    return row ?? null;
  }

  async commandStatusDetails(workspaceId: string, commandId: string): Promise<{
    command: ChatCommandRow;
    messageId: string | null;
    deliveryStatus: string | null;
    deliveryErrorCode: string | null;
    deliveryUpdatedAt: Date | null;
    deliveryItems: ChatCommandDeliveryItemRow[];
  } | null> {
    const command = await this.commandById(workspaceId, commandId);
    if (!command) return null;

    const { rows: [msg] } = await this.database.query<{ id: string; delivery_status: string }>(`
      SELECT id, delivery_status
        FROM channels.chat_messages
       WHERE workspace_id = $1
         AND (command_id = $2::uuid
              OR ($3::bigint IS NOT NULL AND chatwoot_message_id = $3::bigint))
       ORDER BY created_at DESC
       LIMIT 1
    `, [workspaceId, command.id, command.upstream_message_id]);

    const { rows: [delivery] } = await this.database.query<{
      id: string;
      status: string;
      message_id: string;
      error_code: string | null;
      updated_at: Date;
    }>(`
      SELECT id, status, message_id, error_code, updated_at
        FROM channels.chat_platform_deliveries
       WHERE workspace_id = $1
         AND (command_id = $2::uuid OR ($3::uuid IS NOT NULL AND message_id = $3::uuid))
       ORDER BY created_at DESC
       LIMIT 1
    `, [workspaceId, command.id, msg?.id ?? null]);

    const deliveryId = delivery?.id ?? null;
    const { rows: items } = deliveryId
      ? await this.database.query<ChatCommandDeliveryItemRow>(`
          SELECT item_index, item_kind, filename, status, platform_message_id, error_code, submitted_at
            FROM channels.chat_platform_delivery_items
           WHERE workspace_id = $1 AND delivery_id = $2
           ORDER BY item_index ASC
        `, [workspaceId, deliveryId])
      : { rows: [] };

    return {
      command,
      messageId: msg?.id ?? delivery?.message_id ?? null,
      deliveryStatus: delivery?.status ?? msg?.delivery_status ?? null,
      deliveryErrorCode: delivery?.error_code ?? null,
      deliveryUpdatedAt: delivery?.updated_at
        ? (delivery.updated_at instanceof Date ? delivery.updated_at : new Date(delivery.updated_at))
        : null,
      deliveryItems: items,
    };
  }

  async conversationPeer(workspaceId: string, conversationId: string): Promise<string | null> {
    const { rows: [row] } = await this.database.query<{ peer_identifier: string | null }>(`
      SELECT personal.sender_identifier AS peer_identifier
        FROM channels.chat_conversations AS conversation
        JOIN channels.personal_conversations AS personal
          ON personal.workspace_id = conversation.workspace_id
         AND personal.channel_id = conversation.channel_account_id
         AND personal.chatwoot_conversation_id = conversation.chatwoot_conversation_id
       WHERE conversation.workspace_id = $1 AND conversation.id = $2
       LIMIT 1
    `, [workspaceId, conversationId]);
    return row?.peer_identifier ?? null;
  }

  async recordStagingOrphan(input: {
    workspaceId: string; commandId: string | null; objectKey: string; reason: string; errorCode?: string;
  }): Promise<void> {
    await this.database.query(`
      INSERT INTO channels.chat_staging_orphans
        (workspace_id, command_id, object_key, reason, last_error_code)
      VALUES ($1, $2, $3, $4, $5)
    `, [input.workspaceId, input.commandId, input.objectKey, input.reason, input.errorCode ?? null]);
  }

  /** CH-R07：把终态命令遗漏的暂存附件和 7 天前旧暂存登记为清理孤儿。 */
  async recordStaleStagingOrphans(olderDays = 7): Promise<number> {
    const { rowCount } = await this.database.query(`
      INSERT INTO channels.chat_staging_orphans (workspace_id, command_id, object_key, reason)
      SELECT attachment.workspace_id, attachment.command_id, attachment.object_key, 'cleanup_retry'
        FROM channels.chat_command_attachments AS attachment
        JOIN channels.chat_commands AS command
          ON command.workspace_id = attachment.workspace_id AND command.id = attachment.command_id
       WHERE attachment.cleanup_status = 'staged'
         AND attachment.object_key IS NOT NULL
         AND attachment.object_key LIKE 'ws/%/chat-staging/%'
         AND (command.status IN ('accepted', 'failed', 'result_unknown')
           OR attachment.created_at < now() - ($1::text || ' days')::interval)
         AND NOT EXISTS (
           SELECT 1 FROM channels.chat_staging_orphans AS orphan
            WHERE orphan.workspace_id = attachment.workspace_id
              AND orphan.object_key = attachment.object_key AND orphan.cleaned_at IS NULL
         )
    `, [olderDays]);
    return rowCount ?? 0;
  }

  async chatStagingWorkspaceIds(limit = 50): Promise<string[]> {
    const { rows } = await this.database.query<{ workspace_id: string }>(`
      SELECT workspace_id FROM channels.workspace_bindings ORDER BY updated_at DESC LIMIT $1
    `, [limit]);
    return rows.map((row) => row.workspace_id);
  }

  async recordStagingOrphanIfAbsent(workspaceId: string, objectKey: string, reason: string): Promise<boolean> {
    const { rowCount } = await this.database.query(`
      INSERT INTO channels.chat_staging_orphans (workspace_id, command_id, object_key, reason)
      SELECT $1, NULL, $2, $3
       WHERE NOT EXISTS (
         SELECT 1 FROM channels.chat_staging_orphans
          WHERE workspace_id = $1 AND object_key = $2 AND cleaned_at IS NULL
       )
    `, [workspaceId, objectKey, reason]);
    return (rowCount ?? 0) > 0;
  }

  async claimStagingOrphans(limit: number): Promise<Array<{ id: string; workspace_id: string; object_key: string; attempts: number }>> {
    return this.database.transaction(async (client) => {
      const { rows } = await client.query<{
        id: string; workspace_id: string; object_key: string; attempts: number;
      }>(`
        SELECT id, workspace_id, object_key, attempts
          FROM channels.chat_staging_orphans
         WHERE cleaned_at IS NULL AND next_attempt_at <= now()
         ORDER BY next_attempt_at, created_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED
      `, [limit]);
      return rows;
    });
  }

  async markStagingOrphanCleaned(id: string): Promise<void> {
    await this.database.query(`
      UPDATE channels.chat_staging_orphans
         SET cleaned_at = now(), updated_at = now()
       WHERE id = $1
    `, [id]);
  }

  async markStagingOrphanFailed(id: string, errorCode: string): Promise<void> {
    await this.database.query(`
      UPDATE channels.chat_staging_orphans
         SET attempts = attempts + 1,
             last_error_code = $2,
             next_attempt_at = now() + LEAST(interval '1 hour', interval '10 seconds' * power(2, LEAST(attempts, 8))),
             updated_at = now()
       WHERE id = $1
    `, [id, errorCode]);
  }

  async markAttachmentCleanupRequired(workspaceId: string, commandId: string): Promise<void> {
    await this.database.query(`
      UPDATE channels.chat_command_attachments
         SET cleanup_status = 'cleanup_required', updated_at = now()
       WHERE workspace_id = $1 AND command_id = $2
    `, [workspaceId, commandId]);
  }
}

export { randomUUID };
