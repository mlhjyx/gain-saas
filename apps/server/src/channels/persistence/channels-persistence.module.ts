import { Module } from '@nestjs/common';
import { ChannelConfigModule } from '../channel-config.js';
import { ChannelDatabase } from './channel-database.js';
import { ChannelRepository } from './channel.repository.js';

@Module({
  imports: [ChannelConfigModule],
  providers: [ChannelDatabase, ChannelRepository],
  exports: [ChannelDatabase, ChannelRepository],
})
export class ChannelsPersistenceModule {}
