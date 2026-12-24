import { outgoingEnvelope } from './inbox-privacy.js';
import { createHash, randomUUID } from 'node:crypto';
import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { digest, draftReference } from '../../content-evidence/content-evidence.service.js';
import {
  computeRecipientBindingHash,
  normalizeDeliveryLineEndings,
  WhatsappContentGuardService,
} from '../../content-evidence/whatsapp-content-guard.js';
import { PurchaseQuoteService } from '../../purchases/purchase-quote.service.js';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import {
  inspectAttachmentBytes,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_CHAT_ATTACHMENTS,
  MAX_CHAT_TOTAL_ATTACHMENT_BYTES,
} from './chat-attachment-policy.js';
import { commandContentPurpose } from './chat-command-recipient.js';
import { ChatPeerResolverService, ChatPeerResolutionError } from './chat-peer-resolver.service.js';
import { ChannelChatStagingStorage } from './channel-chat-staging.storage.js';
import { ChatCommandRepository, type ChatCommandAttachmentInput } from './chat-command.repository.js';
import { resolveConsistentPeerCanonicalKey } from './chat-peer-identity.js';
import { ChatProvisioningService } from './chat-provisioning.service.js';
import { CHANNEL_CHATWOOT_CLIENT, ChatwootClient } from './chatwoot-client.js';

const MAX_TEXT_CODE_POINTS = 20_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export type ChatCommandActor = { workspaceId: string; userId: string };

export type SubmitResult = {
  commandId: string;
  replayed: boolean;
  replyMode: 'standard' | 'clarification' | 'evidence_draft' | 'quote';
  quoteDispatchId?: string;
};

type AttachmentMeta = { filename: string; mimeType: string; byteLength: number; sha256: string };
type ParsedAttachment = { filename: string; mimeType: string; bytes: Buffer; sha256: string };

type ParsedCommandPayload = {
  content: string;
  attachments: ParsedAttachment[];
  quoteVersionId?: string;
  quotedSourceMessageId?: string;
  useQuoteAttachments: boolean;
};

@Injectable()
export class ChatCommandService {
  private readonly logger = new Logger(ChatCommandService.name);

  constructor(
    private readonly whatsappGuard: WhatsappContentGuardService,
    private readonly purchaseQuotes: PurchaseQuoteService,
    private readonly repository: ChatCommandRepository,
    private readonly peers: ChatPeerResolverService,
    private readonly staging: ChannelChatStagingStorage,
    private readonly crypto: PiiCryptoService,
    private readonly chat: ChatProvisioningService,
    @Inject(CHANNEL_CHATWOOT_CLIENT) private readonly chatwoot: ChatwootClient | null,
  ) {}

