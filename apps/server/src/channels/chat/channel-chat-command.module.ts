import { Module } from '@nestjs/common';
import { PiiCryptoModule } from '../../shared/pii-crypto.module.js';
import { TenantModule } from '../../tenant/tenant.module.js';
import { ChannelConfigModule } from '../channel-config.js';
import { ChannelsPersistenceModule } from '../persistence/channels-persistence.module.js';
import { ChannelChatModule } from './channel-chat.module.js';
import { ChannelChatPeerModule } from './channel-chat-peer.module.js';
import { ChannelChatReadModule } from './channel-chat-read.module.js';
import { ChannelChatCommandController } from './channel-chat-command.controller.js';
import { ChannelChatStagingStorage } from './channel-chat-staging.storage.js';
import { ChatCommandRepository } from './chat-command.repository.js';
import { ChatCommandService } from './chat-command.service.js';
import { ChatCommandStagingCleanup } from './chat-command-staging-cleanup.service.js';

@Module({
  imports: [
    TenantModule,
    ChannelConfigModule,
    ChannelsPersistenceModule,
    ChannelChatModule,
    ChannelChatPeerModule,
    ChannelChatReadModule,
    PiiCryptoModule,
  ],
  controllers: [ChannelChatCommandController],
  providers: [ChatCommandRepository, ChannelChatStagingStorage, ChatCommandService, ChatCommandStagingCleanup],
  exports: [ChatCommandRepository, ChatCommandService, ChatCommandStagingCleanup, ChannelChatStagingStorage],
})
export class ChannelChatCommandModule {}
