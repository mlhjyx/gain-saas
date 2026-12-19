import type { Prisma } from '@prisma/client';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  FollowupServicePrincipals, recordServiceAudit, requireServiceActor,
} from '../followup/service-principals.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { isCurrentLiveFollowupSource, lockFollowupClass } from '../shared/followup-classification.js';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';

export type BounceEvent = 'hard_bounce' | 'soft_bounce';

export interface BounceWritebackInput {
  contactPointId: string | null;
  origin: { kind: 'reply' | 'send'; id: string };
  event: BounceEvent;
  messageId: string;
  smtpCode?: string | null;
  receivedAt?: Date;
}

const MAX_ATTEMPTS = 5;
const DRAIN_BATCH = 25;

class BounceRejection extends Error {}

async function requireBounceReceipt(response: Response, event: string): Promise<void> {
  // Only persist known codes. Neither an arbitrary 409 nor an unverified replay
  // proves delivery to the original address. FAILED rows remain in recovery review.
  const body = await response.json().catch(() => null) as {
    error?: { code?: unknown };
    data?: { status?: unknown; action?: unknown; duplicate?: unknown };
  } | null;
  const code = body?.error?.code;
  if (response.status === 409 && (
    code === 'OUTREACH_BOUNCE_REPLAY_CONFLICT' ||
    code === 'OUTREACH_BOUNCE_REPLAY_TARGET_UNVERIFIED' ||
    code === 'WORKSPACE_SUPPRESSION_SOURCE_CONFLICT' ||
    code === 'CONTACT_BOUNCE_NOT_EMAIL'
  )) throw new BounceRejection(code);
  if (response.status === 404 && code === 'CONTACT_POINT_NOT_FOUND') {
    throw new BounceRejection(code);
  }
  const receipt = body?.data;
  if (response.status === 200 && !body?.error && receipt?.status === 'recorded') {
    if (receipt.duplicate === true && receipt.action === 'duplicate') return;
    if (receipt.duplicate === false && (
      (event === 'hard_bounce' && receipt.action === 'invalidated') ||
      (event === 'soft_bounce' && (receipt.action === 'recorded' || receipt.action === 'rescheduled'))
    )) return;
  }
  throw new Error('BOUNCE_WRITEBACK_RETRY');
}

/**
 * 退信回写队列（缺口 3 P2）：把 SaaS 观测到的已绑定联系点退信（SMTP 5xx 硬拒 / IMAP DSN 退信）
 * 回写引擎 `POST /contact-points/{pointId}/bounce-events`，让引擎的四态账本
 * 从真实退信中学习（hard → INVALID 粘滞；soft ×3 → UNKNOWN + 24h 重验）。
 *
 * 严格约束：
 * - 无联系点（contactPointId 为空）的硬退信与手工粘贴退信只在当前工作空间本地停发，绝不调用平台级跨租户接口；
 * - 入队即幂等：((contactPointId, messageId)) 唯一索引吸收重复；
 * - 未配置 OUTREACH_ENGINE_SERVICE_TOKEN 时入队照常、drain 跳过（不烧尝试次数）。
 */
@Injectable()
export class OutreachBounceWritebackService {
  private readonly logger = new Logger(OutreachBounceWritebackService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly principals: FollowupServicePrincipals,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() private readonly _crypto?: PiiCryptoService,
  ) {}

  /** Commit the retry record with the rejection, never after the send lock is released. */
  async enqueueTx(tx: Prisma.TransactionClient, workspaceId: string, input: BounceWritebackInput): Promise<void> {
    if (!input.contactPointId) return;
    if (!await isCurrentLiveFollowupSource(tx, workspaceId, input.origin)) return;
    await tx.outreachBounceWriteback.createMany({
      data: [{
        workspaceId, contactPointId: input.contactPointId, originKind: input.origin.kind,
        originId: input.origin.id, event: input.event, messageId: input.messageId.slice(0, 256),
        smtpCode: input.smtpCode?.slice(0, 64) ?? null, receivedAt: input.receivedAt ?? new Date(),
      }],
      skipDuplicates: true,
    });
  }

