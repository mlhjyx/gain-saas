import { createHash } from 'node:crypto';
import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import {
  computeRecipientBindingHash,
  normalizeDeliveryLineEndings,
  WhatsappContentGuardService,
} from '../../content-evidence/whatsapp-content-guard.js';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import {
  CHANNEL_WHATSAPP_BRIDGE_CLIENT,
  PersonalWhatsappBridgeClient,
  type BridgeSendItemResult,
} from '../whatsapp/personal-whatsapp-bridge.client.js';
import { WorkspaceSubmissionGate } from '../submission/workspace-submission-gate.js';
import { ChannelChanges } from '../events/channel-changes.service.js';
import {
  inspectAttachmentBytes,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_CHAT_ATTACHMENTS,
  MAX_CHAT_TOTAL_ATTACHMENT_BYTES,
  normalizeChatAttachmentMimeType,
  sanitizeAttachmentFilename,
} from './chat-attachment-policy.js';
import { ChannelChatStagingStorage } from './channel-chat-staging.storage.js';
import { commandContentPurpose } from './chat-command-recipient.js';
import { resolveConsistentPeerCanonicalKey } from './chat-peer-identity.js';
import { ChatProvisioningService } from './chat-provisioning.service.js';
import { ChatPeerResolverService, ChatPeerResolutionError } from './chat-peer-resolver.service.js';
import { CHANNEL_CHATWOOT_CLIENT, ChatwootClient } from './chatwoot-client.js';
import {
  ChatDeliveryRepository,
  type ClaimedDelivery,
  type CommandAttachment,
  type PrecreateDeliveryItemInput,
} from './chat-delivery.repository.js';

type DownloadedDeliveryAttachment = {
  commandAttachmentId: string | null;
  filename: string;
  mimeType: string;
  sha256: string;
  bytes: Buffer;
};

@Injectable()
export class ChatPlatformDeliveryWorkerService {
  private readonly logger = new Logger(ChatPlatformDeliveryWorkerService.name);
  private readonly allowedOrigins: Set<string>;
  private readonly chatwootBaseOrigin: string | null;
  private readonly chatwootFrontendOrigin: string | null;
  private readonly pendingQuoteSyncs = new Map<string, {
    workspaceId: string;
    channelCommandId: string;
    dispatchId: string | null;
    state: 'accepted' | 'device_submitted' | 'partial' | 'unknown' | 'action_required' | 'failed';
    deliveryItems?: unknown;
    lastFailureCode?: string | null;
    deviceSubmittedAt?: Date | null;
  }>();
  private lastQuoteReconcileAt = 0;
  private quoteReconcileCursor: { updatedAtIsoUs: string; syncId: string } | null = null;

  constructor(
    private readonly whatsappGuard: WhatsappContentGuardService,
    private readonly repository: ChatDeliveryRepository,
    private readonly staging: ChannelChatStagingStorage,
    private readonly chat: ChatProvisioningService,
    private readonly peers: ChatPeerResolverService,
    private readonly gate: WorkspaceSubmissionGate,
    private readonly changes: ChannelChanges,
    @Inject(CHANNEL_WHATSAPP_BRIDGE_CLIENT) private readonly bridge: PersonalWhatsappBridgeClient | null,
    @Inject(CHANNEL_CHATWOOT_CLIENT) private readonly chatwoot: ChatwootClient | null,
    @Inject(CHANNEL_CONFIG) config: ChannelConfig,
    private readonly crypto: PiiCryptoService,
  ) {
    this.allowedOrigins = new Set();
    this.chatwootBaseOrigin = config.chatwoot.baseUrl ? new URL(config.chatwoot.baseUrl).origin : null;
    this.chatwootFrontendOrigin = config.chatwoot.frontendUrl ? new URL(config.chatwoot.frontendUrl).origin : null;
    for (const value of [config.chatwoot.baseUrl, config.chatwoot.frontendUrl]) {
      if (!value) continue;
      try { this.allowedOrigins.add(new URL(value).origin); } catch { /* ignore */ }
    }
  }

