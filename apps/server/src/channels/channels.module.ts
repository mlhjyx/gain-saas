import { OutreachModule } from '../outreach/outreach.module.js';
import { ChannelChatCommandController } from './chat/channel-chat-command.controller.js';
import { LeadWaController } from './chat/lead-wa.controller.js';
import { LeadWaService } from './chat/lead-wa.service.js';
import { LeadWaConversationService } from './chat/lead-wa-conversation.service.js';
import { LeadWaProgressService } from './chat/lead-wa-progress.service.js';
import { Module } from '@nestjs/common';
import { ServiceModule } from '../service/service.module.js';
import { ConfigModule } from '../shared/config.module.js';
import { PiiCryptoModule } from '../shared/pii-crypto.module.js';
import { RealtimeEventsModule } from '../tenant/realtime-events.module.js';
import { TenantModule } from '../tenant/tenant.module.js';
import { AccountAccess } from './accounts/account-access.service.js';
import { ChannelAccountsController } from './accounts/channel-accounts.controller.js';
import { ChannelAccountsRepository } from './accounts/channel-accounts.repository.js';
import { ChannelAccountsService } from './accounts/channel-accounts.service.js';
import { ChannelConnectionsRepository } from './accounts/channel-connections.repository.js';
import { UploadPostAccountsModule } from './accounts/upload-post-accounts.module.js';
import { ChannelAssetsController } from './assets/channel-assets.controller.js';
import { ChannelAssetsModule } from './assets/channel-assets.module.js';
import { ChannelConfigModule } from './channel-config.js';
import { ChannelTenantWrite } from './channel-tenant-write.service.js';
import { ChannelChatModule } from './chat/channel-chat.module.js';
import { ChannelChatReadModule } from './chat/channel-chat-read.module.js';
import { ChannelChatCommandModule } from './chat/channel-chat-command.module.js';
import { ChannelChatContextModule } from './chat/channel-chat-context.module.js';
import { ChannelWhatsappModule } from './whatsapp/channel-whatsapp.module.js';
import { PersonalWhatsappController } from './whatsapp/personal-whatsapp.controller.js';
import { ChannelChatProvisioningController } from './chat/channel-chat-provisioning.controller.js';
import { ChannelCapabilitiesController } from './channel-capabilities.controller.js';
import { ChannelCapabilitiesService } from './channel-capabilities.service.js';
import { ChannelEventsController } from './events/channel-events.controller.js';
import { ChannelEventsModule } from './events/channel-events.module.js';
import { ChannelEventSubscriber } from './events/channel-event-subscriber.service.js';
import { ChannelsPersistenceModule } from './persistence/channels-persistence.module.js';
import { PublishBatchController } from './publishing/publish-batch.controller.js';
import { PublishBatchRepository } from './publishing/publish-batch.repository.js';
import { PublishBatchService } from './publishing/publish-batch.service.js';
import { PUBLISH_BATCH_POLICY, p0PublishBatchPolicy } from './publishing/publish-batch-policy.js';
import { PublishDraftController } from './publishing/publish-draft.controller.js';
import { PublishDraftRepository } from './publishing/publish-draft.repository.js';
import { PublishDraftService } from './publishing/publish-draft.service.js';
import { PublishExecutionRegistry } from './publishing/publish-execution.registry.js';
import { PublishResultController } from './publishing/publish-result.controller.js';
import { PublishResultRepository } from './publishing/publish-result.repository.js';
import { PublishResultService } from './publishing/publish-result.service.js';
import { PostEngagementModule } from './engagement/post-engagement.module.js';
import { ChannelsRuntimeModule } from './runtime/channels-runtime.module.js';

@Module({
  imports: [
    OutreachModule,
    TenantModule, ServiceModule, ConfigModule, PiiCryptoModule, ChannelConfigModule, ChannelsPersistenceModule,
    UploadPostAccountsModule, ChannelAssetsModule, ChannelChatModule, ChannelChatReadModule, ChannelChatCommandModule, ChannelChatContextModule, ChannelWhatsappModule, ChannelsRuntimeModule, ChannelEventsModule, RealtimeEventsModule, PostEngagementModule,
  ],
  controllers: [
    LeadWaController, ChannelChatCommandController,
    ChannelCapabilitiesController, ChannelAccountsController, ChannelAssetsController, ChannelEventsController,
    PublishBatchController, PublishDraftController, PublishResultController, ChannelChatProvisioningController, PersonalWhatsappController,
  ],
  providers: [
    LeadWaService, LeadWaProgressService, LeadWaConversationService,
    ChannelCapabilitiesService, ChannelTenantWrite, AccountAccess, ChannelAccountsRepository,
    ChannelConnectionsRepository, ChannelAccountsService, PublishBatchRepository, PublishBatchService,
    PublishDraftRepository, PublishDraftService,
    PublishExecutionRegistry, PublishResultRepository, PublishResultService, ChannelEventSubscriber,
    { provide: PUBLISH_BATCH_POLICY, useValue: p0PublishBatchPolicy },
  ],
})
export class ChannelsModule {}
