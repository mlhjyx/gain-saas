import { Inject, Injectable } from '@nestjs/common';
import { ChatReadRepository } from './chat-read.repository.js';
import {
  CHANNEL_WHATSAPP_BRIDGE_CLIENT,
  PersonalWhatsappBridgeClient,
  PersonalWhatsappBridgeError,
} from '../whatsapp/personal-whatsapp-bridge.client.js';

export type ResolvedWhatsappPeer = {
  phoneE164: string;
  sendAddress: string;
  rawAddress: string;
  channelAccountId: string;
  generation: number;
};

export type PeerResolutionFailure =
  | 'CHANNEL_PEER_MAPPING_MISSING'
  | 'CHANNEL_PEER_INVALID'
  | 'CHANNEL_PEER_UNCONFIRMED'
  | 'CHANNEL_PEER_SERVICE_UNAVAILABLE';

export class ChatPeerResolutionError extends Error {
  constructor(readonly code: PeerResolutionFailure) {
    super(code);
  }
}

const E164 = /^\+[1-9]\d{6,14}$/u;
const PN_JID = /^([1-9]\d{6,14})(?::[0-9]+)?@(?:s\.whatsapp\.net|c\.us)$/iu;
const LID_JID = /^[0-9]{7,20}(?::[0-9]+)?@lid$/iu;

/**
 * CH-R01：回复的接收号码解析集中入口。
 * - 可信会话映射中的手机号/JID 在服务端规范化；
 * - LID 通过带签名的 Bridge 映射查询，绑定工作空间、账号与当前连接世代；
 * - 解析结果同时供禁联查询和设备发送，任一步无法确认都拒绝新发送，历史仍可读。
 */
@Injectable()
export class ChatPeerResolverService {
  constructor(
    private readonly repository: ChatReadRepository,
    @Inject(CHANNEL_WHATSAPP_BRIDGE_CLIENT)
    private readonly bridge: PersonalWhatsappBridgeClient | null,
  ) {}

  async resolve(workspaceId: string, conversationId: string): Promise<ResolvedWhatsappPeer> {
    const mapping = await this.repository.conversationPeerMapping(workspaceId, conversationId);
    if (!mapping || !mapping.peer_identifier) throw new ChatPeerResolutionError('CHANNEL_PEER_MAPPING_MISSING');
    if (mapping.account_status !== 'connected' || mapping.session_status !== 'connected') {
      throw new ChatPeerResolutionError('CHANNEL_PEER_UNCONFIRMED');
    }
    const generation = Number(mapping.connection_generation);
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new ChatPeerResolutionError('CHANNEL_PEER_UNCONFIRMED');
    }
    const raw = mapping.peer_identifier.trim();
    const direct = directPhone(raw);
    if (direct) {
      return {
        phoneE164: direct.phoneE164,
        sendAddress: direct.sendAddress,
        rawAddress: raw,
        channelAccountId: mapping.channel_account_id,
        generation,
      };
    }
    if (!LID_JID.test(raw)) throw new ChatPeerResolutionError('CHANNEL_PEER_INVALID');
    if (!this.bridge) throw new ChatPeerResolutionError('CHANNEL_PEER_SERVICE_UNAVAILABLE');
    let resolved: { phoneE164: string; sendAddress: string };
    try {
      resolved = await this.bridge.resolveContact({
        workspaceId,
        channelId: mapping.channel_account_id,
        generation,
        address: raw,
      });
    } catch (error) {
      if (error instanceof PersonalWhatsappBridgeError) {
        throw new ChatPeerResolutionError(
          error.status === 404 ? 'CHANNEL_PEER_MAPPING_MISSING'
            : error.status === 409 ? 'CHANNEL_PEER_UNCONFIRMED'
              : 'CHANNEL_PEER_SERVICE_UNAVAILABLE',
        );
      }
      throw new ChatPeerResolutionError('CHANNEL_PEER_SERVICE_UNAVAILABLE');
    }
    const normalized = directPhone(resolved.phoneE164);
    const sendAddress = directPhone(resolved.sendAddress);
    if (!normalized || !sendAddress || normalized.phoneE164 !== sendAddress.phoneE164
      || !resolved.sendAddress.endsWith('@s.whatsapp.net')) {
      throw new ChatPeerResolutionError('CHANNEL_PEER_INVALID');
    }
    return {
      phoneE164: normalized.phoneE164,
      sendAddress: sendAddress.sendAddress,
      rawAddress: raw,
      channelAccountId: mapping.channel_account_id,
      generation,
    };
  }
}

function directPhone(value: string): { phoneE164: string; sendAddress: string } | null {
  const raw = value.trim();
  if (E164.test(raw)) {
    return { phoneE164: raw, sendAddress: raw.slice(1) + '@s.whatsapp.net' };
  }
  if (/^[1-9]\d{6,14}$/u.test(raw)) {
    return { phoneE164: '+' + raw, sendAddress: raw + '@s.whatsapp.net' };
  }
  const jid = PN_JID.exec(raw);
  if (jid?.[1]) {
    return { phoneE164: '+' + jid[1], sendAddress: jid[1] + '@s.whatsapp.net' };
  }
  return null;
}
