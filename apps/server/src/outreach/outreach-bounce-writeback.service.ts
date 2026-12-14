import type { Prisma } from '@prisma/client';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';
import { Inject, Injectable, Logger } from '@nestjs/common';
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

/**
 * 退信回写队列（缺口 3 P2）：把 SaaS 观测到的退信（SMTP 5xx 硬拒 / DSN 退信）
 * 回写引擎 `POST /contact-points/{pointId}/bounce-events`，让引擎的四态账本
 * 从真实退信中学习（hard → INVALID 粘滞；soft ×3 → UNKNOWN + 24h 重验）。
 *
 * 入队即幂等：((contactPointId, messageId)) 唯一索引吸收重复；
 * 未配置 OUTREACH_ENGINE_SERVICE_TOKEN 时入队照常、drain 跳过（不烧尝试次数）。
 */
@Injectable()
export class OutreachBounceWritebackService {
  private readonly logger = new Logger(OutreachBounceWritebackService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly principals: FollowupServicePrincipals,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly crypto: PiiCryptoService,
  ) {}

  /** Commit the retry record with the rejection, never after the send lock is released. */
  async enqueueTx(tx: Prisma.TransactionClient, workspaceId: string, input: BounceWritebackInput): Promise<void> {
    if (!input.contactPointId && (input.event !== 'hard_bounce' || !/(?:^| )5\.1\.1$/u.test(input.smtpCode ?? ''))) return;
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
            select: { status: true, originKind: true, originId: true },
          });
          if (pending?.status !== 'PENDING') return false;
          const { originKind, originId } = pending;
          if (originId && (originKind === 'reply' || originKind === 'send') &&
              await isCurrentLiveFollowupSource(tx, row.workspaceId, { kind: originKind, id: originId })) {
            if (row.contactPointId) return true;
            if (row.event !== 'hard_bounce' || !/(?:^| )5\.1\.1$/u.test(row.smtpCode ?? '')) return false;
            const origin = originKind === 'send'
              ? await tx.outreachSend.findFirst({ where: { id: originId, workspaceId: row.workspaceId,
                  bounceType: 'HARD', deliveryState: 'NOT_SENT' }, select: { recipientEmail: true } })
              : await tx.outreachReply.findFirst({ where: { id: originId, workspaceId: row.workspaceId,
                  kind: 'BOUNCE', bounceType: 'HARD' }, select: { recipientEmail: true } });
            if (!origin?.recipientEmail) throw new Error('BOUNCE_RECIPIENT_UNAVAILABLE');
            return this.crypto.decryptField(row.workspaceId, origin.recipientEmail, originKind === 'send'
              ? OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL : OUTREACH_PII_PURPOSE.REPLY_RECIPIENT_EMAIL);
          }
          await tx.outreachBounceWriteback.updateMany({
            where: { id: row.id, status: 'PENDING' },
            data: { status: 'FAILED', lastError: 'FOLLOWUP_SOURCE_EXCLUDED' },
          });
          return false;
        });
        if (!eligible) {
          skipped += 1;
          continue;
        }
        const path = row.contactPointId
          ? `/api/v1/contact-points/${encodeURIComponent(row.contactPointId)}/bounce-events`
          : '/api/v1/outreach/dnc/suppress';
        const result = await fetch(new URL(path, this.config.ENGINE_ORIGIN), {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-service-token': serviceToken },
          redirect: 'error', signal: AbortSignal.timeout(10_000),
          body: JSON.stringify(row.contactPointId ? {
            workspaceId: row.workspaceId, event: row.event, messageId: row.messageId,
            ...(row.smtpCode ? { smtpCode: row.smtpCode } : {}), receivedAt: row.receivedAt.toISOString(),
          } : { email: eligible, reason: 'hard_bounce', source: 'gain-saas:hard_bounce' }),
        });
        if (result.status >= 400) {
          // 404 CONTACT_POINT_NOT_FOUND（联系点被删）属永久失败，不再重试
          const permanent = result.status === 404 || result.status === 409;
          throw Object.assign(new Error(`引擎回写失败（HTTP ${result.status}）`), { permanent });
        }
        if (!row.contactPointId && (await result.json() as { data?: { suppressed?: boolean } }).data?.suppressed !== true) {
          throw new Error('BOUNCE_ACK_INVALID');
        }
        done += await this.prisma.withWorkspace(row.workspaceId, async tx => {
          const updated = await tx.outreachBounceWriteback.updateMany({
            where: { workspaceId: row.workspaceId, id: row.id, status: 'PENDING' },
            data: { status: 'DONE', lastError: null },
          });
          if (updated.count) await recordServiceAudit(tx, actor, 'outreach.bounce.writeback', row.id, 'engine_recorded');
          return updated.count;
        });
      } catch (error) {
        const permanent = (error as { permanent?: boolean }).permanent === true;
        const message = permanent ? 'BOUNCE_WRITEBACK_REJECTED' : 'BOUNCE_WRITEBACK_RETRY';
        const attempts = row.attempts + 1;
        const terminal = permanent || attempts >= MAX_ATTEMPTS;
        await this.prisma.withWorkspace(row.workspaceId, (tx) =>
          tx.outreachBounceWriteback.updateMany({
            where: { id: row.id, status: 'PENDING' },
            data: { status: terminal ? 'FAILED' : 'PENDING', attempts, lastError: message },
          }),
        );
        if (terminal) {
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
