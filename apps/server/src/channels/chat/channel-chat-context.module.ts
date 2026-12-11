import { Module } from '@nestjs/common';
import { ServiceModule } from '../../service/service.module.js';
import { PiiCryptoModule } from '../../shared/pii-crypto.module.js';
import { ConfigModule } from '../../shared/config.module.js';
import { TenantModule } from '../../tenant/tenant.module.js';
import { ChannelsPersistenceModule } from '../persistence/channels-persistence.module.js';
import { ChannelChatContextController } from './channel-chat-context.controller.js';
import { ChatBuyerLeadService } from './chat-buyer-lead.service.js';
import { ChatContextService } from './chat-context.service.js';

/** CH-25：会话上下文的读写与解除，资料访问沿现有 GainOS/引擎读权限。 */
@Module({
  imports: [TenantModule, ServiceModule, ConfigModule, PiiCryptoModule, ChannelsPersistenceModule],
  controllers: [ChannelChatContextController],
  providers: [ChatBuyerLeadService, ChatContextService],
})
export class ChannelChatContextModule {}