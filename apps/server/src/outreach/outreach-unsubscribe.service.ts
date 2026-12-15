import { GoneException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { AuditService } from '../shared/audit.service.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { lockFollowupClass } from '../shared/followup-classification.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { appendFollowupOutcome, linkOutcomeTouch, outcomeTouch } from '../followup/followup-outcome.service.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { OutreachGlobalSuppressionService } from './outreach-global-suppression.service.js';
import { lockOutreachContact } from './outreach-dispatch-lock.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';

/** 退订链接有效期 ≥90 天（CAN-SPAM / GDPR 最低 30 天以上留余，防延迟退订失效）。 */
const TOKEN_TTL_MS = 90 * 24 * 3600_000;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function invalidToken(): never {
  throw new NotFoundException({
    error: {
      code: 'OUTREACH_UNSUBSCRIBE_TOKEN_INVALID',
      message: '退订链接无效',
    },
  });
}

function expiredToken(): never {
  throw new GoneException({
    error: {
      code: 'OUTREACH_UNSUBSCRIBE_TOKEN_EXPIRED',
      message: '退订链接已过期，可点击重新发起退订',
      reissuePath: '/api/public/outreach/unsubscribe/reissue',
    },
  });
}

/**
 * 一次性退订 token（M2 步 11-1 服务层；公共端点在 11-4 接线）。
 * 只存 SHA-256；无效/过期 404，重复使用幂等成功且不重复写 OPT_OUT。
 */
@Injectable()
export class OutreachUnsubscribeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly globalSuppression: OutreachGlobalSuppressionService,
    @Optional() private readonly crypto?: PiiCryptoService,
  ) {}

  async issue(
    tenant: OutreachTenant,
    contactRef: string,
    recipientEmail?: string | null,
    localOnly = false,
  ) {
    if (!UUID_RE.test(contactRef)) invalidToken();
    const email =
      typeof recipientEmail === 'string' && recipientEmail.includes('@')
        ? recipientEmail.trim().toLowerCase().slice(0, 320)
        : null;
    const storedEmail = this.crypto
      ? this.crypto.encryptNullableField(
          tenant.workspaceId,
          email,
          OUTREACH_PII_PURPOSE.UNSUBSCRIBE_RECIPIENT_EMAIL,
        )
      : email;
    const token = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const expiresAt = new Date(Date.now() + TOKEN_TTL_MS);
    const row = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachUnsubscribeToken.create({
        data: {
          workspaceId: tenant.workspaceId,
          contactRef,
          recipientEmail: storedEmail,
          localOnly,
          tokenHash,
          expiresAt,
        },
      }),
    );
    await this.audit.record({
      realm: tenant.senderActor ? 'service' : 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'outreach.unsubscribe_token.issued',
      target: contactRef,
      detail: { tokenId: row.id, expiresAt: expiresAt.toISOString() },
    });
    return { token, expiresAt, tokenId: row.id };
  }

  /** S-40：只读检查退订链接状态（绝不泄露邮箱或工作空间信息），便于过期链接提供重新发起退订入口。 */
  async inspectToken(token: unknown): Promise<'valid' | 'used' | 'expired' | 'invalid'> {
    if (typeof token !== 'string' || token.length < 16 || token.length > 128) return 'invalid';
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const [found] = await this.prisma.$queryRaw<Array<{
      id: string;
      workspace_id: string;
      contact_ref: string;
      expires_at: Date;
      used_at: Date | null;
    }>>`SELECT id, workspace_id, contact_ref, expires_at, used_at FROM public.app_lookup_unsubscribe_token(${tokenHash}::char(64))`;
    if (!found) return 'invalid';
    if (found.used_at) return 'used';
    if (found.expires_at.getTime() <= Date.now()) return 'expired';
    return 'valid';
  }

  async consume(token: unknown): Promise<{ alreadyUsed: boolean }> {
    return this.executeUnsubscribe(token, { allowExpired: false });
  }

  /**
   * S-40：超过 90 天原有效期的退订链接仍允许收件人重新发起退订，
   * 写入 OPT_OUT、产出退订事件并排队同步工作空间禁联（幂等且不泄露任何 PII）。
   */
  async reinitiateFromExpired(token: unknown): Promise<{ alreadyUsed: boolean; reinitiated: boolean }> {
    const res = await this.executeUnsubscribe(token, { allowExpired: true });
    return { alreadyUsed: res.alreadyUsed, reinitiated: res.reinitiated };
  }

  private async executeUnsubscribe(
    token: unknown,
    options: { allowExpired: boolean },
  ): Promise<{ alreadyUsed: boolean; reinitiated: boolean }> {
    if (typeof token !== 'string' || token.length < 16 || token.length > 128) invalidToken();
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const [found] = await this.prisma.$queryRaw<Array<{
      id: string;
      workspace_id: string;
      contact_ref: string;
      expires_at: Date;
      used_at: Date | null;
    }>>`SELECT id, workspace_id, contact_ref, expires_at, used_at FROM public.app_lookup_unsubscribe_token(${tokenHash}::char(64))`;
    if (!found) invalidToken();
    if (found.used_at) return { alreadyUsed: true, reinitiated: false };
    const isExpired = found.expires_at.getTime() <= Date.now();
    if (isExpired && !options.allowExpired) expiredToken();

    const workspaceId = found.workspace_id;
    const result = await this.prisma.withWorkspace(workspaceId, async tx => {
      await lockFollowupProjection(tx, workspaceId);
      await lockFollowupClass(tx, workspaceId, 'shared');
      await lockOutreachContact(tx, workspaceId, found.contact_ref);
      const claimed = await tx.outreachUnsubscribeToken.updateMany({
        where: { workspaceId, id: found.id, usedAt: null }, data: { usedAt: new Date() },
      });
      if (!claimed.count) return { alreadyUsed: true, queueId: null };

      const [saved] = await tx.$queryRaw<Array<{ localOnly: boolean; hasRecipient: boolean }>>`
        SELECT local_only AS "localOnly", recipient_email IS NOT NULL AS "hasRecipient"
        FROM public.outreach_unsubscribe_token WHERE workspace_id = ${workspaceId}::uuid AND id = ${found.id}::uuid
      `;
      const classification = await tx.followupWorkspaceClass.findUnique({
        where: { workspaceId }, select: { dataClass: true },
      });
      const localOnly = saved.localOnly || classification?.dataClass === 'test' || classification?.dataClass === 'demo';
      const previous = await tx.outreachConsent.findFirst({
        where: { workspaceId, contactRef: found.contact_ref, channel: 'email' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { status: true },
      });
      const consent = await tx.outreachConsent.create({
        data: {
          workspaceId, contactRef: found.contact_ref, channel: 'email', status: 'OPT_OUT',
          source: isExpired ? 'unsubscribe:reinitiated' : 'unsubscribe',
          lawfulBasis: 'consent_withdrawal',
          evidence: {
            tokenId: found.id,
            ...(isExpired ? { expiredTokenReinitiated: true } : {}),
            ...(localOnly ? { localOnly: true } : {}),
          },
        },
      });
      const audit = { workspaceId, realm: 'service', actorId: found.id, target: found.id };
      await tx.auditLog.create({ data: {
        ...audit, action: 'outreach.consent.opted_out',
        detail: { reason: isExpired ? 'public_unsubscribe_token_reinitiated' : 'public_unsubscribe_token' },
      } });
      if (previous?.status !== 'OPT_OUT') {
        const send = await tx.outreachSend.findUnique({
          where: { workspaceId_unsubscribeTokenId: { workspaceId, unsubscribeTokenId: found.id } },
          select: { id: true },
        });
        const message = send && await tx.followupMessage.findUnique({
          where: { workspaceId_sendId: { workspaceId, sendId: send.id } },
          include: { thread: { include: { touch: outcomeTouch } } },
        });
        const link = linkOutcomeTouch(message?.thread?.touch, message?.threadId ?? undefined);
        await appendFollowupOutcome(tx, {
          workspaceId, origin: { kind: 'consent', id: consent.id }, eventType: 'unsubscribed',
          producerCode: 'outreach_compliance', actorKind: 'service', observed: 'system_observed',
          occurredAt: consent.createdAt, link: { ...link, subjectRef: link.subjectRef ?? found.contact_ref },
          evidence: { kind: 'consent_record', id: consent.id }, localOnly,
        });
      }
      if (localOnly || !saved.hasRecipient) return { alreadyUsed: false, queueId: null };
      const [queued] = await tx.$queryRaw<Array<{ id: string | null }>>`
        SELECT public.app_enqueue_global_unsubscribe(${found.id}::uuid) AS id
      `;
      if (!queued?.id) throw new Error('OUTREACH_GLOBAL_SUPPRESSION_ENQUEUE_FAILED');
      await tx.auditLog.create({ data: {
        ...audit, action: 'outreach.unsubscribe.global_pending', detail: { reason: 'queued_for_engine' },
      } });
      return { alreadyUsed: false, queueId: queued.id };
    });
    if (result.queueId) await this.globalSuppression.syncQueued(result.queueId);
    return { alreadyUsed: result.alreadyUsed, reinitiated: isExpired && !result.alreadyUsed };
  }
}
