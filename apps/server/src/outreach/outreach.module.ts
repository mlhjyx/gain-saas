import { ChannelsPersistenceModule } from '../channels/persistence/channels-persistence.module.js';
import { Module, type DynamicModule } from '@nestjs/common';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { ReplyAdviceStore, type ReplyAdviceEngine } from './reply-advice.store.js';
import { ChannelChatReadModule } from '../channels/chat/channel-chat-read.module.js';
import { FollowupDraftEvidenceService } from '../followup/draft-evidence.service.js';
import { CampaignModule } from '../campaign/campaign.module.js';
import { ConfigModule } from '../shared/config.module.js';
import { PiiCryptoModule } from '../shared/pii-crypto.module.js';
import { ServiceModule } from '../service/service.module.js';
import { TenantModule } from '../tenant/tenant.module.js';
import { CommunicationCapabilitiesController } from '../communication/communication-capabilities.controller.js';
import { ManualReplyController } from './manual-reply.controller.js';
import { ManualReplyService } from './manual-reply.service.js';
import { ManualReplySourceService } from './manual-reply-source.service.js';
import { ManualReplyStore } from './manual-reply.store.js';
import { OutreachBatchController } from './outreach-batch.controller.js';
import { OutreachBatchService } from './outreach-batch.service.js';
import { OutreachFooterService } from './outreach-footer.service.js';
import { OutreachEmailsController } from './outreach-emails.controller.js';
import { OutreachEmailsService } from './outreach-emails.service.js';
import { OutreachPublicController } from './outreach-public.controller.js';
import { OutreachReplyController } from './outreach-reply.controller.js';
import { OutreachReplyService } from './outreach-reply.service.js';
import { OutreachInboundThreadsController } from './outreach-inbound-threads.controller.js';
import { OutreachInboundThreadsService } from './outreach-inbound-threads.service.js';
import { OutreachAuthorizationConsumer } from './outreach-authorization.consumer.js';
import {
  OUTREACH_BATCH_LOCK,
  PostgresBatchLeaseLock,
} from './outreach-batch-lock.js';
import { OutreachCallsController } from './outreach-calls.controller.js';
import { OutreachCallsService } from './outreach-calls.service.js';
import { OutreachExperimentsController } from './outreach-experiments.controller.js';
import { OutreachExperimentsService } from './outreach-experiments.service.js';
import { OutreachHealthController } from './outreach-health.controller.js';
import { OutreachHealthService } from './outreach-health.service.js';
import { OutreachHealthWorker } from './outreach-health.worker.js';
import { OutreachLegalReviewsService } from './outreach-legal-reviews.service.js';
import { OutreachMetricsController } from './outreach-metrics.controller.js';
import { OutreachMetricsService } from './outreach-metrics.service.js';
import { OutreachMetricsWorker } from './outreach-metrics.worker.js';
import { OutreachReconciliationController } from './outreach-reconciliation.controller.js';
import { OutreachReconciliationService } from './outreach-reconciliation.service.js';
import { OutreachReconciliationWorker } from './outreach-reconciliation.worker.js';
import {
  OutreachLegalReviewsController,
  OutreachTemplatesController,
} from './outreach-templates.controller.js';
import { OutreachTemplatesService } from './outreach-templates.service.js';
import { OutreachIngestService } from './outreach-ingest.service.js';
import { OutreachRecipientReviewController } from './outreach-recipient-review.controller.js';
import { OutreachRecipientReviewService } from './outreach-recipient-review.service.js';
import { OutreachSendJobsService } from './outreach-send-jobs.service.js';
import { OutreachSenderWorker } from './outreach-sender.worker.js';
import {
  ImapFlowClient,
  OUTREACH_IMAP_CLIENT,
  OutreachImapPoller,
} from './outreach-imap.poller.js';
import { OutreachMailboxController } from './outreach-mailbox.controller.js';
import {
  OUTREACH_MAILBOX_DNS_RESOLVER,
  OutreachMailboxService,
} from './outreach-mailbox.service.js';
import { OutreachDomainController } from './outreach-domain.controller.js';
import { OutreachOAuthController } from './outreach-oauth.controller.js';
import { OutreachOAuthService } from './outreach-oauth.service.js';
import { OutreachWarmupController } from './outreach-warmup.controller.js';
import { OutreachWarmupService } from './outreach-warmup.service.js';
import { OutreachSeedTestController } from './outreach-seed-test.controller.js';
import { OutreachSeedTestService } from './outreach-seed-test.service.js';
import { OutreachSendController } from './outreach-send.controller.js';
import { OutreachSendControls } from './outreach-send-controls.js';
import { OutreachSendGate } from './outreach-send.gate.js';
import { OutreachSendService } from './outreach-send.service.js';
import {
  OUTREACH_TRANSPORT,
  SmtpOutreachTransport,
} from './outreach-smtp.transport.js';
import {
  EngineOutreachDncChecker,
} from './outreach-dnc.checker.js';
import {
  EngineContactEligibilityChecker,
  OUTREACH_ELIGIBILITY_CHECKER,
} from './outreach-eligibility.checker.js';
import { OutreachBounceWritebackService } from './outreach-bounce-writeback.service.js';
import { OutreachBounceWritebackWorker } from './outreach-bounce-writeback.worker.js';
import { OutreachController } from './outreach.controller.js';
import {
  OUTREACH_DNC_CHECKER,
  OutreachConsentService,
} from './outreach-consent.service.js';
import { OutreachT0Service } from './outreach-t0.service.js';
import { OutreachT1Controller } from './outreach-t1.controller.js';
import {
  NODE_DNS_RESOLVER,
  OUTREACH_DNS_RESOLVER,
  OutreachT1Service,
} from './outreach-t1.service.js';
import { OutreachGlobalSuppressionService } from './outreach-global-suppression.service.js';
import { OutreachUnsubscribeService } from './outreach-unsubscribe.service.js';

