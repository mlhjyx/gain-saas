import { Injectable, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ChannelDatabase, channelDatabaseErrorCode } from '../persistence/channel-database.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';

export type ChatInboxMapping = {
  workspace_id: string;
  channel_account_id: string;
  display_name: string;
  connection_status: string;
  chatwoot_inbox_id: string;
};

export type ChatConversationRow = {
  id: string;
  channel_account_id: string;
  chatwoot_conversation_id: string;
  inbox_id: string | null;
  status: string;
  resource_version: string;
  created_at: Date;
  updated_at: Date;
  last_message_at: Date | null;
  channel_display_name?: string;
  channel_status?: string;
};

export type ChatMessageRow = {
  id: string;
  conversation_id: string;
  chatwoot_message_id: string;
  direction: string;
  delivery_status: string;
  resource_version: string;
  sent_at: Date | null;
  created_at: Date;
};

export type ChatAttachmentRow = {
  id: string;
  message_id: string;
  chatwoot_attachment_id: string;
  mime_type: string | null;
  file_size: string | null;
  upstream_url_ciphertext: string | null;
};

export type ChatReceiptClaim =
  | { kind: 'claimed'; receiptId: string; payloadCiphertext: string | null; eventKind: string | null; generation: number | null; attemptCount: number }
  | { kind: 'retry' }
  | { kind: 'duplicate'; status: string };

@Injectable()
export class ChatReadRepository {
  private readonly logger = new Logger(ChatReadRepository.name);

  constructor(private readonly database: ChannelDatabase) {}

  get configured(): boolean {
    return this.database.configured;
  }

  async findWorkspaceByChatwootAccount(accountId: number): Promise<string | null> {
    const { rows: [row] } = await this.database.query<{ workspace_id: string }>(`
      SELECT workspace_id FROM channels.workspace_bindings
       WHERE chatwoot_account_id = $1 AND chat_provisioning_state = 'active' AND status = 'active'
    `, [accountId]);
    return row?.workspace_id ?? null;
  }

  async findInbox(workspaceId: string, chatwootInboxId: number): Promise<ChatInboxMapping | null> {
    const { rows: [row] } = await this.database.query<ChatInboxMapping>(`
      SELECT account.workspace_id, account.id AS channel_account_id, account.display_name,
             account.status AS connection_status, account.chatwoot_inbox_id::text
        FROM channels.channel_accounts AS account
       WHERE account.workspace_id = $1 AND account.chatwoot_inbox_id = $2 AND account.unbound_at IS NULL
    `, [workspaceId, chatwootInboxId]);
    return row ?? null;
  }

  async findAccountInbox(workspaceId: string, channelAccountId: string): Promise<ChatInboxMapping | null> {
    const { rows: [row] } = await this.database.query<ChatInboxMapping>(`
      SELECT account.workspace_id, account.id AS channel_account_id, account.display_name,
             account.status AS connection_status, account.chatwoot_inbox_id::text
        FROM channels.channel_accounts AS account
       WHERE account.workspace_id = $1 AND account.id = $2
    `, [workspaceId, channelAccountId]);
    return row ?? null;
  }

