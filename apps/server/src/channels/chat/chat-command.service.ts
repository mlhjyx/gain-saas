import { ContentEvidenceService, draftReference } from '../../content-evidence/content-evidence.service.js';
import { commandContentPurpose } from './chat-command-recipient.js';
import { createHash, randomUUID } from 'node:crypto';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { ChatPeerResolverService, ChatPeerResolutionError } from './chat-peer-resolver.service.js';
import { ChannelChatStagingStorage } from './channel-chat-staging.storage.js';
import { ChatCommandRepository, type ChatCommandAttachmentInput } from './chat-command.repository.js';

const MAX_TEXT_CODE_POINTS = 20_000;
const MAX_ATTACHMENTS = 3;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS_TOTAL_BYTES = 20 * 1024 * 1024;
const MIME_TYPES: Record<string, { magic: (bytes: Buffer) => boolean }> = {
  'image/jpeg': { magic: (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) },
  'image/png': { magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/webp': { magic: (b) => b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP' },
  'image/gif': { magic: (b) => /^GIF8[79]a$/u.test(b.subarray(0, 6).toString('ascii')) },
  'application/pdf': { magic: (b) => b.subarray(0, 5).toString('ascii') === '%PDF-' },
  'application/zip': { magic: (b) => b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': { magic: (b) => b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { magic: (b) => b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': { magic: (b) => b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) },
  'text/plain': { magic: (b) => !b.includes(0) },
  'text/csv': { magic: (b) => !b.includes(0) },
};

export type ChatCommandActor = { workspaceId: string; userId: string };

export type SubmitResult = { commandId: string; replayed: boolean };

type ParsedAttachment = { filename: string; mimeType: string; bytes: Buffer; sha256: string };

@Injectable()
export class ChatCommandService {
  private readonly logger = new Logger(ChatCommandService.name);

  constructor(
    private readonly evidence: ContentEvidenceService,
    private readonly repository: ChatCommandRepository,
    private readonly peers: ChatPeerResolverService,
    private readonly staging: ChannelChatStagingStorage,
    private readonly crypto: PiiCryptoService,
  ) {}

  async submit(actor: ChatCommandActor, conversationId: string, rawBody: unknown, idempotencyKey: string): Promise<SubmitResult> {
    if (!idempotencyKey || idempotencyKey.length > 200) throw error(400, 'IDEMPOTENCY_KEY_REQUIRED', '缺少或非法的 Idempotency-Key');
    const conversation = await this.repository.conversationForWrite(actor.workspaceId, conversationId);
    if (!conversation) throw error(404, 'CHAT_CONVERSATION_NOT_FOUND', '会话不存在或不可发送');
    if (conversation.account_status !== 'connected') throw error(409, 'CHAT_NOT_CONNECTED', '个人 WhatsApp 设备未连接');

    const { content, attachments } = parsePayload(rawBody);
    const reference = draftReference(rawBody);
    const requestHash = hashRequest(content, attachments, reference);
    const existing = await this.repository.findByIdempotency(actor.workspaceId, idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) throw error(409, 'IDEMPOTENCY_KEY_REUSED', '相同幂等键不能用于不同内容');
      if (existing.conversationId !== conversationId) throw error(409, 'IDEMPOTENCY_KEY_REUSED', '相同幂等键不能用于不同会话');
      return { commandId: existing.id, replayed: true };
    }
    let resolved;
    try {
      resolved = await this.peers.resolve(actor.workspaceId, conversationId);
    } catch (failure) {
      if (failure instanceof ChatPeerResolutionError) {
        if (failure.code === 'CHANNEL_DNC_UNAVAILABLE') throw error(503, failure.code, '禁联状态无法确认');
        if (failure.code === 'CHANNEL_DNC_SUPPRESSED') throw error(409, failure.code, '该对端已禁联');
      }
      throw error(409, 'CHANNEL_PEER_UNRESOLVED', '无法确认会话接收号码，禁止发送');
    }
    if (conversation.channel_account_id !== resolved.channelAccountId ||
        Number(conversation.connection_generation) !== resolved.generation) {
      throw error(409, 'CHANNEL_PEER_UNRESOLVED', '会话连接已改变');
    }
    if (attachments.length && !this.staging.configured) throw error(503, 'CHAT_STAGING_UNAVAILABLE', '附件暂存暂不可用');

