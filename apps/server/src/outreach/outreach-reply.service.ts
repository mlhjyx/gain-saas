import {
  mailboxSnapshot, readableThreadReferences, threadHistory, threadLabelFields, verifyAfterHydration, visibleSent,
} from './sent-history.js';
import { mailboxReadScope } from './mailbox-content.js';
import { recipientDomain, normalizeCompanyKey } from './outreach-company-scope.js';
import { buildReplySnippet } from './outreach-email-ingest.js';
import { lockFollowupClass } from '../shared/followup-classification.js';
import { BadRequestException, Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { canonicalizeSuppressionChannel } from '@gain-saas/shared';
import {
  OutreachReplyClassification,
  OutreachReplyKind,
  Prisma,
} from '@prisma/client';
import { EngineHttp } from '../bff/engine-http.js';
import type { AppConfig } from '../config/configuration.js';
import { recordServiceAudit, requireServiceActor } from '../followup/service-principals.service.js';
import { FollowupMailLinksService } from '../followup/mail-links.service.js';
import { AuditService } from '../shared/audit.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { requireOutreachUser, type OutreachActor } from './outreach-actor.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { settleStoppedBatches } from './outreach-handoff.js';
import { visibleDraft } from './outreach-draft-access.js';
import { noLocalSuppressionKeys } from './outreach-dnc.checker.js';
import { prepareLocalSuppressionWrite } from './local-suppression-protection.js';
import { lockOutreachContact, lockOutreachReplyStop } from './outreach-dispatch-lock.js';
import { resolveMemberLeadAssignment } from '../followup/member-lead-access.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import {
  appendFollowupOutcome, assertOutcomeCommand, canonicalDigest, isOutcomeCalendarDate,
  linkLeadOutcome, lockOutcomeCommand, outcomeCommandId,
} from '../followup/followup-outcome.service.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';
import { OutreachGlobalSuppressionService } from './outreach-global-suppression.service.js';
import { buildReplyCopilotDraft, type ReplyCopilotDraft } from './outreach-reply-copilot.js';
import { heldReviewDrafts, reviewAddressKey } from './outreach-recipient-review.store.js';
import { ContactAvatarsService } from '../tenant/contact-avatars.service.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function invalid(code: string, message: string): never {
  throw new BadRequestException({ error: { code, message } });
}

export interface OutreachReplyInput {
  contactRef: string;
  recipientEmail?: string | null;
  kind?: 'REPLY' | 'BOUNCE' | 'UNSUBSCRIBE' | 'COMPLAINT';
  classification?: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' | 'DELETION_REQUEST' | 'OUT_OF_OFFICE' | 'UNKNOWN';
  subject?: string | null;
  snippet?: string | null;
  externalId?: string | null;
  commandId?: string;
  receivedAt?: string;
  /** 可选：把 REPLY 回写为该 SAO 的 REPLIED outcome（12-3 归因接缝）。 */
  saoId?: string | null;
  /** 可选：从转交回信正文抽取到的新联系人候选邮箱。 */
  referredEmails?: readonly string[];
  /** 可选：触发回信的企业名称（用于收到回信后自动刹停同公司其他待发队列）。 */
  companyName?: string | null;
  /** 只接受由原交付的公司官网核实过的邮箱域。 */
  officialDomain?: string | null;
  addressOnly?: boolean;
  /** S-108：明确公司级拒联时为 true（全公司联停）；普通回信默认 false（仅停同一采购事项）。 */
  companyWideStop?: boolean;
  /** S-108：触发回信所属采购事项范围（engagementId > campaignId > batchId）。 */
  matterScope?: {
    engagementId?: string | null;
    campaignId?: string | null;
    batchId?: string | null;
  };
  /** 可选：入站退信是否为 5.x.x 硬退信（供反馈中继区分硬/软退信）。 */
  sourceMailbox?: string;
  hardBounce?: boolean;
  /** 可选：非 PII 回复意图标签（如 POSITIVE_INTEREST / REQUEST_QUOTE / REFERRAL）。 */
  replyIntent?: string | null;
  /**
   * 退信是否写 OPT_OUT。明确退订和投诉始终写入，普通 REPLY 不写入。
   */
  suppress?: boolean;
}

function shouldAutoStopCompanyQueue(
  kind: OutreachReplyKind,
  classification: OutreachReplyClassification,
): boolean {
  if (kind === 'UNSUBSCRIBE' || kind === 'COMPLAINT') return true;
  if (kind === 'REPLY') return !['OUT_OF_OFFICE', 'NEGATIVE', 'DELETION_REQUEST'].includes(classification);
  return false;
}

/**
 * 入站回复/退信/退订回写（M2 步 11-4 + Phase 1 意图分级止血）。
 * 仅在明确退订、投诉、硬退信时写 OPT_OUT；
 * 正向/中性/休假回信保留联系资格，避免把高意向买家拉黑。
 */
@Injectable()
export class OutreachReplyService {
  private readonly logger = new Logger(OutreachReplyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly crypto?: PiiCryptoService,
    @Optional() private readonly globalSuppression?: OutreachGlobalSuppressionService,
    @Optional() private readonly engine?: EngineHttp,
    @Optional() private readonly contactAvatars?: ContactAvatarsService,
    @Optional() @Inject(APP_CONFIG) private readonly config?: AppConfig,
  ) {}

  private decryptReplyRow<T extends { recipientEmail: string | null }>(
    workspaceId: string,
    row: T,
  ): T {
    if (!this.crypto || !row.recipientEmail) return row;
    return {
      ...row,
      recipientEmail: this.crypto.decryptNullableField(
        workspaceId,
        row.recipientEmail,
        OUTREACH_PII_PURPOSE.REPLY_RECIPIENT_EMAIL,
      ),
    };
  }

  async record(tenant: OutreachTenant, input: OutreachReplyInput) {
    const { reply, manualUserSuppression, localProtectionPending } = await this.persistReply(
      requireOutreachUser(tenant),
      input,
    );
    if (localProtectionPending) this.warnLocalProtectionPending();
    if (manualUserSuppression) {
      await this.syncManualUserSuppression(
        manualUserSuppression.tenant,
        manualUserSuppression.email,
      );
    }
    return reply;
  }

