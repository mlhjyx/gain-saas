import { createHmac } from 'node:crypto';
import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import QRCode from 'qrcode';

import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { ChatProvisioningService } from '../chat/chat-provisioning.service.js';
import {
  CHANNEL_WHATSAPP_BRIDGE_CLIENT,
  PersonalWhatsappBridgeClient,
  PersonalWhatsappBridgeError,
} from './personal-whatsapp-bridge.client.js';
import {
  PersonalWhatsappRepository,
  type WhatsappAccountRow,
  type WhatsappWorkspaceContext,
} from './personal-whatsapp.repository.js';

export type WhatsappAccountActor = { workspaceId: string; userId: string };

const connectStatuses = new Set(['awaiting_qr', 'connected', 'disconnected', 'error']);

@Injectable()
export class PersonalWhatsappService {
  private readonly logger = new Logger(PersonalWhatsappService.name);
  private readonly fingerprintKey: Buffer | null;

  constructor(
    private readonly repository: PersonalWhatsappRepository,
    private readonly chat: ChatProvisioningService,
    @Inject(CHANNEL_WHATSAPP_BRIDGE_CLIENT) private readonly bridge: PersonalWhatsappBridgeClient | null,
    @Inject(CHANNEL_CONFIG) config: ChannelConfig,
  ) {
    this.fingerprintKey = decodeKey(config.personalWhatsapp.fingerprintKeyBase64);
  }

  async list(workspaceId: string) {
    return (await this.repository.list(workspaceId)).map(publicAccount);
  }

  providerOf(workspaceId: string, accountId: string) {
    return this.repository.providerOf(workspaceId, accountId);
  }

  async create(actor: WhatsappAccountActor, displayName?: string) {
    const context = await this.requireContext(actor.workspaceId);
    this.requireChatReady(context);
    await this.chat.accountChatContext(actor.workspaceId);
    const account = await this.repository.create(
      actor.workspaceId, actor.userId,
      displayName?.trim().slice(0, 120) || '个人 WhatsApp',
    );
    return publicAccount(account);
  }

  /** 发起/继续扫码：返回代理连接状态，二维码由 GET qr 短时读取。 */
  async requestQr(actor: WhatsappAccountActor, accountId: string) {
    const { account, generation, priorGeneration } = await this.beginSession(actor, accountId, 'connect');
    const bridge = this.requireBridge();
    try {
      // 首次建立使用 sessions；后续二维码（过期重取/继续）会递增世代，按重扫处理以作废旧会话。
      const status = priorGeneration === 0
        ? await bridge.startSession({ workspaceId: actor.workspaceId, channelId: account.id, generation })
        : await bridge.rescan({ workspaceId: actor.workspaceId, channelId: account.id, generation });
      await this.repository.recordSessionStatus(actor.workspaceId, account.id, generation, {
        status: qrStatus(status.status, false),
      });
      return {
        accountId: account.id,
        status: status.status,
        generation,
        ...(status.qrExpiresAt ? { expiresAt: status.qrExpiresAt } : {}),
      };
    } catch (error) {
      await this.failSession(actor.workspaceId, account.id, generation, 'connect_failed');
      throw bridgeError(error);
    }
  }

  async readQr(actor: WhatsappAccountActor, accountId: string) {
    const account = await this.requireAccount(actor.workspaceId, accountId);
    const bridge = this.requireBridge();
    let status;
    try {
      status = await bridge.health(actor.workspaceId, account.id);
    } catch (error) {
      throw bridgeError(error);
    }
    if (status.status === 'connected') {
      const connected = await this.syncConnected(actor, account, Number(account.connection_generation), status.accountProfile);
      return { status: 'connected' as const, generation: Number(connected.connection_generation) };
    }
    let qr: { qr: string; expiresAt: string };
    try {
      qr = await bridge.qr(actor.workspaceId, account.id);
    } catch (error) {
      if (error instanceof PersonalWhatsappBridgeError && error.code === 'PERSONAL_WHATSAPP_QR_NOT_AVAILABLE') {
        throw whatsappError(404, 'QR_NOT_AVAILABLE', '二维码尚未生成或已过期，请重新获取');
      }
      throw bridgeError(error);
    }
    if (!qr.qr || !qr.expiresAt) throw whatsappError(404, 'QR_NOT_AVAILABLE', '二维码尚未生成或已过期，请重新获取');
    const qrDataUrl = await QRCode.toDataURL(qr.qr, {
      errorCorrectionLevel: 'M', margin: 1, width: 320, type: 'image/png',
    });
    await this.repository.recordSessionStatus(actor.workspaceId, account.id, Number(account.connection_generation), {
      status: 'awaiting_qr', qrExpiresAt: new Date(qr.expiresAt),
    });
    // 只返回渲染后的 data URL；原始二维码与设备身份不进入响应、日志或持久记录。
    return {
      status: 'awaiting_qr' as const,
      generation: Number(account.connection_generation),
      qrDataUrl,
      expiresAt: qr.expiresAt,
    };
  }

