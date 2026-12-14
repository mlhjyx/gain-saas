import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { canonicalizeSuppressionChannel } from '@gain-saas/shared';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';

export type WorkspaceServiceSuppressionReason = 'unsubscribe_link' | 'unsubscribe' | 'complaint' | 'reply_cooldown';

type PendingSuppression = {
  id: string;
  crypto_workspace_id: string;
  recipient_secret: string;
  reason: string | null;
  actor_id: string | null;
  cooldown_until: Date | null;
};
type GateStatus = { pending_count: bigint; revision: bigint };
type RetryableSyncFailure =
  | 'TOKEN_UNAVAILABLE'
  | 'RECIPIENT_UNAVAILABLE'
  | 'ENGINE_REJECTED'
  | 'ENGINE_UNREACHABLE'
  | 'ENGINE_INVALID_ACK';
type TerminalSyncFailure = 'ENGINE_INVALID_VALUE' | 'ENGINE_VALIDATION_ERROR';
type DeliverySettlement =
  | { outcome: 'SYNCED'; failureCode: null }
  | { outcome: 'WORKSPACE_GONE'; failureCode: null }
  | { outcome: 'TERMINAL_FAILED'; failureCode: TerminalSyncFailure }
  | { outcome: 'RETRY'; failureCode: RetryableSyncFailure };

export const GLOBAL_SUPPRESSION_PENDING = 'OUTREACH_GLOBAL_SUPPRESSION_PENDING';
export const GLOBAL_SUPPRESSION_CHANGED = 'OUTREACH_GLOBAL_SUPPRESSION_CHANGED';
export const GLOBAL_SUPPRESSION_GATE_UNAVAILABLE = 'OUTREACH_GLOBAL_SUPPRESSION_GATE_UNAVAILABLE';

function normalizeSyncReason(reason: string | null | undefined): WorkspaceServiceSuppressionReason {
  if (reason === 'reply_cooldown' || reason === 'complaint' || reason === 'unsubscribe' || reason === 'unsubscribe_link') {
    return reason;
  }
  return 'unsubscribe_link';
}

function defaultActorForReason(reason: WorkspaceServiceSuppressionReason): string {
  return reason === 'complaint' ? 'gain-saas:complaint' : 'gain-saas:unsubscribe';
}

/**
 * 读取退订/投诉同步门状态。
 * - 在 `withWorkspace` 事务内调用时，数据库函数仅统计当前工作空间未结单（非终态）的待同步行；
 * - 在租户事务外调用时，返回全平台未结单（非终态）待同步总数。
 * （表名与函数名沿用历史 `global` 前缀，实际同步目标已切换为工作空间级禁联。）
 */
export async function readGlobalSuppressionGate(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
): Promise<GateStatus> {
  const [status] = await db.$queryRaw<GateStatus[]>`
    SELECT pending_count, revision FROM public.app_global_unsubscribe_status()
  `;
  if (!status) throw new Error(GLOBAL_SUPPRESSION_GATE_UNAVAILABLE);
  return status;
}

