import { commitmentVersion } from './commitment-source.js';
import { collectPages, textVersion } from './chat-communication-source.js';
import { createHash } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { normalizePhoneDigits } from '@gain-saas/shared';
import { z } from 'zod';
import { computeRecipientBindingHash } from '../../content-evidence/whatsapp-content-guard.js';
import { resolveMemberLeadAssignment } from '../../followup/member-lead-access.js';
import { conflict, forbidden, invalid, missing, uuid } from '../../purchases/purchase-command.js';
import {
  canAccessPurchaseProject,
  canAccessPurchaseSource,
  PROJECT_OWNER_SELECT,
  SOURCE_ACCESS_INCLUDE,
  visiblePurchaseProjectWhere,
} from '../../purchases/purchase-sources.js';
import { PurchaseService } from '../../purchases/purchase.service.js';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { PrismaService } from '../../shared/prisma.service.js';
import type { TenantRequestContext } from '../../tenant/tenant.guard.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { ChannelChanges } from '../events/channel-changes.service.js';
import {
  CHANNEL_WHATSAPP_BRIDGE_CLIENT,
  PersonalWhatsappBridgeClient,
} from '../whatsapp/personal-whatsapp-bridge.client.js';
import { PersonalWhatsappRepository } from '../whatsapp/personal-whatsapp.repository.js';
import {
  buildContentDisposition,
  inspectAttachmentBytes,
  normalizeChatAttachmentMimeType,
  sanitizeAttachmentFilename,
} from './chat-attachment-policy.js';
import {
  canonicalPeerKeyFor,
  derivePeerIdentity,
  LAST_MESSAGE_PREVIEW_PURPOSE,
  MANUAL_NOTE_SUMMARY_PURPOSE,
  maskMemberDisplayName,
  normalizeMissingAttachmentPlaceholders,
  resolveAttachmentMimeAndCategory,
} from './chat-peer-identity.js';
import { ChatProvisioningService } from './chat-provisioning.service.js';
import {
  ChatReadRepository,
  extractWhatsappInboundPhoneDigits,
  type ChatAttachmentRow,
  type ChatConversationRow,
  type ChatDeliveryItemRow,
  type ChatManualNoteRow,
  type ChatMessageRow,
} from './chat-read.repository.js';
import { CHANNEL_CHATWOOT_CLIENT, ChatwootClient } from './chatwoot-client.js';
import { ContactAvatarsService, type ContactAvatarView } from '../../tenant/contact-avatars.service.js';

const attachmentUrlPurpose = 'channels:chat:attachment-url';
const defaultLimit = 20;
const maxLimit = 100;
const maxAttachmentBytes = 20 * 1024 * 1024;
const MAX_LAZY_CONTACT_HYDRATIONS_PER_PAGE = 3;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

const markReadSchema = z.strictObject({
  messageId: uuid.optional(),
  readAt: z.iso.datetime({ offset: true }).optional(),
});

const createManualNoteSchema = z.strictObject({
  occurredAt: z.iso.datetime({ offset: true }),
  summary: z.string().trim().min(1).max(2000).refine((s) => !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(s)),
});

const assignPurchaseSchema = z.strictObject({
  commandId: uuid,
  messageIds: z.array(uuid).max(50).default([]),
  existingSourceIds: z.array(uuid).max(50).optional(),
  target: z.discriminatedUnion('mode', [
    z.strictObject({
      mode: z.literal('existing'),
      projectId: uuid,
      expectedVersion: z.number().int().positive().optional(),
    }),
    z.strictObject({
      mode: z.literal('new'),
      title: z.string().trim().min(1).max(120),
      products: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
      participants: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
      nextStep: z.string().trim().max(500).optional(),
      buyerId: uuid.optional(),
      buyerName: z.string().trim().max(120).optional(),
    }),
  ]),
});

export type ChatAttachmentStream = {
  body: Buffer;
  contentType: string;
  filename: string;
  contentDisposition: string;
  contentLength: number;
};

export type ChatConversationView = {
  id: string;
  qualifiedLeadId?: string | null;
  channelAccountId: string;
  originChannelAccountId: string | null;
  verifiedAccountIds: string[];
  channelDisplayName: string;
  channelExternalIdentifier: string | null;
  connectionStatus: string;
  peer: {
    title: string;
    titleSource: 'confirmed_buyer' | 'manual_buyer' | 'push_name_unverified' | 'masked_identifier' | 'short_code';
    unverified: boolean;
    companyName: string | null;
    pushName: string | null;
    maskedIdentifier: string | null;
    stableShortCode: string;
    recipientBindingHash: string;
    contactAvatar?: ContactAvatarView | null;
  };
  lastMessage: {
    direction: 'incoming' | 'outgoing' | null;
    origin: 'unknown' | 'inbound_peer' | 'saas_web' | 'other_device' | 'manual_phone_note' | null;
    preview: string | null;
    mediaKind: string | null;
    at: string | null;
  };
  unreadCount: number;
  awaitingSince: string | null;
  hasDeliveryIssue: boolean;
  relatedProjects: Array<{ id: string; title: string; state: string; buyerName: string | null }>;
  status: string;
  lastMessageAt: string | null;
  updatedAt: string;
  version: number;
  resourceVersion: number;
};

@Injectable()
export class ChatQueryService {
  private readonly logger = new Logger(ChatQueryService.name);
  private readonly allowedOrigins: Set<string>;
  private readonly chatwootBaseOrigin: string | null;
  private readonly chatwootFrontendOrigin: string | null;

  constructor(
    private readonly repository: ChatReadRepository,
    private readonly chat: ChatProvisioningService,
    private readonly crypto: PiiCryptoService,
    private readonly prisma: PrismaService,
    private readonly whatsappAccounts: PersonalWhatsappRepository,
    private readonly purchases: PurchaseService,
    private readonly changes: ChannelChanges,
    @Inject(CHANNEL_CHATWOOT_CLIENT) private readonly chatwoot: ChatwootClient | null,
    @Inject(CHANNEL_WHATSAPP_BRIDGE_CLIENT) private readonly bridge: PersonalWhatsappBridgeClient | null,
    @Inject(CHANNEL_CONFIG) config: ChannelConfig,
    @Optional() private readonly contactAvatars?: ContactAvatarsService,
  ) {
    this.allowedOrigins = new Set();
    this.chatwootBaseOrigin = config.chatwoot.baseUrl ? new URL(config.chatwoot.baseUrl).origin : null;
    this.chatwootFrontendOrigin = config.chatwoot.frontendUrl ? new URL(config.chatwoot.frontendUrl).origin : null;
    for (const value of [config.chatwoot.baseUrl, config.chatwoot.frontendUrl]) {
      if (!value) continue;
      try {
        this.allowedOrigins.add(new URL(value).origin);
      } catch { /* ignore invalid */ }
    }
  }

  async listConversations(
    tenant: TenantRequestContext,
    query: { limit?: unknown; before?: unknown; q?: unknown; filter?: unknown },
  ) {
    const limit = clampLimit(query.limit);
    const before = parseConversationCursor(query.before);
    const filter = parseFilter(query.filter);
    const search = typeof query.q === 'string' ? query.q.trim().slice(0, 120) : '';

    // 搜索时先对少量尚未惰性派生短号/脱敏号的存量会话做纯本地回填（不调 Chatwoot），保证短号/脱敏号可搜。
    let matchedConversationIds: string[] = [];
    if (search) {
      await this.backfillUnhydratedShortCodes(tenant.workspaceId);
      matchedConversationIds = await this.findPermittedConversationIdsForSearch(tenant, search);
    }

    const rows = await this.repository.listConversations(tenant.workspaceId, limit + 1, before, {
      userId: tenant.userId,
      filter,
      search: search || null,
      matchedConversationIds,
    });
    const page = rows.slice(0, limit);
    const items = await this.buildConversationViews(tenant, page);
    const nextBefore = rows.length > limit ? encodeConversationCursor(page[page.length - 1] ?? null) : null;
    return {
      items,
      conversations: items,
      nextBefore,
      nextCursor: nextBefore,
    };
  }

  async getConversation(tenant: TenantRequestContext, conversationId: string): Promise<ChatConversationView> {
    if (!UUID_RE.test(conversationId)) {
      throw new NotFoundException({ error: { code: 'CHAT_CONVERSATION_NOT_FOUND', message: '会话不存在' } });
    }
    const row = await this.repository.getConversation(tenant.workspaceId, conversationId, tenant.userId);
    if (!row) {
      throw new NotFoundException({ error: { code: 'CHAT_CONVERSATION_NOT_FOUND', message: '会话不存在' } });
    }
    const [view] = await this.buildConversationViews(tenant, [row]);
    return view!;
  }