  async deviceStatus(actor: WhatsappAccountActor, accountId: string) {
    const account = await this.requireAccount(actor.workspaceId, accountId);
    const bridge = this.requireBridge();
    let status;
    try {
      status = await bridge.health(actor.workspaceId, account.id);
    } catch (error) {
      await this.repository.markStatus(actor.workspaceId, account.id, actor.userId, {
        status: 'pending', health: 'unavailable', action: 'personal_whatsapp.bridge_unavailable',
      }).catch(() => undefined);
      throw bridgeError(error);
    }
    if (status.status === 'connected') {
      const connected = await this.syncConnected(actor, account, Number(account.connection_generation), status.accountProfile);
      return deviceView(connected);
    }
    const mapped = status.status === 'disconnected'
      ? 'disconnected' as const : status.status === 'error' ? 'error' as const : 'pending' as const;
    if (account.status !== mapped) {
      await this.repository.markStatus(actor.workspaceId, account.id, actor.userId, {
        status: mapped === 'pending' ? 'pending' : mapped === 'disconnected' ? 'disconnected' : 'action_required',
        health: mapped === 'pending' ? 'unavailable' : 'degraded',
        action: 'personal_whatsapp.status_observed',
      }).catch(() => undefined);
    }
    return {
      accountId: account.id,
      provider: 'whatsapp',
      status: status.status,
      generation: Number(account.connection_generation),
      displayName: account.display_name,
      externalIdentifier: account.external_identifier,
      ...(status.qrExpiresAt ? { qrExpiresAt: status.qrExpiresAt } : {}),
    };
  }

  async rescan(actor: WhatsappAccountActor, accountId: string) {
    const { account, generation } = await this.beginSession(actor, accountId, 'rescan');
    const bridge = this.requireBridge();
    try {
      const status = await bridge.rescan({
        workspaceId: actor.workspaceId, channelId: account.id, generation,
      });
      await this.repository.recordSessionStatus(actor.workspaceId, account.id, generation, {
        status: qrStatus(status.status, false),
      });
      return { accountId: account.id, status: status.status, generation };
    } catch (error) {
      await this.failSession(actor.workspaceId, account.id, generation, 'rescan_failed');
      throw bridgeError(error);
    }
  }

  async logout(actor: WhatsappAccountActor, accountId: string) {
    const account = await this.requireAccount(actor.workspaceId, accountId);
    const bridge = this.requireBridge();
    try {
      await bridge.disconnect(actor.workspaceId, account.id);
    } catch (error) {
      throw bridgeError(error);
    }
    const updated = await this.repository.markStatus(actor.workspaceId, account.id, actor.userId, {
      status: 'disconnected', health: 'degraded', action: 'personal_whatsapp.logged_out', closeReason: 'logout',
    });
    return deviceView(updated);
  }

  async disconnect(actor: WhatsappAccountActor, accountId: string) {
    const account = await this.requireAccount(actor.workspaceId, accountId);
    const bridge = this.requireBridge();
    try {
      await bridge.disconnect(actor.workspaceId, account.id);
    } catch (error) {
      throw bridgeError(error);
    }
    const updated = await this.repository.markStatus(actor.workspaceId, account.id, actor.userId, {
      status: 'disconnected', health: 'degraded', action: 'personal_whatsapp.disconnected', closeReason: 'platform_disable',
    });
    return deviceView(updated);
  }