  /** worker tick：经 SECURITY DEFINER FOR UPDATE SKIP LOCKED 抢占 PENDING 避免多副本重复回写。 */
  async drain(): Promise<{ done: number; failed: number; skipped: number }> {
    const serviceToken = this.config.OUTREACH_ENGINE_SERVICE_TOKEN;
    if (!serviceToken) return { done: 0, failed: 0, skipped: 0 };
    const rawRows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        workspace_id: string;
        contact_point_id: string | null;
        event: string;
        message_id: string;
        smtp_code: string | null;
        received_at: Date;
        attempts: number;
      }>
    >`SELECT id, workspace_id, contact_point_id, event, message_id, smtp_code, received_at, attempts
      FROM public.app_list_pending_bounce_writebacks(${DRAIN_BATCH}::integer, ${MAX_ATTEMPTS}::integer)`;
    const rows = rawRows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      contactPointId: row.contact_point_id,
      event: row.event,
      messageId: row.message_id,
      smtpCode: row.smtp_code,
      receivedAt: row.received_at,
      attempts: row.attempts,
    }));
    let done = 0;
    let failed = 0;
    let skipped = 0;
    for (const row of rows) {
      const actor = await this.principals.resolve(row.workspaceId, 'outreach_bounce_writeback');
      if (!actor) {
        skipped += 1;
        continue;
      }
      try {
        const eligible = await this.prisma.withWorkspace(row.workspaceId, async (tx) => {
          await lockFollowupClass(tx, row.workspaceId, 'shared');
          await requireServiceActor(tx, actor, 'outreach_bounce_writeback');
          const pending = await tx.outreachBounceWriteback.findUnique({
            where: { id: row.id },
            select: { status: true, attempts: true, originKind: true, originId: true },
          });
          if (pending?.status !== 'PENDING' || pending.attempts !== row.attempts) return false;
          if (!row.contactPointId) {
            await tx.outreachBounceWriteback.updateMany({
              where: { id: row.id, status: 'PENDING' },
              data: { status: 'FAILED', lastError: 'BOUNCE_CONTACT_POINT_REQUIRED' },
            });
            return false;
          }
          const { originKind, originId } = pending;
          if (originId && (originKind === 'reply' || originKind === 'send') &&
              await isCurrentLiveFollowupSource(tx, row.workspaceId, { kind: originKind, id: originId })) {
            return true;
          }
          await tx.outreachBounceWriteback.updateMany({
            where: { id: row.id, status: 'PENDING' },
            data: { status: 'FAILED', lastError: 'FOLLOWUP_SOURCE_EXCLUDED' },
          });
          return false;
        });
        if (!eligible || !row.contactPointId) {
          skipped += 1;
          continue;
        }
        const path = `/api/v1/contact-points/${encodeURIComponent(row.contactPointId)}/bounce-events`;
        const result = await fetch(new URL(path, this.config.ENGINE_ORIGIN), {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-service-token': serviceToken },
          redirect: 'error', signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({
            workspaceId: row.workspaceId, event: row.event, messageId: row.messageId,
            ...(row.smtpCode ? { smtpCode: row.smtpCode } : {}), receivedAt: row.receivedAt.toISOString(),
          }),
        });
        await requireBounceReceipt(result, row.event);
        done += await this.prisma.withWorkspace(row.workspaceId, async tx => {
          const updated = await tx.outreachBounceWriteback.updateMany({
            where: { workspaceId: row.workspaceId, id: row.id, status: 'PENDING' },
            data: { status: 'DONE', lastError: null },
          });
          if (updated.count) await recordServiceAudit(tx, actor, 'outreach.bounce.writeback', row.id, 'engine_recorded');
          return updated.count;
        });
      } catch (error) {
        const permanent = error instanceof BounceRejection;
        const message = permanent ? error.message : 'BOUNCE_WRITEBACK_RETRY';
        const attempts = row.attempts + 1;
        const terminal = permanent || attempts >= MAX_ATTEMPTS;
        const updated = await this.prisma.withWorkspace(row.workspaceId, (tx) =>
          tx.outreachBounceWriteback.updateMany({
            where: { workspaceId: row.workspaceId, id: row.id, status: 'PENDING', attempts: row.attempts },
            data: { status: terminal ? 'FAILED' : 'PENDING', attempts, lastError: message },
          }),
        );
        if (terminal && updated.count) {
          this.logger.warn(`退信回写终结失败 row=${row.id} code=${message}`);
          failed += 1;
        } else {
          skipped += 1;
        }
      }
    }
    return { done, failed, skipped };
  }
}