  async markRead(tenant: TenantRequestContext, conversationId: string, rawBody: unknown) {
    if (!UUID_RE.test(conversationId)) {
      throw new NotFoundException({ error: { code: 'CHAT_CONVERSATION_NOT_FOUND', message: '会话不存在' } });
    }
    const parsed = markReadSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({ error: { code: 'CHAT_READ_INPUT_INVALID', message: '已读参数格式无效' } });
    }
    const readAt = parsed.data.readAt ? new Date(parsed.data.readAt) : undefined;
    if (readAt && Number.isNaN(readAt.getTime())) {
      throw new BadRequestException({ error: { code: 'CHAT_READ_INPUT_INVALID', message: '已读时间格式无效' } });
    }
    const updated = await this.repository.markConversationRead(tenant.workspaceId, conversationId, tenant.userId, {
      messageId: parsed.data.messageId,
      readAt,
    });
    if (!updated) {
      throw new NotFoundException({ error: { code: 'CHAT_CONVERSATION_NOT_FOUND', message: '会话不存在' } });
    }
    return {
      conversationId: updated.conversationId,
      lastReadMessageAt: updated.lastReadMessageAt.toISOString(),
    };
  }

  /** S-114/P1-07：查询当前工作空间内是否存在与目标号码严格一致的已核实来询 WhatsApp 原会话（按成员线索权限隔离）。 */
  async findVerifiedInboundWhatsapp(
    tenant: TenantRequestContext,
    query: { leadId?: string; phone?: string },
  ): Promise<{
    verified: boolean;
    phoneMatched: boolean;
    conversationId: string | null;
    inboundPhoneDigits: string | null;
    inboundPhoneMasked: string | null;
    lastInboundAt: string | null;
    mismatchReason: 'PHONE_MISMATCH' | 'NO_INBOUND_PHONE' | null;
  }> {
    const empty = {
      verified: false,
      phoneMatched: false,
      conversationId: null,
      inboundPhoneDigits: null,
      inboundPhoneMasked: null,
      lastInboundAt: null,
      mismatchReason: null as 'PHONE_MISMATCH' | 'NO_INBOUND_PHONE' | null,
    };
    const leadId = typeof query.leadId === 'string' && query.leadId.trim().length > 0 && query.leadId.trim().length <= 128
      ? query.leadId.trim()
      : null;
    const phoneDigits = normalizePhoneDigits(query.phone);
    if (!leadId && !phoneDigits) {
      return empty;
    }

    let caller: { membershipId: string; isAdmin: boolean } | null = null;
    try {
      caller = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
        const membership = await tx.membership.findFirst({
          where: { workspaceId: tenant.workspaceId, userId: tenant.userId, status: 'active', user: { status: 'active' } },
          select: { id: true, role: true },
        });
        if (!membership) return null;
        if (leadId && membership.role !== 'admin') {
          const access = await resolveMemberLeadAssignment(tx, tenant.workspaceId, tenant.userId, { leadId });
          if (!access.canAccessLead) return null;
        }
        return { membershipId: membership.id, isAdmin: membership.role === 'admin' };
      });
    } catch {
      return empty;
    }
    if (!caller) {
      return empty;
    }

    try {
      const candidates = await this.repository.listVerifiedInboundWhatsappCandidates(
        tenant.workspaceId,
        { leadId, phoneDigits },
      );
      if (candidates.length === 0) return empty;

      // P1-07：对实际匹配到的候选会话逐一核验成员可见性与目标线索一致性，无法确认归属或越权时统一返回空结果。
      const authorizedMatch = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
        for (const candidate of candidates) {
          const linkedProjects = await tx.purchaseProject.findMany({
            where: {
              workspaceId: tenant.workspaceId,
              links: {
                some: {
                  workspaceId: tenant.workspaceId,
                  active: true,
                  source: { origin: 'chat', threadId: candidate.conversationId },
                },
              },
            },
            select: {
              id: true,
              ...PROJECT_OWNER_SELECT,
              buyer: { select: { canonicalId: true } },
              links: {
                where: { active: true },
                select: {
                  source: {
                    select: {
                      delivery: { select: { leadId: true } },
                    },
                  },
                },
              },
            },
          });

          const associatedLeadIds = new Set<string>(
            candidate.linkedLeadIds.map((id) => id.trim().toLowerCase()).filter(Boolean),
          );
          const buyerCompanyIds = new Set<string>();
          for (const project of linkedProjects) {
            if (project.buyer?.canonicalId) {
              buyerCompanyIds.add(project.buyer.canonicalId);
            }
            for (const link of project.links) {
              const deliveryLeadId = link.source?.delivery?.leadId?.trim();
              if (deliveryLeadId) {
                associatedLeadIds.add(deliveryLeadId.toLowerCase());
              }
            }
          }

          if (leadId) {
            const targetLeadLower = leadId.toLowerCase();
            if (associatedLeadIds.size > 0 && !associatedLeadIds.has(targetLeadLower)) {
              // 候选会话明确归属其他线索，绝不跨线索误匹配
              continue;
            }
            if (!caller!.isAdmin && !associatedLeadIds.has(targetLeadLower)) {
              // 受限成员携带 leadId 时，号码匹配分支必须证明返回会话与该线索关联
              continue;
            }
          }

          if (!caller!.isAdmin) {
            const hasOwnedOrLinkedScope = associatedLeadIds.size > 0 || linkedProjects.length > 0;
            if (!hasOwnedOrLinkedScope) {
              // 受限成员纯号码查询对无关联线索/项目的会话无法确认授权范围，保守返回空
              continue;
            }
            if (linkedProjects.some((p) => !canAccessPurchaseProject({ id: caller!.membershipId, admin: caller!.isAdmin }, p))) {
              continue;
            }
            let allTargetsAccessible = true;
            for (const assocLeadId of associatedLeadIds) {
              const access = await resolveMemberLeadAssignment(tx, tenant.workspaceId, tenant.userId, {
                leadId: assocLeadId,
              });
              if (!access.canAccessLead) {
                allTargetsAccessible = false;
                break;
              }
            }
            if (!allTargetsAccessible) continue;
            for (const buyerId of buyerCompanyIds) {
              const access = await resolveMemberLeadAssignment(tx, tenant.workspaceId, tenant.userId, {
                buyerCompanyId: buyerId,
              });
              if (!access.canAccessLead) {
                allTargetsAccessible = false;
                break;
              }
            }
            if (!allTargetsAccessible) continue;
          }

          return candidate;
        }
        return null;
      });

      if (!authorizedMatch) return empty;
      const masked = maskPhoneDigits(authorizedMatch.inboundPhoneDigits);
      if (authorizedMatch.matchedByPhone && phoneDigits && authorizedMatch.inboundPhoneDigits === phoneDigits) {
        return {
          verified: true,
          phoneMatched: true,
          conversationId: authorizedMatch.conversationId,
          inboundPhoneDigits: authorizedMatch.inboundPhoneDigits,
          inboundPhoneMasked: masked,
          lastInboundAt: authorizedMatch.lastInboundAt.toISOString(),
          mismatchReason: null,
        };
      }
      return {
        verified: false,
        phoneMatched: false,
        conversationId: authorizedMatch.conversationId,
        inboundPhoneDigits: null,
        inboundPhoneMasked: masked,
        lastInboundAt: authorizedMatch.lastInboundAt.toISOString(),
        mismatchReason: authorizedMatch.inboundPhoneDigits ? 'PHONE_MISMATCH' : 'NO_INBOUND_PHONE',
      };
    } catch {
      return empty;
    }
  }

  async listMessages(
    tenant: TenantRequestContext,
    conversationId: string,
    query: { limit?: unknown; before?: unknown },
  ) {
    if (!UUID_RE.test(conversationId)) {
      throw new NotFoundException({ error: { code: 'CHAT_CONVERSATION_NOT_FOUND', message: '会话不存在' } });
    }
    const conversation = await this.repository.getConversation(tenant.workspaceId, conversationId, tenant.userId);
    if (!conversation) {
      throw new NotFoundException({ error: { code: 'CHAT_CONVERSATION_NOT_FOUND', message: '会话不存在' } });
    }
    const limit = clampLimit(query.limit);
    const before = parseMessageCursor(query.before);
    const rows = await this.repository.listMessages(tenant.workspaceId, conversationId, limit + 1, before);
    const page = rows.slice(0, limit);
    const messageIds = page.map((m) => m.id);

    const [attachments, deliveryItems, manualNotes, upstreamMessages, [conversationView]] = await Promise.all([
      this.repository.listAttachments(tenant.workspaceId, messageIds),
      this.repository.listDeliveryItemsForMessages(tenant.workspaceId, messageIds),
      this.repository.listManualNotes(tenant.workspaceId, conversationId, tenant.userId),
      this.fetchUpstreamMessagesForPage(tenant.workspaceId, conversation, page).catch(() => []),
      this.buildConversationViews(tenant, [conversation]),
    ]);

    const userIds = new Set<string>();
    for (const msg of page) {
      if (msg.origin === 'saas_web' && msg.author_user_id) userIds.add(msg.author_user_id);
    }
    for (const note of manualNotes) {
      if (note.actor_user_id) userIds.add(note.actor_user_id);
    }
    const memberNames = await this.resolveMemberDisplayNames(tenant.workspaceId, [...userIds]);

    const attachmentsByMessage = new Map<string, ChatAttachmentRow[]>();
    for (const attachment of attachments) {
      const list = attachmentsByMessage.get(attachment.message_id) ?? [];
      list.push(attachment);
      attachmentsByMessage.set(attachment.message_id, list);
    }
    const deliveryItemsByMessage = new Map<string, ChatDeliveryItemRow[]>();
    for (const item of deliveryItems) {
      const list = deliveryItemsByMessage.get(item.message_id) ?? [];
      list.push(item);
      deliveryItemsByMessage.set(item.message_id, list);
    }
    const upstreamById = new Map(upstreamMessages.map((message) => [String(message.id), message]));

    const nextBefore = rows.length > limit ? encodeMessageCursor(page[page.length - 1] ?? null) : null;
    return {
      conversation: conversationView!,
      messages: page.map((message) => this.buildMessageView(
        message,
        upstreamById.get(message.chatwoot_message_id),
        attachmentsByMessage.get(message.id) ?? [],
        deliveryItemsByMessage.get(message.id) ?? [],
        memberNames,
        tenant.workspaceId,
      )),
      manualNotes: manualNotes.map((note) => this.buildManualNoteView(tenant.workspaceId, note, memberNames)),
      nextBefore,
      nextCursor: nextBefore,
    };
  }

  async createManualNote(tenant: TenantRequestContext, conversationId: string, rawBody: unknown) {
    if (!UUID_RE.test(conversationId)) {
      throw new NotFoundException({ error: { code: 'CHAT_CONVERSATION_NOT_FOUND', message: '会话不存在' } });
    }
    const parsed = createManualNoteSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ error: { code: 'CHAT_MANUAL_NOTE_INVALID', message: '补记内容或时间无效' } });
    }
    const conv = await this.repository.getConversation(tenant.workspaceId, conversationId);
    if (!conv) {
      throw new NotFoundException({ error: { code: 'CHAT_CONVERSATION_NOT_FOUND', message: '会话不存在' } });
    }
    const occurredAt = new Date(parsed.data.occurredAt);
    if (Number.isNaN(occurredAt.getTime())) {
      throw new BadRequestException({ error: { code: 'CHAT_MANUAL_NOTE_INVALID', message: '补记时间无效' } });
    }
    const summaryCipher = this.crypto.encryptSecret(
      tenant.workspaceId,
      parsed.data.summary,
      MANUAL_NOTE_SUMMARY_PURPOSE,
    ).ciphertext;
    const saved = await this.repository.createManualNote({
      workspaceId: tenant.workspaceId,
      conversationId,
      actorUserId: tenant.userId,
      occurredAt,
      summaryCipher,
    });
    const memberNames = await this.resolveMemberDisplayNames(tenant.workspaceId, [tenant.userId]);
    return this.buildManualNoteView(tenant.workspaceId, saved, memberNames);
  }

  /**
   * A3：重取入站下载失败的媒体，校验真实字节后上传到原 Chatwoot 会话并回写至原消息附件记录，
   * 同步清除对应占位项。
   */
  async retryInboundAttachment(tenant: TenantRequestContext, conversationId: string, messageId: string) {
    if (!UUID_RE.test(conversationId) || !UUID_RE.test(messageId)) {
      throw new NotFoundException({ error: { code: 'CHAT_MESSAGE_NOT_FOUND', message: '消息不存在' } });
    }
    const info = await this.repository.findMessageForMediaRetry(tenant.workspaceId, conversationId, messageId);
    if (!info || info.message.direction !== 'incoming') {
      throw new NotFoundException({ error: { code: 'CHAT_MESSAGE_NOT_FOUND', message: '入站消息不存在' } });
    }
    const placeholders = normalizeMissingAttachmentPlaceholders(info.message.media_placeholder_json);
    const retryableIndex = placeholders.findIndex((p) => p.retryable);
    if (retryableIndex === -1 || !info.message.platform_message_id) {
      return {
        retried: false as const,
        reason: 'NO_RETRYABLE_ATTACHMENT',
        message: '该消息没有可重取的缺失媒体，可请客户重新发送原文件。',
      };
    }
    if (!this.bridge || !this.chatwoot) {
      throw new ServiceUnavailableException({ error: { code: 'CHAT_MEDIA_RETRY_UNAVAILABLE', message: '媒体重取服务暂不可用' } });
    }
    if (info.accountStatus !== 'connected') {
      return {
        retried: false as const,
        reason: 'SESSION_RECONNECT_REQUIRED',
        message: '个人 WhatsApp 当前未连接，请重新连接后再尝试重取。',
      };
    }

    const generation = Number(info.accountGeneration);
    if (!info.retrySenderFp || Number(info.message.connection_generation) !== generation) {
      return { retried: false as const, reason: 'MEDIA_RETRY_IDENTITY_UNKNOWN', message: '无法核对原消息来源，请客户重新发送。' };
    }
    const retryResult = await this.bridge.retryInboundMedia({
      retrySenderFp: info.retrySenderFp,
      workspaceId: tenant.workspaceId,
      channelId: info.channelAccountId,
      accountId: info.channelAccountId,
      generation,
      messageId: info.message.platform_message_id,
    });

    if (retryResult.status !== 'downloaded') {
      // 缓存已失效或不可重试时将占位标为 retryable=false，避免前端反复点击无效重试。
      if (['MEDIA_RETRY_CACHE_MISS', 'MEDIA_TOO_LARGE', 'MEDIA_TYPE_UNSUPPORTED', 'MEDIA_CONTENT_MISMATCH'].includes(retryResult.errorCode)) {
        const updatedPlaceholders = placeholders.map((p, idx) =>
          idx === retryableIndex ? { ...p, reason: retryResult.errorCode, retryable: false } : p,
        );
        await this.repository.updateMessageMediaPlaceholders(tenant.workspaceId, info.message.id, updatedPlaceholders);
      }
      return {
        retried: false as const,
        reason: retryResult.errorCode,
        message: '原媒体暂无法从设备重取，可请客户重新发送原文件。',
      };
    }

    const bytes = Buffer.from(retryResult.attachment.contentBase64, 'base64');
    const inspected = inspectAttachmentBytes(
      bytes,
      retryResult.attachment.mimeType,
      retryResult.attachment.filename,
    );
    if (!inspected.ok) {
      const updatedPlaceholders = placeholders.map((p, idx) =>
        idx === retryableIndex ? { ...p, reason: inspected.reason, retryable: false } : p,
      );
      await this.repository.updateMessageMediaPlaceholders(tenant.workspaceId, info.message.id, updatedPlaceholders);
      return {
        retried: false as const,
        reason: inspected.reason,
        message: '重取的文件格式不受支持或内容与声明类型不符。',
      };
    }

    const context = await this.chat.accountChatContext(tenant.workspaceId);
    const chatwootConversationId = Number(info.chatwootConversationId);
    const digestPrefix = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
    const helperSourceId = `wa:media-retry:${info.message.id}:${digestPrefix}`;
    const helperMessageId = await this.chatwoot.createIncomingMessage(
      context.accountId,
      context.token,
      chatwootConversationId,
      '',
      [{ filename: inspected.filename, mimeType: inspected.mimeType, bytes }],
      helperSourceId,
    );
    const upstreamMsg = await this.chatwoot.findMessageById(
      context.accountId,
      context.token,
      chatwootConversationId,
      helperMessageId,
    );
    const upstreamAttachments = Array.isArray(upstreamMsg?.attachments)
      ? upstreamMsg.attachments as Array<Record<string, unknown>>
      : [];
    const uploadedEntry = upstreamAttachments.find((entry) => positiveInteger(entry.id) !== undefined);
    const chatwootAttachmentId = positiveInteger(uploadedEntry?.id);
    const dataUrl = typeof uploadedEntry?.data_url === 'string'
      ? uploadedEntry.data_url
      : typeof uploadedEntry?.url === 'string' ? uploadedEntry.url : null;
    if (!chatwootAttachmentId || !dataUrl) {
      throw new ServiceUnavailableException({ error: { code: 'CHAT_MEDIA_RETRY_UPLOAD_FAILED', message: '附件补回存储失败，请稍后重试' } });
    }

    const savedAttachment = await this.repository.upsertAttachment({
      workspaceId: tenant.workspaceId,
      messageId: info.message.id,
      chatwootAttachmentId,
      mimeType: inspected.mimeType,
      fileSize: bytes.length,
      upstreamUrlCiphertext: this.crypto.encryptSecret(tenant.workspaceId, dataUrl, attachmentUrlPurpose).ciphertext,
      originalFilename: inspected.filename,
      detectedMimeType: inspected.mimeType,
      mediaCategory: inspected.mediaCategory,
      availabilityStatus: 'available',
      failureCode: null,
      retryable: false,
      platformMessageId: info.message.platform_message_id,
    });

    const remainingPlaceholders = placeholders.filter((_, idx) => idx !== retryableIndex);
    const updatedMsg = await this.repository.updateMessageMediaPlaceholders(
      tenant.workspaceId,
      info.message.id,
      remainingPlaceholders,
    );
    if (updatedMsg) {
      this.changes.chatMessage(tenant.workspaceId, {
        id: updatedMsg.id,
        status: updatedMsg.delivery_status,
        resourceVersion: Number(updatedMsg.resource_version),
      });
    }

    return {
      retried: true as const,
      attachment: {
        id: savedAttachment.id,
        filename: savedAttachment.original_filename ?? inspected.filename,
        mimeType: savedAttachment.detected_mime_type ?? inspected.mimeType,
        mediaCategory: inspected.mediaCategory,
        fileSize: bytes.length,
        availabilityStatus: 'available' as const,
        failureCode: null,
        retryable: false,
      },
    };
  }

  verifiedPurchaseAccounts(workspaceId: string, accountId: string): Promise<string[]> {
    return this.whatsappAccounts.listVerifiedAccountChain(workspaceId, accountId);
  }

  /**
   * A5：多条已核实入站消息一步归入已有或新建采购项目。
   */
  async assignMessagesToPurchase(
    tenant: TenantRequestContext,
    conversationId: string,
    rawBody: unknown,
  ) {
    if (!UUID_RE.test(conversationId)) missing();
    const parsed = assignPurchaseSchema.safeParse(rawBody);
    if (!parsed.success) invalid();
    const input = parsed.data;
    const uniqueMsgIds = [...new Set(input.messageIds)];
    if (uniqueMsgIds.length === 0 && (!input.existingSourceIds || input.existingSourceIds.length === 0)) {
      invalid();
    }

    const conversation = await this.repository.getConversation(tenant.workspaceId, conversationId);
    if (!conversation) missing();

    const sources: Array<{ account: string; externalId: string; occurredAt: Date }> = [];
    if (uniqueMsgIds.length > 0) {
      const messages = await this.repository.getMessagesByIds(tenant.workspaceId, conversationId, uniqueMsgIds);
      if (messages.length !== uniqueMsgIds.length) missing();
      if (messages.some((m) => m.direction !== 'incoming')) {
        conflict('CHAT_PURCHASE_SOURCE_INBOUND_ONLY', '仅已核实的客户入站消息可归入采购来源');
      }
      // Keep customer text and attachment names in the channel store.
      // Authorized readers resolve the original through readPurchaseSourceMessage.
      for (const msg of messages) {
        sources.push({
          account: conversation.channel_account_id,
          externalId: msg.id,
          occurredAt: msg.sent_at ?? msg.created_at,
        });
      }
    }

    return this.purchases.assignVerifiedChatSources(tenant, {
      commandId: input.commandId,
      conversationId,
      verifiedRebindAccountIds: sources.length
        ? await this.verifiedPurchaseAccounts(tenant.workspaceId, conversation.channel_account_id)
        : [],
      sources,
      existingSourceIds: input.existingSourceIds,
      target: input.target,
    });
  }

  /**
   * A5：采购来源安全回看 WhatsApp 原消息，严格核实同号重绑连续性证明（换号或无证明一律拒绝）。
   */
  async readPurchaseSourceMessage(tenant: TenantRequestContext, sourceId: string) {
    if (!UUID_RE.test(sourceId)) invalid();

    const source = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const me = await tx.membership.findFirst({
        where: {
          workspaceId: tenant.workspaceId,
          userId: tenant.userId,
          status: 'active',
          user: { status: 'active' },
          workspace: { status: 'ACTIVE' },
        },
        select: { id: true, role: true },
      });
      if (!me) forbidden();
      const row = await tx.purchaseSource.findFirst({
        where: { workspaceId: tenant.workspaceId, id: sourceId },
        include: SOURCE_ACCESS_INCLUDE,
      });
      if (!row) missing();
      const actor = { id: me.id, admin: me.role === 'admin' };
      if (!canAccessPurchaseSource(actor, row.links)) forbidden();
      return row;
    });

    if (source.origin !== 'chat' || source.kind !== 'whatsapp' || !UUID_RE.test(source.externalId)) {
      return {
        verified: false as const,
        reason: 'MESSAGE_NOT_FOUND' as const,
        message: '未找到对应的 WhatsApp 聊天原消息。',
      };
    }

    const found = await this.repository.findMessageWithConversation(tenant.workspaceId, source.externalId);
    if (!found || found.message.direction !== 'incoming') {
      return {
        verified: false as const,
        reason: 'MESSAGE_NOT_FOUND' as const,
        message: '未找到对应的已核实客户入站消息。',
      };
    }
    if (source.threadId && source.threadId !== found.conversation.id) {
      return {
        verified: false as const,
        reason: 'MESSAGE_NOT_FOUND' as const,
        message: '来源记录与原会话不匹配，已阻止回看。',
      };
    }

    let accountContinuity: 'exact' | 'verified_rebind';
    if (source.account === found.conversation.channel_account_id) {
      accountContinuity = 'exact';
    } else {
      const verifiedChain = await this.whatsappAccounts.listVerifiedAccountChain(
        tenant.workspaceId,
        found.conversation.channel_account_id,
      );
      if (verifiedChain.includes(source.account)) {
        accountContinuity = 'verified_rebind';
      } else {
        const reason = await this.whatsappAccounts.classifyAccountContinuityGap(
          tenant.workspaceId,
          found.conversation.channel_account_id,
          source.account,
        );
        return {
          verified: false as const,
          reason,
          message: reason === 'ACCOUNT_MISMATCH'
            ? '当前会话已绑定不同业务号码，与原采购来源账号不一致，禁止回看。'
            : '缺少同号重绑连续性证明，无法核实原采购来源与当前账号的一致性。',
        };
      }
    }

    const [attachments, deliveryItems, upstreamList] = await Promise.all([
      this.repository.listAttachments(tenant.workspaceId, [found.message.id]),
      this.repository.listDeliveryItemsForMessages(tenant.workspaceId, [found.message.id]),
      this.fetchUpstreamMessagesForPage(tenant.workspaceId, found.conversation, [found.message]).catch(() => []),
    ]);
    const upstream = upstreamList.find((m) => String(m.id) === found.message.chatwoot_message_id);

    return {
      verified: true as const,
      conversationId: found.conversation.id,
      accountContinuity,
      message: this.buildMessageView(
        found.message,
        upstream,
        attachments,
        deliveryItems,
        new Map(),
      ),
    };
  }

  async readAttachment(
    workspaceId: string,
    conversationId: string,
    messageId: string,
    attachmentId: string,
    forceDownload = false,
  ): Promise<ChatAttachmentStream> {
    const attachment = await this.repository.getAttachment(workspaceId, conversationId, messageId, attachmentId);
    if (!attachment?.upstream_url_ciphertext) {
      throw new NotFoundException({ error: { code: 'CHAT_ATTACHMENT_NOT_FOUND', message: '附件不存在' } });
    }
    const url = this.crypto.decryptSecret(workspaceId, attachment.upstream_url_ciphertext, attachmentUrlPurpose);
    let current: URL;
    try {
      current = new URL(url);
    } catch {
      throw new ServiceUnavailableException({ error: { code: 'CHAT_ATTACHMENT_UNAVAILABLE', message: '附件暂不可用' } });
    }
    const acceptHeader = normalizeChatAttachmentMimeType(attachment.detected_mime_type ?? attachment.mime_type) ?? '*/*';
    for (let hop = 0; hop < 3; hop += 1) {
      // Chatwoot 本地 ActiveStorage 以 FRONTEND_URL 生成附件地址，容器内部需改写为 API origin。
      if (this.chatwootFrontendOrigin && this.chatwootBaseOrigin && current.origin === this.chatwootFrontendOrigin) {
        current = new URL(current.pathname + current.search, this.chatwootBaseOrigin);
      }
      if (!this.allowedOrigins.has(current.origin)) {
        throw new ServiceUnavailableException({ error: { code: 'CHAT_ATTACHMENT_ORIGIN_REJECTED', message: '附件来源不受信任' } });
      }
      const response = await fetch(current, {
        redirect: 'manual', signal: AbortSignal.timeout(15_000),
        headers: { accept: acceptHeader },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) throw this.attachmentUnavailable();
        current = new URL(location, current);
        if (this.chatwootFrontendOrigin && this.chatwootBaseOrigin && current.origin === this.chatwootFrontendOrigin) {
          current = new URL(current.pathname + current.search, this.chatwootBaseOrigin);
        }
        continue;
      }
      if (!response.ok) throw this.attachmentUnavailable();
      const length = Number(response.headers.get('content-length') ?? 0);
      if (length > maxAttachmentBytes) throw this.attachmentUnavailable();
      const body = Buffer.from(await response.arrayBuffer());
      if (!body.length || body.length > maxAttachmentBytes) throw this.attachmentUnavailable();

      const headerMime = normalizeChatAttachmentMimeType(response.headers.get('content-type'));
      const storedMime = normalizeChatAttachmentMimeType(attachment.detected_mime_type)
        ?? normalizeChatAttachmentMimeType(attachment.mime_type);
      const inspected = inspectAttachmentBytes(body, storedMime ?? headerMime, attachment.original_filename);

      const contentType = inspected.ok
        ? inspected.mimeType
        : (storedMime ?? headerMime ?? 'application/octet-stream');
      const fallbackBase = 'attachment-' + attachment.chatwoot_attachment_id.replace(/[^0-9]/g, '').slice(0, 20);
      const filename = attachment.original_filename
        ? sanitizeAttachmentFilename(attachment.original_filename, contentType, fallbackBase)
        : inspected.ok
          ? sanitizeAttachmentFilename(inspected.filename, contentType, fallbackBase)
          : sanitizeAttachmentFilename(null, contentType, fallbackBase);
      const contentDisposition = buildContentDisposition(filename, contentType, forceDownload);

      return {
        body,
        contentType,
        filename,
        contentDisposition,
        contentLength: body.length,
      };
    }
    throw this.attachmentUnavailable();
  }

  private async backfillUnhydratedShortCodes(workspaceId: string): Promise<void> {
    const unhydrated = await this.repository.listUnhydratedConversations(workspaceId, 100);
    for (const row of unhydrated) {
      const identity = derivePeerIdentity(workspaceId, {
        sender: row.personal_sender_identifier,
        peerPhoneJid: row.primary_pn_jid,
        peerLid: row.primary_lid_jid,
        conversationId: row.id,
      });
      await this.repository.hydrateConversationPeer(workspaceId, row.id, row.primary_participant_id, {
        maskedIdentifier: identity.maskedIdentifier,
        stableShortCode: identity.stableShortCode,
        markHydrated: false,
      }).catch(() => undefined);
    }
  }

  /**
   * WA-A1 搜索隔离：只在当前成员有权访问的线索、跟进客户、采购项目及手工买家里匹配关键词，
   * 绝不通过搜索泄露无权访问记录的存在性。
   */
  private async findPermittedConversationIdsForSearch(
    tenant: TenantRequestContext,
    search: string,
  ): Promise<string[]> {
    const { workspaceId, userId } = tenant;
    const matchedLeadIds = new Set<string>();
    const matchedEngagementIds = new Set<string>();
    const matchedConversationIds = new Set<string>();

    await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const me = await tx.membership.findFirst({
        where: { workspaceId, userId, status: 'active', user: { status: 'active' } },
        select: { id: true, role: true },
      });
      if (!me) return;
      const isAdmin = me.role === 'admin';

      // 1) 当前成员有权访问的采购项目（按项目名或买方名匹配）-> 取关联 chat/whatsapp 来源的 threadId
      const projects = await tx.purchaseProject.findMany({
        where: {
          AND: [
            visiblePurchaseProjectWhere(workspaceId, { id: me.id, admin: isAdmin }),
            {
              OR: [
                { title: { contains: search, mode: 'insensitive' } },
                { buyer: { name: { contains: search, mode: 'insensitive' } } },
              ],
            },
          ],
        },
        select: {
          id: true,
          links: {
            where: { active: true, source: { origin: 'chat', kind: 'whatsapp' } },
            select: { source: { select: { threadId: true } } },
          },
        },
        take: 100,
      });
      for (const proj of projects) {
        for (const link of proj.links) {
          if (link.source.threadId) matchedConversationIds.add(link.source.threadId);
        }
      }

      // 2) 当前成员有权访问的 QualifiedLead（按公司名/域名/国家匹配，非管理员必须经 resolveMemberLeadAssignment 过滤）
      const leadCandidates = await tx.$queryRaw<Array<{ id: string; buyer_company_id: string | null }>>`
        WITH latest AS (
          SELECT DISTINCT ON (lead_id) lead_id AS id, snapshot, created_at
            FROM public.qualified_lead
           WHERE workspace_id = ${workspaceId}::uuid
             AND lead_id ~ '^[0-9a-fA-F-]{36}$'
           ORDER BY lead_id, created_at DESC, qualified_lead.id DESC
        )
        SELECT id, snapshot #>> '{company_ref,id}' AS buyer_company_id
          FROM latest
         WHERE snapshot->'redacted' IS DISTINCT FROM 'true'::jsonb
           AND NULLIF(snapshot #>> '{company_ref,name}', '') IS NOT NULL
           AND strpos(lower(concat_ws(' ', snapshot #>> '{company_ref,name}',
                 snapshot #>> '{company_ref,domain}', snapshot #>> '{company_ref,country}')), lower(${search})) > 0
         ORDER BY created_at DESC, id
         LIMIT 120
      `;
      const matchedBuyerCompanyIds = new Set<string>();
      for (const candidate of leadCandidates) {
        if (isAdmin) {
          matchedLeadIds.add(candidate.id);
          if (candidate.buyer_company_id && UUID_RE.test(candidate.buyer_company_id)) {
            matchedBuyerCompanyIds.add(candidate.buyer_company_id);
          }
        } else {
          const access = await resolveMemberLeadAssignment(tx, workspaceId, userId, { leadId: candidate.id });
          if (access.canAccessLead) {
            matchedLeadIds.add(candidate.id);
            if (candidate.buyer_company_id && UUID_RE.test(candidate.buyer_company_id)) {
              matchedBuyerCompanyIds.add(candidate.buyer_company_id);
            }
          }
        }
      }

      // 3) PurchaseBuyer 按名称匹配到的 buyerCompanyId -> 查当前成员有权看到的 FollowupEngagement
      const matchingBuyers = await tx.purchaseBuyer.findMany({
        where: { workspaceId, name: { contains: search, mode: 'insensitive' }, canonicalId: { not: null } },
        select: { canonicalId: true },
        take: 100,
      });
      for (const b of matchingBuyers) {
        if (b.canonicalId) matchedBuyerCompanyIds.add(b.canonicalId);
      }

      if (matchedBuyerCompanyIds.size > 0) {
        const engagements = await tx.followupEngagement.findMany({
          where: {
            workspaceId,
            buyerCompanyId: { in: [...matchedBuyerCompanyIds] },
            ...(isAdmin ? {} : { ownerMembershipId: me.id }),
          },
          select: { id: true },
          take: 100,
        });
        for (const eng of engagements) matchedEngagementIds.add(eng.id);
      }
    });

    const contextMatched = await this.repository.findConversationIdsByContextRefs(workspaceId, {
      leadRefs: [...matchedLeadIds],
      customerRefs: [...matchedEngagementIds],
      manualSearch: search,
    });
    for (const id of contextMatched) matchedConversationIds.add(id);

    return [...matchedConversationIds];
  }

  private async buildConversationViews(
    tenant: TenantRequestContext,
    rows: ChatConversationRow[],
  ): Promise<ChatConversationView[]> {
    if (rows.length === 0) return [];
    const { workspaceId, userId } = tenant;

    // 1. 存量会话惰性对端补全（本地短号/脱敏号 + 低频至多 3 条 Chatwoot getContact 补查）
    let contactHydrations = 0;
    let chatContext: { accountId: number; token: string } | null = null;
    for (const row of rows) {
      const identity = derivePeerIdentity(workspaceId, {
        sender: row.personal_sender_identifier,
        peerPhoneJid: row.primary_pn_jid,
        peerLid: row.primary_lid_jid,
        conversationId: row.id,
      });
      let hydratedPushName = row.peer_push_name;
      const needsContactHydration =
        !hydratedPushName
        && !row.primary_peer_hydrated_at
        && Boolean(row.primary_chatwoot_contact_id)
        && Boolean(this.chatwoot)
        && contactHydrations < MAX_LAZY_CONTACT_HYDRATIONS_PER_PAGE;

      if (needsContactHydration && this.chatwoot) {
        contactHydrations += 1;
        try {
          if (!chatContext) chatContext = await this.chat.accountChatContext(workspaceId);
          const contact = await this.chatwoot.getContact(
            chatContext.accountId,
            chatContext.token,
            Number(row.primary_chatwoot_contact_id),
          );
          const rawName = typeof contact?.name === 'string' ? contact.name.trim() : '';
          if (rawName && !looksLikeRawIdentifier(rawName)) {
            hydratedPushName = rawName.slice(0, 120);
          }
        } catch {
          // 补查失败不阻断列表展示
        }
        await this.repository.hydrateConversationPeer(workspaceId, row.id, row.primary_participant_id, {
          pushName: hydratedPushName,
          maskedIdentifier: row.peer_masked_identifier ?? identity.maskedIdentifier,
          stableShortCode: row.peer_stable_short_code ?? identity.stableShortCode,
          markHydrated: true,
        }).catch(() => undefined);
      } else if (!row.peer_masked_identifier || !row.peer_stable_short_code) {
        await this.repository.hydrateConversationPeer(workspaceId, row.id, row.primary_participant_id, {
          maskedIdentifier: row.peer_masked_identifier ?? identity.maskedIdentifier,
          stableShortCode: row.peer_stable_short_code ?? identity.stableShortCode,
          markHydrated: false,
        }).catch(() => undefined);
      }

      if (!row.peer_push_name && hydratedPushName) row.peer_push_name = hydratedPushName;
      if (!row.peer_masked_identifier) row.peer_masked_identifier = identity.maskedIdentifier;
      if (!row.peer_stable_short_code) row.peer_stable_short_code = identity.stableShortCode;
    }

    // 2. 批量查询同号重绑验证链（按 distinct channelAccountId）
    const distinctAccountIds = [...new Set(rows.map((r) => r.channel_account_id))];
    const verifiedChainsByAccount = new Map<string, string[]>();
    await Promise.all(
      distinctAccountIds.map(async (accountId) => {
        const chain = await this.whatsappAccounts.listVerifiedAccountChain(workspaceId, accountId).catch(() => [accountId]);
        verifiedChainsByAccount.set(accountId, chain.length > 0 ? chain : [accountId]);
      }),
    );

    // 3. 批量查询会话上下文关联（手动买家 / 线索 / 跟进客户）与主库权限过滤后的项目/公司名
    const conversationIds = rows.map((r) => r.id);
    const contextLinks = await this.repository.listContextLinksForConversations(workspaceId, conversationIds);
    const leadRefByConv = new Map<string, string>();
    const customerRefByConv = new Map<string, string>();
    const manualBuyerByConv = new Map<string, { name: string | null; company: string | null }>();
    const allLeadRefsByConv = new Map<string, string[]>();
    const allCustomerRefsByConv = new Map<string, string[]>();
    const allManualBuyerNamesByConv = new Map<string, string[]>();
    const allManualCompanyNamesByConv = new Map<string, string[]>();
    const invalidContextLinkConvs = new Set<string>();
    const candidateLeadIds = new Set<string>();
    const candidateCustomerIds = new Set<string>();

    for (const link of contextLinks) {
      if (link.kind === 'lead') {
        if (link.manual_buyer_name || link.manual_company_name) {
          manualBuyerByConv.set(link.conversation_id, {
            name: link.manual_buyer_name,
            company: link.manual_company_name,
          });
          if (link.manual_buyer_name) {
            const arr = allManualBuyerNamesByConv.get(link.conversation_id) ?? [];
            arr.push(link.manual_buyer_name);
            allManualBuyerNamesByConv.set(link.conversation_id, arr);
          }
          if (link.manual_company_name) {
            const arr = allManualCompanyNamesByConv.get(link.conversation_id) ?? [];
            arr.push(link.manual_company_name);
            allManualCompanyNamesByConv.set(link.conversation_id, arr);
          }
        } else if (UUID_RE.test(link.reference_id)) {
          leadRefByConv.set(link.conversation_id, link.reference_id);
          const arr = allLeadRefsByConv.get(link.conversation_id) ?? [];
          arr.push(link.reference_id);
          allLeadRefsByConv.set(link.conversation_id, arr);
          candidateLeadIds.add(link.reference_id);
        } else {
          invalidContextLinkConvs.add(link.conversation_id);
        }
      } else if (link.kind === 'customer') {
        if (UUID_RE.test(link.reference_id)) {
          customerRefByConv.set(link.conversation_id, link.reference_id);
          const arr = allCustomerRefsByConv.get(link.conversation_id) ?? [];
          arr.push(link.reference_id);
          allCustomerRefsByConv.set(link.conversation_id, arr);
          candidateCustomerIds.add(link.reference_id);
        } else {
          invalidContextLinkConvs.add(link.conversation_id);
        }
      }
    }

    const permittedLeads = new Map<string, { qualifiedId: string; company: string | null; buyerCompanyId: string | null }>();
    const permittedEngagementCompany = new Map<string, string>();
    const permittedEngagementBuyerId = new Map<string, string>();
    const projectCompaniesByConv = new Map<string, Set<string>>();
    const unlinkedProjectBuyerConvs = new Set<string>();
    const relatedProjectsByConv = new Map<string, Array<{ id: string; title: string; state: string; buyerName: string | null }>>();

    await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const me = await tx.membership.findFirst({
        where: { workspaceId, userId, status: 'active', user: { status: 'active' } },
        select: { id: true, role: true },
      });
      if (!me) return;
      const isAdmin = me.role === 'admin';
      const resolveAvatars = isAdmin && Boolean(this.contactAvatars?.canReadPersonalAvatars(tenant));

      // 3a) 关联采购项目（与采购列表复用同一项目可见规则：管理员、现负责人、无主及离职待领取）
      const actor = { id: me.id, admin: isAdmin };
      const sources = await tx.purchaseSource.findMany({
        where: {
          workspaceId,
          origin: 'chat',
          kind: 'whatsapp',
          threadId: { in: conversationIds },
        },
        select: {
          threadId: true,
          links: {
            where: { active: true },
            select: {
              project: {
                select: {
                  id: true,
                  title: true,
                  state: true,
                  ...(resolveAvatars ? { buyerId: true } : {}),
                  ...PROJECT_OWNER_SELECT,
                  buyer: { select: { name: true, ...(resolveAvatars ? { canonicalId: true } : {}) } },
                  ...(resolveAvatars
                    ? {
                        links: {
                          where: { active: true, source: { origin: 'delivery', kind: 'delivery' } },
                          select: {
                            source: {
                              select: {
                                delivery: { select: { engagement: { select: { buyerCompanyId: true } } } },
                              },
                            },
                          },
                        },
                      }
                    : {}),
                },
              },
            },
          },
        },
      });
      for (const src of sources) {
        if (!src.threadId) continue;
        const list = relatedProjectsByConv.get(src.threadId) ?? [];
        const convCompanies = projectCompaniesByConv.get(src.threadId) ?? new Set<string>();
        for (const link of src.links) {
          const proj = link.project as typeof link.project & {
            buyerId?: string | null;
            buyer?: { name: string | null; canonicalId?: string | null } | null;
            links?: Array<{ source?: { delivery?: { engagement?: { buyerCompanyId?: string } } | null } }>;
          };
          if (!canAccessPurchaseProject(actor, proj)) continue;
          if (resolveAvatars) {
            if (proj.buyer?.canonicalId) {
              convCompanies.add(proj.buyer.canonicalId);
            } else if (proj.buyerId) {
              unlinkedProjectBuyerConvs.add(src.threadId);
            }
            for (const dl of proj.links ?? []) {
              const cid = dl.source?.delivery?.engagement?.buyerCompanyId;
              if (cid) convCompanies.add(cid);
            }
          }
          if (!list.some((existing) => existing.id === proj.id)) {
            list.push({
              id: proj.id,
              title: proj.title,
              state: proj.state,
              buyerName: proj.buyer?.name ?? null,
            });
          }
        }
        relatedProjectsByConv.set(src.threadId, list);
        if (convCompanies.size > 0) projectCompaniesByConv.set(src.threadId, convCompanies);
      }

      // 3b) QualifiedLead（非管理员严格走 resolveMemberLeadAssignment）
      if (candidateLeadIds.size > 0) {
        const idsArr = [...candidateLeadIds];
        // 会话按最新合格版本关联。旧邮件保留原始交付版本，重新合格后两者不自动合并。
        const leads = await tx.$queryRaw<Array<{
          id: string; qualified_id: string; company_name: string | null; buyer_company_id: string | null;
        }>>`
          WITH latest AS (
            SELECT DISTINCT ON (lead_id) lead_id AS id, qualified_lead.id AS qualified_id, snapshot, workspace_id
              FROM public.qualified_lead
             WHERE workspace_id = ${workspaceId}::uuid
               AND lead_id = ANY(${idsArr}::text[])
             ORDER BY lead_id, created_at DESC, qualified_lead.id DESC
          )
          SELECT l.id, l.qualified_id, l.snapshot #>> '{company_ref,name}' AS company_name,
                 COALESCE(e.buyer_company_id::text, l.snapshot #>> '{company_ref,canonical_company_id}') AS buyer_company_id
            FROM latest l
            LEFT JOIN public.followup_delivery d ON d.workspace_id = l.workspace_id AND d.qualified_lead_id = l.qualified_id
            LEFT JOIN public.followup_engagement e ON e.workspace_id = d.workspace_id AND e.id = d.engagement_id
           WHERE l.snapshot->'redacted' IS DISTINCT FROM 'true'::jsonb
             AND (d.id IS NULL OR d.lead_id::text = l.id)
        `;
        for (const lead of leads) {
          if (!isAdmin) {
            const access = await resolveMemberLeadAssignment(tx, workspaceId, userId, {
              leadId: lead.id, buyerCompanyId: lead.buyer_company_id,
            });
            if (!access.canAccessLead) continue;
          }
          permittedLeads.set(lead.id, {
            qualifiedId: lead.qualified_id,
            company: lead.company_name?.trim() || null,
            buyerCompanyId: lead.buyer_company_id?.trim() || null,
          });
        }
      }

      // 3c) FollowupEngagement（非管理员仅 ownerMembershipId === me.id）
      if (candidateCustomerIds.size > 0) {
        const engagements = await tx.followupEngagement.findMany({
          where: {
            workspaceId,
            id: { in: [...candidateCustomerIds] },
            ...(isAdmin ? {} : { ownerMembershipId: me.id }),
          },
          select: { id: true, buyerCompanyId: true },
        });
        for (const eng of engagements) {
          permittedEngagementBuyerId.set(eng.id, eng.buyerCompanyId);
        }
        const buyerCompanyIds = [...new Set(engagements.map((e) => e.buyerCompanyId))];
        if (buyerCompanyIds.length > 0) {
          const buyers = await tx.purchaseBuyer.findMany({
            where: { workspaceId, canonicalId: { in: buyerCompanyIds } },
            select: { canonicalId: true, name: true },
          });
          const companyByCanonical = new Map<string, string>();
          for (const b of buyers) {
            if (b.canonicalId && b.name) companyByCanonical.set(b.canonicalId, b.name);
          }
          const missingCanonicals = buyerCompanyIds.filter((cid) => !companyByCanonical.has(cid));
          if (missingCanonicals.length > 0) {
            const snapRows = await tx.$queryRaw<Array<{ company_id: string; company_name: string | null }>>`
              SELECT DISTINCT ON (snapshot #>> '{company_ref,id}')
                     snapshot #>> '{company_ref,id}' AS company_id,
                     snapshot #>> '{company_ref,name}' AS company_name
                FROM public.qualified_lead
               WHERE workspace_id = ${workspaceId}::uuid
                 AND snapshot->'redacted' IS DISTINCT FROM 'true'::jsonb
                 AND (snapshot #>> '{company_ref,id}') = ANY(${missingCanonicals}::text[])
               ORDER BY snapshot #>> '{company_ref,id}', created_at DESC, id DESC
            `;
            for (const snap of snapRows) {
              if (snap.company_id && snap.company_name) {
                companyByCanonical.set(snap.company_id, snap.company_name);
              }
            }
          }
          for (const eng of engagements) {
            const name = companyByCanonical.get(eng.buyerCompanyId);
            if (name) permittedEngagementCompany.set(eng.id, name);
          }
        }
      }
    });

    const avatarByConv =
      this.contactAvatars?.canReadPersonalAvatars(tenant)
        ? await this.contactAvatars.resolveForChatConversations(
            tenant,
            rows.map((row) => {
              const leadRefs = allLeadRefsByConv.get(row.id) ?? [];
              const customerRefs = allCustomerRefsByConv.get(row.id) ?? [];
              const relatedProjects = relatedProjectsByConv.get(row.id) ?? [];
              const hasUnresolvedLead = leadRefs.some((lid) => !permittedLeads.get(lid)?.buyerCompanyId);
              const hasUnresolvedCustomer = customerRefs.some((cid) => !permittedEngagementBuyerId.get(cid));
              const candidateCompanyIds = [
                ...leadRefs.map((lid) => permittedLeads.get(lid)?.buyerCompanyId ?? null),
                ...customerRefs.map((cid) => permittedEngagementBuyerId.get(cid) ?? null),
                ...(projectCompaniesByConv.get(row.id) ?? []),
              ];
              const knownCompanyNames = [
                ...leadRefs.map((lid) => permittedLeads.get(lid)?.company ?? null),
                ...customerRefs.map((cid) => permittedEngagementCompany.get(cid) ?? null),
                ...relatedProjects.map((p) => p.buyerName),
              ];
              const peerPhoneDigits =
                extractWhatsappInboundPhoneDigits(row.primary_pn_jid) ??
                extractWhatsappInboundPhoneDigits(row.personal_sender_identifier);
              return {
                conversationId: row.id,
                peerPhoneDigits,
                candidateCompanyIds,
                knownCompanyNames,
                manualBuyerNames: allManualBuyerNamesByConv.get(row.id) ?? [],
                manualCompanyNames: allManualCompanyNamesByConv.get(row.id) ?? [],
                hasConflict:
                  invalidContextLinkConvs.has(row.id) ||
                  unlinkedProjectBuyerConvs.has(row.id) ||
                  hasUnresolvedLead ||
                  hasUnresolvedCustomer,
              };
            }),
          )
        : null;

    // 4. 组装严格对齐 CONTRACT §五.1 的 ChatConversationView
    return rows.map((row) => {
      const canonicalKey = canonicalPeerKeyFor({
        peerPhoneJid: row.primary_pn_jid,
        peerLid: row.primary_lid_jid,
        sender: row.personal_sender_identifier,
        conversationId: row.id,
      });
      const recipientBindingHash = computeRecipientBindingHash({
        workspaceId,
        conversationId: row.id,
        peerCanonicalKey: canonicalKey,
      });
      const leadRef = leadRefByConv.get(row.id);
      const customerRef = customerRefByConv.get(row.id);
      const manualBuyer = manualBuyerByConv.get(row.id);
      const relatedProjects = relatedProjectsByConv.get(row.id) ?? [];

      const confirmedLead = leadRef ? permittedLeads.get(leadRef) : undefined;
      const confirmedLeadName = confirmedLead?.company ?? null;
      const confirmedCustomerName = customerRef ? permittedEngagementCompany.get(customerRef) ?? null : null;
      const projectBuyerName = relatedProjects.find((p) => p.buyerName)?.buyerName ?? null;
      const confirmedTitle = confirmedLeadName ?? confirmedCustomerName ?? projectBuyerName;

      const manualTitle = manualBuyer?.name || manualBuyer?.company || null;
      const pushName = row.peer_push_name ?? null;
      const maskedIdentifier = row.peer_masked_identifier ?? null;
      const stableShortCode = row.peer_stable_short_code ?? derivePeerIdentity(workspaceId, {
        sender: row.personal_sender_identifier,
        peerPhoneJid: row.primary_pn_jid,
        peerLid: row.primary_lid_jid,
        conversationId: row.id,
      }).stableShortCode;

      let title: string;
      let titleSource: ChatConversationView['peer']['titleSource'];
      let unverified: boolean;
      if (confirmedTitle) {
        title = confirmedTitle;
        titleSource = 'confirmed_buyer';
        unverified = false;
      } else if (manualTitle) {
        title = manualTitle;
        titleSource = 'manual_buyer';
        unverified = false;
      } else if (pushName) {
        title = pushName;
        titleSource = 'push_name_unverified';
        unverified = true;
      } else if (maskedIdentifier) {
        title = maskedIdentifier;
        titleSource = 'masked_identifier';
        unverified = true;
      } else {
        title = stableShortCode;
        titleSource = 'short_code';
        unverified = true;
      }

      const companyName = confirmedLeadName ?? confirmedCustomerName ?? manualBuyer?.company ?? projectBuyerName ?? null;

      let preview: string | null = null;
      if (row.last_message_preview_cipher) {
        try {
          preview = this.crypto.decryptSecret(
            workspaceId,
            row.last_message_preview_cipher,
            LAST_MESSAGE_PREVIEW_PURPOSE,
          );
        } catch {
          preview = null;
        }
      }

      return {
        id: row.id,
        qualifiedLeadId: confirmedLead?.qualifiedId ?? null,
        channelAccountId: row.channel_account_id,
        originChannelAccountId: row.origin_channel_account_id ?? null,
        verifiedAccountIds: verifiedChainsByAccount.get(row.channel_account_id) ?? [row.channel_account_id],
        channelDisplayName: row.channel_display_name ?? '',
        channelExternalIdentifier: row.channel_external_identifier ?? null,
        connectionStatus: row.channel_status ?? 'unknown',
        peer: {
          title,
          titleSource,
          unverified,
          companyName,
          pushName,
          maskedIdentifier,
          stableShortCode,
          recipientBindingHash,
          contactAvatar: avatarByConv?.get(row.id) ?? null,
        },
        lastMessage: {
          direction: row.last_message_direction ?? null,
          origin: row.last_message_origin ?? null,
          preview,
          mediaKind: row.last_message_media_kind ?? null,
          at: row.last_message_at?.toISOString() ?? null,
        },
        awaitingSince: row.awaiting_since?.toISOString() ?? null,
        unreadCount: Number(row.unread_count ?? 0),
        hasDeliveryIssue: Boolean(row.has_delivery_issue),
        relatedProjects,
        status: row.status,
        lastMessageAt: row.last_message_at?.toISOString() ?? null,
        updatedAt: row.updated_at.toISOString(),
        version: Number(row.resource_version),
        resourceVersion: Number(row.resource_version),
      };
    });
  }

  private async resolveMemberDisplayNames(workspaceId: string, userIds: string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const validIds = userIds.filter((id) => UUID_RE.test(id));
    if (validIds.length === 0) return result;
    await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const rows = await tx.membership.findMany({
        where: { workspaceId, userId: { in: validIds } },
        include: { user: { select: { id: true, email: true } } },
      });
      for (const row of rows) {
        result.set(row.user.id, maskMemberDisplayName(row.user.email));
      }
    }).catch(() => undefined);
    return result;
  }

  private buildMessageView(
    row: ChatMessageRow,
    upstream: Record<string, unknown> | undefined,
    attachments: ChatAttachmentRow[],
    deliveryItems: ChatDeliveryItemRow[],
    memberNames: Map<string, string>,
    workspaceId?: string,
  ) {
    const upstreamAttachments = Array.isArray(upstream?.attachments)
      ? upstream.attachments as Array<Record<string, unknown>>
      : [];
    const upstreamByAttId = new Map<string, Record<string, unknown>>();
    for (const att of upstreamAttachments) {
      if (att.id !== undefined) upstreamByAttId.set(String(att.id), att);
    }

    const mappedAttachments = attachments.map((local) => {
      const up = upstreamByAttId.get(local.chatwoot_attachment_id);
      const { mimeType, mediaCategory } = resolveAttachmentMimeAndCategory({
        detectedMimeType: local.detected_mime_type,
        legacyMimeType: local.mime_type ?? (typeof up?.content_type === 'string' ? up.content_type : typeof up?.file_type === 'string' ? up.file_type : null),
        mediaCategory: local.media_category,
      });
      const fallbackBase = 'attachment-' + local.chatwoot_attachment_id.replace(/[^0-9]/g, '').slice(0, 20);
      const rawName = local.original_filename ?? (typeof up?.file_name === 'string' ? up.file_name : null);
      const filename = sanitizeAttachmentFilename(rawName, mimeType, fallbackBase);
      return {
        id: local.id,
        filename,
        mimeType,
        mediaCategory,
        fileSize: local.file_size === null ? null : Number(local.file_size),
        availabilityStatus: (local.availability_status || 'available') as
          'available' | 'missing' | 'download_failed' | 'unsupported' | 'oversize',
        failureCode: local.failure_code ?? null,
        retryable: Boolean(local.retryable),
      };
    });

    const mappedDeliveryItems = deliveryItems.map((item) => ({
      itemIndex: item.item_index,
      itemKind: item.item_kind,
      filename: item.filename ?? null,
      status: (item.status === 'queued' || item.status === 'submitting' ? 'pending' : item.status) as
        'pending' | 'submitted' | 'failed' | 'result_unknown' | 'not_attempted',
      platformMessageId: item.platform_message_id ?? null,
      errorCode: item.error_code ?? null,
      submittedAt: item.submitted_at?.toISOString() ?? null,
    }));

    const authorDisplayName = row.origin === 'saas_web' && row.author_user_id
      ? (memberNames.get(row.author_user_id) ?? '空间成员')
      : null;

    const commitment = workspaceId && upstream?.private === false && upstream.content_type === 'text'
      && !upstream.deleted_at && !upstream.deleted && !(upstream.content_attributes as { deleted?: boolean } | null)?.deleted
      && commitmentVersion(workspaceId, row, upstream.content);
    const version = workspaceId && textVersion(workspaceId, row, upstream?.content);
    return {
      ...(version ? { textVersion: version } : {}),
      ...(commitment ? { commitmentVersion: commitment } : {}),
      id: row.id,
      direction: row.direction as 'incoming' | 'outgoing',
      origin: row.origin,
      authorDisplayName,
      commandId: row.command_id ?? null,
      platformMessageId: row.platform_message_id ?? null,
      content: typeof upstream?.content === 'string' ? upstream.content : '',
      contentStatus: upstream ? 'available' : 'unavailable',
      contentRetryable: !upstream,
      deliveryStatus: row.delivery_status,
      status: row.delivery_status,
      deliveryItems: mappedDeliveryItems,
      attachments: mappedAttachments,
      missingAttachments: normalizeMissingAttachmentPlaceholders(row.media_placeholder_json),
      sentAt: row.sent_at?.toISOString() ?? null,
      createdAt: (row.sent_at ?? row.created_at).toISOString(),
      version: Number(row.resource_version),
      resourceVersion: Number(row.resource_version),
    };
  }

  private buildManualNoteView(
    workspaceId: string,
    note: ChatManualNoteRow,
    memberNames: Map<string, string>,
  ) {
    let summary = '';
    try {
      summary = this.crypto.decryptSecret(workspaceId, note.summary_cipher, MANUAL_NOTE_SUMMARY_PURPOSE);
    } catch {
      summary = '[补记摘要暂不可读取]';
    }
    return {
      id: note.id,
      actorUserId: note.actor_user_id,
      actorDisplayName: memberNames.get(note.actor_user_id) ?? '空间成员',
      occurredAt: note.occurred_at.toISOString(),
      summary,
      reconciledMessageId: note.reconciled_message_id ?? null,
      createdAt: note.created_at.toISOString(),
    };
  }

  private async fetchUpstreamMessagesForPage(
    workspaceId: string, conversation: ChatConversationRow, page: ChatMessageRow[],
  ): Promise<Record<string, unknown>[]> {
    if (page.length === 0) return [];
    const wanted = new Set<number>();
    for (const row of page) {
      const id = positiveInteger(row.chatwoot_message_id);
      if (id) wanted.add(id);
    }
    if (wanted.size === 0) return [];
    const client = this.requireChatwoot();
    const context = await this.chat.accountChatContext(workspaceId);
    const collected = await collectPages(wanted, before => client.conversationMessages(
      context.accountId, context.token, Number(conversation.chatwoot_conversation_id), before,
    ));
    return [...wanted].map((id) => collected.get(id)).filter((row) => row !== undefined);
  }

  private requireChatwoot(): ChatwootClient {
    if (!this.chatwoot) {
      throw new ServiceUnavailableException({ error: { code: 'CHATWOOT_NOT_CONFIGURED', message: '聊天服务未配置' } });
    }
    return this.chatwoot;
  }

  private attachmentUnavailable(): ServiceUnavailableException {
    return new ServiceUnavailableException({ error: { code: 'CHAT_ATTACHMENT_UNAVAILABLE', message: '附件暂不可用' } });
  }
}

