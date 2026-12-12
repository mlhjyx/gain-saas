import { Module } from '@nestjs/common';
import { PrismaService } from '../../shared/prisma.service.js';
import { ChannelsPersistenceModule } from '../persistence/channels-persistence.module.js';
import { PublishingSubmissionService } from './publishing-submission.service.js';
import { CHANNEL_SUBMISSION_APP_DATABASE, WorkspaceSubmissionGate } from './workspace-submission-gate.js';

@Module({
  imports: [ChannelsPersistenceModule],
  providers: [
    {
      provide: CHANNEL_SUBMISSION_APP_DATABASE,
      useFactory: () => {
        const url = process.env.APP_DATABASE_URL?.trim();
        return url ? new PrismaService({ datasourceUrl: url, enforcePrincipal: true }) : null;
      },
    },
    WorkspaceSubmissionGate,
    PublishingSubmissionService,
  ],
  exports: [CHANNEL_SUBMISSION_APP_DATABASE, WorkspaceSubmissionGate, PublishingSubmissionService],
})
export class ChannelsSubmissionModule {}