  async submit(
    actor: ChatCommandActor & { jti: string },
    conversationId: string,
    rawBody: unknown,
    idempotencyKey: string,
  ): Promise<SubmitResult> {
    if (!idempotencyKey || idempotencyKey.length > 200) {
      throw error(400, 'IDEMPOTENCY_KEY_REQUIRED', '缺少或非法的 Idempotency-Key');
    }
    await this.whatsappGuard.assertActiveWorkspaceMember(actor.workspaceId, actor.userId);
    const conversation = await this.repository.conversationForWrite(actor.workspaceId, conversationId);
    if (!conversation) throw error(404, 'CHAT_CONVERSATION_NOT_FOUND', '会话不存在或不可发送');
    if (conversation.account_status !== 'connected') throw error(409, 'CHAT_NOT_CONNECTED', '个人 WhatsApp 设备未连接');

    const parsed = parsePayload(rawBody);
    const reference = draftReference(rawBody);
    if (parsed.useQuoteAttachments && !parsed.quoteVersionId) {
      throw error(400, 'CHAT_QUOTE_VERSION_REQUIRED', '使用报价附件时必须指定单客报价版本');
    }

    // Only a matching existing command may use read-only metadata for the replay digest.
    // The existing branch below never enqueues a send or decrypts quote attachments.
    const existing = await this.repository.findByIdempotency(actor.workspaceId, idempotencyKey);
    let quoteAttachmentMetas: AttachmentMeta[] = [];
    if (parsed.quoteVersionId) {
      const replay = existing && sameUuid(existing.actorId, actor.userId) &&
        sameUuid(existing.conversationId, conversationId) && sameUuid(existing.quoteVersionId, parsed.quoteVersionId);
      const inspectedQuote = await this.purchaseQuotes.inspectQuoteAttachmentsForSubmit(
        actor,
        parsed.quoteVersionId,
        replay ? 'replay' : 'submit',
      );
      if (parsed.useQuoteAttachments) {
        quoteAttachmentMetas = inspectedQuote.attachments;
      }
    }

    const attachmentMetas: AttachmentMeta[] = [
      ...quoteAttachmentMetas,
      ...parsed.attachments.map((file) => ({
        filename: file.filename,
        mimeType: file.mimeType,
        byteLength: file.bytes.length,
        sha256: file.sha256,
      })),
    ];
    if (parsed.useQuoteAttachments) {
      if (attachmentMetas.length > MAX_CHAT_ATTACHMENTS) {
        throw error(400, 'CHAT_ATTACHMENTS_TOO_MANY', `最多 ${MAX_CHAT_ATTACHMENTS} 个附件`);
      }
      let totalBytes = 0;
      for (const file of attachmentMetas) {
        if (!file.byteLength || file.byteLength > MAX_CHAT_ATTACHMENT_BYTES) {
          throw error(400, 'CHAT_ATTACHMENT_TOO_LARGE', '单个附件超过 10 MiB');
        }
        totalBytes += file.byteLength;
        if (totalBytes > MAX_CHAT_TOTAL_ATTACHMENT_BYTES) {
          throw error(400, 'CHAT_ATTACHMENTS_TOTAL_TOO_LARGE', '附件合计超过 20 MiB');
        }
      }
    }

    if (!parsed.content.trim() && attachmentMetas.length === 0) {
      throw error(400, 'CHAT_COMMAND_EMPTY', '消息内容和附件不能同时为空');
    }

    const requestHash = hashRequest({
      actorId: actor.userId,
      content: parsed.content,
      attachments: attachmentMetas,
      evidenceDraftId: reference,
      quoteVersionId: parsed.quoteVersionId,
      quotedSourceMessageId: parsed.quotedSourceMessageId,
      useQuoteAttachments: parsed.useQuoteAttachments,
    });

    if (existing) {
      if (
        !sameUuid(existing.actorId, actor.userId) ||
        existing.requestHash !== requestHash ||
        !sameUuid(existing.conversationId, conversationId)
      ) {
        throw error(409, 'IDEMPOTENCY_KEY_REUSED', '相同幂等键不能用于不同内容');
      }
      if (existing.replyMode === 'quote' || existing.quoteVersionId || existing.quoteDispatchId) {
        if (!sameUuid(existing.quoteVersionId, parsed.quoteVersionId ?? null)) {
          throw error(409, 'IDEMPOTENCY_KEY_REUSED', '相同幂等键不能用于不同内容');
        }
        await this.whatsappGuard.assertCanReadCommandStatus(actor, {
          actorId: existing.actorId,
          replyMode: existing.replyMode,
          quoteVersionId: existing.quoteVersionId,
          quoteDispatchId: existing.quoteDispatchId,
        });
      }
      if (existing.quoteDispatchId) {
        await this.reconcileQuoteDispatchOnReplay(
          actor.workspaceId,
          existing.id,
          existing.quoteDispatchId,
        );
      }
      return {
        commandId: existing.id,
        replayed: true,
        replyMode: existing.replyMode as SubmitResult['replyMode'],
        ...(existing.quoteDispatchId ? { quoteDispatchId: existing.quoteDispatchId } : {}),
      };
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

    // A4：核实引用的同会话入站客户原话（服务端读取真实正文，不信任前端伪造引用）。
    let verifiedQuotedClientText: string | null = null;
    if (parsed.quotedSourceMessageId) {
      const quotedMsg = await this.repository.getIncomingMessageForQuote(
        actor.workspaceId,
        conversationId,
        parsed.quotedSourceMessageId,
      );
      if (!quotedMsg) {
        throw error(404, 'CHAT_QUOTED_MESSAGE_NOT_FOUND', '引用的客户消息不存在或不属于当前会话入站消息');
      }
      if (this.chatwoot) {
        try {
          const chatCtx = await this.chat.accountChatContext(actor.workspaceId);
          const upstream = await this.chatwoot.findMessageById(
            chatCtx.accountId,
            chatCtx.token,
            Number(quotedMsg.chatwoot_conversation_id),
            Number(quotedMsg.chatwoot_message_id),
          );
          if (typeof upstream?.content === 'string' && upstream.content.trim()) {
            verifiedQuotedClientText = upstream.content;
          }
        } catch {
          // 读取失败时保守视为未核实原话，不放松校验
          verifiedQuotedClientText = null;
        }
      }
    }

    if (attachmentMetas.length && !this.staging.configured) {
      throw error(503, 'CHAT_STAGING_UNAVAILABLE', '附件暂存暂不可用');
    }

    const commandId = randomUUID();
    const target = commandContentPurpose(commandId, conversationId, resolved);
    const attachmentSha256s = attachmentMetas.map((file) => file.sha256);

    const peerCanonicalKey = resolveConsistentPeerCanonicalKey({
      primaryPnJid: conversation.primary_pn_jid,
      primaryLidJid: conversation.primary_lid_jid,
      personalSender: conversation.peer_identifier,
      resolvedSendAddress: resolved.sendAddress,
      resolvedRawAddress: resolved.rawAddress,
      conversationId,
    });
    const recipientBindingHash = computeRecipientBindingHash({
      workspaceId: actor.workspaceId,
      conversationId,
      peerCanonicalKey,
    });

    // A4 统一授权（澄清放行、特价阻断、单客报价绑定校验、产品事实核准稿、附件提及一致性）。
    // 在完整权限与状态授权通过之前绝不解密任何报价附件密文。
    const guardResult = await this.whatsappGuard.authorizeBeforeSubmit({
      workspaceId: actor.workspaceId,
      actorUserId: actor.userId,
      commandId,
      text: parsed.content,
      target,
      attachmentsMeta: attachmentSha256s,
      uploadedAttachments: parsed.attachments, // Quote files are checked on decryption.
      attachmentCount: attachmentMetas.length,
      attachmentSha256s,
      evidenceDraftId: reference,
      quoteBinding: parsed.quoteVersionId
        ? {
            quoteVersionId: parsed.quoteVersionId,
            conversationId,
            recipientBindingHash,
            attachmentSha256s,
          }
        : undefined,
      verifiedQuotedClientText,
    });

    // 仅在全部权限、状态、正文及附件清单校验通过后，才从主库解密报价专属附件并校验合并上限。
    let attachments: ParsedAttachment[] = [...parsed.attachments];
    if (parsed.useQuoteAttachments) {
      const quoteFiles = await this.purchaseQuotes.readQuoteAttachmentForSend(
        actor,
        parsed.quoteVersionId!,
      );
      if (
        quoteFiles.length !== quoteAttachmentMetas.length ||
        quoteFiles.some((file, idx) => file.sha256 !== quoteAttachmentMetas[idx]!.sha256)
      ) {
        throw error(409, 'WHATSAPP_QUOTE_ATTACHMENT_MISMATCH', '报价附件清单与授权快照不一致，请刷新后重试');
      }
      attachments = [
        ...quoteFiles.map((file) => ({
          filename: file.filename,
          mimeType: file.mimeType,
          bytes: file.bytes,
          sha256: file.sha256,
        })),
        ...attachments,
      ];
    }

    // 若为单客报价发送，先在主库按幂等键登记 prepared 意图，再写渠道命令并回填 channelCommandId。
    let quoteDispatchId: string | null = null;
    if (parsed.quoteVersionId) {
      const actualBodyHash = digest(normalizeDeliveryLineEndings(parsed.content));
      const attachmentManifestHash = digest(attachmentSha256s);

      const prepared = await this.whatsappGuard.prepareQuoteDispatch({
        workspaceId: actor.workspaceId,
        actorUserId: actor.userId,
        quoteVersionId: parsed.quoteVersionId,
        conversationId,
        channelAccountId: resolved.channelAccountId,
        connectionGeneration: resolved.generation,
        recipientBindingHash,
        actualBodyHash,
        attachmentManifestHash,
        evidenceDraftId: reference ?? null,
        idempotencyKey,
        requestDigest: requestHash,
      });
      if (prepared.existingChannelCommandId) {
        return {
          commandId: prepared.existingChannelCommandId,
          replayed: true,
          replyMode: 'quote',
          quoteDispatchId: prepared.dispatchId,
        };
      }
      quoteDispatchId = prepared.dispatchId;
    }

    const contentCipher = this.crypto.encryptSecret(
      actor.workspaceId,
      parsed.content,
      target,
    ).ciphertext;

    const uploaded: Array<{ attachment: ChatCommandAttachmentInput; objectKey: string }> = [];
    let inserted = false;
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
      await this.whatsappGuard.withLiveCommandSession(actor, async () => {
        await this.repository.insertCommand({
          workspaceId: actor.workspaceId,
          commandId,
          conversationId,
          actorId: actor.userId,
          idempotencyKey,
          requestHash,
          contentCipher,
          connectionGeneration: resolved.generation,
          replyMode: guardResult.replyMode,
          quoteVersionId: parsed.quoteVersionId ?? null,
          quoteDispatchId,
          quotedSourceMessageId: parsed.quotedSourceMessageId ?? null,
          attachments: uploaded.map((entry) => entry.attachment),
        });
        inserted = true;
      }, parsed.quoteVersionId);
      if (quoteDispatchId) {
        await this.whatsappGuard.attachCommandToQuoteDispatch({
          workspaceId: actor.workspaceId,
          dispatchId: quoteDispatchId,
          channelCommandId: commandId,
        }).catch((err) => {
          this.logger.warn('报价发送记录回填命令 ID 失败 ' + (err instanceof Error ? err.message : ''));
        });
      }
      return {
        commandId,
        replayed: false,
        replyMode: guardResult.replyMode,
        ...(quoteDispatchId ? { quoteDispatchId } : {}),
      };
    } catch (errorValue) {
      // A late failure of the main DB read transaction cannot undo a committed channel INSERT.
      if (inserted) throw error(503, 'CHAT_COMMAND_UNAVAILABLE', '请先使用原请求核对受理结果');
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
      if (errorValue instanceof HttpException) throw errorValue;
      if (isUniqueViolation(errorValue)) {
        const raced = await this.repository.findByIdempotency(actor.workspaceId, idempotencyKey);
        if (
          raced &&
          sameUuid(raced.actorId, actor.userId) &&
          raced.requestHash === requestHash &&
          sameUuid(raced.conversationId, conversationId)
        ) {
          if (raced.replyMode === 'quote' || raced.quoteVersionId || raced.quoteDispatchId) {
            if (!sameUuid(raced.quoteVersionId, parsed.quoteVersionId ?? null)) {
              throw error(409, 'IDEMPOTENCY_KEY_REUSED', '相同幂等键不能用于不同内容');
            }
            await this.whatsappGuard.assertCanReadCommandStatus(actor, {
              actorId: raced.actorId,
              replyMode: raced.replyMode,
              quoteVersionId: raced.quoteVersionId,
              quoteDispatchId: raced.quoteDispatchId,
            });
          }
          if (raced.quoteDispatchId) {
            await this.reconcileQuoteDispatchOnReplay(
              actor.workspaceId,
              raced.id,
              raced.quoteDispatchId,
            );
          }
          return {
            commandId: raced.id,
            replayed: true,
            replyMode: raced.replyMode as SubmitResult['replyMode'],
            ...(raced.quoteDispatchId ? { quoteDispatchId: raced.quoteDispatchId } : {}),
          };
        }
        throw error(409, 'IDEMPOTENCY_KEY_REUSED', '相同幂等键不能用于不同内容');
      }
      this.logger.warn('聊天命令受理失败');
      throw error(503, 'CHAT_COMMAND_UNAVAILABLE', '聊天命令暂不可用');
    }
  }