  async claimReceipt(input: {
    workspaceId: string; source: string; eventId: string; generation?: number | null;
    payloadCiphertext?: string | null; eventKind?: string | null;
  }, workerId: string): Promise<ChatReceiptClaim> {
    const inserted = await this.database.query(`
      INSERT INTO channels.webhook_receipts
        (workspace_id, source, event_id, connection_generation, status, payload_ciphertext, event_kind,
         lease_owner, lease_expires_at)
      VALUES ($1, $2, $3, $4, 'processing', $5, $6, $7, now() + interval '90 seconds')
      ON CONFLICT (workspace_id, source, event_id) DO NOTHING
    `, [input.workspaceId, input.source, input.eventId, input.generation ?? null,
      input.payloadCiphertext ?? null, input.eventKind ?? null, workerId]);
    if (inserted.rowCount === 1) {
      return { kind: 'claimed', receiptId: input.eventId,
        payloadCiphertext: input.payloadCiphertext ?? null, eventKind: input.eventKind ?? null,
        generation: input.generation ?? null, attemptCount: 0 };
    }
    const { rows: [row] } = await this.database.query<{
      id: string; status: string; lease_expires_at: Date | null; attempt_count: number;
      payload_ciphertext: string | null; event_kind: string | null; connection_generation: string | null;
    }>(`
      SELECT status, lease_expires_at, attempt_count, payload_ciphertext, event_kind,
             connection_generation::text
        FROM channels.webhook_receipts
       WHERE workspace_id = $1 AND source = $2 AND event_id = $3
    `, [input.workspaceId, input.source, input.eventId]);
    if (!row) return { kind: 'duplicate', status: 'pending' };
    if (row.status === 'projected' || row.status === 'ignored') {
      return { kind: 'duplicate', status: row.status };
    }
    if (row.status === 'processing' && row.lease_expires_at && row.lease_expires_at.getTime() > Date.now()) {
      return { kind: 'duplicate', status: 'processing' };
    }
    const { rows: [claimed] } = await this.database.query<{
      attempt_count: number; payload_ciphertext: string | null;
      event_kind: string | null; connection_generation: string | null;
    }>(`
      UPDATE channels.webhook_receipts
         SET status = 'processing', lease_owner = $4,
             lease_expires_at = now() + interval '90 seconds',
             attempt_count = attempt_count + 1,
             payload_ciphertext = COALESCE($5, payload_ciphertext),
             event_kind = COALESCE($6, event_kind),
             next_attempt_at = NULL, updated_at = now()
       WHERE workspace_id = $1 AND source = $2 AND event_id = $3
         AND (status IN ('pending', 'failed')
           OR (status = 'processing' AND lease_expires_at < now()))
       RETURNING attempt_count, payload_ciphertext, event_kind, connection_generation::text
    `, [input.workspaceId, input.source, input.eventId, workerId,
      input.payloadCiphertext ?? null, input.eventKind ?? null]);
    if (!claimed) return { kind: 'duplicate', status: 'processing' };
    return { kind: 'claimed', receiptId: input.eventId,
      payloadCiphertext: claimed.payload_ciphertext, eventKind: claimed.event_kind,
      generation: claimed.connection_generation === null ? null : Number(claimed.connection_generation),
      attemptCount: claimed.attempt_count };
  }

  async markReceipt(
    workspaceId: string, source: string, eventId: string,
    status: 'projected' | 'ignored' | 'failed', errorCode?: string,
  ): Promise<void> {
    await this.database.query(`
      UPDATE channels.webhook_receipts
         SET status = $4, last_error_code = $5,
             payload_ciphertext = CASE WHEN $4 IN ('projected','ignored') THEN NULL ELSE payload_ciphertext END,
             processed_at = CASE WHEN $4 IN ('projected','ignored') THEN now() ELSE NULL END,
             next_attempt_at = CASE WHEN $4 = 'failed'
               THEN now() + ((LEAST(attempt_count, 6) * 30) || ' seconds')::interval ELSE NULL END,
             lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
       WHERE workspace_id = $1 AND source = $2 AND event_id = $3
    `, [workspaceId, source, eventId, status, errorCode ?? null]);
  }

  /** 领取到期或租约过期的待处理回执，供 Worker 恢复投影。 */
  async claimDueReceipts(workerId: string, limit = 10): Promise<Array<{
    workspace_id: string; source: string; event_id: string; payload_ciphertext: string | null;
    event_kind: string | null; connection_generation: string | null; attempt_count: number;
  }>> {
    const { rows } = await this.database.query<{
      workspace_id: string; source: string; event_id: string; payload_ciphertext: string | null;
      event_kind: string | null; connection_generation: string | null; attempt_count: number;
    }>(`
      WITH candidates AS (
        SELECT workspace_id, source, event_id FROM channels.webhook_receipts
         WHERE payload_ciphertext IS NOT NULL
           AND (status = 'pending'
             OR (status = 'failed' AND (next_attempt_at IS NULL OR next_attempt_at < now()))
             OR (status = 'processing' AND lease_expires_at < now()))
         ORDER BY updated_at
         LIMIT $2
         FOR UPDATE SKIP LOCKED
      )
      UPDATE channels.webhook_receipts AS receipt
         SET status = 'processing', lease_owner = $1,
             lease_expires_at = now() + interval '90 seconds',
             attempt_count = attempt_count + 1, updated_at = now()
        FROM candidates
       WHERE receipt.workspace_id = candidates.workspace_id
         AND receipt.source = candidates.source AND receipt.event_id = candidates.event_id
       RETURNING receipt.workspace_id, receipt.source, receipt.event_id, receipt.payload_ciphertext,
                 receipt.event_kind, receipt.connection_generation::text, receipt.attempt_count
    `, [workerId, limit]);
    return rows;
  }

