import { Inject, Injectable } from '@nestjs/common';
import type { PrismaService } from '../../shared/prisma.service.js';
import { CHANNEL_SUBMISSION_APP_DATABASE } from '../submission/workspace-submission-gate.js';
import type { ChannelCleanupIntent } from './channel-cleanup-intent.js';
import { ChannelCleanupRepository } from './channel-cleanup.repository.js';

@Injectable()
export class ChannelCleanupWorker {
  constructor(
    @Inject(CHANNEL_SUBMISSION_APP_DATABASE) private readonly prisma: PrismaService | null,
    private readonly repository: ChannelCleanupRepository,
  ) {}

  async tick(): Promise<void> {
    const outcomes = await Promise.allSettled([this.dispatch(), this.repository.tick()]);
    const failure = outcomes.find((outcome) => outcome.status === 'rejected');
    if (failure) throw failure.reason;
  }

  private async dispatch(): Promise<void> {
    if (!this.prisma) return;
    const [intent] = await this.prisma.$queryRaw<ChannelCleanupIntent[]>`
      SELECT workspace_id::text AS "workspaceId", request_id::text AS "requestId", kind,
             approved_scope AS "approvedScope", requested_by AS "requestedBy", requested_at AS "requestedAt"
        FROM public.app_claim_channel_cleanup_intent()
    `;
    if (!intent) return;

    // The channel receipt is committed before acknowledging the main DB row. A retry reuses the key.
    await this.repository.accept(intent);
    await this.prisma.withWorkspace(intent.workspaceId, (tx) => tx.$executeRaw`
      UPDATE public.channel_cleanup_outbox SET dispatched_at = now()
       WHERE workspace_id = ${intent.workspaceId}::uuid AND request_id = ${intent.requestId}::uuid
         AND kind = ${intent.kind} AND dispatched_at IS NULL
    `);
  }
}
