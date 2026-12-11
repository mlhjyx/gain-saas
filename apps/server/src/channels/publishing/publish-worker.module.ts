import { Module } from '@nestjs/common';
import { ChannelConfigModule } from '../channel-config.js';
import { ChannelEventsModule } from '../events/channel-events.module.js';
import { ChannelsPersistenceModule } from '../persistence/channels-persistence.module.js';
import { ChannelsRuntimeModule } from '../runtime/channels-runtime.module.js';
import { ChannelsSubmissionModule } from '../submission/channels-submission.module.js';
import { PublishExecutionRegistry } from './publish-execution.registry.js';
import { PublishWorker } from './publish-worker.service.js';
import { PublishWorkRepository } from './publish-work.repository.js';

@Module({
  imports: [ChannelConfigModule, ChannelsPersistenceModule, ChannelsRuntimeModule, ChannelsSubmissionModule, ChannelEventsModule],
  providers: [PublishWorker, PublishExecutionRegistry, PublishWorkRepository],
  exports: [PublishWorker],
})
export class PublishWorkerModule {}