  async status(actor: ChatCommandActor, commandId: string) {
    if (!/^[0-9a-f-]{36}$/i.test(commandId)) throw error(404, 'CHAT_COMMAND_NOT_FOUND', '命令不存在');
    await this.whatsappGuard.assertActiveMemberForStatusRead(actor);
    const details = await this.repository.commandStatusDetails(actor.workspaceId, commandId);
    if (!details) throw error(404, 'CHAT_COMMAND_NOT_FOUND', '命令不存在');
    const { command, messageId, deliveryStatus, deliveryItems } = details;
    await this.whatsappGuard.assertCanReadCommandStatus(actor, {
      actorId: command.actor_id,
      replyMode: command.reply_mode,
      quoteVersionId: command.quote_version_id,
      quoteDispatchId: command.quote_dispatch_id,
    });
    return {
      id: command.id,
      conversationId: command.conversation_id,
      status: command.status,
      errorCode: command.error_code,
      messageId,
      deliveryStatus,
      replyMode: command.reply_mode,
      quoteVersionId: command.quote_version_id,
      quoteDispatchId: command.quote_dispatch_id,
      deliveryItems: deliveryItems.map((item) => ({
        itemIndex: item.item_index,
        itemKind: item.item_kind,
        filename: item.filename ?? null,
        status: item.status === 'queued' || item.status === 'submitting' ? 'pending' : item.status,
        platformMessageId: item.platform_message_id ?? null,
        errorCode: item.error_code ?? null,
        submittedAt: item.submitted_at?.toISOString() ?? null,
      })),
      createdAt: command.created_at.toISOString(),
      updatedAt: command.updated_at.toISOString(),
      resourceVersion: Number(command.resource_version),
    };
  }