/**
 * 工作空间退订/投诉持久同步队列服务（沿用历史类名与表名 `outreach_global_suppression_pending`）：
 * 负责将退订链接与服务身份 IMAP 观测到的退订/投诉可靠派发到引擎
 * `POST /api/v1/outreach/dnc/workspace/suppress-service`。
 */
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
   * - 测试 / 演示工作空间由数据库函数跳过并返回 null；
   * - 无法按引擎口径规范化的邮箱不入队（记录告警并保留本空间 OPT_OUT 同意记录），避免阻塞发信门。
   */
  async enqueueWorkspaceSuppressionTx(
    tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
    workspaceId: string,
    recipientEmail: string,
    reason: WorkspaceServiceSuppressionReason,
    actorId?: string | null,
    until?: Date,
  ): Promise<string | null> {
    const canonicalEmail = canonicalizeSuppressionChannel('email', recipientEmail);
    if (!canonicalEmail) {
      this.logger.warn(
        `OUTREACH_WORKSPACE_SUPPRESSION_SKIPPED_INVALID_EMAIL workspaceId=${workspaceId} reason=${reason}`,
      );
      return null;
    }
    const recipientSecret = this.crypto.encryptField(
      workspaceId,
      canonicalEmail,
      OUTREACH_PII_PURPOSE.UNSUBSCRIBE_RECIPIENT_EMAIL,
    );
    const resolvedActor = actorId?.trim() || defaultActorForReason(reason);
    const [queued] = await tx.$queryRaw<Array<{ id: string | null }>>`
      SELECT public.app_enqueue_workspace_suppression_v2(
        ${recipientSecret}::text,
        ${reason}::text,
        ${resolvedActor}::text,
        ${until ?? null}::timestamptz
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
      SELECT id, crypto_workspace_id, recipient_secret, reason, actor_id, cooldown_until
      FROM public.app_claim_workspace_suppression_v2(${claim}::uuid, ${limit}::integer, ${id}::uuid)
    `;

    for (const row of rows) {
      const settlement = await this.deliver(row);
      await this.prisma.$queryRaw`
        SELECT public.app_finish_workspace_suppression(
          ${row.id}::uuid,
          ${claim}::uuid,
          ${settlement.outcome}::text,
          ${settlement.failureCode}::text
        )
      `;
    }
  }

  private async deliver(row: PendingSuppression): Promise<DeliverySettlement> {
    const until = row.cooldown_until;
    if (row.reason === 'reply_cooldown') {
      if (!until) return { outcome: 'RETRY', failureCode: 'ENGINE_REJECTED' };
      if (until.getTime() <= Date.now()) return { outcome: 'SYNCED', failureCode: null };
    }
    const token = this.config.OUTREACH_ENGINE_SERVICE_TOKEN;
    if (!token) return { outcome: 'RETRY', failureCode: 'TOKEN_UNAVAILABLE' };
    let email: string;
    try {
      email = this.crypto.decryptField(
        row.crypto_workspace_id,
        row.recipient_secret,
        OUTREACH_PII_PURPOSE.UNSUBSCRIBE_RECIPIENT_EMAIL,
      );
    } catch {
      return { outcome: 'RETRY', failureCode: 'RECIPIENT_UNAVAILABLE' };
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
            ...(until ? { cooldownUntil: until.toISOString() } : {}),
          }),
        },
      );
      if (response.status === 404) {
        const errBody = (await response.json().catch(() => null)) as {
          error?: { code?: unknown };
        } | null;
        if (errBody?.error?.code === 'WORKSPACE_NOT_FOUND') {
          this.logger.warn(
            `OUTREACH_WORKSPACE_SUPPRESSION_DROPPED_PURGED_WORKSPACE queueId=${row.id}`,
          );
          return { outcome: 'WORKSPACE_GONE', failureCode: null };
        }
        return { outcome: 'RETRY', failureCode: 'ENGINE_REJECTED' };
      }
      // A rolling upgrade can leave the engine on the old enum. Retain the row for replay.
      if (response.status === 400 && until) return { outcome: 'RETRY', failureCode: 'ENGINE_REJECTED' };
      if (response.status === 400) {
        const errBody = (await response.json().catch(() => null)) as {
          error?: { code?: unknown };
        } | null;
        const code = errBody?.error?.code;
        if (code === 'WORKSPACE_SUPPRESSION_INVALID_VALUE') {
          this.logger.error(
            `OUTREACH_WORKSPACE_SUPPRESSION_TERMINAL_FAILED queueId=${row.id} code=ENGINE_INVALID_VALUE reason=${reason}`,
          );
          return { outcome: 'TERMINAL_FAILED', failureCode: 'ENGINE_INVALID_VALUE' };
        }
        if (code === 'VALIDATION_ERROR') {
          this.logger.error(
            `OUTREACH_WORKSPACE_SUPPRESSION_TERMINAL_FAILED queueId=${row.id} code=ENGINE_VALIDATION_ERROR reason=${reason}`,
          );
          return { outcome: 'TERMINAL_FAILED', failureCode: 'ENGINE_VALIDATION_ERROR' };
        }
        return { outcome: 'RETRY', failureCode: 'ENGINE_REJECTED' };
      }
      if (!response.ok) return { outcome: 'RETRY', failureCode: 'ENGINE_REJECTED' };
      const body = (await response.json().catch(() => null)) as {
        data?: { suppression?: { id?: unknown; active?: unknown; reason?: unknown } };
      } | null;
      return body?.data?.suppression?.active === true &&
        (!until || body.data.suppression.reason === 'reply_cooldown') &&
        typeof body?.data?.suppression?.id === 'string'
        ? { outcome: 'SYNCED', failureCode: null }
        : { outcome: 'RETRY', failureCode: 'ENGINE_INVALID_ACK' };
    } catch {
      return { outcome: 'RETRY', failureCode: 'ENGINE_UNREACHABLE' };
    }
  }
}
