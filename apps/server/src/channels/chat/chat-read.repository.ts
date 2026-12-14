import { Injectable, Logger } from '@nestjs/common';
import { normalizePhoneDigits } from '@gain-saas/shared';
import type { PoolClient } from 'pg';
import { ChannelDatabase, channelDatabaseErrorCode } from '../persistence/channel-database.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';

const WHATSAPP_PN_JID_RE = /^([1-9]\d{6,14})(?::[0-9]+)?@(?:s\.whatsapp\.net|c\.us)$/iu;
const WHATSAPP_LID_JID_RE = /@lid$/iu;

/**
 * S-114 共用号码解析：从 WhatsApp `sender_identifier` 提取可核对的纯数字手机号。
 * - 先去掉 JID `@...` 与 `:设备后缀`（如 `49301111111:12@s.whatsapp.net` → `49301111111`），再比纯数字；
 * - 严格拒绝 `@lid`（不透明 LID 不是手机号，绝不当作手机号匹配）。
 */
export function extractWhatsappInboundPhoneDigits(
  senderIdentifier: string | null | undefined,
): string | null {
  if (typeof senderIdentifier !== 'string') return null;
  const trimmed = senderIdentifier.trim();
  if (!trimmed || WHATSAPP_LID_JID_RE.test(trimmed)) return null;
  const jid = WHATSAPP_PN_JID_RE.exec(trimmed);
  if (jid) return jid[1]!;
  if (trimmed.includes('@')) return null;
  return normalizePhoneDigits(trimmed);
}

