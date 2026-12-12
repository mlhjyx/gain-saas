import { createHash } from 'node:crypto';
import { ContentEvidenceService } from '../../content-evidence/content-evidence.service.js';
import { commandContentPurpose } from './chat-command-recipient.js';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { Inject } from '@nestjs/common';
import { CHANNEL_WHATSAPP_BRIDGE_CLIENT, PersonalWhatsappBridgeClient } from '../whatsapp/personal-whatsapp-bridge.client.js';
import { WorkspaceSubmissionGate } from '../submission/workspace-submission-gate.js';
import { ChannelChanges } from '../events/channel-changes.service.js';
import { ChannelChatStagingStorage } from './channel-chat-staging.storage.js';
import { ChatProvisioningService } from './chat-provisioning.service.js';
import { ChatPeerResolverService, ChatPeerResolutionError } from './chat-peer-resolver.service.js';
import { CHANNEL_CHATWOOT_CLIENT, ChatwootClient } from './chatwoot-client.js';
import { ChatDeliveryRepository, type ClaimedDelivery } from './chat-delivery.repository.js';

const MAX_ATTACHMENTS = 3;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024;

@Injectable()
export class ChatPlatformDeliveryWorkerService {
  private readonly logger = new Logger(ChatPlatformDeliveryWorkerService.name);
  private readonly allowedOrigins: Set<string>;
  private readonly chatwootBaseOrigin: string | null;
  private readonly chatwootFrontendOrigin: string | null;

  constructor(
    private readonly evidence: ContentEvidenceService,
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
      if (entry.message) this.changes.chatMessage(entry.workspace_id, { id: entry.message.id, status: entry.message.delivery_status, resourceVersion: Number(entry.message.resource_version) });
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
      try {
        this.crypto.decryptSecret(delivery.workspace_id, upstream.verified_content_cipher,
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
      const attachments = await this.downloadAttachments(message);
      if (!content.trim() && !attachments.length) {
        await this.terminal(delivery, workerId, 'failed', 'DELIVERY_INPUT_UNAVAILABLE');
        return true;
      }
      try {
        await this.evidence.verify(delivery.workspace_id, {
          purpose: 'whatsapp', id: upstream.verified_command_id, text: content,
          target: commandContentPurpose(upstream.verified_command_id, delivery.conversation_id, resolved),
          attachments: attachments.map(file => createHash('sha256').update(Buffer.from(file.dataBase64, 'base64')).digest('hex')),
        });
      } catch (error) {
        if (!(error instanceof ConflictException)) {
          return this.pause(delivery, workerId, 'CONTENT_EVIDENCE_UNAVAILABLE');
        }
        await this.terminal(delivery, workerId, 'action_required', 'CONTENT_EVIDENCE_REVIEW_REQUIRED');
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
      const generation = Number(finalGate.value);
      let result;
      try {
        result = await this.bridge.sendDelivery({
          deliveryId: delivery.id,
          workspaceId: delivery.workspace_id,
          channelId: delivery.channel_account_id,
          generation,
          recipient: latestPeer.sendAddress,
          content,
          attachments,
        });
      } catch {
        await this.terminal(delivery, workerId, 'result_unknown', 'DELIVERY_RESULT_UNKNOWN');
        return true;
      }
      if (result.outcome === 'submitted') {
        await this.terminal(delivery, workerId, 'submitted');
      } else if (result.outcome === 'action_required') {
        await this.terminal(delivery, workerId, 'action_required', result.errorCode);
      } else if (result.outcome === 'failed') {
        await this.terminal(delivery, workerId, 'failed', result.errorCode);
      } else {
        await this.terminal(delivery, workerId, 'result_unknown', result.errorCode);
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
        // Only an already marked submission under this same lease can become unknown.
        await this.terminal(delivery, workerId, 'result_unknown', 'DELIVERY_RESULT_UNKNOWN');
      }
    } catch {
      this.logger.warn('CHAT_DELIVERY_LEASE_RECOVERY_PENDING');
    }
    return true;
  }

  private async terminal(
    delivery: ClaimedDelivery, workerId: string,
    status: 'submitted' | 'failed' | 'action_required' | 'result_unknown', errorCode?: string,
  ): Promise<void> {
    const message = await this.repository.markDeliveryTerminal(
      delivery.workspace_id, delivery.id, workerId, delivery.attempt_count, status, errorCode,
    );
    if (message) {
      this.changes.chatMessage(delivery.workspace_id, {
        id: message.id, status: message.delivery_status, resourceVersion: Number(message.resource_version),
      });
    }
    if (message && delivery.command_id) await this.cleanupCommandAttachments(delivery.workspace_id, delivery.command_id);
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

  private async downloadAttachments(message: Record<string, unknown>): Promise<Array<{
    filename: string; mimeType: string; dataBase64: string;
  }>> {
    const raw = Array.isArray(message.attachments) ? message.attachments as Array<Record<string, unknown>> : [];
    if (raw.length > MAX_ATTACHMENTS) throw new Error('CHAT_ATTACHMENT_LIMIT');
    const result = [];
    let total = 0;
    for (let index = 0; index < raw.length; index += 1) {
      const attachment = raw[index]!;
      const mimeType = typeof attachment.content_type === 'string' && attachment.content_type.includes('/')
        ? attachment.content_type
        : typeof attachment.file_type === 'string' ? attachment.file_type : '';
      const url = typeof attachment.data_url === 'string' ? attachment.data_url
        : typeof attachment.url === 'string' ? attachment.url : '';
      if (!mimeType || !url) throw new Error('CHAT_ATTACHMENT_UNAVAILABLE');
      const bytes = await this.fetchAttachment(url);
      total += bytes.length;
      if (bytes.length > MAX_ATTACHMENT_BYTES || total > MAX_TOTAL_ATTACHMENT_BYTES) {
        throw new Error('CHAT_ATTACHMENT_LIMIT');
      }
      const filename = typeof attachment.file_name === 'string' && attachment.file_name
        ? attachment.file_name.replace(/[^\w.\- ()]/g, '_').slice(0, 120)
        : `attachment-${index + 1}`;
      result.push({ filename, mimeType, dataBase64: bytes.toString('base64') });
    }
    return result;
  }

  private async fetchAttachment(rawUrl: string): Promise<Buffer> {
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
      if (length > MAX_ATTACHMENT_BYTES) throw new Error('CHAT_ATTACHMENT_LIMIT');
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length || bytes.length > MAX_ATTACHMENT_BYTES) throw new Error('CHAT_ATTACHMENT_LIMIT');
      return bytes;
    }
    throw new Error('CHAT_ATTACHMENT_UNAVAILABLE');
  }
}

function e164(raw: string | null): string | null {
  if (!raw) return null;
  const digits = raw.replace(/@.*$/u, '').replace(/\D/gu, '');
  return /^[1-9]\d{6,14}$/u.test(digits) ? '+' + digits : null;
}