  /**
   * P1-03 幂等重放跨库补偿：先单调补填 channelCommandId，再读取渠道侧最新终态（投递或命令）修复主库报价发送记录。
   */
  private async reconcileQuoteDispatchOnReplay(
    workspaceId: string,
    commandId: string,
    quoteDispatchId: string,
  ): Promise<void> {
    await this.whatsappGuard.attachCommandToQuoteDispatch({
      workspaceId,
      dispatchId: quoteDispatchId,
      channelCommandId: commandId,
    }).catch((err) => {
      this.logger.warn('幂等重放回填报价命令 ID 失败 ' + (err instanceof Error ? err.message : ''));
    });

    const details = await this.repository.commandStatusDetails(workspaceId, commandId).catch(() => null);
    if (!details) return;

    const deliveryStatus = details.deliveryStatus;
    let mappedState: 'device_submitted' | 'partial' | 'unknown' | 'action_required' | 'failed' | null = null;
    let failureCode: string | null = null;
    if (deliveryStatus === 'submitted' || deliveryStatus === 'submitted_to_device') {
      mappedState = 'device_submitted';
    } else if (deliveryStatus === 'partially_submitted') {
      mappedState = 'partial';
      failureCode = details.deliveryErrorCode ?? 'DELIVERY_PARTIALLY_SUBMITTED';
    } else if (deliveryStatus === 'action_required') {
      mappedState = 'action_required';
      failureCode = details.deliveryErrorCode ?? details.command.error_code ?? null;
    } else if (deliveryStatus === 'failed') {
      mappedState = 'failed';
      failureCode = details.deliveryErrorCode ?? details.command.error_code ?? null;
    } else if (deliveryStatus === 'result_unknown') {
      mappedState = 'unknown';
      failureCode = details.deliveryErrorCode ?? details.command.error_code ?? 'DELIVERY_RESULT_UNKNOWN';
    } else if (details.command.status === 'failed') {
      mappedState = 'failed';
      failureCode = details.command.error_code ?? null;
    } else if (details.command.status === 'result_unknown') {
      mappedState = 'unknown';
      failureCode = details.command.error_code ?? 'DELIVERY_RESULT_UNKNOWN';
    }

    if (!mappedState) return;

    const itemsPayload = details.deliveryItems.length > 0
      ? details.deliveryItems.map((it) => ({
          itemIndex: it.item_index,
          kind: it.item_kind,
          filename: it.filename ?? null,
          status: it.status,
          platformMessageId: it.platform_message_id ?? null,
          errorCode: it.error_code ?? null,
        }))
      : undefined;

    await this.whatsappGuard.syncQuoteDispatchFromWorker({
      workspaceId,
      channelCommandId: commandId,
      dispatchId: quoteDispatchId,
      state: mappedState,
      deliveryItems: itemsPayload,
      lastFailureCode: mappedState === 'device_submitted' ? null : failureCode,
      deviceSubmittedAt: mappedState === 'device_submitted'
        ? (details.deliveryUpdatedAt ?? details.command.updated_at)
        : null,
    }).catch((err) => {
      this.logger.warn('幂等重放补偿主库报价终态失败 ' + (err instanceof Error ? err.message : ''));
    });
  }
}