  warnLocalProtectionPending(): void {
    this.logger.warn('OUTREACH_REPLY_LOCAL_PROTECTION_PENDING_REVIEW');
  }

  async syncQueuedSuppression(queueId: string): Promise<void> {
    await this.globalSuppression?.syncQueued(queueId);
  }

  /**
   * 管理员手工录入退订或投诉时，仅通过当前用户 JWT 端点写入可撤回的 `recipient_request`（PREFERENCE），
   * 不通过服务令牌写入不可撤回的 LEGAL 记录；若该地址已有更严的 LEGAL 退订或投诉，引擎幂等保留原记录。
   */
  async syncManualUserSuppression(tenant: OutreachTenant, email: string): Promise<void> {
    if (!this.engine) return;
    const canonical = canonicalizeSuppressionChannel('email', email);
    if (!canonical) {
      this.logger.warn('OUTREACH_MANUAL_USER_SUPPRESSION_SKIPPED_INVALID_EMAIL');
      return;
    }
    try {
      const res = await this.engine.call(tenant, 'POST', '/outreach/dnc/workspace/suppress', {
        body: {
          type: 'email',
          value: canonical,
          reason: 'recipient_request',
        },
        timeoutMs: 5000,
      });
      if (res.status >= 400) {
        this.logger.warn(`OUTREACH_MANUAL_USER_SUPPRESSION_REJECTED status=${res.status}`);
      }
    } catch {
      this.logger.warn('OUTREACH_MANUAL_USER_SUPPRESSION_UNREACHABLE');
    }
  }

  async recordInboundReply(
    actor: OutreachActor<'imap_ingest'>, input: OutreachReplyInput, sendId: string, boundMailbox: boolean, deliveryNotice = false,
    protection?: Awaited<ReturnType<typeof prepareLocalSuppressionWrite>>,
    originalRecipient?: string,
  ) {
    const observer = actor.kind === 'user' ? 'member' : boundMailbox ? 'bound_imap' : 'legacy_imap';
    return this.persistReply(actor, input, { observer, sendId, deliveryNotice }, protection, originalRecipient);
  }