  async unbind(actor: WhatsappAccountActor, accountId: string) {
    const account = await this.requireAccount(actor.workspaceId, accountId);
    const bridge = this.requireBridge();
    try {
      await bridge.disconnect(actor.workspaceId, account.id);
    } catch (error) {
      if (!(error instanceof PersonalWhatsappBridgeError && error.code === 'PERSONAL_WHATSAPP_BRIDGE_UNAVAILABLE')) {
        throw bridgeError(error);
      }
    }
    const inboxId = account.chatwoot_inbox_id ? Number(account.chatwoot_inbox_id) : null;
    if (inboxId) {
      await this.chat.deleteApiInbox(actor.workspaceId, inboxId);
    }
    const updated = await this.repository.unbind(actor.workspaceId, account.id, actor.userId);
    return publicAccount(updated);
  }

  private async beginSession(
    actor: WhatsappAccountActor,
    accountId: string,
    action: 'connect' | 'rescan',
  ) {
    const context = await this.requireContext(actor.workspaceId);
    this.requireChatReady(context);
    await this.chat.accountChatContext(actor.workspaceId);
    const account = await this.requireAccount(actor.workspaceId, accountId);
    const result = await this.repository.beginSession(actor.workspaceId, account.id, actor.userId, action);
    const bridge = this.requireBridge();
    void bridge;
    return { account: result.account, generation: result.generation, priorGeneration: result.priorGeneration };
  }

  private async failSession(workspaceId: string, accountId: string, generation: number, action: string) {
    await this.repository.recordSessionStatus(workspaceId, accountId, generation, { status: 'error' }).catch(() => undefined);
    await this.repository.markStatus(workspaceId, accountId, 'channel_chat_provisioning', {
      status: 'action_required', health: 'unavailable', action: `personal_whatsapp.${action}`,
    }).catch(() => undefined);
  }

  /**
   * 连接成功：用受管密钥对私有 E.164 计算稳定指纹，落账号并保证全局唯一；
   * 随后按渠道账号查证/创建 Chatwoot API Inbox（响应丢失可复跑收编）。
   */
  private async syncConnected(
    actor: WhatsappAccountActor,
    account: WhatsappAccountRow,
    generation: number,
    profile?: { name?: string; phoneLast4?: string; phoneE164?: string },
  ) {
    if (!profile?.phoneE164 || !/^[1-9]\d{6,14}$/.test(profile.phoneE164)) {
      // Bridge 未提供可信设备身份时保持待核对，不伪造绑定。
      throw whatsappError(409, 'DEVICE_IDENTITY_UNAVAILABLE', '桥接未返回可核验的设备身份，请稍后重试');
    }
    if (!this.fingerprintKey) throw whatsappError(503, 'PERSONAL_WHATSAPP_NOT_CONFIGURED', '个人 WhatsApp 指纹密钥未配置');
    const fingerprint = createHmac('sha256', this.fingerprintKey)
      .update('personal_whatsapp:' + profile.phoneE164).digest('hex');
    const last4 = profile.phoneLast4 ?? profile.phoneE164.slice(-4);
    const displayName = (profile.name?.trim().slice(0, 100) || '个人 WhatsApp') + ' ****' + last4;
    const outcome = await this.repository.connect(actor.workspaceId, account.id, generation, actor.userId, {
      fingerprint, keyVersion: 1, masked: '****' + last4, displayName,
    });
    if (outcome.kind === 'occupied') {
      try {
        await this.requireBridge().disconnect(actor.workspaceId, account.id);
      } catch {
        // 占用后结束新设备会话；Bridge 清理失败由清理路径兜底。
      }
      throw whatsappError(409, 'ACCOUNT_OCCUPIED', '该号码已被其他工作空间占用，不能重复绑定');
    }
    const connected = outcome.account;
    const existingInboxId = connected.chatwoot_inbox_id ? Number(connected.chatwoot_inbox_id) : null;
    try {
      const inbox = await this.chat.ensureApiInbox(actor.workspaceId, {
        name: 'GainOS WhatsApp ' + connected.id,
        existingInboxId,
      });
      if (!existingInboxId || inbox.inboxId !== existingInboxId) {
        await this.repository.recordInbox(actor.workspaceId, connected.id, inbox.inboxId);
      }
    } catch (error) {
      // 邮箱创建失败不撤销连接；后续轮询/重试按稳定名称收编。
      this.logger.warn('个人 WhatsApp API Inbox 未就绪 ' + errorName(error));
      return connected;
    }
    return (await this.repository.get(actor.workspaceId, connected.id)) ?? connected;
  }

