import { Module } from '@nestjs/common';
import { PiiCryptoModule } from '../../shared/pii-crypto.module.js';
import { ChannelConfigModule } from '../channel-config.js';
import { ChannelEventsModule } from '../events/channel-events.module.js';
import { ChannelsPersistenceModule } from '../persistence/channels-persistence.module.js';
import { ChannelsSubmissionModule } from '../submission/channels-submission.module.js';
import { ChannelWhatsappModule } from '../whatsapp/channel-whatsapp.module.js';
import { ChannelChatCommandModule } from './channel-chat-command.module.js';
import { ChannelChatPeerModule } from './channel-chat-peer.module.js';
import { ChannelChatModule } from './channel-chat.module.js';
import { ChannelChatReadModule } from './channel-chat-read.module.js';
import { ChatCommandWorkerService } from './chat-command-worker.service.js';
import { ChatDeliveryRepository } from './chat-delivery.repository.js';
import { ChatPlatformDeliveryWorkerService } from './chat-platform-delivery-worker.service.js';

/** CH-24：两级投递 Worker。外部调用在提交标记后执行，结果不明只沿原记录对账。 */
@Module({
  imports: [
    ChannelConfigModule, ChannelsPersistenceModule, ChannelChatModule, ChannelChatReadModule,
    ChannelWhatsappModule, ChannelEventsModule, ChannelsSubmissionModule, PiiCryptoModule,
    ChannelChatCommandModule, ChannelChatPeerModule,
  ],
  providers: [ChatDeliveryRepository, ChatCommandWorkerService, ChatPlatformDeliveryWorkerService],
  exports: [ChatDeliveryRepository, ChatCommandWorkerService, ChatPlatformDeliveryWorkerService],
})
export class ChannelChatDeliveryModule {}