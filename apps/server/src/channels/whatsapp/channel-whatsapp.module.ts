import { Module, Logger } from '@nestjs/common';
import { ChannelConfigModule, CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { ChannelChatModule } from '../chat/channel-chat.module.js';
import { ChannelsPersistenceModule } from '../persistence/channels-persistence.module.js';
import { CHANNEL_WHATSAPP_BRIDGE_CLIENT, PersonalWhatsappBridgeClient } from './personal-whatsapp-bridge.client.js';
import { PersonalWhatsappRepository } from './personal-whatsapp.repository.js';
import { PersonalWhatsappService } from './personal-whatsapp.service.js';

export function personalWhatsappBridgeFactory({ personalWhatsapp }: ChannelConfig): PersonalWhatsappBridgeClient | null {
  if (!personalWhatsapp.bridgeUrl || !personalWhatsapp.hmacSecret) return null;
  try {
    return new PersonalWhatsappBridgeClient({
      baseUrl: personalWhatsapp.bridgeUrl,
      hmacSecret: personalWhatsapp.hmacSecret,
      requestTimeoutMs: personalWhatsapp.requestTimeoutMs,
    });
  } catch {
    new Logger('ChannelWhatsappModule').warn('个人 WhatsApp 桥接客户端配置无效');
    return null;
  }
}

@Module({
  imports: [ChannelConfigModule, ChannelsPersistenceModule, ChannelChatModule],
  providers: [
    { provide: CHANNEL_WHATSAPP_BRIDGE_CLIENT, useFactory: personalWhatsappBridgeFactory, inject: [CHANNEL_CONFIG] },
    PersonalWhatsappRepository,
    PersonalWhatsappService,
  ],
  exports: [CHANNEL_WHATSAPP_BRIDGE_CLIENT, PersonalWhatsappRepository, PersonalWhatsappService],
})
export class ChannelWhatsappModule {}