export type ChatInboxMapping = {
  workspace_id: string;
  channel_account_id: string;
  display_name: string;
  connection_status: string;
  chatwoot_inbox_id: string;
  account_fingerprint?: string | null;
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
  updated_at_cursor?: string;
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

  async findAccountInbox(workspaceId: string, channelAccountId: string, generation: number): Promise<ChatInboxMapping | null> {
    const { rows: [row] } = await this.database.query<ChatInboxMapping>(`
      SELECT account.workspace_id, account.id AS channel_account_id, account.display_name,
             account.status AS connection_status, account.chatwoot_inbox_id::text,
             account.account_fingerprint
        FROM channels.channel_accounts AS account
       WHERE account.workspace_id = $1 AND account.id = $2
         AND account.provider = 'whatsapp' AND account.connection_generation = $3
         AND account.status = 'connected' AND account.account_fingerprint IS NOT NULL
         AND account.unbound_at IS NULL AND account.unbind_requested_at IS NULL
         AND EXISTS (
           SELECT 1 FROM channels.channel_device_sessions
            WHERE workspace_id = $1 AND channel_account_id = $2 AND generation = $3
              AND status = 'connected' AND revoked_at IS NULL
         )
         AND EXISTS (
           SELECT 1 FROM channels.workspace_bindings
            WHERE workspace_id = $1 AND status = 'active' AND personal_whatsapp_enabled
         )
    `, [workspaceId, channelAccountId, generation]);
    return row ?? null;
  }

  async hasProjectedInboundMessage(workspaceId: string, stableSourceId: string): Promise<boolean> {
    const { rows: [row] } = await this.database.query<{ exists: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM channels.webhook_receipts
         WHERE workspace_id = $1 AND source = 'personal_whatsapp_message'
           AND event_id = $2 AND status = 'projected'
      ) AS exists
    `, [workspaceId, stableSourceId]);
    return row?.exists === true;
  }

  /**
   * 原子提交个人 WhatsApp 入站投影：按与解绑/重绑一致的 workspace_bindings 锁顺序重新核对
   * 账号世代或当前同 Inbox 活动归属，避免并发重绑时将新会话误写到已解绑旧账号。
   */
  async commitInboundConversation(input: {
    workspaceId: string;
    channelAccountId: string;
    generation: number;
    inboxId: number;
    sender: string;
    chatwootContactId: number;
    chatwootConversationId: number;
    chatwootMessageId: number;
    sentAt: Date;
    stableSourceId: string | null;
  }): Promise<{ conversation: ChatConversationRow; message: ChatMessageRow; resolvedAccountId: string } | null> {
    return this.database.transaction(async (client) => {
      const { rows: [binding] } = await client.query<{ status: string; personal_whatsapp_enabled: boolean }>(`
        SELECT status, personal_whatsapp_enabled
          FROM channels.workspace_bindings
         WHERE workspace_id = $1 FOR UPDATE
      `, [input.workspaceId]);
      if (!binding || binding.status !== 'active' || !binding.personal_whatsapp_enabled) return null;

      // 优先核对原账号与同代会话；若等待上游期间已完成同空间重绑，则切到当前持有同一 Inbox 的活动账号。
      const { rows: [current] } = await client.query<{ id: string }>(`
        SELECT account.id
          FROM channels.channel_accounts AS account
         WHERE account.workspace_id = $1 AND account.id = $2
           AND account.provider = 'whatsapp' AND account.connection_generation = $3
           AND account.chatwoot_inbox_id = $4 AND account.status = 'connected'
           AND account.unbound_at IS NULL AND account.unbind_requested_at IS NULL
           AND EXISTS (
             SELECT 1 FROM channels.channel_device_sessions
              WHERE workspace_id = $1 AND channel_account_id = $2 AND generation = $3
                AND status = 'connected' AND revoked_at IS NULL
           )
      `, [input.workspaceId, input.channelAccountId, input.generation, input.inboxId]);
      let resolvedAccountId = current?.id ?? null;
      if (!resolvedAccountId) {
        const { rows: [owner] } = await client.query<{ id: string }>(`
          SELECT account.id
            FROM channels.channel_accounts AS account
           WHERE account.workspace_id = $1 AND account.provider = 'whatsapp'
             AND account.chatwoot_inbox_id = $2 AND account.status = 'connected'
             AND account.unbound_at IS NULL AND account.unbind_requested_at IS NULL
           LIMIT 1
        `, [input.workspaceId, input.inboxId]);
        resolvedAccountId = owner?.id ?? null;
      }
      if (!resolvedAccountId) return null;

      await client.query(`
        INSERT INTO channels.personal_conversations
          (workspace_id, channel_id, sender_identifier, chatwoot_contact_id, chatwoot_conversation_id)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (workspace_id, channel_id, sender_identifier) DO UPDATE
          SET chatwoot_contact_id = EXCLUDED.chatwoot_contact_id,
              chatwoot_conversation_id = EXCLUDED.chatwoot_conversation_id,
              updated_at = now()
      `, [input.workspaceId, resolvedAccountId, input.sender, input.chatwootContactId, input.chatwootConversationId]);

      const { rows: [conversation] } = await client.query<ChatConversationRow>(`
        INSERT INTO channels.chat_conversations
          (id, workspace_id, channel_account_id, chatwoot_conversation_id, inbox_id, status, last_message_at)
        VALUES (gen_random_uuid(), $1, $2, $3, $4, 'open', $5)
        ON CONFLICT (workspace_id, chatwoot_conversation_id) DO UPDATE
          SET channel_account_id = EXCLUDED.channel_account_id,
              status = EXCLUDED.status,
              inbox_id = COALESCE(EXCLUDED.inbox_id, channels.chat_conversations.inbox_id),
              last_message_at = GREATEST(
                COALESCE(channels.chat_conversations.last_message_at, EXCLUDED.last_message_at),
                COALESCE(EXCLUDED.last_message_at, channels.chat_conversations.last_message_at)
              ),
              resource_version = channels.chat_conversations.resource_version + 1,
              updated_at = now()
        RETURNING id, channel_account_id, chatwoot_conversation_id::text, inbox_id::text, status,
                  resource_version::text, created_at, updated_at, last_message_at
      `, [input.workspaceId, resolvedAccountId, input.chatwootConversationId, input.inboxId, input.sentAt]);
      if (!conversation) throw new Error('CHAT_CONVERSATION_UPSERT_FAILED');

      await client.query(`
        INSERT INTO channels.chat_participants
          (id, workspace_id, channel_account_id, chatwoot_contact_id, participant_fingerprint,
           identifier_cipher, key_version)
        VALUES (gen_random_uuid(), $1, $2, $3, NULL, NULL, NULL)
        ON CONFLICT (workspace_id, chatwoot_contact_id) DO UPDATE
          SET channel_account_id = EXCLUDED.channel_account_id,
              resource_version = channels.chat_participants.resource_version + 1,
              updated_at = now()
      `, [input.workspaceId, resolvedAccountId, input.chatwootContactId]);

      const { rows: [message] } = await client.query<ChatMessageRow>(`
        INSERT INTO channels.chat_messages
          (id, workspace_id, conversation_id, chatwoot_message_id, direction, delivery_status, sent_at)
        VALUES (gen_random_uuid(), $1, $2, $3, 'incoming', 'received', $4)
        ON CONFLICT (workspace_id, chatwoot_message_id) DO UPDATE
          SET delivery_status = EXCLUDED.delivery_status,
              direction = EXCLUDED.direction,
              sent_at = COALESCE(EXCLUDED.sent_at, channels.chat_messages.sent_at),
              resource_version = channels.chat_messages.resource_version + 1,
              updated_at = now()
        RETURNING id, conversation_id, chatwoot_message_id::text, direction, delivery_status,
                  resource_version::text, sent_at, created_at
      `, [input.workspaceId, conversation.id, input.chatwootMessageId, input.sentAt]);
      if (!message) throw new Error('CHAT_MESSAGE_UPSERT_FAILED');

      if (input.stableSourceId) {
        await client.query(`
          INSERT INTO channels.webhook_receipts
            (workspace_id, source, event_id, status, processed_at)
          VALUES ($1, 'personal_whatsapp_message', $2, 'projected', now())
          ON CONFLICT (workspace_id, source, event_id) DO UPDATE
            SET status = 'projected', processed_at = now(), updated_at = now()
        `, [input.workspaceId, input.stableSourceId]);
      }

      return { conversation, message, resolvedAccountId };
    });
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
    // The worker replays the first authenticated payload on its own lease.
    // A repeated callback cannot replace ciphertext that is awaiting recovery.
    if (row.payload_ciphertext !== null || row.status === 'projected' || row.status === 'ignored') {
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
         AND payload_ciphertext IS NULL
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
    status: 'projected' | 'ignored' | 'failed', errorCode: string | undefined,
    workerId: string, attemptCount: number,
  ): Promise<void> {
    await this.database.query(`
      UPDATE channels.webhook_receipts
         SET status = $4, last_error_code = $5,
             payload_ciphertext = CASE WHEN $4 IN ('projected','ignored') THEN NULL ELSE payload_ciphertext END,
             processed_at = CASE WHEN $4 IN ('projected','ignored') THEN now() ELSE NULL END,
             next_attempt_at = CASE WHEN $4 = 'failed'
               THEN now() + ((LEAST(GREATEST(attempt_count, 1), 6) * 30) || ' seconds')::interval ELSE NULL END,
             lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
       WHERE workspace_id = $1 AND source = $2 AND event_id = $3
         AND status = 'processing' AND lease_owner = $6 AND attempt_count = $7
         AND lease_expires_at > clock_timestamp()
    `, [workspaceId, source, eventId, status, errorCode ?? null, workerId, attemptCount]);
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
        SET channel_account_id = EXCLUDED.channel_account_id,
            status = EXCLUDED.status,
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
        SET channel_account_id = EXCLUDED.channel_account_id,
            resource_version = channels.chat_participants.resource_version + 1, updated_at = now()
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

  async listConversations(
    workspaceId: string,
    limit: number,
    before: { updatedAtText: string; id: string | null } | null,
  ): Promise<ChatConversationRow[]> {
    const { rows } = await this.database.query<ChatConversationRow>(`
      SELECT conversation.id, conversation.channel_account_id, conversation.chatwoot_conversation_id::text,
             conversation.inbox_id::text, conversation.status, conversation.resource_version::text,
             conversation.created_at, conversation.updated_at,
             to_char(conversation.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_cursor,
             conversation.last_message_at,
             account.display_name AS channel_display_name, account.status AS channel_status
        FROM channels.chat_conversations AS conversation
        JOIN channels.channel_accounts AS account
          ON account.workspace_id = conversation.workspace_id AND account.id = conversation.channel_account_id
       WHERE conversation.workspace_id = $1
         AND ($3::timestamptz IS NULL
           OR conversation.updated_at < $3::timestamptz
           OR (conversation.updated_at = $3::timestamptz AND $4::uuid IS NOT NULL AND conversation.id < $4::uuid))
       ORDER BY conversation.updated_at DESC, conversation.id DESC
       LIMIT $2
    `, [workspaceId, limit, before?.updatedAtText ?? null, before?.id ?? null]);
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
    conversation_inbox_id: string | null; account_inbox_id: string | null;
  } | null> {
    const { rows: [row] } = await this.database.query<{
      channel_account_id: string; connection_generation: string; account_status: string;
      session_status: string | null; peer_identifier: string | null;
      conversation_inbox_id: string | null; account_inbox_id: string | null;
    }>(`
      SELECT conversation.channel_account_id,
             account.connection_generation::text,
             account.status AS account_status,
             session.status AS session_status,
             personal.sender_identifier AS peer_identifier,
             conversation.inbox_id::text AS conversation_inbox_id,
             account.chatwoot_inbox_id::text AS account_inbox_id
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

  /**
   * S-114：核实当前工作空间内是否存在客户主动发来的 WhatsApp 原会话（至少一条 incoming 消息），
   * 严格绑定到真正发来消息的来信号码与会话：
   * 1) 只有来信会话的 sender_identifier 规范数字与目标 phoneDigits 完全一致时，matchedByPhone 才为 true；
   * 2) 若号码未命中，但该线索确实关联了一条已有来信的 WhatsApp 原会话，则仅返回 matchedByPhone=false
   *    及原会话来信号码，供上层明确禁用对外发起并提示号码不一致，绝不对未联系过的号码放行首条消息。
   */
  async findVerifiedInboundWhatsapp(
    workspaceId: string,
    input: { leadId?: string | null; phoneDigits?: string | null },
  ): Promise<{
    matchedByPhone: boolean;
    conversationId: string;
    lastInboundAt: Date;
    inboundPhoneDigits: string | null;
  } | null> {
    if (!this.configured) return null;
    const leadId = input.leadId?.trim() || null;
    const phoneDigits = input.phoneDigits?.trim() || null;
    if (!leadId && !phoneDigits) return null;

    if (phoneDigits) {
      const { rows } = await this.database.query<{
        conversation_id: string;
        last_inbound_at: Date | string;
        sender_identifier: string;
      }>(`
        SELECT conversation.id AS conversation_id,
               MAX(COALESCE(msg.sent_at, msg.created_at)) AS last_inbound_at,
               personal.sender_identifier AS sender_identifier
          FROM channels.chat_conversations AS conversation
          JOIN channels.channel_accounts AS account
            ON account.workspace_id = conversation.workspace_id
           AND account.id = conversation.channel_account_id
           AND account.provider = 'whatsapp'
           AND account.unbound_at IS NULL
          JOIN channels.chat_messages AS msg
            ON msg.workspace_id = conversation.workspace_id
           AND msg.conversation_id = conversation.id
           AND msg.direction = 'incoming'
          JOIN channels.personal_conversations AS personal
            ON personal.workspace_id = conversation.workspace_id
           AND personal.channel_id = conversation.channel_account_id
           AND personal.chatwoot_conversation_id = conversation.chatwoot_conversation_id
           AND personal.sender_identifier !~* '@lid$'
           AND regexp_replace(
                 split_part(split_part(personal.sender_identifier, '@', 1), ':', 1),
                 '[^0-9]', '', 'g'
               ) = $2
         WHERE conversation.workspace_id = $1
         GROUP BY conversation.id, personal.sender_identifier
         ORDER BY last_inbound_at DESC
         LIMIT 10
      `, [workspaceId, phoneDigits]);

      for (const phoneRow of rows) {
        const extracted = extractWhatsappInboundPhoneDigits(phoneRow.sender_identifier);
        if (extracted && extracted === phoneDigits) {
          const at =
            phoneRow.last_inbound_at instanceof Date
              ? phoneRow.last_inbound_at
              : new Date(phoneRow.last_inbound_at);
          return {
            matchedByPhone: true,
            conversationId: phoneRow.conversation_id,
            lastInboundAt: Number.isNaN(at.getTime()) ? new Date(0) : at,
            inboundPhoneDigits: extracted,
          };
        }
      }
    }

    if (!leadId) return null;

    const { rows: [leadRow] } = await this.database.query<{
      conversation_id: string;
      last_inbound_at: Date | string;
      sender_identifier: string | null;
    }>(`
      SELECT conversation.id AS conversation_id,
             MAX(COALESCE(msg.sent_at, msg.created_at)) AS last_inbound_at,
             MAX(personal.sender_identifier) AS sender_identifier
        FROM channels.chat_conversations AS conversation
        JOIN channels.channel_accounts AS account
          ON account.workspace_id = conversation.workspace_id
         AND account.id = conversation.channel_account_id
         AND account.provider = 'whatsapp'
         AND account.unbound_at IS NULL
        JOIN channels.chat_messages AS msg
          ON msg.workspace_id = conversation.workspace_id
         AND msg.conversation_id = conversation.id
         AND msg.direction = 'incoming'
        JOIN channels.chat_context_links AS link
          ON link.workspace_id = conversation.workspace_id
         AND link.conversation_id = conversation.id
         AND link.kind = 'lead'
         AND LOWER(link.reference_id) = LOWER($2)
        LEFT JOIN channels.personal_conversations AS personal
          ON personal.workspace_id = conversation.workspace_id
         AND personal.channel_id = conversation.channel_account_id
         AND personal.chatwoot_conversation_id = conversation.chatwoot_conversation_id
       WHERE conversation.workspace_id = $1
       GROUP BY conversation.id
       ORDER BY last_inbound_at DESC
       LIMIT 1
    `, [workspaceId, leadId]);

    if (!leadRow) return null;
    const at =
      leadRow.last_inbound_at instanceof Date
        ? leadRow.last_inbound_at
        : new Date(leadRow.last_inbound_at);
    return {
      matchedByPhone: false,
      conversationId: leadRow.conversation_id,
      lastInboundAt: Number.isNaN(at.getTime()) ? new Date(0) : at,
      inboundPhoneDigits: extractWhatsappInboundPhoneDigits(leadRow.sender_identifier),
    };
  }
}

export type { PoolClient };