/**
 * M2 步 11-1 合规底座：同意台账、法域矩阵 v0、DNC 预检、退订 token。
 * 11-2/11-3 复用 OutreachConsentService；审批链仍走 M2.0 CampaignModule。
 */
@Module({
  imports: [ChannelsPersistenceModule, ConfigModule, PiiCryptoModule, TenantModule, CampaignModule, ServiceModule, ChannelChatReadModule],
  controllers: [
    CommunicationCapabilitiesController,
    ManualReplyController,
    OutreachController,
    OutreachBatchController,
    OutreachEmailsController,
    OutreachSendController,
    OutreachReplyController,
    OutreachInboundThreadsController,
    OutreachRecipientReviewController,
    OutreachPublicController,
    OutreachMailboxController,
    OutreachDomainController,
    OutreachOAuthController,
    OutreachSeedTestController,
    OutreachWarmupController,
    OutreachHealthController,
    OutreachExperimentsController,
    OutreachMetricsController,
    OutreachLegalReviewsController,
    OutreachTemplatesController,
    OutreachCallsController,
    OutreachReconciliationController,
    OutreachT1Controller,
  ],
  providers: [
    FollowupDraftEvidenceService,
    OutreachConsentService,
    OutreachT0Service,
    { provide: OUTREACH_DNS_RESOLVER, useValue: NODE_DNS_RESOLVER },
    { provide: OUTREACH_MAILBOX_DNS_RESOLVER, useExisting: OUTREACH_DNS_RESOLVER },
    OutreachT1Service,
    OutreachOAuthService,
    OutreachGlobalSuppressionService,
    OutreachUnsubscribeService,
    OutreachBatchService,
    OutreachFooterService,
    OutreachEmailsService,
    OutreachSendGate,
    OutreachSendControls,
    OutreachAuthorizationConsumer,
    OutreachMailboxService,
    OutreachSeedTestService,
    OutreachWarmupService,
    OutreachIngestService,
    OutreachInboundThreadsService,
    OutreachRecipientReviewService,
    ImapFlowClient,
    { provide: OUTREACH_IMAP_CLIENT, useExisting: ImapFlowClient },
    OutreachImapPoller,
    OutreachSendJobsService,
    PostgresBatchLeaseLock,
    { provide: OUTREACH_BATCH_LOCK, useExisting: PostgresBatchLeaseLock },
    OutreachSenderWorker,
    OutreachHealthService,
    OutreachHealthWorker,
    OutreachExperimentsService,
    OutreachMetricsService,
    OutreachMetricsWorker,
    OutreachReconciliationService,
    OutreachReconciliationWorker,
    OutreachLegalReviewsService,
    OutreachTemplatesService,
    OutreachCallsService,
    OutreachSendService,
    ManualReplyStore,
    ManualReplySourceService,
    ManualReplyService,
    OutreachReplyService,
    EngineOutreachDncChecker,
    { provide: OUTREACH_DNC_CHECKER, useExisting: EngineOutreachDncChecker },
    EngineContactEligibilityChecker,
    { provide: OUTREACH_ELIGIBILITY_CHECKER, useExisting: EngineContactEligibilityChecker },
    OutreachBounceWritebackService,
    OutreachBounceWritebackWorker,
    { provide: OUTREACH_TRANSPORT, useClass: SmtpOutreachTransport },
  ],
  exports: [
    OutreachT0Service,
    OutreachConsentService,
    OutreachUnsubscribeService,
    OutreachBatchService,
    OutreachFooterService,
    OutreachEmailsService,
    OutreachSendGate,
    OutreachSendService,
    ManualReplyStore,
    ManualReplySourceService,
    ManualReplyService,
    OutreachReplyService,
  ],
})
export class OutreachModule {
  // Explicit isolation-only composition. The ordinary module has no adapter,
  // performs no new reads or writes and cannot be enabled by an HTTP request.
  static withIsolatedAdvice(classify: ReplyAdviceEngine, waitMs: number): DynamicModule {
    if (process.env.NODE_ENV !== 'test') throw new Error('ISOLATED_REPLY_ADVICE_ONLY');
    return {
      module: OutreachModule,
      providers: [{
        provide: ReplyAdviceStore,
        inject: [PiiCryptoService],
        useFactory: (crypto: PiiCryptoService) => new ReplyAdviceStore(crypto, waitMs, classify),
      }],
    };
  }
}
