import { createHash } from 'node:crypto';
import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import {
  computeRecipientBindingHash,
  normalizeDeliveryLineEndings,
  WhatsappContentGuardService,
} from '../../content-evidence/whatsapp-content-guard.js';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { ChannelChanges } from '../events/channel-changes.service.js';
import { WorkspaceSubmissionGate } from '../submission/workspace-submission-gate.js';
import { ChannelChatStagingStorage } from './channel-chat-staging.storage.js';
import { commandContentPurpose } from './chat-command-recipient.js';
import { resolveConsistentPeerCanonicalKey } from './chat-peer-identity.js';
import { ChatPeerResolverService, ChatPeerResolutionError } from './chat-peer-resolver.service.js';
import { ChatProvisioningService } from './chat-provisioning.service.js';
import { ChatwootClient, CHANNEL_CHATWOOT_CLIENT } from './chatwoot-client.js';
import { ChatDeliveryRepository, type ClaimedCommand, type CommandAttachment } from './chat-delivery.repository.js';

type ProcessResult = 'handled' | 'idle';

@Injectable()
export class ChatCommandWorkerService {
  private readonly logger = new Logger(ChatCommandWorkerService.name);
  private unqueuedCursor: { updatedAtIsoUs: string; id: string } | null = null;

  constructor(
    private readonly whatsappGuard: WhatsappContentGuardService,
    private readonly repository: ChatDeliveryRepository,
    private readonly staging: ChannelChatStagingStorage,
    private readonly crypto: PiiCryptoService,
    private readonly chat: ChatProvisioningService,
    private readonly peers: ChatPeerResolverService,
    private readonly gate: WorkspaceSubmissionGate,
    private readonly changes: ChannelChanges,
    @Inject(CHANNEL_CHATWOOT_CLIENT) private readonly chatwoot: ChatwootClient | null,
  ) {}

