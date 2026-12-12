import { Module } from '@nestjs/common';
import { ServiceModule } from '../../service/service.module.js';
import { ConfigModule } from '../../shared/config.module.js';
import { PiiCryptoModule } from '../../shared/pii-crypto.module.js';
import { TenantModule } from '../../tenant/tenant.module.js';
import { ChannelConfigModule } from '../channel-config.js';
import { ChannelEventsModule } from '../events/channel-events.module.js';
import { ChannelsPersistenceModule } from '../persistence/channels-persistence.module.js';
import { ChannelWhatsappModule } from '../whatsapp/channel-whatsapp.module.js';
import { ChannelChatModule } from './channel-chat.module.js';
import { ChannelChatHooksController, ChannelChatQueryController } from './channel-chat-read.controller.js';
import { ChatHooksService } from './chat-hooks.service.js';
import { ChatQueryService } from './chat-query.service.js';
import { ChatDeliveryRepository } from './chat-delivery.repository.js';
import { ChatReadRepository } from './chat-read.repository.js';

@Module({
  imports: [TenantModule, ConfigModule, ServiceModule, ChannelConfigModule, ChannelsPersistenceModule, ChannelChatModule, ChannelWhatsappModule, ChannelEventsModule, PiiCryptoModule],
  controllers: [ChannelChatHooksController, ChannelChatQueryController],
  providers: [ChatReadRepository, ChatDeliveryRepository, ChatHooksService, ChatQueryService],
  exports: [ChatReadRepository, ChatDeliveryRepository, ChatHooksService, ChatQueryService],
})
export class ChannelChatReadModule {}
