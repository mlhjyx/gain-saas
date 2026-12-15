import { Global, Module } from '@nestjs/common';
import { TenantModule } from '../tenant/tenant.module.js';
import { ChannelsSubmissionModule } from '../channels/submission/channels-submission.module.js';
import { CHANNEL_SUBMISSION_APP_DATABASE } from '../channels/submission/workspace-submission-gate.js';
import { PrismaService } from '../shared/prisma.service.js';
import { ContentEvidenceController } from './content-evidence.controller.js';
import { ContentEvidenceService } from './content-evidence.service.js';
import { WhatsappContentGuardService } from './whatsapp-content-guard.js';

@Global()
@Module({
  imports: [TenantModule],
  controllers: [ContentEvidenceController],
  providers: [ContentEvidenceService, WhatsappContentGuardService],
  exports: [ContentEvidenceService, WhatsappContentGuardService],
})
export class ContentEvidenceModule {}

// Reuse the submission gate's low-privilege connection. No tenant signer in this provider.
@Global()
@Module({
  imports: [ChannelsSubmissionModule],
  providers: [
    { provide: PrismaService, useExisting: CHANNEL_SUBMISSION_APP_DATABASE },
    ContentEvidenceService,
    WhatsappContentGuardService,
  ],
  exports: [ContentEvidenceService, WhatsappContentGuardService],
})
export class ContentEvidenceWorkerModule {}