  private async requireContext(workspaceId: string): Promise<WhatsappWorkspaceContext> {
    const context = await this.repository.workspaceContext(workspaceId);
    if (!context || context.status !== 'active' || !context.personal_whatsapp_enabled) {
      throw whatsappError(403, 'PERSONAL_WHATSAPP_NOT_ENABLED', '当前工作空间未开放个人 WhatsApp');
    }
    return context;
  }

  private requireChatReady(context: WhatsappWorkspaceContext) {
    if (context.chat_provisioning_state !== 'active') {
      throw whatsappError(409, 'CHATWOOT_NOT_PROVISIONED', '当前工作空间聊天尚未开通');
    }
  }

  private async requireAccount(workspaceId: string, accountId: string): Promise<WhatsappAccountRow> {
    const account = await this.repository.get(workspaceId, accountId);
    if (!account || account.unbound_at) throw whatsappError(404, 'ACCOUNT_NOT_FOUND', '渠道账号不存在');
    return account;
  }

  private requireBridge(): PersonalWhatsappBridgeClient {
    if (!this.bridge) throw whatsappError(503, 'PERSONAL_WHATSAPP_NOT_CONFIGURED', '个人 WhatsApp 桥接未配置');
    return this.bridge;
  }
}

export function publicAccount(row: WhatsappAccountRow) {
  return {
    id: row.id,
    provider: 'whatsapp',
    displayName: row.display_name,
    connectionStatus: row.status,
    healthStatus: row.health_status,
    riskStatus: row.risk_status,
    externalIdentifier: row.external_identifier,
    generation: Number(row.connection_generation),
    resourceVersion: Number(row.resource_version),
    unbindPending: row.unbind_requested_at !== null,
  };
}

function deviceView(row: WhatsappAccountRow) {
  return {
    accountId: row.id,
    provider: 'whatsapp',
    status: row.status,
    generation: Number(row.connection_generation),
    displayName: row.display_name,
    externalIdentifier: row.external_identifier,
    healthStatus: row.health_status,
  };
}

function qrStatus(status: string, connected: boolean): string {
  if (connected || status === 'connected') return 'connected';
  if (status === 'error') return 'error';
  if (status === 'disconnected') return 'disconnected';
  return status === 'awaiting_qr' ? 'awaiting_qr' : 'starting';
}

function decodeKey(value: string | undefined): Buffer | null {
  if (!value) return null;
  try {
    const key = Buffer.from(value, 'base64');
    return key.length === 32 ? key : null;
  } catch {
    return null;
  }
}

function whatsappError(status: number, code: string, message: string): HttpException {
  return new HttpException({ error: { code, message } }, status);
}

function bridgeError(error: unknown): HttpException {
  if (error instanceof HttpException) return error;
  if (error instanceof PersonalWhatsappBridgeError) {
    if (error.code === 'PERSONAL_WHATSAPP_BRIDGE_NOT_CONFIGURED') {
      return whatsappError(503, 'PERSONAL_WHATSAPP_NOT_CONFIGURED', '个人 WhatsApp 桥接未配置');
    }
    if (error.code === 'PERSONAL_WHATSAPP_QR_NOT_AVAILABLE') {
      return whatsappError(404, 'QR_NOT_AVAILABLE', '二维码尚未生成或已过期，请重新获取');
    }
    if (error.code === 'PERSONAL_WHATSAPP_BRIDGE_CONFLICT') {
      return whatsappError(409, 'PERSONAL_WHATSAPP_BRIDGE_CONFLICT', '桥接会话状态冲突，请稍后重试');
    }
    if (error.code === 'PERSONAL_WHATSAPP_BRIDGE_UNAVAILABLE') {
      return whatsappError(503, 'PERSONAL_WHATSAPP_BRIDGE_UNAVAILABLE', '个人 WhatsApp 桥接暂不可用');
    }
  }
  return whatsappError(502, 'PERSONAL_WHATSAPP_BRIDGE_REQUEST_FAILED', '个人 WhatsApp 桥接请求失败');
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

export { connectStatuses };