  async tick(workerId: string): Promise<void> {
    const recovered = await this.repository.recoverExpiredCommands().catch(() => []);
    for (const command of recovered) {
      await this.cleanupAttachments(command.workspace_id, command.id).catch(() => undefined);
      if (command.quote_dispatch_id) {
        await this.whatsappGuard.syncQuoteDispatchFromWorker({
          workspaceId: command.workspace_id,
          channelCommandId: command.id,
          dispatchId: command.quote_dispatch_id,
          state: 'unknown',
          lastFailureCode: 'DELIVERY_RESULT_UNKNOWN',
        }).catch(() => undefined);
      }
    }
    // P1-04：按滚动游标补偿任何早到回调或短暂异常遗漏的已接受出站命令投递入队，无队头阻塞。
    const unqueuedPage = await this.repository.reconcileUnqueuedAcceptedCommands(10, this.unqueuedCursor).catch(() => null);
    if (unqueuedPage) {
      this.unqueuedCursor = unqueuedPage.nextCursor;
      for (const item of unqueuedPage.items) {
        this.changes.chatMessage(item.workspaceId, {
          id: item.message.id,
          status: item.message.delivery_status,
          resourceVersion: Number(item.message.resource_version),
        });
      }
    }
    const heartbeat = setInterval(() => { void this.repository.renewLeases(workerId).catch(() => undefined); }, 15_000);
    try {
      for (let index = 0; index < 3; index += 1) {
        const result = await this.runOnce(workerId);
        if (result === 'idle') break;
      }
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async runOnce(workerId: string): Promise<ProcessResult> {
    const command = await this.repository.claimCommand(workerId);
    if (!command) return 'idle';
    const workspaceId = command.workspace_id;
    try {
      const conversation = await this.repository.conversationUpstream(workspaceId, command.conversation_id);
      if (!conversation) {
        await this.fail(command, workerId, 'CHAT_CONVERSATION_UNAVAILABLE');
        return 'handled';
      }
      const account = await this.repository.accountForSubmission(workspaceId, conversation.channel_account_id);
      if (!account || account.status !== 'connected' || account.unbound_at
        || account.session_status !== 'connected' || account.session_generation !== account.connection_generation) {
        await this.fail(command, workerId, 'CHAT_NOT_CONNECTED');
        return 'handled';
      }
      const eligible = await this.gate.withActiveWorkspace(workspaceId, async (client, binding) => {
        if (!binding.personalWhatsAppEnabled) return { status: 'denied' as const, reason: 'channel_workspace_inactive' as const };
        const { rows: [row] } = await client.query<{ status: string; generation: string; session_status: string | null }>(`
          SELECT account.status, account.connection_generation::text AS generation,
                 session.status AS session_status
            FROM channels.channel_accounts AS account
            LEFT JOIN channels.channel_device_sessions AS session
              ON session.workspace_id = account.workspace_id AND session.channel_account_id = account.id
             AND session.generation = account.connection_generation AND session.revoked_at IS NULL
           WHERE account.workspace_id = $1 AND account.id = $2 AND account.unbound_at IS NULL
        `, [binding.workspaceId, conversation.channel_account_id]);
        if (!row || row.status !== 'connected' || row.session_status !== 'connected') {
          return { status: 'denied' as const, reason: 'account_unavailable' as const };
        }
        return { status: 'granted' as const, value: Number(row.generation) };
      });
      if (eligible.status === 'unavailable') return this.pause(command, workerId);
      if (eligible.status !== 'granted') {
        await this.fail(command, workerId, 'CHAT_NOT_CONNECTED');
        return 'handled';
      }
      if (!this.chatwoot) {
        await this.fail(command, workerId, 'CHAT_CONFIGURATION_UNAVAILABLE');
        return 'handled';
      }
      const context = await this.chat.accountChatContext(workspaceId);
      const attachments = await this.loadAttachments(workspaceId, command.id);
      // CH-R03：正文/附件加载完成后、写提交标记前复核最新对端、空间/聊天/账号/世代。
      let latest;
      try {
        latest = await this.peers.resolve(workspaceId, command.conversation_id);
      } catch (failure) {
        if (!(failure instanceof ChatPeerResolutionError) || failure.code === 'CHANNEL_DNC_UNAVAILABLE' ||
            failure.code === 'CHANNEL_PEER_SERVICE_UNAVAILABLE') return this.pause(command, workerId);
        await this.fail(command, workerId, failure.code);
        return 'handled';
      }
      if (latest.channelAccountId !== conversation.channel_account_id ||
          latest.generation !== Number(eligible.value) ||
          (command.connection_generation !== null && Number(command.connection_generation) !== latest.generation)) {
        await this.fail(command, workerId, 'CHANNEL_PEER_UNCONFIRMED');
        return 'handled';
      }
      let content: string;
      try {
        content = this.crypto.decryptSecret(workspaceId, command.content_cipher,
          commandContentPurpose(command.id, command.conversation_id, latest));
      } catch {
        await this.fail(command, workerId, 'CHANNEL_PEER_UNCONFIRMED');
        return 'handled';
      }

      // A4 执行期二次复核：复核发件人当前活跃成员资格、单客报价版本有效性/特价批准人/收件人与附件匹配，
      // 以及已绑定产品事实稿的引擎 /current 实时状态。
      const peerHints = await this.repository.conversationCanonicalPeerHints(workspaceId, command.conversation_id);
      const peerCanonicalKey = resolveConsistentPeerCanonicalKey({
        primaryPnJid: peerHints.pnJid,
        primaryLidJid: peerHints.lidJid,
        personalSender: peerHints.personalSender,
        resolvedSendAddress: latest.sendAddress,
        resolvedRawAddress: latest.rawAddress,
        conversationId: command.conversation_id,
      });
      const recipientBindingHash = computeRecipientBindingHash({
        workspaceId,
        conversationId: command.conversation_id,
        peerCanonicalKey,
      });
      const normalizedContent = normalizeDeliveryLineEndings(content);
      const attachmentSha256s = attachments.map((file) => createHash('sha256').update(file.bytes).digest('hex'));
      try {
        await this.whatsappGuard.verifyBeforeExecution({
          workspaceId,
          actorUserId: command.actor_id,
          commandId: command.id,
          text: normalizedContent,
          expectedBodyText: normalizedContent,
          target: commandContentPurpose(command.id, command.conversation_id, latest),
          attachmentsMeta: attachmentSha256s,
          attachments,
          attachmentSha256s,
          quoteVersionId: command.quote_version_id,
          quoteDispatchId: command.quote_dispatch_id,
          conversationId: command.conversation_id,
          recipientBindingHash,
          requireEvidenceBinding: command.reply_mode === 'evidence_draft',
        });
      } catch (error) {
        if (!(error instanceof ConflictException)) {
          return this.pause(command, workerId, 'CONTENT_EVIDENCE_UNAVAILABLE');
        }
        await this.fail(command, workerId, extractGuardErrorCode(error, 'CONTENT_EVIDENCE_REVIEW_REQUIRED'));
        return 'handled';
      }

      // 复核远端往返期间可能发生禁联或设备切换，再次确认对端一致。
      try {
        const current = await this.peers.resolve(workspaceId, command.conversation_id);
        if (commandContentPurpose(command.id, command.conversation_id, current) !==
            commandContentPurpose(command.id, command.conversation_id, latest)) {
          throw new ChatPeerResolutionError('CHANNEL_PEER_UNCONFIRMED');
        }
      } catch (error) {
        if (!(error instanceof ChatPeerResolutionError) || error.code === 'CHANNEL_DNC_UNAVAILABLE' ||
            error.code === 'CHANNEL_PEER_SERVICE_UNAVAILABLE') return this.pause(command, workerId);
        await this.fail(command, workerId, error.code);
        return 'handled';
      }

      const finalGate = await this.gate.withActiveWorkspace(workspaceId, async (client, binding) => {
        if (!binding.personalWhatsAppEnabled) {
          return { status: 'denied' as const, reason: 'channel_workspace_inactive' as const };
        }
        const { rows: [state] } = await client.query<{
          binding_status: string; chat_state: string; account_status: string;
          generation: string; session_status: string | null;
        }>(`
          SELECT binding.status AS binding_status, binding.chat_provisioning_state AS chat_state,
                 account.status AS account_status, account.connection_generation::text AS generation,
                 session.status AS session_status
            FROM channels.workspace_bindings AS binding
            JOIN channels.channel_accounts AS account
              ON account.workspace_id = binding.workspace_id AND account.id = $2
            LEFT JOIN channels.channel_device_sessions AS session
              ON session.workspace_id = account.workspace_id AND session.channel_account_id = account.id
             AND session.generation = account.connection_generation AND session.revoked_at IS NULL
           WHERE binding.workspace_id = $1
        `, [binding.workspaceId, conversation.channel_account_id]);
        if (!state || state.binding_status !== 'active' || state.chat_state !== 'active'
          || state.account_status !== 'connected' || state.session_status !== 'connected') {
          return { status: 'denied' as const, reason: 'account_unavailable' as const };
        }
        if (Number(state.generation) !== latest.generation || (command.connection_generation !== null
          && String(command.connection_generation) !== state.generation)) {
          return { status: 'denied' as const, reason: 'account_unavailable' as const };
        }
        const marked = await this.repository.markCommandSubmissionStartedInTransaction(
          client, workspaceId, command.id, workerId, command.attempt_count,
        );
        return marked
          ? { status: 'granted' as const, value: Number(state.generation) }
          : { status: 'denied' as const, reason: 'attempt_unavailable' as const };
      });
      if (finalGate.status === 'unavailable') return this.pause(command, workerId);
      if (finalGate.status !== 'granted') {
        await this.fail(command, workerId,
          finalGate.reason === 'attempt_unavailable' ? 'CHAT_COMMAND_LEASE_LOST' : 'CHAT_NOT_CONNECTED');
        return 'handled';
      }
      try {
        // 携带稳定前缀 wa:cmd:<commandId>，让 Chatwoot 回调可直接区分系统发出与手机/人工回环消息。
        const upstreamMessageId = await this.chatwoot.createOutgoingMessage(
          context.accountId,
          context.token,
          Number(conversation.chatwoot_conversation_id),
          normalizedContent,
          attachments.map((attachment) => ({
            filename: attachment.filename, mimeType: attachment.mimeType, bytes: attachment.bytes,
          })),
          `wa:cmd:${command.id}`,
        );
        if (!await this.repository.markCommandAccepted(workspaceId, command.id, workerId, command.attempt_count, upstreamMessageId)) return 'handled';
        if (command.quote_dispatch_id) {
          await this.whatsappGuard.attachCommandToQuoteDispatch({
            workspaceId,
            dispatchId: command.quote_dispatch_id,
            channelCommandId: command.id,
          }).catch(() => undefined);
        }
        // P1-04：若 Chatwoot 回调已先于 markCommandAccepted 投影该消息（即使缺少 source_id），
        // 主动补写 chat_messages.command_id/origin/author_user_id 并幂等补建设备投递。
        const earlyReconciled = await this.repository.reconcileEarlyProjectedOutgoingMessage({
          workspaceId,
          conversationId: command.conversation_id,
          channelAccountId: conversation.channel_account_id,
          chatwootMessageId: upstreamMessageId,
          commandId: command.id,
          actorId: command.actor_id,
          commandGeneration: command.connection_generation,
          activeGeneration: Number(finalGate.value),
        }).catch((err) => {
          this.logger.warn('补建早到回调消息投递失败 ' + (err instanceof Error ? err.message : ''));
          return null;
        });
        if (earlyReconciled?.message) {
          this.changes.chatMessage(workspaceId, {
            id: earlyReconciled.message.id,
            status: earlyReconciled.message.delivery_status,
            resourceVersion: Number(earlyReconciled.message.resource_version),
          });
        }
        await this.cleanupAttachments(workspaceId, command.id);
        this.changes.chatMessage(workspaceId, {
          id: command.id, status: 'outgoing', resourceVersion: 1,
        });
      } catch {
        // 已越过提交标记：不能换幂等键重发，持久记录待确认。
        await this.repository.markCommandResultUnknown(workspaceId, command.id, workerId, command.attempt_count, 'DELIVERY_RESULT_UNKNOWN');
        if (command.quote_dispatch_id) {
          await this.whatsappGuard.syncQuoteDispatchFromWorker({
            workspaceId,
            channelCommandId: command.id,
            dispatchId: command.quote_dispatch_id,
            state: 'unknown',
            lastFailureCode: 'DELIVERY_RESULT_UNKNOWN',
          }).catch(() => undefined);
        }
      }
      return 'handled';
    } catch {
      return this.pause(command, workerId);
    }
  }

  private async pause(
    command: ClaimedCommand, workerId: string,
    reason: 'CONTENT_EVIDENCE_UNAVAILABLE' | 'CHAT_SUBMISSION_CHECK_UNAVAILABLE' = 'CHAT_SUBMISSION_CHECK_UNAVAILABLE',
  ): Promise<ProcessResult> {
    const { workspace_id: workspaceId, id, attempt_count: attempt } = command;
    try {
      if (!await this.repository.deferCommand(workspaceId, id, workerId, attempt, reason)) {
        await this.repository.markCommandResultUnknown(workspaceId, id, workerId, attempt, 'DELIVERY_RESULT_UNKNOWN');
        if (command.quote_dispatch_id) {
          await this.whatsappGuard.syncQuoteDispatchFromWorker({
            workspaceId,
            channelCommandId: id,
            dispatchId: command.quote_dispatch_id,
            state: 'unknown',
            lastFailureCode: 'DELIVERY_RESULT_UNKNOWN',
          }).catch(() => undefined);
        }
      }
    } catch {
      this.logger.warn('CHAT_COMMAND_LEASE_RECOVERY_PENDING');
    }
    return 'handled';
  }

  private async fail(
    command: { workspace_id: string; id: string; attempt_count: number; quote_dispatch_id?: string | null },
    workerId: string,
    code: string,
  ): Promise<void> {
    if (await this.repository.markCommandFailed(command.workspace_id, command.id, workerId, command.attempt_count, code)) {
      await this.cleanupAttachments(command.workspace_id, command.id);
      if (command.quote_dispatch_id) {
        await this.whatsappGuard.syncQuoteDispatchFromWorker({
          workspaceId: command.workspace_id,
          channelCommandId: command.id,
          dispatchId: command.quote_dispatch_id,
          state: 'failed',
          lastFailureCode: code,
        }).catch(() => undefined);
      }
    }
  }

  private async loadAttachments(workspaceId: string, commandId: string): Promise<Array<{
    filename: string; mimeType: string; bytes: Buffer;
  }>> {
    const rows = await this.repository.commandAttachments(workspaceId, commandId);
    const loaded = [];
    for (const row of rows) {
      if (!row.object_key) throw new Error('CHAT_ATTACHMENT_UNAVAILABLE');
      const object = await this.staging.read(workspaceId, row.object_key);
      const chunks: Buffer[] = [];
      for await (const chunk of object.body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      if (bytes.length !== Number(row.byte_length)
        || createHash('sha256').update(bytes).digest('hex') !== row.sha256) {
        throw new Error('CHAT_ATTACHMENT_UNAVAILABLE');
      }
      loaded.push({ filename: row.filename, mimeType: row.mime_type, bytes });
    }
    return loaded;
  }

  private async cleanupAttachments(workspaceId: string, commandId: string): Promise<void> {
    const attachments = await this.repository.commandAttachmentsForCleanup(workspaceId, commandId).catch(() => []);
    for (const attachment of attachments) {
      try {
        if (attachment.object_key) await this.staging.deleteObject(workspaceId, attachment.object_key);
        await this.repository.markAttachmentStatus(workspaceId, attachment.id, 'deleted');
      } catch {
        await this.repository.markAttachmentStatus(workspaceId, attachment.id, 'cleanup_required').catch(() => undefined);
        if (attachment.object_key) {
          await this.repository.recordStagingOrphan(
            workspaceId, commandId, attachment.object_key, 'attachment_delete_failed',
          ).catch(() => undefined);
        }
      }
    }
  }
}

function extractGuardErrorCode(error: ConflictException, fallback: string): string {
  const response = error.getResponse();
  if (response && typeof response === 'object') {
    const rec = response as { error?: { code?: unknown }; code?: unknown };
    const candidate = rec.error?.code ?? rec.code;
    if (typeof candidate === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(candidate)) {
      return candidate;
    }
  }
  return fallback;
}

export type { CommandAttachment };