  async isCurrentGeneration(workspaceId: string, channelAccountId: string, generation: number): Promise<boolean> {
    const { rows: [row] } = await this.database.query<{ matches: boolean }>(`
      SELECT (
        EXISTS (SELECT 1 FROM channels.channel_accounts
                 WHERE workspace_id = $1 AND id = $2 AND connection_generation = $3 AND unbound_at IS NULL)
        AND EXISTS (SELECT 1 FROM channels.channel_device_sessions
                 WHERE workspace_id = $1 AND channel_account_id = $2 AND generation = $3 AND revoked_at IS NULL)
      ) AS matches
    `, [workspaceId, channelAccountId, generation]);
    return row?.matches === true;
  }

  async upsertConversation(input: {
    workspaceId: string; channelAccountId: string; chatwootConversationId: number;
    inboxId: number | null; status: string; lastMessageAt?: Date | null;
  }): Promise<ChatConversationRow> {
    const { rows: [row] } = await this.database.query<ChatConversationRow>(`
      INSERT INTO channels.chat_conversations
        (id, workspace_id, channel_account_id, chatwoot_conversation_id, inbox_id, status, last_message_at)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)
      ON CONFLICT (workspace_id, chatwoot_conversation_id) DO UPDATE
        SET status = EXCLUDED.status,
            inbox_id = COALESCE(EXCLUDED.inbox_id, channels.chat_conversations.inbox_id),
            last_message_at = GREATEST(
              COALESCE(channels.chat_conversations.last_message_at, EXCLUDED.last_message_at),
              COALESCE(EXCLUDED.last_message_at, channels.chat_conversations.last_message_at)
            ),
            resource_version = channels.chat_conversations.resource_version + 1,
            updated_at = now()
      RETURNING id, channel_account_id, chatwoot_conversation_id::text, inbox_id::text, status,
                resource_version::text, created_at, updated_at, last_message_at
    `, [input.workspaceId, input.channelAccountId, input.chatwootConversationId,
      input.inboxId, input.status, input.lastMessageAt ?? null]);
    if (!row) throw new Error('CHAT_CONVERSATION_UPSERT_FAILED');
    return row;
  }

  async findMessageByChatwootId(workspaceId: string, chatwootMessageId: number): Promise<ChatMessageRow | null> {
    const { rows: [row] } = await this.database.query<ChatMessageRow>(`
      SELECT id, conversation_id, chatwoot_message_id::text, direction, delivery_status,
             resource_version::text, sent_at, created_at
        FROM channels.chat_messages
       WHERE workspace_id = $1 AND chatwoot_message_id = $2
    `, [workspaceId, chatwootMessageId]);
    return row ?? null;
  }

  async upsertMessage(input: {
    workspaceId: string; conversationId: string; chatwootMessageId: number;
    direction: 'incoming' | 'outgoing'; deliveryStatus: string; sentAt?: Date | null;
  }): Promise<ChatMessageRow> {
    const { rows: [row] } = await this.database.query<ChatMessageRow>(`
      INSERT INTO channels.chat_messages
        (id, workspace_id, conversation_id, chatwoot_message_id, direction, delivery_status, sent_at)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)
      ON CONFLICT (workspace_id, chatwoot_message_id) DO UPDATE
        SET delivery_status = EXCLUDED.delivery_status,
            direction = EXCLUDED.direction,
            sent_at = COALESCE(EXCLUDED.sent_at, channels.chat_messages.sent_at),
            resource_version = channels.chat_messages.resource_version + 1,
            updated_at = now()
      RETURNING id, conversation_id, chatwoot_message_id::text, direction, delivery_status,
                resource_version::text, sent_at, created_at
    `, [input.workspaceId, input.conversationId, input.chatwootMessageId,
      input.direction, input.deliveryStatus, input.sentAt ?? null]);
    if (!row) throw new Error('CHAT_MESSAGE_UPSERT_FAILED');
    return row;
  }

