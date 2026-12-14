import { createHmac, createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../../shared/prisma.service.js';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { PersonalWhatsappService } from '../whatsapp/personal-whatsapp.service.js';
import { ChannelChanges } from '../events/channel-changes.service.js';
import { ChatProvisioningRepository } from './chat-provisioning.repository.js';
import { ChatProvisioningService } from './chat-provisioning.service.js';
import { ChatDeliveryRepository } from './chat-delivery.repository.js';
import { ChatReadRepository } from './chat-read.repository.js';
import { CHANNEL_CHATWOOT_CLIENT, ChatwootClient } from './chatwoot-client.js';

const webhookSecretPurpose = 'channels:chat:webhook-secret';
const attachmentUrlPurpose = 'channels:chat:attachment-url';
const webhookPayloadPurpose = 'channels:chat:webhook-payload';
const maxChatwootRawBytes = 256 * 1024;
const maxBridgeRawBytes = 32 * 1024 * 1024;
const signatureWindowSeconds = 300;
const imageMimeTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const maxAttachmentCount = 3;
const maxAttachmentBytes = 10 * 1024 * 1024;
const maxAttachmentsTotalBytes = 20 * 1024 * 1024;

export type HookResult = {
  status: 'accepted' | 'projected' | 'ignored' | 'duplicate' | 'failed';
  eventId?: string;
  code?: string;
};

type RawHeaders = Record<string, string | string[] | undefined>;

@Injectable()
export class ChatHooksService {
  private readonly logger = new Logger(ChatHooksService.name);

  constructor(
    private readonly repository: ChatReadRepository,
    private readonly deliveries: ChatDeliveryRepository,
    private readonly provisioning: ChatProvisioningRepository,
    private readonly prisma: PrismaService,
    private readonly chat: ChatProvisioningService,
    private readonly changes: ChannelChanges,
    private readonly crypto: PiiCryptoService,
    @Inject(CHANNEL_CHATWOOT_CLIENT) private readonly chatwoot: ChatwootClient | null,
    @Inject(CHANNEL_CONFIG) private readonly config: ChannelConfig,
    private readonly whatsapp: PersonalWhatsappService,
  ) {}

  async handleChatwoot(raw: Buffer, headers: RawHeaders): Promise<HookResult> {
    if (raw.length === 0 || raw.length > maxChatwootRawBytes) return { status: 'ignored' };
    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'ignored' };
      payload = parsed as Record<string, unknown>;
    } catch {
      return { status: 'ignored' };
    }
    const accountId = positiveInteger((payload.account as Record<string, unknown> | undefined)?.id);
    if (!accountId) return { status: 'ignored' };
    const workspaceId = await this.repository.findWorkspaceByChatwootAccount(accountId);
    if (!workspaceId) return { status: 'ignored' };
    const binding = await this.provisioning.status(workspaceId);
    if (!binding?.chatwoot_webhook_secret_cipher) return { status: 'ignored' };
    const secret = this.crypto.decryptSecret(workspaceId, binding.chatwoot_webhook_secret_cipher, webhookSecretPurpose);
    if (!this.verify(secret, raw, header(headers, 'x-chatwoot-timestamp'), header(headers, 'x-chatwoot-signature'))) {
      return { status: 'ignored', code: 'CHATWOOT_SIGNATURE_INVALID' };
    }
    const eventId = header(headers, 'x-chatwoot-delivery') || sha256(raw);
    const event = typeof payload.event === 'string' ? payload.event : '';
    const workerId = 'web:' + randomUUID();
    const payloadCiphertext = this.crypto.encryptSecret(
      workspaceId, raw.toString('base64'), webhookPayloadPurpose,
    ).ciphertext;
    const receipt = await this.repository.claimReceipt({
      workspaceId, source: 'chatwoot', eventId, payloadCiphertext, eventKind: event,
    }, workerId);
    if (receipt.kind === 'duplicate') return { status: 'duplicate', eventId };
    try {
      if (!(await this.workspaceActive(workspaceId))) {
        await this.repository.markReceipt(workspaceId, 'chatwoot', eventId, 'ignored', 'WORKSPACE_INACTIVE', workerId, receipt.attemptCount);
        return { status: 'ignored', code: 'WORKSPACE_INACTIVE' };
      }
      const result = await this.projectChatwootEvent(workspaceId, event, payload);
      await this.repository.markReceipt(workspaceId, 'chatwoot', eventId, result, undefined, workerId, receipt.attemptCount);
      return { status: result, eventId };
    } catch (error) {
      const code = errorCode(error);
      await this.repository.markReceipt(workspaceId, 'chatwoot', eventId, 'failed', code, workerId, receipt.attemptCount);
      this.logger.warn('Chatwoot 回调投影失败 ' + code);
      throw new ServiceUnavailableException({ error: { code: 'CHAT_PROJECTION_FAILED', message: '会话投影暂不可用' } });
    }
  }

  async handlePersonalWhatsapp(raw: Buffer, headers: RawHeaders): Promise<HookResult> {
    if (raw.length === 0 || raw.length > maxBridgeRawBytes) return { status: 'ignored' };
    const secret = this.config.personalWhatsapp.hmacSecret;
    if (!secret) return { status: 'ignored' };
    if (!this.verify(secret, raw, header(headers, 'x-bridge-timestamp'), header(headers, 'x-bridge-signature'))) {
      return { status: 'ignored', code: 'BRIDGE_SIGNATURE_INVALID' };
    }
    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'ignored' };
      payload = parsed as Record<string, unknown>;
    } catch {
      return { status: 'ignored' };
    }
    const workspaceId = typeof payload.workspaceId === 'string' ? payload.workspaceId : '';
    const channelAccountId = typeof payload.channelId === 'string' ? payload.channelId : '';
    const generation = Number.isSafeInteger(payload.generation) && (payload.generation as number) > 0
      ? payload.generation as number : 0;
    if (!/^[0-9a-f-]{36}$/i.test(workspaceId) || !/^[0-9a-f-]{36}$/i.test(channelAccountId) || generation === 0) {
      return { status: 'ignored' };
    }
    const event = typeof payload.event === 'string' ? payload.event : '';
    const eventId = typeof payload.eventId === 'string' && payload.eventId
      ? payload.eventId : sha256(raw);
    const binding = await this.provisioning.status(workspaceId);
    if (binding?.status !== 'active' || !binding.personal_whatsapp_enabled) {
      return { status: 'ignored', code: 'PERSONAL_WHATSAPP_NOT_ENABLED' };
    }
    const workerId = 'web:' + randomUUID();
    const receipt = await this.repository.claimReceipt({
      workspaceId, source: 'personal_whatsapp', eventId, generation,
      payloadCiphertext: this.crypto.encryptSecret(
        workspaceId, raw.toString('base64'), webhookPayloadPurpose,
      ).ciphertext,
      eventKind: event,
    }, workerId);
    if (receipt.kind === 'duplicate') return { status: 'duplicate', eventId };
    try {
      if (!(await this.workspaceActive(workspaceId))) {
        await this.repository.markReceipt(workspaceId, 'personal_whatsapp', eventId, 'ignored', 'WORKSPACE_INACTIVE', workerId, receipt.attemptCount);
        return { status: 'ignored', code: 'WORKSPACE_INACTIVE' };
      }
      if (!(await this.repository.isCurrentGeneration(workspaceId, channelAccountId, generation))) {
        await this.repository.markReceipt(workspaceId, 'personal_whatsapp', eventId, 'ignored', undefined, workerId, receipt.attemptCount);
        return { status: 'ignored', eventId };
      }
      if (event === 'connected' || event === 'disconnected' || event === 'error') {
        const account = await this.whatsapp.reconcileBridgeStatus(
          workspaceId, channelAccountId, generation,
        );
        if (account) {
          this.changes.account(workspaceId, {
            id: account.id,
            connectionStatus: account.status,
            resourceVersion: Number(account.resource_version),
          });
        }
        await this.repository.markReceipt(workspaceId, 'personal_whatsapp', eventId, 'projected', undefined, workerId, receipt.attemptCount);
        return { status: 'projected', eventId };
      }
      if (event !== 'message') {
        await this.repository.markReceipt(workspaceId, 'personal_whatsapp', eventId, 'ignored', undefined, workerId, receipt.attemptCount);
        return { status: 'ignored', eventId };
      }
      if (payload.isGroup === true || payload.chatType === 'group') {
        await this.repository.markReceipt(workspaceId, 'personal_whatsapp', eventId, 'ignored', undefined, workerId, receipt.attemptCount);
        return { status: 'ignored', eventId };
      }
      await this.projectInboundMessage(workspaceId, channelAccountId, generation, payload, eventId);
      await this.repository.markReceipt(workspaceId, 'personal_whatsapp', eventId, 'projected', undefined, workerId, receipt.attemptCount);
      return { status: 'accepted', eventId };
    } catch (error) {
      const code = errorCode(error);
      await this.repository.markReceipt(workspaceId, 'personal_whatsapp', eventId, 'failed', code, workerId, receipt.attemptCount);
      this.logger.warn('个人 WhatsApp 入站投影失败 ' + code);
      throw new ServiceUnavailableException({ error: { code: 'CHAT_PROJECTION_FAILED', message: '会话投影暂不可用' } });
    }
  }

  /**
   * CH-R04：Worker 恢复处理进程退出或退避到期的签名回调。
   * 回执载荷按空间加密；投影成功的终态回执会立即清理载荷。
   */
  async recoverPendingReceipts(workerId = 'channel-worker', limit = 10): Promise<{ processed: number; failed: number; ignored: number }> {
    const rows = await this.repository.claimDueReceipts(workerId, limit);
    const result = { processed: 0, failed: 0, ignored: 0 };
    for (const row of rows) {
      if (!row.payload_ciphertext) {
        await this.repository.markReceipt(row.workspace_id, row.source, row.event_id, 'ignored', 'PAYLOAD_MISSING', workerId, row.attempt_count);
        result.ignored += 1;
        continue;
      }
      try {
        const raw = Buffer.from(
          this.crypto.decryptSecret(row.workspace_id, row.payload_ciphertext, webhookPayloadPurpose),
          'base64',
        );
        const payload = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (row.source === 'chatwoot') {
          const event = typeof payload.event === 'string' ? payload.event : (row.event_kind ?? '');
          if (!(await this.workspaceActive(row.workspace_id))) {
            await this.repository.markReceipt(row.workspace_id, row.source, row.event_id, 'ignored', 'WORKSPACE_INACTIVE', workerId, row.attempt_count);
            result.ignored += 1;
            continue;
          }
          const outcome = await this.projectChatwootEvent(row.workspace_id, event, payload);
          await this.repository.markReceipt(row.workspace_id, row.source, row.event_id, outcome, undefined, workerId, row.attempt_count);
          if (outcome === 'ignored') result.ignored += 1; else result.processed += 1;
        } else if (row.source === 'personal_whatsapp') {
          const event = typeof payload.event === 'string' ? payload.event : (row.event_kind ?? '');
          const channelAccountId = typeof payload.channelId === 'string' ? payload.channelId : '';
          const generation = row.connection_generation === null ? 0 : Number(row.connection_generation);
          if (!(await this.workspaceActive(row.workspace_id))
            || !channelAccountId || generation <= 0
            || !(await this.repository.isCurrentGeneration(row.workspace_id, channelAccountId, generation))) {
            await this.repository.markReceipt(row.workspace_id, row.source, row.event_id, 'ignored', 'STALE_OR_INACTIVE', workerId, row.attempt_count);
            result.ignored += 1;
            continue;
          }
          if (event === 'connected' || event === 'disconnected' || event === 'error') {
            const account = await this.whatsapp.reconcileBridgeStatus(
              row.workspace_id, channelAccountId, generation,
            );
            if (account) {
              this.changes.account(row.workspace_id, {
                id: account.id, connectionStatus: account.status,
                resourceVersion: Number(account.resource_version),
              });
            }
            await this.repository.markReceipt(row.workspace_id, row.source, row.event_id, 'projected', undefined, workerId, row.attempt_count);
            result.processed += 1;
          } else if (event === 'message' && payload.isGroup !== true && payload.chatType !== 'group') {
            await this.projectInboundMessage(row.workspace_id, channelAccountId, generation, payload, row.event_id);
            await this.repository.markReceipt(row.workspace_id, row.source, row.event_id, 'projected', undefined, workerId, row.attempt_count);
            result.processed += 1;
          } else {
            await this.repository.markReceipt(row.workspace_id, row.source, row.event_id, 'ignored', undefined, workerId, row.attempt_count);
            result.ignored += 1;
          }
        } else {
          await this.repository.markReceipt(row.workspace_id, row.source, row.event_id, 'ignored', undefined, workerId, row.attempt_count);
          result.ignored += 1;
        }
      } catch (error) {
        const code = errorCode(error);
        await this.repository.markReceipt(row.workspace_id, row.source, row.event_id, 'failed', code, workerId, row.attempt_count);
        this.logger.warn('回调恢复投影失败 ' + code);
        result.failed += 1;
      }
    }
    return result;
  }

  private async projectChatwootEvent(
    workspaceId: string, event: string, payload: Record<string, unknown>,
  ): Promise<'projected' | 'ignored'> {
    const conversation = isRecord(payload.conversation) ? payload.conversation : undefined;
    const message = event.startsWith('message_') ? payload : undefined;
    const inboxId = positiveInteger(
      (message?.conversation as Record<string, unknown> | undefined)?.inbox_id ?? conversation?.inbox_id ?? payload.inbox_id,
    );
    const conversationId = positiveInteger(conversation?.id ?? (message?.conversation as Record<string, unknown> | undefined)?.id ?? message?.conversation_id);
    if (!inboxId || !conversationId) return 'ignored';
    const mapping = await this.repository.findInbox(workspaceId, inboxId);
    if (!mapping) return 'ignored';
    const status = typeof conversation?.status === 'string' ? conversation.status : 'open';
    if (message?.private === true) return 'ignored';
    const lastActivity = toDate(conversation?.last_activity_at ?? message?.created_at);
    const projected = await this.repository.upsertConversation({
      workspaceId,
      channelAccountId: mapping.channel_account_id,
      chatwootConversationId: conversationId,
      inboxId,
      status,
      lastMessageAt: lastActivity,
    });
    this.changes.chatConversation(workspaceId, {
      id: projected.id, status: projected.status, resourceVersion: Number(projected.resource_version),
    });
    if (!message) {
      return 'projected';
    }
    const messageId = positiveInteger(message.id);
    if (!messageId) return 'projected';
    const messageType = typeof message.message_type === 'string' ? message.message_type : 'incoming';
    if (messageType !== 'incoming' && messageType !== 'outgoing') return 'projected';
    const direction = messageType;
    const deliveryStatus = direction === 'incoming'
      ? 'received'
      : normalizeOutgoingStatus(typeof message.status === 'string' ? message.status : '');
    const sentAt = toDate(message.created_at) ?? new Date();
    const sender = isRecord(message.sender) ? message.sender : undefined;
    const senderId = positiveInteger(sender?.id);
    if (direction === 'incoming' && senderId) {
      await this.repository.upsertParticipant({
        workspaceId, channelAccountId: mapping.channel_account_id, chatwootContactId: senderId,
        fingerprint: null, identifierCipher: null, keyVersion: null,
      });
    }
    // CH-R04：迟到的上游状态不得覆盖设备终态；重复/无变化回调不推进版本也不发通知。
    const existingMessage = await this.repository.findMessageByChatwootId(workspaceId, messageId);
    const deviceTerminal = new Set(['submitted_to_device', 'failed', 'action_required', 'result_unknown']);
    const nextStatus = direction === 'outgoing' && existingMessage && deviceTerminal.has(existingMessage.delivery_status)
      ? existingMessage.delivery_status : deliveryStatus;
    const changed = !existingMessage || existingMessage.direction !== direction
      || existingMessage.delivery_status !== nextStatus;
    const messageRow = changed
      ? await this.repository.upsertMessage({
        workspaceId,
        conversationId: projected.id,
        chatwootMessageId: messageId,
        direction,
        deliveryStatus: nextStatus,
        sentAt,
      })
      : existingMessage;
    const attachments = Array.isArray(message.attachments) ? message.attachments : [];
    for (const entry of attachments) {
      if (!isRecord(entry)) continue;
      const attachmentId = positiveInteger(entry.id);
      if (!attachmentId) continue;
      const url = typeof entry.data_url === 'string' ? entry.data_url
        : typeof entry.url === 'string' ? entry.url : null;
      await this.repository.upsertAttachment({
        workspaceId,
        messageId: messageRow.id,
        chatwootAttachmentId: attachmentId,
        mimeType: typeof entry.file_type === 'string' ? entry.file_type : null,
        fileSize: safeInteger(entry.file_size),
        upstreamUrlCiphertext: url
          ? this.crypto.encryptSecret(workspaceId, url, attachmentUrlPurpose).ciphertext : null,
      });
    }
    if (changed) {
      await this.repository.markConversationMessage(workspaceId, projected.id, sentAt);
      this.changes.chatMessage(workspaceId, {
        id: messageRow.id, status: messageRow.delivery_status, resourceVersion: Number(messageRow.resource_version),
      });
    }
    if (direction === 'outgoing') {
      const account = await this.deliveries.channelAccountMeta(workspaceId, mapping.channel_account_id);
      if (account?.provider === 'whatsapp' && account.status === 'connected'
        && await this.deliveries.workspaceChatActive(workspaceId)) {
        const commandId = await this.deliveries.commandIdForUpstreamMessage(workspaceId, messageId);
        if (commandId) {
          const commandGeneration = await this.deliveries.commandConnectionGeneration(workspaceId, commandId);
          if (commandGeneration !== null && commandGeneration !== account.generation) return 'projected';
        }
        await this.deliveries.enqueueOutgoingDelivery({
          workspaceId,
          channelAccountId: mapping.channel_account_id,
          conversationId: projected.id,
          messageId: messageRow.id,
          sourceEventId: 'chatwoot:message:' + messageId,
          commandId,
          generation: Number(account.generation),
        });
      }
    }
    return 'projected';
  }

  private async projectInboundMessage(
    workspaceId: string, channelAccountId: string, generation: number, payload: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<void> {
    const client = this.requireChatwoot();
    const mapping = await this.repository.findAccountInbox(workspaceId, channelAccountId, generation);
    const inboxId = mapping?.chatwoot_inbox_id ? Number(mapping.chatwoot_inbox_id) : 0;
    if (!mapping || !inboxId) throw new Error('CHAT_INBOX_NOT_READY');
    const context = await this.chat.accountChatContext(workspaceId);
    const sender = typeof payload.sender === 'string' ? payload.sender
      : typeof payload.from === 'string' ? payload.from
        : typeof payload.senderIdentifier === 'string' ? payload.senderIdentifier : '';
    if (!sender || sender.length > 200) throw new Error('CHAT_SENDER_INVALID');
    const content = typeof payload.content === 'string' ? payload.content
      : typeof payload.text === 'string' ? payload.text : '';
    const attachments = this.decodeAttachments(payload.attachments);
    if (!content.trim() && !attachments.length) throw new Error('CHAT_MESSAGE_EMPTY');
    const senderName = typeof payload.senderName === 'string'
      ? payload.senderName.slice(0, 120) : sender.slice(-8);
    const platformMessageId = typeof payload.messageId === 'string' && payload.messageId.trim()
      ? payload.messageId.trim().slice(0, 200) : null;
    // 基于稳定号码指纹、对端与平台消息 ID 派生跨重绑不变的去重键，避免重绑更换 channelAccountId 后重复入站。
    const stableSourceId = platformMessageId && mapping.account_fingerprint
      ? 'wa:' + createHash('sha256')
        .update(JSON.stringify([workspaceId, mapping.account_fingerprint, sender, platformMessageId]))
        .digest('base64url')
      : null;
    if (stableSourceId && await this.repository.hasProjectedInboundMessage(workspaceId, stableSourceId)) {
      return;
    }
    const sourceId = stableSourceId ?? idempotencyKey;
    const contacts = await client.searchContacts(context.accountId, context.token, sender);
    let contactId = contacts.find((contact) => contact.identifier === sender)?.id;
    if (!Number.isSafeInteger(contactId) || (contactId as number) <= 0) {
      contactId = await client.createContact(context.accountId, context.token, { name: senderName, identifier: sender });
    }
    const existing = await this.repository.getPersonalConversation(workspaceId, channelAccountId, sender);
    let conversationId = existing ? Number(existing.chatwoot_conversation_id) : 0;
    if (!conversationId) {
      // 上次进程在外部已创建会话但本地响应丢失时，按账号/收件箱/联系人/来源查证并收编。
      conversationId = await client.findConversationForContact(context.accountId, context.token, {
        inboxId, contactId: contactId as number, sourceId: sender,
      }) ?? 0;
      if (!conversationId) {
        conversationId = await client.createConversation(context.accountId, context.token, {
          inboxId, contactId: contactId as number, sourceId: sender,
        });
      }
    }
    // 同一来源事件派生稳定 source_id（同时兼容旧 eventId）；响应丢失或重绑重投时先读回，避免重复创建入站消息。
    const upstreamMessages = await client.conversationMessages(context.accountId, context.token, conversationId);
    const adoptedMessageId = positiveInteger(
      upstreamMessages.find((entry) => entry.source_id === sourceId || entry.source_id === idempotencyKey)?.id,
    );
    const chatwootMessageId = adoptedMessageId ?? await client.createIncomingMessage(
      context.accountId, context.token, conversationId, content, attachments, sourceId,
    );
    const direction = 'incoming' as const;
    const sentAt = toDate(payload.timestamp) ?? new Date();
    const committed = await this.repository.commitInboundConversation({
      workspaceId,
      channelAccountId,
      generation,
      inboxId,
      sender,
      chatwootContactId: contactId as number,
      chatwootConversationId: conversationId,
      chatwootMessageId,
      sentAt,
      stableSourceId,
    });
    if (!committed) throw new Error('STALE_OR_INACTIVE');
    const { conversation, message: messageRow } = committed;
    if (attachments.length) {
      const upstream = await client.conversationMessages(context.accountId, context.token, conversationId);
      const created = upstream.find((entry) => positiveInteger(entry.id) === chatwootMessageId);
      const entries = Array.isArray(created?.attachments) ? created.attachments as unknown[] : [];
      for (const entry of entries) {
        if (!isRecord(entry)) continue;
        const attachmentId = positiveInteger(entry.id);
        if (!attachmentId) continue;
        const url = typeof entry.data_url === 'string' ? entry.data_url
          : typeof entry.url === 'string' ? entry.url : null;
        await this.repository.upsertAttachment({
          workspaceId, messageId: messageRow.id, chatwootAttachmentId: attachmentId,
          mimeType: typeof entry.file_type === 'string' ? entry.file_type : null,
          fileSize: safeInteger(entry.file_size),
          upstreamUrlCiphertext: url
            ? this.crypto.encryptSecret(workspaceId, url, attachmentUrlPurpose).ciphertext : null,
        });
      }
    }
    this.changes.chatConversation(workspaceId, {
      id: conversation.id, status: conversation.status, resourceVersion: Number(conversation.resource_version),
    });
    this.changes.chatMessage(workspaceId, {
      id: messageRow.id, status: direction, resourceVersion: Number(messageRow.resource_version),
    });
  }

  private decodeAttachments(input: unknown): Array<{ filename: string; mimeType: string; bytes: Buffer }> {
    if (input === undefined) return [];
    if (!Array.isArray(input)) throw new Error('CHAT_ATTACHMENTS_INVALID');
    if (input.length > maxAttachmentCount) throw new Error('CHAT_ATTACHMENTS_TOO_MANY');
    let total = 0;
    return input.map((entry) => {
      if (!isRecord(entry)) throw new Error('CHAT_ATTACHMENTS_INVALID');
      const mimeType = typeof entry.mimeType === 'string' ? entry.mimeType : '';
      if (!imageMimeTypes.has(mimeType)) throw new Error('CHAT_ATTACHMENT_TYPE_INVALID');
      const data = typeof entry.dataBase64 === 'string' ? entry.dataBase64 : '';
      const bytes = Buffer.from(data, 'base64');
      if (!bytes.length || bytes.length > maxAttachmentBytes) throw new Error('CHAT_ATTACHMENT_SIZE_INVALID');
      total += bytes.length;
      if (total > maxAttachmentsTotalBytes) throw new Error('CHAT_ATTACHMENTS_TOTAL_INVALID');
      const filename = typeof entry.filename === 'string' && entry.filename
        ? entry.filename.replace(/[^\w.\- ()]/g, '_').slice(0, 120) : 'attachment';
      return { filename, mimeType, bytes };
    });
  }

  private requireChatwoot(): ChatwootClient {
    if (!this.chatwoot) throw new Error('CHATWOOT_NOT_CONFIGURED');
    return this.chatwoot;
  }

  private async workspaceActive(workspaceId: string): Promise<boolean> {
    try {
      return await this.prisma.withWorkspace(workspaceId, async (main) => {
        const workspace = await main.workspace.findUnique({ where: { id: workspaceId }, select: { status: true } });
        return workspace?.status === 'ACTIVE';
      }, { requireTopLevel: true, timeout: 5_000 });
    } catch {
      // Trigger the existing failed-receipt backoff. Only an authoritative
      // inactive workspace may discard a signed callback's encrypted payload.
      throw new ServiceUnavailableException('CHANNEL_MAIN_DATABASE_UNAVAILABLE');
    }
  }

  private verify(secret: string, raw: Buffer, timestampValue: string, signatureValue: string): boolean {
    if (!secret || !timestampValue || !signatureValue) return false;
    if (!/^\d{10,13}$/.test(timestampValue)) return false;
    const seconds = timestampValue.length > 10 ? Math.floor(Number(timestampValue) / 1000) : Number(timestampValue);
    if (!Number.isSafeInteger(seconds) || Math.abs(Date.now() / 1000 - seconds) > signatureWindowSeconds) return false;
    const expected = createHmac('sha256', secret).update(`${timestampValue}.`).update(raw).digest('hex');
    const provided = signatureValue.replace(/^sha256=/, '').toLowerCase();
    return provided.length === expected.length && /^[0-9a-f]+$/.test(provided)
      && timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
  }
}

function header(headers: RawHeaders, name: string): string {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

function sha256(raw: Buffer): string {
  return createHash('sha256').update(raw).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function safeInteger(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function toDate(value: unknown): Date | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function normalizeOutgoingStatus(value: string): string {
  return ['sent', 'delivered', 'read', 'failed'].includes(value) ? value : 'sent';
}

function errorCode(error: unknown): string {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.message)) return error.message;
  return 'CHAT_PROJECTION_FAILED';
}
