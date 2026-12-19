import { Injectable, Logger } from '@nestjs/common';
import { normalizePhoneDigits } from '@gain-saas/shared';
import type { PoolClient } from 'pg';
import { ChannelDatabase, channelDatabaseErrorCode } from '../persistence/channel-database.js';
import type { MissingAttachmentPlaceholder, PeerAliasEntry } from './chat-peer-identity.js';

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
  origin_channel_account_id: string | null;
  chatwoot_conversation_id: string;
  inbox_id: string | null;
  status: string;
  resource_version: string;
  created_at: Date;
  updated_at: Date;
  updated_at_cursor?: string;
  sort_at_cursor?: string;
  last_message_at: Date | null;
  primary_participant_id: string | null;
  peer_push_name: string | null;
  peer_masked_identifier: string | null;
  peer_stable_short_code: string | null;
  last_message_direction: 'incoming' | 'outgoing' | null;
  last_message_origin: 'unknown' | 'inbound_peer' | 'saas_web' | 'other_device' | 'manual_phone_note' | null;
  last_message_preview_cipher: string | null;
  last_message_media_kind: string | null;
  last_inbound_at: Date | null;
  last_outbound_at: Date | null;
  has_delivery_issue: boolean;
  channel_display_name?: string;
  channel_external_identifier?: string | null;
  channel_status?: string;
  unread_count?: number;
  awaiting_since?: Date | null;
  personal_sender_identifier?: string | null;
  primary_chatwoot_contact_id?: string | null;
  primary_peer_hydrated_at?: Date | null;
  primary_pn_jid?: string | null;
  primary_lid_jid?: string | null;
};

export type ChatMessageRow = {
  id: string;
  conversation_id: string;
  chatwoot_message_id: string;
  direction: string;
  origin: 'unknown' | 'inbound_peer' | 'saas_web' | 'other_device';
  author_user_id: string | null;
  command_id: string | null;
  platform_message_id: string | null;
  account_fingerprint: string | null;
  connection_generation: string | null;
  media_placeholder_json: unknown;
  delivery_status: string;
  resource_version: string;
  sent_at: Date | null;
  created_at: Date;
  sort_at_cursor?: string;
};

export type ChatAttachmentRow = {
  id: string;
  message_id: string;
  chatwoot_attachment_id: string;
  mime_type: string | null;
  file_size: string | null;
  upstream_url_ciphertext: string | null;
  original_filename: string | null;
  detected_mime_type: string | null;
  media_category: string | null;
  availability_status: string;
  failure_code: string | null;
  retryable: boolean;
  platform_message_id: string | null;
};

export type ChatDeliveryItemRow = {
  id: string;
  delivery_id: string;
  message_id: string;
  command_id: string | null;
  item_index: number;
  item_kind: string;
  filename: string | null;
  mime_type: string | null;
  status: string;
  platform_message_id: string | null;
  error_code: string | null;
  submitted_at: Date | null;
};

export type ChatManualNoteRow = {
  id: string;
  conversation_id: string;
  actor_user_id: string;
  occurred_at: Date;
  summary_cipher: string;
  reconciled_message_id: string | null;
  created_at: Date;
};

export type ChatContextLinkWithManual = {
  conversation_id: string;
  kind: 'lead' | 'customer';
  reference_id: string;
  manual_buyer_name: string | null;
  manual_company_name: string | null;
};

export type ChatReceiptClaim =
  | { kind: 'claimed'; receiptId: string; payloadCiphertext: string | null; eventKind: string | null; generation: number | null; attemptCount: number }
  | { kind: 'duplicate'; status: string };

export type WhatsappMessageIdentity = {
  workspaceId: string;
  channelAccountId: string;
  generation: number;
  conversationId: string;
  direction: 'incoming' | 'outgoing';
  platformMessageId: string;
  accountFingerprint: string | null;
  sentAt: Date | null;
  contentDigest: string | null;
};

export type WhatsappProjectionLease = {
  workspaceId: string;
  source: 'personal_whatsapp_message' | 'personal_whatsapp_peer_init';
  eventId: string;
  workerId: string;
  attemptCount: number;
  writeStarted: boolean;
  conversationId: number | null;
};

const CONVERSATION_RETURNING_COLUMNS = `
  id, channel_account_id, origin_channel_account_id, chatwoot_conversation_id::text,
  inbox_id::text, status, resource_version::text, created_at, updated_at, last_message_at,
  primary_participant_id, peer_push_name, peer_masked_identifier, peer_stable_short_code,
  last_message_direction, last_message_origin, last_message_preview_cipher,
  last_message_media_kind, last_inbound_at, last_outbound_at, has_delivery_issue
`;

const MESSAGE_COLUMNS = `
  id, conversation_id, chatwoot_message_id::text, direction, origin,
  author_user_id, command_id, platform_message_id, account_fingerprint,
  connection_generation::text, media_placeholder_json, delivery_status,
  resource_version::text, sent_at, created_at
`;

const ATTACHMENT_COLUMNS = `
  id, message_id, chatwoot_attachment_id::text, mime_type, file_size::text,
  upstream_url_ciphertext, original_filename, detected_mime_type, media_category,
  availability_status, failure_code, retryable, platform_message_id
`;

