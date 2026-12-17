import { IsolatedMailPause } from '../outreach/isolated-mail-pause.service.js';
import { MailPauseController } from '../purchases/purchase-pause.js';
import { PurchaseReminderService } from '../purchases/purchase-reminder.service.js';
import { Module, type DynamicModule } from '@nestjs/common';
import type { AppConfig } from '../config/configuration.js';
import { CHAT_COMMUNICATION_SOURCE, type SyntheticSource } from '../channels/chat/chat-communication-source.js';
import { ChatCommunicationController } from '../channels/chat/chat-communication.controller.js';
import { ChatCommunicationService } from '../channels/chat/chat-communication.service.js';
import { ChatReadRepository } from '../channels/chat/chat-read.repository.js';
import { ChannelDatabase } from '../channels/persistence/channel-database.js';
import { ManualReplyController } from '../outreach/manual-reply.controller.js';
import { ManualReplyDispatch } from '../outreach/manual-reply-dispatch.js';
import { ManualReplyService } from '../outreach/manual-reply.service.js';
import { ManualReplySourceService } from '../outreach/manual-reply-source.service.js';
import { ManualReplyStore } from '../outreach/manual-reply.store.js';
import { MANUAL_REPLY_STUB, type ManualReplyStub } from '../outreach/manual-reply.types.js';
import { ManualReplyImapReader, OutreachImapPoller } from '../outreach/outreach-imap.poller.js';
import { EngineTokenSigner } from '../service/engine-token.signer.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { AdminGuard } from '../tenant/admin.guard.js';
import { SessionService } from '../tenant/session.service.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { CommunicationCapabilitiesController } from './communication-capabilities.controller.js';
import { COMMUNICATION_TRANSPORT, CommunicationClient, type CommunicationTransport } from './communication-client.js';
import { MailCommunicationController } from './mail-communication.controller.js';
import { MAIL_AI_READER, MailCommunicationService } from './mail-communication.service.js';

interface IsolatedDependencies {
  config: Pick<AppConfig, 'OUTREACH_ENTERPRISE_APPROVAL_REQUIRED' | 'OUTREACH_APPROVAL_TTL_HOURS'>;
  sessions: SessionService;
  prisma: PrismaService;
  crypto: PiiCryptoService;
  channels: ChannelDatabase;
  signer: EngineTokenSigner;
  transport: CommunicationTransport;
  mailbox: Pick<OutreachImapPoller, 'readReplyOriginal' | 'readReplyBody'> & { mode: 'stub' };
  originals: ManualReplyImapReader;
  loopback: ManualReplyStub;
  messages: SyntheticSource;
}

/** No production imports or fallback transports. The isolated host supplies every I/O boundary. */
@Module({})
export class CommunicationModule {
  static isolated(deps: IsolatedDependencies): DynamicModule {
    if (process.env.NODE_ENV !== 'test' || process.env.COMMUNICATION_MODE !== 'stub' ||
        ![deps.transport, deps.mailbox, deps.messages, deps.loopback].every(adapter => adapter?.mode === 'stub') ||
        !deps.originals || !(deps.config.OUTREACH_APPROVAL_TTL_HOURS > 0)) {
      throw new Error('COMMUNICATION_DISABLED');
    }
    const mailbox = {
      readReplyOriginal: deps.mailbox.readReplyOriginal.bind(deps.mailbox),
      readReplyBody: deps.mailbox.readReplyBody.bind(deps.mailbox),
    };
    return {
      module: CommunicationModule,
      controllers: [MailPauseController, CommunicationCapabilitiesController, ManualReplyController, MailCommunicationController, ChatCommunicationController],
      providers: [
        { provide: PrismaService, useValue: deps.prisma },
        { provide: ChannelDatabase, useValue: deps.channels },
        { provide: SessionService, useValue: deps.sessions },
        { provide: EngineTokenSigner, useValue: deps.signer },
        { provide: PiiCryptoService, useValue: deps.crypto },
        { provide: APP_CONFIG, useValue: deps.config },
        { provide: COMMUNICATION_TRANSPORT, useValue: deps.transport },
        { provide: MAIL_AI_READER, useValue: mailbox },
        { provide: OutreachImapPoller, useValue: mailbox },
        { provide: ManualReplyImapReader, useValue: deps.originals },
        { provide: MANUAL_REPLY_STUB, useValue: deps.loopback },
        { provide: 'MANUAL_REPLY_DISPATCH', useValue: new ManualReplyDispatch(deps.prisma, deps.crypto) },
        { provide: CHAT_COMMUNICATION_SOURCE, useValue: deps.messages },
        TenantGuard, AdminGuard, IsolatedMailPause, PurchaseReminderService, CommunicationClient, ManualReplyStore, ManualReplySourceService,
        ManualReplyService, MailCommunicationService, ChatReadRepository, ChatCommunicationService,
      ],
    };
  }
}
