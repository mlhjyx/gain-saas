import {
  BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException,
} from '@nestjs/common';
import { canonicalizeSuppressionChannel } from '@gain-saas/shared';
import type { OutreachRecipientReview, Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { AuditService } from '../shared/audit.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { lockFollowupClass } from '../shared/followup-classification.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { mailboxReadScope } from './mailbox-content.js';
import { mailboxSnapshot, verifyAfterHydration, verifyMailboxSnapshot, type MailboxSnapshot } from './sent-history.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { noLocalSuppressionKeys } from './outreach-dnc.checker.js';
import { prepareLocalSuppressionWrite } from './local-suppression-protection.js';
import { lockOutreachContact, lockOutreachReplyStop } from './outreach-dispatch-lock.js';
import { OutreachGlobalSuppressionService } from './outreach-global-suppression.service.js';
import { requireReviewer } from './outreach-handoff.js';
import { OutreachImapPoller } from './outreach-imap.poller.js';
import { normalizeCompanyKey, recipientDomain } from './outreach-company-scope.js';
import { reviewAddressKeys } from './outreach-recipient-review.store.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';
import { ContactAvatarsService, type ContactAvatarView } from '../tenant/contact-avatars.service.js';

export { heldRecipientAddresses, createRecipientReviewTx } from './outreach-recipient-review.store.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUSES = ['PENDING', 'CONFIRMED', 'DISMISSED'] as const;

const listQuery = z.object({
  status: z.enum([...STATUSES, 'ALL']).default('PENDING'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().regex(UUID_RE).optional(),
});
const decisionBody = z.strictObject({
  commandId: z.string().regex(UUID_RE),
  decision: z.enum(['confirm', 'dismiss']),
  personalOnly: z.literal(true).optional(),
  note: z.string().trim().max(500).optional(),
});

type ReviewRow = OutreachRecipientReview & {
  reply: { subject: string | null };
  inboundMessage: { erasedAt: Date | null; erasureHoldAt: Date | null } | null;
};

function hasSignal(row: OutreachRecipientReview, id: string): boolean {
  return Array.isArray(row.signals) && row.signals.some(s => (s as { id?: string })?.id === id);
}

function invalid(message: string): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}
function notFound(): never {
  throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '待核记录不存在' } });
}
function conflict(code: string, message: string): never {
  throw new ConflictException({ error: { code, message } });
}

const reviewInclude = {
  reply: { select: { subject: true } },
  inboundMessage: { select: { erasedAt: true, erasureHoldAt: true } },
} satisfies Prisma.OutreachRecipientReviewInclude;

/**
 * 疑似拒联待核：仅管理员查看原件并裁决。确认后写回本空间已有的本地停联和持久同步；
 * 判为误报只关闭所选这一条，不删除任何同意、退订、投诉或其他待核，也不会触发发送。
 */
@Injectable()
export class OutreachRecipientReviewService {
  private readonly logger = new Logger(OutreachRecipientReviewService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly crypto?: PiiCryptoService,
    @Optional() private readonly suppression?: OutreachGlobalSuppressionService,
    @Optional() private readonly imap?: OutreachImapPoller,
    @Optional() private readonly contactAvatars?: ContactAvatarsService,
    @Optional() @Inject(APP_CONFIG) private readonly config?: AppConfig,
  ) {}

  private async reviewAccess(tx: Prisma.TransactionClient, tenant: OutreachTenant, before: MailboxSnapshot = null) {
    await requireReviewer(tx, tenant);
    const scope = await mailboxReadScope(tx, tenant, this.config, before?.issuedAt);
    verifyMailboxSnapshot(before, scope);
    return {
      visible: { workspaceId: tenant.workspaceId, ...(scope && { AND: [scope.review] }) },
      snapshot: mailboxSnapshot(scope),
      scope,
    };
  }

  private open(workspaceId: string, stored: string | null, purpose: string): string | null {
    if (!stored) return null;
    try {
      return this.crypto ? this.crypto.decryptField(workspaceId, stored, purpose) : stored;
    } catch {
      return null;
    }
  }

