import { Logger, Module } from '@nestjs/common';
import { PiiCryptoModule } from '../../shared/pii-crypto.module.js';
import { TenantModule } from '../../tenant/tenant.module.js';
import { CHANNEL_CONFIG, ChannelConfigModule, type ChannelConfig } from '../channel-config.js';
import { UploadPostAccountsModule } from '../accounts/upload-post-accounts.module.js';
import { ChannelTenantWrite } from '../channel-tenant-write.service.js';
import { ChannelEventsModule } from '../events/channel-events.module.js';
import { ChannelsPersistenceModule } from '../persistence/channels-persistence.module.js';
import { PostAnalyticsService } from './post-analytics.service.js';
import { PostCommentsService } from './post-comments.service.js';
import { PostEngagementController } from './post-engagement.controller.js';
import { PostEngagementRepository } from './post-engagement.repository.js';
import { PostEngagementSyncWorker } from './post-engagement-sync.worker.js';
import {
  CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT,
  UploadPostEngagementClient,
} from './upload-post-engagement.client.js';
import { UploadPostWebhookController } from './upload-post-webhook.controller.js';
import { UploadPostWebhookService } from './upload-post-webhook.service.js';

const logger = new Logger('PostEngagementModule');

export function uploadPostEngagementClientFactory(config: ChannelConfig): UploadPostEngagementClient | null {
  if (!config.uploadPost.apiKey) return null;
  try {
    return new UploadPostEngagementClient(config.uploadPost.baseUrl, config.uploadPost.apiKey);
  } catch (error) {
    logger.warn('Upload-Post 互动数据客户端未启用: ' + (error instanceof Error ? error.message : 'INVALID_CONFIG'));
    return null;
  }
}

@Module({
  imports: [TenantModule, ChannelConfigModule, ChannelsPersistenceModule, PiiCryptoModule, ChannelEventsModule, UploadPostAccountsModule],
  controllers: [PostEngagementController, UploadPostWebhookController],
  providers: [
    {
      provide: CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT,
      inject: [CHANNEL_CONFIG],
      useFactory: uploadPostEngagementClientFactory,
    },
    ChannelTenantWrite,
    PostEngagementRepository,
    PostAnalyticsService,
    PostCommentsService,
    UploadPostWebhookService,
    PostEngagementSyncWorker,
  ],
  exports: [
    CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT,
    ChannelTenantWrite,
    PostEngagementRepository,
    PostAnalyticsService,
    PostCommentsService,
    PostEngagementSyncWorker,
  ],
})
export class PostEngagementModule {}
