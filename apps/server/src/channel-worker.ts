import './shared/load-env.js';
import 'reflect-metadata';
import { Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { UploadPostAccountsModule } from './channels/accounts/upload-post-accounts.module.js';
import { ChannelAssetsModule } from './channels/assets/channel-assets.module.js';
import { ChannelChatCommandModule } from './channels/chat/channel-chat-command.module.js';
import { ChannelChatDeliveryModule } from './channels/chat/channel-chat-delivery.module.js';
import { ChannelChatModule } from './channels/chat/channel-chat.module.js';
import { ChannelChatReadModule } from './channels/chat/channel-chat-read.module.js';
import { ChannelWhatsappModule } from './channels/whatsapp/channel-whatsapp.module.js';
import { ChannelConfigModule } from './channels/channel-config.js';
import { ChannelCleanupRepository } from './channels/cleanup/channel-cleanup.repository.js';
import { ChannelCleanupWorker } from './channels/cleanup/channel-cleanup.worker.js';
import { ChannelDatabase, ChannelDatabaseError, channelDatabaseErrorCode } from './channels/persistence/channel-database.js';
import { ChannelsPersistenceModule } from './channels/persistence/channels-persistence.module.js';
import { PublishWorkerModule } from './channels/publishing/publish-worker.module.js';
import { ChannelWorker } from './channels/runtime/channel-worker.service.js';
import { ChannelsRuntimeModule } from './channels/runtime/channels-runtime.module.js';
import { ChannelsSubmissionModule } from './channels/submission/channels-submission.module.js';

@Module({
  imports: [ChannelConfigModule, ChannelsRuntimeModule, ChannelsSubmissionModule, UploadPostAccountsModule,
    ChannelAssetsModule, ChannelChatModule, ChannelChatReadModule, ChannelChatCommandModule, ChannelChatDeliveryModule, ChannelWhatsappModule, PublishWorkerModule, ChannelsPersistenceModule],
  providers: [ChannelWorker, ChannelCleanupRepository, ChannelCleanupWorker],
})
class ChannelWorkerModule {}

const logger = new Logger('ChannelWorker');

async function bootstrap(): Promise<void> {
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
        logger.error('渠道 Worker 关闭失败 ' + channelDatabaseErrorCode(error));
        process.exitCode = 1;
      });
    });
  }

  try {
    const schema = await app.get(ChannelDatabase).schemaStatus();
    if (schema.state !== 'ready') throw new ChannelDatabaseError('CHANNEL_WORKER_SCHEMA_NOT_READY');
    worker.start();
  } catch (error) {
    await close();
    throw error;
  }
}

void bootstrap().catch((error: unknown) => {
  logger.error('渠道 Worker 启动失败 ' + channelDatabaseErrorCode(error));
  process.exitCode = 1;
});