  async tick(workerId: string): Promise<void> {
    const recovered = await this.repository.recoverExpiredDeliveries().catch(() => []);
    for (const entry of recovered) {
      if (entry.message) {
        this.changes.chatMessage(entry.workspace_id, {
          id: entry.message.id,
          status: entry.message.delivery_status,
          resourceVersion: Number(entry.message.resource_version),
        });
      }
      if (entry.command_id) {
        await this.syncQuoteDispatchWithRetry({
          workspaceId: entry.workspace_id,
          channelCommandId: entry.command_id,
          dispatchId: entry.quote_dispatch_id,
          state: 'unknown',
          lastFailureCode: 'DELIVERY_RESULT_UNKNOWN',
        });
      }
    }
    await this.flushPendingQuoteSyncs();
    const nowMs = Date.now();
    // 有未扫完游标时每 tick 持续分页推进；扫完一轮后隔 30 秒重新从头巡检。
    if (this.quoteReconcileCursor !== null || nowMs - this.lastQuoteReconcileAt >= 30_000) {
      this.lastQuoteReconcileAt = nowMs;
      await this.reconcileTerminalQuoteSyncCandidates();
    }
    const heartbeat = setInterval(() => { void this.repository.renewLeases(workerId).catch(() => undefined); }, 15_000);
    try {
      for (let index = 0; index < 3; index += 1) {
        if (!(await this.runOnce(workerId))) break;
      }
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async runOnce(workerId: string): Promise<boolean> {
    const delivery = await this.repository.claimDelivery(workerId);
    if (!delivery) return false;
    try {
      const gate = await this.gate.withActiveWorkspace(delivery.workspace_id, async (client, binding) => {
        if (!binding.personalWhatsAppEnabled) return { status: 'denied' as const, reason: 'channel_workspace_inactive' as const };
        const { rows: [row] } = await client.query<{
          status: string; generation: string; session_status: string | null; session_generation: string | null;
        }>(`
          SELECT account.status, account.connection_generation::text AS generation,
                 session.status AS session_status, session.generation::text AS session_generation
            FROM channels.channel_accounts AS account
            LEFT JOIN channels.channel_device_sessions AS session
              ON session.workspace_id = account.workspace_id AND session.channel_account_id = account.id
             AND session.generation = account.connection_generation AND session.revoked_at IS NULL
           WHERE account.workspace_id = $1 AND account.id = $2 AND account.unbound_at IS NULL
        `, [binding.workspaceId, delivery.channel_account_id]);
        if (!row || row.status !== 'connected' || row.session_status !== 'connected') {
          return { status: 'denied' as const, reason: 'account_unavailable' as const };
        }
        if (delivery.connection_generation !== null && row.generation !== delivery.connection_generation) {
          return { status: 'denied' as const, reason: 'account_unavailable' as const };
        }
        return { status: 'granted' as const, value: row.generation };
      });
      if (gate.status === 'unavailable') return this.pause(delivery, workerId);
      if (gate.status !== 'granted') {
        await this.terminal(delivery, workerId, 'action_required', 'DELIVERY_CONFIGURATION_UNAVAILABLE');
        return true;
      }
      let resolved;
      try {
        resolved = await this.peers.resolve(delivery.workspace_id, delivery.conversation_id);
      } catch (resolutionError) {
        const code = resolutionError instanceof ChatPeerResolutionError ? resolutionError.code : 'CHANNEL_PEER_SERVICE_UNAVAILABLE';
        if (code === 'CHANNEL_DNC_UNAVAILABLE' || code === 'CHANNEL_PEER_SERVICE_UNAVAILABLE') {
          return this.pause(delivery, workerId);
        }
        await this.terminal(delivery, workerId, 'action_required', code);
        return true;
      }
      if (delivery.connection_generation !== null && Number(delivery.connection_generation) !== resolved.generation) {
        await this.terminal(delivery, workerId, 'action_required', 'CHANNEL_PEER_UNCONFIRMED');
        return true;
      }
      if (!this.chatwoot || !this.bridge) {
        await this.terminal(delivery, workerId, 'action_required', 'DELIVERY_CONFIGURATION_UNAVAILABLE');
        return true;
      }
      const upstream = await this.repository.deliveryUpstream(delivery.workspace_id, delivery.id);
      if (!upstream?.verified_command_id || !upstream.verified_content_cipher ||
          (delivery.command_id && delivery.command_id !== upstream.verified_command_id)) {
        await this.terminal(delivery, workerId, 'action_required', 'CHANNEL_PEER_UNCONFIRMED');
        return true;
      }
      delivery.command_id = upstream.verified_command_id;
      delivery.quote_dispatch_id = upstream.verified_quote_dispatch_id;
      let expectedText: string;
      try {
        expectedText = this.crypto.decryptSecret(delivery.workspace_id, upstream.verified_content_cipher,
          commandContentPurpose(upstream.verified_command_id, delivery.conversation_id, resolved));
      } catch {
        await this.terminal(delivery, workerId, 'action_required', 'CHANNEL_PEER_UNCONFIRMED');
        return true;
      }
      const context = await this.chat.accountChatContext(delivery.workspace_id);
      const message = await this.chatwoot.findMessageById(
        context.accountId, context.token, Number(upstream.chatwoot_conversation_id),
        Number(upstream.chatwoot_message_id),
      );
      if (!message) {
        await this.terminal(delivery, workerId, 'action_required', 'DELIVERY_MESSAGE_UNAVAILABLE');
        return true;
      }
      const content = typeof message.content === 'string' ? message.content : '';
      if (content.length > 20_000) {
        await this.terminal(delivery, workerId, 'failed', 'DELIVERY_INPUT_UNAVAILABLE');
        return true;
      }
      // P0-04：严格核对 Chatwoot 回读正文与命令提交时的解密原文（仅统一 CRLF/CR 换行与首尾空白，禁止 NFKC 等价归一化），
      // 任何篡改立即阻断，且后续核验与 Bridge 外发一律使用已验证的命令原文 verifiedContent。
      const verifiedContent = normalizeDeliveryLineEndings(expectedText);
      if (verifiedContent !== normalizeDeliveryLineEndings(content)) {
        await this.terminal(delivery, workerId, 'action_required', 'CHAT_DELIVERY_CONTENT_MISMATCH');
        return true;
      }

      // A3/P0-04：严格核对 Chatwoot 回读附件数量与每件字节 SHA-256，杜绝缺件/篡改或下标兜底接受。
      const commandAttachments = await this.repository.commandAttachmentsAll(
        delivery.workspace_id,
        upstream.verified_command_id,
      );
      let attachments: DownloadedDeliveryAttachment[];
      try {
        attachments = await this.downloadAndVerifyAttachments(message, commandAttachments);
      } catch (attError) {
        if (attError instanceof Error && attError.message === 'CHAT_DELIVERY_ATTACHMENT_MISMATCH') {
          await this.terminal(delivery, workerId, 'action_required', 'CHAT_DELIVERY_ATTACHMENT_MISMATCH');
          return true;
        }
        await this.terminal(delivery, workerId, 'failed', 'DELIVERY_ATTACHMENT_UNAVAILABLE');
        return true;
      }
      if (!verifiedContent && !attachments.length) {
        await this.terminal(delivery, workerId, 'failed', 'DELIVERY_INPUT_UNAVAILABLE');
        return true;
      }

      // A4 实际设备投递前二次复核（发件人成员资格、原文一致性、单客报价版本/特价批准人/收件人与附件匹配、产品事实 /current）
      const peerHints = await this.repository.conversationCanonicalPeerHints(delivery.workspace_id, delivery.conversation_id);
      const peerCanonicalKey = resolveConsistentPeerCanonicalKey({
        primaryPnJid: peerHints.pnJid,
        primaryLidJid: peerHints.lidJid,
        personalSender: peerHints.personalSender,
        resolvedSendAddress: resolved.sendAddress,
        resolvedRawAddress: resolved.rawAddress,
        conversationId: delivery.conversation_id,
      });
      const recipientBindingHash = computeRecipientBindingHash({
        workspaceId: delivery.workspace_id,
        conversationId: delivery.conversation_id,
        peerCanonicalKey,
      });
      const attachmentSha256s = attachments.map((file) => file.sha256);
      try {
        await this.whatsappGuard.verifyBeforeExecution({
          workspaceId: delivery.workspace_id,
          actorUserId: upstream.verified_actor_id,
          commandId: upstream.verified_command_id,
          text: verifiedContent,
          expectedBodyText: verifiedContent,
          target: commandContentPurpose(upstream.verified_command_id, delivery.conversation_id, resolved),
          attachmentsMeta: attachmentSha256s,
          attachments,
          attachmentSha256s,
          quoteVersionId: upstream.verified_quote_version_id,
          quoteDispatchId: upstream.verified_quote_dispatch_id,
          conversationId: delivery.conversation_id,
          recipientBindingHash,
          requireEvidenceBinding: upstream.verified_reply_mode === 'evidence_draft',
        });
      } catch (error) {
        if (!(error instanceof ConflictException)) {
          return this.pause(delivery, workerId, 'CONTENT_EVIDENCE_UNAVAILABLE');
        }
        await this.terminal(
          delivery,
          workerId,
          'action_required',
          extractGuardErrorCode(error, 'CONTENT_EVIDENCE_REVIEW_REQUIRED'),
        );
        return true;
      }

      // CH-R03：正文/附件准备完成后、写设备提交标记前复核最新号码与空间/聊天/账号/世代。
      let latestPeer;
      try {
        latestPeer = await this.peers.resolve(delivery.workspace_id, delivery.conversation_id);
      } catch (resolutionError) {
        const code = resolutionError instanceof ChatPeerResolutionError ? resolutionError.code : 'CHANNEL_PEER_SERVICE_UNAVAILABLE';
        if (code === 'CHANNEL_DNC_UNAVAILABLE' || code === 'CHANNEL_PEER_SERVICE_UNAVAILABLE') {
          return this.pause(delivery, workerId);
        }
        await this.terminal(delivery, workerId, 'action_required', code);
        return true;
      }
      if (delivery.channel_account_id !== latestPeer.channelAccountId ||
          latestPeer.channelAccountId !== resolved.channelAccountId || latestPeer.generation !== resolved.generation ||
          latestPeer.phoneE164 !== resolved.phoneE164 || latestPeer.sendAddress !== resolved.sendAddress ||
          (delivery.connection_generation !== null && Number(delivery.connection_generation) !== latestPeer.generation)) {
        await this.terminal(delivery, workerId, 'action_required', 'CHANNEL_PEER_UNCONFIRMED');
        return true;
      }

      const finalGate = await this.gate.withActiveWorkspace(delivery.workspace_id, async (client, binding) => {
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
        `, [binding.workspaceId, delivery.channel_account_id]);
        if (!state || state.binding_status !== 'active' || state.chat_state !== 'active'
          || state.account_status !== 'connected' || state.session_status !== 'connected') {
          return { status: 'denied' as const, reason: 'account_unavailable' as const };
        }
        if (Number(state.generation) !== latestPeer.generation || (delivery.connection_generation !== null
          && delivery.connection_generation !== state.generation)) {
          return { status: 'denied' as const, reason: 'account_unavailable' as const };
        }
        const marked = await this.repository.markDeliverySubmittingInTransaction(
          client, delivery.workspace_id, delivery.id, workerId, delivery.attempt_count,
        );
        return marked
          ? { status: 'granted' as const, value: Number(state.generation) }
          : { status: 'denied' as const, reason: 'attempt_unavailable' as const };
      });
      if (finalGate.status === 'unavailable') return this.pause(delivery, workerId);
      if (finalGate.status !== 'granted') {
        await this.terminal(delivery, workerId, 'action_required',
          finalGate.reason === 'attempt_unavailable' ? 'DELIVERY_LEASE_LOST' : 'DELIVERY_CONFIGURATION_UNAVAILABLE');
        return true;
      }

      // A3：调用 Bridge 前预写逐件投递记录（与 Bridge buildSendPlan 严格同序），外发正文严格使用已核验的命令原文。
      const plannedItems = buildPrecreateDeliveryItems(verifiedContent, attachments);
      await this.repository.precreateDeliveryItems(
        delivery.workspace_id,
        delivery.id,
        upstream.verified_command_id,
        plannedItems,
      );

      const generation = Number(finalGate.value);
      let result;
      try {
        result = await this.bridge.sendDelivery({
          deliveryId: delivery.id,
          workspaceId: delivery.workspace_id,
          channelId: delivery.channel_account_id,
          generation,
          recipient: latestPeer.sendAddress,
          content: verifiedContent,
          attachments: attachments.map((att) => ({
            filename: att.filename,
            mimeType: att.mimeType,
            dataBase64: att.bytes.toString('base64'),
          })),
        });
      } catch {
        await this.repository.markSubmittingItemsResultUnknown(
          delivery.workspace_id, delivery.id, 'DELIVERY_RESULT_UNKNOWN',
        ).catch(() => undefined);
        await this.terminal(delivery, workerId, 'result_unknown', 'DELIVERY_RESULT_UNKNOWN');
        return true;
      }

      const items = result.items ?? [];
      const firstPlatformMsgId = items.find((item) => item.platformMessageId?.trim())?.platformMessageId?.trim() ?? null;

      // Bridge 在尝试发送前明确拒收（401/409 或 400/404/422 无 items）：按拒收结果终态，无需逐件回执。
      if (result.outcome === 'action_required') {
        await this.repository.markSubmittingItemsResultUnknown(
          delivery.workspace_id, delivery.id, result.errorCode,
        ).catch(() => undefined);
        await this.terminal(delivery, workerId, 'action_required', result.errorCode, items, firstPlatformMsgId);
        return true;
      }
      if (result.outcome === 'failed' && result.status === undefined && items.length === 0) {
        await this.repository.markSubmittingItemsResultUnknown(
          delivery.workspace_id, delivery.id, result.errorCode,
        ).catch(() => undefined);
        await this.terminal(delivery, workerId, 'failed', result.errorCode, items, firstPlatformMsgId);
        return true;
      }

      // P1-06：必须先对完整回执执行严格计划比对（数量、索引 0..N-1 无缺无重、itemKind 一致、submitted 具非空 platformMessageId），
      // 未通过结构校验的回执严禁写入逐件成功状态，直接降级为 result_unknown！
      const planCheck = verifyBridgeItemsAgainstPlan(plannedItems, items, result.incompleteItems);
      if (!planCheck.structurallyValid) {
        await this.repository.markSubmittingItemsResultUnknown(
          delivery.workspace_id,
          delivery.id,
          'DELIVERY_RESULT_UNKNOWN',
        ).catch(() => undefined);
        const code = 'errorCode' in result && result.errorCode
          ? result.errorCode
          : items.find((i) => i.errorCode)?.errorCode ?? 'DELIVERY_RESULT_UNKNOWN';
        await this.terminal(delivery, workerId, 'result_unknown', code, undefined, null);
        return true;
      }

      // 结构校验通过后再原子更新预创建项（按 item_index + item_kind 严格 UPDATE，无未知项补插）
      try {
        await this.repository.updateDeliveryItemResults(
          delivery.workspace_id,
          delivery.id,
          items,
        );
      } catch (err) {
        this.logger.warn('更新逐件投递明细失败 ' + (err instanceof Error ? err.message : ''));
        await this.repository.markSubmittingItemsResultUnknown(
          delivery.workspace_id,
          delivery.id,
          'DELIVERY_ITEM_PERSIST_FAILED',
        ).catch(() => undefined);
        await this.terminal(delivery, workerId, 'result_unknown', 'DELIVERY_ITEM_PERSIST_FAILED', undefined, null);
        return true;
      }

      const hasUnknownItem = items.some((item) => item.status === 'result_unknown');
      const hasSubmittedItem = items.some((item) => item.status === 'submitted' && Boolean(item.platformMessageId?.trim()));

      if (result.outcome === 'submitted' && planCheck.allSubmittedWithPlatformId) {
        await this.terminal(delivery, workerId, 'submitted', undefined, items, firstPlatformMsgId);
      } else if (result.outcome === 'partially_submitted' || (hasSubmittedItem && !planCheck.allSubmittedWithPlatformId)) {
        // 部分成功绝不整包重发，精准记录每件状态并标记会话异常。
        const code = 'errorCode' in result && result.errorCode
          ? result.errorCode
          : items.find((i) => i.errorCode)?.errorCode ?? 'DELIVERY_PARTIALLY_SUBMITTED';
        await this.terminal(delivery, workerId, 'partially_submitted', code, items, firstPlatformMsgId);
      } else if (result.outcome === 'failed' && !hasUnknownItem && !hasSubmittedItem) {
        await this.terminal(delivery, workerId, 'failed', result.errorCode, items, firstPlatformMsgId);
      } else {
        const code = 'errorCode' in result && result.errorCode
          ? result.errorCode
          : items.find((i) => i.errorCode)?.errorCode ?? 'DELIVERY_RESULT_UNKNOWN';
        await this.terminal(delivery, workerId, 'result_unknown', code, items, firstPlatformMsgId);
      }
      return true;
    } catch {
      return this.pause(delivery, workerId);
    }
  }

  private async pause(
    delivery: ClaimedDelivery, workerId: string,
    reason: 'CONTENT_EVIDENCE_UNAVAILABLE' | 'CHAT_SUBMISSION_CHECK_UNAVAILABLE' = 'CHAT_SUBMISSION_CHECK_UNAVAILABLE',
  ): Promise<boolean> {
    try {
      const { workspace_id: workspaceId, id, attempt_count: attempt } = delivery;
      if (!await this.repository.deferDelivery(workspaceId, id, workerId, attempt, reason)) {
        await this.repository.markSubmittingItemsResultUnknown(workspaceId, id, 'DELIVERY_RESULT_UNKNOWN').catch(() => undefined);
        await this.terminal(delivery, workerId, 'result_unknown', 'DELIVERY_RESULT_UNKNOWN');
      }
    } catch {
      this.logger.warn('CHAT_DELIVERY_LEASE_RECOVERY_PENDING');
    }
    return true;
  }

  private async terminal(
    delivery: ClaimedDelivery,
    workerId: string,
    status: 'submitted' | 'partially_submitted' | 'failed' | 'action_required' | 'result_unknown',
    errorCode?: string,
    items?: BridgeSendItemResult[],
    firstPlatformMessageId?: string | null,
  ): Promise<void> {
    const message = await this.repository.markDeliveryTerminal(
      delivery.workspace_id,
      delivery.id,
      workerId,
      delivery.attempt_count,
      status,
      errorCode,
      firstPlatformMessageId,
    );
    if (message) {
      this.changes.chatMessage(delivery.workspace_id, {
        id: message.id,
        status: message.delivery_status,
        resourceVersion: Number(message.resource_version),
      });
    }
    if (message && delivery.command_id) {
      await this.cleanupCommandAttachments(delivery.workspace_id, delivery.command_id);
      const quoteState = mapDeliveryStatusToQuoteState(status);
      await this.syncQuoteDispatchWithRetry({
        workspaceId: delivery.workspace_id,
        channelCommandId: delivery.command_id,
        dispatchId: delivery.quote_dispatch_id,
        state: quoteState,
        deliveryItems: items,
        lastFailureCode: status === 'submitted' ? null : (errorCode ?? null),
        deviceSubmittedAt: status === 'submitted' ? new Date() : null,
      });
    }
  }

  private async syncQuoteDispatchWithRetry(payload: {
    workspaceId: string;
    channelCommandId: string;
    dispatchId: string | null;
    state: 'accepted' | 'device_submitted' | 'partial' | 'unknown' | 'action_required' | 'failed';
    deliveryItems?: unknown;
    lastFailureCode?: string | null;
    deviceSubmittedAt?: Date | null;
  }): Promise<void> {
    const key = `${payload.workspaceId}:${payload.channelCommandId}`;
    try {
      await this.whatsappGuard.syncQuoteDispatchFromWorker(payload);
      this.pendingQuoteSyncs.delete(key);
    } catch (err) {
      this.logger.warn('同步报价发送状态失败，已登记补偿重试 ' + (err instanceof Error ? err.message : ''));
      if (this.pendingQuoteSyncs.size >= 200) {
        const oldest = this.pendingQuoteSyncs.keys().next().value;
        if (oldest) this.pendingQuoteSyncs.delete(oldest);
      }
      this.pendingQuoteSyncs.set(key, payload);
    }
  }

  private async flushPendingQuoteSyncs(): Promise<void> {
    if (this.pendingQuoteSyncs.size === 0) return;
    for (const [key, payload] of [...this.pendingQuoteSyncs.entries()]) {
      try {
        await this.whatsappGuard.syncQuoteDispatchFromWorker(payload);
        this.pendingQuoteSyncs.delete(key);
      } catch {
        // 保留在补偿队列中，下一 tick 继续重试
      }
    }
  }

  private async reconcileTerminalQuoteSyncCandidates(): Promise<void> {
    const page = await this.repository.listTerminalQuoteSyncCandidates(20, this.quoteReconcileCursor).catch(() => null);
    if (!page) return;
    let allSucceeded = true;
    for (const row of page.rows) {
      const quoteState = mapDeliveryStatusToQuoteState(row.deliveryStatus);
      try {
        await this.whatsappGuard.syncQuoteDispatchFromWorker({
          workspaceId: row.workspaceId,
          channelCommandId: row.commandId,
          dispatchId: row.quoteDispatchId,
          state: quoteState,
          deliveryItems: row.items.length > 0 ? row.items : undefined,
          lastFailureCode: row.deliveryStatus === 'submitted' ? null : row.errorCode,
          deviceSubmittedAt: row.deliveryStatus === 'submitted' ? row.updatedAt : null,
        });
      } catch {
        allSucceeded = false;
        break;
      }
    }
    if (allSucceeded) {
      this.quoteReconcileCursor = page.nextCursor;
    }
  }

  private async cleanupCommandAttachments(workspaceId: string, commandId: string): Promise<void> {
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

  /**
   * A3/P0-04 出站附件下载与严格完整性核对：
   * - 回读附件数量必须严格等于 commandAttachments.length（禁止减少或增多）；
   * - 逐件计算 SHA-256 必须与 commandAttachments 严格匹配（彻底禁止下标兜底接受），并按提交顺序输出；
   * - 结合 commandAttachments 真实字节魔数校验，杜绝将 Chatwoot file_type（"image"/"file"）传给 Bridge。
   */
  private async downloadAndVerifyAttachments(
    message: Record<string, unknown>,
    commandAttachments: CommandAttachment[],
  ): Promise<DownloadedDeliveryAttachment[]> {
    const raw = Array.isArray(message.attachments) ? message.attachments as Array<Record<string, unknown>> : [];
    if (raw.length > MAX_CHAT_ATTACHMENTS) throw new Error('CHAT_ATTACHMENT_LIMIT');
    if (raw.length !== commandAttachments.length) {
      throw new Error('CHAT_DELIVERY_ATTACHMENT_MISMATCH');
    }
    if (raw.length === 0) return [];

    const orderedResult: Array<DownloadedDeliveryAttachment | undefined> = new Array(commandAttachments.length);
    const usedCmdIds = new Set<string>();
    let total = 0;

    for (let index = 0; index < raw.length; index += 1) {
      const attachment = raw[index]!;
      const url = typeof attachment.data_url === 'string' ? attachment.data_url
        : typeof attachment.url === 'string' ? attachment.url : '';
      if (!url) throw new Error('CHAT_ATTACHMENT_UNAVAILABLE');

      const fetched = await this.fetchAttachment(url);
      total += fetched.bytes.length;
      if (fetched.bytes.length > MAX_CHAT_ATTACHMENT_BYTES || total > MAX_CHAT_TOTAL_ATTACHMENT_BYTES) {
        throw new Error('CHAT_ATTACHMENT_LIMIT');
      }

      const sha256 = createHash('sha256').update(fetched.bytes).digest('hex');
      const matchedPos = commandAttachments.findIndex((c) => c.sha256 === sha256 && !usedCmdIds.has(c.id));
      if (matchedPos === -1) {
        throw new Error('CHAT_DELIVERY_ATTACHMENT_MISMATCH');
      }
      const matchedCmd = commandAttachments[matchedPos]!;
      usedCmdIds.add(matchedCmd.id);

      const headerMime = normalizeChatAttachmentMimeType(fetched.contentType);
      const chatwootContentType = typeof attachment.content_type === 'string' && attachment.content_type.includes('/')
        ? normalizeChatAttachmentMimeType(attachment.content_type)
        : null;
      const declaredMime = matchedCmd.mime_type ?? headerMime ?? chatwootContentType ?? null;
      const candidateFilename = matchedCmd.filename
        ?? (typeof attachment.file_name === 'string' && attachment.file_name.trim() ? attachment.file_name.trim() : null);

      const inspected = inspectAttachmentBytes(fetched.bytes, declaredMime, candidateFilename);
      if (!inspected.ok) {
        throw new Error('CHAT_DELIVERY_ATTACHMENT_MISMATCH');
      }

      const finalFilename = matchedCmd.filename
        ? sanitizeAttachmentFilename(matchedCmd.filename, inspected.mimeType, `attachment-${matchedPos + 1}`)
        : sanitizeAttachmentFilename(inspected.filename, inspected.mimeType, `attachment-${matchedPos + 1}`);

      orderedResult[matchedPos] = {
        commandAttachmentId: matchedCmd.id,
        filename: finalFilename,
        mimeType: inspected.mimeType,
        sha256,
        bytes: fetched.bytes,
      };
    }

    if (usedCmdIds.size !== commandAttachments.length || orderedResult.some((entry) => !entry)) {
      throw new Error('CHAT_DELIVERY_ATTACHMENT_MISMATCH');
    }
    return orderedResult as DownloadedDeliveryAttachment[];
  }

  private async fetchAttachment(rawUrl: string): Promise<{ bytes: Buffer; contentType: string | null }> {
    let current = new URL(rawUrl);
    for (let hop = 0; hop < 3; hop += 1) {
      // Chatwoot 本地 ActiveStorage 用 FRONTEND_URL 生成附件地址；容器内部需改写为 API origin。
      if (this.chatwootFrontendOrigin && this.chatwootBaseOrigin && current.origin === this.chatwootFrontendOrigin) {
        current = new URL(current.pathname + current.search, this.chatwootBaseOrigin);
      }
      if (!this.allowedOrigins.has(current.origin)) throw new Error('CHAT_ATTACHMENT_ORIGIN');
      const response = await fetch(current, {
        redirect: 'manual', signal: AbortSignal.timeout(10_000),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) throw new Error('CHAT_ATTACHMENT_REDIRECT');
        current = new URL(location, current);
        if (this.chatwootFrontendOrigin && this.chatwootBaseOrigin && current.origin === this.chatwootFrontendOrigin) {
          current = new URL(current.pathname + current.search, this.chatwootBaseOrigin);
        }
        continue;
      }
      if (!response.ok) throw new Error('CHAT_ATTACHMENT_UNAVAILABLE');
      const length = Number(response.headers.get('content-length') ?? 0);
      if (length > MAX_CHAT_ATTACHMENT_BYTES) throw new Error('CHAT_ATTACHMENT_LIMIT');
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length || bytes.length > MAX_CHAT_ATTACHMENT_BYTES) throw new Error('CHAT_ATTACHMENT_LIMIT');
      return {
        bytes,
        contentType: response.headers.get('content-type'),
      };
    }
    throw new Error('CHAT_ATTACHMENT_UNAVAILABLE');
  }
}

/**
 * 与 Bridge `buildSendPlan` 保持严格一致的逐件展开顺序，以便预写 item_index 与 Bridge 回执逐项对应。
 */
function buildPrecreateDeliveryItems(
  content: string,
  attachments: ReadonlyArray<DownloadedDeliveryAttachment>,
): PrecreateDeliveryItemInput[] {
  let caption = content.trim() === '[附件]' ? '' : content.trim();
  if (!attachments.length) {
    return [{ itemIndex: 0, itemKind: 'text', filename: null, mimeType: null, sha256: null }];
  }
  const items: PrecreateDeliveryItemInput[] = [];
  for (const att of attachments) {
    if (att.mimeType.startsWith('audio/')) {
      if (caption) {
        items.push({
          itemIndex: items.length,
          itemKind: 'text',
          filename: null,
          mimeType: null,
          sha256: null,
        });
        caption = '';
      }
      items.push({
        itemIndex: items.length,
        itemKind: 'audio',
        commandAttachmentId: att.commandAttachmentId,
        filename: att.filename,
        mimeType: att.mimeType,
        sha256: att.sha256,
      });
    } else if (att.mimeType.startsWith('image/') && att.mimeType !== 'image/gif') {
      items.push({
        itemIndex: items.length,
        itemKind: 'image',
        commandAttachmentId: att.commandAttachmentId,
        filename: att.filename,
        mimeType: att.mimeType,
        sha256: att.sha256,
      });
      caption = '';
    } else if (att.mimeType.startsWith('video/')) {
      items.push({
        itemIndex: items.length,
        itemKind: 'video',
        commandAttachmentId: att.commandAttachmentId,
        filename: att.filename,
        mimeType: att.mimeType,
        sha256: att.sha256,
      });
      caption = '';
    } else {
      items.push({
        itemIndex: items.length,
        itemKind: 'document',
        commandAttachmentId: att.commandAttachmentId,
        filename: att.filename,
        mimeType: att.mimeType,
        sha256: att.sha256,
      });
      caption = '';
    }
  }
  return items;
}

function verifyBridgeItemsAgainstPlan(
  plannedItems: ReadonlyArray<PrecreateDeliveryItemInput>,
  items: ReadonlyArray<BridgeSendItemResult>,
  incompleteItems?: boolean,
): { structurallyValid: boolean; allSubmittedWithPlatformId: boolean } {
  if (incompleteItems || plannedItems.length === 0 || items.length !== plannedItems.length) {
    return { structurallyValid: false, allSubmittedWithPlatformId: false };
  }
  const byIndex = new Map<number, BridgeSendItemResult>();
  for (const item of items) {
    if (!Number.isSafeInteger(item.itemIndex) || item.itemIndex < 0 || item.itemIndex >= plannedItems.length) {
      return { structurallyValid: false, allSubmittedWithPlatformId: false };
    }
    if (byIndex.has(item.itemIndex)) {
      return { structurallyValid: false, allSubmittedWithPlatformId: false };
    }
    byIndex.set(item.itemIndex, item);
  }
  let allSubmittedWithPlatformId = true;
  for (const planned of plannedItems) {
    const actual = byIndex.get(planned.itemIndex);
    if (!actual || actual.kind !== planned.itemKind) {
      return { structurallyValid: false, allSubmittedWithPlatformId: false };
    }
    if (actual.status === 'submitted') {
      if (!actual.platformMessageId?.trim()) {
        return { structurallyValid: false, allSubmittedWithPlatformId: false };
      }
    } else {
      allSubmittedWithPlatformId = false;
    }
  }
  return { structurallyValid: true, allSubmittedWithPlatformId };
}

function mapDeliveryStatusToQuoteState(
  status: 'submitted' | 'partially_submitted' | 'failed' | 'action_required' | 'result_unknown',
): 'device_submitted' | 'partial' | 'unknown' | 'action_required' | 'failed' {
  switch (status) {
    case 'submitted':
      return 'device_submitted';
    case 'partially_submitted':
      return 'partial';
    case 'action_required':
      return 'action_required';
    case 'failed':
      return 'failed';
    case 'result_unknown':
    default:
      return 'unknown';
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