  private originalAvailable(row: Pick<ReviewRow, 'originalErasedAt' | 'inboundMessageId' | 'inboundMessage'>): boolean {
    if (row.originalErasedAt) return false;
    if (!row.inboundMessageId) return true;
    return !!row.inboundMessage && !row.inboundMessage.erasedAt && !row.inboundMessage.erasureHoldAt;
  }

  private summary(
    row: ReviewRow,
    companyName: string | null,
    contactAvatar: ContactAvatarView | null = null,
  ) {
    const ws = row.workspaceId;
    return {
      id: row.id, status: row.status, kind: row.kind,
      companyScope: Boolean((row.companyKey || row.domainKey) && !row.companyReleasedAt),
      companyReleasedAt: row.companyReleasedAt?.toISOString() ?? null,
      personalSuppressed: hasSignal(row, 'personal.suppressed'),
      personalRefused: hasSignal(row, 'personal.refused'),
      recipientEmail: this.open(ws, row.recipientEmail, OUTREACH_PII_PURPOSE.RECIPIENT_REVIEW_EMAIL),
      senderVerified: row.senderVerified,
      signals: Array.isArray(row.signals) ? row.signals : [],
      longReply: row.longReply, subjectOnly: row.subjectOnly, automatic: row.automatic,
      legacyAction: row.legacyAction,
      subject: row.reply.subject,
      receivedAt: row.receivedAt.toISOString(), createdAt: row.createdAt.toISOString(),
      decidedAt: row.decidedAt?.toISOString() ?? null, decidedBy: row.decidedBy, decisionNote: row.decisionNote,
      origin: {
        replyId: row.replyId, sendId: row.sendId, batchId: row.batchId, draftId: row.draftId,
        contactRef: row.contactRef, companyName, source: row.source, contactAvatar,
      },
      originalAvailable: this.originalAvailable(row),
    };
  }

  private async companies(tx: Prisma.TransactionClient, workspaceId: string, draftIds: string[]) {
    const drafts = draftIds.length ? await tx.outreachDraft.findMany({
      where: { workspaceId, id: { in: [...new Set(draftIds)] } }, select: { id: true, companyName: true },
    }) : [];
    return new Map(drafts.map((draft) => [draft.id, draft.companyName]));
  }