  private async persistReply(
    actor: OutreachActor<'imap_ingest'>,
    input: OutreachReplyInput,
    origin?: { observer: 'bound_imap' | 'legacy_imap' | 'member'; sendId: string; deliveryNotice?: boolean },
    preparedProtection?: Awaited<ReturnType<typeof prepareLocalSuppressionWrite>>,
    originalRecipient?: string,
  ) {
    const { workspaceId } = actor;
    if (!UUID_RE.test(input.contactRef)) {
      invalid('VALIDATION_ERROR', 'contactRef must be a UUID');
    }
    const kind = input.kind ?? 'REPLY';
    if (!Object.values(OutreachReplyKind).includes(kind)) {
      invalid('VALIDATION_ERROR', 'kind must be REPLY, BOUNCE or UNSUBSCRIBE');
    }
    const classification = input.classification ?? 'UNKNOWN';
    if (!Object.values(OutreachReplyClassification).includes(classification)) {
      invalid('VALIDATION_ERROR', 'classification 不合法');
    }
    const recipientEmail = input.recipientEmail?.trim().toLowerCase() ?? null;
    if (recipientEmail && (!EMAIL_RE.test(recipientEmail) || recipientEmail.length > 320)) {
      invalid('VALIDATION_ERROR', '收件邮箱不合法');
    }
    const subject = input.subject?.trim().slice(0, 300) || null;
    const referredEmails = [
      ...new Set(
        (input.referredEmails ?? [])
          .map((addr) => addr.trim().toLowerCase())
          .filter((addr) => EMAIL_RE.test(addr) && addr.length <= 320),
      ),
    ].slice(0, 5);
    const mergedSnippet = buildReplySnippet(input.snippet, referredEmails);
    const externalId = input.externalId?.trim().slice(0, 256) || null;
    const receivedAt = input.receivedAt ? new Date(input.receivedAt) : new Date();
    if (!isOutcomeCalendarDate(receivedAt)) {
      invalid('VALIDATION_ERROR', 'receivedAt 必须是 0001 至 9999 年的有效时间');
    }
    const saoId = input.saoId ?? null;
    if (saoId !== null && !UUID_RE.test(saoId)) {
      invalid('VALIDATION_ERROR', 'saoId must be a UUID');
    }
    const shouldSuppress = kind === 'UNSUBSCRIBE' || kind === 'COMPLAINT' ||
      (kind === 'BOUNCE' && (input.suppress ?? input.hardBounce ?? true));

    const protectionAddress = originalRecipient ?? recipientEmail;
    const shouldAutoStop = !origin?.deliveryNotice && shouldAutoStopCompanyQueue(kind, classification);
    const isExplicitRestriction = !origin?.deliveryNotice && (
      shouldSuppress ||
      classification === 'NEGATIVE' ||
      classification === 'DELETION_REQUEST' ||
      input.companyWideStop === true
    );
    const commandId = outcomeCommandId(input.commandId);
    const digest = commandId && actor.kind === 'user' ? canonicalDigest({
      actor: actor.userId, contactRef: input.contactRef.toLowerCase(), kind, classification, recipientEmail,
      subject, mergedSnippet, externalId, saoId,
      receivedAt: input.receivedAt ? receivedAt.toISOString() : null, suppress: shouldSuppress,
      hardBounce: input.hardBounce ?? null,
    }) : undefined;
    let stoppedJobsCount = 0;
    let stoppedCompanyDraftsCount = 0;

    const result = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      let protection = preparedProtection;
      if (!protection) {
        if (shouldSuppress && (kind !== 'BOUNCE' || protectionAddress)) {
          protection = await prepareLocalSuppressionWrite(tx, workspaceId, this.crypto ?? noLocalSuppressionKeys);
        } else {
          await lockFollowupProjection(tx, workspaceId);
          await lockFollowupClass(tx, workspaceId, 'shared');
        }
      }
      if (actor.kind === 'service') {
        await requireServiceActor(tx, actor, 'imap_ingest');
      }
      if (shouldAutoStop || shouldSuppress || isExplicitRestriction) await lockOutreachReplyStop(tx, workspaceId);
      await lockOutreachContact(tx, workspaceId, input.contactRef);
      const legacy = saoId && !await tx.purchaseMode.findUnique({ where: { workspaceId } });
      const sao = legacy ? await tx.sao.findFirst({
        where: { id: saoId, workspaceId },
        select: { id: true, state: true, qgo: { select: { leadRef: true, canonicalCompanyRef: true, icpRef: true } } },
      }) : null;
      if (legacy && !sao) invalid('VALIDATION_ERROR', 'saoId 不属于当前工作空间');
      if (commandId) {
        await lockOutcomeCommand(tx, workspaceId, 'reply', commandId);
        const replay = await tx.outreachReply.findUnique({
          where: { workspaceId_commandId: { workspaceId, commandId } },
        });
        if (replay) {
          assertOutcomeCommand(replay.commandDigest, digest);
          return {
            reply: replay,
            consentChange: null,
            suppressionQueueId: null,
            manualUserSuppression: null,
            localProtectionPending: false,
          };
        }
      }
      const storedEmail = this.crypto
        ? this.crypto.encryptNullableField(
            workspaceId,
            recipientEmail,
            OUTREACH_PII_PURPOSE.REPLY_RECIPIENT_EMAIL,
          )
        : recipientEmail;
      await tx.$executeRaw`
        SELECT set_config('app.followup_reply_observer', ${origin?.observer ?? 'member'}, true),
               set_config('app.followup_reply_send_id', ${origin?.sendId ?? ''}, true)
      `;
      const reply = await tx.outreachReply.create({
        data: {
          workspaceId: workspaceId,
          contactRef: input.contactRef,
          recipientEmail: storedEmail,
          sourceMailbox: input.sourceMailbox?.trim().toLowerCase() || null,
          bounceType: kind === 'BOUNCE' ? (shouldSuppress ? 'HARD' : 'SOFT') : null,
          kind,
          classification,
          subject,
          snippet: mergedSnippet,
          externalId,
          receivedAt, commandId, commandDigest: digest,
        },
      });
      let consentChange: { id: string; createdAt: Date } | null = null;
      let suppressionQueueId: string | null = null;
      let manualUserSuppression: { tenant: OutreachTenant; email: string } | null = null;
      let localProtectionPending = false;
      if (shouldSuppress) {
        const compliance = kind === 'UNSUBSCRIBE' || kind === 'COMPLAINT';
        const previous = compliance ? await tx.outreachConsent.findFirst({
          where: { workspaceId, contactRef: input.contactRef, channel: 'email' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { status: true },
        }) : null;
        const bounceAddressOnly = kind === 'BOUNCE' && Boolean(recipientEmail);
        const consent = await tx.outreachConsent.create({
          data: {
            workspaceId: workspaceId,
            contactRef: input.contactRef,
            channel: bounceAddressOnly ? 'email_bounce' : 'email',
            status: 'OPT_OUT',
            source: `reply:${kind.toLowerCase()}`,
            lawfulBasis: kind === 'BOUNCE' ? 'undeliverable' : 'consent_withdrawal',
            evidence: {
              replyId: reply.id,
              ...(bounceAddressOnly ? { bounceAddressKey: reviewAddressKey(this.crypto, workspaceId, recipientEmail!) } : {}),
              kind,
              classification,
            } as Prisma.InputJsonValue,
          },
        });
        if (compliance && recipientEmail) {
          if (actor.kind === 'service' && this.globalSuppression) {
            // 仅服务身份（自动 IMAP 收信 / ARF 投诉回执）走不可撤回的 LEGAL 同步队列。
            suppressionQueueId = await this.globalSuppression.enqueueWorkspaceSuppressionTx(
              tx,
              workspaceId,
              recipientEmail,
              kind === 'COMPLAINT' ? 'complaint' : 'unsubscribe',
              kind === 'COMPLAINT' ? 'gain-saas:complaint' : 'gain-saas:unsubscribe',
            );
          } else if (actor.kind === 'user') {
            // 管理员手工录入 / 粘贴原文：只走当前用户 JWT 写入可撤回的 recipient_request。
            manualUserSuppression = {
              tenant: {
                workspaceId: actor.workspaceId,
                userId: actor.userId,
                role: actor.role,
              },
              email: recipientEmail,
            };
          }
        }
        if (compliance || (kind === 'BOUNCE' && protectionAddress)) {
          if (!protection) throw new Error('OUTREACH_REPLY_LOCAL_PROTECTION_NOT_PREPARED');
          const recorded = await protection.record({
            purpose: 'OUTREACH', sourceType: 'outreach_reply', sourceEventId: reply.id,
            targetOrdinal: 0, effectiveFrom: reply.createdAt, address: protectionAddress,
            contact: kind === 'BOUNCE' ? null : { kind: 'LOCAL_CONSENT', contactRef: input.contactRef, basisId: consent.id },
            signal: kind === 'BOUNCE' ? 'hard_bounce' : actor.kind === 'user' ? 'recipient_request'
              : kind === 'COMPLAINT' ? 'complaint' : 'unsubscribe',
            syncState: suppressionQueueId ? 'PENDING' : 'LOCAL_ONLY',
          });
          localProtectionPending = recorded.status === 'HELD_PENDING_REVIEW';
        }
        if (compliance && previous?.status !== 'OPT_OUT') {
          consentChange = { id: consent.id, createdAt: consent.createdAt };
          if (!origin) {
            await appendFollowupOutcome(tx, {
              workspaceId, origin: { kind: 'consent', id: consent.id }, stamp: { kind: 'reply', id: reply.id },
              actorKind: actor.kind, actorRef: actor.kind === 'service' ? actor.principalId : actor.userId,
              producerCode: 'outreach_compliance', observed: 'seller_confirmed',
              eventType: kind === 'COMPLAINT' ? 'complaint' : 'unsubscribed',
              occurredAt: consent.createdAt, link: { context: null, subjectRef: input.contactRef },
              evidence: { kind: 'consent_record', id: consent.id },
            });
          }
        }
      }
      if (shouldAutoStop && tx.outreachDraft?.updateMany) {
        await tx.outreachDraft.updateMany({
          where: {
            workspaceId: workspaceId,
            purpose: 'ORDINARY',
            contactRef: input.contactRef,
            contactReplyStopId: null,
            status: { in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'FAILED'] },
            batch: { purpose: 'ORDINARY', status: { in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'QUEUED'] } },
          },
          data: { contactReplyStopId: reply.id },
        });
      }
      // 明确限制（退订、投诉、硬退信、明确拒绝、整公司拒联）仍须取消待发的人工回复作业，绝不豁免人工回复；
      // 其中硬退信严格遵循精确地址范围（仅取消同地址人工回复，绝不连坐同一联系人的其他可用地址）。
      if (isExplicitRestriction && tx.outreachDraft?.findMany && tx.outreachSendJob?.updateMany) {
        const manualCancelCode =
          kind === 'COMPLAINT' ? 'COMPLAINT'
            : kind === 'UNSUBSCRIBE' ? 'UNSUBSCRIBE'
              : kind === 'BOUNCE' ? 'BOUNCE'
                : input.companyWideStop ? 'AUTO_STOPPED_COMPANY_REPLIED' : 'REFUSAL';
        const manualDrafts = await tx.outreachDraft.findMany({
          where: {
            workspaceId,
            purpose: 'MANUAL_REPLY',
            contactRef: input.contactRef,
            status: { in: ['PENDING_APPROVAL', 'APPROVED'] },
          },
          select: { id: true, batchId: true, recipientEmail: true },
        });
        const bounceTarget = protectionAddress?.trim().toLowerCase() ?? null;
        const decryptManualRecipient = (stored: string): string | null => {
          try {
            const plain = this.crypto
              ? this.crypto.decryptField(workspaceId, stored, OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL)
              : stored;
            return plain.trim().toLowerCase();
          } catch {
            return null;
          }
        };
        const affectedManualDrafts =
          kind === 'BOUNCE'
            ? bounceTarget
              ? manualDrafts.filter((d) => decryptManualRecipient(d.recipientEmail) === bounceTarget)
              : []
            : manualDrafts;
        if (affectedManualDrafts.length > 0) {
          const affectedDraftIds = affectedManualDrafts.map((d) => d.id);
          const affectedBatchIds = [...new Set(affectedManualDrafts.map((d) => d.batchId))];
          await tx.outreachSendJob.updateMany({
            where: {
              workspaceId,
              purpose: 'MANUAL_REPLY',
              draftId: { in: affectedDraftIds },
              state: 'PENDING',
            },
            data: {
              state: 'CANCELLED',
              claimToken: null,
              lastError: manualCancelCode,
            },
          });
          // B-R08：对尚未准发且未被 Worker 锁定的排队人工批次，采用非阻塞 SKIP LOCKED 统一收敛
          // 批次、草稿、一次性授权、加密快照与动作回执（遵守 reply-stop -> contact 锁序，绝不反向等待批次锁）。
          if (tx.$queryRaw && affectedBatchIds.length > 0) {
            const idleQueued = await tx.$queryRaw<{
              id: string;
              authorizationId: string | null;
              manualReplyId: string | null;
              manualRequestId: string | null;
              manualSendId: string | null;
              manualDraftId: string | null;
            }[]>`
              SELECT b.id,
                     b.authorization_id AS "authorizationId",
                     b.manual_reply_id AS "manualReplyId",
                     b.manual_request_id AS "manualRequestId",
                     b.manual_send_id AS "manualSendId",
                     b.manual_draft_id AS "manualDraftId"
              FROM public.outreach_batch b
              WHERE b.workspace_id = ${workspaceId}::uuid
                AND b.id = ANY(${affectedBatchIds}::uuid[])
                AND b.purpose = 'MANUAL_REPLY'
                AND b.status = 'QUEUED'
                AND NOT EXISTS (
                  SELECT 1 FROM public.outreach_send s
                  WHERE s.workspace_id = b.workspace_id AND s.batch_id = b.id
                )
                AND NOT EXISTS (
                  SELECT 1 FROM public.outreach_send_job j
                  WHERE j.workspace_id = b.workspace_id
                    AND j.batch_id = b.id
                    AND j.purpose = 'MANUAL_REPLY'
                    AND j.state = 'CLAIMED'
                )
              FOR UPDATE OF b SKIP LOCKED
            `;
            const cancelledAt = new Date();
            for (const qBatch of idleQueued) {
              await tx.outreachBatch.updateMany({
                where: { workspaceId, id: qBatch.id, purpose: 'MANUAL_REPLY', status: 'QUEUED' },
                data: { status: 'CANCELLED' },
              });
              await tx.outreachDraft.updateMany({
                where: {
                  workspaceId,
                  batchId: qBatch.id,
                  purpose: 'MANUAL_REPLY',
                  status: { in: ['PENDING_APPROVAL', 'APPROVED'] },
                },
                data: { status: 'FAILED', rejectionReason: manualCancelCode },
              });
              if (qBatch.authorizationId) {
                await tx.campaignExecutionAuthorization.updateMany({
                  where: {
                    workspaceId,
                    id: qBatch.authorizationId,
                    purpose: 'MANUAL_REPLY',
                    state: 'ISSUED',
                    uses: 0,
                  },
                  data: {
                    state: 'REVOKED',
                    revokedAt: cancelledAt,
                    revokeReason: manualCancelCode,
                  },
                });
              }
              if (this.crypto && qBatch.manualReplyId && qBatch.manualSendId) {
                const [replySnap] = await tx.$queryRaw<{ snapshot: string }[]>`
                  SELECT snapshot FROM public.outreach_manual_reply
                  WHERE workspace_id = ${workspaceId}::uuid AND reply_id = ${qBatch.manualReplyId}::uuid
                  FOR UPDATE SKIP LOCKED
                `;
                if (replySnap) {
                  try {
                    const stateObj = JSON.parse(
                      this.crypto.decryptSecret(
                        workspaceId,
                        replySnap.snapshot,
                        'manual/v1/' + qBatch.manualReplyId,
                      ),
                    ) as {
                      status?: string;
                      reasonCode?: string | null;
                      approvalId?: string | null;
                      batchId?: string | null;
                      draftId?: string | null;
                      expires?: number;
                      lastNotSentSendId?: string | null;
                      attempt?: {
                        phase?: string;
                        envelope?: { sendId?: string };
                      };
                    };
                    if (
                      stateObj.attempt?.envelope?.sendId === qBatch.manualSendId &&
                      stateObj.status === 'UNCONFIRMED' &&
                      stateObj.attempt.phase === 'queued'
                    ) {
                      stateObj.status = 'NOT_SENT';
                      stateObj.attempt.phase = 'settled';
                      stateObj.lastNotSentSendId = qBatch.manualSendId;
                      stateObj.approvalId = null;
                      stateObj.batchId = null;
                      stateObj.draftId = null;
                      stateObj.expires = 0;
                      stateObj.reasonCode = manualCancelCode;
                      const encSnap = this.crypto.encryptSecret(
                        workspaceId,
                        JSON.stringify(stateObj),
                        'manual/v1/' + qBatch.manualReplyId,
                      ).ciphertext;
                      await tx.outreachManualReply.update({
                        where: {
                          workspaceId_replyId: { workspaceId, replyId: qBatch.manualReplyId },
                        },
                        data: { snapshot: encSnap },
                      });
                      if (qBatch.manualRequestId) {
                        const actionRow = await tx.outreachManualReplyAction.findUnique({
                          where: {
                            workspaceId_replyId_requestId: {
                              workspaceId,
                              replyId: qBatch.manualReplyId,
                              requestId: qBatch.manualRequestId,
                            },
                          },
                        });
                        if (actionRow) {
                          const receiptObj = JSON.parse(
                            this.crypto.decryptSecret(
                              workspaceId,
                              actionRow.receipt,
                              'manual/action/' + qBatch.manualReplyId + '/' + qBatch.manualRequestId,
                            ),
                          ) as { view?: Record<string, unknown> };
                          if (receiptObj.view) {
                            receiptObj.view = {
                              ...receiptObj.view,
                              status: 'NOT_SENT',
                              reasonCode: manualCancelCode,
                              approvalId: null,
                              sendId: qBatch.manualSendId,
                              eligibility: false,
                            };
                            const encReceipt = this.crypto.encryptSecret(
                              workspaceId,
                              JSON.stringify(receiptObj),
                              'manual/action/' + qBatch.manualReplyId + '/' + qBatch.manualRequestId,
                            ).ciphertext;
                            await tx.outreachManualReplyAction.update({
                              where: {
                                workspaceId_replyId_requestId: {
                                  workspaceId,
                                  replyId: qBatch.manualReplyId,
                                  requestId: qBatch.manualRequestId,
                                },
                              },
                              data: { receipt: encReceipt },
                            });
                          }
                        }
                      }
                    }
                  } catch {
                    // 忽略无法解密的历史损坏快照，待读取端兜底收敛
                  }
                }
              }
            }
          }
        }
      }
      // S-108：收到有效回信/退订/投诉后：
      // - 同一联系人始终停发（S-107）；
      // - 明确全公司拒联（companyWideStop === true）时停发同公司全部在途草稿；
      // - 否则仅联停同公司「同一采购事项」（同 engagementId，其次同 campaignId，其次同 batchId）的同事草稿，
      //   绝不波及同公司的其他独立采购项目，也绝不给同事写入 OPT_OUT 永久拉黑。
      if (
        shouldAutoStop &&
        tx.outreachDraft?.findMany &&
        tx.outreachSendJob?.updateMany
      ) {
        let targetCompanyKey = normalizeCompanyKey(input.companyName);
        let scopeEngagementId = input.matterScope?.engagementId ?? null;
        let scopeCampaignId = input.matterScope?.campaignId ?? null;
        let scopeBatchId = input.matterScope?.batchId ?? null;
        if (!targetCompanyKey || (!scopeEngagementId && !scopeCampaignId && !scopeBatchId)) {
          const histDraft = await tx.outreachDraft.findFirst({
            where: {
              workspaceId: workspaceId,
              purpose: 'ORDINARY',
              contactRef: input.contactRef,
            },
            orderBy: { createdAt: 'desc' },
            select: {
              batchId: true,
              companyName: true,
              batch: { select: { campaignId: true } },
              followupTouch: { select: { engagementId: true } },
            },
          });
          if (!targetCompanyKey) targetCompanyKey = normalizeCompanyKey(histDraft?.companyName);
          if (!scopeEngagementId) scopeEngagementId = histDraft?.followupTouch?.engagementId ?? null;
          if (!scopeCampaignId) scopeCampaignId = histDraft?.batch?.campaignId ?? null;
          if (!scopeBatchId) scopeBatchId = histDraft?.batchId ?? null;
        }
        const targetCorpDomain = origin ? input.officialDomain : null;
        const stopWholeCompany = input.companyWideStop === true;
        const matchesSameMatter = (d: {
          batchId: string;
          batch?: { campaignId: string | null } | null;
          followupTouch?: { engagementId: string } | null;
        }): boolean => {
          if (stopWholeCompany) return true;
          if (scopeEngagementId) {
            return d.followupTouch?.engagementId === scopeEngagementId;
          }
          if (scopeCampaignId) {
            return d.batch?.campaignId === scopeCampaignId;
          }
          if (scopeBatchId) {
            return d.batchId === scopeBatchId;
          }
          return false;
        };

        let after: string | undefined;
        for (;;) {
          const candidateDrafts = await tx.outreachDraft.findMany({
            where: {
              workspaceId,
              purpose: 'ORDINARY',
              ...(after && { id: { gt: after } }),
              OR: [
                { status: { in: ['DRAFT', 'APPROVED'] } },
                // A confirmed temporary failure can otherwise be reapproved after a sibling replies.
                { status: 'FAILED', batch: { purpose: 'ORDINARY', status: 'QUEUED' } },
              ],
            },
            select: {
              id: true,
              batchId: true,
              contactRef: true,
              companyName: true,
              recipientEmail: true,
              status: true,
              batch: { select: { campaignId: true } },
              followupTouch: { select: { engagementId: true } },
            },
            orderBy: { id: 'asc' },
            take: 500,
          });
          const matchedDraftIds: string[] = [];
          const siblingIds: string[] = [];
          for (const d of candidateDrafts) {
            const isSameContact = d.contactRef === input.contactRef;
            const isSameCompany =
              Boolean(targetCompanyKey) && normalizeCompanyKey(d.companyName) === targetCompanyKey;
            let isSameDomain = false;
            if (!isSameContact && !isSameCompany && targetCorpDomain && d.recipientEmail) {
              const plain = this.crypto
                ? this.crypto.decryptNullableField(
                    workspaceId,
                    d.recipientEmail,
                    OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL,
                  )
                : d.recipientEmail;
              isSameDomain = recipientDomain(plain) === targetCorpDomain;
            }
            if (isSameContact || (!input.addressOnly && (isSameCompany || isSameDomain) && matchesSameMatter(d))) {
              matchedDraftIds.push(d.id);
              if (!isSameContact && (d.status === 'APPROVED' || d.status === 'FAILED')) {
                siblingIds.push(d.id);
              }
            }
          }
          if (matchedDraftIds.length > 0) {
            const cancelled = await tx.outreachSendJob.updateMany({
              where: {
                workspaceId: workspaceId,
                purpose: 'ORDINARY',
                draftId: { in: matchedDraftIds },
                state: 'PENDING',
              },
              data: {
                state: 'CANCELLED',
                claimToken: null,
                lastError:
                  siblingIds.length > 0
                    ? 'AUTO_STOPPED_COMPANY_REPLIED'
                    : 'AUTO_STOPPED_CONTACT_REPLIED',
              },
            });
            stoppedJobsCount += cancelled.count;
          }
          if (siblingIds.length > 0) {
            const skipped = await tx.outreachDraft.updateManyAndReturn({
              where: {
                workspaceId: workspaceId,
                id: { in: siblingIds },
                status: { in: ['APPROVED', 'FAILED'] },
              },
              data: {
                status: 'SKIPPED',
                rejectionReason: '同公司已有联系人回信，系统已自动停止其他在途跟进避免重复打扰',
              },
              select: { batchId: true },
            });
            stoppedCompanyDraftsCount += skipped.length;
            if (skipped.length) {
              // Approval takes the batch lock before the reply-stop lock. Never
              // wait in the opposite order, or race an active sender's settlement.
              const ids = [...new Set(skipped.map(d => d.batchId))];
              const idle = await tx.$queryRaw<{ id: string }[]>`
                SELECT id FROM public.outreach_batch
                WHERE workspace_id = ${workspaceId}::uuid AND id = ANY(${ids}::uuid[])
                  AND status = 'QUEUED' AND (send_lock_token IS NULL OR send_locked_until <= clock_timestamp())
                FOR UPDATE SKIP LOCKED
              `;
              await settleStoppedBatches(tx, workspaceId, idle.map(batch => batch.id),
                actor.kind === 'service' ? actor.principalId : actor.userId, { reason: 'company_reply', replyId: reply.id });
            }
          }
          if (candidateDrafts.length < 500) break;
          after = candidateDrafts[candidateDrafts.length - 1]!.id;
        }
        if ((stoppedJobsCount > 0 || stoppedCompanyDraftsCount > 0) && tx.notification?.create) {
          await tx.notification.create({
            data: {
              workspaceId: workspaceId,
              type: 'outreach.reply.company_auto_stopped',
              refId: reply.id,
              title: `买家已回信，系统已自动刹停同公司 ${Math.max(stoppedJobsCount, stoppedCompanyDraftsCount)} 条在途跟进，请及时人工回复`,
              titleEn: `Buyer replied — auto-stopped ${Math.max(stoppedJobsCount, stoppedCompanyDraftsCount)} queued same-company follow-up(s)`,
            },
          });
        }
      }
      if (referredEmails.length > 0 && tx.notification?.create) {
        await tx.notification.create({
          data: {
            workspaceId: workspaceId,
            type: 'outreach.reply.referral',
            refId: reply.id,
            title: `买家回信转交了 ${referredEmails.length} 个新联系人邮箱，请及时跟进`,
            titleEn: `Buyer reply referred ${referredEmails.length} new contact email(s) for follow-up`,
          },
        });
      }
      // 12-3 接缝：只有 REPLY 且显式给了 SAO 时回写弱信号，sourceEventId=reply.id 保证幂等。
      if (legacy && saoId && kind === 'REPLY' && !origin?.deliveryNotice && classification !== 'OUT_OF_OFFICE') {
        const existing = await tx.opportunityOutcome.findUnique({
          where: { saoId_sourceEventId: { saoId, sourceEventId: reply.id } },
          select: { id: true },
        });
        if (!existing) {
          await tx.opportunityOutcome.create({
            data: {
              workspaceId: workspaceId,
              saoId,
              outcome: 'REPLIED',
              occurredAt: receivedAt,
              source: 'SYSTEM',
              evidenceRef: reply.id,
              sourceEventId: reply.id,
              createdBy: actor.kind === 'service' ? actor.principalId : actor.userId,
              actorKind: actor.kind,
              ...(actor.kind === 'service' ? { servicePrincipalId: actor.principalId } : {}),
            },
          });
        }
      }
      if (actor.kind === 'service') {
        await recordServiceAudit(tx, actor, 'outreach.reply.recorded', reply.id, 'mailbox_ingest', {
          kind, classification, suppressed: shouldSuppress, stoppedJobsCount, stoppedCompanyDraftsCount,
        });
      } else {
        await tx.auditLog.create({ data: {
          realm: 'tenant', actorId: actor.userId, workspaceId,
          action: 'outreach.reply.recorded', target: input.contactRef,
          detail: { replyId: reply.id, kind, classification, suppressed: shouldSuppress, stoppedJobsCount, stoppedCompanyDraftsCount },
        } });
      }
      if (!origin && (kind === 'BOUNCE' || (kind === 'REPLY' && (!saoId || legacy)))) {
        const eventType = kind === 'REPLY' ? (classification === 'OUT_OF_OFFICE' ? 'out_of_office' : 'seller_reported_reply')
          : (input.hardBounce ?? shouldSuppress) ? 'bounce_invalid_address' : 'bounce_temporary';
        const candidate = eventType === 'seller_reported_reply' && sao?.state === 'ACCEPTED' && sao.qgo
          ? await linkLeadOutcome(tx, workspaceId, sao.qgo, sao.id) : null;
        const knownContact = candidate?.context && await tx.followupTouch.findFirst({
          where: { workspaceId, deliveryId: candidate.context.deliveryId,
            OR: [{ contactId: input.contactRef }, { contactPointId: input.contactRef }] },
          select: { contactId: true, contactPointId: true },
        });
        const context = knownContact && candidate?.context ? {
          ...candidate.context,
          ...(knownContact.contactId ? { contactId: knownContact.contactId } : {}),
          ...(knownContact.contactPointId === input.contactRef ? { contactPointId: knownContact.contactPointId } : {}),
        } : null;
        await appendFollowupOutcome(tx, {
          workspaceId, origin: { kind: 'reply', id: reply.id }, stamp: { kind: 'reply', id: reply.id },
          actorKind: actor.kind, actorRef: actor.kind === 'service' ? actor.principalId : actor.userId,
          producerCode: 'seller_record', observed: 'seller_confirmed', eventType, occurredAt: receivedAt,
          link: { context, buyerCompanyId: candidate?.buyerCompanyId, subjectRef: knownContact?.contactId ?? input.contactRef,
            contactPointId: context?.contactPointId },
          ...(eventType === 'seller_reported_reply' ? { evidence: { kind: 'seller_record', id: reply.id } } : {}),
        });
      }
      return { reply, consentChange, suppressionQueueId, manualUserSuppression, localProtectionPending };
    });
    return {
      reply: this.decryptReplyRow(workspaceId, result.reply),
      consentChange: result.consentChange,
      suppressionQueueId: result.suppressionQueueId,
      manualUserSuppression: result.manualUserSuppression,
      localProtectionPending: result.localProtectionPending,
    };
  }

  async getCopilotDraft(tenant: OutreachTenant, replyId: string): Promise<ReplyCopilotDraft> {
    if (!UUID_RE.test(replyId)) {
      invalid('VALIDATION_ERROR', 'replyId must be a UUID');
    }
    const { reply, draft, workspace, recipientReview, addressHeld } = await this.prisma.withWorkspace(
      tenant.workspaceId,
      async (tx) => {
        const scope = await mailboxReadScope(tx, tenant, this.config);
        const foundReply = await tx.outreachReply.findFirst({
          where: { id: replyId, workspaceId: tenant.workspaceId, ...(scope && { AND: [scope.reply] }) },
        });
        if (!foundReply) return { reply: null, draft: null, workspace: null, addressHeld: false };
        const [foundDraft, foundWorkspace, displayDraft] = await Promise.all([
          tx.outreachDraft?.findFirst
            ? tx.outreachDraft.findFirst({
                where: { workspaceId: tenant.workspaceId, contactRef: foundReply.contactRef },
                orderBy: { createdAt: 'desc' },
                select: { companyName: true, countryCode: true },
              })
            : Promise.resolve(null),
          tx.workspace?.findUnique
            ? tx.workspace.findUnique({
                where: { id: tenant.workspaceId },
                select: { name: true },
              })
            : Promise.resolve(null),
          scope ? tx.outreachDraft.findFirst({
            where: {
              workspaceId: tenant.workspaceId, contactRef: foundReply.contactRef, ...visibleDraft(tenant),
              batch: { workspaceId: tenant.workspaceId, OR: [{ mailboxId: null }, { mailboxId: { in: scope.ids } }] },
            },
            orderBy: { createdAt: 'desc' },
            select: { companyName: true, countryCode: true },
          }) : null,
        ]);
        const review = await tx.outreachRecipientReview.findFirst({
          where: { workspaceId: tenant.workspaceId, replyId: foundReply.id, status: { in: ['PENDING', 'CONFIRMED'] } },
          select: { id: true },
        });
        // 同一回信地址另有待核或已确认拒联时，较早的回信也不出销售草稿。公司范围同样生效。
        const replyEmail = review ? null : this.decryptReplyRow(tenant.workspaceId, foundReply).recipientEmail;
        // Scope display context only. A restriction on the original company
        // still blocks sales suggestions even if that draft is private.
        const draft = scope ? displayDraft : foundDraft;
        const companies = new Set([foundDraft?.companyName, draft?.companyName]);
        const held = replyEmail ? (await heldReviewDrafts(tx, tenant.workspaceId,
          [...companies].map(companyName => ({ id: foundReply.id, recipientEmail: replyEmail, companyName })),
          this.crypto)).size > 0 : false;
        return {
          reply: foundReply, draft, workspace: foundWorkspace, recipientReview: !!review, addressHeld: held,
        };
      },
    );
    if (!reply) {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '回信记录不存在' } });
    }
    const decrypted = this.decryptReplyRow(tenant.workspaceId, reply);
    return buildReplyCopilotDraft({
      // 普通拒绝本身不禁联，已有地址限制仍优先。
      recipientReview: !!recipientReview ||
        (addressHeld && decrypted.kind === 'REPLY'),
      replyId: decrypted.id,
      kind: decrypted.kind,
      classification: decrypted.classification,
      subject: decrypted.subject,
      snippet: decrypted.snippet,
      recipientEmail: decrypted.recipientEmail,
      companyName: draft?.companyName ?? null,
      countryCode: draft?.countryCode ?? null,
      sellerCompanyName: workspace?.name ?? null,
    });
  }

  async sentHistory(tenant: OutreachTenant, before?: string) {
    if (tenant.role !== 'admin') throw new NotFoundException();
    const { workspaceId } = tenant;
    return this.prisma.withWorkspace(workspaceId, async tx => {
      const scope = await mailboxReadScope(tx, tenant, this.config);
      const visible = visibleSent(scope?.sent);
      const cursor = before && await tx.outreachSentRecord.findFirst({
        where: { workspaceId, id: before, ...(scope && visible) }, select: { sentAt: true },
      });
      if (before && !cursor) return [];
      const rows = await tx.outreachSentRecord.findMany({
        where: {
          workspaceId, ...visible,
          ...(cursor ? { OR: [{ sentAt: { lt: cursor.sentAt } }, { sentAt: cursor.sentAt, id: { lt: before } }] } : {}),
        },
        take: 50, orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true, sentAt: true, kind: true, mailbox: { select: { address: true } },
          thread: { select: { attribution: { select: threadLabelFields(scope) } } },
          reply: { select: { subject: true, recipientEmail: true } },
          sourceSend: { select: { recipientEmail: true, sentAt: true } },
          anchor: { select: { direction: true, arrivedAt: true } },
        },
      });
      const references = await readableThreadReferences(
        tx, workspaceId, scope, scope && this.crypto ? new FollowupMailLinksService(this.crypto) : undefined,
        rows.map(row => row.thread.attribution),
      );
      return rows.map(row => {
        const recipient = row.reply?.recipientEmail ?? row.sourceSend?.recipientEmail;
        const purpose = row.reply?.recipientEmail ? OUTREACH_PII_PURPOSE.REPLY_RECIPIENT_EMAIL : OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL;
        return {
          id: row.id, kind: row.kind, at: row.sentAt, account: row.mailbox.address,
          customer: (recipient && this.crypto?.decryptNullableField(workspaceId, recipient, purpose))
            || ((!references || references.canReadLabel(row.thread.attribution)) && row.thread.attribution?.customerLabel) || null,
          subject: row.reply?.subject ?? null,
          sourceAt: row.sourceSend?.sentAt ?? null,
          inboundAt: row.anchor.direction === 'inbound' ? row.anchor.arrivedAt : null,
        };
      });
    });
  }

  async list(tenant: OutreachTenant, limit = 100, before?: string) {
    const { workspaceId, userId } = tenant;
    const { baseItems, avatarTargets, snapshot } = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const scope = await mailboxReadScope(tx, tenant, this.config);
      const replyWhere = { workspaceId, ...(scope && { AND: [scope.reply] }) };
      // An unscoped Prisma cursor can seek past a row the reader cannot see.
      const cursor = scope && before ? await tx.outreachReply.findFirst({
        where: { ...replyWhere, id: before }, select: { receivedAt: true, id: true },
      }) : null;
      if (scope && before && !cursor) return { baseItems: [], avatarTargets: [], snapshot: null };
      const rows = await tx.outreachReply.findMany({
        where: { ...replyWhere, ...(cursor && { OR: [
          { receivedAt: { lt: cursor.receivedAt } }, { receivedAt: cursor.receivedAt, id: { lt: cursor.id } },
        ] }) },
        select: {
          id: true, contactRef: true, workspaceId: true, recipientEmail: true, kind: true, classification: true,
          subject: true, snippet: true, receivedAt: true, createdAt: true, externalId: true, sourceMailbox: true,
          bounceType: true, commandId: true, commandDigest: true,
          sentRecords: { where: { ...visibleSent(scope?.sent), kind: 'reply' }, take: 1, select: { id: true } },
          followupMessage: { select: { thread: { select: { sentRecords: threadHistory(scope?.sent) } } } },
        },
        ...(!scope && before ? { cursor: { workspaceId_id: { workspaceId, id: before } }, skip: 1 } : {}),
        orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
        take: Math.min(Math.max(limit, 1), 200),
      });
      if (!rows.length) return { baseItems: [], avatarTargets: [], snapshot: null };

      // 只沿入站消息的已匹配原发线程取交付。联系人、邮箱及同公司均不能替代这条关联。
      const links = await tx.$queryRaw<Array<{
        replyId: string; qualifiedLeadId: string; leadId: string; buyerCompanyId: string;
      }>>`
        SELECT m.reply_id AS "replyId", q.id AS "qualifiedLeadId",
               d.lead_id AS "leadId", e.buyer_company_id AS "buyerCompanyId"
          FROM followup_message m
          JOIN followup_thread t ON t.workspace_id = m.workspace_id AND t.id = m.thread_id
          JOIN followup_touch x ON x.workspace_id = t.workspace_id AND x.id = t.touch_id
          JOIN followup_delivery d ON d.workspace_id = x.workspace_id AND d.id = x.delivery_id
          JOIN followup_engagement e ON e.workspace_id = d.workspace_id AND e.id = d.engagement_id
          JOIN qualified_lead q ON q.workspace_id = d.workspace_id AND q.id = d.qualified_lead_id
         WHERE m.workspace_id = ${workspaceId}::uuid AND m.reply_id = ANY(${rows.map(row => row.id)}::uuid[])
           AND m.direction = 'inbound' AND m.erased_at IS NULL AND t.claim_state = 'linked'
           AND q.lead_id = d.lead_id::text AND q.snapshot->'redacted' IS DISTINCT FROM 'true'::jsonb
      `;
      const visible = new Map<string, string>();
      const accessByLead = new Map<string, boolean>();
      for (const link of links) {
        const { leadId, buyerCompanyId, qualifiedLeadId } = link;
        let permitted = accessByLead.get(qualifiedLeadId);
        if (permitted === undefined) {
          permitted = (await resolveMemberLeadAssignment(tx, workspaceId, userId, { leadId, buyerCompanyId })).canAccessLead;
          accessByLead.set(qualifiedLeadId, permitted);
        }
        if (permitted) visible.set(link.replyId, qualifiedLeadId);
      }
      const decryptedRows = rows.map(({ followupMessage, sentRecords, ...row }) => ({
        decrypted: this.decryptReplyRow(workspaceId, row),
        followupMessage,
        sentRecords,
      }));
      const preparedTargets = this.contactAvatars?.canReadPersonalAvatars(tenant)
        ? await this.contactAvatars.prepareOutreachReplyTargetsTx(
            tx,
            tenant,
            decryptedRows.map(({ decrypted }) => ({
              id: decrypted.id,
              kind: decrypted.kind,
              contactRef: decrypted.contactRef,
              recipientEmail: decrypted.recipientEmail,
            })),
            this.crypto,
            scope,
          )
        : [];
      return {
        baseItems: decryptedRows.map(({ decrypted, followupMessage, sentRecords }) => ({
          ...decrypted,
          externallyAnswered: !!sentRecords?.length,
          externalHistory: (followupMessage?.thread?.sentRecords ?? []).map(({ id, kind, sentAt }) => ({ id, kind, sentAt })),
          qualifiedLeadId: visible.get(decrypted.id) ?? null,
          contactAvatar: null as import('../tenant/contact-avatars.service.js').ContactAvatarView | null,
        })),
        avatarTargets: preparedTargets,
        snapshot: mailboxSnapshot(scope),
      };
    });

    if (avatarTargets.length === 0 || !this.contactAvatars) {
      return baseItems;
    }
    const avatars = await this.contactAvatars.hydrateOutreachReplyAvatars(tenant, avatarTargets);
    await verifyAfterHydration(this.prisma, tenant, this.config, snapshot);
    return baseItems.map((item) => ({
      ...item,
      contactAvatar: avatars.get(item.id) ?? null,
    }));
  }
}