    const commandId = randomUUID();
    await this.evidence.bind(actor, {
      purpose: 'whatsapp', id: commandId, text: content, target: commandContentPurpose(commandId, conversationId, resolved),
      attachments: attachments.map(file => file.sha256),
    }, reference);
    const contentCipher = this.crypto.encryptSecret(
      actor.workspaceId, content, commandContentPurpose(commandId, conversationId, resolved),
    ).ciphertext;
    const uploaded: Array<{ attachment: ChatCommandAttachmentInput; objectKey: string }> = [];
    try {
      for (const attachment of attachments) {
        const attachmentId = randomUUID();
        const objectKey = await this.staging.put(
          actor.workspaceId, commandId, attachmentId, attachment.bytes, attachment.mimeType, attachment.sha256,
        );
        uploaded.push({
          objectKey,
          attachment: {
            id: attachmentId, objectKey, filename: attachment.filename,
            mimeType: attachment.mimeType, byteLength: attachment.bytes.length, sha256: attachment.sha256,
          },
        });
      }
      await this.repository.insertCommand({
        workspaceId: actor.workspaceId,
        commandId,
        conversationId,
        actorId: actor.userId,
        idempotencyKey,
        requestHash,
        contentCipher,
        connectionGeneration: resolved.generation,
        attachments: uploaded.map((entry) => entry.attachment),
      });
      return { commandId, replayed: false };
    } catch (errorValue) {
      // 命令事务未成立：删除已上传对象；删除失败写入持久清理债务。
      for (const entry of uploaded) {
        try {
          await this.staging.deleteObject(actor.workspaceId, entry.objectKey);
        } catch {
          await this.repository.recordStagingOrphan({
            workspaceId: actor.workspaceId, commandId, objectKey: entry.objectKey,
            reason: 'transaction_failed', errorCode: 'CHAT_STAGING_DELETE_FAILED',
          }).catch(() => undefined);
        }
      }
      if (isUniqueViolation(errorValue)) {
        const raced = await this.repository.findByIdempotency(actor.workspaceId, idempotencyKey);
        if (raced && raced.requestHash === requestHash && raced.conversationId === conversationId) {
          return { commandId: raced.id, replayed: true };
        }
        throw error(409, 'IDEMPOTENCY_KEY_REUSED', '相同幂等键不能用于不同内容');
      }
      this.logger.warn('聊天命令受理失败');
      throw error(503, 'CHAT_COMMAND_UNAVAILABLE', '聊天命令暂不可用');
    }
  }

  async status(actor: ChatCommandActor, commandId: string) {
    if (!/^[0-9a-f-]{36}$/i.test(commandId)) throw error(404, 'CHAT_COMMAND_NOT_FOUND', '命令不存在');
    const command = await this.repository.commandById(actor.workspaceId, commandId);
    if (!command) throw error(404, 'CHAT_COMMAND_NOT_FOUND', '命令不存在');
    return {
      id: command.id,
      conversationId: command.conversation_id,
      status: command.status,
      errorCode: command.error_code,
      createdAt: command.created_at.toISOString(),
      resourceVersion: Number(command.resource_version),
    };
  }
}


function parsePayload(raw: unknown): { content: string; attachments: ParsedAttachment[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw error(400, 'CHAT_COMMAND_INVALID', '请求体必须是对象');
  const record = raw as Record<string, unknown>;
  const content = typeof record.content === 'string' ? record.content : '';
  if ([...content].length > MAX_TEXT_CODE_POINTS) throw error(400, 'CHAT_COMMAND_TEXT_TOO_LONG', '文字超过 20000 字符');
  const input = record.attachments;
  if (input !== undefined && !Array.isArray(input)) throw error(400, 'CHAT_ATTACHMENTS_INVALID', '附件必须是数组');
  const list = Array.isArray(input) ? input : [];
  if (list.length > MAX_ATTACHMENTS) throw error(400, 'CHAT_ATTACHMENTS_TOO_MANY', '最多三个附件');
  let total = 0;
  const attachments: ParsedAttachment[] = list.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw error(400, 'CHAT_ATTACHMENTS_INVALID', '附件格式非法');
    const attachment = entry as Record<string, unknown>;
    const mimeType = typeof attachment.mimeType === 'string' ? attachment.mimeType.toLowerCase() : '';
    const rule = MIME_TYPES[mimeType];
    if (!rule) throw error(400, 'CHAT_ATTACHMENT_TYPE_INVALID', '不支持的附件类型');
    const filename = typeof attachment.filename === 'string' ? attachment.filename : '';
    if (!filename || filename.length > 120 || /[\\/\u0000-\u001f]/u.test(filename)) {
      throw error(400, 'CHAT_ATTACHMENT_FILENAME_INVALID', '附件文件名非法');
    }
    const data = typeof attachment.dataBase64 === 'string' ? attachment.dataBase64 : '';
    if (!data || !/^[A-Za-z0-9+/]*={0,2}$/u.test(data) || data.length % 4 !== 0) {
      throw error(400, 'CHAT_ATTACHMENT_CONTENT_INVALID', '附件内容不是合法 base64');
    }
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_BYTES) throw error(400, 'CHAT_ATTACHMENT_TOO_LARGE', '单个附件超过 10 MiB');
    total += bytes.length;
    if (total > MAX_ATTACHMENTS_TOTAL_BYTES) throw error(400, 'CHAT_ATTACHMENTS_TOTAL_TOO_LARGE', '附件合计超过 20 MiB');
    if (!rule.magic(bytes)) throw error(400, 'CHAT_ATTACHMENT_CONTENT_INVALID', '附件实际内容与类型不符');
    return { filename, mimeType, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  if (!content.trim() && !attachments.length) throw error(400, 'CHAT_COMMAND_EMPTY', '消息内容和附件不能同时为空');
  return { content, attachments };
}

function hashRequest(content: string, attachments: ParsedAttachment[], evidenceDraftId?: string): string {
  return createHash('sha256').update(JSON.stringify({
    content, evidenceDraftId,
    attachments: attachments.map((attachment) => ({
      filename: attachment.filename, mimeType: attachment.mimeType, sha256: attachment.sha256,
    })),
  })).digest('hex');
}

function peerE164(sender: string | null): string | null {
  if (!sender) return null;
  const digits = sender.replace(/@.*$/u, '').replace(/\D/gu, '');
  return /^[1-9]\d{6,14}$/u.test(digits) ? '+' + digits : null;
}

function error(status: number, code: string, message: string): HttpException {
  return new HttpException({ error: { code, message } }, status);
}

function isUniqueViolation(value: unknown): boolean {
  return Boolean(value) && typeof value === 'object' && (value as { code?: unknown }).code === '23505';
}
