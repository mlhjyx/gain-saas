import { isRecoveryHeld } from '../../shared/recovery-hold.js';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { lockFollowupClass } from '../../shared/followup-classification.js';
import type { PrismaService } from '../../shared/prisma.service.js';
import { personalAuthorityCurrent } from '../../tenant/personal-authority.js';
import { ChannelDatabase, channelDatabaseErrorCode } from '../persistence/channel-database.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';

export const CHANNEL_SUBMISSION_APP_DATABASE = Symbol('CHANNEL_SUBMISSION_APP_DATABASE');

export type SubmissionDenial =
  | 'invalid_workspace'
  | 'workspace_not_found'
  | 'workspace_inactive'
  | 'channel_workspace_inactive'
  | 'publishing_disabled'
  | 'publish_quota_exhausted'
  | 'publisher_unavailable'
  | 'account_unavailable'
  | 'contract_unavailable'
  | 'quote_permission_denied'
  | 'attempt_unavailable'
  | 'lease_unavailable'
  | 'already_submitted';

export type SubmissionDecision<T> =
  | { status: 'granted'; value: T }
  | { status: 'denied'; reason: SubmissionDenial }
  | { status: 'unavailable'; reason: 'state_unconfirmed' };

interface LockedWorkspace {
  workspaceId: string;
  publishingEnabled: boolean;
  personalWhatsAppEnabled: boolean;
}

@Injectable()
export class WorkspaceSubmissionGate {
  private readonly logger = new Logger(WorkspaceSubmissionGate.name);

  constructor(
    @Inject(CHANNEL_SUBMISSION_APP_DATABASE) private readonly prisma: Pick<PrismaService, 'withWorkspace'> | null,
    private readonly database: ChannelDatabase,
  ) {}

  /** The callback only locks or records channel state. The resolved decision is returned after both transactions end. */
  async withActiveWorkspace<T>(
    workspaceId: string,
    write: (client: PoolClient, workspace: LockedWorkspace) => Promise<SubmissionDecision<T>>,
    publisher?: { actorId: string; createdAt: Date },
  ): Promise<SubmissionDecision<T>> {
    const normalized = channelWorkspaceId(workspaceId);
    if (!normalized) return { status: 'denied', reason: 'invalid_workspace' };
    if (isRecoveryHeld(normalized)) return { status: 'unavailable', reason: 'state_unconfirmed' };
    if (!this.prisma) return { status: 'unavailable', reason: 'state_unconfirmed' };

    try {
      return await this.prisma.withWorkspace<SubmissionDecision<T>>(normalized, async (main) => {
        await lockFollowupClass(main, normalized, 'shared');
        const workspace = await main.workspace.findUnique({ where: { id: normalized }, select: { status: true } });
        if (!workspace) return { status: 'denied', reason: 'workspace_not_found' };
        if (workspace.status !== 'ACTIVE') return { status: 'denied', reason: 'workspace_inactive' };

        // Take the main DB locks before the channel binding lock and keep them until the marker commits.
        if (publisher && !await personalAuthorityCurrent(main, normalized, publisher.actorId, publisher.createdAt)) {
          return { status: 'denied', reason: 'publisher_unavailable' };
        }

        return this.database.transaction<SubmissionDecision<T>>(async (client) => {
          const { rows: [binding] } = await client.query<{
            status: string; publishing_enabled: boolean; personal_whatsapp_enabled: boolean;
          }>(`
            SELECT status, publishing_enabled, personal_whatsapp_enabled
              FROM channels.workspace_bindings WHERE workspace_id = $1 FOR UPDATE
          `, [normalized]);
          if (binding?.status !== 'active') return { status: 'denied', reason: 'channel_workspace_inactive' };
          return write(client, {
            workspaceId: normalized,
            publishingEnabled: binding.publishing_enabled,
            personalWhatsAppEnabled: binding.personal_whatsapp_enabled,
          });
        });
      }, { requireTopLevel: true });
    } catch (error) {
      this.logger.warn('渠道提交资格未确认 ' + channelDatabaseErrorCode(error));
      return { status: 'unavailable', reason: 'state_unconfirmed' };
    }
  }
}
