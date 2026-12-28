import { Logger, Module } from '@nestjs/common';
import { CHANNEL_CONFIG, ChannelConfigModule, type ChannelConfig } from '../channel-config.js';
import { ChannelsPersistenceModule } from '../persistence/channels-persistence.module.js';
import { UploadPostBindingSync } from './upload-post-binding-sync.js';
import { ChannelAuthorizationCleanup } from './channel-authorization-cleanup.service.js';
import { CHANNEL_UPLOAD_POST_ACCOUNT_CLIENT, UploadPostAccountClient } from './upload-post-account-client.js';

const logger = new Logger('UploadPostAccountsModule');

@Module({
  imports: [ChannelConfigModule, ChannelsPersistenceModule],
  providers: [
    {
      provide: CHANNEL_UPLOAD_POST_ACCOUNT_CLIENT,
      inject: [CHANNEL_CONFIG],
      useFactory: ({ uploadPost }: ChannelConfig) => {
        if (!uploadPost.apiKey || !uploadPost.returnUrl) return null;
        try {
          return new UploadPostAccountClient({
            baseUrl: uploadPost.baseUrl,
            apiKey: uploadPost.apiKey,
            returnUrl: uploadPost.returnUrl,
          });
        } catch {
          logger.warn('Facebook 授权连接配置无效');
          return null;
        }
      },
    },
    UploadPostBindingSync, ChannelAuthorizationCleanup,
  ],
  exports: [CHANNEL_UPLOAD_POST_ACCOUNT_CLIENT, UploadPostBindingSync, ChannelAuthorizationCleanup],
})
export class UploadPostAccountsModule {}
