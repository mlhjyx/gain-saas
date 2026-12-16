import './shared/channel-env.js';
import { recoveryConfigured } from './shared/recovery-hold.js';
import 'reflect-metadata';
import { Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { AppConfig } from './config/configuration.js';
import { ContentEvidenceWorkerModule } from './content-evidence/content-evidence.module.js';
import { PiiCryptoService } from './shared/pii-crypto.service.js';
import { PrismaService } from './shared/prisma.service.js';
import { UploadPostAccountsModule } from './channels/accounts/upload-post-accounts.module.js';
import { ChannelAssetsModule } from './channels/assets/channel-assets.module.js';
import { CHANNEL_CONFIG, ChannelConfigModule, hasForbiddenChannelWorkerEnv, type ChannelConfig } from './channels/channel-config.js';
import { chatwootClientFactory } from './channels/chat/channel-chat.module.js';
import { ChannelChatStagingStorage } from './channels/chat/channel-chat-staging.storage.js';
import { ChatCommandRepository } from './channels/chat/chat-command.repository.js';
import { ChatCommandStagingCleanup } from './channels/chat/chat-command-staging-cleanup.service.js';
import { ChatCommandWorkerService } from './channels/chat/chat-command-worker.service.js';
import { ChatDeliveryRepository } from './channels/chat/chat-delivery.repository.js';
import { ChatHooksService } from './channels/chat/chat-hooks.service.js';
import { ChatPeerResolverService } from './channels/chat/chat-peer-resolver.service.js';
import { ChatPlatformDeliveryWorkerService } from './channels/chat/chat-platform-delivery-worker.service.js';
import { ChatProvisioningRepository } from './channels/chat/chat-provisioning.repository.js';
import { ChatProvisioningService } from './channels/chat/chat-provisioning.service.js';
import { ChatReadRepository } from './channels/chat/chat-read.repository.js';
import { CHANNEL_CHATWOOT_CLIENT } from './channels/chat/chatwoot-client.js';
import { ChannelCleanupRepository } from './channels/cleanup/channel-cleanup.repository.js';
import { ChannelCleanupWorker } from './channels/cleanup/channel-cleanup.worker.js';
import { ChannelChanges } from './channels/events/channel-changes.service.js';
import { ChannelEventPublisher } from './channels/events/channel-event-publisher.service.js';
import {
  ChannelDatabase,
  ChannelDatabaseError,
  channelDatabaseErrorCode,
} from './channels/persistence/channel-database.js';
import { ChannelsPersistenceModule } from './channels/persistence/channels-persistence.module.js';
import { PublishExecutionRegistry } from './channels/publishing/publish-execution.registry.js';
import { PublishWorkRepository } from './channels/publishing/publish-work.repository.js';
import { PublishWorker } from './channels/publishing/publish-worker.service.js';
import { PostAnalyticsService } from './channels/engagement/post-analytics.service.js';
import { PostEngagementRepository } from './channels/engagement/post-engagement.repository.js';
import { PostEngagementSyncWorker } from './channels/engagement/post-engagement-sync.worker.js';
import { uploadPostEngagementClientFactory } from './channels/engagement/post-engagement.module.js';
import { CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT } from './channels/engagement/upload-post-engagement.client.js';
import { ChannelWorker } from './channels/runtime/channel-worker.service.js';
import { ChannelsRuntimeModule } from './channels/runtime/channels-runtime.module.js';
import { ChannelsSubmissionModule } from './channels/submission/channels-submission.module.js';
import { CHANNEL_SUBMISSION_APP_DATABASE } from './channels/submission/workspace-submission-gate.js';
import { personalWhatsappBridgeFactory } from './channels/whatsapp/channel-whatsapp.module.js';
import { CHANNEL_WHATSAPP_BRIDGE_CLIENT } from './channels/whatsapp/personal-whatsapp-bridge.client.js';
import { PersonalWhatsappRepository } from './channels/whatsapp/personal-whatsapp.repository.js';
import { PersonalWhatsappService } from './channels/whatsapp/personal-whatsapp.service.js';

/**
 * 独立渠道 Worker 容器：只装配渠道后台执行与清理所需的最小依赖，不加载主站
 * ConfigModule / TenantModule / ServiceModule，也不需要主站会话密钥、引擎私钥或主库属主连接。
 */
@Module({
  imports: [
    ChannelConfigModule,
    ChannelsPersistenceModule,
    ChannelsRuntimeModule,
    ChannelsSubmissionModule,
    ContentEvidenceWorkerModule,
    UploadPostAccountsModule,
    ChannelAssetsModule,
  ],
  providers: [
    {
      provide: PiiCryptoService,
      inject: [CHANNEL_CONFIG],
      useFactory: ({ publishingCrypto }: ChannelConfig) => new PiiCryptoService({
        PII_KEYRING_JSON: publishingCrypto.keyringJson,
        PII_ENCRYPTION_KEY: publishingCrypto.legacyKey,
      } as AppConfig),
    },
    {
      // 复用提交门禁的单一低权限主库连接，不重复触发 Nest 生命周期钩子；未配置主库时对回调校验 fail-closed。
      provide: PrismaService,
      inject: [CHANNEL_SUBMISSION_APP_DATABASE],
      useFactory: (mainDb: PrismaService | null) => ({
        withWorkspace: mainDb
          ? mainDb.withWorkspace.bind(mainDb)
          : () => Promise.reject(new ChannelDatabaseError('CHANNEL_MAIN_DATABASE_NOT_CONFIGURED')),
      }),
    },
    ChannelEventPublisher,
    ChannelChanges,
    PublishExecutionRegistry,
    PublishWorkRepository,
    PublishWorker,
    { provide: CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT, useFactory: uploadPostEngagementClientFactory, inject: [CHANNEL_CONFIG] },
    PostEngagementRepository,
    PostAnalyticsService,
    PostEngagementSyncWorker,
    { provide: CHANNEL_CHATWOOT_CLIENT, useFactory: chatwootClientFactory, inject: [CHANNEL_CONFIG] },
    ChatProvisioningRepository,
    ChatProvisioningService,
    { provide: CHANNEL_WHATSAPP_BRIDGE_CLIENT, useFactory: personalWhatsappBridgeFactory, inject: [CHANNEL_CONFIG] },
    PersonalWhatsappRepository,
    PersonalWhatsappService,
    ChatReadRepository,
    ChatDeliveryRepository,
    ChatCommandRepository,
    ChannelChatStagingStorage,
    ChatCommandStagingCleanup,
    ChatPeerResolverService,
    ChatCommandWorkerService,
    ChatPlatformDeliveryWorkerService,
    ChatHooksService,
    ChannelCleanupRepository,
    ChannelCleanupWorker,
    ChannelWorker,
  ],
})
class ChannelWorkerModule {}

const logger = new Logger('ChannelWorker');

function startupErrorCode(error: unknown): string {
  if (error instanceof ChannelDatabaseError) return error.code;
  const message = error instanceof Error ? error.message : '';
  if (message.includes('DATABASE_PRINCIPAL_INVALID')) return 'CHANNEL_MAIN_DATABASE_PRINCIPAL_INVALID';
  const name = error instanceof Error ? error.name : '';
  if (name.startsWith('PrismaClient') || message.includes("Can't reach database server")) {
    return 'CHANNEL_MAIN_DATABASE_UNAVAILABLE';
  }
  return channelDatabaseErrorCode(error);
}

async function bootstrap(): Promise<void> {
  if (recoveryConfigured()) throw new Error('RECOVERY_HOLD: automatic workers must stay stopped');
  if (hasForbiddenChannelWorkerEnv()) {
    throw new ChannelDatabaseError('CHANNEL_WORKER_FORBIDDEN_ENV');
  }
  const app = await NestFactory.createApplicationContext(ChannelWorkerModule, {
    logger: ['log', 'warn', 'error'],
    abortOnError: false,
  });
  const worker = app.get(ChannelWorker);
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    try {
      await worker.stop();
    } finally {
      await app.close();
    }
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void close().catch((error: unknown) => {
        logger.error(JSON.stringify({
          event: 'channel_worker.close_failed',
          errorCode: startupErrorCode(error),
        }));
        process.exitCode = 1;
      });
    });
  }

  try {
    const schema = await app.get(ChannelDatabase).schemaStatus();
    if (schema.state !== 'ready') {
      logger.error(JSON.stringify({
        event: 'channel_worker.start_blocked',
        reason: 'CHANNEL_WORKER_SCHEMA_NOT_READY',
        schema,
      }));
      throw new ChannelDatabaseError('CHANNEL_WORKER_SCHEMA_NOT_READY');
    }
    worker.start({ schema });
    try {
      await worker.waitForInitialHeartbeat();
    } catch (error) {
      logger.error(JSON.stringify({ event: 'channel_worker.start_blocked', reason: startupErrorCode(error) }));
      throw error;
    }
  } catch (error) {
    await close();
    throw error;
  }
}

void bootstrap().catch((error: unknown) => {
  logger.error(JSON.stringify({
    event: 'channel_worker.start_failed',
    errorCode: startupErrorCode(error),
  }));
  process.exitCode = 1;
});