function parseFilter(value: unknown): 'all' | 'unread' | 'awaiting' | 'issue' {
  if (value === 'unread' || value === 'awaiting' || value === 'issue') return value;
  return 'all';
}

function looksLikeRawIdentifier(name: string): boolean {
  return /@(?:s\.whatsapp\.net|c\.us|lid)$/iu.test(name) || /^\+?[0-9\s\-*()]{5,}$/u.test(name);
}

function clampLimit(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1) return defaultLimit;
  return Math.min(parsed, maxLimit);
}

function parseConversationCursor(value: unknown): { updatedAtText: string; id: string | null } | null {
  if (typeof value !== 'string' || !value) return null;
  const divider = value.indexOf('|');
  const dateText = (divider === -1 ? value : value.slice(0, divider)).trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(dateText)) {
    const fallback = new Date(dateText);
    if (Number.isNaN(fallback.getTime())) return null;
    const id = divider === -1 ? null : value.slice(divider + 1);
    return { updatedAtText: fallback.toISOString(), id: id && /^[0-9a-f-]{36}$/i.test(id) ? id : null };
  }
  if (Number.isNaN(new Date(dateText).getTime())) return null;
  const id = divider === -1 ? null : value.slice(divider + 1);
  return { updatedAtText: dateText, id: id && /^[0-9a-f-]{36}$/i.test(id) ? id : null };
}

