import { ChannelDatabase } from '../persistence/channel-database.js';
import { recordWaStop } from './lead-wa-progress-stop.js';
import { createHmac, createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../../shared/prisma.service.js';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { WhatsappContentGuardService } from '../../content-evidence/whatsapp-content-guard.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { PersonalWhatsappRepository } from '../whatsapp/personal-whatsapp.repository.js';
import { PersonalWhatsappService } from '../whatsapp/personal-whatsapp.service.js';
import { ChannelChanges } from '../events/channel-changes.service.js';
import {
  inspectAttachmentBytes,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_CHAT_ATTACHMENTS,
  MAX_CHAT_TOTAL_ATTACHMENT_BYTES,
  mediaCategoryForMimeType,
  sanitizeAttachmentFilename,
  type ChatAttachmentMediaCategory,
} from './chat-attachment-policy.js';
import {
  buildLastMessagePreview,
  buildMissingPlaceholderChatwootText,
  derivePeerIdentity,
  LAST_MESSAGE_PREVIEW_PURPOSE,
  normalizeMissingAttachmentPlaceholders,
  type MissingAttachmentPlaceholder,
} from './chat-peer-identity.js';
import { ChatProvisioningRepository } from './chat-provisioning.repository.js';
import { ChatProvisioningService } from './chat-provisioning.service.js';
import { ChatDeliveryRepository } from './chat-delivery.repository.js';
import { ChatReadRepository, type WhatsappMessageIdentity, type WhatsappProjectionLease } from './chat-read.repository.js';
import { isPublicChatMessage } from './inbox-privacy.js';
import { CHANNEL_CHATWOOT_CLIENT, ChatwootClient } from './chatwoot-client.js';

const webhookSecretPurpose = 'channels:chat:webhook-secret';
const attachmentUrlPurpose = 'channels:chat:attachment-url';
const webhookPayloadPurpose = 'channels:chat:webhook-payload';
const maxChatwootRawBytes = 256 * 1024;
const maxBridgeRawBytes = 32 * 1024 * 1024;
const maxEligibilityRawBytes = 64 * 1024;
const signatureWindowSeconds = 300;
const ECHO_RACE_WINDOW_SECONDS = 90;

export type HookResult = {
  status: 'accepted' | 'projected' | 'ignored' | 'duplicate' | 'failed';
  eventId?: string;
  code?: string;
};

type RawHeaders = Record<string, string | string[] | undefined>;

type DecodedInboundAttachment = {
  filename: string;
  mimeType: string;
  mediaCategory: ChatAttachmentMediaCategory;
  bytes: Buffer;
};

type ProjectionOutcome = {
  status: 'projected' | 'ignored' | 'action_required';
  code?: string;
};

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
    _whatsappAccounts: PersonalWhatsappRepository,
    private readonly whatsappGuard: WhatsappContentGuardService,
    private readonly channelDatabase: ChannelDatabase,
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

  /**
   * P0-01 只读业务会话准入判定（零落盘）：
   * 复用同一原始体 HMAC 验签，只读查询对端是否属于当前账号下已有业务会话，绝不写 webhook_receipts、绝不落密文。
   */
  async checkPersonalWhatsappFromMeEligibility(
    raw: Buffer,
    headers: RawHeaders,
  ): Promise<{ eligible: boolean }> {
    const secret = this.config.personalWhatsapp.hmacSecret;
    if (!secret || raw.length === 0 || raw.length > maxEligibilityRawBytes) {
      throw new UnauthorizedException({ error: { code: 'BRIDGE_SIGNATURE_INVALID', message: '回调签名校验失败' } });
    }
    if (!this.verify(secret, raw, header(headers, 'x-bridge-timestamp'), header(headers, 'x-bridge-signature'))) {
      throw new UnauthorizedException({ error: { code: 'BRIDGE_SIGNATURE_INVALID', message: '回调签名校验失败' } });
    }
    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { eligible: false };
      payload = parsed as Record<string, unknown>;
    } catch {
      return { eligible: false };
    }
    const channelAccountId = typeof payload.channelId === 'string' && payload.channelId
      ? payload.channelId
      : typeof payload.accountId === 'string' ? payload.accountId : '';
    const generation = Number.isSafeInteger(payload.generation) && (payload.generation as number) > 0
      ? payload.generation as number : 0;
    if (!/^[0-9a-f-]{36}$/i.test(channelAccountId) || generation === 0) {
      return { eligible: false };
    }
    let workspaceId = typeof payload.workspaceId === 'string' && /^[0-9a-f-]{36}$/i.test(payload.workspaceId)
      ? payload.workspaceId
      : '';
    if (!workspaceId) {
      workspaceId = (await this.repository.findActiveWhatsappAccountWorkspace(channelAccountId)) ?? '';
    }
    if (!workspaceId) return { eligible: false };
    const binding = await this.provisioning.status(workspaceId);
    if (binding?.status !== 'active' || !binding.personal_whatsapp_enabled) {
      return { eligible: false };
    }
    if (!(await this.repository.isCurrentGeneration(workspaceId, channelAccountId, generation))) {
      return { eligible: false };
    }
    const sender = extractBridgeSender(payload);
    if (!sender || sender.length > 200 || isFilteredJid(sender)) {
      return { eligible: false };
    }
    const senderAlt = typeof payload.senderAlt === 'string' ? payload.senderAlt.trim() : null;
    const peerPhoneJid = typeof payload.peerPhoneJid === 'string' ? payload.peerPhoneJid.trim() : null;
    const peerLid = typeof payload.peerLid === 'string' ? payload.peerLid.trim() : null;
    const identity = derivePeerIdentity(workspaceId, { sender, senderAlt, peerPhoneJid, peerLid });
    const rawSenders = [sender, senderAlt, peerPhoneJid, peerLid].filter((v): v is string => Boolean(v));
    const existingConv = await this.repository.findExistingBusinessConversationByAliases(
      workspaceId,
      channelAccountId,
      identity.aliases,
      rawSenders,
      identity.phoneDigits,
    );
    return { eligible: existingConv !== 'conflict' && Boolean(existingConv?.id) };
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
    const channelAccountId = typeof payload.channelId === 'string' && payload.channelId
      ? payload.channelId
      : typeof payload.accountId === 'string' ? payload.accountId : '';
    const generation = Number.isSafeInteger(payload.generation) && (payload.generation as number) > 0
      ? payload.generation as number : 0;
    if (!/^[0-9a-f-]{36}$/i.test(workspaceId) || !/^[0-9a-f-]{36}$/i.test(channelAccountId) || generation === 0) {
      return { status: 'ignored' };
    }
    const event = typeof payload.event === 'string' ? payload.event : '';
    const originalEventId = typeof payload.eventId === 'string' && payload.eventId
      ? payload.eventId : sha256(raw);
    const eventId = normalizeWhatsappReceiptId(workspaceId, channelAccountId, generation, payload, originalEventId);
    const rejection = await this.personalWhatsappRejection(workspaceId, channelAccountId, generation, payload);
    if (rejection) return { status: 'ignored', code: rejection };

    // P0-01 零落盘私人消息保护：在写入 webhook_receipts 之前，先过滤群消息与业务边界外的 fromMe=true 私人消息，
    // 确保即便旧版 Bridge 推送私人消息，也不会把私人正文或附件密文落入 webhook_receipts。
    if (event === 'message') {
      if (payload.isGroup === true || payload.chatType === 'group') {
        return { status: 'ignored', eventId };
      }
      if (payload.fromMe === true) {
        const sender = extractBridgeSender(payload);
        if (!sender || sender.length > 200 || isFilteredJid(sender)) {
          return { status: 'ignored', code: 'CHAT_SENDER_FILTERED' };
        }
        const senderAlt = typeof payload.senderAlt === 'string' ? payload.senderAlt.trim() : null;
        const peerPhoneJid = typeof payload.peerPhoneJid === 'string' ? payload.peerPhoneJid.trim() : null;
        const peerLid = typeof payload.peerLid === 'string' ? payload.peerLid.trim() : null;
        const identity = derivePeerIdentity(workspaceId, { sender, senderAlt, peerPhoneJid, peerLid });
        const rawSenders = [sender, senderAlt, peerPhoneJid, peerLid].filter((v): v is string => Boolean(v));
        const existingConv = await this.repository.findExistingBusinessConversationByAliases(
          workspaceId,
          channelAccountId,
          identity.aliases,
          rawSenders,
          identity.phoneDigits,
        );
        if (existingConv === 'conflict') {
          return { status: 'ignored', code: 'CHAT_PEER_ALIAS_CONFLICT' };
        }
        if (!existingConv?.id) {
          return { status: 'ignored', code: 'OUTSIDE_BUSINESS_CONVERSATION' };
        }
      }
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
      const outcome = await this.projectPersonalWhatsappMessage(workspaceId, channelAccountId, generation, payload, originalEventId);
      await this.repository.markReceipt(workspaceId, 'personal_whatsapp', eventId, outcome.status, outcome.code, workerId, receipt.attemptCount);
      return outcome.status === 'ignored'
        ? { status: 'ignored', eventId, ...(outcome.code ? { code: outcome.code } : {}) }
        : { status: 'accepted', eventId, ...(outcome.code ? { code: outcome.code } : {}) };
    } catch (error) {
      const code = errorCode(error);
      const status = whatsappReviewRequired(code) ? 'action_required' : 'failed';
      await this.repository.markReceipt(workspaceId, 'personal_whatsapp', eventId, status, code, workerId, receipt.attemptCount);
      if (status === 'action_required' || code === 'ECHO_RECONCILIATION_DEFERRED' || code === 'PROJECTION_IN_FLIGHT') {
        // 回执保留加密载荷并在 5 秒后由 Worker 重放，避免 Bridge 立即告警或重复建消息。
        return { status: 'accepted', eventId, code };
      }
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
          const channelAccountId = typeof payload.channelId === 'string' && payload.channelId
            ? payload.channelId
            : typeof payload.accountId === 'string' ? payload.accountId : '';
          const generation = row.connection_generation === null ? 0 : Number(row.connection_generation);
          const rejection = await this.personalWhatsappRejection(row.workspace_id, channelAccountId, generation, payload);
          if (rejection) {
            const validEnvelope = payload.workspaceId === row.workspace_id && payload.generation === generation;
            const status = validEnvelope && event === 'message' ? 'action_required' : 'ignored';
            await this.repository.markReceipt(row.workspace_id, row.source, row.event_id, status, rejection, workerId, row.attempt_count);
            if (status === 'ignored') result.ignored += 1; else result.failed += 1;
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
            const outcome = await this.projectPersonalWhatsappMessage(
              row.workspace_id, channelAccountId, generation, payload,
              typeof payload.eventId === 'string' ? payload.eventId : row.event_id,
            );
            await this.repository.markReceipt(row.workspace_id, row.source, row.event_id, outcome.status, outcome.code, workerId, row.attempt_count);
            if (outcome.status === 'ignored') result.ignored += 1; else result.processed += 1;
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
        const status = row.source === 'personal_whatsapp' && whatsappReviewRequired(code) ? 'action_required' : 'failed';
        await this.repository.markReceipt(row.workspace_id, row.source, row.event_id, status, code, workerId, row.attempt_count);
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
    const sourceId = typeof message?.source_id === 'string' ? message.source_id.trim() : '';

    // A3 缺件重取上传到 Chatwoot 的辅助消息不单独建本地消息行，避免重复显示。
    if (sourceId.startsWith('wa:media-retry:')) {
      return 'ignored';
    }

    const inboxId = positiveInteger(
      (message?.conversation as Record<string, unknown> | undefined)?.inbox_id ?? conversation?.inbox_id ?? payload.inbox_id,
    );
    const conversationId = positiveInteger(conversation?.id ?? (message?.conversation as Record<string, unknown> | undefined)?.id ?? message?.conversation_id);
    if (!inboxId || !conversationId) return 'ignored';
    const mapping = await this.repository.findInbox(workspaceId, inboxId);
    if (!mapping) return 'ignored';
    const status = typeof conversation?.status === 'string' ? conversation.status : 'open';
    if (message && !isPublicChatMessage(message)) return 'ignored';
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
    let participantId: string | null = null;
    if (direction === 'incoming' && senderId) {
      participantId = await this.repository.upsertParticipant({
        workspaceId, channelAccountId: mapping.channel_account_id, chatwootContactId: senderId,
        fingerprint: null, identifierCipher: null, keyVersion: null,
      });
    }

    const existingMessage = await this.repository.findMessageByChatwootId(workspaceId, messageId);
    const isOtherDevice = direction === 'outgoing'
      && (sourceId.startsWith('wa:device:') || existingMessage?.origin === 'other_device');

    // A2：关联系统发出的 chat_commands（支持 wa:cmd:<commandId> 与 upstream_message_id 两种匹配）。
    let commandMeta: { id: string; actor_id: string; connection_generation: string | null; status: string } | null = null;
    if (direction === 'outgoing' && !isOtherDevice) {
      if (sourceId.startsWith('wa:cmd:')) {
        const candidateId = sourceId.slice('wa:cmd:'.length);
        const byId = await this.deliveries.commandMetaById(workspaceId, candidateId);
        if (byId && byId.conversation_id === projected.id) {
          commandMeta = byId;
        }
      }
      if (!commandMeta) {
        commandMeta = await this.deliveries.commandMetaForUpstreamMessage(workspaceId, messageId);
      }
    }

    // CH-R04 + A3：迟到的上游状态不得覆盖设备终态；重复/无变化回调不推进版本也不发通知。
    const deviceTerminal = new Set([
      'submitted_to_device', 'partially_submitted', 'failed', 'action_required', 'result_unknown',
    ]);
    const nextStatus = direction === 'outgoing'
      ? (isOtherDevice
        ? 'submitted_to_device'
        : existingMessage && deviceTerminal.has(existingMessage.delivery_status)
          ? existingMessage.delivery_status
          : deliveryStatus)
      : deliveryStatus;

    const resolvedOrigin: 'unknown' | 'inbound_peer' | 'saas_web' | 'other_device' =
      direction === 'incoming'
        ? 'inbound_peer'
        : isOtherDevice
          ? 'other_device'
          : commandMeta
            ? 'saas_web'
            : (existingMessage?.origin ?? 'unknown');

    const resolvedAuthorUserId = resolvedOrigin === 'saas_web'
      ? (commandMeta?.actor_id ?? existingMessage?.author_user_id ?? null)
      : null;

    const resolvedCommandId = commandMeta?.id ?? existingMessage?.command_id ?? null;

    const changed = !existingMessage
      || existingMessage.direction !== direction
      || existingMessage.delivery_status !== nextStatus
      || (resolvedOrigin !== 'unknown' && existingMessage.origin !== resolvedOrigin)
      || (resolvedCommandId !== null && existingMessage.command_id !== resolvedCommandId);

    const messageRow = changed
      ? await this.repository.upsertMessage({
        workspaceId,
        conversationId: projected.id,
        chatwootMessageId: messageId,
        direction,
        deliveryStatus: nextStatus,
        sentAt,
        origin: resolvedOrigin,
        authorUserId: resolvedAuthorUserId,
        commandId: resolvedCommandId,
      })
      : existingMessage;

    // 附件回写使用 COALESCE：绝不覆盖入站/重取已落库的真实 detected_mime_type 与 original_filename。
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
      const contentText = typeof message.content === 'string' ? message.content : '';
      const previewInfo = buildLastMessagePreview({
        content: contentText,
        attachments: attachments.map((att) => ({
          mimeType: isRecord(att) && typeof att.content_type === 'string' ? att.content_type : null,
          mediaCategory: isRecord(att) && typeof att.file_type === 'string' ? chatwootFileTypeToCategory(att.file_type) : null,
        })),
      });
      const previewCipher = previewInfo.preview
        ? this.crypto.encryptSecret(workspaceId, previewInfo.preview, LAST_MESSAGE_PREVIEW_PURPOSE).ciphertext
        : null;
      await this.repository.markConversationMessage(workspaceId, projected.id, sentAt, {
        direction,
        origin: resolvedOrigin,
        previewCipher,
        mediaKind: previewInfo.mediaKind,
        primaryParticipantId: participantId,
      });
      this.changes.chatMessage(workspaceId, {
        id: messageRow.id, status: messageRow.delivery_status, resourceVersion: Number(messageRow.resource_version),
      });
    }

    // A2/P1-04 高危回环硬阻断与竞态保护：
    // 1) wa:device: 来源或本地 origin === 'other_device' 绝不再次入队；
    // 2) 若缺失 source_id 且写入 chat_messages 前未命中 commandMeta，写入后立即再查一次 upstream_message_id，
    //    彻底关闭“回调先查空 -> Worker markCommandAccepted 后查消息空 -> 回调落消息直接返回”的双边错失窗口；
    // 3) 若识别到 wa:cmd:<commandId> 但命令尚未 accepted，仍允许先落消息与入队（失败/待确认命令不入队），
    //    并由 claimDelivery 严格要求 command.status = 'accepted' AND upstream_message_id = chatwoot_message_id。
    if (direction === 'outgoing') {
      if (isOtherDevice) {
        return 'projected';
      }
      if (!commandMeta) {
        const lateCommand = await this.deliveries.commandMetaForUpstreamMessage(workspaceId, messageId);
        if (!lateCommand || lateCommand.status === 'failed' || lateCommand.status === 'result_unknown') {
          return 'projected';
        }
        const account = await this.deliveries.channelAccountMeta(workspaceId, mapping.channel_account_id);
        if (account?.provider === 'whatsapp' && account.status === 'connected'
          && await this.deliveries.workspaceChatActive(workspaceId)) {
          const reconciled = await this.deliveries.reconcileEarlyProjectedOutgoingMessage({
            workspaceId,
            conversationId: projected.id,
            channelAccountId: mapping.channel_account_id,
            chatwootMessageId: messageId,
            commandId: lateCommand.id,
            actorId: lateCommand.actor_id,
            commandGeneration: lateCommand.connection_generation,
            activeGeneration: Number(account.generation),
          });
          if (reconciled?.message) {
            this.changes.chatMessage(workspaceId, {
              id: reconciled.message.id,
              status: reconciled.message.delivery_status,
              resourceVersion: Number(reconciled.message.resource_version),
            });
          }
        }
        return 'projected';
      }
      if (commandMeta.status === 'failed' || commandMeta.status === 'result_unknown') {
        return 'projected';
      }
      const account = await this.deliveries.channelAccountMeta(workspaceId, mapping.channel_account_id);
      if (account?.provider === 'whatsapp' && account.status === 'connected'
        && await this.deliveries.workspaceChatActive(workspaceId)) {
        if (commandMeta.connection_generation !== null && commandMeta.connection_generation !== account.generation) {
          return 'projected';
        }
        await this.deliveries.enqueueOutgoingDelivery({
          workspaceId,
          channelAccountId: mapping.channel_account_id,
          conversationId: projected.id,
          messageId: messageRow.id,
          sourceEventId: 'chatwoot:message:' + messageId,
          commandId: commandMeta.id,
          generation: Number(account.generation),
        });
      }
    }
    return 'projected';
  }

  private async personalWhatsappRejection(
    workspaceId: string, channelAccountId: string, generation: number, payload: Record<string, unknown>,
  ): Promise<string | null> {
    if (!/^[0-9a-f-]{36}$/i.test(channelAccountId) || generation <= 0
      || payload.workspaceId !== workspaceId || payload.generation !== generation) return 'STALE_OR_INACTIVE';
    const binding = await this.provisioning.status(workspaceId);
    if (binding?.status !== 'active' || !binding.personal_whatsapp_enabled) return 'PERSONAL_WHATSAPP_NOT_ENABLED';
    if (!(await this.workspaceActive(workspaceId))) return 'WORKSPACE_INACTIVE';
    return await this.repository.isCurrentGeneration(workspaceId, channelAccountId, generation)
      ? null : 'STALE_OR_INACTIVE';
  }

  private async withWhatsappMessageLease(
    workspaceId: string, sourceId: string,
    project: (lease: WhatsappProjectionLease) => Promise<ProjectionOutcome>,
  ): Promise<ProjectionOutcome> {
    const lease = await this.repository.claimWhatsappProjection(workspaceId, 'personal_whatsapp_message', sourceId, randomUUID());
    if (lease === 'projected') return { status: 'projected' };
    if (!lease) throw new Error('PROJECTION_IN_FLIGHT');
    try {
      return await project(lease);
    } finally {
      // A committed projection has already closed its lease transactionally.
      await this.releaseWhatsappProjection(lease);
    }
  }

  private async releaseWhatsappProjection(lease: WhatsappProjectionLease): Promise<void> {
    await this.repository.markReceipt(
      lease.workspaceId, lease.source, lease.eventId, 'failed', undefined, lease.workerId, lease.attemptCount,
    );
  }

  private async resolveWhatsappUpstreamMessage(
    lease: WhatsappProjectionLease,
    conversationId: number,
    direction: 'incoming' | 'outgoing',
    legacySourceIds: readonly string[],
    read: () => ReturnType<ChatwootClient['conversationMessages']>,
    create: () => Promise<number>,
  ): Promise<number> {
    if (lease.conversationId !== null && lease.conversationId !== conversationId) {
      throw new Error('WHATSAPP_UPSTREAM_WRITE_UNCONFIRMED');
    }
    const messages = await read().catch(error => {
      if (lease.writeStarted) throw new Error('WHATSAPP_UPSTREAM_WRITE_UNCONFIRMED');
      throw error;
    });
    const sources = lease.writeStarted ? [lease.eventId] : [lease.eventId, ...legacySourceIds];
    const matches = messages.filter(entry => typeof entry.source_id === 'string' && sources.includes(entry.source_id));
    if (matches.length) {
      const type = direction === 'incoming' ? 0 : 1;
      const [match] = matches;
      const id = positiveInteger(match?.id);
      if (matches.length === 1 && id && (match.message_type === direction || match.message_type === type)) return id;
      throw new Error('WHATSAPP_UPSTREAM_WRITE_UNCONFIRMED');
    }
    if (lease.writeStarted) throw new Error('WHATSAPP_UPSTREAM_WRITE_UNCONFIRMED');
    await this.repository.recordWhatsappWriteIntent([lease], conversationId);
    return create();
  }

  private async verifyLegacyWhatsappProjection(
    identity: WhatsappMessageIdentity,
    sender: string,
    legacySourceIds: readonly string[],
    readMessage: (messageId: number) => ReturnType<ChatwootClient['findMessageById']>,
  ): Promise<boolean> {
    const { workspaceId, channelAccountId, generation, direction } = identity;
    const senderAliases = derivePeerIdentity(workspaceId, { sender }).aliases;
    const proof = await this.repository.findLegacyWhatsappProjection(identity, sender, senderAliases, legacySourceIds);
    if (!proof) return false;

    // v33 receipts had no conversation or upstream message ID. Require the exact
    // projected row's public upstream message to carry that receipt's source.
    const message = await readMessage(proof.messageId).catch(() => null);
    if (!message || positiveInteger(message.id) !== proof.messageId || typeof message.source_id !== 'string'
      || !proof.sourceIds.includes(message.source_id)
      || (message.message_type !== direction && message.message_type !== (direction === 'incoming' ? 0 : 1))) {
      return false;
    }
    return this.repository.isCurrentGeneration(workspaceId, channelAccountId, generation);
  }

  private async projectPersonalWhatsappMessage(
    workspaceId: string,
    channelAccountId: string,
    generation: number,
    payload: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<ProjectionOutcome> {
    const sender = extractBridgeSender(payload);
    if (isFilteredJid(sender)) return { status: 'ignored', code: 'CHAT_SENDER_FILTERED' };
    if (!sender || sender.length > 200) {
      // 无法归属的入站保留渠道诊断码，终态清空载荷。重放同一事件不能补全身份。
      return { status: 'ignored', code: payload.fromMe === true ? 'CHAT_SENDER_FILTERED' : 'CHANNEL_PEER_UNRESOLVED' };
    }

    if (payload.fromMe === true) {
      return this.projectFromMeMessage(workspaceId, channelAccountId, generation, payload, sender, idempotencyKey);
    }
    // Persist explicit channel opt-outs before calling Chatwoot. Replaying this receipt
    // is idempotent, including when the downstream conversation projection failed.
    await recordWaStop(this.channelDatabase, workspaceId, channelAccountId, payload, sender);
    return this.projectInboundMessage(workspaceId, channelAccountId, generation, payload, sender, idempotencyKey);
  }

  /**
   * A2/P1-05 手机端/其他设备发出消息（fromMe=true）处理链：
   * 1) 业务会话边界：先按别名定位当前账号下已有业务会话，未命中直接忽略（不建会话、不存密文）；
   * 2) 回声核销：在 (workspaceId, 投递原账号, generation, conversationId) 范围内核销本系统已投递项并同步报价状态；
   * 3) 按会话隔离的竞态保护：仅当当前目标会话存在近 90 秒内的 submitting 投递时暂缓重放，不阻塞其他客户；
   * 4) 命中已有会话：查重后以 wa:device: 前缀写入 Chatwoot 并落库为 origin='other_device'。
   */
  private async projectFromMeMessage(
    workspaceId: string,
    channelAccountId: string,
    generation: number,
    payload: Record<string, unknown>,
    sender: string,
    idempotencyKey: string,
  ): Promise<ProjectionOutcome> {
    const senderAlt = typeof payload.senderAlt === 'string' ? payload.senderAlt.trim() : null;
    const peerPhoneJid = typeof payload.peerPhoneJid === 'string' ? payload.peerPhoneJid.trim() : null;
    const peerLid = typeof payload.peerLid === 'string' ? payload.peerLid.trim() : null;
    const identity = derivePeerIdentity(workspaceId, { sender, senderAlt, peerPhoneJid, peerLid });
    const rawSenders = [sender, senderAlt, peerPhoneJid, peerLid].filter((v): v is string => Boolean(v));

    // 1. 业务会话边界：只同步当前账号下已有业务会话
    const existingConv = await this.repository.findExistingBusinessConversationByAliases(
      workspaceId,
      channelAccountId,
      identity.aliases,
      rawSenders,
      identity.phoneDigits,
    );
    if (existingConv === 'conflict') throw new Error('CHAT_PEER_ALIAS_CONFLICT');
    if (!existingConv?.id) {
      return { status: 'ignored', code: 'OUTSIDE_BUSINESS_CONVERSATION' };
    }

    const platformMessageId = typeof payload.messageId === 'string' && payload.messageId.trim()
      ? payload.messageId.trim().slice(0, 200)
      : null;
    const echoDeliveryId = typeof payload.echoDeliveryId === 'string' && payload.echoDeliveryId.trim()
      ? payload.echoDeliveryId.trim()
      : null;
    const echoItemIndex = typeof payload.echoItemIndex === 'number' && Number.isSafeInteger(payload.echoItemIndex)
      ? payload.echoItemIndex
      : null;

    const mapping = await this.repository.findAccountInbox(workspaceId, channelAccountId, generation);
    const inboxId = mapping?.chatwoot_inbox_id ? Number(mapping.chatwoot_inbox_id) : 0;
    if (!mapping || !inboxId) throw new Error('CHAT_INBOX_NOT_READY');

    if (payload.echoConflict === true) throw new Error('WHATSAPP_ECHO_IDENTITY_CONFLICT');
    const echoHit = await this.repository.findDeliveryItemForEcho(workspaceId, {
      channelAccountId, generation, conversationId: existingConv.id, platformMessageId, echoDeliveryId, echoItemIndex,
    });
    if (echoHit === 'conflict') throw new Error('WHATSAPP_ECHO_IDENTITY_CONFLICT');
    if (echoHit && platformMessageId) {
      const reconciled = await this.repository.reconcileEchoDeliveryItem(
        workspaceId,
        echoHit.deliveryId,
        echoHit.itemId,
        platformMessageId,
      );
      if (!reconciled) throw new Error('WHATSAPP_ECHO_IDENTITY_CONFLICT');
      this.changes.chatMessage(workspaceId, {
        id: reconciled.messageId,
        status: reconciled.messageStatus,
        resourceVersion: reconciled.messageVersion,
      });
      if (reconciled.commandId) {
        const quoteState = reconciled.deliveryStatus === 'submitted'
          ? 'device_submitted'
          : reconciled.deliveryStatus === 'partially_submitted'
            ? 'partial'
            : null;
        if (quoteState) {
          await this.whatsappGuard.syncQuoteDispatchFromWorker({
            workspaceId,
            channelCommandId: reconciled.commandId,
            dispatchId: reconciled.quoteDispatchId,
            state: quoteState,
            deliveryItems: reconciled.items,
            lastFailureCode: null,
            deviceSubmittedAt: quoteState === 'device_submitted' ? new Date() : null,
          }).catch((err) => this.logger.warn('回声同步报价状态失败 ' + errorCode(err)));
        }
      }
      return { status: 'projected' };
    }

    // 3. 按会话隔离的竞态保护：仅当当前目标会话存在在途 submitting 投递时暂缓，不延迟其他客户会话
    if (await this.repository.hasInFlightSubmittingDelivery(
      workspaceId,
      channelAccountId,
      existingConv.id,
      generation,
      ECHO_RACE_WINDOW_SECONDS,
    )) {
      throw new Error('ECHO_RECONCILIATION_DEFERRED');
    }
    if (echoDeliveryId) throw new Error('WHATSAPP_ECHO_IDENTITY_CONFLICT');

    const content = typeof payload.content === 'string' ? payload.content
      : typeof payload.text === 'string' ? payload.text : '';
    const { attachments, placeholders } = this.inspectInboundMediaPayload(payload.attachments, payload.missingAttachments);
    if (!content.trim() && attachments.length === 0 && placeholders.length === 0) {
      return { status: 'ignored', code: 'CHAT_MESSAGE_EMPTY' };
    }

    const client = this.requireChatwoot();
    const context = await this.chat.accountChatContext(workspaceId);
    const chatwootConversationId = Number(existingConv.chatwoot_conversation_id);
    const chatwootText = content.trim() || (attachments.length > 0 ? '' : buildMissingPlaceholderChatwootText(placeholders));

    const sourceId = whatsappSourceId(workspaceId, channelAccountId, generation, chatwootConversationId,
      'outgoing', platformMessageId ?? idempotencyKey);
    const sourceSentAt = toDate(payload.sentAt ?? payload.timestamp);
    const contentDigest = whatsappContentDigest(content, attachments, placeholders);
    const legacySourceId = whatsappHash('wa:device:', [workspaceId, mapping.account_fingerprint ?? channelAccountId,
      existingConv.id, platformMessageId ?? idempotencyKey]);
    return this.withWhatsappMessageLease(workspaceId, sourceId, async lease => {
      if (platformMessageId) {
        const identity: WhatsappMessageIdentity = {
          workspaceId, channelAccountId, generation, conversationId: existingConv.id!, direction: 'outgoing',
          platformMessageId, accountFingerprint: mapping.account_fingerprint ?? null, sentAt: sourceSentAt, contentDigest,
        };
        const classification = await this.repository.classifyWhatsappMessage(identity);
        if (classification === 'duplicate') return { status: 'projected' };
        if (classification === 'uncertain') {
          if (await this.verifyLegacyWhatsappProjection(identity, sender, [legacySourceId], messageId =>
            client.findMessageById(context.accountId, context.token, chatwootConversationId, messageId))) {
            return { status: 'projected' };
          }
          throw new Error('WHATSAPP_MESSAGE_IDENTITY_UNCERTAIN');
        }
      }
      const legacySource = generation === 1 && existingConv.origin_channel_account_id === channelAccountId
        ? [legacySourceId] : [];
      const chatwootMessageId = await this.resolveWhatsappUpstreamMessage(
        lease, chatwootConversationId, 'outgoing', legacySource,
        () => client.conversationMessages(context.accountId, context.token, chatwootConversationId),
        () => client.createOutgoingMessage(
          context.accountId, context.token, chatwootConversationId, chatwootText, attachments, sourceId,
        ),
      );

      const sentAt = sourceSentAt ?? new Date();
      const previewInfo = buildLastMessagePreview({
        content,
        attachments,
        missingAttachments: placeholders,
      });
      const lastMessagePreviewCipher = previewInfo.preview
        ? this.crypto.encryptSecret(workspaceId, previewInfo.preview, LAST_MESSAGE_PREVIEW_PURPOSE).ciphertext
        : null;

      const committed = await this.repository.commitOtherDeviceOutgoingMessage({
        workspaceId,
        channelAccountId,
        generation,
        inboxId,
        conversationId: existingConv.id,
        chatwootMessageId,
        sentAt,
        stableSourceId: sourceId, sourceSentAt, contentDigest: sourceSentAt ? contentDigest : null,
        platformMessageId,
        accountFingerprint: mapping.account_fingerprint ?? null,
        aliases: identity.aliases,
        mediaPlaceholders: placeholders,
        lastMessagePreviewCipher,
        lastMessageMediaKind: previewInfo.mediaKind,
      });
      if (!committed) throw new Error('WHATSAPP_MESSAGE_IDENTITY_CHANGED');

      if (attachments.length > 0) {
        await this.syncUploadedAttachments(
          workspaceId,
          context,
          chatwootConversationId,
          chatwootMessageId,
          committed.message.id,
          attachments,
          platformMessageId,
        );
      }

      this.changes.chatConversation(workspaceId, {
        id: committed.conversation.id,
        status: committed.conversation.status,
        resourceVersion: Number(committed.conversation.resource_version),
      });
      this.changes.chatMessage(workspaceId, {
        id: committed.message.id,
        status: committed.message.delivery_status,
        resourceVersion: Number(committed.message.resource_version),
      });
      return { status: 'projected' };
    });
  }

  private async projectInboundMessage(
    workspaceId: string,
    channelAccountId: string,
    generation: number,
    payload: Record<string, unknown>,
    sender: string,
    idempotencyKey: string,
  ): Promise<ProjectionOutcome> {
    const client = this.requireChatwoot();
    const mapping = await this.repository.findAccountInbox(workspaceId, channelAccountId, generation);
    const inboxId = mapping?.chatwoot_inbox_id ? Number(mapping.chatwoot_inbox_id) : 0;
    if (!mapping || !inboxId) throw new Error('CHAT_INBOX_NOT_READY');

    const content = typeof payload.content === 'string' ? payload.content
      : typeof payload.text === 'string' ? payload.text : '';
    const { attachments, placeholders } = this.inspectInboundMediaPayload(payload.attachments, payload.missingAttachments);
    if (!content.trim() && attachments.length === 0 && placeholders.length === 0) {
      return { status: 'ignored', code: 'CHAT_MESSAGE_EMPTY' };
    }

    const platformMessageId = typeof payload.messageId === 'string' && payload.messageId.trim()
      ? payload.messageId.trim().slice(0, 200)
      : null;

    const senderAlt = typeof payload.senderAlt === 'string' ? payload.senderAlt.trim() : null;
    const peerPhoneJid = typeof payload.peerPhoneJid === 'string' ? payload.peerPhoneJid.trim() : null;
    const peerLid = typeof payload.peerLid === 'string' ? payload.peerLid.trim() : null;
    const identity = derivePeerIdentity(workspaceId, { sender, senderAlt, peerPhoneJid, peerLid });
    const rawSenders = [sender, senderAlt, peerPhoneJid, peerLid].filter((v): v is string => Boolean(v));

    // 仅 fromMe=false 采集对端自报昵称 pushName
    const pushName = typeof payload.senderName === 'string' && payload.senderName.trim()
      ? payload.senderName.trim().slice(0, 120)
      : null;
    const contactDisplayName = pushName ?? identity.maskedIdentifier ?? identity.stableShortCode;

    const context = await this.chat.accountChatContext(workspaceId);
    const findConversation = () => this.repository.findExistingBusinessConversationByAliases(
      workspaceId, channelAccountId, identity.aliases, rawSenders, identity.phoneDigits, true,
    );
    let aliasMatchedConv = await findConversation();
    if (aliasMatchedConv === 'conflict') throw new Error('CHAT_PEER_ALIAS_CONFLICT');
    const initLeases: WhatsappProjectionLease[] = [];
    try {
      if (!aliasMatchedConv) {
        // Claim each confirmed alias in the same order so overlapping PN/LID deliveries serialize.
        const aliases = identity.aliases.length
          ? identity.aliases.map(alias => [alias.kind, alias.value]) : [['sender', sender]];
        const peerKeys = [...new Set(aliases.map(alias =>
          whatsappHash('wa:peer:', [workspaceId, channelAccountId, generation, alias]),
        ))].sort();
        const workerId = randomUUID();
        for (const peerKey of peerKeys) {
          const lease = await this.repository.claimWhatsappProjection(workspaceId, 'personal_whatsapp_peer_init', peerKey, workerId);
          if (!lease || lease === 'projected') throw new Error('PROJECTION_IN_FLIGHT');
          initLeases.push(lease);
        }
        aliasMatchedConv = await findConversation();
        if (aliasMatchedConv === 'conflict') throw new Error('CHAT_PEER_ALIAS_CONFLICT');
      }

      let conversationId = Number(aliasMatchedConv?.chatwoot_conversation_id ?? 0);
      const sourceSentAt = toDate(payload.sentAt ?? payload.timestamp);
      const contentDigest = whatsappContentDigest(content, attachments, placeholders);
      const accountFingerprint = mapping.account_fingerprint ?? null;
      const legacySourceIds = platformMessageId && accountFingerprint
        ? rawSenders.map(rawSender => whatsappHash('wa:', [workspaceId, accountFingerprint, rawSender, platformMessageId]))
        : [];
      if (platformMessageId && aliasMatchedConv?.id) {
        const projection: WhatsappMessageIdentity = {
          workspaceId, channelAccountId, generation, conversationId: aliasMatchedConv.id, direction: 'incoming',
          platformMessageId, accountFingerprint, sentAt: sourceSentAt, contentDigest,
        };
        const classification = await this.repository.classifyWhatsappMessage(projection);
        if (classification === 'duplicate') return { status: 'projected' };
        if (classification === 'uncertain') {
          if (await this.verifyLegacyWhatsappProjection(projection, sender, legacySourceIds, messageId =>
            client.findMessageById(context.accountId, context.token, conversationId, messageId))) {
            return { status: 'projected' };
          }
          throw new Error('WHATSAPP_MESSAGE_IDENTITY_UNCERTAIN');
        }
      }

      const knownContactId = positiveInteger(aliasMatchedConv?.legacy_contact_id) ?? 0;
      let contactId = knownContactId || (aliasMatchedConv?.id
        ? await this.repository.findWhatsappConversationContact(workspaceId, channelAccountId, aliasMatchedConv.id) : 0);
      const priorInit = initLeases.some(lease => lease.writeStarted);
      const verifyInit = async <T>(read: Promise<T>): Promise<T> => read.catch(error => {
        if (priorInit) throw new Error('WHATSAPP_UPSTREAM_WRITE_UNCONFIRMED');
        throw error;
      });
      if (!contactId) {
        const candidates = [...new Set([identity.pnJid, identity.lidJid, ...rawSenders].filter((v): v is string => Boolean(v)))];
        const contacts = new Map<number, string>();
        for (const candidate of candidates) {
          const hits = await verifyInit(client.searchContacts(context.accountId, context.token, candidate));
          for (const contact of hits) {
            const id = positiveInteger(contact.id);
            if (contact.identifier === candidate && id) contacts.set(id, candidate);
          }
        }
        if (contacts.size > 1) throw new Error('CHAT_PEER_ALIAS_CONFLICT');
        const knownContact = contacts.entries().next().value;
        if (knownContact) {
          const [knownId, identifier] = knownContact;
          contactId = knownId;
          if (!conversationId) {
            conversationId = await verifyInit(client.findConversationForContact(context.accountId, context.token, {
              inboxId, contactId, sourceId: identifier,
            })) ?? 0;
          }
        } else {
          if (priorInit || conversationId) throw new Error('WHATSAPP_UPSTREAM_WRITE_UNCONFIRMED');
          await this.repository.recordWhatsappWriteIntent(initLeases, null);
          contactId = await client.createContact(context.accountId, context.token, {
            name: contactDisplayName,
            identifier: identity.pnJid ?? identity.lidJid ?? sender,
          });
        }
      }
      const priorConversations = initLeases.flatMap(lease => lease.conversationId === null ? [] : [lease.conversationId]);
      if (priorConversations.some(id => id !== conversationId)) throw new Error('WHATSAPP_UPSTREAM_WRITE_UNCONFIRMED');
      if (!conversationId) {
        if (priorInit || initLeases.length === 0) throw new Error('WHATSAPP_UPSTREAM_WRITE_UNCONFIRMED');
        await this.repository.recordWhatsappWriteIntent(initLeases, null);
        conversationId = await client.createConversation(context.accountId, context.token, {
          inboxId, contactId, sourceId: identity.pnJid ?? identity.lidJid ?? sender,
        });
        await this.repository.recordWhatsappWriteIntent(initLeases, conversationId);
      }
      const originalConversation = aliasMatchedConv;
      const sourceId = whatsappSourceId(workspaceId, channelAccountId, generation, conversationId,
        'incoming', platformMessageId ?? idempotencyKey);
      return await this.withWhatsappMessageLease(workspaceId, sourceId, async lease => {
        const chatwootText = content.trim() || (attachments.length > 0 ? '' : buildMissingPlaceholderChatwootText(placeholders));
        const legacySources = generation === 1 && originalConversation?.id
          && originalConversation.origin_channel_account_id === channelAccountId ? [...legacySourceIds] : [];
        if (platformMessageId && idempotencyKey === `wa:${channelAccountId}:${generation}:in:${platformMessageId}`) {
          legacySources.push(idempotencyKey);
        }
        const chatwootMessageId = await this.resolveWhatsappUpstreamMessage(
          lease, conversationId, 'incoming', legacySources,
          () => client.conversationMessages(context.accountId, context.token, conversationId),
          () => client.createIncomingMessage(context.accountId, context.token, conversationId, chatwootText, attachments, sourceId),
        );

        const sentAt = sourceSentAt ?? new Date();
        const previewInfo = buildLastMessagePreview({
          content,
          attachments,
          missingAttachments: placeholders,
        });
        const lastMessagePreviewCipher = previewInfo.preview
          ? this.crypto.encryptSecret(workspaceId, previewInfo.preview, LAST_MESSAGE_PREVIEW_PURPOSE).ciphertext
          : null;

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
          stableSourceId: sourceId, sourceSentAt, contentDigest: sourceSentAt ? contentDigest : null,
          pushName,
          maskedIdentifier: identity.maskedIdentifier,
          stableShortCode: identity.stableShortCode,
          phoneFingerprint: identity.phoneFingerprint,
          lidIdentifier: identity.lidJid,
          aliases: identity.aliases,
          platformMessageId,
          accountFingerprint: mapping.account_fingerprint ?? null,
          mediaPlaceholders: placeholders,
          retrySenderFp: placeholders.some(p => p.retryable) && payload.fromMe === false
            && payload.sender === sender && platformMessageId && platformMessageId === payload.messageId
            ? createHash('sha256').update(JSON.stringify([
              workspaceId, channelAccountId, generation, sender, platformMessageId,
            ])).digest('hex')
            : null,
          lastMessagePreviewCipher,
          lastMessageMediaKind: previewInfo.mediaKind,
        });
        if (!committed) throw new Error('WHATSAPP_MESSAGE_IDENTITY_CHANGED');
        const { conversation, message: messageRow } = committed;

        if (attachments.length > 0) {
          await this.syncUploadedAttachments(
            workspaceId,
            context,
            conversationId,
            chatwootMessageId,
            messageRow.id,
            attachments,
            platformMessageId,
          );
        }

        this.changes.chatConversation(workspaceId, {
          id: conversation.id, status: conversation.status, resourceVersion: Number(conversation.resource_version),
        });
        this.changes.chatMessage(workspaceId, {
          id: messageRow.id, status: 'incoming', resourceVersion: Number(messageRow.resource_version),
        });
        return { status: 'projected' };
      });
    } finally {
      for (const lease of initLeases) await this.releaseWhatsappProjection(lease);
    }
  }

  private async syncUploadedAttachments(
    workspaceId: string,
    context: { accountId: number; token: string },
    chatwootConversationId: number,
    chatwootMessageId: number,
    localMessageId: string,
    decodedAttachments: ReadonlyArray<DecodedInboundAttachment>,
    platformMessageId: string | null,
  ): Promise<void> {
    const client = this.requireChatwoot();
    const upstream = await client.conversationMessages(context.accountId, context.token, chatwootConversationId);
    const created = upstream.find((entry) => positiveInteger(entry.id) === chatwootMessageId);
    const entries = Array.isArray(created?.attachments) ? created.attachments as unknown[] : [];
    let decodedIndex = 0;
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      const attachmentId = positiveInteger(entry.id);
      if (!attachmentId) continue;
      const matched = decodedAttachments[decodedIndex];
      decodedIndex += 1;
      const url = typeof entry.data_url === 'string' ? entry.data_url
        : typeof entry.url === 'string' ? entry.url : null;
      await this.repository.upsertAttachment({
        workspaceId,
        messageId: localMessageId,
        chatwootAttachmentId: attachmentId,
        mimeType: matched?.mimeType ?? (typeof entry.file_type === 'string' ? entry.file_type : null),
        fileSize: matched ? matched.bytes.length : safeInteger(entry.file_size),
        upstreamUrlCiphertext: url
          ? this.crypto.encryptSecret(workspaceId, url, attachmentUrlPurpose).ciphertext : null,
        originalFilename: matched?.filename ?? null,
        detectedMimeType: matched?.mimeType ?? null,
        mediaCategory: matched?.mediaCategory ?? null,
        availabilityStatus: 'available',
        failureCode: null,
        retryable: false,
        platformMessageId,
      });
    }
  }

  /**
   * A3 入站附件全量校验与容错降级：
   * - 使用 chat-attachment-policy.ts 的 inspectAttachmentBytes 校验真实魔数与安全原名；
   * - 单件超限、格式不支持、魔数不符或解码失败绝不拒收整条消息，统一降级为 missingAttachments 占位落库。
   */
  private inspectInboundMediaPayload(
    attachmentsInput: unknown,
    missingInput: unknown,
  ): { attachments: DecodedInboundAttachment[]; placeholders: MissingAttachmentPlaceholder[] } {
    const placeholders = normalizeMissingAttachmentPlaceholders(missingInput);
    const attachments: DecodedInboundAttachment[] = [];
    if (!Array.isArray(attachmentsInput)) {
      return { attachments, placeholders };
    }

    let totalBytes = 0;
    for (const entry of attachmentsInput) {
      if (!isRecord(entry)) {
        placeholders.push({
          kind: 'unknown',
          declaredMimeType: null,
          filename: null,
          byteLength: null,
          reason: 'MEDIA_DOWNLOAD_FAILED',
          retryable: false,
        });
        continue;
      }
      const declaredMime = typeof entry.mimeType === 'string'
        ? entry.mimeType
        : typeof entry.declaredMimeType === 'string' ? entry.declaredMimeType : null;
      const rawFilename = typeof entry.filename === 'string' ? entry.filename : null;
      const declaredKind = declaredMime ? mediaCategoryForMimeType(declaredMime) : 'unknown';

      if (attachments.length >= MAX_CHAT_ATTACHMENTS) {
        placeholders.push({
          kind: declaredKind,
          declaredMimeType: declaredMime,
          filename: rawFilename ? sanitizeAttachmentFilename(rawFilename, declaredMime ?? '') : null,
          byteLength: typeof entry.byteLength === 'number' ? entry.byteLength : null,
          reason: 'MEDIA_TOO_LARGE',
          retryable: false,
        });
        continue;
      }

      const base64 = typeof entry.contentBase64 === 'string'
        ? entry.contentBase64
        : typeof entry.dataBase64 === 'string' ? entry.dataBase64 : '';
      if (!base64) {
        placeholders.push({
          kind: declaredKind,
          declaredMimeType: declaredMime,
          filename: rawFilename ? sanitizeAttachmentFilename(rawFilename, declaredMime ?? '') : null,
          byteLength: typeof entry.byteLength === 'number' ? entry.byteLength : null,
          reason: 'MEDIA_DOWNLOAD_FAILED',
          retryable: false,
        });
        continue;
      }

      const bytes = Buffer.from(base64, 'base64');
      if (bytes.length > MAX_CHAT_ATTACHMENT_BYTES || totalBytes + bytes.length > MAX_CHAT_TOTAL_ATTACHMENT_BYTES) {
        placeholders.push({
          kind: declaredKind,
          declaredMimeType: declaredMime,
          filename: rawFilename ? sanitizeAttachmentFilename(rawFilename, declaredMime ?? '') : null,
          byteLength: bytes.length,
          reason: 'MEDIA_TOO_LARGE',
          retryable: false,
        });
        continue;
      }

      const inspected = inspectAttachmentBytes(bytes, declaredMime, rawFilename);
      if (!inspected.ok) {
        const mappedReason =
          inspected.reason === 'FILE_TOO_LARGE' ? 'MEDIA_TOO_LARGE'
            : inspected.reason === 'CONTENT_TYPE_MISMATCH' ? 'MEDIA_CONTENT_MISMATCH'
              : inspected.reason === 'EMPTY_FILE' ? 'MEDIA_DOWNLOAD_FAILED'
                : 'MEDIA_TYPE_UNSUPPORTED';
        placeholders.push({
          kind: inspected.mediaCategory ?? declaredKind,
          declaredMimeType: declaredMime,
          filename: inspected.filename || null,
          byteLength: bytes.length,
          reason: mappedReason,
          retryable: false,
        });
        continue;
      }

      totalBytes += bytes.length;
      attachments.push({
        filename: inspected.filename,
        mimeType: inspected.mimeType,
        mediaCategory: inspected.mediaCategory,
        bytes,
      });
    }

    return { attachments, placeholders };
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

function whatsappReviewRequired(code: string): boolean {
  return code === 'WHATSAPP_ECHO_IDENTITY_CONFLICT' || code === 'WHATSAPP_MESSAGE_IDENTITY_UNCERTAIN'
    || code === 'WHATSAPP_UPSTREAM_WRITE_UNCONFIRMED' || code === 'WHATSAPP_MESSAGE_IDENTITY_CHANGED';
}

function whatsappHash(prefix: string, parts: unknown[]): string {
  return prefix + createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}

function whatsappSourceId(
  workspaceId: string, accountId: string, generation: number, conversationId: number,
  direction: 'incoming' | 'outgoing', messageId: string,
): string {
  return whatsappHash(direction === 'incoming' ? 'wa:in:' : 'wa:device:',
    [workspaceId, accountId, generation, conversationId, direction, messageId]);
}

function whatsappContentDigest(
  content: string, attachments: DecodedInboundAttachment[], placeholders: MissingAttachmentPlaceholder[],
): string {
  return createHash('sha256').update(JSON.stringify([
    content.trim(),
    attachments.map(attachment => sha256(attachment.bytes)),
    placeholders.map(placeholder => [placeholder.kind, placeholder.filename, placeholder.declaredMimeType, placeholder.byteLength]),
  ])).digest('hex');
}

function normalizeWhatsappReceiptId(
  workspaceId: string, accountId: string, generation: number, payload: Record<string, unknown>, eventId: string,
): string {
  const messageId = typeof payload.messageId === 'string' ? payload.messageId : '';
  const direction = payload.fromMe === true ? 'out' : 'in';
  if (payload.event !== 'message' || !messageId || eventId !== `wa:${accountId}:${generation}:${direction}:${messageId}`) {
    return eventId;
  }
  const sender = extractBridgeSender(payload);
  const identity = derivePeerIdentity(workspaceId, {
    sender,
    senderAlt: typeof payload.senderAlt === 'string' ? payload.senderAlt : null,
    peerPhoneJid: typeof payload.peerPhoneJid === 'string' ? payload.peerPhoneJid : null,
    peerLid: typeof payload.peerLid === 'string' ? payload.peerLid : null,
  });
  const peer = identity.pnJid ?? identity.lidJid ?? sender.trim().toLowerCase();
  const peerHash = createHash('sha256').update(JSON.stringify([workspaceId, peer])).digest('hex');
  return `wa:v2:${accountId}:${generation}:${direction}:${peerHash}:${messageId}`;
}

function extractBridgeSender(payload: Record<string, unknown>): string {
  return typeof payload.sender === 'string' ? payload.sender.trim()
    : typeof payload.from === 'string' ? payload.from.trim()
      : typeof payload.senderIdentifier === 'string' ? payload.senderIdentifier.trim() : '';
}

function isFilteredJid(jid: string): boolean {
  return jid === 'status@broadcast' || /@(?:broadcast|newsletter|g\.us)$/i.test(jid);
}

function chatwootFileTypeToCategory(fileType: string): ChatAttachmentMediaCategory | null {
  switch (fileType) {
    case 'image':
      return 'image';
    case 'audio':
      return 'audio';
    case 'video':
      return 'video';
    case 'file':
      return 'document';
    default:
      return null;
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
