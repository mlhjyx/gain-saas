import { Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { normalizePhoneDigits } from '@gain-saas/shared';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { ChatProvisioningService } from './chat-provisioning.service.js';
import { ChatReadRepository, type ChatConversationRow, type ChatMessageRow } from './chat-read.repository.js';
import { CHANNEL_CHATWOOT_CLIENT, ChatwootClient } from './chatwoot-client.js';

const attachmentUrlPurpose = 'channels:chat:attachment-url';
const defaultLimit = 20;
const maxLimit = 100;
const maxAttachmentBytes = 20 * 1024 * 1024;

export type ChatAttachmentStream = {
  body: Buffer;
  contentType: string;
  filename: string;
  contentLength: number;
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
    @Inject(CHANNEL_CHATWOOT_CLIENT) private readonly chatwoot: ChatwootClient | null,
    @Inject(CHANNEL_CONFIG) config: ChannelConfig,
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

  async listConversations(workspaceId: string, query: { limit?: unknown; before?: unknown }) {
    const limit = clampLimit(query.limit);
    const before = parseConversationCursor(query.before);
    const rows = await this.repository.listConversations(workspaceId, limit + 1, before);
    const page = rows.slice(0, limit);
    return {
      conversations: page.map(conversationView),
      nextCursor: rows.length > limit ? encodeConversationCursor(page[page.length - 1] ?? null) : null,
    };
  }

  /** S-114：查询当前工作空间内是否存在与目标号码严格一致的已核实来询 WhatsApp 原会话。 */
  async findVerifiedInboundWhatsapp(
    workspaceId: string,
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
    try {
      const match = await this.repository.findVerifiedInboundWhatsapp(workspaceId, { leadId, phoneDigits });
      if (!match) return empty;
      const masked = maskPhoneDigits(match.inboundPhoneDigits);
      if (match.matchedByPhone && phoneDigits && match.inboundPhoneDigits === phoneDigits) {
        return {
          verified: true,
          phoneMatched: true,
          conversationId: match.conversationId,
          inboundPhoneDigits: match.inboundPhoneDigits,
          inboundPhoneMasked: masked,
          lastInboundAt: match.lastInboundAt.toISOString(),
          mismatchReason: null,
        };
      }
      // 线索关联到了原会话，但来信号码与当前选中号码不一致（或未记录来信号码）：
      // 严禁放行对未联系号码发起 wa.me，仅返回原会话 ID 与脱敏号码提示。
      return {
        verified: false,
        phoneMatched: false,
        conversationId: match.conversationId,
        inboundPhoneDigits: null,
        inboundPhoneMasked: masked,
        lastInboundAt: match.lastInboundAt.toISOString(),
        mismatchReason: match.inboundPhoneDigits ? 'PHONE_MISMATCH' : 'NO_INBOUND_PHONE',
      };
    } catch {
      return empty;
    }
  }

  async listMessages(workspaceId: string, conversationId: string, query: { limit?: unknown; before?: unknown }) {
    const conversation = await this.repository.getConversation(workspaceId, conversationId);
    if (!conversation) throw new NotFoundException({ error: { code: 'CHAT_CONVERSATION_NOT_FOUND', message: '会话不存在' } });
    const limit = clampLimit(query.limit);
    const before = parseMessageCursor(query.before);
    const rows = await this.repository.listMessages(workspaceId, conversationId, limit + 1, before);
    const page = rows.slice(0, limit);
    const attachments = await this.repository.listAttachments(workspaceId, page.map((message) => message.id));
    const attachmentsByMessage = new Map<string, typeof attachments>();
    for (const attachment of attachments) {
      const list = attachmentsByMessage.get(attachment.message_id) ?? [];
      list.push(attachment);
      attachmentsByMessage.set(attachment.message_id, list);
    }
    // CH-R05：按本页本地消息 ID 向上游定位正文，避免只取 Chatwoot 最新窗口。
    const upstreamMessages = await this.fetchUpstreamMessagesForPage(workspaceId, conversation, page).catch(() => []);
    const upstreamById = new Map(upstreamMessages.map((message) => [String(message.id), message]));
    return {
      conversation: conversationView(conversation),
      messages: page.map((message) => messageView(
        message,
        upstreamById.get(message.chatwoot_message_id),
        attachmentsByMessage.get(message.id) ?? [],
      )),
      nextCursor: rows.length > limit ? encodeMessageCursor(page[page.length - 1] ?? null) : null,
    };
  }

  async readAttachment(
    workspaceId: string,
    conversationId: string,
    messageId: string,
    attachmentId: string,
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
        headers: { accept: attachment.mime_type ?? 'application/octet-stream' },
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
      return {
        body,
        contentType: response.headers.get('content-type') ?? attachment.mime_type ?? 'application/octet-stream',
        filename: safeFilename(attachment.mime_type, attachment.chatwoot_attachment_id),
        contentLength: body.length,
      };
    }
    throw this.attachmentUnavailable();
  }

  private async fetchUpstreamMessagesForPage(
    workspaceId: string, conversation: ChatConversationRow, page: ChatMessageRow[],
  ): Promise<Record<string, unknown>[]> {
    if (page.length === 0) return [];
    const wanted = new Map<number, string>();
    for (const row of page) {
      const id = Number(row.chatwoot_message_id);
      if (Number.isSafeInteger(id) && id > 0) wanted.set(id, row.chatwoot_message_id);
    }
    if (wanted.size === 0) return [];
    const client = this.requireChatwoot();
    const context = await this.chat.accountChatContext(workspaceId);
    const collected = new Map<number, Record<string, unknown>>();
    let beforeId: number | undefined;
    const seenBefore = new Set<number>();
    for (let iteration = 0; iteration < 12; iteration += 1) {
      const batch = await client.conversationMessages(
        context.accountId, context.token, Number(conversation.chatwoot_conversation_id), beforeId,
      );
      if (batch.length === 0) break;
      let added = 0;
      for (const row of batch) {
        const id = positiveInteger(row.id);
        if (!id) continue;
        if (!collected.has(id)) { collected.set(id, row); added += 1; }
      }
      if (wanted.size > 0 && [...wanted.keys()].every((id) => collected.has(id))) break;
      const missing = [...wanted.keys()].filter((id) => !collected.has(id));
      const candidate = missing.length ? Math.max(...missing) : Math.min(...batch.map((row) => positiveInteger(row.id) ?? 0).filter(Boolean));
      if (!Number.isSafeInteger(candidate) || candidate <= 0 || seenBefore.has(candidate)) break;
      seenBefore.add(candidate);
      beforeId = candidate;
      if (!added) break;
    }
    return wanted.size ? [...wanted.keys()].flatMap((id) => collected.get(id) ? [collected.get(id)!] : []) : [];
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

function conversationView(row: ChatConversationRow) {
  return {
    id: row.id,
    channelAccountId: row.channel_account_id,
    channelDisplayName: row.channel_display_name ?? null,
    connectionStatus: row.channel_status ?? 'unknown',
    status: row.status,
    resourceVersion: Number(row.resource_version),
    lastMessageAt: row.last_message_at?.toISOString() ?? null,
    updatedAt: row.updated_at.toISOString(),
  };
}

function messageView(
  row: ChatMessageRow,
  upstream: Record<string, unknown> | undefined,
  attachments: Array<{ id: string; chatwoot_attachment_id: string; mime_type: string | null; file_size: string | null }>,
) {
  const upstreamAttachments = Array.isArray(upstream?.attachments) ? upstream.attachments as Array<Record<string, unknown>> : [];
  const byUpstreamId = new Map(attachments.map((attachment) => [attachment.chatwoot_attachment_id, attachment]));
  const mergedAttachments = upstreamAttachments.flatMap((attachment) => {
    const local = byUpstreamId.get(String(attachment.id));
    if (!local) return [];
    return [{
      id: local.id,
      mimeType: local.mime_type ?? (typeof attachment.file_type === 'string' ? attachment.file_type : null),
      fileSize: local.file_size === null ? null : Number(local.file_size),
      filename: typeof attachment.file_name === 'string' ? attachment.file_name : null,
    }];
  });
  if (upstreamAttachments.length === 0) {
    for (const local of attachments) {
      mergedAttachments.push({
        id: local.id,
        mimeType: local.mime_type,
        fileSize: local.file_size === null ? null : Number(local.file_size),
        filename: null,
      });
    }
  }
  return {
    id: row.id,
    direction: row.direction,
    status: row.delivery_status,
    content: typeof upstream?.content === 'string' ? upstream.content : null,
    contentStatus: upstream ? 'available' : 'unavailable',
    contentRetryable: !upstream,
    createdAt: (row.sent_at ?? row.created_at).toISOString(),
    resourceVersion: Number(row.resource_version),
    attachments: mergedAttachments,
  };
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
  const timestamp = row.updated_at_cursor || row.updated_at.toISOString();
  return `${timestamp}|${row.id}`;
}

function parseMessageCursor(value: unknown): { createdAt: Date; id: string | null } | null {
  if (typeof value !== 'string' || !value) return null;
  const divider = value.indexOf('|');
  const dateText = divider === -1 ? value : value.slice(0, divider);
  const date = new Date(dateText);
  if (Number.isNaN(date.getTime())) return null;
  const id = divider === -1 ? null : value.slice(divider + 1);
  return { createdAt: date, id: id && /^[0-9a-f-]{36}$/i.test(id) ? id : null };
}

function encodeMessageCursor(row: ChatMessageRow | null): string | null {
  if (!row) return null;
  return `${row.created_at.toISOString()}|${row.id}`;
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function safeFilename(mimeType: string | null, upstreamId: string): string {
  const extension = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp'
    : mimeType === 'image/gif' ? 'gif' : mimeType === 'application/pdf' ? 'pdf' : 'jpg';
  return 'attachment-' + upstreamId.replace(/[^0-9]/g, '').slice(0, 20) + '.' + extension;
}

function maskPhoneDigits(digits: string | null): string | null {
  if (!digits) return null;
  if (digits.length <= 4) return `+${'*'.repeat(digits.length)}`;
  if (digits.length <= 7) return `+${digits.slice(0, 2)}***${digits.slice(-2)}`;
  return `+${digits.slice(0, 2)}***${digits.slice(-4)}`;
}