function encodeConversationCursor(row: ChatConversationRow | null): string | null {
  if (!row) return null;
  const timestamp = row.sort_at_cursor || row.updated_at_cursor || (row.last_message_at ?? row.updated_at).toISOString();
  return `${timestamp}|${row.id}`;
}

function parseMessageCursor(value: unknown): { sortAtText: string; id: string | null } | null {
  if (typeof value !== 'string' || !value) return null;
  const divider = value.indexOf('|');
  const dateText = (divider === -1 ? value : value.slice(0, divider)).trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(dateText)) {
    const date = new Date(dateText);
    if (Number.isNaN(date.getTime())) return null;
    const id = divider === -1 ? null : value.slice(divider + 1);
    return { sortAtText: date.toISOString(), id: id && /^[0-9a-f-]{36}$/i.test(id) ? id : null };
  }
  if (Number.isNaN(new Date(dateText).getTime())) return null;
  const id = divider === -1 ? null : value.slice(divider + 1);
  return { sortAtText: dateText, id: id && /^[0-9a-f-]{36}$/i.test(id) ? id : null };
}

function encodeMessageCursor(row: ChatMessageRow | null): string | null {
  if (!row) return null;
  const timestamp = row.sort_at_cursor || (row.sent_at ?? row.created_at).toISOString();
  return `${timestamp}|${row.id}`;
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function maskPhoneDigits(digits: string | null): string | null {
  if (!digits) return null;
  if (digits.length <= 4) return `+${'*'.repeat(digits.length)}`;
  if (digits.length <= 7) return `+${digits.slice(0, 2)}***${digits.slice(-2)}`;
  return `+${digits.slice(0, 2)}***${digits.slice(-4)}`;
}
