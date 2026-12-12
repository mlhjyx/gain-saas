import { Module, Logger } from '@nestjs/common';
import { ChannelConfigModule, CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { ChannelsPersistenceModule } from '../persistence/channels-persistence.module.js';
import { PiiCryptoModule } from '../../shared/pii-crypto.module.js';
import { CHANNEL_CHATWOOT_CLIENT, ChatwootClient } from './chatwoot-client.js';
import { ChatProvisioningRepository } from './chat-provisioning.repository.js';
import { ChatProvisioningService } from './chat-provisioning.service.js';

export function chatwootClientFactory({ chatwoot }: ChannelConfig): ChatwootClient | null {
  if (!chatwoot.baseUrl || !chatwoot.platformToken) return null;
  try {
    return new ChatwootClient({
      baseUrl: chatwoot.baseUrl,
      platformToken: chatwoot.platformToken,
      requestTimeoutMs: chatwoot.requestTimeoutMs,
    });
  } catch {
    new Logger('ChannelChatModule').warn('聊天服务客户端配置无效');
    return null;
  }
}

@Module({
  imports: [ChannelConfigModule, ChannelsPersistenceModule, PiiCryptoModule],
  providers: [
    { provide: CHANNEL_CHATWOOT_CLIENT, useFactory: chatwootClientFactory, inject: [CHANNEL_CONFIG] },
    ChatProvisioningRepository,
    ChatProvisioningService,
  ],
  exports: [CHANNEL_CHATWOOT_CLIENT, ChatProvisioningRepository, ChatProvisioningService],
})
export class ChannelChatModule {}