  async list(tenant: OutreachTenant, rawQuery: unknown) {
    const parsed = listQuery.safeParse(rawQuery ?? {});
    if (!parsed.success) invalid('查询参数不合法');
    const { status, limit, cursor } = parsed.data;
    const { workspaceId } = tenant;
    const { baseResult, avatarTargets, snapshot } = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const { visible, snapshot, scope } = await this.reviewAccess(tx, tenant);
      const base = { ...visible, ...(status === 'ALL' ? {} : { status }) };
      const anchor = cursor ? await tx.outreachRecipientReview.findFirst({
        where: { ...visible, id: cursor }, select: { id: true, createdAt: true },
      }) : null;
      if (cursor && !anchor) invalid('cursor 不存在');
      const rows = await tx.outreachRecipientReview.findMany({
        where: anchor ? { ...base, OR: [
          { createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: anchor.id } },
        ] } : base,
        include: reviewInclude,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      });
      const page = rows.slice(0, limit);
      const names = await this.companies(tx, workspaceId, page.map((row) => row.draftId));
      const preparedTargets = this.contactAvatars?.canReadPersonalAvatars(tenant)
        ? await this.contactAvatars.prepareRecipientReviewTargetsTx(
            tx,
            tenant,
            page.map((row) => ({
              id: row.id,
              draftId: row.draftId,
              contactRef: row.contactRef,
              contactPointId: row.contactPointId,
              recipientEmail: this.open(workspaceId, row.recipientEmail, OUTREACH_PII_PURPOSE.RECIPIENT_REVIEW_EMAIL),
            })),
            this.crypto,
            scope,
          )
        : [];
      return {
        baseResult: {
          items: page.map((row) => this.summary(row, names.get(row.draftId) ?? null, null)),
          nextCursor: rows.length > limit ? page.at(-1)!.id : null,
          pendingCount: await tx.outreachRecipientReview.count({ where: { ...visible, status: 'PENDING' } }),
          pilot: true, // Kept for older clients. Review is available in every workspace.
        },
        avatarTargets: preparedTargets,
        snapshot,
      };
    });
    if (avatarTargets.length === 0 || !this.contactAvatars) {
      return baseResult;
    }
    const avatars = await this.contactAvatars.hydrateRecipientReviewAvatars(tenant, avatarTargets);
    await verifyAfterHydration(this.prisma, tenant, this.config, snapshot);
    return {
      ...baseResult,
      items: baseResult.items.map((item) => ({
        ...item,
        origin: { ...item.origin, contactAvatar: avatars.get(item.id) ?? null },
      })),
    };
  }

  private async companyImpact(tx: Prisma.TransactionClient, row: ReviewRow) {
    if (row.companyReleasedAt || (!row.companyKey && !row.domainKey)) return {};
    const ws = row.workspaceId;
    const domain = row.domainKey ? recipientDomain(this.open(ws, row.recipientEmail, OUTREACH_PII_PURPOSE.RECIPIENT_REVIEW_EMAIL)) : null;
    const contacts = new Set<string>([row.contactRef]);
    let cursor: string | undefined;
    const matchedNames = new Map<string, boolean>();
    for (;;) {
      const page = await tx.outreachDraft.findMany({
        where: { workspaceId: ws, ...(cursor && { id: { gt: cursor } }) },
        select: { id: true, contactRef: true, companyName: true, recipientEmail: true },
        take: 500, orderBy: { id: 'asc' },
      });
      for (const draft of page) {
        const name = normalizeCompanyKey(draft.companyName);
        if (name && row.companyKey && !matchedNames.has(name)) {
          matchedNames.set(name, reviewAddressKeys(this.crypto, ws, 'company\0' + name).includes(row.companyKey));
        }
        if ((name && matchedNames.get(name)) ||
            (domain && recipientDomain(this.open(ws, draft.recipientEmail, OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL)) === domain)) {
          contacts.add(draft.contactRef);
        }
      }
      if (page.length < 500) break;
      cursor = page.at(-1)!.id;
    }
    return { companyDomain: domain, affectedContactCount: contacts.size };
  }

  async releaseCompany(tenant: OutreachTenant, id: string, body: unknown) {
    const parsed = z.strictObject({ reason: z.string().trim().min(1).max(500) }).safeParse(body);
    if (!parsed.success) invalid('请填写解除公司限制的原因，最多 500 字');
    const { workspaceId, userId } = tenant;
    return this.prisma.withWorkspace(workspaceId, async tx => {
      const { visible } = await this.reviewAccess(tx, tenant);
      await lockOutreachReplyStop(tx, workspaceId);
      const row = await tx.outreachRecipientReview.findFirst({ where: { ...visible, id } });
      if (!row) notFound();
      if (row.status !== 'CONFIRMED' || !(row.companyKey || row.domainKey)) {
        conflict('RECIPIENT_REVIEW_NOT_COMPANY', '只可解除已确认的公司限制');
      }
      if (row.companyReleasedAt) return { companyReleasedAt: row.companyReleasedAt.toISOString() };
      const now = new Date();
      const changed = await tx.outreachRecipientReview.updateMany({
        where: { ...visible, id, status: 'CONFIRMED', companyReleasedAt: null },
        data: { companyReleasedAt: now },
      });
      if (changed.count !== 1) conflict('RECIPIENT_REVIEW_CHANGED', '限制已变化，请刷新');
      await tx.auditLog.create({ data: {
        realm: 'tenant', actorId: userId, workspaceId, target: id,
        action: 'outreach.recipient_review.company_released',
        detail: { reason: parsed.data.reason, releasedAt: now.toISOString() },
      } });
      return { companyReleasedAt: now.toISOString() };
    });
  }

  async detail(tenant: OutreachTenant, id: string) {
    if (!UUID_RE.test(id)) notFound();
    const { workspaceId } = tenant;
    const { baseDetail, avatarTargets, snapshot } = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const { visible, snapshot, scope } = await this.reviewAccess(tx, tenant);
      const row = await tx.outreachRecipientReview.findFirst({ where: { ...visible, id }, include: reviewInclude });
      if (!row) notFound();
      const names = await this.companies(tx, workspaceId, [row.draftId]);
      const available = this.originalAvailable(row);
      const preparedTargets = this.contactAvatars?.canReadPersonalAvatars(tenant)
        ? await this.contactAvatars.prepareRecipientReviewTargetsTx(
            tx,
            tenant,
            [
              {
                id: row.id,
                draftId: row.draftId,
                contactRef: row.contactRef,
                contactPointId: row.contactPointId,
                recipientEmail: this.open(workspaceId, row.recipientEmail, OUTREACH_PII_PURPOSE.RECIPIENT_REVIEW_EMAIL),
              },
            ],
            this.crypto,
            scope,
          )
        : [];
      return {
        baseDetail: {
          ...this.summary(row, names.get(row.draftId) ?? null, null),
          ...await this.companyImpact(tx, row),
          excerpt: available ? this.open(workspaceId, row.excerpt, OUTREACH_PII_PURPOSE.RECIPIENT_REVIEW_EXCERPT) : null,
          excerptTruncated: available && row.excerptTruncated,
        },
        avatarTargets: preparedTargets,
        snapshot,
      };
    });
    if (avatarTargets.length === 0 || !this.contactAvatars) {
      return baseDetail;
    }
    const avatars = await this.contactAvatars.hydrateRecipientReviewAvatars(tenant, avatarTargets);
    await verifyAfterHydration(this.prisma, tenant, this.config, snapshot);
    return {
      ...baseDetail,
      origin: { ...baseDetail.origin, contactAvatar: avatars.get(baseDetail.id) ?? null },
    };
  }

  /** 原件沿用回信正文的读取与校验；仅管理员，访问留审计（不含正文）。 */
  async original(tenant: OutreachTenant, id: string) {
    if (!UUID_RE.test(id)) notFound();
    const { workspaceId, userId } = tenant;
    const { row, snapshot } = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const { visible, snapshot } = await this.reviewAccess(tx, tenant);
      const found = await tx.outreachRecipientReview.findFirst({ where: { ...visible, id }, include: reviewInclude });
      if (!found) notFound();
      await tx.auditLog.create({ data: {
        realm: 'tenant', actorId: userId, workspaceId, action: 'outreach.recipient_review.original_viewed', target: id,
      } });
      return { row: found, snapshot };
    });
    if (!this.originalAvailable(row) || !this.imap) return { format: 'unavailable' as const, body: null };
    const saved = row.reviewOriginal
      ? this.open(workspaceId, row.reviewOriginal, OUTREACH_PII_PURPOSE.RECIPIENT_REVIEW_ORIGINAL) : null;
    const result = saved
      ? z.object({ format: z.enum(['text', 'html']), body: z.string() }).parse(JSON.parse(saved))
      : await this.imap.readReplyBody(workspaceId, row.replyId, { includeEmptyBodySubject: true }, tenant);
    if (result.format === 'unavailable' || !result.body?.trim()) return { format: 'unavailable' as const, body: null };
    // Mailbox reads may outlive a membership change or erasure. Record successful
    // disclosure separately from attempts and recheck before returning the body.
    return this.prisma.withWorkspace(workspaceId, async tx => {
      const { visible } = await this.reviewAccess(tx, tenant, snapshot);
      const current = await tx.outreachRecipientReview.findFirst({
        where: { ...visible, id, replyId: row.replyId }, include: reviewInclude,
      });
      if (!current || !this.originalAvailable(current)) return { format: 'unavailable' as const, body: null };
      if (result.format !== 'excerpt' && current.reviewOriginal === row.reviewOriginal) {
        await tx.auditLog.create({ data: {
          realm: 'tenant', actorId: userId, workspaceId, action: 'outreach.recipient_review.original_read', target: id,
        } });
      } else {
        return { format: 'unavailable' as const, body: null };
      }
      return result;
    });
  }

  async decide(tenant: OutreachTenant, id: string, rawBody: unknown) {
    if (!UUID_RE.test(id)) notFound();
    const parsed = decisionBody.safeParse(rawBody);
    if (!parsed.success) invalid('commandId、decision 必填，备注不超过 500 字');
    const { commandId, decision } = parsed.data;
    const note = parsed.data.note || null;
    const confirm = decision === 'confirm';
    const target = confirm ? 'CONFIRMED' : 'DISMISSED';
    const digest = createHash('sha256').update(JSON.stringify(parsed.data.personalOnly ? [decision, note, 'personal'] : [decision, note])).digest('hex');
    const { workspaceId, userId } = tenant;
    const replay = (row: OutreachRecipientReview) => ({
      id: row.id, status: row.status, replayed: true,
      localStop: row.decisionLocalStop, sync: row.decisionSync,
    });

    const outcome = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const protection = confirm
        ? await prepareLocalSuppressionWrite(tx, workspaceId, this.crypto ?? noLocalSuppressionKeys)
        : null;
      if (!protection) {
        await lockFollowupProjection(tx, workspaceId);
        await lockFollowupClass(tx, workspaceId, 'shared');
      }
      const { visible } = await this.reviewAccess(tx, tenant);
      await lockOutreachReplyStop(tx, workspaceId);
      const subject = await tx.outreachRecipientReview.findFirst({
        where: { ...visible, id }, select: { contactRef: true },
      });
      if (!subject) notFound();
      await lockOutreachContact(tx, workspaceId, subject.contactRef);
      await tx.$executeRaw`
        SELECT id FROM public.outreach_recipient_review
        WHERE workspace_id = ${workspaceId}::uuid AND id = ${id}::uuid FOR UPDATE
      `;
      const row = await tx.outreachRecipientReview.findFirst({ where: { ...visible, id }, include: reviewInclude });
      if (!row) notFound();
      if (row.contactRef !== subject.contactRef) conflict('RECIPIENT_REVIEW_CHANGED', '待核对象已变化，请刷新');
      if (row.decisionCommandId === commandId.toLowerCase()) {
        if (row.decisionDigest !== digest) conflict('RECIPIENT_REVIEW_COMMAND_CONFLICT', '本次操作编号已用于另一次提交');
        return { result: replay(row), queueId: null };
      }
      if (await tx.outreachRecipientReview.findFirst({
        where: { workspaceId, decisionCommandId: commandId, NOT: { id } }, select: { id: true },
      })) conflict('RECIPIENT_REVIEW_COMMAND_CONFLICT', '本次操作编号已用于另一次提交');
      if (row.status !== 'PENDING') {
        if (row.status === target) return { result: replay(row), queueId: null };
        conflict('RECIPIENT_REVIEW_ALREADY_DECIDED', '这条待核已由管理员处理，不能改判');
      }
      if (!this.originalAvailable(row) || !await tx.auditLog.findFirst({
        where: { workspaceId, realm: 'tenant', actorId: tenant.userId, target: id,
          action: 'outreach.recipient_review.original_read', at: { gte: row.createdAt } },
        select: { id: true },
      })) {
        conflict('RECIPIENT_REVIEW_ORIGINAL_UNAVAILABLE', '请先核对原信。缺少完整依据时保留待核');
      }

      const personalRefused = hasSignal(row, 'personal.refused');
      const split = personalRefused && Boolean(row.companyKey || row.domainKey);
      if (parsed.data.personalOnly && (!split || !row.companyReleasedAt)) {
        conflict('RECIPIENT_REVIEW_CHANGED', '请先裁决公司范围');
      }
      // Do not let a repeated or stale company-dismiss command release the individual.
      if (split && !parsed.data.personalOnly) {
        if (!confirm) {
          if (!row.companyReleasedAt) {
            const now = new Date();
            await tx.outreachRecipientReview.updateMany({
              where: { ...visible, id, status: 'PENDING', companyReleasedAt: null },
              data: { companyReleasedAt: now },
            });
            await tx.auditLog.create({ data: {
              realm: 'tenant', actorId: userId, workspaceId, target: id,
              action: 'outreach.recipient_review.company_dismissed',
              detail: { commandId, reason: note ?? 'scope_rejected', releasedAt: now.toISOString() },
            } });
          }
          return { result: { id, status: 'PENDING', replayed: !!row.companyReleasedAt,
            localStop: null, sync: null }, queueId: null };
        }
        if (row.companyReleasedAt) conflict('RECIPIENT_REVIEW_CHANGED', '公司范围已解除，请刷新');
      }
      let consentId: string | null = null;
      let queueId: string | null = null;
      let localStop: 'written' | 'existing' | null = null;
      let sync: 'queued' | 'local_only' | 'skipped_invalid' | null = null;
      const decidedAt = new Date();
      let localProtectionPending = false;
      if (protection) {
        const email = this.open(workspaceId, row.recipientEmail, OUTREACH_PII_PURPOSE.RECIPIENT_REVIEW_EMAIL);
        if (!email) {
          throw new ServiceUnavailableException({ error: {
            code: 'RECIPIENT_REVIEW_UNAVAILABLE', message: '暂时无法读取收件地址，请稍后重试',
          } });
        }
        const latest = await tx.outreachConsent.findFirst({
          where: { workspaceId, contactRef: row.contactRef, channel: 'email' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true, status: true },
        });
        if (latest?.status === 'OPT_OUT') {
          localStop = 'existing';
        } else {
          const consent = await tx.outreachConsent.create({ data: {
            workspaceId, contactRef: row.contactRef, channel: 'email', status: 'OPT_OUT',
            source: 'recipient_review:confirm', lawfulBasis: 'consent_withdrawal',
            evidence: { reviewId: row.id, replyId: row.replyId, kind: row.kind } as Prisma.InputJsonValue,
          } });
          consentId = consent.id;
          localStop = 'written';
        }
        if (personalRefused || hasSignal(row, 'personal.suppressed')) {
          // Refusals stay local. An explicit unsubscribe already followed its original sync path.
          sync = 'local_only';
        } else if (!canonicalizeSuppressionChannel('email', email)) {
          sync = 'skipped_invalid';
        } else {
          queueId = this.suppression ? await this.suppression.enqueueWorkspaceSuppressionTx(
            tx, workspaceId, email, row.kind === 'REPORT' ? 'complaint' : 'unsubscribe', 'gain-saas:recipient-review',
          ) : null;
          sync = queueId ? 'queued' : 'local_only';
        }
        const basisId = consentId ?? latest!.id;
        const recorded = await protection.record({
          purpose: 'OUTREACH', sourceType: 'recipient_review', sourceEventId: row.id,
          targetOrdinal: 0, effectiveFrom: decidedAt, address: email,
          contact: { kind: 'LOCAL_CONSENT', contactRef: row.contactRef, basisId },
          signal: personalRefused ? 'recipient_request' : row.kind === 'REPORT' ? 'complaint' : 'unsubscribe',
          syncState: queueId ? 'PENDING' : 'LOCAL_ONLY',
        });
        localProtectionPending = recorded.status === 'HELD_PENDING_REVIEW';
      }
      const updated = await tx.outreachRecipientReview.updateMany({
        where: { ...visible, id, status: 'PENDING' },
        data: {
          status: target, decidedAt, decidedBy: userId, decisionNote: note,
          decisionCommandId: commandId.toLowerCase(), decisionDigest: digest,
          consentId, suppressionQueueId: queueId, decisionLocalStop: localStop, decisionSync: sync,
          excerpt: null, reviewOriginal: null, excerptTruncated: false,
        },
      });
      if (updated.count !== 1) conflict('RECIPIENT_REVIEW_ALREADY_DECIDED', '这条待核已由管理员处理，不能改判');
      await tx.auditLog.create({ data: {
        realm: 'tenant', actorId: userId, workspaceId, target: id,
        action: confirm ? 'outreach.recipient_review.confirmed' : 'outreach.recipient_review.dismissed',
        detail: {
          kind: row.kind, legacyAction: row.legacyAction, senderVerified: row.senderVerified,
          signals: (Array.isArray(row.signals) ? row.signals : []).map((s) => (s as { id?: unknown })?.id ?? null),
          localStop, sync,
        } as Prisma.InputJsonValue,
      } });
      return { result: { id, status: target, replayed: false, localStop, sync }, queueId, localProtectionPending };
    });
    if (outcome.localProtectionPending) {
      this.logger.warn('OUTREACH_REVIEW_LOCAL_PROTECTION_PENDING_REVIEW');
    }
    if (outcome.queueId) await this.suppression?.syncQueued(outcome.queueId);
    return outcome.result;
  }
}