  async upsertParticipant(input: {
    workspaceId: string; channelAccountId: string; chatwootContactId: number;
    fingerprint: string | null; identifierCipher: string | null; keyVersion: number | null;
  }): Promise<void> {
    await this.database.query(`
      INSERT INTO channels.chat_participants
        (id, workspace_id, channel_account_id, chatwoot_contact_id, participant_fingerprint,
         identifier_cipher, key_version)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)
      ON CONFLICT (workspace_id, chatwoot_contact_id) DO UPDATE
        SET resource_version = channels.chat_participants.resource_version + 1, updated_at = now()
    `, [input.workspaceId, input.channelAccountId, input.chatwootContactId,
      input.fingerprint, input.identifierCipher, input.keyVersion]);
  }

  async upsertAttachment(input: {
    workspaceId: string; messageId: string; chatwootAttachmentId: number;
    mimeType: string | null; fileSize: number | null; upstreamUrlCiphertext: string | null;
  }): Promise<void> {
    await this.database.query(`
      INSERT INTO channels.chat_attachments
        (id, workspace_id, message_id, chatwoot_attachment_id, mime_type, file_size, upstream_url_ciphertext)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)
      ON CONFLICT (workspace_id, chatwoot_attachment_id) DO UPDATE
        SET resource_version = channels.chat_attachments.resource_version + 1, updated_at = now()
    `, [input.workspaceId, input.messageId, input.chatwootAttachmentId,
      input.mimeType, input.fileSize, input.upstreamUrlCiphertext]);
  }

