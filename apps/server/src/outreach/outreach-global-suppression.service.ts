import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';

export type WorkspaceServiceSuppressionReason = 'unsubscribe_link' | 'unsubscribe' | 'complaint';

type PendingSuppression = {
  id: string;
  crypto_workspace_id: string;
  recipient_secret: string;
  reason: string | null;
  actor_id: string | null;
};
type GateStatus = { pending_count: bigint; revision: bigint };
type SyncFailure = 'TOKEN_UNAVAILABLE' | 'RECIPIENT_UNAVAILABLE' | 'ENGINE_REJECTED' | 'ENGINE_UNREACHABLE' | 'ENGINE_INVALID_ACK';

export const GLOBAL_SUPPRESSION_PENDING = 'OUTREACH_GLOBAL_SUPPRESSION_PENDING';
export const GLOBAL_SUPPRESSION_CHANGED = 'OUTREACH_GLOBAL_SUPPRESSION_CHANGED';
export const GLOBAL_SUPPRESSION_GATE_UNAVAILABLE = 'OUTREACH_GLOBAL_SUPPRESSION_GATE_UNAVAILABLE';

function normalizeSyncReason(reason: string | null | undefined): WorkspaceServiceSuppressionReason {
  if (reason === 'complaint' || reason === 'unsubscribe' || reason === 'unsubscribe_link') {
    return reason;
  }
  return 'unsubscribe_link';
}

function defaultActorForReason(reason: WorkspaceServiceSuppressionReason): string {
  return reason === 'complaint' ? 'gain-saas:complaint' : 'gain-saas:unsubscribe';
}

export async function readGlobalSuppressionGate(db: Pick<Prisma.TransactionClient, '$queryRaw'>): Promise<GateStatus> {
  const [status] = await db.$queryRaw<GateStatus[]>`
    SELECT pending_count, revision FROM public.app_global_unsubscribe_status()
  `;
  if (!status) throw new Error(GLOBAL_SUPPRESSION_GATE_UNAVAILABLE);
  return status;
}

@Injectable()
export class OutreachGlobalSuppressionService {
  private readonly logger = new Logger(OutreachGlobalSuppressionService.name);
  private draining = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: PiiCryptoService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * 在当前租户事务内将退订 / 投诉入队同步到引擎工作空间禁联接口。
   * 测试 / 演示工作空间由数据库函数跳过并返回 null。
   */
  async enqueueWorkspaceSuppressionTx(
    tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
    workspaceId: string,
    recipientEmail: string,
    reason: WorkspaceServiceSuppressionReason,
    actorId?: string | null,
  ): Promise<string | null> {
    const cleanEmail = recipientEmail.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) return null;
    const recipientSecret = this.crypto.encryptField(
      workspaceId,
      cleanEmail,
      OUTREACH_PII_PURPOSE.UNSUBSCRIBE_RECIPIENT_EMAIL,
    );
    const resolvedActor = actorId?.trim() || defaultActorForReason(reason);
    const [queued] = await tx.$queryRaw<Array<{ id: string | null }>>`
      SELECT public.app_enqueue_workspace_suppression(
        ${recipientSecret}::text,
        ${reason}::text,
        ${resolvedActor}::text
      ) AS id
    `;
    return queued?.id ?? null;
  }

  async syncQueued(id: string): Promise<void> {
    try {
      await this.drain(1, id);
    } catch {
      this.logger.warn('OUTREACH_WORKSPACE_SUPPRESSION_REPLAY_DEFERRED');
    }
  }

  async drainOnce(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      await this.drain(10, null);
    } catch {
      this.logger.warn('OUTREACH_WORKSPACE_SUPPRESSION_REPLAY_DEFERRED');
    } finally {
      this.draining = false;
    }
  }

  private async drain(limit: number, id: string | null): Promise<void> {
    const claim = randomUUID();
    const rows = await this.prisma.$queryRaw<PendingSuppression[]>`
      SELECT id, crypto_workspace_id, recipient_secret, reason, actor_id
      FROM public.app_claim_workspace_suppression(${claim}::uuid, ${limit}::integer, ${id}::uuid)
    `;

    for (const row of rows) {
      const failure = await this.deliver(row);
      await this.prisma.$queryRaw`
        SELECT public.app_finish_global_unsubscribe(${row.id}::uuid, ${claim}::uuid, ${failure}::text)
      `;
    }
  }

  private async deliver(row: PendingSuppression): Promise<SyncFailure | null> {
    const token = this.config.OUTREACH_ENGINE_SERVICE_TOKEN;
    if (!token) return 'TOKEN_UNAVAILABLE';
    let email: string;
    try {
      email = this.crypto.decryptField(
        row.crypto_workspace_id, row.recipient_secret, OUTREACH_PII_PURPOSE.UNSUBSCRIBE_RECIPIENT_EMAIL,
      );
    } catch {
      return 'RECIPIENT_UNAVAILABLE';
    }
    const reason = normalizeSyncReason(row.reason);
    const actorId = row.actor_id?.trim() || defaultActorForReason(reason);
    try {
      const response = await fetch(
        new URL('/api/v1/outreach/dnc/workspace/suppress-service', this.config.ENGINE_ORIGIN),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-service-token': token },
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
          body: JSON.stringify({
            workspaceId: row.crypto_workspace_id,
            type: 'email',
            value: email,
            reason,
            actorId,
          }),
        },
      );
      if (response.status === 404) {
        const errBody = await response.json().catch(() => null) as { error?: { code?: unknown } } | null;
        if (errBody?.error?.code === 'WORKSPACE_NOT_FOUND') {
          this.logger.warn(`OUTREACH_WORKSPACE_SUPPRESSION_DROPPED_PURGED_WORKSPACE queueId=${row.id}`);
          return null;
        }
        return 'ENGINE_REJECTED';
      }
      if (!response.ok) return 'ENGINE_REJECTED';
      const body = await response.json().catch(() => null) as {
        data?: { suppression?: { id?: unknown; active?: unknown } };
      } | null;
      return body?.data?.suppression?.active === true && typeof body?.data?.suppression?.id === 'string'
        ? null
        : 'ENGINE_INVALID_ACK';
    } catch {
      return 'ENGINE_UNREACHABLE';
    }
  }
}