function parsePayload(raw: unknown): ParsedCommandPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw error(400, 'CHAT_COMMAND_INVALID', '请求体必须是对象');
  }
  const envelope = outgoingEnvelope.safeParse(raw);
  if (!envelope.success) throw error(400, 'CHAT_COMMAND_INVALID', '外发消息包含不支持的字段或格式');
  const record = envelope.data;
  const content = typeof record.content === 'string' ? record.content : '';
  if ([...content].length > MAX_TEXT_CODE_POINTS) {
    throw error(400, 'CHAT_COMMAND_TEXT_TOO_LONG', '文字超过 20000 字符');
  }

  let quoteVersionId: string | undefined;
  if (record.quoteVersionId !== undefined && record.quoteVersionId !== null && record.quoteVersionId !== '') {
    if (typeof record.quoteVersionId !== 'string' || !UUID_RE.test(record.quoteVersionId)) {
      throw error(400, 'CHAT_QUOTE_VERSION_INVALID', '报价版本编号无效');
    }
    quoteVersionId = record.quoteVersionId;
  }

  let quotedSourceMessageId: string | undefined;
  if (record.quotedSourceMessageId !== undefined && record.quotedSourceMessageId !== null && record.quotedSourceMessageId !== '') {
    if (typeof record.quotedSourceMessageId !== 'string' || !UUID_RE.test(record.quotedSourceMessageId)) {
      throw error(400, 'CHAT_QUOTED_MESSAGE_INVALID', '引用消息编号无效');
    }
    quotedSourceMessageId = record.quotedSourceMessageId;
  }

  const useQuoteAttachments = record.useQuoteAttachments === true;

  const input = record.attachments;
  if (input !== undefined && !Array.isArray(input)) {
    throw error(400, 'CHAT_ATTACHMENTS_INVALID', '附件必须是数组');
  }
  const list = Array.isArray(input) ? input : [];
  if (list.length > MAX_CHAT_ATTACHMENTS) {
    throw error(400, 'CHAT_ATTACHMENTS_TOO_MANY', `最多 ${MAX_CHAT_ATTACHMENTS} 个附件`);
  }

  let total = 0;
  const attachments: ParsedAttachment[] = list.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw error(400, 'CHAT_ATTACHMENTS_INVALID', '附件格式非法');
    }
    const attachment = entry as Record<string, unknown>;
    const declaredMime = typeof attachment.mimeType === 'string' ? attachment.mimeType : '';
    const rawFilename = typeof attachment.filename === 'string' ? attachment.filename : '';
    if (!rawFilename || rawFilename.length > 160 || /[\\/\u0000-\u001f]/u.test(rawFilename)) {
      throw error(400, 'CHAT_ATTACHMENT_FILENAME_INVALID', '附件文件名非法');
    }
    const data = typeof attachment.dataBase64 === 'string'
      ? attachment.dataBase64
      : typeof attachment.contentBase64 === 'string' ? attachment.contentBase64 : '';
    if (!data || !/^[A-Za-z0-9+/]*={0,2}$/u.test(data) || data.length % 4 !== 0) {
      throw error(400, 'CHAT_ATTACHMENT_CONTENT_INVALID', '附件内容不是合法 base64');
    }
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_CHAT_ATTACHMENT_BYTES) {
      throw error(400, 'CHAT_ATTACHMENT_TOO_LARGE', '单个附件超过 10 MiB');
    }
    total += bytes.length;
    if (total > MAX_CHAT_TOTAL_ATTACHMENT_BYTES) {
      throw error(400, 'CHAT_ATTACHMENTS_TOTAL_TOO_LARGE', '附件合计超过 20 MiB');
    }

    const inspected = inspectAttachmentBytes(bytes, declaredMime, rawFilename);
    if (!inspected.ok) {
      if (inspected.reason === 'FILE_TOO_LARGE') {
        throw error(400, 'CHAT_ATTACHMENT_TOO_LARGE', '单个附件超过 10 MiB');
      }
      if (inspected.reason === 'UNSUPPORTED_MEDIA_TYPE') {
        throw error(400, 'CHAT_ATTACHMENT_TYPE_INVALID', '不支持的附件类型');
      }
      throw error(400, 'CHAT_ATTACHMENT_CONTENT_INVALID', '附件实际内容与类型不符');
    }

    return {
      filename: inspected.filename,
      mimeType: inspected.mimeType,
      bytes,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  });

  return {
    content,
    attachments,
    quoteVersionId,
    quotedSourceMessageId,
    useQuoteAttachments,
  };
}

function hashRequest(input: {
  actorId: string;
  content: string;
  attachments: ReadonlyArray<{ filename: string; mimeType: string; sha256: string }>;
  evidenceDraftId?: string;
  quoteVersionId?: string;
  quotedSourceMessageId?: string;
  useQuoteAttachments: boolean;
}): string {
  return createHash('sha256').update(JSON.stringify({
    actorId: input.actorId,
    content: input.content,
    evidenceDraftId: input.evidenceDraftId ?? null,
    quoteVersionId: input.quoteVersionId ?? null,
    quotedSourceMessageId: input.quotedSourceMessageId ?? null,
    useQuoteAttachments: input.useQuoteAttachments,
    attachments: input.attachments.map((attachment) => ({
      filename: attachment.filename, mimeType: attachment.mimeType, sha256: attachment.sha256,
    })),
  })).digest('hex');
}

function sameUuid(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a?.toLowerCase() ?? null) === (b?.toLowerCase() ?? null);
}

function error(status: number, code: string, message: string): HttpException {
  return new HttpException({ error: { code, message } }, status);
}

function isUniqueViolation(value: unknown): boolean {
  return Boolean(value) && typeof value === 'object' && (value as { code?: unknown }).code === '23505';
}
