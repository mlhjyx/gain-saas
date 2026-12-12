import { Module } from '@nestjs/common';
import { ChannelConfigModule } from '../channel-config.js';
import { ChannelsPersistenceModule } from '../persistence/channels-persistence.module.js';
import { ChannelChatReadModule } from './channel-chat-read.module.js';
import { ChannelWhatsappModule } from '../whatsapp/channel-whatsapp.module.js';
import { ChatPeerResolverService } from './chat-peer-resolver.service.js';

/** CH-R01：统一解析会话接收号码；供受理、命令 Worker 与设备投递复用。 */
@Module({
  imports: [ChannelConfigModule, ChannelsPersistenceModule, ChannelWhatsappModule, ChannelChatReadModule],
  providers: [ChatPeerResolverService],
  exports: [ChatPeerResolverService],
})
export class ChannelChatPeerModule {}