  async markConversationMessage(workspaceId: string, conversationId: string, sentAt: Date): Promise<void> {
    await this.database.query(`
      UPDATE channels.chat_conversations
         SET last_message_at = GREATEST(COALESCE(last_message_at, $3), $3),
             resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, conversationId, sentAt]);
  }

  async listConversations(workspaceId: string, limit: number, before: Date | null): Promise<ChatConversationRow[]> {
    const { rows } = await this.database.query<ChatConversationRow>(`
      SELECT conversation.id, conversation.channel_account_id, conversation.chatwoot_conversation_id::text,
             conversation.inbox_id::text, conversation.status, conversation.resource_version::text,
             conversation.created_at, conversation.updated_at, conversation.last_message_at,
             account.display_name AS channel_display_name, account.status AS channel_status
        FROM channels.chat_conversations AS conversation
        JOIN channels.channel_accounts AS account
          ON account.workspace_id = conversation.workspace_id AND account.id = conversation.channel_account_id
       WHERE conversation.workspace_id = $1
         AND ($3::timestamptz IS NULL OR conversation.updated_at < $3)
       ORDER BY conversation.updated_at DESC, conversation.id DESC
       LIMIT $2
    `, [workspaceId, limit, before]);
    return rows;
  }

  async getConversation(workspaceId: string, conversationId: string): Promise<ChatConversationRow | null> {
    const { rows: [row] } = await this.database.query<ChatConversationRow>(`
      SELECT conversation.id, conversation.channel_account_id, conversation.chatwoot_conversation_id::text,
             conversation.inbox_id::text, conversation.status, conversation.resource_version::text,
             conversation.created_at, conversation.updated_at, conversation.last_message_at,
             account.display_name AS channel_display_name, account.status AS channel_status
        FROM channels.chat_conversations AS conversation
        JOIN channels.channel_accounts AS account
          ON account.workspace_id = conversation.workspace_id AND account.id = conversation.channel_account_id
       WHERE conversation.workspace_id = $1 AND conversation.id = $2
    `, [workspaceId, conversationId]);
    return row ?? null;
  }

  async listMessages(
    workspaceId: string, conversationId: string, limit: number,
    before: { createdAt: Date; id: string | null } | null,
  ): Promise<ChatMessageRow[]> {
    const { rows } = await this.database.query<ChatMessageRow>(`
      SELECT id, conversation_id, chatwoot_message_id::text, direction, delivery_status,
             resource_version::text, sent_at, created_at
        FROM channels.chat_messages
       WHERE workspace_id = $1 AND conversation_id = $2
         AND ($4::timestamptz IS NULL
           OR created_at < $4
           OR (created_at = $4 AND $5::uuid IS NOT NULL AND id < $5::uuid))
       ORDER BY created_at DESC, id DESC
       LIMIT $3
    `, [workspaceId, conversationId, limit, before?.createdAt ?? null, before?.id ?? null]);
    return rows;
  }

  async getMessage(workspaceId: string, conversationId: string, messageId: string): Promise<ChatMessageRow | null> {
    const { rows: [row] } = await this.database.query<ChatMessageRow>(`
      SELECT id, conversation_id, chatwoot_message_id::text, direction, delivery_status,
             resource_version::text, sent_at, created_at
        FROM channels.chat_messages WHERE workspace_id = $1 AND conversation_id = $2 AND id = $3
    `, [workspaceId, conversationId, messageId]);
    return row ?? null;
  }

  async getAttachment(
    workspaceId: string, conversationId: string, messageId: string, attachmentId: string,
  ): Promise<ChatAttachmentRow | null> {
    const { rows: [row] } = await this.database.query<ChatAttachmentRow>(`
      SELECT attachment.id, attachment.message_id, attachment.chatwoot_attachment_id::text,
             attachment.mime_type, attachment.file_size::text, attachment.upstream_url_ciphertext
        FROM channels.chat_attachments AS attachment
        JOIN channels.chat_messages AS message
          ON message.workspace_id = attachment.workspace_id AND message.id = attachment.message_id
       WHERE attachment.workspace_id = $1 AND message.conversation_id = $2
         AND message.id = $3 AND attachment.id = $4
    `, [workspaceId, conversationId, messageId, attachmentId]);
    return row ?? null;
  }

  async getPersonalConversation(
    workspaceId: string, channelId: string, sender: string,
  ): Promise<{ chatwoot_contact_id: string; chatwoot_conversation_id: string } | null> {
    const { rows: [row] } = await this.database.query<{
      chatwoot_contact_id: string; chatwoot_conversation_id: string;
    }>(`
      SELECT chatwoot_contact_id::text, chatwoot_conversation_id::text
        FROM channels.personal_conversations
       WHERE workspace_id = $1 AND channel_id = $2 AND sender_identifier = $3
    `, [workspaceId, channelId, sender]);
    return row ?? null;
  }

  async savePersonalConversation(input: {
    workspaceId: string; channelId: string; sender: string;
    chatwootContactId: number; chatwootConversationId: number;
  }): Promise<void> {
    await this.database.query(`
      INSERT INTO channels.personal_conversations
        (workspace_id, channel_id, sender_identifier, chatwoot_contact_id, chatwoot_conversation_id)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (workspace_id, channel_id, sender_identifier) DO UPDATE
        SET chatwoot_contact_id = EXCLUDED.chatwoot_contact_id,
            chatwoot_conversation_id = EXCLUDED.chatwoot_conversation_id,
            updated_at = now()
    `, [input.workspaceId, input.channelId, input.sender,
      input.chatwootContactId, input.chatwootConversationId]);
  }

  async recordBridgeStatus(
    workspaceId: string, channelAccountId: string, generation: number,
    status: 'connected' | 'disconnected' | 'error',
  ): Promise<{ id: string; status: string; resource_version: string } | null> {
    const mapped = status === 'connected' ? 'connected' : status === 'error' ? 'action_required' : 'disconnected';
    const health = status === 'connected' ? 'healthy' : status === 'error' ? 'unavailable' : 'degraded';
    const { rows: [session] } = await this.database.query<{ generation: string }>(`
      UPDATE channels.channel_device_sessions
         SET status = $4, connected_at = CASE WHEN $4 = 'connected' THEN COALESCE(connected_at, now()) END,
             disconnected_at = CASE WHEN $4 = 'disconnected' THEN now() END, updated_at = now()
       WHERE workspace_id = $1 AND channel_account_id = $2 AND generation = $3 AND revoked_at IS NULL
       RETURNING generation::text
    `, [workspaceId, channelAccountId, generation, status === 'error' ? 'error' : status]);
    if (!session) return null;
    const { rows: [account] } = await this.database.query<{
      id: string; status: string; resource_version: string;
    }>(`
      UPDATE channels.channel_accounts
         SET status = $4, health_status = $5,
             resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2 AND connection_generation = $3 AND unbound_at IS NULL
       RETURNING id, status, resource_version::text
    `, [workspaceId, channelAccountId, generation, mapped, health]);
    return account ?? null;
  }

  async getConversationStatus(workspaceId: string, conversationId: string): Promise<string | null> {
    const { rows: [row] } = await this.database.query<{ status: string }>(`
      SELECT status FROM channels.chat_conversations WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, conversationId]);
    return row?.status ?? null;
  }

  async listAttachments(workspaceId: string, messageIds: string[]): Promise<ChatAttachmentRow[]> {
    if (!messageIds.length) return [];
    const { rows } = await this.database.query<ChatAttachmentRow>(`
      SELECT id, message_id, chatwoot_attachment_id::text, mime_type, file_size::text, upstream_url_ciphertext
        FROM channels.chat_attachments
       WHERE workspace_id = $1 AND message_id = ANY($2::uuid[])
       ORDER BY created_at
    `, [workspaceId, messageIds]);
    return rows;
  }

  async receiptCount(workspaceId: string, source: string, eventId: string): Promise<number> {
    const { rows: [{ count }] } = await this.database.query<{ count: string }>(`
      SELECT count(*)::text FROM channels.webhook_receipts
       WHERE workspace_id = $1 AND source = $2 AND event_id = $3
    `, [workspaceId, source, eventId]);
    return Number(count);
  }

  async ping(): Promise<boolean> {
    try {
      await this.database.query('SELECT 1');
      return true;
    } catch (error) {
      this.logger.warn('聊天读模型存储不可用 ' + channelDatabaseErrorCode(error));
      return false;
    }
  }

  async conversationPeerMapping(workspaceId: string, conversationId: string): Promise<{
    channel_account_id: string; connection_generation: string; account_status: string;
    session_status: string | null; peer_identifier: string | null;
  } | null> {
    const { rows: [row] } = await this.database.query<{
      channel_account_id: string; connection_generation: string; account_status: string;
      session_status: string | null; peer_identifier: string | null;
    }>(`
      SELECT conversation.channel_account_id,
             account.connection_generation::text,
             account.status AS account_status,
             session.status AS session_status,
             personal.sender_identifier AS peer_identifier
        FROM channels.chat_conversations AS conversation
        JOIN channels.channel_accounts AS account
          ON account.workspace_id = conversation.workspace_id AND account.id = conversation.channel_account_id
        LEFT JOIN channels.channel_device_sessions AS session
          ON session.workspace_id = account.workspace_id AND session.channel_account_id = account.id
         AND session.generation = account.connection_generation AND session.revoked_at IS NULL
        LEFT JOIN LATERAL (
          SELECT sender_identifier FROM channels.personal_conversations AS personal
           WHERE personal.workspace_id = conversation.workspace_id
             AND personal.channel_id = conversation.channel_account_id
             AND personal.chatwoot_conversation_id = conversation.chatwoot_conversation_id
           ORDER BY personal.updated_at DESC LIMIT 1
        ) AS personal ON true
       WHERE conversation.workspace_id = $1 AND conversation.id = $2
    `, [workspaceId, conversationId]);
    return row ?? null;
  }
}

export type { PoolClient };