// A submission is evidence of our reply, not delivery or fulfilment of a reminder.
// When times tie, keep the incoming turn visible rather than guessing its order.
const awaitingSinceSql = `(
  SELECT min(COALESCE(incoming.sent_at, incoming.created_at))
    FROM channels.chat_messages AS incoming
   WHERE incoming.workspace_id = conversation.workspace_id
     AND incoming.conversation_id = conversation.id
     AND incoming.direction = 'incoming' AND incoming.origin = 'inbound_peer'
     AND incoming.delivery_status = 'received'
     AND COALESCE(incoming.sent_at, incoming.created_at) >= COALESCE((
       SELECT max(COALESCE(reply.sent_at, reply.created_at))
         FROM channels.chat_messages AS reply
        WHERE reply.workspace_id = conversation.workspace_id
          AND reply.conversation_id = conversation.id
          AND reply.direction = 'outgoing' AND reply.origin IN ('other_device', 'saas_web')
          AND reply.delivery_status = 'submitted_to_device'
     ), '-infinity'::timestamptz)
)`;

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

  async findActiveWhatsappAccountWorkspace(channelAccountId: string): Promise<string | null> {
    if (!this.database.configured || !/^[0-9a-f-]{36}$/i.test(channelAccountId)) return null;
    const { rows: [row] } = await this.database.query<{ workspace_id: string }>(`
      SELECT workspace_id
        FROM channels.channel_accounts
       WHERE id = $1::uuid
         AND provider = 'whatsapp'
         AND unbound_at IS NULL
       LIMIT 1
    `, [channelAccountId]);
    return row?.workspace_id ?? null;
  }

  async findInbox(workspaceId: string, chatwootInboxId: number): Promise<ChatInboxMapping | null> {
    const { rows: [row] } = await this.database.query<ChatInboxMapping>(`
      SELECT account.workspace_id, account.id AS channel_account_id, account.display_name,
             account.status AS connection_status, account.chatwoot_inbox_id::text,
             account.account_fingerprint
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

  async classifyWhatsappMessage(
    input: WhatsappMessageIdentity,
    executor: Pick<ChannelDatabase, 'query'> = this.database,
  ): Promise<'new' | 'duplicate' | 'uncertain'> {
    const { rows } = await executor.query<{
      origin_channel_account_id: string | null;
      connection_generation: string | null;
      sent_at: Date | null;
      content_digest: string | null;
      boundary: Date | null;
      original_unbound_at: Date | null;
    }>(`
      WITH RECURSIVE account_chain(id) AS (
        SELECT $5::uuid
        UNION
        SELECT link.previous_account_id FROM channels.channel_account_rebind_links AS link
          JOIN account_chain ON link.current_account_id = account_chain.id
         WHERE link.workspace_id = $1 AND link.account_fingerprint = $6
      )
      SELECT message.origin_channel_account_id, message.connection_generation::text,
             message.sent_at, message.content_digest, origin.unbound_at AS original_unbound_at,
             CASE WHEN message.origin_channel_account_id = $5 THEN session.connected_at
                  ELSE GREATEST(origin.unbound_at, session.connected_at) END AS boundary
        FROM channels.chat_messages AS message
        LEFT JOIN channels.channel_accounts AS origin
          ON origin.workspace_id = message.workspace_id AND origin.id = message.origin_channel_account_id
        LEFT JOIN channels.channel_device_sessions AS session
          ON session.workspace_id = message.workspace_id AND session.channel_account_id = $5 AND session.generation = $7
       WHERE message.workspace_id = $1 AND message.conversation_id = $2 AND message.direction = $3
         AND message.platform_message_id = $4
         AND (message.origin_channel_account_id IN (SELECT id FROM account_chain)
              OR message.origin_channel_account_id IS NULL)
    `, [input.workspaceId, input.conversationId, input.direction, input.platformMessageId,
      input.channelAccountId, input.accountFingerprint, input.generation]);

    if (rows.some(row => row.origin_channel_account_id === input.channelAccountId
      && Number(row.connection_generation) === input.generation)) return 'duplicate';

    const sentAt = input.sentAt?.getTime();
    if (sentAt !== undefined && input.contentDigest && rows.some(row =>
      row.origin_channel_account_id !== null && row.content_digest === input.contentDigest
      && row.sent_at !== null && (row.sent_at.getTime() === sentAt
        || (row.original_unbound_at !== null && sentAt <= row.original_unbound_at.getTime())),
    )) return 'duplicate';

    return rows.every(row => row.origin_channel_account_id !== null && row.sent_at
      && row.boundary && row.content_digest && input.contentDigest && sentAt !== undefined
      && sentAt > row.boundary.getTime() && sentAt !== row.sent_at.getTime()
      && input.contentDigest !== row.content_digest)
      ? 'new' : 'uncertain';
  }

  async findLegacyWhatsappProjection(
    input: WhatsappMessageIdentity,
    sender: string,
    senderAliases: ReadonlyArray<PeerAliasEntry>,
    legacySourceIds: readonly string[],
  ): Promise<{ messageId: number; sourceIds: string[] } | null> {
    if (!input.accountFingerprint || legacySourceIds.length === 0) return null;
    const { rows } = await this.database.query<{ chatwoot_message_id: string; source_ids: string[] }>(`
      SELECT message.chatwoot_message_id::text, ARRAY(
        SELECT receipt.event_id FROM channels.webhook_receipts AS receipt
         WHERE receipt.workspace_id = $1 AND receipt.source = 'personal_whatsapp_message'
           AND receipt.status = 'projected' AND receipt.event_id = ANY($8::text[])
      ) AS source_ids
        FROM channels.chat_messages AS message
        JOIN channels.chat_conversations AS conversation
          ON conversation.workspace_id = message.workspace_id AND conversation.id = message.conversation_id
       WHERE message.workspace_id = $1 AND message.conversation_id = $2 AND message.direction = $3
         AND message.platform_message_id = $4 AND message.origin_channel_account_id IS NULL
         AND message.account_fingerprint = $6 AND message.connection_generation = $7
         AND conversation.channel_account_id = $5 AND conversation.origin_channel_account_id = $5
         AND NOT EXISTS (
           SELECT 1 FROM channels.channel_account_rebind_links AS link
            WHERE link.workspace_id = $1 AND link.current_account_id = $5
         )
         AND (
           EXISTS (
             SELECT 1 FROM channels.chat_conversation_peer_aliases AS alias
               JOIN unnest($10::text[], $11::text[]) AS target(kind, value)
                 ON target.kind = alias.alias_kind AND target.value = alias.alias_value
              WHERE alias.workspace_id = $1 AND alias.channel_account_id = $5
                AND alias.conversation_id = $2 AND alias.active
           ) OR EXISTS (
             SELECT 1 FROM channels.personal_conversations AS personal
              WHERE personal.workspace_id = $1 AND personal.channel_id = $5
                AND personal.chatwoot_conversation_id = conversation.chatwoot_conversation_id
                AND personal.sender_identifier = $9
           )
         )
    `, [input.workspaceId, input.conversationId, input.direction, input.platformMessageId,
      input.channelAccountId, input.accountFingerprint, input.generation, legacySourceIds, sender,
      senderAliases.map(alias => alias.kind), senderAliases.map(alias => alias.value)]);
    const [row] = rows;
    const messageId = Number(row?.chatwoot_message_id);
    return rows.length === 1 && row.source_ids.length > 0 && Number.isSafeInteger(messageId) && messageId > 0
      ? { messageId, sourceIds: row.source_ids } : null;
  }

  async findDeliveryItemForEcho(workspaceId: string, input: {
    channelAccountId: string;
    generation: number;
    conversationId: string;
    platformMessageId: string | null;
    echoDeliveryId: string | null;
    echoItemIndex: number | null;
  }): Promise<{ deliveryId: string; itemId: string } | 'conflict' | null> {
    if (!input.platformMessageId) return input.echoDeliveryId ? 'conflict' : null;
    if (input.echoDeliveryId && (!/^[0-9a-f-]{36}$/i.test(input.echoDeliveryId) || input.echoItemIndex === null)) {
      return 'conflict';
    }
    const { rows } = await this.database.query<{
      id: string; delivery_id: string; platform_message_id: string | null; verified: boolean;
    }>(`
      SELECT item.id, item.delivery_id, item.platform_message_id,
             COALESCE(item.origin_channel_account_id = $2 AND item.origin_connection_generation = $3
               AND item.origin_conversation_id = $4, false) AS verified
        FROM channels.chat_platform_delivery_items AS item
        JOIN channels.chat_platform_deliveries AS delivery
          ON delivery.workspace_id = item.workspace_id AND delivery.id = item.delivery_id
       WHERE item.workspace_id = $1
         AND COALESCE(item.origin_conversation_id, delivery.conversation_id) = $4
         AND delivery.status IN ('submitting','submitted','partially_submitted','result_unknown')
         AND item.status IN ('queued','submitting','submitted','result_unknown')
         AND (
           ($6::uuid IS NOT NULL AND item.delivery_id = $6 AND item.item_index = $7)
           OR ($6::uuid IS NULL AND item.platform_message_id = $5
             AND ((item.origin_channel_account_id = $2 AND item.origin_connection_generation = $3)
               OR item.origin_channel_account_id IS NULL OR item.origin_connection_generation IS NULL))
         )
       LIMIT 2
    `, [workspaceId, input.channelAccountId, input.generation, input.conversationId,
      input.platformMessageId, input.echoDeliveryId, input.echoItemIndex]);
    if (!rows.length) return null;
    const [item] = rows;
    if (rows.length !== 1 || !item.verified
      || (item.platform_message_id !== null && item.platform_message_id !== input.platformMessageId)) return 'conflict';
    return { itemId: item.id, deliveryId: item.delivery_id };
  }

  async hasInFlightSubmittingDelivery(
    workspaceId: string,
    channelAccountId: string,
    conversationId: string,
    generation: number,
    withinSeconds = 90,
  ): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/i.test(conversationId)) return false;
    const { rows: [row] } = await this.database.query<{ exists: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM channels.chat_platform_deliveries
         WHERE workspace_id = $1
           AND COALESCE(origin_channel_account_id, channel_account_id) = $2
           AND conversation_id = $3::uuid
           AND connection_generation = $5 AND status = 'submitting'
           AND COALESCE(submission_started_at, updated_at) >= now() - ($4::text || ' seconds')::interval
      ) AS exists
    `, [workspaceId, channelAccountId, conversationId, withinSeconds, generation]);
    return row?.exists === true;
  }

  /** A2 回声核销更新：若命中项仍为 queued/submitting/result_unknown，则推进为 submitted 并刷新父投递与消息状态。 */
  async reconcileEchoDeliveryItem(
    workspaceId: string,
    deliveryId: string,
    itemId: string,
    platformMessageId: string,
  ): Promise<{
    deliveryId: string;
    commandId: string | null;
    quoteDispatchId: string | null;
    conversationId: string;
    messageId: string;
    messageStatus: string;
    messageVersion: number;
    deliveryStatus: string;
    items: Array<{
      itemIndex: number;
      kind: string;
      filename: string | null;
      status: string;
      platformMessageId: string | null;
      errorCode: string | null;
      submittedAt: string | null;
    }>;
  } | null> {
    return this.database.transaction(async (client) => {
      const { rows: [delivery] } = await client.query<{
        id: string;
        command_id: string | null;
        quote_dispatch_id: string | null;
        conversation_id: string;
        message_id: string;
        status: string;
        planned_item_plan_json: unknown;
      }>(`
        SELECT d.id, d.command_id, c.quote_dispatch_id, d.conversation_id, d.message_id, d.status,
               d.planned_item_plan_json
          FROM channels.chat_platform_deliveries AS d
          LEFT JOIN channels.chat_commands AS c
            ON c.workspace_id = d.workspace_id AND c.id = d.command_id
         WHERE d.workspace_id = $1 AND d.id = $2
         FOR UPDATE OF d
      `, [workspaceId, deliveryId]);
      if (!delivery) return null;

      const updated = await client.query(`
        UPDATE channels.chat_platform_delivery_items
           SET status = 'submitted', platform_message_id = $3, error_code = NULL,
               submitted_at = COALESCE(submitted_at, now()), updated_at = now()
         WHERE workspace_id = $1 AND id = $2 AND delivery_id = $4
           AND status IN ('queued','submitting','submitted','result_unknown')
           AND (platform_message_id IS NULL OR platform_message_id = $3)
      `, [workspaceId, itemId, platformMessageId, deliveryId]);
      if (updated.rowCount !== 1) return null;

      const { rows: allItems } = await client.query<{
        item_index: number;
        item_kind: string;
        command_attachment_id: string | null;
        filename: string | null;
        status: string;
        platform_message_id: string | null;
        error_code: string | null;
        submitted_at: Date | null;
      }>(`
        SELECT item_index, item_kind, command_attachment_id, filename, status,
               platform_message_id, error_code, submitted_at
          FROM channels.chat_platform_delivery_items
         WHERE workspace_id = $1 AND delivery_id = $2
         ORDER BY item_index ASC
      `, [workspaceId, deliveryId]);

      // P1-06：回声推进父投递为 submitted 前，严格对照发送前落库的完整 planned_item_plan_json
      // 逐项核验数量、连续索引 0..N-1、每项 item_kind、command_attachment_id（含音频前独立文本项）、
      // submitted 状态与非空 platform_message_id；缺少发送计划快照时绝不自动推进为 submitted。
      const plannedPlan = parsePlannedDeliveryItems(delivery.planned_item_plan_json);
      let planComplete = plannedPlan !== null
        && plannedPlan.length > 0
        && allItems.length === plannedPlan.length
        && plannedPlan.every((expected, idx) => {
          const actual = allItems[idx];
          return Boolean(
            actual
            && actual.item_index === expected.itemIndex
            && actual.item_index === idx
            && actual.item_kind === expected.itemKind
            && (actual.command_attachment_id ?? null) === expected.commandAttachmentId
            && actual.status === 'submitted'
            && typeof actual.platform_message_id === 'string'
            && actual.platform_message_id.trim().length > 0,
          );
        });
      if (planComplete && delivery.command_id) {
        const { rows: cmdAttachments } = await client.query<{ id: string }>(`
          SELECT id FROM channels.chat_command_attachments
           WHERE workspace_id = $1 AND command_id = $2
           ORDER BY position ASC
        `, [workspaceId, delivery.command_id]);
        const expectedAttachmentIds = plannedPlan!
          .map((it) => it.commandAttachmentId)
          .filter((id): id is string => Boolean(id));
        if (
          expectedAttachmentIds.length !== cmdAttachments.length
          || cmdAttachments.some((att, idx) => expectedAttachmentIds[idx] !== att.id)
        ) {
          planComplete = false;
        }
      }

      let nextDeliveryStatus = delivery.status;
      if (planComplete) {
        if (['submitting', 'result_unknown', 'partially_submitted'].includes(delivery.status)) {
          nextDeliveryStatus = 'submitted';
          await client.query(`
            UPDATE channels.chat_platform_deliveries
               SET status = 'submitted', error_code = NULL,
                   resource_version = resource_version + 1, updated_at = now()
             WHERE workspace_id = $1 AND id = $2
          `, [workspaceId, deliveryId]);
        }
      } else if (
        allItems.some((it) => it.status === 'submitted' && Boolean(it.platform_message_id?.trim()))
        && delivery.status === 'result_unknown'
      ) {
        nextDeliveryStatus = 'partially_submitted';
        await client.query(`
          UPDATE channels.chat_platform_deliveries
             SET status = 'partially_submitted',
                 resource_version = resource_version + 1, updated_at = now()
           WHERE workspace_id = $1 AND id = $2
        `, [workspaceId, deliveryId]);
      }

      const targetMsgStatus =
        nextDeliveryStatus === 'submitted' ? 'submitted_to_device'
          : nextDeliveryStatus === 'partially_submitted' ? 'partially_submitted'
            : null;

      const { rows: [msg] } = await client.query<{
        id: string;
        delivery_status: string;
        resource_version: string;
      }>(`
        UPDATE channels.chat_messages AS message
           SET delivery_status = COALESCE($3, message.delivery_status),
               platform_message_id = COALESCE(message.platform_message_id, $4),
               origin_channel_account_id = CASE WHEN message.platform_message_id IS NULL
                 THEN source.origin_channel_account_id ELSE message.origin_channel_account_id END,
               connection_generation = CASE WHEN message.platform_message_id IS NULL
                 THEN source.origin_connection_generation ELSE message.connection_generation END,
               account_fingerprint = CASE WHEN message.platform_message_id IS NULL
                 THEN delivery.origin_account_fingerprint ELSE message.account_fingerprint END,
               resource_version = message.resource_version
                 + CASE WHEN $3 IS NOT NULL AND message.delivery_status <> $3 THEN 1 ELSE 0 END,
               updated_at = now()
          FROM channels.chat_platform_delivery_items AS source
          JOIN channels.chat_platform_deliveries AS delivery
            ON delivery.workspace_id = source.workspace_id AND delivery.id = source.delivery_id
         WHERE message.workspace_id = $1 AND message.id = $2
           AND source.workspace_id = message.workspace_id AND source.id = $5
         RETURNING message.id, message.delivery_status, message.resource_version::text
      `, [workspaceId, delivery.message_id, targetMsgStatus, platformMessageId, itemId]);

      if (nextDeliveryStatus === 'submitted') {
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
      }

      return {
        deliveryId: delivery.id,
        commandId: delivery.command_id,
        quoteDispatchId: delivery.quote_dispatch_id,
        conversationId: delivery.conversation_id,
        messageId: delivery.message_id,
        messageStatus: msg?.delivery_status ?? (targetMsgStatus ?? 'submitted_to_device'),
        messageVersion: msg ? Number(msg.resource_version) : 1,
        deliveryStatus: nextDeliveryStatus,
        items: allItems.map((it) => ({
          itemIndex: it.item_index,
          kind: it.item_kind,
          filename: it.filename,
          status: it.status,
          platformMessageId: it.platform_message_id,
          errorCode: it.error_code,
          submittedAt: it.submitted_at?.toISOString() ?? null,
        })),
      };
    });
  }

  /**
   * A1/A2：通过多标识别名表 + personal_conversations 查找当前账号下已存在的业务会话。
   * 用于：（1）fromMe=true 手机同步的业务会话边界校验（查不到必须忽略）；
   *       （2）入站 PN/LID 互查时合并到同一会话，避免同一对端拆出重复会话。
   */
  async findExistingBusinessConversationByAliases(
    workspaceId: string,
    channelAccountId: string,
    aliases: ReadonlyArray<PeerAliasEntry>,
    rawSenders: ReadonlyArray<string>,
    phoneDigits?: string | null,
    includePendingInbound = false,
  ): Promise<((ChatConversationRow | { id: null; chatwoot_conversation_id: string })
    & { legacy_contact_id: string | null }) | 'conflict' | null> {
    const cleanSenders = [...new Set(rawSenders.map((s) => s.trim()).filter(Boolean))];
    if (!aliases.length && !cleanSenders.length && !phoneDigits) return null;

    // 同一快照按上游会话去重。规范化旧号码参与冲突核对，归属须由活动别名或精确旧标识确认。
    const { rows } = await this.database.query<
      (ChatConversationRow | { id: null }) & {
        pending_id: string; has_binding: boolean; legacy_contact_id: string | null; contact_conflict: boolean;
      }
    >(`
      WITH owners AS (
        SELECT matched.chatwoot_conversation_id AS upstream_id, true AS has_binding, NULL::bigint AS legacy_contact_id
          FROM channels.chat_conversation_peer_aliases AS alias
          JOIN unnest($3::text[], $4::text[]) AS target(alias_kind, alias_value)
            ON alias.alias_kind = target.alias_kind AND alias.alias_value = target.alias_value
          JOIN channels.chat_conversations AS matched
            ON matched.workspace_id = alias.workspace_id
           AND matched.channel_account_id = alias.channel_account_id
           AND matched.id = alias.conversation_id
         WHERE alias.workspace_id = $1 AND alias.channel_account_id = $2 AND alias.active = true
        UNION ALL
        SELECT personal.chatwoot_conversation_id, personal.sender_identifier = ANY($5::text[]),
               CASE WHEN personal.sender_identifier = ANY($5::text[]) THEN personal.chatwoot_contact_id END
          FROM channels.personal_conversations AS personal
         WHERE personal.workspace_id = $1 AND personal.channel_id = $2
           AND (personal.sender_identifier = ANY($5::text[])
                OR ($6::text IS NOT NULL AND personal.sender_identifier !~* '@lid$'
                    AND regexp_replace(
                      split_part(split_part(personal.sender_identifier, '@', 1), ':', 1),
                      '[^0-9]', '', 'g'
                    ) = $6))
      )
      SELECT ${CONVERSATION_RETURNING_COLUMNS}, resolved.upstream_id::text AS pending_id, resolved.has_binding,
             resolved.legacy_contact_id::text, resolved.contact_conflict
        FROM (
          SELECT upstream_id, bool_or(has_binding) AS has_binding,
                 MIN(legacy_contact_id) AS legacy_contact_id,
                 MIN(legacy_contact_id) <> MAX(legacy_contact_id) AS contact_conflict
            FROM owners
           GROUP BY upstream_id
           LIMIT 2
        ) AS resolved
        LEFT JOIN channels.chat_conversations AS conversation
          ON conversation.workspace_id = $1 AND conversation.channel_account_id = $2
         AND conversation.chatwoot_conversation_id = resolved.upstream_id
       WHERE EXISTS (
         SELECT 1 FROM channels.channel_accounts AS account
          WHERE account.workspace_id = $1 AND account.id = $2 AND account.unbound_at IS NULL
       )
    `, [workspaceId, channelAccountId, aliases.map((a) => a.kind), aliases.map((a) => a.value),
      cleanSenders, phoneDigits || null]);
    if (rows.length > 1) return 'conflict';
    const owner = rows[0];
    if (!owner) return null;
    if (!owner.has_binding || (includePendingInbound && owner.contact_conflict)) return 'conflict';
    if (owner.id !== null) return owner;
    // 入站携带旧标识时沿用唯一上游会话。尚未投影的旧记录不授予手机同步权限。
    return includePendingInbound && owner.pending_id
      ? { id: null, chatwoot_conversation_id: owner.pending_id, legacy_contact_id: owner.legacy_contact_id }
      : null;
  }

  async findWhatsappConversationContact(workspaceId: string, accountId: string, conversationId: string): Promise<number> {
    const { rows: [row] } = await this.database.query<{ chatwoot_contact_id: string }>(`
      SELECT peer.chatwoot_contact_id::text
        FROM channels.chat_conversations AS conversation
        JOIN channels.chat_participants AS peer
          ON peer.workspace_id = conversation.workspace_id AND peer.channel_account_id = conversation.channel_account_id
         AND peer.id = conversation.primary_participant_id
       WHERE conversation.workspace_id = $1 AND conversation.channel_account_id = $2 AND conversation.id = $3
    `, [workspaceId, accountId, conversationId]);
    return Number(row?.chatwoot_contact_id ?? 0);
  }

  private async savePeerAliases(
    client: PoolClient,
    workspaceId: string,
    conversation: ChatConversationRow,
    aliases: ReadonlyArray<PeerAliasEntry> = [],
  ): Promise<void> {
    for (const alias of aliases) {
      // 上游请求期间归属可能变化。仅允许刷新同一会话，或接替更换 Inbox 时已停用的别名。
      const result = await client.query(`
        INSERT INTO channels.chat_conversation_peer_aliases AS existing
          (workspace_id, channel_account_id, conversation_id, alias_kind, alias_value, active)
        VALUES ($1, $2, $3, $4, $5, true)
        ON CONFLICT (workspace_id, channel_account_id, alias_kind, alias_value) DO UPDATE
          SET active = true, conversation_id = EXCLUDED.conversation_id, updated_at = now()
        WHERE NOT existing.active OR existing.conversation_id = EXCLUDED.conversation_id
      `, [workspaceId, conversation.channel_account_id, conversation.id, alias.kind, alias.value]);
      if (result.rowCount !== 1) throw new Error('CHAT_PEER_ALIAS_CONFLICT');
    }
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
    retrySenderFp: string | null;
    chatwootContactId: number;
    chatwootConversationId: number;
    chatwootMessageId: number;
    sentAt: Date;
    stableSourceId: string | null;
    contentDigest?: string | null;
    sourceSentAt?: Date | null;
    pushName?: string | null;
    maskedIdentifier?: string | null;
    stableShortCode?: string | null;
    phoneFingerprint?: string | null;
    lidIdentifier?: string | null;
    aliases?: ReadonlyArray<PeerAliasEntry>;
    platformMessageId?: string | null;
    accountFingerprint?: string | null;
    mediaPlaceholders?: ReadonlyArray<MissingAttachmentPlaceholder>;
    lastMessagePreviewCipher?: string | null;
    lastMessageMediaKind?: string | null;
  }): Promise<{ conversation: ChatConversationRow; message: ChatMessageRow; resolvedAccountId: string } | null> {
    return this.database.transaction(async (client) => {
      const { rows: [binding] } = await client.query<{ status: string; personal_whatsapp_enabled: boolean }>(`
        SELECT status, personal_whatsapp_enabled
          FROM channels.workspace_bindings
         WHERE workspace_id = $1 FOR UPDATE
      `, [input.workspaceId]);
      if (!binding || binding.status !== 'active' || !binding.personal_whatsapp_enabled) return null;

      // 优先核对原账号与同代会话；若等待上游期间已完成同空间重绑，则切到当前持有同一 Inbox 的活动账号。
      const { rows: [current] } = await client.query<{
        id: string; account_fingerprint: string | null; connected_at: string | null;
      }>(`
        SELECT account.id, account.account_fingerprint, session.connected_at::text
          FROM channels.channel_accounts AS account
          JOIN channels.channel_device_sessions AS session
            ON session.workspace_id = account.workspace_id AND session.channel_account_id = account.id
           AND session.generation = account.connection_generation
           AND session.status = 'connected' AND session.revoked_at IS NULL
         WHERE account.workspace_id = $1 AND account.id = $2
           AND account.provider = 'whatsapp' AND account.connection_generation = $3
           AND account.chatwoot_inbox_id = $4 AND account.status = 'connected'
           AND account.unbound_at IS NULL AND account.unbind_requested_at IS NULL
      `, [input.workspaceId, input.channelAccountId, input.generation, input.inboxId]);
      let resolvedAccountId = current?.id ?? null;
      if (!resolvedAccountId) {
        const { rows: [owner] } = await client.query<{ id: string }>(`
          SELECT account.id
            FROM channels.channel_accounts AS account
           WHERE account.workspace_id = $1 AND account.provider = 'whatsapp'
             AND account.chatwoot_inbox_id = $2 AND account.status = 'connected'
             AND account.unbound_at IS NULL AND account.unbind_requested_at IS NULL
             AND account.account_fingerprint = $3
             AND account.id IN (
               WITH RECURSIVE successors(id) AS (
                 SELECT $4::uuid
                 UNION
                 SELECT link.current_account_id FROM channels.channel_account_rebind_links AS link
                   JOIN successors ON link.previous_account_id = successors.id
                  WHERE link.workspace_id = $1 AND link.account_fingerprint = $3
               ) SELECT id FROM successors WHERE id <> $4
             )
           LIMIT 1
        `, [input.workspaceId, input.inboxId, input.accountFingerprint, input.channelAccountId]);
        resolvedAccountId = owner?.id ?? null;
      }
      if (!resolvedAccountId) return null;

      // 在写入本次联系人和旧映射前，锁定并核对原会话已经持有的精确对端证据。
      let webhookBackfillSince: string | null = null;
      if (current?.connected_at && input.retrySenderFp && input.accountFingerprint
        && input.accountFingerprint === current.account_fingerprint) {
        const { rowCount } = await client.query(`
          SELECT existing.id
            FROM channels.chat_conversations AS existing
            LEFT JOIN channels.chat_participants AS peer
              ON peer.workspace_id = existing.workspace_id AND peer.channel_account_id = existing.channel_account_id
             AND peer.id = existing.primary_participant_id
           WHERE existing.workspace_id = $1 AND existing.channel_account_id = $2
             AND existing.chatwoot_conversation_id = $3 AND existing.inbox_id = $4
             AND (peer.chatwoot_contact_id = $5 OR (
               existing.primary_participant_id IS NULL AND EXISTS (
                 SELECT 1 FROM channels.personal_conversations AS personal
                  WHERE personal.workspace_id = $1 AND personal.channel_id = $2
                    AND personal.chatwoot_conversation_id = $3 AND personal.chatwoot_contact_id = $5
                    AND personal.sender_identifier = $6
               )
             ))
           FOR UPDATE OF existing
        `, [input.workspaceId, resolvedAccountId, input.chatwootConversationId, input.inboxId,
          input.chatwootContactId, input.sender]);
        if (rowCount === 1) webhookBackfillSince = current.connected_at;
      }

      await this.savePersonalConversation({
        workspaceId: input.workspaceId, channelId: resolvedAccountId, sender: input.sender,
        chatwootContactId: input.chatwootContactId, chatwootConversationId: input.chatwootConversationId,
      }, client);

      const { rows: [participant] } = await client.query<{ id: string }>(`
        INSERT INTO channels.chat_participants
          (id, workspace_id, channel_account_id, chatwoot_contact_id, participant_fingerprint,
           identifier_cipher, key_version, push_name, masked_identifier, stable_short_code,
           phone_fingerprint, lid_identifier, peer_hydrated_at)
        VALUES (gen_random_uuid(), $1, $2, $3, NULL, NULL, NULL, $4, $5, $6, $7, $8, now())
        ON CONFLICT (workspace_id, chatwoot_contact_id) DO UPDATE
          SET channel_account_id = EXCLUDED.channel_account_id,
              push_name = COALESCE(EXCLUDED.push_name, channels.chat_participants.push_name),
              masked_identifier = COALESCE(EXCLUDED.masked_identifier, channels.chat_participants.masked_identifier),
              stable_short_code = COALESCE(EXCLUDED.stable_short_code, channels.chat_participants.stable_short_code),
              phone_fingerprint = COALESCE(EXCLUDED.phone_fingerprint, channels.chat_participants.phone_fingerprint),
              lid_identifier = COALESCE(EXCLUDED.lid_identifier, channels.chat_participants.lid_identifier),
              peer_hydrated_at = COALESCE(channels.chat_participants.peer_hydrated_at, now()),
              resource_version = channels.chat_participants.resource_version + 1,
              updated_at = now()
        RETURNING id
      `, [
        input.workspaceId,
        resolvedAccountId,
        input.chatwootContactId,
        input.pushName ?? null,
        input.maskedIdentifier ?? null,
        input.stableShortCode ?? null,
        input.phoneFingerprint ?? null,
        input.lidIdentifier ?? null,
      ]);

      const { rows: [conversation] } = await client.query<ChatConversationRow>(`
        INSERT INTO channels.chat_conversations
          (id, workspace_id, channel_account_id, origin_channel_account_id, chatwoot_conversation_id,
           inbox_id, status, last_message_at, primary_participant_id, peer_push_name,
           peer_masked_identifier, peer_stable_short_code, last_message_direction, last_message_origin,
           last_message_preview_cipher, last_message_media_kind, last_inbound_at)
        VALUES (gen_random_uuid(), $1, $2, $2, $3, $4, 'open', $5, $6, $7, $8, $9, 'incoming', 'inbound_peer', $10, $11, $5)
        ON CONFLICT (workspace_id, chatwoot_conversation_id) DO UPDATE
          SET channel_account_id = EXCLUDED.channel_account_id,
              origin_channel_account_id = COALESCE(channels.chat_conversations.origin_channel_account_id, EXCLUDED.origin_channel_account_id),
              status = EXCLUDED.status,
              inbox_id = COALESCE(EXCLUDED.inbox_id, channels.chat_conversations.inbox_id),
              primary_participant_id = COALESCE(EXCLUDED.primary_participant_id, channels.chat_conversations.primary_participant_id),
              peer_push_name = COALESCE(EXCLUDED.peer_push_name, channels.chat_conversations.peer_push_name),
              peer_masked_identifier = COALESCE(EXCLUDED.peer_masked_identifier, channels.chat_conversations.peer_masked_identifier),
              peer_stable_short_code = COALESCE(EXCLUDED.peer_stable_short_code, channels.chat_conversations.peer_stable_short_code),
              last_message_direction = CASE
                WHEN EXCLUDED.last_message_at >= COALESCE(channels.chat_conversations.last_message_at, '-infinity'::timestamptz)
                  THEN EXCLUDED.last_message_direction
                ELSE channels.chat_conversations.last_message_direction
              END,
              last_message_origin = CASE
                WHEN EXCLUDED.last_message_at >= COALESCE(channels.chat_conversations.last_message_at, '-infinity'::timestamptz)
                  THEN EXCLUDED.last_message_origin
                ELSE channels.chat_conversations.last_message_origin
              END,
              last_message_preview_cipher = CASE
                WHEN EXCLUDED.last_message_at >= COALESCE(channels.chat_conversations.last_message_at, '-infinity'::timestamptz)
                  AND EXCLUDED.last_message_preview_cipher IS NOT NULL
                  THEN EXCLUDED.last_message_preview_cipher
                ELSE channels.chat_conversations.last_message_preview_cipher
              END,
              last_message_media_kind = CASE
                WHEN EXCLUDED.last_message_at >= COALESCE(channels.chat_conversations.last_message_at, '-infinity'::timestamptz)
                  THEN EXCLUDED.last_message_media_kind
                ELSE channels.chat_conversations.last_message_media_kind
              END,
              last_inbound_at = GREATEST(
                COALESCE(channels.chat_conversations.last_inbound_at, EXCLUDED.last_inbound_at),
                COALESCE(EXCLUDED.last_inbound_at, channels.chat_conversations.last_inbound_at)
              ),
              last_message_at = GREATEST(
                COALESCE(channels.chat_conversations.last_message_at, EXCLUDED.last_message_at),
                COALESCE(EXCLUDED.last_message_at, channels.chat_conversations.last_message_at)
              ),
              resource_version = channels.chat_conversations.resource_version + 1,
              updated_at = now()
        RETURNING ${CONVERSATION_RETURNING_COLUMNS}
      `, [
        input.workspaceId,
        resolvedAccountId,
        input.chatwootConversationId,
        input.inboxId,
        input.sentAt,
        participant?.id ?? null,
        input.pushName ?? null,
        input.maskedIdentifier ?? null,
        input.stableShortCode ?? null,
        input.lastMessagePreviewCipher ?? null,
        input.lastMessageMediaKind ?? null,
      ]);
      if (!conversation) throw new Error('CHAT_CONVERSATION_UPSERT_FAILED');

      if (input.platformMessageId && await this.classifyWhatsappMessage({
        ...input, conversationId: conversation.id, direction: 'incoming',
        platformMessageId: input.platformMessageId, accountFingerprint: input.accountFingerprint ?? null,
        sentAt: input.sourceSentAt ?? null, contentDigest: input.contentDigest ?? null,
      }, client) !== 'new') throw new Error('WHATSAPP_MESSAGE_IDENTITY_CHANGED');

      await this.savePeerAliases(client, input.workspaceId, conversation, input.aliases);

      const placeholderJson = input.mediaPlaceholders && input.mediaPlaceholders.length > 0
        ? JSON.stringify(input.mediaPlaceholders)
        : null;

      const { rows: [message] } = await client.query<ChatMessageRow>(`
        INSERT INTO channels.chat_messages
          (id, workspace_id, conversation_id, chatwoot_message_id, direction, origin,
           author_user_id, delivery_status, sent_at, platform_message_id,
           account_fingerprint, connection_generation, media_placeholder_json, retry_sender_fp, origin_channel_account_id, content_digest)
        VALUES (gen_random_uuid(), $1, $2, $3, 'incoming', 'inbound_peer',
                NULL, 'received', $4, $5, $6, $7, $8::jsonb, $9, $11, $12)
        ON CONFLICT (workspace_id, chatwoot_message_id) DO UPDATE
          SET retry_sender_fp = CASE
                WHEN channels.chat_messages.origin = 'unknown'
                  AND channels.chat_messages.platform_message_id IS NULL
                  AND channels.chat_messages.connection_generation IS NULL
                THEN EXCLUDED.retry_sender_fp
                -- 同一上游消息被本代次的 Chatwoot 入站回调抢先投影，且尚无桥接投影字段。
                WHEN channels.chat_messages.origin = 'inbound_peer'
                  AND channels.chat_messages.direction = 'incoming'
                  AND channels.chat_messages.author_user_id IS NULL AND channels.chat_messages.command_id IS NULL
                  AND channels.chat_messages.retry_sender_fp IS NULL
                  AND channels.chat_messages.platform_message_id IS NULL
                  AND channels.chat_messages.account_fingerprint IS NULL
                  AND channels.chat_messages.connection_generation IS NULL
                  AND channels.chat_messages.media_placeholder_json IS NULL
                  AND EXCLUDED.platform_message_id IS NOT NULL
                  AND channels.chat_messages.created_at >= $10::timestamptz
                  AND (channels.chat_messages.sent_at >= date_trunc('second', $10::timestamptz)
                    -- 现有 Chatwoot 投影把数值型 Unix 秒值交给 Date，按毫秒落库。
                    OR channels.chat_messages.sent_at BETWEEN
                      to_timestamp(floor(extract(epoch FROM $10::timestamptz)) / 1000)
                      AND to_timestamp(floor(extract(epoch FROM channels.chat_messages.created_at)) / 1000))
                THEN EXCLUDED.retry_sender_fp
                ELSE channels.chat_messages.retry_sender_fp END,
              delivery_status = EXCLUDED.delivery_status,
              direction = EXCLUDED.direction,
              origin = CASE WHEN channels.chat_messages.origin = 'unknown' THEN EXCLUDED.origin ELSE channels.chat_messages.origin END,
              sent_at = COALESCE(EXCLUDED.sent_at, channels.chat_messages.sent_at),
              platform_message_id = COALESCE(channels.chat_messages.platform_message_id, EXCLUDED.platform_message_id),
              account_fingerprint = COALESCE(channels.chat_messages.account_fingerprint, EXCLUDED.account_fingerprint),
              connection_generation = COALESCE(channels.chat_messages.connection_generation, EXCLUDED.connection_generation),
              origin_channel_account_id = COALESCE(channels.chat_messages.origin_channel_account_id, EXCLUDED.origin_channel_account_id),
              content_digest = COALESCE(channels.chat_messages.content_digest, EXCLUDED.content_digest),
              media_placeholder_json = COALESCE(EXCLUDED.media_placeholder_json, channels.chat_messages.media_placeholder_json),
              resource_version = channels.chat_messages.resource_version + 1,
              updated_at = now()
        WHERE channels.chat_messages.conversation_id = EXCLUDED.conversation_id
          AND channels.chat_messages.origin IN ('unknown', 'inbound_peer')
          AND channels.chat_messages.platform_message_id IS NULL
          AND (channels.chat_messages.retry_sender_fp IS NULL
               OR channels.chat_messages.retry_sender_fp = EXCLUDED.retry_sender_fp)
        RETURNING ${MESSAGE_COLUMNS}
      `, [
        input.workspaceId,
        conversation.id,
        input.chatwootMessageId,
        input.sentAt,
        input.platformMessageId ?? null,
        input.accountFingerprint ?? null,
        input.generation,
        placeholderJson,
        current ? input.retrySenderFp : null,
        webhookBackfillSince,
        input.channelAccountId,
        input.contentDigest ?? null,
      ]);
      if (!message) throw new Error('CHAT_MESSAGE_UPSERT_FAILED');

      if (input.stableSourceId) {
        await client.query(`
          INSERT INTO channels.webhook_receipts
            (workspace_id, source, event_id, status, processed_at)
          VALUES ($1, 'personal_whatsapp_message', $2, 'projected', now())
          ON CONFLICT (workspace_id, source, event_id) DO UPDATE
            SET status = 'projected', processed_at = now(), lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
        `, [input.workspaceId, input.stableSourceId]);
      }

      return { conversation, message, resolvedAccountId };
    });
  }

  /**
   * A2：原子提交手机端已有业务会话里的回复（origin='other_device'，author_user_id=NULL，不清空个人提醒）。
   */
  async commitOtherDeviceOutgoingMessage(input: {
    workspaceId: string;
    channelAccountId: string;
    generation: number;
    inboxId: number;
    conversationId: string;
    chatwootMessageId: number;
    sentAt: Date;
    stableSourceId: string;
    contentDigest?: string | null;
    sourceSentAt?: Date | null;
    platformMessageId: string | null;
    accountFingerprint: string | null;
    aliases?: ReadonlyArray<PeerAliasEntry>;
    mediaPlaceholders?: ReadonlyArray<MissingAttachmentPlaceholder>;
    lastMessagePreviewCipher?: string | null;
    lastMessageMediaKind?: string | null;
  }): Promise<{ conversation: ChatConversationRow; message: ChatMessageRow } | null> {
    return this.database.transaction(async (client) => {
      const { rows: [binding] } = await client.query<{ status: string; personal_whatsapp_enabled: boolean }>(`
        SELECT status, personal_whatsapp_enabled
          FROM channels.workspace_bindings
         WHERE workspace_id = $1 FOR UPDATE
      `, [input.workspaceId]);
      if (!binding || binding.status !== 'active' || !binding.personal_whatsapp_enabled) return null;

      const { rowCount: currentAccount } = await client.query(`
        SELECT 1 FROM channels.channel_accounts AS account
          JOIN channels.channel_device_sessions AS session
            ON session.workspace_id = account.workspace_id AND session.channel_account_id = account.id
           AND session.generation = account.connection_generation
         WHERE account.workspace_id = $1 AND account.id = $2 AND account.connection_generation = $3
           AND account.chatwoot_inbox_id = $4 AND account.status = 'connected'
           AND account.unbound_at IS NULL AND account.unbind_requested_at IS NULL
           AND session.status = 'connected' AND session.revoked_at IS NULL
      `, [input.workspaceId, input.channelAccountId, input.generation, input.inboxId]);
      if (currentAccount !== 1) return null;

      const { rows: [conv] } = await client.query<ChatConversationRow>(`
        UPDATE channels.chat_conversations
           SET last_outbound_at = GREATEST(COALESCE(last_outbound_at, $3), $3),
               last_message_at = GREATEST(COALESCE(last_message_at, $3), $3),
               last_message_direction = CASE
                 WHEN $3 >= COALESCE(last_message_at, '-infinity'::timestamptz) THEN 'outgoing'
                 ELSE last_message_direction
               END,
               last_message_origin = CASE
                 WHEN $3 >= COALESCE(last_message_at, '-infinity'::timestamptz) THEN 'other_device'
                 ELSE last_message_origin
               END,
               last_message_preview_cipher = CASE
                 WHEN $3 >= COALESCE(last_message_at, '-infinity'::timestamptz) AND $4::text IS NOT NULL THEN $4
                 ELSE last_message_preview_cipher
               END,
               last_message_media_kind = CASE
                 WHEN $3 >= COALESCE(last_message_at, '-infinity'::timestamptz) THEN $5
                 ELSE last_message_media_kind
               END,
               resource_version = resource_version + 1,
               updated_at = now()
         WHERE workspace_id = $1 AND id = $2 AND channel_account_id = $6 AND inbox_id = $7
         RETURNING ${CONVERSATION_RETURNING_COLUMNS}
      `, [
        input.workspaceId,
        input.conversationId,
        input.sentAt,
        input.lastMessagePreviewCipher ?? null,
        input.lastMessageMediaKind ?? null,
        input.channelAccountId,
        input.inboxId,
      ]);
      if (!conv) return null;

      if (input.platformMessageId && await this.classifyWhatsappMessage({
        ...input, conversationId: conv.id, direction: 'outgoing',
        platformMessageId: input.platformMessageId, accountFingerprint: input.accountFingerprint ?? null,
        sentAt: input.sourceSentAt ?? null, contentDigest: input.contentDigest ?? null,
      }, client) !== 'new') throw new Error('WHATSAPP_MESSAGE_IDENTITY_CHANGED');

      await this.savePeerAliases(client, input.workspaceId, conv, input.aliases);

      const placeholderJson = input.mediaPlaceholders && input.mediaPlaceholders.length > 0
        ? JSON.stringify(input.mediaPlaceholders)
        : null;

      const { rows: [message] } = await client.query<ChatMessageRow>(`
        INSERT INTO channels.chat_messages
          (id, workspace_id, conversation_id, chatwoot_message_id, direction, origin,
           author_user_id, command_id, delivery_status, sent_at, platform_message_id,
           account_fingerprint, connection_generation, media_placeholder_json, origin_channel_account_id, content_digest)
        VALUES (gen_random_uuid(), $1, $2, $3, 'outgoing', 'other_device',
                NULL, NULL, 'submitted_to_device', $4, $5, $6, $7, $8::jsonb, $9, $10)
        ON CONFLICT (workspace_id, chatwoot_message_id) DO UPDATE
          SET direction = 'outgoing',
              origin = 'other_device',
              author_user_id = NULL,
              delivery_status = 'submitted_to_device',
              sent_at = COALESCE(EXCLUDED.sent_at, channels.chat_messages.sent_at),
              platform_message_id = COALESCE(channels.chat_messages.platform_message_id, EXCLUDED.platform_message_id),
              account_fingerprint = COALESCE(channels.chat_messages.account_fingerprint, EXCLUDED.account_fingerprint),
              connection_generation = COALESCE(channels.chat_messages.connection_generation, EXCLUDED.connection_generation),
              origin_channel_account_id = COALESCE(channels.chat_messages.origin_channel_account_id, EXCLUDED.origin_channel_account_id),
              content_digest = COALESCE(channels.chat_messages.content_digest, EXCLUDED.content_digest),
              media_placeholder_json = COALESCE(EXCLUDED.media_placeholder_json, channels.chat_messages.media_placeholder_json),
              resource_version = channels.chat_messages.resource_version + 1,
              updated_at = now()
        WHERE channels.chat_messages.conversation_id = EXCLUDED.conversation_id
          AND channels.chat_messages.origin IN ('unknown', 'other_device')
          AND channels.chat_messages.platform_message_id IS NULL
        RETURNING ${MESSAGE_COLUMNS}
      `, [
        input.workspaceId,
        conv.id,
        input.chatwootMessageId,
        input.sentAt,
        input.platformMessageId,
        input.accountFingerprint,
        input.generation,
        placeholderJson,
        input.channelAccountId,
        input.contentDigest ?? null,
      ]);
      if (!message) throw new Error('CHAT_MESSAGE_UPSERT_FAILED');

      await client.query(`
        INSERT INTO channels.webhook_receipts
          (workspace_id, source, event_id, status, processed_at)
        VALUES ($1, 'personal_whatsapp_message', $2, 'projected', now())
        ON CONFLICT (workspace_id, source, event_id) DO UPDATE
          SET status = 'projected', processed_at = now(), lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
      `, [input.workspaceId, input.stableSourceId]);

      return { conversation: conv, message };
    });
  }

  async claimWhatsappProjection(
    workspaceId: string, source: WhatsappProjectionLease['source'], eventId: string, workerId: string,
  ): Promise<WhatsappProjectionLease | 'projected' | null> {
    const { rows: [row] } = await this.database.query<{
      attempt_count: number; upstream_write_started_at: Date | null; upstream_conversation_id: string | null;
    }>(`
      INSERT INTO channels.webhook_receipts AS receipt
        (workspace_id, source, event_id, status, lease_owner, lease_expires_at)
      VALUES ($1, $2, $3, 'processing', $4, now() + interval '90 seconds')
      ON CONFLICT (workspace_id, source, event_id) DO UPDATE
        SET status = 'processing', lease_owner = EXCLUDED.lease_owner,
            lease_expires_at = EXCLUDED.lease_expires_at, attempt_count = receipt.attempt_count + 1, updated_at = now()
      WHERE receipt.status IN ('pending','failed')
         OR (receipt.status = 'processing' AND receipt.lease_expires_at <= clock_timestamp())
      RETURNING attempt_count, upstream_write_started_at, upstream_conversation_id::text
    `, [workspaceId, source, eventId, workerId]);
    if (!row) {
      if (source === 'personal_whatsapp_message' && await this.hasProjectedInboundMessage(workspaceId, eventId)) {
        return 'projected';
      }
      return null;
    }
    return {
      workspaceId, source, eventId, workerId, attemptCount: row.attempt_count,
      writeStarted: row.upstream_write_started_at !== null,
      conversationId: row.upstream_conversation_id === null ? null : Number(row.upstream_conversation_id),
    };
  }

  async recordWhatsappWriteIntent(leases: readonly WhatsappProjectionLease[], conversationId: number | null): Promise<void> {
    await this.database.transaction(async (client) => {
      for (const lease of leases) {
        const result = await client.query(`
          UPDATE channels.webhook_receipts
             SET upstream_write_started_at = COALESCE(upstream_write_started_at, now()),
                 upstream_conversation_id = COALESCE(upstream_conversation_id, $6),
                 updated_at = now()
           WHERE workspace_id = $1 AND source = $2 AND event_id = $3 AND lease_owner = $4 AND attempt_count = $5
             AND status = 'processing' AND lease_expires_at > clock_timestamp()
             AND ($6::bigint IS NULL OR upstream_conversation_id IS NULL OR upstream_conversation_id = $6)
        `, [lease.workspaceId, lease.source, lease.eventId, lease.workerId, lease.attemptCount, conversationId]);
        if (result.rowCount !== 1) throw new Error('PROJECTION_IN_FLIGHT');
      }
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
    if (row.payload_ciphertext !== null || row.status === 'projected' || row.status === 'ignored' || row.status === 'action_required') {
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
    status: 'projected' | 'ignored' | 'failed' | 'action_required', errorCode: string | undefined,
    workerId: string, attemptCount: number,
  ): Promise<void> {
    const shortBackoff = status === 'failed' && (errorCode === 'ECHO_RECONCILIATION_DEFERRED' || errorCode === 'PROJECTION_IN_FLIGHT');
    await this.database.query(`
      UPDATE channels.webhook_receipts
         SET status = $4, last_error_code = $5,
             payload_ciphertext = CASE WHEN $4 IN ('projected','ignored') THEN NULL ELSE payload_ciphertext END,
             processed_at = CASE WHEN $4 IN ('projected','ignored') THEN now() ELSE NULL END,
             next_attempt_at = CASE
               WHEN $4 = 'failed' AND $8::boolean THEN now() + interval '5 seconds'
               WHEN $4 = 'failed' THEN now() + ((LEAST(GREATEST(attempt_count, 1), 6) * 30) || ' seconds')::interval
               ELSE NULL
             END,
             lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
       WHERE workspace_id = $1 AND source = $2 AND event_id = $3
         AND status = 'processing' AND lease_owner = $6 AND attempt_count = $7
         AND lease_expires_at > clock_timestamp()
    `, [workspaceId, source, eventId, status, errorCode ?? null, workerId, attemptCount, shortBackoff]);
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
        (id, workspace_id, channel_account_id, origin_channel_account_id, chatwoot_conversation_id, inbox_id, status, last_message_at)
      VALUES (gen_random_uuid(), $1, $2, $2, $3, $4, $5, $6)
      ON CONFLICT (workspace_id, chatwoot_conversation_id) DO UPDATE
        SET channel_account_id = EXCLUDED.channel_account_id,
            origin_channel_account_id = COALESCE(channels.chat_conversations.origin_channel_account_id, EXCLUDED.origin_channel_account_id),
            status = EXCLUDED.status,
            inbox_id = COALESCE(EXCLUDED.inbox_id, channels.chat_conversations.inbox_id),
            last_message_at = GREATEST(
              COALESCE(channels.chat_conversations.last_message_at, EXCLUDED.last_message_at),
              COALESCE(EXCLUDED.last_message_at, channels.chat_conversations.last_message_at)
            ),
            resource_version = channels.chat_conversations.resource_version + 1,
            updated_at = now()
      RETURNING ${CONVERSATION_RETURNING_COLUMNS}
    `, [input.workspaceId, input.channelAccountId, input.chatwootConversationId,
      input.inboxId, input.status, input.lastMessageAt ?? null]);
    if (!row) throw new Error('CHAT_CONVERSATION_UPSERT_FAILED');
    return row;
  }

  async findMessageByChatwootId(workspaceId: string, chatwootMessageId: number): Promise<ChatMessageRow | null> {
    const { rows: [row] } = await this.database.query<ChatMessageRow>(`
      SELECT ${MESSAGE_COLUMNS}
        FROM channels.chat_messages
       WHERE workspace_id = $1 AND chatwoot_message_id = $2
    `, [workspaceId, chatwootMessageId]);
    return row ?? null;
  }

  async upsertMessage(input: {
    workspaceId: string;
    conversationId: string;
    chatwootMessageId: number;
    direction: 'incoming' | 'outgoing';
    deliveryStatus: string;
    sentAt?: Date | null;
    origin?: 'unknown' | 'inbound_peer' | 'saas_web' | 'other_device';
    authorUserId?: string | null;
    commandId?: string | null;
    platformMessageId?: string | null;
    accountFingerprint?: string | null;
    connectionGeneration?: number | null;
    mediaPlaceholderJson?: unknown;
  }): Promise<ChatMessageRow> {
    const origin = input.origin ?? (input.direction === 'incoming' ? 'inbound_peer' : 'unknown');
    const placeholder = input.mediaPlaceholderJson ? JSON.stringify(input.mediaPlaceholderJson) : null;
    const { rows: [row] } = await this.database.query<ChatMessageRow>(`
      INSERT INTO channels.chat_messages
        (id, workspace_id, conversation_id, chatwoot_message_id, direction, origin,
         author_user_id, command_id, delivery_status, sent_at, platform_message_id,
         account_fingerprint, connection_generation, media_placeholder_json)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
      ON CONFLICT (workspace_id, chatwoot_message_id) DO UPDATE
        SET delivery_status = EXCLUDED.delivery_status,
            direction = EXCLUDED.direction,
            origin = CASE
              WHEN channels.chat_messages.origin = 'other_device' THEN 'other_device'
              WHEN EXCLUDED.origin <> 'unknown' THEN EXCLUDED.origin
              ELSE channels.chat_messages.origin
            END,
            author_user_id = CASE
              WHEN channels.chat_messages.origin = 'other_device' THEN NULL
              ELSE COALESCE(channels.chat_messages.author_user_id, EXCLUDED.author_user_id)
            END,
            command_id = COALESCE(channels.chat_messages.command_id, EXCLUDED.command_id),
            sent_at = COALESCE(channels.chat_messages.sent_at, EXCLUDED.sent_at),
            platform_message_id = COALESCE(channels.chat_messages.platform_message_id, EXCLUDED.platform_message_id),
            account_fingerprint = COALESCE(channels.chat_messages.account_fingerprint, EXCLUDED.account_fingerprint),
            connection_generation = COALESCE(channels.chat_messages.connection_generation, EXCLUDED.connection_generation),
            media_placeholder_json = COALESCE(channels.chat_messages.media_placeholder_json, EXCLUDED.media_placeholder_json),
            resource_version = channels.chat_messages.resource_version + 1,
            updated_at = now()
      RETURNING ${MESSAGE_COLUMNS}
    `, [
      input.workspaceId,
      input.conversationId,
      input.chatwootMessageId,
      input.direction,
      origin,
      input.authorUserId ?? null,
      input.commandId ?? null,
      input.deliveryStatus,
      input.sentAt ?? null,
      input.platformMessageId ?? null,
      input.accountFingerprint ?? null,
      input.connectionGeneration ?? null,
      placeholder,
    ]);
    if (!row) throw new Error('CHAT_MESSAGE_UPSERT_FAILED');
    return row;
  }

  async upsertParticipant(input: {
    workspaceId: string;
    channelAccountId: string;
    chatwootContactId: number;
    fingerprint: string | null;
    identifierCipher: string | null;
    keyVersion: number | null;
    pushName?: string | null;
    maskedIdentifier?: string | null;
    stableShortCode?: string | null;
    phoneFingerprint?: string | null;
    lidIdentifier?: string | null;
  }): Promise<string> {
    const { rows: [row] } = await this.database.query<{ id: string }>(`
      INSERT INTO channels.chat_participants
        (id, workspace_id, channel_account_id, chatwoot_contact_id, participant_fingerprint,
         identifier_cipher, key_version, push_name, masked_identifier, stable_short_code,
         phone_fingerprint, lid_identifier)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (workspace_id, chatwoot_contact_id) DO UPDATE
        SET channel_account_id = EXCLUDED.channel_account_id,
            push_name = COALESCE(EXCLUDED.push_name, channels.chat_participants.push_name),
            masked_identifier = COALESCE(EXCLUDED.masked_identifier, channels.chat_participants.masked_identifier),
            stable_short_code = COALESCE(EXCLUDED.stable_short_code, channels.chat_participants.stable_short_code),
            phone_fingerprint = COALESCE(EXCLUDED.phone_fingerprint, channels.chat_participants.phone_fingerprint),
            lid_identifier = COALESCE(EXCLUDED.lid_identifier, channels.chat_participants.lid_identifier),
            resource_version = channels.chat_participants.resource_version + 1, updated_at = now()
      RETURNING id
    `, [
      input.workspaceId,
      input.channelAccountId,
      input.chatwootContactId,
      input.fingerprint,
      input.identifierCipher,
      input.keyVersion,
      input.pushName ?? null,
      input.maskedIdentifier ?? null,
      input.stableShortCode ?? null,
      input.phoneFingerprint ?? null,
      input.lidIdentifier ?? null,
    ]);
    return row!.id;
  }

  /**
   * 写入或更新附件元数据。
   * 当 Chatwoot 回调再次同步同一附件时，绝不用粗粒度 file_type（如 "image"/"file"）覆盖已探测的真实 MIME 与原名。
   */
  async upsertAttachment(input: {
    workspaceId: string;
    messageId: string;
    chatwootAttachmentId: number;
    mimeType: string | null;
    fileSize: number | null;
    upstreamUrlCiphertext: string | null;
    originalFilename?: string | null;
    detectedMimeType?: string | null;
    mediaCategory?: string | null;
    availabilityStatus?: 'available' | 'missing' | 'download_failed' | 'unsupported' | 'oversize';
    failureCode?: string | null;
    retryable?: boolean;
    platformMessageId?: string | null;
  }): Promise<ChatAttachmentRow> {
    const availability = input.availabilityStatus ?? 'available';
    const { rows: [row] } = await this.database.query<ChatAttachmentRow>(`
      INSERT INTO channels.chat_attachments
        (id, workspace_id, message_id, chatwoot_attachment_id, mime_type, file_size,
         upstream_url_ciphertext, original_filename, detected_mime_type, media_category,
         availability_status, failure_code, retryable, platform_message_id)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      ON CONFLICT (workspace_id, chatwoot_attachment_id) DO UPDATE
        SET mime_type = COALESCE(EXCLUDED.detected_mime_type, channels.chat_attachments.detected_mime_type, channels.chat_attachments.mime_type, EXCLUDED.mime_type),
            file_size = COALESCE(EXCLUDED.file_size, channels.chat_attachments.file_size),
            upstream_url_ciphertext = COALESCE(EXCLUDED.upstream_url_ciphertext, channels.chat_attachments.upstream_url_ciphertext),
            original_filename = COALESCE(EXCLUDED.original_filename, channels.chat_attachments.original_filename),
            detected_mime_type = COALESCE(EXCLUDED.detected_mime_type, channels.chat_attachments.detected_mime_type),
            media_category = COALESCE(EXCLUDED.media_category, channels.chat_attachments.media_category),
            availability_status = CASE
              WHEN EXCLUDED.detected_mime_type IS NOT NULL THEN EXCLUDED.availability_status
              ELSE channels.chat_attachments.availability_status
            END,
            failure_code = CASE
              WHEN EXCLUDED.detected_mime_type IS NOT NULL THEN EXCLUDED.failure_code
              ELSE channels.chat_attachments.failure_code
            END,
            retryable = CASE
              WHEN EXCLUDED.detected_mime_type IS NOT NULL THEN EXCLUDED.retryable
              ELSE channels.chat_attachments.retryable
            END,
            platform_message_id = COALESCE(EXCLUDED.platform_message_id, channels.chat_attachments.platform_message_id),
            resource_version = channels.chat_attachments.resource_version + 1,
            updated_at = now()
      RETURNING ${ATTACHMENT_COLUMNS}
    `, [
      input.workspaceId,
      input.messageId,
      input.chatwootAttachmentId,
      input.detectedMimeType ?? input.mimeType,
      input.fileSize,
      input.upstreamUrlCiphertext,
      input.originalFilename ?? null,
      input.detectedMimeType ?? null,
      input.mediaCategory ?? null,
      availability,
      input.failureCode ?? null,
      input.retryable ?? false,
      input.platformMessageId ?? null,
    ]);
    return row!;
  }

  async updateMessageMediaPlaceholders(
    workspaceId: string,
    messageId: string,
    placeholders: ReadonlyArray<MissingAttachmentPlaceholder>,
  ): Promise<ChatMessageRow | null> {
    const json = placeholders.length > 0 ? JSON.stringify(placeholders) : null;
    const { rows: [row] } = await this.database.query<ChatMessageRow>(`
      UPDATE channels.chat_messages
         SET media_placeholder_json = $3::jsonb,
             resource_version = resource_version + 1,
             updated_at = now()
       WHERE workspace_id = $1 AND id = $2
       RETURNING ${MESSAGE_COLUMNS}
    `, [workspaceId, messageId, json]);
    return row ?? null;
  }

  async markConversationMessage(
    workspaceId: string,
    conversationId: string,
    sentAt: Date,
    meta?: {
      direction?: 'incoming' | 'outgoing';
      origin?: 'unknown' | 'inbound_peer' | 'saas_web' | 'other_device';
      previewCipher?: string | null;
      mediaKind?: string | null;
      primaryParticipantId?: string | null;
    },
  ): Promise<void> {
    await this.database.query(`
      UPDATE channels.chat_conversations
         SET last_message_at = GREATEST(COALESCE(last_message_at, $3), $3),
             last_inbound_at = CASE
               WHEN $4::text = 'incoming' THEN GREATEST(COALESCE(last_inbound_at, $3), $3)
               ELSE last_inbound_at
             END,
             last_outbound_at = CASE
               WHEN $4::text = 'outgoing' THEN GREATEST(COALESCE(last_outbound_at, $3), $3)
               ELSE last_outbound_at
             END,
             last_message_direction = CASE
               WHEN $4::text IS NOT NULL AND $3 >= COALESCE(last_message_at, '-infinity'::timestamptz)
                 THEN $4
               ELSE last_message_direction
             END,
             last_message_origin = CASE
               WHEN $5::text IS NOT NULL AND $3 >= COALESCE(last_message_at, '-infinity'::timestamptz)
                 THEN $5
               ELSE last_message_origin
             END,
             last_message_preview_cipher = CASE
               WHEN $6::text IS NOT NULL AND $3 >= COALESCE(last_message_at, '-infinity'::timestamptz)
                 THEN $6
               ELSE last_message_preview_cipher
             END,
             last_message_media_kind = CASE
               WHEN $4::text IS NOT NULL AND $3 >= COALESCE(last_message_at, '-infinity'::timestamptz)
                 THEN COALESCE($7, last_message_media_kind)
               ELSE last_message_media_kind
             END,
             primary_participant_id = COALESCE(primary_participant_id, $8::uuid),
             resource_version = resource_version + 1,
             updated_at = now()
       WHERE workspace_id = $1 AND id = $2
    `, [
      workspaceId,
      conversationId,
      sentAt,
      meta?.direction ?? null,
      meta?.origin ?? null,
      meta?.previewCipher ?? null,
      meta?.mediaKind ?? null,
      meta?.primaryParticipantId ?? null,
    ]);
  }

  /** 存量会话惰性补全对端字段（本地短号/脱敏号或单次低频 Chatwoot contact 补查）。 */
  async hydrateConversationPeer(
    workspaceId: string,
    conversationId: string,
    participantId: string | null,
    patch: {
      pushName?: string | null;
      maskedIdentifier?: string | null;
      stableShortCode?: string | null;
      markHydrated?: boolean;
    },
  ): Promise<void> {
    await this.database.query(`
      UPDATE channels.chat_conversations
         SET peer_push_name = COALESCE(peer_push_name, $3),
             peer_masked_identifier = COALESCE(peer_masked_identifier, $4),
             peer_stable_short_code = COALESCE(peer_stable_short_code, $5)
       WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, conversationId, patch.pushName ?? null, patch.maskedIdentifier ?? null, patch.stableShortCode ?? null]);

    if (participantId) {
      await this.database.query(`
        UPDATE channels.chat_participants
           SET push_name = COALESCE(push_name, $3),
               masked_identifier = COALESCE(masked_identifier, $4),
               stable_short_code = COALESCE(stable_short_code, $5),
               peer_hydrated_at = CASE WHEN $6::boolean THEN COALESCE(peer_hydrated_at, now()) ELSE peer_hydrated_at END
         WHERE workspace_id = $1 AND id = $2
      `, [
        workspaceId,
        participantId,
        patch.pushName ?? null,
        patch.maskedIdentifier ?? null,
        patch.stableShortCode ?? null,
        patch.markHydrated ?? false,
      ]);
    }
  }

  async listUnhydratedConversations(workspaceId: string, limit = 100): Promise<Array<{
    id: string;
    primary_participant_id: string | null;
    personal_sender_identifier: string | null;
    primary_pn_jid: string | null;
    primary_lid_jid: string | null;
  }>> {
    const { rows } = await this.database.query<{
      id: string;
      primary_participant_id: string | null;
      personal_sender_identifier: string | null;
      primary_pn_jid: string | null;
      primary_lid_jid: string | null;
    }>(`
      SELECT conversation.id,
             conversation.primary_participant_id,
             personal.sender_identifier AS personal_sender_identifier,
             pn_alias.alias_value AS primary_pn_jid,
             lid_alias.alias_value AS primary_lid_jid
        FROM channels.chat_conversations AS conversation
        LEFT JOIN LATERAL (
          SELECT sender_identifier FROM channels.personal_conversations AS p
           WHERE p.workspace_id = conversation.workspace_id
             AND p.channel_id = conversation.channel_account_id
             AND p.chatwoot_conversation_id = conversation.chatwoot_conversation_id
           ORDER BY p.updated_at DESC LIMIT 1
        ) AS personal ON true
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
       WHERE conversation.workspace_id = $1
         AND (conversation.peer_stable_short_code IS NULL OR conversation.peer_masked_identifier IS NULL)
       LIMIT $2
    `, [workspaceId, limit]);
    return rows;
  }

  async listConversations(
    workspaceId: string,
    limit: number,
    before: { updatedAtText: string; id: string | null } | null,
    options: {
      userId?: string;
      filter?: 'all' | 'unread' | 'awaiting' | 'issue';
      search?: string | null;
      matchedConversationIds?: string[];
    } = {},
  ): Promise<ChatConversationRow[]> {
    const userId = options.userId ?? '';
    const filter = options.filter ?? 'all';
    const search = options.search?.trim() || null;
    const matchedIds = options.matchedConversationIds ?? [];

    const { rows } = await this.database.query<ChatConversationRow>(`
      WITH base AS (
        SELECT conversation.id,
               conversation.channel_account_id,
               conversation.origin_channel_account_id,
               conversation.chatwoot_conversation_id::text,
               conversation.inbox_id::text,
               conversation.status,
               conversation.resource_version::text,
               conversation.created_at,
               conversation.updated_at,
               COALESCE(conversation.last_message_at, conversation.updated_at) AS sort_at,
               to_char(COALESCE(conversation.last_message_at, conversation.updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_at_cursor,
               to_char(conversation.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_cursor,
               conversation.last_message_at,
               conversation.primary_participant_id,
               conversation.peer_push_name,
               conversation.peer_masked_identifier,
               conversation.peer_stable_short_code,
               conversation.last_message_direction,
               conversation.last_message_origin,
               conversation.last_message_preview_cipher,
               conversation.last_message_media_kind,
               conversation.last_inbound_at,
               conversation.last_outbound_at,
               conversation.has_delivery_issue,
               account.display_name AS channel_display_name,
               account.external_identifier AS channel_external_identifier,
               account.status AS channel_status,
               personal.sender_identifier AS personal_sender_identifier,
               COALESCE(participant.chatwoot_contact_id::text, personal.chatwoot_contact_id::text) AS primary_chatwoot_contact_id,
               participant.peer_hydrated_at AS primary_peer_hydrated_at,
               pn_alias.alias_value AS primary_pn_jid,
               lid_alias.alias_value AS primary_lid_jid,
               (
                 SELECT COUNT(*)::int
                   FROM channels.chat_messages AS m
                   LEFT JOIN channels.chat_conversation_read_states AS rs
                     ON rs.workspace_id = m.workspace_id
                    AND rs.conversation_id = m.conversation_id
                    AND rs.user_id = $5
                  WHERE m.workspace_id = conversation.workspace_id
                    AND m.conversation_id = conversation.id
                    AND m.direction = 'incoming'
                    AND ($5 <> '')
                    AND (rs.last_read_message_at IS NULL
                         OR (COALESCE(m.sent_at, m.created_at), m.id)
                            > (rs.last_read_message_at, COALESCE(rs.last_read_message_id, '00000000-0000-0000-0000-000000000000'::uuid)))
               ) AS unread_count,
               ${awaitingSinceSql} AS awaiting_since
          FROM channels.chat_conversations AS conversation
          JOIN channels.channel_accounts AS account
            ON account.workspace_id = conversation.workspace_id AND account.id = conversation.channel_account_id
          LEFT JOIN channels.chat_participants AS participant
            ON participant.workspace_id = conversation.workspace_id
           AND participant.id = conversation.primary_participant_id
          LEFT JOIN LATERAL (
            SELECT sender_identifier, chatwoot_contact_id FROM channels.personal_conversations AS p
             WHERE p.workspace_id = conversation.workspace_id
               AND p.channel_id = conversation.channel_account_id
               AND p.chatwoot_conversation_id = conversation.chatwoot_conversation_id
             ORDER BY p.updated_at DESC LIMIT 1
          ) AS personal ON true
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
         WHERE conversation.workspace_id = $1
      )
      SELECT *
        FROM base
       WHERE ($3::timestamptz IS NULL
         OR sort_at < $3::timestamptz
         OR (sort_at = $3::timestamptz AND $4::uuid IS NOT NULL AND id < $4::uuid))
         AND ($6::text = 'all'
           OR ($6::text = 'awaiting' AND awaiting_since IS NOT NULL)
           OR ($6::text = 'unread' AND unread_count > 0)
           OR ($6::text = 'issue' AND has_delivery_issue = true))
         AND ($7::text IS NULL
           OR id = ANY($8::uuid[])
           OR strpos(lower(coalesce(peer_push_name, '')), lower($7::text)) > 0
           OR strpos(lower(coalesce(peer_masked_identifier, '')), lower($7::text)) > 0
           OR strpos(lower(coalesce(peer_stable_short_code, '')), lower($7::text)) > 0)
       ORDER BY sort_at DESC, id DESC
       LIMIT $2
    `, [workspaceId, limit, before?.updatedAtText ?? null, before?.id ?? null, userId, filter, search, matchedIds]);
    return rows;
  }

  async getConversation(
    workspaceId: string,
    conversationId: string,
    userId = '',
  ): Promise<ChatConversationRow | null> {
    const { rows: [row] } = await this.database.query<ChatConversationRow>(`
      SELECT conversation.id,
             conversation.channel_account_id,
             conversation.origin_channel_account_id,
             conversation.chatwoot_conversation_id::text,
             conversation.inbox_id::text,
             conversation.status,
             conversation.resource_version::text,
             conversation.created_at,
             conversation.updated_at,
             to_char(COALESCE(conversation.last_message_at, conversation.updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_at_cursor,
             conversation.last_message_at,
             conversation.primary_participant_id,
             conversation.peer_push_name,
             conversation.peer_masked_identifier,
             conversation.peer_stable_short_code,
             conversation.last_message_direction,
             conversation.last_message_origin,
             conversation.last_message_preview_cipher,
             conversation.last_message_media_kind,
             conversation.last_inbound_at,
             conversation.last_outbound_at,
             conversation.has_delivery_issue,
             account.display_name AS channel_display_name,
             account.external_identifier AS channel_external_identifier,
             account.status AS channel_status,
             personal.sender_identifier AS personal_sender_identifier,
             COALESCE(participant.chatwoot_contact_id::text, personal.chatwoot_contact_id::text) AS primary_chatwoot_contact_id,
             participant.peer_hydrated_at AS primary_peer_hydrated_at,
             pn_alias.alias_value AS primary_pn_jid,
             lid_alias.alias_value AS primary_lid_jid,
             (
               SELECT COUNT(*)::int
                 FROM channels.chat_messages AS m
                 LEFT JOIN channels.chat_conversation_read_states AS rs
                   ON rs.workspace_id = m.workspace_id
                  AND rs.conversation_id = m.conversation_id
                  AND rs.user_id = $3
                WHERE m.workspace_id = conversation.workspace_id
                  AND m.conversation_id = conversation.id
                  AND m.direction = 'incoming'
                  AND ($3 <> '')
                  AND (rs.last_read_message_at IS NULL
                       OR (COALESCE(m.sent_at, m.created_at), m.id)
                          > (rs.last_read_message_at, COALESCE(rs.last_read_message_id, '00000000-0000-0000-0000-000000000000'::uuid)))
             ) AS unread_count,
             ${awaitingSinceSql} AS awaiting_since
        FROM channels.chat_conversations AS conversation
        JOIN channels.channel_accounts AS account
          ON account.workspace_id = conversation.workspace_id AND account.id = conversation.channel_account_id
        LEFT JOIN channels.chat_participants AS participant
          ON participant.workspace_id = conversation.workspace_id
         AND participant.id = conversation.primary_participant_id
        LEFT JOIN LATERAL (
          SELECT sender_identifier, chatwoot_contact_id FROM channels.personal_conversations AS p
           WHERE p.workspace_id = conversation.workspace_id
             AND p.channel_id = conversation.channel_account_id
             AND p.chatwoot_conversation_id = conversation.chatwoot_conversation_id
           ORDER BY p.updated_at DESC LIMIT 1
        ) AS personal ON true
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
       WHERE conversation.workspace_id = $1 AND conversation.id = $2
    `, [workspaceId, conversationId, userId]);
    return row ?? null;
  }

  async markConversationRead(
    workspaceId: string,
    conversationId: string,
    userId: string,
    input: { messageId?: string; readAt?: Date },
  ): Promise<{ conversationId: string; lastReadMessageAt: Date } | null> {
    const conv = await this.getConversation(workspaceId, conversationId);
    if (!conv) return null;

    let targetAt = input.readAt ?? null;
    let targetMsgId: string | null = null;
    if (input.messageId) {
      const msg = await this.getMessage(workspaceId, conversationId, input.messageId);
      if (msg) {
        targetMsgId = msg.id;
        targetAt = msg.sent_at ?? msg.created_at;
      }
    }
    if (!targetAt) {
      const { rows: [latest] } = await this.database.query<{ at: Date | null; id: string | null }>(`
        SELECT COALESCE(sent_at, created_at) AS at, id
          FROM channels.chat_messages
         WHERE workspace_id = $1 AND conversation_id = $2
         ORDER BY COALESCE(sent_at, created_at) DESC, id DESC
         LIMIT 1
      `, [workspaceId, conversationId]);
      targetAt = latest?.at ?? new Date();
      if (!targetMsgId && latest?.id) targetMsgId = latest.id;
    }

    const { rows: [saved] } = await this.database.query<{ last_read_message_at: Date }>(`
      INSERT INTO channels.chat_conversation_read_states
        (workspace_id, conversation_id, user_id, last_read_message_at, last_read_message_id, updated_at)
      VALUES ($1, $2, $3, $4, $5, now())
      ON CONFLICT (workspace_id, conversation_id, user_id) DO UPDATE
        SET last_read_message_at = GREATEST(channels.chat_conversation_read_states.last_read_message_at, EXCLUDED.last_read_message_at),
            last_read_message_id = CASE
              WHEN EXCLUDED.last_read_message_at > channels.chat_conversation_read_states.last_read_message_at
                THEN EXCLUDED.last_read_message_id
              WHEN EXCLUDED.last_read_message_at = channels.chat_conversation_read_states.last_read_message_at
                THEN CASE
                  WHEN channels.chat_conversation_read_states.last_read_message_id IS NULL THEN EXCLUDED.last_read_message_id
                  WHEN EXCLUDED.last_read_message_id IS NULL THEN channels.chat_conversation_read_states.last_read_message_id
                  ELSE GREATEST(channels.chat_conversation_read_states.last_read_message_id, EXCLUDED.last_read_message_id)
                END
              ELSE channels.chat_conversation_read_states.last_read_message_id
            END,
            updated_at = now()
      RETURNING last_read_message_at
    `, [workspaceId, conversationId, userId, targetAt, targetMsgId]);

    return { conversationId, lastReadMessageAt: saved?.last_read_message_at ?? targetAt };
  }

  async communicationBinding(workspace: string, conversation: string) {
    const { rows } = await this.database.query<{
      account: string; inbox: string; upstream: string; channel: string; generation: string; fingerprint: string | null;
    }>(`
      SELECT b.chatwoot_account_id::text AS account, a.chatwoot_inbox_id::text AS inbox,
             c.chatwoot_conversation_id::text AS upstream, a.id AS channel, a.connection_generation::text AS generation, a.account_fingerprint AS fingerprint
        FROM channels.chat_conversations c
        JOIN channels.channel_accounts a ON a.workspace_id=c.workspace_id AND a.id=c.channel_account_id
        JOIN channels.workspace_bindings b ON b.workspace_id=c.workspace_id
       WHERE c.workspace_id=$1 AND c.id=$2 AND a.provider='whatsapp'
         AND c.inbox_id=a.chatwoot_inbox_id AND a.unbound_at IS NULL AND a.unbind_requested_at IS NULL
         AND b.status='active' AND b.personal_whatsapp_enabled AND b.chat_provisioning_state='active'
         AND b.chatwoot_account_id IS NOT NULL
    `, [workspace, conversation]);
    return rows[0];
  }

  async communicationMessages(workspace: string, conversation: string, ids: string[]) {
    return (await this.database.query<ChatMessageRow>(`
      SELECT ${MESSAGE_COLUMNS} FROM channels.chat_messages
       WHERE workspace_id=$1 AND conversation_id=$2 AND id=ANY($3::uuid[])
    `, [workspace, conversation, ids])).rows;
  }

  async listMessages(
    workspaceId: string,
    conversationId: string,
    limit: number,
    before: { sortAtText: string; id: string | null } | null,
  ): Promise<ChatMessageRow[]> {
    const { rows } = await this.database.query<ChatMessageRow>(`
      SELECT ${MESSAGE_COLUMNS},
             to_char(COALESCE(sent_at, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_at_cursor
        FROM channels.chat_messages
       WHERE workspace_id = $1 AND conversation_id = $2
         AND ($4::timestamptz IS NULL
           OR COALESCE(sent_at, created_at) < $4::timestamptz
           OR (COALESCE(sent_at, created_at) = $4::timestamptz AND $5::uuid IS NOT NULL AND id < $5::uuid))
       ORDER BY COALESCE(sent_at, created_at) DESC, id DESC
       LIMIT $3
    `, [workspaceId, conversationId, limit, before?.sortAtText ?? null, before?.id ?? null]);
    return rows;
  }

  async getMessage(workspaceId: string, conversationId: string, messageId: string): Promise<ChatMessageRow | null> {
    const { rows: [row] } = await this.database.query<ChatMessageRow>(`
      SELECT ${MESSAGE_COLUMNS}
        FROM channels.chat_messages WHERE workspace_id = $1 AND conversation_id = $2 AND id = $3
    `, [workspaceId, conversationId, messageId]);
    return row ?? null;
  }

  async getMessagesByIds(
    workspaceId: string,
    conversationId: string,
    messageIds: string[],
  ): Promise<ChatMessageRow[]> {
    if (messageIds.length === 0) return [];
    const { rows } = await this.database.query<ChatMessageRow>(`
      SELECT ${MESSAGE_COLUMNS}
        FROM channels.chat_messages
       WHERE workspace_id = $1 AND conversation_id = $2 AND id = ANY($3::uuid[])
       ORDER BY COALESCE(sent_at, created_at) ASC, id ASC
    `, [workspaceId, conversationId, messageIds]);
    return rows;
  }

  async findMessageWithConversation(workspaceId: string, messageId: string): Promise<{
    message: ChatMessageRow;
    conversation: ChatConversationRow;
  } | null> {
    const { rows: [row] } = await this.database.query<ChatMessageRow & {
      conv_channel_account_id: string;
      conv_origin_channel_account_id: string | null;
      conv_chatwoot_conversation_id: string;
      conv_inbox_id: string | null;
      conv_status: string;
      conv_resource_version: string;
      conv_created_at: Date;
      conv_updated_at: Date;
      conv_last_message_at: Date | null;
    }>(`
      SELECT m.id, m.conversation_id, m.chatwoot_message_id::text, m.direction, m.origin,
             m.author_user_id, m.command_id, m.platform_message_id, m.account_fingerprint,
             m.connection_generation::text, m.media_placeholder_json, m.delivery_status,
             m.resource_version::text, m.sent_at, m.created_at,
             c.channel_account_id AS conv_channel_account_id,
             c.origin_channel_account_id AS conv_origin_channel_account_id,
             c.chatwoot_conversation_id::text AS conv_chatwoot_conversation_id,
             c.inbox_id::text AS conv_inbox_id,
             c.status AS conv_status,
             c.resource_version::text AS conv_resource_version,
             c.created_at AS conv_created_at,
             c.updated_at AS conv_updated_at,
             c.last_message_at AS conv_last_message_at
        FROM channels.chat_messages AS m
        JOIN channels.chat_conversations AS c
          ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
       WHERE m.workspace_id = $1 AND m.id = $2
    `, [workspaceId, messageId]);
    if (!row) return null;
    const conversation = await this.getConversation(workspaceId, row.conversation_id);
    if (!conversation) return null;
    return {
      message: {
        id: row.id,
        conversation_id: row.conversation_id,
        chatwoot_message_id: row.chatwoot_message_id,
        direction: row.direction,
        origin: row.origin,
        author_user_id: row.author_user_id,
        command_id: row.command_id,
        platform_message_id: row.platform_message_id,
        account_fingerprint: row.account_fingerprint,
        connection_generation: row.connection_generation,
        media_placeholder_json: row.media_placeholder_json,
        delivery_status: row.delivery_status,
        resource_version: row.resource_version,
        sent_at: row.sent_at,
        created_at: row.created_at,
      },
      conversation,
    };
  }

  async accountExistsInWorkspace(workspaceId: string, accountId: string): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/i.test(accountId)) return false;
    const { rows: [row] } = await this.database.query<{ exists: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM channels.channel_accounts
         WHERE workspace_id = $1 AND id = $2::uuid
      ) AS exists
    `, [workspaceId, accountId]);
    return row?.exists === true;
  }

  async findMessageForMediaRetry(workspaceId: string, conversationId: string, messageId: string): Promise<{
    message: ChatMessageRow;
    retrySenderFp: string | null;
    channelAccountId: string;
    chatwootConversationId: string;
    accountGeneration: string;
    accountStatus: string;
  } | null> {
    const { rows: [row] } = await this.database.query<ChatMessageRow & {
      retry_sender_fp: string | null;
      channel_account_id: string;
      chatwoot_conversation_id: string;
      account_generation: string;
      account_status: string;
    }>(`
      SELECT CASE WHEN m.origin = 'inbound_peer' AND m.account_fingerprint = a.account_fingerprint
                   AND m.connection_generation = a.connection_generation
                   AND a.unbound_at IS NULL AND a.unbind_requested_at IS NULL
                  THEN m.retry_sender_fp END AS retry_sender_fp,
             m.id, m.conversation_id, m.chatwoot_message_id::text, m.direction, m.origin,
             m.author_user_id, m.command_id, m.platform_message_id, m.account_fingerprint,
             m.connection_generation::text, m.media_placeholder_json, m.delivery_status,
             m.resource_version::text, m.sent_at, m.created_at,
             c.channel_account_id, c.chatwoot_conversation_id::text,
             a.connection_generation::text AS account_generation, a.status AS account_status
        FROM channels.chat_messages AS m
        JOIN channels.chat_conversations AS c
          ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
        JOIN channels.channel_accounts AS a
          ON a.workspace_id = c.workspace_id AND a.id = c.channel_account_id
       WHERE m.workspace_id = $1 AND m.conversation_id = $2 AND m.id = $3
    `, [workspaceId, conversationId, messageId]);
    if (!row) return null;
    return {
      retrySenderFp: row.retry_sender_fp,
      message: {
        id: row.id,
        conversation_id: row.conversation_id,
        chatwoot_message_id: row.chatwoot_message_id,
        direction: row.direction,
        origin: row.origin,
        author_user_id: row.author_user_id,
        command_id: row.command_id,
        platform_message_id: row.platform_message_id,
        account_fingerprint: row.account_fingerprint,
        connection_generation: row.connection_generation,
        media_placeholder_json: row.media_placeholder_json,
        delivery_status: row.delivery_status,
        resource_version: row.resource_version,
        sent_at: row.sent_at,
        created_at: row.created_at,
      },
      channelAccountId: row.channel_account_id,
      chatwootConversationId: row.chatwoot_conversation_id,
      accountGeneration: row.account_generation,
      accountStatus: row.account_status,
    };
  }

  async getAttachment(
    workspaceId: string, conversationId: string, messageId: string, attachmentId: string,
  ): Promise<ChatAttachmentRow | null> {
    const { rows: [row] } = await this.database.query<ChatAttachmentRow>(`
      SELECT attachment.id, attachment.message_id, attachment.chatwoot_attachment_id::text,
             attachment.mime_type, attachment.file_size::text, attachment.upstream_url_ciphertext,
             attachment.original_filename, attachment.detected_mime_type, attachment.media_category,
             attachment.availability_status, attachment.failure_code, attachment.retryable,
             attachment.platform_message_id
        FROM channels.chat_attachments AS attachment
        JOIN channels.chat_messages AS message
          ON message.workspace_id = attachment.workspace_id AND message.id = attachment.message_id
       WHERE attachment.workspace_id = $1 AND message.conversation_id = $2
         AND message.id = $3 AND attachment.id = $4
    `, [workspaceId, conversationId, messageId, attachmentId]);
    return row ?? null;
  }

  async listAttachments(workspaceId: string, messageIds: string[]): Promise<ChatAttachmentRow[]> {
    if (!messageIds.length) return [];
    const { rows } = await this.database.query<ChatAttachmentRow>(`
      SELECT ${ATTACHMENT_COLUMNS}
        FROM channels.chat_attachments
       WHERE workspace_id = $1 AND message_id = ANY($2::uuid[])
       ORDER BY created_at
    `, [workspaceId, messageIds]);
    return rows;
  }

  async listDeliveryItemsForMessages(workspaceId: string, messageIds: string[]): Promise<ChatDeliveryItemRow[]> {
    if (!messageIds.length) return [];
    const { rows } = await this.database.query<ChatDeliveryItemRow>(`
      SELECT item.id, item.delivery_id, delivery.message_id,
             COALESCE(item.command_id, delivery.command_id) AS command_id,
             item.item_index, item.item_kind, item.filename, item.mime_type,
             item.status, item.platform_message_id, item.error_code, item.submitted_at
        FROM channels.chat_platform_delivery_items AS item
        JOIN channels.chat_platform_deliveries AS delivery
          ON delivery.workspace_id = item.workspace_id AND delivery.id = item.delivery_id
       WHERE item.workspace_id = $1 AND delivery.message_id = ANY($2::uuid[])
       ORDER BY item.item_index ASC
    `, [workspaceId, messageIds]);
    return rows;
  }

  async listManualNotes(workspaceId: string, conversationId: string, actorUserId: string, limit = 100): Promise<ChatManualNoteRow[]> {
    const { rows } = await this.database.query<ChatManualNoteRow>(`
      SELECT id, conversation_id, actor_user_id, occurred_at, summary_cipher,
             reconciled_message_id, created_at
        FROM channels.chat_manual_notes
       WHERE workspace_id = $1 AND conversation_id = $2 AND actor_user_id = $3
       ORDER BY occurred_at DESC, id DESC
       LIMIT $4
    `, [workspaceId, conversationId, actorUserId, limit]);
    return rows;
  }

  async createManualNote(input: {
    workspaceId: string;
    conversationId: string;
    actorUserId: string;
    occurredAt: Date;
    summaryCipher: string;
  }): Promise<ChatManualNoteRow> {
    const { rows: [row] } = await this.database.query<ChatManualNoteRow>(`
      INSERT INTO channels.chat_manual_notes
        (id, workspace_id, conversation_id, actor_user_id, occurred_at, summary_cipher)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)
      RETURNING id, conversation_id, actor_user_id, occurred_at, summary_cipher,
                reconciled_message_id, created_at
    `, [input.workspaceId, input.conversationId, input.actorUserId, input.occurredAt, input.summaryCipher]);
    return row!;
  }

  async listContextLinksForConversations(
    workspaceId: string,
    conversationIds: string[],
  ): Promise<ChatContextLinkWithManual[]> {
    if (!conversationIds.length) return [];
    const { rows } = await this.database.query<ChatContextLinkWithManual>(`
      SELECT link.conversation_id, link.kind, link.reference_id,
             buyer.buyer_name AS manual_buyer_name,
             buyer.company_name AS manual_company_name
        FROM channels.chat_context_links AS link
        LEFT JOIN channels.chat_buyer_leads AS buyer
          ON buyer.workspace_id = link.workspace_id
         AND link.kind = 'lead'
         AND buyer.id::text = link.reference_id
       WHERE link.workspace_id = $1 AND link.conversation_id = ANY($2::uuid[])
    `, [workspaceId, conversationIds]);
    return rows;
  }

  async findConversationIdsByContextRefs(
    workspaceId: string,
    input: { leadRefs?: string[]; customerRefs?: string[]; manualSearch?: string | null },
  ): Promise<string[]> {
    const ids = new Set<string>();
    if (input.leadRefs && input.leadRefs.length > 0) {
      const { rows } = await this.database.query<{ conversation_id: string }>(`
        SELECT DISTINCT conversation_id
          FROM channels.chat_context_links
         WHERE workspace_id = $1 AND kind = 'lead' AND reference_id = ANY($2::text[])
      `, [workspaceId, input.leadRefs]);
      for (const r of rows) ids.add(r.conversation_id);
    }
    if (input.customerRefs && input.customerRefs.length > 0) {
      const { rows } = await this.database.query<{ conversation_id: string }>(`
        SELECT DISTINCT conversation_id
          FROM channels.chat_context_links
         WHERE workspace_id = $1 AND kind = 'customer' AND reference_id = ANY($2::text[])
      `, [workspaceId, input.customerRefs]);
      for (const r of rows) ids.add(r.conversation_id);
    }
    if (input.manualSearch) {
      const { rows } = await this.database.query<{ conversation_id: string }>(`
        SELECT DISTINCT link.conversation_id
          FROM channels.chat_context_links AS link
          JOIN channels.chat_buyer_leads AS buyer
            ON buyer.workspace_id = link.workspace_id
           AND buyer.id::text = link.reference_id
         WHERE link.workspace_id = $1 AND link.kind = 'lead'
           AND strpos(lower(concat_ws(' ', buyer.buyer_name, buyer.company_name)), lower($2)) > 0
      `, [workspaceId, input.manualSearch]);
      for (const r of rows) ids.add(r.conversation_id);
    }
    return [...ids];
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
  }, client: Pick<ChannelDatabase, 'query'> = this.database): Promise<void> {
    const result = await client.query(`
      INSERT INTO channels.personal_conversations AS existing
        (workspace_id, channel_id, sender_identifier, chatwoot_contact_id, chatwoot_conversation_id)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (workspace_id, channel_id, sender_identifier) DO UPDATE
        SET chatwoot_contact_id = EXCLUDED.chatwoot_contact_id, updated_at = now()
      WHERE existing.chatwoot_conversation_id = EXCLUDED.chatwoot_conversation_id
    `, [input.workspaceId, input.channelId, input.sender,
      input.chatwootContactId, input.chatwootConversationId]);
    if (result.rowCount !== 1) throw new Error('CHAT_PEER_ALIAS_CONFLICT');
  }

  async getConversationStatus(workspaceId: string, conversationId: string): Promise<string | null> {
    const { rows: [row] } = await this.database.query<{ status: string }>(`
      SELECT status FROM channels.chat_conversations WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, conversationId]);
    return row?.status ?? null;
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
             COALESCE(pn_alias.alias_value, personal.sender_identifier, lid_alias.alias_value) AS peer_identifier,
             conversation.inbox_id::text AS conversation_inbox_id,
             account.chatwoot_inbox_id::text AS account_inbox_id
        FROM channels.chat_conversations AS conversation
        JOIN channels.channel_accounts AS account
          ON account.workspace_id = conversation.workspace_id AND account.id = conversation.channel_account_id
        LEFT JOIN channels.channel_device_sessions AS session
          ON session.workspace_id = account.workspace_id AND session.channel_account_id = account.id
         AND session.generation = account.connection_generation AND session.revoked_at IS NULL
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
   * 严格绑定到真正发来消息的来信号码与会话。
   */
  /**
   * S-114/P1-07：按号码与/或线索列出已核实来询 WhatsApp 候选会话及其已关联的 leadIds，
   * 供调用方按成员线索权限与目标线索范围执行严格过滤。
   */
  async listVerifiedInboundWhatsappCandidates(
    workspaceId: string,
    input: { leadId?: string | null; phoneDigits?: string | null },
  ): Promise<Array<{
    matchedByPhone: boolean;
    conversationId: string;
    lastInboundAt: Date;
    inboundPhoneDigits: string | null;
    linkedLeadIds: string[];
  }>> {
    if (!this.configured) return [];
    const leadId = input.leadId?.trim() || null;
    const phoneDigits = input.phoneDigits?.trim() || null;
    if (!leadId && !phoneDigits) return [];

    const candidates: Array<{
      matchedByPhone: boolean;
      conversationId: string;
      lastInboundAt: Date;
      inboundPhoneDigits: string | null;
      linkedLeadIds: string[];
    }> = [];
    const seen = new Set<string>();

    if (phoneDigits) {
      const { rows } = await this.database.query<{
        conversation_id: string;
        last_inbound_at: Date | string;
        sender_identifier: string;
        linked_lead_ids: string[] | null;
      }>(`
        SELECT conversation.id AS conversation_id,
               MAX(COALESCE(msg.sent_at, msg.created_at)) AS last_inbound_at,
               personal.sender_identifier AS sender_identifier,
               ARRAY_REMOVE(ARRAY_AGG(DISTINCT link.reference_id), NULL) AS linked_lead_ids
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
          LEFT JOIN channels.chat_context_links AS link
            ON link.workspace_id = conversation.workspace_id
           AND link.conversation_id = conversation.id
           AND link.kind = 'lead'
         WHERE conversation.workspace_id = $1
         GROUP BY conversation.id, personal.sender_identifier
         ORDER BY last_inbound_at DESC
         LIMIT 10
      `, [workspaceId, phoneDigits]);

      for (const phoneRow of rows) {
        const extracted = extractWhatsappInboundPhoneDigits(phoneRow.sender_identifier);
        if (extracted && extracted === phoneDigits && !seen.has(phoneRow.conversation_id)) {
          seen.add(phoneRow.conversation_id);
          const at =
            phoneRow.last_inbound_at instanceof Date
              ? phoneRow.last_inbound_at
              : new Date(phoneRow.last_inbound_at);
          candidates.push({
            matchedByPhone: true,
            conversationId: phoneRow.conversation_id,
            lastInboundAt: Number.isNaN(at.getTime()) ? new Date(0) : at,
            inboundPhoneDigits: extracted,
            linkedLeadIds: Array.isArray(phoneRow.linked_lead_ids) ? phoneRow.linked_lead_ids : [],
          });
        }
      }
    }

    if (leadId) {
      const { rows: leadRows } = await this.database.query<{
        conversation_id: string;
        last_inbound_at: Date | string;
        sender_identifier: string | null;
        linked_lead_ids: string[] | null;
      }>(`
        SELECT conversation.id AS conversation_id,
               MAX(COALESCE(msg.sent_at, msg.created_at)) AS last_inbound_at,
               MAX(personal.sender_identifier) AS sender_identifier,
               ARRAY_REMOVE(ARRAY_AGG(DISTINCT all_links.reference_id), NULL) AS linked_lead_ids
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
          LEFT JOIN channels.chat_context_links AS all_links
            ON all_links.workspace_id = conversation.workspace_id
           AND all_links.conversation_id = conversation.id
           AND all_links.kind = 'lead'
          LEFT JOIN channels.personal_conversations AS personal
            ON personal.workspace_id = conversation.workspace_id
           AND personal.channel_id = conversation.channel_account_id
           AND personal.chatwoot_conversation_id = conversation.chatwoot_conversation_id
         WHERE conversation.workspace_id = $1
         GROUP BY conversation.id
         ORDER BY last_inbound_at DESC
         LIMIT 5
      `, [workspaceId, leadId]);

      for (const leadRow of leadRows) {
        if (seen.has(leadRow.conversation_id)) continue;
        seen.add(leadRow.conversation_id);
        const at =
          leadRow.last_inbound_at instanceof Date
            ? leadRow.last_inbound_at
            : new Date(leadRow.last_inbound_at);
        candidates.push({
          matchedByPhone: false,
          conversationId: leadRow.conversation_id,
          lastInboundAt: Number.isNaN(at.getTime()) ? new Date(0) : at,
          inboundPhoneDigits: extractWhatsappInboundPhoneDigits(leadRow.sender_identifier),
          linkedLeadIds: Array.isArray(leadRow.linked_lead_ids) ? leadRow.linked_lead_ids : [leadId],
        });
      }
    }

    return candidates;
  }

  async findVerifiedInboundWhatsapp(
    workspaceId: string,
    input: { leadId?: string | null; phoneDigits?: string | null },
  ): Promise<{
    matchedByPhone: boolean;
    conversationId: string;
    lastInboundAt: Date;
    inboundPhoneDigits: string | null;
  } | null> {
    const candidates = await this.listVerifiedInboundWhatsappCandidates(workspaceId, input);
    const first = candidates[0];
    if (!first) return null;
    return {
      matchedByPhone: first.matchedByPhone,
      conversationId: first.conversationId,
      lastInboundAt: first.lastInboundAt,
      inboundPhoneDigits: first.inboundPhoneDigits,
    };
  }
}

function parsePlannedDeliveryItems(raw: unknown): Array<{
  itemIndex: number;
  itemKind: 'text' | 'image' | 'audio' | 'video' | 'document';
  commandAttachmentId: string | null;
}> | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const allowedKinds = new Set(['text', 'image', 'audio', 'video', 'document']);
  const parsed: Array<{
    itemIndex: number;
    itemKind: 'text' | 'image' | 'audio' | 'video' | 'document';
    commandAttachmentId: string | null;
  }> = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object') return null;
    const rec = entry as Record<string, unknown>;
    if (
      typeof rec.itemIndex !== 'number'
      || !Number.isSafeInteger(rec.itemIndex)
      || rec.itemIndex !== i
      || typeof rec.itemKind !== 'string'
      || !allowedKinds.has(rec.itemKind)
    ) {
      return null;
    }
    const commandAttachmentId =
      typeof rec.commandAttachmentId === 'string' && rec.commandAttachmentId.trim()
        ? rec.commandAttachmentId.trim()
        : null;
    parsed.push({
      itemIndex: rec.itemIndex,
      itemKind: rec.itemKind as 'text' | 'image' | 'audio' | 'video' | 'document',
      commandAttachmentId,
    });
  }
  return parsed;
}

export type { PoolClient };
