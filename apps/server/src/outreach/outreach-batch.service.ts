import { bindMailbox, chooseMailbox, readMailboxBinding, requireBoundMailbox, type PreflightMailboxes } from './mailbox-binding.js';
import { mailboxChanged, mailboxOwnershipEnabled } from './mailbox-ownership.js';
import { verifyApprovalSources, type RecheckApproval } from './outreach-approval-preflight.js';
import { visibleBatch, visibleDraft, visibleDraftEvents } from './outreach-draft-access.js';
import { mailboxReadScope } from './mailbox-content.js';
import { ContentEvidenceService, digest, documentManifests, emailAction, emailAttachments, latestEmailAttachmentEvent, staleEvidence } from '../content-evidence/content-evidence.service.js';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { T1AttachmentRef } from '@gain-saas/shared';
import { OutreachAuthorizationIssuer } from '../campaign/outreach-authorization.issuer.js';
import { FollowupDraftEvidenceService, type FollowupDraftChoice } from '../followup/draft-evidence.service.js';
import { assertLegacyDelivery, employeeRouteEnabled } from '../tenant/employee-customer-access.js';
import { requireDraftSession } from '../followup/lead-handoff-verify.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { AuditService } from '../shared/audit.service.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { localEmailSuppression } from './outreach-dnc.checker.js';
import { lockOutreachBatch, lockOutreachContact, lockOutreachReplyStop } from './outreach-dispatch-lock.js';
import { hashJson, hashOutreachDrafts, validOutreachSubject } from './outreach-content.js';
import { manualReplyFreezeDigest } from './manual-reply-digest.js';
import type { State as ManualReplyState } from './manual-reply.types.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';
import { requireOutreachUser } from './outreach-actor.js';
import { sendJobKey } from './outreach-send-jobs.service.js';
import { RECIPIENT_REVIEW_HOLD } from './outreach-recipient-review.js';
import { heldReviewDrafts } from './outreach-recipient-review.store.js';

function authorizationErrorCode(error: unknown): string {
  const code = (error as { response?: { error?: { code?: unknown } } })?.response?.error?.code;
  return typeof code === 'string' ? code : 'AUTHORIZATION_ISSUE_FAILED';
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UNKNOWN_HANDOFF_ERRORS = ['OUTREACH_HANDOFF_UNCONFIRMED', 'OUTREACH_LEGACY_HANDOFF_UNCONFIRMED'];
const PRE_HANDOFF_FAILURES = [
  'OUTREACH_REAPPROVAL_REQUIRED',
  'CONTENT_EVIDENCE_UNAVAILABLE',
  'OUTREACH_APPROVAL_EXPIRED',
  'OUTREACH_MAILBOX_PAUSED',
];

function invalid(code: string, message: string): never {
  throw new BadRequestException({ error: { code, message } });
}
function notFound(): never {
  throw new NotFoundException({
    error: { code: 'OUTREACH_BATCH_NOT_FOUND', message: '触达批次不存在' },
  });
}
function conflict(code: string, message: string): never {
  throw new ConflictException({ error: { code, message } });
}

/** 调用方已持批次锁并核实刚获批的草稿。重试审批使用独立尝试序号。 */
export async function enqueueInitialSendJobs(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  batchId: string,
  approvalId: string,
  draftIds: readonly string[],
  now: Date,
) {
  const keys = draftIds.map(draftId => ({ draftId, idempotencyKey: sendJobKey(batchId, draftId) }));
  const inserted = await tx.outreachSendJob.createMany({
    data: keys.map(key => ({ ...key, workspaceId, batchId, approvalId })),
    skipDuplicates: true,
  });
  if (inserted.count === keys.length) return;

  const batch = await tx.outreachBatch.findFirst({
    where: {
      workspaceId, id: batchId, legacyHandoffUnconfirmed: false,
      OR: [{ sendLockToken: null }, { sendLockedUntil: { lte: now } }],
    },
    select: {
      approvals: {
        where: { workspaceId, state: 'DECLINED', decisionReason: 'withdrawn_for_edit', retryOfSendId: null },
        select: { id: true },
      },
    },
  });
  const sendCount = await tx.outreachSend.count({
    where: { workspaceId, OR: [{ batchId }, { draftId: { in: [...draftIds] } }] },
  });
  if (!batch || sendCount > 0) {
    conflict('OUTREACH_BATCH_ALREADY_EXECUTED', '该批次已有发送尝试或交接未核对，不能重新入队');
  }

  const requeued = await tx.outreachSendJob.updateMany({
    where: {
      workspaceId,
      batchId,
      approvalId: { in: batch.approvals.map(approval => approval.id) },
      claimToken: null,
      AND: [
        { OR: keys },
        { OR: [
          { state: 'CANCELLED', lastError: 'BATCH_WITHDRAWN' },
          // 兼容修复前已撤回、尚未重新审批的资料失效作业。
          { state: 'FAILED', lastError: 'OUTREACH_REAPPROVAL_REQUIRED' },
        ] },
      ],
    },
    data: {
      state: 'PENDING', approvalId, attempts: 0, nextAttemptAt: now,
      claimToken: null, claimedAt: null, lastError: null,
    },
  });
  if (inserted.count + requeued.count !== keys.length) {
    conflict('OUTREACH_JOB_NOT_AVAILABLE', '部分发送作业的历史状态无法确认，请核对后重新审批');
  }
}

const approvalDrafts = {
  orderBy: { createdAt: 'asc' },
  include: { followupTouch: { select: { id: true } } },
} as const;

function requireBoundDrafts(drafts: readonly { followupTouch: { id: string } | null }[]) {
  if (drafts.some(draft => !draft.followupTouch)) {
    conflict('FOLLOWUP_SOURCE_REQUIRED', '请先为未关联的草稿选择买家线索，或将其移出批次');
  }
}

export interface OutreachDraftInput extends FollowupDraftChoice {
  evidenceDraftId?: string;
  contactRef?: string;
  /** 引擎 contact_point id（email 通讯点）；退信回写寻址用，可空（legacy 兼容）。 */
  contactPointId?: string | null;
  recipientEmail: string;
  companyName?: string | null;
  subject: string;
  body: string;
  /** 收件人国家（ISO 3166-1 alpha-2）；缺失可存草稿，营销发送须登记本封用途依据。 */
  countryCode?: string | null;
  /** Phase 3 T1：关联本公司已就绪的 PDF 草稿参考资料（零 schema 迁移，落事件明细）。 */
  attachments?: readonly T1AttachmentRef[];
}

export function isBoundDraftInput(input: OutreachDraftInput): boolean {
  return input.origin === 'delivery' || Boolean(input.source || input.deliveryId || input.engagementId);
}

export function normalizeDraft(input: OutreachDraftInput, fallbackContactRef?: string) {
  const rawContactRef = input.contactRef?.trim() || fallbackContactRef || randomUUID();
  if (!UUID_RE.test(rawContactRef)) {
    invalid('VALIDATION_ERROR', 'contactRef must be a UUID');
  }
  if (input.contactPointId !== undefined && input.contactPointId !== null && !UUID_RE.test(input.contactPointId)) {
    invalid('VALIDATION_ERROR', 'contactPointId must be a UUID');
  }
  const recipientEmail = input.recipientEmail.trim().toLowerCase();
  if (!EMAIL_RE.test(recipientEmail) || recipientEmail.length > 320) {
    invalid('VALIDATION_ERROR', '收件邮箱不合法');
  }
  if (!validOutreachSubject(input.subject)) {
    invalid('VALIDATION_ERROR', '主题须为单行文本，不含控制字符，长度为 1 至 300 字');
  }
  const subject = input.subject.trim();
  const body = input.body.trim();
  if (!body || body.length > 20_000) {
    invalid('VALIDATION_ERROR', '正文必填且不超过 20000 字');
  }
  const companyName = input.companyName?.trim() || null;
  if (companyName && companyName.length > 200) {
    invalid('VALIDATION_ERROR', '公司名不超过 200 字');
  }
  const countryCode = input.countryCode?.trim().toUpperCase() || null;
  if (countryCode && !/^[A-Z]{2}$/.test(countryCode)) {
    invalid('VALIDATION_ERROR', 'countryCode 必须是 ISO 3166-1 两位国家代码');
  }
  return {
    contactRef: rawContactRef.toLowerCase(),
    contactPointId: input.contactPointId?.trim().toLowerCase() || null,
    recipientEmail,
    companyName,
    subject,
    body,
    countryCode,
  };
}

/**
 * 触达批次与草稿审批（M2 步 11-2）。
 * 语义复用 M2.0：审批单元=内容哈希、超时=拒绝、旧同意不可复用（提交后草稿冻结）、自审留痕。
 * 批准只把批次置为 QUEUED；发送开关与执行器在 11-3，默认不发。
 */
@Injectable()
export class OutreachBatchService {
  /** Only materialize the frozen approval on explicit send. No generic draft or job creation. */
  static manualReplyApproval(ws: string, s: ManualReplyState) {
    const digest = manualReplyFreezeDigest(ws, s);
    const { approvalId, attempt } = s;
    const message = attempt?.envelope;
    if (s.status !== 'UNCONFIRMED' || !approvalId || !attempt?.requestId || !message?.sendId ||
        !message.messageId || s.digest !== digest || !Number.isSafeInteger(s.expires) ||
        s.expires <= Date.now() || message.workspaceId !== ws ||
        message.mailboxId !== s.source.mailboxId || message.threadId !== s.source.threadId ||
        message.from !== s.source.from || message.to !== s.source.to ||
        message.subject !== s.draft.subject || message.body !== s.draft.body) {
      conflict('MANUAL_REPLY_CONFLICT', '请重新核对草稿、审批和原邮件');
    }
    return {
      digest, approvalId, attempt, expiresAt: new Date(s.expires),
      pointer: 'manual-reply/v1/' + digest,
    };
  }

  /**
   * 正式手工回复：提审时在单顶层事务内建立绑定该来源版本的单封 MANUAL_REPLY 批次、私有草稿和 PENDING 审批。
   * 正文仅由加密 OutreachManualReply 承载；此阶段零作业、零授权、零发送。
   */
  async submitManualReplyInTx(
    tx: Prisma.TransactionClient,
    actor: { workspaceId: string; userId: string; role: 'admin' | 'member' },
    state: ManualReplyState,
    origin: { companyName: string | null },
    expiresAt: Date,
  ): Promise<{ batchId: string; draftId: string; approvalId: string; digest: string }> {
    if (actor.role !== 'admin') throw new ForbiddenException();
    const ws = actor.workspaceId;
    const digest = manualReplyFreezeDigest(ws, state);
    const pointer = 'manual-reply/v1/' + digest;
    const batchId = randomUUID();
    const draftId = randomUUID();
    const approvalId = randomUUID();
    const now = new Date();
    const recipient = this.encryptDraftEmail(ws, state.source.to);
    await tx.outreachBatch.create({
      data: {
        id: batchId,
        workspaceId: ws,
        purpose: 'MANUAL_REPLY',
        mailboxId: state.source.mailboxId,
        name: 'manual-reply/v1',
        status: 'PENDING_APPROVAL',
        contentHash: digest,
        createdBy: actor.userId,
        submittedAt: now,
        manualReplyId: state.source.replyId,
        manualVersion: state.draft.version,
        manualApprovalId: approvalId,
        manualDraftId: draftId,
      },
    });
    await tx.outreachDraft.create({
      data: {
        id: draftId,
        workspaceId: ws,
        purpose: 'MANUAL_REPLY',
        batchId,
        contactRef: state.source.contactRef,
        contactPointId: state.source.contactPointId,
        recipientEmail: recipient,
        countryCode: state.source.countryCode,
        companyName: origin.companyName,
        subject: pointer,
        body: pointer,
        status: 'PENDING_APPROVAL',
        contentHash: digest,
        createdBy: actor.userId,
        visibility: 'private',
      },
    });
    await tx.outreachBatchApproval.create({
      data: {
        id: approvalId,
        workspaceId: ws,
        purpose: 'MANUAL_REPLY',
        batchId,
        contentHash: digest,
        state: 'PENDING',
        requestedBy: actor.userId,
        expiresAt,
      },
    });
    await tx.outreachBatchEvent.create({
      data: {
        workspaceId: ws,
        batchId,
        type: 'BATCH_SUBMITTED',
        actor: actor.userId,
        detail: {
          manualReply: true,
          replyId: state.source.replyId,
          version: state.draft.version,
          approvalId,
          draftId,
        } as Prisma.InputJsonValue,
      },
    });
    return { batchId, draftId, approvalId, digest };
  }

  /**
   * 正式手工回复：企业审批裁决。批准仅把批次置为 APPROVED（不入队、不签发授权、不发送），
   * 必须等管理员再次明确点击发送才入队。
   */
  async decideManualReplyInTx(
    tx: Prisma.TransactionClient,
    actor: { workspaceId: string; userId: string; role: 'admin' | 'member' },
    state: ManualReplyState,
    decision: 'approve' | 'decline',
    reason?: string,
  ): Promise<void> {
    if (actor.role !== 'admin') throw new ForbiddenException();
    const ws = actor.workspaceId;
    const batchId = state.batchId;
    const draftId = state.draftId;
    const approvalId = state.approvalId;
    const digest = manualReplyFreezeDigest(ws, state);
    if (!batchId || !draftId || !approvalId || state.digest !== digest) {
      conflict('MANUAL_REPLY_CONFLICT', '请重新核对草稿与审批状态');
    }
    await lockOutreachBatch(tx, ws, batchId);
    const batch = await tx.outreachBatch.findFirst({
      where: {
        workspaceId: ws,
        id: batchId,
        purpose: 'MANUAL_REPLY',
        status: 'PENDING_APPROVAL',
        contentHash: digest,
        manualReplyId: state.source.replyId,
        manualVersion: state.draft.version,
        manualApprovalId: approvalId,
        manualDraftId: draftId,
      },
    });
    if (!batch) conflict('MANUAL_REPLY_CONFLICT', '人工回复批次状态已变化');
    const approval = await tx.outreachBatchApproval.findFirst({
      where: {
        workspaceId: ws,
        id: approvalId,
        batchId,
        purpose: 'MANUAL_REPLY',
        state: 'PENDING',
        contentHash: digest,
      },
    });
    const now = new Date();
    if (!approval || approval.expiresAt.getTime() <= now.getTime()) {
      conflict('APPROVAL_EXPIRED', '审批已过期，请重新提交审批');
    }
    const rawReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : null;
    const cleanReason = rawReason === 'MANUAL_REPLY_ONE_CLICK_CONFIRM' ? null : rawReason;
    if (decision === 'approve') {
      await tx.outreachBatchApproval.update({
        where: { id: approvalId },
        data: { state: 'APPROVED', decidedBy: actor.userId, decidedAt: now, decisionReason: cleanReason },
      });
      await tx.outreachBatch.update({
        where: { id: batchId },
        data: { status: 'APPROVED', decidedAt: now },
      });
      await tx.outreachDraft.updateMany({
        where: { workspaceId: ws, batchId, id: draftId, purpose: 'MANUAL_REPLY', status: 'PENDING_APPROVAL' },
        data: { status: 'APPROVED', approvedBy: actor.userId, approvedAt: now },
      });
      await tx.outreachBatchEvent.create({
        data: {
          workspaceId: ws,
          batchId,
          type: 'BATCH_APPROVED',
          actor: actor.userId,
          detail: {
            manualReply: true,
            approvalId,
            selfApproval: approval.requestedBy === actor.userId,
            enqueued: false,
          } as Prisma.InputJsonValue,
        },
      });
    } else {
      await tx.outreachBatchApproval.update({
        where: { id: approvalId },
        data: { state: 'DECLINED', decidedBy: actor.userId, decidedAt: now, decisionReason: cleanReason },
      });
      await tx.outreachBatch.update({
        where: { id: batchId },
        data: { status: 'DECLINED', decidedAt: now },
      });
      await tx.outreachDraft.updateMany({
        where: { workspaceId: ws, batchId, id: draftId, purpose: 'MANUAL_REPLY', status: 'PENDING_APPROVAL' },
        data: { status: 'REJECTED', rejectionReason: cleanReason ?? 'declined' },
      });
      await tx.outreachBatchEvent.create({
        data: {
          workspaceId: ws,
          batchId,
          type: 'BATCH_DECLINED',
          actor: actor.userId,
          detail: { manualReply: true, approvalId, reason: cleanReason } as Prisma.InputJsonValue,
        },
      });
    }
  }

  /**
   * 正式手工回复：清理已过期的待审/已批准或未准发排队批次，不触碰已有 outreach_send 的记录。
   */
  async expireManualReplyInTx(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    state: ManualReplyState,
  ): Promise<boolean> {
    const batchId = state.attempt?.batchId ?? state.batchId;
    if (!batchId) return true;
    await lockOutreachBatch(tx, workspaceId, batchId);
    const batch = await tx.outreachBatch.findFirst({
      where: { workspaceId, id: batchId, purpose: 'MANUAL_REPLY' },
    });
    if (!batch) return true;
    const hasSend = await tx.outreachSend.findFirst({
      where: { workspaceId, batchId },
      select: { id: true },
    });
    if (hasSend) return false;
    const now = new Date();
    if (batch.status === 'QUEUED') {
      const activeJob = await tx.outreachSendJob.findFirst({
        where: { workspaceId, batchId, purpose: 'MANUAL_REPLY', state: 'CLAIMED' },
        select: { id: true },
      });
      if (activeJob) return false;
      await tx.outreachSendJob.updateMany({
        where: { workspaceId, batchId, purpose: 'MANUAL_REPLY', state: 'PENDING' },
        data: { state: 'CANCELLED', claimToken: null, lastError: 'APPROVAL_EXPIRED' },
      });
      if (batch.authorizationId) {
        await tx.campaignExecutionAuthorization.updateMany({
          where: { workspaceId, id: batch.authorizationId, purpose: 'MANUAL_REPLY', state: 'ISSUED', uses: 0 },
          data: { state: 'EXPIRED' },
        });
      }
    }
    if (['PENDING_APPROVAL', 'APPROVED', 'QUEUED'].includes(batch.status)) {
      await tx.outreachBatch.update({
        where: { id: batchId },
        data: { status: 'EXPIRED', decidedAt: batch.decidedAt ?? now },
      });
      await tx.outreachBatchApproval.updateMany({
        where: { workspaceId, batchId, purpose: 'MANUAL_REPLY', state: { in: ['PENDING', 'APPROVED'] } },
        data: { state: 'EXPIRED', decidedAt: now, decisionReason: 'expired' },
      });
      await tx.outreachDraft.updateMany({
        where: { workspaceId, batchId, purpose: 'MANUAL_REPLY', status: { in: ['PENDING_APPROVAL', 'APPROVED'] } },
        data: { status: 'REJECTED', rejectionReason: 'expired' },
      });
      await tx.outreachBatchEvent.create({
        data: {
          workspaceId,
          batchId,
          type: 'BATCH_EXPIRED',
          actor: 'system',
          detail: { manualReply: true, approvalId: state.approvalId } as Prisma.InputJsonValue,
        },
      });
    }
    return true;
  }

  /**
   * 正式手工回复：管理员明确点击发送时，在同一顶层事务内完成：
   * 复查/创建单封批次与批准 → 签发真实 v2 单次授权 → 置 QUEUED → 写入唯一 MANUAL_REPLY 发送作业。
   * 消除 issued → enqueue 分裂，绝不留下授权已签发但作业缺失的悬挂状态。
   */
  async queueManualReplyInTx(
    tx: Prisma.TransactionClient,
    actor: { workspaceId: string; userId: string; role: 'admin' | 'member' },
    state: ManualReplyState,
    origin: { companyName: string | null },
    params: {
      approved: boolean;
      requestId: string;
      sendId: string;
      messageId: string;
      inReplyTo: string;
      references: readonly string[];
      expiresAt: Date;
    },
  ): Promise<{ batchId: string; draftId: string; approvalId: string; authorizationId: string; jobId: string }> {
    if (actor.role !== 'admin') throw new ForbiddenException();
    const ws = actor.workspaceId;
    const digest = manualReplyFreezeDigest(ws, state);
    const pointer = 'manual-reply/v1/' + digest;
    const headersHash = hashJson([params.messageId, params.inReplyTo, params.references]);
    const now = new Date();

    let batchId: string;
    let draftId: string;
    let approvalId: string;
    let approvalExpiresAt = params.expiresAt;
    const mailboxBinding = mailboxOwnershipEnabled(this.config)
      ? await bindMailbox(tx, actor, state.source.mailboxId, now) : {};

    if (params.approved) {
      if (!state.batchId || !state.draftId || !state.approvalId || state.digest !== digest) {
        conflict('MANUAL_REPLY_CONFLICT', '人工回复批准状态无效，请重新核对');
      }
      batchId = state.batchId;
      draftId = state.draftId;
      approvalId = state.approvalId;
      await lockOutreachBatch(tx, ws, batchId);
      const batch = await tx.outreachBatch.findFirst({
        where: {
          workspaceId: ws,
          id: batchId,
          purpose: 'MANUAL_REPLY',
          status: 'APPROVED',
          contentHash: digest,
          mailboxId: state.source.mailboxId,
          manualReplyId: state.source.replyId,
          manualVersion: state.draft.version,
          manualApprovalId: approvalId,
          manualDraftId: draftId,
          manualRequestId: null,
          manualSendId: null,
          authorizationId: null,
        },
      });
      if (!batch) conflict('MANUAL_REPLY_CONFLICT', '人工回复批次状态已变更或已确认发送');
      const approval = await tx.outreachBatchApproval.findFirst({
        where: {
          workspaceId: ws,
          id: approvalId,
          batchId,
          purpose: 'MANUAL_REPLY',
          state: 'APPROVED',
          contentHash: digest,
        },
      });
      if (!approval || approval.expiresAt.getTime() <= now.getTime()) {
        conflict('APPROVAL_EXPIRED', '批准已过期，请重新审批');
      }
      const draft = await tx.outreachDraft.findFirst({
        where: {
          workspaceId: ws,
          id: draftId,
          batchId,
          purpose: 'MANUAL_REPLY',
          status: 'APPROVED',
          contentHash: digest,
          contactRef: state.source.contactRef,
        },
      });
      if (!draft) conflict('MANUAL_REPLY_CONFLICT', '人工回复草稿绑定已变化');
      approvalExpiresAt = approval.expiresAt;

      const issued = await this.authorizationIssuer.issueManualReplyInTx(tx, actor, {
        batchId,
        draftId,
        approvalId,
        replyId: state.source.replyId,
        version: state.draft.version,
        requestId: params.requestId,
        sendId: params.sendId,
        mailboxId: state.source.mailboxId,
        contactRef: state.source.contactRef,
        countryCode: state.source.countryCode,
        contentHash: digest,
        headersHash,
        expiresAt: approvalExpiresAt,
      });
      await tx.outreachBatch.update({
        where: { id: batchId },
        data: {
          status: 'QUEUED',
          queuedAt: now,
          ...mailboxBinding,
          manualRequestId: params.requestId,
          manualSendId: params.sendId,
          authorizationId: issued.authorization.id,
        },
      });
      const jobId = randomUUID();
      await tx.outreachSendJob.create({
        data: {
          id: jobId,
          workspaceId: ws,
          purpose: 'MANUAL_REPLY',
          batchId,
          manualBatchId: batchId,
          draftId,
          approvalId,
          idempotencyKey: sendJobKey(batchId, draftId, 1),
          state: 'PENDING',
          nextAttemptAt: now,
        },
      });
      await tx.outreachBatchEvent.create({
        data: {
          workspaceId: ws,
          batchId,
          type: 'AUTHORIZATION_ISSUED',
          actor: actor.userId,
          detail: {
            manualReply: true,
            authorizationId: issued.authorization.id,
            sendId: params.sendId,
            requestId: params.requestId,
            jobId,
            maxUses: 1,
            expiresAt: issued.authorization.expiresAt.toISOString(),
          } as Prisma.InputJsonValue,
        },
      });
      return {
        batchId,
        draftId,
        approvalId,
        authorizationId: issued.authorization.id,
        jobId,
      };
    }

    // One-click confirmation: create approval, v2 authorization, QUEUED batch, private draft, and unique job atomically.
    batchId = randomUUID();
    draftId = randomUUID();
    approvalId = randomUUID();
    const recipient = this.encryptDraftEmail(ws, state.source.to);
    const issued = await this.authorizationIssuer.issueManualReplyInTx(tx, actor, {
      batchId,
      draftId,
      approvalId,
      replyId: state.source.replyId,
      version: state.draft.version,
      requestId: params.requestId,
      sendId: params.sendId,
      mailboxId: state.source.mailboxId,
      contactRef: state.source.contactRef,
      countryCode: state.source.countryCode,
      contentHash: digest,
      headersHash,
      expiresAt: approvalExpiresAt,
    });
    await tx.outreachBatch.create({
      data: {
        id: batchId,
        workspaceId: ws,
        purpose: 'MANUAL_REPLY',
        mailboxId: state.source.mailboxId,
        ...mailboxBinding,
        name: 'manual-reply/v1',
        status: 'QUEUED',
        contentHash: digest,
        createdBy: actor.userId,
        submittedAt: now,
        decidedAt: now,
        queuedAt: now,
        authorizationId: issued.authorization.id,
        manualReplyId: state.source.replyId,
        manualVersion: state.draft.version,
        manualRequestId: params.requestId,
        manualSendId: params.sendId,
        manualApprovalId: approvalId,
        manualDraftId: draftId,
      },
    });
    await tx.outreachDraft.create({
      data: {
        id: draftId,
        workspaceId: ws,
        purpose: 'MANUAL_REPLY',
        batchId,
        contactRef: state.source.contactRef,
        contactPointId: state.source.contactPointId,
        recipientEmail: recipient,
        countryCode: state.source.countryCode,
        companyName: origin.companyName,
        subject: pointer,
        body: pointer,
        status: 'APPROVED',
        contentHash: digest,
        approvedBy: actor.userId,
        approvedAt: now,
        createdBy: actor.userId,
        visibility: 'private',
      },
    });
    await tx.outreachBatchApproval.create({
      data: {
        id: approvalId,
        workspaceId: ws,
        purpose: 'MANUAL_REPLY',
        batchId,
        contentHash: digest,
        state: 'APPROVED',
        requestedBy: actor.userId,
        decidedBy: actor.userId,
        decidedAt: now,
        decisionReason: 'MANUAL_REPLY_ONE_CLICK_CONFIRM',
        expiresAt: approvalExpiresAt,
      },
    });
    const jobId = randomUUID();
    await tx.outreachSendJob.create({
      data: {
        id: jobId,
        workspaceId: ws,
        purpose: 'MANUAL_REPLY',
        batchId,
        manualBatchId: batchId,
        draftId,
        approvalId,
        idempotencyKey: sendJobKey(batchId, draftId, 1),
        state: 'PENDING',
        nextAttemptAt: now,
      },
    });
    await tx.outreachBatchEvent.create({
      data: {
        workspaceId: ws,
        batchId,
        type: 'BATCH_QUICK_CONFIRMED',
        actor: actor.userId,
        detail: {
          manualReply: true,
          approvalId,
          authorizationId: issued.authorization.id,
          sendId: params.sendId,
          requestId: params.requestId,
          jobId,
          contentHash: digest,
        } as Prisma.InputJsonValue,
      },
    });
    return {
      batchId,
      draftId,
      approvalId,
      authorizationId: issued.authorization.id,
      jobId,
    };
  }

  private readonly approvalTtlMs: number;
  private readonly maxRecipients: number;

  constructor(
    private readonly evidence: ContentEvidenceService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly authorizationIssuer: OutreachAuthorizationIssuer,
    @Optional() private readonly crypto?: PiiCryptoService,
    @Optional() private readonly followup?: FollowupDraftEvidenceService,
  ) {
    this.approvalTtlMs = config.OUTREACH_APPROVAL_TTL_HOURS * 3600_000;
    // 单批收件人上限（M2 D-11-d：≤50），建草稿与提交两个入口都拦。
    this.maxRecipients = config.OUTREACH_BATCH_MAX_RECIPIENTS ?? 50;
  }

  encryptDraftEmail(workspaceId: string, email: string): string {
    if (!this.crypto) return email;
    return this.crypto.encryptField(
      workspaceId,
      email,
      OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL,
    );
  }

  decryptDraftEmail(workspaceId: string, stored: string): string {
    if (!this.crypto) return stored;
    return this.crypto.decryptField(
      workspaceId,
      stored,
      OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL,
    );
  }

  decryptDraft<T extends { recipientEmail: string }>(workspaceId: string, draft: T): T {
    if (!this.crypto) return draft;
    return {
      ...draft,
      recipientEmail: this.decryptDraftEmail(workspaceId, draft.recipientEmail),
    };
  }

  async createBatch(
    tenant: OutreachTenant,
    input: { name: unknown; campaignId?: unknown; experimentId?: unknown; mailboxId?: unknown },
  ) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 200) {
      invalid('VALIDATION_ERROR', '批次名称必填且不超过 200 字');
    }
    let campaignId: string | null = null;
    if (input.campaignId !== undefined && input.campaignId !== null) {
      if (typeof input.campaignId !== 'string' || !UUID_RE.test(input.campaignId)) {
        invalid('VALIDATION_ERROR', 'campaignId must be a UUID');
      }
      campaignId = input.campaignId;
    }
    let experimentId: string | null = null;
    if (input.experimentId !== undefined && input.experimentId !== null) {
      if (typeof input.experimentId !== 'string' || !UUID_RE.test(input.experimentId)) {
        invalid('VALIDATION_ERROR', 'experimentId must be a UUID');
      }
      experimentId = input.experimentId;
    }
    let mailboxId: string | null = null;
    if (input.mailboxId !== undefined && input.mailboxId !== null) {
      if (typeof input.mailboxId !== 'string' || !UUID_RE.test(input.mailboxId)) {
        invalid('VALIDATION_ERROR', 'mailboxId must be a UUID');
      }
      mailboxId = input.mailboxId;
    }
    const batch = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      if (campaignId !== null) {
        const campaign = await tx.campaign.findFirst({
          where: { id: campaignId, workspaceId: tenant.workspaceId },
          select: { id: true },
        });
        if (!campaign) {
          throw new NotFoundException({
            error: { code: 'CAMPAIGN_NOT_FOUND', message: 'campaign 不存在' },
          });
        }
      }
      if (experimentId !== null) {
        const exp = await tx.outreachExperiment.findFirst({
          where: { id: experimentId, workspaceId: tenant.workspaceId },
          select: { id: true, campaignId: true },
        });
        if (!exp) {
          throw new NotFoundException({
            error: { code: 'OUTREACH_EXPERIMENT_NOT_FOUND', message: '实验不存在' },
          });
        }
        if (campaignId && exp.campaignId && exp.campaignId !== campaignId) {
          invalid('VALIDATION_ERROR', 'experimentId 与 campaignId 不一致');
        }
      }
      if (mailboxId !== null && mailboxOwnershipEnabled(this.config)) {
        await chooseMailbox(tx, tenant, mailboxId, new Date(), false);
      } else if (mailboxId !== null) {
        const mailbox = await tx.outreachMailbox.findFirst({
          where: { id: mailboxId, workspaceId: tenant.workspaceId },
          select: { id: true },
        });
        if (!mailbox) {
          throw new NotFoundException({
            error: { code: 'OUTREACH_MAILBOX_NOT_FOUND', message: '发件信箱不存在' },
          });
        }
      }
      return tx.outreachBatch.create({
        data: {
          workspaceId: tenant.workspaceId,
          campaignId,
          experimentId,
          ...(mailboxId ? { mailboxId } : {}),
          name,
          createdBy: tenant.userId,
        },
      });
    });
    await this.event(tenant, batch.id, 'BATCH_CREATED', {
      name,
      ...(mailboxId ? { mailboxId } : {}),
      ...(experimentId ? { experimentId } : {}),
    });
    return batch;
  }

  async listBatches(tenant: OutreachTenant) {
    await this.expireStaleBatches(tenant);
    const rows = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachBatch.findMany({
        where: { workspaceId: tenant.workspaceId, ...visibleBatch(tenant) },
        orderBy: { updatedAt: 'desc' },
        include: {
          _count: { select: { drafts: true } },
          approvals: {
            where: { state: 'PENDING', retryOfSendId: null },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
        },
      }),
    );
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      campaignId: row.campaignId,
      draftCount: row._count.drafts,
      pendingApproval: row.approvals[0]
        ? { id: row.approvals[0].id, expiresAt: row.approvals[0].expiresAt }
        : null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  async getBatch(tenant: OutreachTenant, batchId: string, audience: 'detail' | 'receipt' = 'detail') {
    if (!UUID_RE.test(batchId)) notFound();
    await this.expireBatchIfStale(tenant, batchId);
    const batch = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const current = await tx.outreachBatch.findFirst({
        where: { workspaceId: tenant.workspaceId, id: batchId, ...visibleBatch(tenant) },
        include: {
          drafts: {
            where: visibleDraft(tenant),
            orderBy: { createdAt: 'asc' },
            include: { followupTouch: { select: {
              deliveryId: true, engagementId: true,
              delivery: { select: { leadId: true, qualifiedLeadId: true } },
            } } },
          },
          approvals: { orderBy: { createdAt: 'desc' } },
          events: { orderBy: { createdAt: 'asc' } },
          sends: {
            orderBy: [{ attempt: 'desc' }, { createdAt: 'desc' }],
            select: {
              id: true,
              draftId: true,
              attempt: true,
              status: true,
              deliveryState: true,
              error: true,
              smtpStatusCode: true,
              sentAt: true,
              createdAt: true,
            },
          },
        },
      });
      if (!current || !mailboxOwnershipEnabled(this.config)) return current;
      // Approval material remains available under the existing draft rules.
      // A reusable operation receipt never carries a personal sender identity.
      const scope = audience === 'detail' ? await mailboxReadScope(tx, tenant, this.config) : null;
      const sender = current.mailboxId && scope?.addressesById.get(current.mailboxId);
      const events = current.events.map((event) => {
        const detail = event.detail;
        if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return event;
        const publicDetail = { ...detail };
        if (!sender || detail.mailboxId !== current.mailboxId) delete publicDetail.mailboxId;
        if (!sender || detail.mailboxAddress !== sender) delete publicDetail.mailboxAddress;
        if (!sender) {
          delete publicDetail.mailboxDomain;
          delete publicDetail.messageId;
        }
        return { ...event, detail: publicDetail };
      });
      return { ...current, mailboxId: sender ? current.mailboxId : null, events };
    });
    if (!batch) notFound();
    const { sends, mailboxUserId: _mailboxUser, mailboxMembershipId: _mailboxMember,
      mailboxOwnershipVersion: _mailboxVersion, mailboxBoundAt: _mailboxTime, ...batchWithoutRawSends } = batch;
    const decryptedBatch = {
      ...batchWithoutRawSends,
      events: visibleDraftEvents(batch.events, batch.drafts, batch.name),
      drafts: batchWithoutRawSends.drafts.map((draft) => this.decryptDraft(tenant.workspaceId, draft)),
    };
    const withAttachments = this.attachDraftAttachments(decryptedBatch);
    return this.attachDraftDispatchMeta(withAttachments, sends);
  }

  attachDraftDispatchMeta<
    T extends {
      status: string;
      legacyHandoffUnconfirmed?: boolean;
      drafts: Array<{
        id: string;
        status: string;
        approvedAt?: Date | null;
        rejectionReason?: string | null;
        contactReplyStopId?: string | null;
        followupTouch?: unknown;
        updatedAt?: Date;
      }>;
      approvals: Array<{
        id: string;
        state: string;
        retryOfSendId?: string | null;
        expiresAt: Date;
      }>;
      events: Array<{ type: string; detail: unknown; createdAt: Date }>;
    },
  >(
    batch: T,
    sends: ReadonlyArray<{
      id: string;
      draftId: string;
      attempt: number;
      status: string;
      deliveryState: string | null;
      error: string | null;
      smtpStatusCode: number | null;
      sentAt: Date | null;
      createdAt: Date;
    }>,
  ) {
    const PUBLIC_CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
    const sanitizeCode = (raw: string | null | undefined, fallback: string | null = null): string | null => {
      if (!raw) return fallback;
      const trimmed = raw.trim();
      return PUBLIC_CODE_RE.test(trimmed) ? trimmed : fallback;
    };

    const latestSendByDraft = new Map<string, (typeof sends)[number]>();
    const hasUnconfirmedOrSentByDraft = new Set<string>();
    for (const send of sends) {
      if (!latestSendByDraft.has(send.draftId)) {
        latestSendByDraft.set(send.draftId, send);
      }
      if (
        send.status === 'SENT' ||
        send.deliveryState === 'UNCONFIRMED' ||
        (send.status === 'FAILED' && send.deliveryState === null)
      ) {
        hasUnconfirmedOrSentByDraft.add(send.draftId);
      }
    }

    interface DraftReasonMeta {
      countryCode?: string;
      windowReasonKind?: 'non_workday' | 'outside_hours' | 'user_deferred';
      localTime?: string;
      windowRange?: string;
      smtpStatusCode?: number;
    }

    const latestEventByDraft = new Map<
      string,
      {
        type: string;
        code: string | null;
        reason: string | null;
        meta: DraftReasonMeta | null;
        createdAt: Date;
      }
    >();
    for (const ev of batch.events ?? []) {
      if (
        ev.type !== 'DRAFT_DEFERRED' &&
        ev.type !== 'DRAFT_SKIPPED' &&
        ev.type !== 'SEND_PERMITTED' &&
        ev.type !== 'DRAFT_EDITED'
      ) {
        continue;
      }
      if (!ev.detail || typeof ev.detail !== 'object') continue;
      const d = ev.detail as Record<string, unknown>;
      const draftId = typeof d.draftId === 'string' ? d.draftId : '';
      if (!draftId) continue;
      const code = sanitizeCode(typeof d.code === 'string' ? d.code : null, null);
      const reason =
        (typeof d.reason === 'string' && d.reason.trim()) ||
        (typeof d.message === 'string' && d.message.trim()) ||
        null;
      const meta: DraftReasonMeta = {};
      if (typeof d.countryCode === 'string' && d.countryCode.trim()) {
        meta.countryCode = d.countryCode.trim().toUpperCase();
      }
      if (
        d.windowReasonKind === 'non_workday' ||
        d.windowReasonKind === 'outside_hours' ||
        d.windowReasonKind === 'user_deferred'
      ) {
        meta.windowReasonKind = d.windowReasonKind;
      }
      if (typeof d.localTime === 'string' && d.localTime.trim()) meta.localTime = d.localTime.trim();
      if (typeof d.windowRange === 'string' && d.windowRange.trim()) meta.windowRange = d.windowRange.trim();
      latestEventByDraft.set(draftId, {
        type: ev.type,
        code,
        reason,
        meta: Object.keys(meta).length > 0 ? meta : null,
        createdAt: ev.createdAt,
      });
    }

    const now = new Date();
    const activeRetryApprovalBySend = new Map<string, string>();
    for (const approval of batch.approvals ?? []) {
      if (approval.retryOfSendId && approval.state === 'APPROVED' && approval.expiresAt > now) {
        if (!activeRetryApprovalBySend.has(approval.retryOfSendId)) {
          activeRetryApprovalBySend.set(approval.retryOfSendId, approval.id);
        }
      }
    }

    return {
      ...batch,
      drafts: batch.drafts.map((draft) => {
        const latestSend = latestSendByDraft.get(draft.id);
        const lastEv = latestEventByDraft.get(draft.id);
        const approvedAfterEvent =
          draft.approvedAt && lastEv ? draft.approvedAt.getTime() > lastEv.createdAt.getTime() : false;
        const sentAfterEvent =
          latestSend && lastEv ? latestSend.createdAt.getTime() > lastEv.createdAt.getTime() : false;
        const handoffPending = Boolean(
          latestSend &&
            (latestSend.deliveryState === 'UNCONFIRMED' ||
              (latestSend.status === 'FAILED' && latestSend.deliveryState === null)),
        );
        const retryableBase =
          batch.status === 'QUEUED' &&
          !batch.legacyHandoffUnconfirmed &&
          !draft.contactReplyStopId &&
          Boolean(draft.followupTouch) &&
          !hasUnconfirmedOrSentByDraft.has(draft.id);
        const latestIsNotSentFail = Boolean(
          latestSend?.id && latestSend.status === 'FAILED' && latestSend.deliveryState === 'NOT_SENT',
        );
        const hasApprovedRetry = Boolean(
          latestSend?.id && activeRetryApprovalBySend.has(latestSend.id),
        );

        let displayStatus = draft.status;
        let statusReasonCode: string | null = null;
        let statusReasonDetail: string | null = null;
        let statusReasonMeta: DraftReasonMeta | null = null;
        let canForceSendWindow = false;
        let canRetrySend = false;

        if (handoffPending) {
          // 优先识别未决回执（含准发占位后进程中断导致草稿仍为 APPROVED、或旧台账 deliveryState=null）。
          displayStatus = 'FAILED';
          statusReasonCode = 'OUTREACH_HANDOFF_UNCONFIRMED';
          if (typeof latestSend?.smtpStatusCode === 'number') {
            statusReasonMeta = { smtpStatusCode: latestSend.smtpStatusCode };
          }
        } else if (
          draft.status === 'APPROVED' &&
          latestIsNotSentFail &&
          !hasApprovedRetry
        ) {
          // 重试审批已过期但草稿停留在 APPROVED：显式回显失败与审批过期，允许再次走重批重发。
          displayStatus = 'FAILED';
          statusReasonCode = 'OUTREACH_APPROVAL_EXPIRED';
          canRetrySend = retryableBase;
        } else if (
          draft.status === 'APPROVED' &&
          lastEv?.type === 'DRAFT_DEFERRED' &&
          !approvedAfterEvent &&
          !sentAfterEvent
        ) {
          const materialsStale = lastEv.code === 'CONTENT_EVIDENCE_STALE';
          displayStatus = materialsStale ? 'FAILED' : 'DEFERRED';
          statusReasonCode = lastEv.code;
          statusReasonDetail = lastEv.reason;
          statusReasonMeta = lastEv.meta;
          canForceSendWindow =
            batch.status === 'QUEUED' && lastEv.code === 'OUTREACH_WINDOW_CLOSED';
          canRetrySend =
            batch.status === 'QUEUED' &&
            !canForceSendWindow && !materialsStale &&
            lastEv.code !== 'OUTREACH_SANCTIONS_HOLD';
        } else if (draft.status === 'FAILED') {
          statusReasonCode = sanitizeCode(latestSend?.error, 'OUTREACH_SEND_FAILED');
          if (typeof latestSend?.smtpStatusCode === 'number') {
            statusReasonMeta = { smtpStatusCode: latestSend.smtpStatusCode };
          }
          canRetrySend = retryableBase && latestIsNotSentFail && latestSend?.error !== 'CONTENT_EVIDENCE_STALE';
        } else if (draft.status === 'SKIPPED') {
          statusReasonCode = lastEv?.type === 'DRAFT_SKIPPED' ? lastEv.code : null;
          statusReasonDetail = lastEv?.type === 'DRAFT_SKIPPED' ? lastEv.reason : null;
        } else if (draft.status === 'REJECTED') {
          statusReasonDetail = draft.rejectionReason ?? null;
        } else if (draft.status === 'APPROVED' && latestIsNotSentFail && hasApprovedRetry) {
          // 已获重发审批回到 APPROVED 的草稿仍允许直接执行单封发送。
          canRetrySend = batch.status === 'QUEUED';
        }

        return {
          ...draft,
          displayStatus,
          statusReasonCode,
          statusReasonDetail,
          statusReasonMeta,
          needsHandoffReview: handoffPending,
          canForceSendWindow,
          canRetrySend,
          latestSendId: latestSend?.id ?? null,
          latestDeliveryState: handoffPending ? 'UNCONFIRMED' : (latestSend?.deliveryState ?? null),
          hasApprovedRetry,
          sentAt: latestSend?.status === 'SENT' ? latestSend.sentAt : null,
        };
      }),
    };
  }

  attachDraftAttachments<
    T extends {
      drafts: Array<{ id: string }>;
      events: Array<{ type: string; detail: unknown }>;
    },
  >(batch: T): Omit<T, 'drafts'> & { drafts: Array<T['drafts'][number] & { attachments: T1AttachmentRef[] }> } {
    const byDraft = new Map<string, T1AttachmentRef[]>();
    for (const ev of batch.events ?? []) {
      if (ev.type !== 'DRAFT_ATTACHMENTS_SET' || !ev.detail || typeof ev.detail !== 'object') {
        continue;
      }
      const detail = ev.detail as Record<string, unknown>;
      const draftId = typeof detail.draftId === 'string' ? detail.draftId : '';
      if (!draftId) continue;
      // A malformed latest event must never resurrect a previous selection in previews.
      const attachments = Array.isArray(detail.attachments) ? detail.attachments : [];
      byDraft.set(draftId, attachments.filter((file): file is T1AttachmentRef =>
        !!file && typeof file === 'object' && typeof file.documentId === 'string' && typeof file.filename === 'string'));
    }
    return {
      ...batch,
      drafts: batch.drafts.map((draft) => ({
        ...draft,
        attachments: byDraft.get(draft.id) ?? [],
      })),
    };
  }

  validateAttachmentsOrThrow(attachments: readonly { documentId: string }[] | undefined) {
    if (attachments === undefined) return undefined;
    if (!Array.isArray(attachments) || attachments.length > 3 ||
        attachments.some(file => typeof file?.documentId !== 'string' || !UUID_RE.test(file.documentId))) {
      invalid('VALIDATION_ERROR', '请重新选择最多三份参考资料');
    }
    const documentIds = [...new Set(attachments.map(file => file.documentId.toLowerCase()))];
    return documentIds.map(documentId => ({ documentId }));
  }

  async selectFollowup(
    tenant: OutreachTenant,
    input: OutreachDraftInput,
    contactRef: string,
    email: string,
    draftId?: string,
    attachments = this.validateAttachmentsOrThrow(input.attachments),
  ) {
    if (input.origin !== 'delivery' || !input.source || !input.deliveryId || !input.engagementId) {
      conflict('FOLLOWUP_SOURCE_REQUIRED', '请从已采纳的买家线索选择交付和收件人');
    }
    if (!this.followup) conflict('FOLLOWUP_DELIVERY_NOT_VERIFIED', '当前无法核验跟进交付');
    const selection = await this.followup.select(tenant, { ...input, attachments }, contactRef, email);
    const review = input.evidenceDraftId ? undefined :
      await this.followup.reviewEmail(tenant, selection, input.body.trim(),
        draftId ? await this.evidence.previousEmailClaims(tenant.workspaceId, draftId) : []);
    const referenceProof = input.evidenceDraftId
      ? await this.evidence.verifyEmailReference(tenant, input.body, input.evidenceDraftId, selection.source.sellerCompanyId)
      : undefined;
    return { ...selection, review, referenceProof };
  }

  /** S-18：可选来源核验。未关联线索草稿返回 null（允许保存草稿，提交/发送前仍强检来源）。 */
  async selectOptionalFollowup(
    tenant: OutreachTenant,
    input: OutreachDraftInput,
    contactRef: string,
    email: string,
    draftId?: string,
    attachments = this.validateAttachmentsOrThrow(input.attachments),
  ) {
    if (!isBoundDraftInput(input)) {
      if (attachments?.length) conflict('FOLLOWUP_SOURCE_REQUIRED', '请选择卖家交付来源后再选取参考资料');
      return null;
    }
    return this.selectFollowup(tenant, input, contactRef, email, draftId, attachments);
  }

  /** S-160：成员仅能修改/删除/提交自己的私有草稿；管理员可操作工作空间草稿及已提审草稿。 */
  assertDraftWritable(
    tenant: OutreachTenant,
    draft: { visibility?: string | null; createdBy?: string | null },
  ): void {
    if (tenant.role === 'admin') {
      if (draft.visibility !== 'workspace' && !(draft.visibility === 'private' && draft.createdBy === tenant.userId)) {
        throw new ForbiddenException({
          error: { code: 'OUTREACH_DRAFT_PRIVATE', message: '该草稿为成员未提交的私有草稿，仅作者可编辑' },
        });
      }
      return;
    }
    if (draft.visibility !== 'private' || draft.createdBy !== tenant.userId) {
      throw new ForbiddenException({
        error: { code: 'OUTREACH_DRAFT_PRIVATE', message: '普通成员只能编辑或删除自己创建的私有草稿' },
      });
    }
  }

  async addDraft(tenant: OutreachTenant, batchId: string, input: OutreachDraftInput) {
    requireOutreachUser(tenant);
    const normalized = normalizeDraft(input);
    if (!UUID_RE.test(batchId)) notFound();
    const selection = await this.selectOptionalFollowup(
      tenant,
      input,
      normalized.contactRef,
      normalized.recipientEmail,
    );
    const attachments = selection?.attachments ?? [];
    const visibility = tenant.role === 'member' ? 'private' : 'workspace';
    try {
      const draft = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
        await lockFollowupProjection(tx, tenant.workspaceId);
        await lockOutreachBatch(tx, tenant.workspaceId, batchId);
        const batch = await this.requireDraftableBatchTx(tx, tenant, batchId);
        if (tenant.role === 'member' && batch.createdBy !== tenant.userId) {
          throw new ForbiddenException({
            error: { code: 'OUTREACH_DRAFT_PRIVATE', message: '普通成员不能向他人批次追加草稿，请使用单封私有草稿入口' },
          });
        }
        // 角色变动会改变新稿的可见性，批次锁内禁止把两种范围混在一起。
        const incompatible = await tx.outreachDraft.findFirst({
          where: { workspaceId: tenant.workspaceId, batchId, visibility: { not: visibility } },
          select: { id: true },
        });
        if (incompatible) {
          conflict('OUTREACH_DRAFT_PRIVATE', '该批次的草稿可见范围与当前角色不一致，请新建批次');
        }
        await lockOutreachContact(tx, tenant.workspaceId, normalized.contactRef);
        const existing = await tx.outreachDraft.count({ where: { workspaceId: tenant.workspaceId, batchId } });
        if (existing >= this.maxRecipients) {
          conflict(
            'OUTREACH_BATCH_SIZE_EXCEEDED',
            `单批收件人上限 ${this.maxRecipients}，请拆分为多个批次`,
          );
        }
        const created = await tx.outreachDraft.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId,
            ...normalized,
            createdBy: tenant.userId,
            visibility,
            recipientEmail: this.encryptDraftEmail(tenant.workspaceId, normalized.recipientEmail),
          },
        });
        if (selection) {
          await this.followup!.bindDraft(tx, tenant.workspaceId, created.id, selection);
        }
        await tx.outreachBatchEvent.create({ data: {
          workspaceId: tenant.workspaceId, batchId, actor: tenant.userId, type: 'DRAFT_ADDED',
          detail: selection
            ? { draftId: created.id, contactRef: normalized.contactRef,
                deliveryId: selection.deliveryId, engagementId: selection.engagementId, source: selection.source }
            : { draftId: created.id, contactRef: normalized.contactRef, unbound: true },
        } });
        if (attachments.length) {
          await tx.outreachBatchEvent.create({ data: {
            workspaceId: tenant.workspaceId, batchId, actor: tenant.userId, type: 'DRAFT_ATTACHMENTS_SET',
            detail: { draftId: created.id, attachments: attachments as Prisma.InputJsonValue },
          } });
        }
        const clear = this.decryptDraft(tenant.workspaceId, created);
        if (selection) {
          await this.evidence.bind(tenant, emailAction(clear, attachments), input.evidenceDraftId, selection.source, tx, selection.legacyOfferingIds, selection.review, selection.referenceProof);
        }
        return clear;
      });
      return input.attachments !== undefined
        ? { ...draft, attachments }
        : draft;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        conflict('OUTREACH_DRAFT_DUPLICATE_CONTACT', '同一批次内该联系人已有提交或已发送草稿');
      }
      throw error;
    }
  }

  async updateDraft(
    tenant: OutreachTenant,
    batchId: string,
    draftId: string,
    input: OutreachDraftInput,
  ) {
    requireOutreachUser(tenant);
    if (!UUID_RE.test(batchId)) notFound();
    const existingRow = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachDraft.findFirst({
        where: { id: draftId, batchId, workspaceId: tenant.workspaceId, ...visibleDraft(tenant) },
        select: {
          id: true, contactRef: true, visibility: true, createdBy: true, status: true,
          ...(tenant.role === 'member' && !tenant.senderActor && input.contactPointId
            ? { recipientEmail: true, followupTouch: { select: { contactPointId: true } } } : {}),
        },
      }),
    );
    if (!existingRow) {
      throw new NotFoundException({
        error: { code: 'OUTREACH_DRAFT_NOT_FOUND', message: '触达草稿不存在' },
      });
    }
    this.assertDraftWritable(tenant, existingRow);
    if (existingRow.status !== 'DRAFT') {
      conflict('OUTREACH_BATCH_NOT_DRAFT', '只有草稿状态的邮件可以编辑');
    }
    const normalized = normalizeDraft(input, existingRow.contactRef);
    if (normalized.contactPointId && existingRow.followupTouch?.contactPointId === normalized.contactPointId &&
        this.decryptDraftEmail(tenant.workspaceId, existingRow.recipientEmail) !== normalized.recipientEmail) {
      conflict('FOLLOWUP_DELIVERY_NOT_VERIFIED', '原联系点地址已变化，请重新核实收件人');
    }
    const previousAttachments = input.attachments === undefined
      ? await this.prisma.withWorkspace(tenant.workspaceId, tx => emailAttachments(tx, tenant.workspaceId, batchId, draftId))
      : undefined;
    // An omitted selection on edit must still be current. An explicit selection
    // can replace legacy references and captures authoritative versions again.
    const previous = previousAttachments === undefined ? undefined : documentManifests(previousAttachments);
    const selection = await this.selectOptionalFollowup(
      tenant, input, normalized.contactRef, normalized.recipientEmail, draftId, previous,
    );
    const attachments = selection?.attachments ?? [];
    if (previous && digest(previous) !== digest(attachments)) staleEvidence();
    const updated = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await lockFollowupProjection(tx, tenant.workspaceId);
      await lockOutreachBatch(tx, tenant.workspaceId, batchId);
      const batch = await this.requireDraftableBatchTx(tx, tenant, batchId);
      await lockOutreachContact(tx, tenant.workspaceId, normalized.contactRef);
      const draft = await tx.outreachDraft.findFirst({
        where: { id: draftId, batchId, workspaceId: tenant.workspaceId, ...visibleDraft(tenant) },
      });
      if (!draft) {
        throw new NotFoundException({
          error: { code: 'OUTREACH_DRAFT_NOT_FOUND', message: '触达草稿不存在' },
        });
      }
      this.assertDraftWritable(tenant, draft);
      if (draft.status !== 'DRAFT') {
        conflict('OUTREACH_BATCH_NOT_DRAFT', '只有草稿状态的邮件可以编辑');
      }
      if (previousAttachments !== undefined &&
          digest(await emailAttachments(tx, tenant.workspaceId, batchId, draftId)) !== digest(previousAttachments)) staleEvidence();
      const data = { ...normalized };
      const existingEmail = this.decryptDraftEmail(tenant.workspaceId, draft.recipientEmail);
      const touch = await tx.followupTouch.findUnique({
        where: { workspaceId_draftId: { workspaceId: tenant.workspaceId, draftId } },
      });
      // An existing personal point cannot silently acquire a different address on edit.
      if (!tenant.senderActor && tenant.role === 'member' && touch?.contactPointId &&
          touch.contactPointId === selection?.contactPointId && existingEmail !== normalized.recipientEmail) {
        conflict('FOLLOWUP_DELIVERY_NOT_VERIFIED', '原联系点地址已变化，请重新核实收件人');
      }
      const recipientOrDeliveryChanged =
        normalized.recipientEmail !== existingEmail ||
        normalized.contactRef.toLowerCase() !== draft.contactRef ||
        data.contactPointId !== draft.contactPointId ||
        Boolean(touch && (!selection ||
          selection.deliveryId !== touch.deliveryId ||
          selection.contactId !== touch.contactId ||
          selection.contactPointId !== touch.contactPointId ||
          Boolean(selection.companyChannelRef) !== Boolean(touch.companyChannelRef)));

      if (touch && !selection) {
        conflict('FOLLOWUP_SOURCE_REQUIRED', '已关联交付的草稿不能清空来源，请提供有效交付来源或新建未关联草稿');
      }
      if (touch && recipientOrDeliveryChanged) {
        // S-20：未提交且零尝试（0 审批、0 发送、0 会话）的草稿允许更换收件人/交付并重查；历史草稿仍冻结。
        const [approvalCount, sendCount, threadCount] = await Promise.all([
          tx.outreachBatchApproval.count({ where: { workspaceId: tenant.workspaceId, batchId } }),
          tx.outreachSend.count({ where: { workspaceId: tenant.workspaceId, draftId } }),
          tx.followupThread.count({ where: { workspaceId: tenant.workspaceId, touchId: touch.id } }),
        ]);
        const canRebindRecipient =
          draft.status === 'DRAFT' &&
          batch.submittedAt === null &&
          approvalCount === 0 &&
          sendCount === 0 &&
          threadCount === 0;
        if (!canRebindRecipient) {
          conflict('FOLLOWUP_DRAFT_RECIPIENT_CHANGED', '该草稿已有提交、审批或发送尝试记录，不能更换收件人或交付，请新建草稿');
        }
        await this.followup!.rebindDraft(tx, tenant.workspaceId, draftId, selection!);
      } else if (!touch && selection) {
        const attempted = await tx.outreachSend.findFirst({
          where: { workspaceId: tenant.workspaceId, draftId }, select: { id: true },
        });
        if (attempted) conflict('FOLLOWUP_DRAFT_ALREADY_ATTEMPTED', '不能为已登记发送尝试的草稿补挂交付');
        await this.followup!.bindDraft(tx, tenant.workspaceId, draftId, selection);
      } else if (touch && selection) {
        await this.followup!.recheckDraft(tx, tenant.workspaceId, selection);
      }
      await tx.outreachBatchEvent.create({ data: {
        workspaceId: tenant.workspaceId, batchId, actor: tenant.userId, type: 'DRAFT_EDITED',
        detail: selection
          ? { draftId, contactRef: normalized.contactRef,
              deliveryId: selection.deliveryId, engagementId: selection.engagementId, source: selection.source,
              ...(recipientOrDeliveryChanged ? { recipientChanged: true } : {}) }
          : { draftId, contactRef: normalized.contactRef, unbound: true },
      } });
      data.recipientEmail = this.encryptDraftEmail(tenant.workspaceId, normalized.recipientEmail);
      const [saved] = await tx.outreachDraft.updateManyAndReturn({
        where: {
          id: draftId, batchId, workspaceId: tenant.workspaceId, status: 'DRAFT',
          visibility: draft.visibility, createdBy: draft.createdBy,
        },
        data: {
          ...data,
          ...(draft.contactRef.toLowerCase() === normalized.contactRef.toLowerCase() &&
            existingEmail === normalized.recipientEmail
            ? {}
            : { contactReplyStopId: null }),
        },
      });
      if (!saved) conflict('OUTREACH_BATCH_NOT_DRAFT', '草稿状态已变化，请刷新后重试');
      if (input.attachments !== undefined || attachments.length) {
        const last = await latestEmailAttachmentEvent(tx, tenant.workspaceId, batchId, draftId);
        const createdAt = last ? new Date(Math.max(Date.now(), last.createdAt.getTime() + 1)) : new Date();
        await tx.outreachBatchEvent.create({ data: {
          workspaceId: tenant.workspaceId, batchId, actor: tenant.userId, type: 'DRAFT_ATTACHMENTS_SET', createdAt,
          detail: { draftId: saved.id, attachments: attachments as Prisma.InputJsonValue },
        } });
      }
      const clear = this.decryptDraft(tenant.workspaceId, saved);
      if (selection) {
        await this.evidence.bind(tenant, emailAction(clear, attachments), input.evidenceDraftId, selection.source, tx, selection.legacyOfferingIds, selection.review, selection.referenceProof);
      }
      return clear;
    });
    return input.attachments !== undefined || attachments.length
      ? { ...updated, attachments }
      : updated;
  }

  /** 调用方已持批次锁并校验父状态。两个删除入口都必须在写入时核对草稿状态及写权。 */
  async deleteDraftInTx(
    tx: Prisma.TransactionClient,
    tenant: OutreachTenant,
    batchId: string,
    draftId: string,
    entry: 'email' | 'batch',
  ) {
    const where = { id: draftId, batchId, workspaceId: tenant.workspaceId };
    const draft = await tx.outreachDraft.findFirst({
      where,
      select: { visibility: true, createdBy: true },
    });
    if (!draft) {
      throw new NotFoundException({
        error: { code: 'OUTREACH_DRAFT_NOT_FOUND', message: '触达草稿不存在' },
      });
    }
    this.assertDraftWritable(tenant, draft);
    const deleted = await tx.outreachDraft.deleteMany({
      where: { ...where, status: 'DRAFT', visibility: draft.visibility, createdBy: draft.createdBy },
    });
    if (deleted.count === 0) conflict('OUTREACH_BATCH_NOT_DRAFT', '只有草稿状态的邮件可以删除');

    const { workspaceId, userId } = tenant;
    const created = await tx.outreachBatchEvent.findFirst({
      where: { workspaceId, batchId, type: 'BATCH_CREATED' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { detail: true },
    });
    const mode = (created?.detail as { mode?: unknown } | null)?.mode;
    // 两个删除入口共享清理逻辑。保留人工批次及任何已发生审批、发送或归档的历史。
    const automatic = mode === 'single_email' || mode === 'detached_single_email' || mode === 'private_remainder';
    if (automatic && (entry === 'email' || draft.visibility === 'private')) {
      const cleaned = await tx.outreachBatch.deleteMany({
        where: {
          id: batchId, workspaceId, status: 'DRAFT',
          drafts: { none: {} }, approvals: { none: {} }, sends: { none: {} }, auditPackages: { none: {} },
        },
      });
      if (cleaned.count === 1) return true;
      // 单封容器名称源于首稿的主题和公司。删掉首稿时，兄弟版本日后提审不可携带该名称。
      if (draft.visibility === 'private' && mode !== 'private_remainder') {
        const original = mode === 'single_email' ? await tx.outreachBatchEvent.findFirst({
          where: { workspaceId, batchId, type: 'DRAFT_ADDED' },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { detail: true },
        }) : created;
        const originalId = (original?.detail as { draftId?: unknown } | null)?.draftId;
        if (!originalId || originalId === draftId) {
          await tx.outreachBatch.update({ where: { id: batchId, workspaceId }, data: { name: '草稿邮件' } });
        }
      }
    }
    await tx.outreachBatchEvent.create({
      data: { workspaceId, batchId, actor: userId, type: 'DRAFT_REMOVED', detail: { draftId } },
    });
    return false;
  }

  async removeDraft(tenant: OutreachTenant, batchId: string, draftId: string) {
    requireOutreachUser(tenant);
    await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      if (this.followup) await lockFollowupProjection(tx, tenant.workspaceId);
      await lockOutreachBatch(tx, tenant.workspaceId, batchId);
      await this.requireDraftableBatchTx(tx, tenant, batchId);
      await this.deleteDraftInTx(tx, tenant, batchId, draftId, 'batch');
    });
    return { removed: true };
  }

  // 调用方已锁住批次。未选版本也可能被拒绝，先只读权限字段核对整个草稿池。
  private async assertDraftPoolWritable(tx: Prisma.TransactionClient, tenant: OutreachTenant, batchId: string) {
    const pool = await tx.outreachDraft.findMany({
      where: { workspaceId: tenant.workspaceId, batchId, status: 'DRAFT', ...visibleDraft(tenant) },
      select: { visibility: true, createdBy: true },
    });
    for (const draft of pool) this.assertDraftWritable(tenant, draft);
  }

  // 保留原审批批次 ID（立即发送也使用它）。私稿及其来源、附件历史一起迁移。
  private async separatePrivateDrafts(
    tx: Prisma.TransactionClient,
    tenant: OutreachTenant,
    batch: Pick<import('@prisma/client').OutreachBatch, 'id' | 'campaignId' | 'experimentId' | 'mailboxId' | 'name'>,
    ids: string[],
  ) {
    if (!ids.length) return;
    const { workspaceId, userId } = tenant;
    const { id: batchId, campaignId, experimentId, mailboxId, name } = batch;
    // 单封容器名含首稿主题和公司名，幂等创建事件也要跟随原稿。
    const created = await tx.outreachBatchEvent.findFirst({
      where: { workspaceId, batchId, type: 'BATCH_CREATED' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const origin = created?.detail as { mode?: string; draftId?: string } | null;
    const firstAdded = origin?.mode === 'single_email'
      ? await tx.outreachBatchEvent.findFirst({
          where: { workspaceId, batchId, type: 'DRAFT_ADDED' },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      : null;
    const originalId = origin?.draftId ?? (firstAdded?.detail as { draftId?: string } | null)?.draftId;
    const keepOrigin = (origin?.mode === 'single_email' || origin?.mode === 'detached_single_email') &&
      (!originalId || ids.includes(originalId));
    const remainderName = keepOrigin ? name : '未选草稿';
    const remaining = await tx.outreachBatch.create({
      data: { workspaceId, campaignId, experimentId, mailboxId, name: remainderName, createdBy: userId },
    });
    const moved = await tx.outreachDraft.updateMany({
      where: { workspaceId, batchId, id: { in: ids }, visibility: 'private', createdBy: userId, status: 'DRAFT' },
      data: { batchId: remaining.id },
    });
    if (moved.count !== ids.length) conflict('OUTREACH_BATCH_NOT_DRAFT', '草稿状态已变化，请刷新后重试');
    await tx.outreachBatchEvent.updateMany({
      where: { workspaceId, batchId, OR: ids.map(equals => ({ detail: { path: ['draftId'], equals } })) },
      data: { batchId: remaining.id },
    });
    if (created && keepOrigin) {
      await tx.outreachBatchEvent.update({ where: { id: created.id }, data: { batchId: remaining.id } });
      await tx.outreachBatch.update({ where: { id: batchId }, data: { name: '已选邮件' } });
      await tx.outreachBatchEvent.create({
        data: { workspaceId, batchId, actor: userId, type: 'BATCH_CREATED', detail: { name: '已选邮件' } },
      });
    } else {
      await tx.outreachBatchEvent.create({
        data: { workspaceId, batchId: remaining.id, actor: userId, type: 'BATCH_CREATED', detail: { name: remainderName, mode: 'private_remainder' } },
      });
    }
  }

  async submitBatch(
    tenant: OutreachTenant,
    batchId: string,
    options: { draftIds?: readonly string[] } = {},
  ) {
    requireOutreachUser(tenant);
    if (!UUID_RE.test(batchId)) notFound();
    const requestedDraftIds = options.draftIds?.length
      ? [...new Set(options.draftIds.map((id) => id.trim()).filter(Boolean))]
      : null;
    const { result, contentHash } = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await lockOutreachBatch(tx, tenant.workspaceId, batchId);
      await this.assertDraftPoolWritable(tx, tenant, batchId);
      const batch = await tx.outreachBatch.findFirst({
        where: { workspaceId: tenant.workspaceId, id: batchId, ...visibleBatch(tenant) },
        include: { drafts: { ...approvalDrafts, where: { status: 'DRAFT' } } },
      });
      if (!batch) notFound();
      if (batch.status !== 'DRAFT') {
        conflict('OUTREACH_BATCH_NOT_DRAFT', '只有草稿状态的批次可以提交审批');
      }
      const draftPool = batch.drafts;
      for (const draft of draftPool) this.assertDraftWritable(tenant, draft);
      if (draftPool.length === 0) {
        conflict('OUTREACH_BATCH_EMPTY', '批次内没有可提交的草稿');
      }
      let selectedDrafts = draftPool;
      if (requestedDraftIds) {
        const byId = new Map(draftPool.map((d) => [d.id, d]));
        selectedDrafts = requestedDraftIds.map((id) => {
          const found = byId.get(id);
          if (!found) conflict('OUTREACH_DRAFT_NOT_FOUND', '所选提交版本不属于该草稿批次或不可提交');
          return found;
        });
      }
      // S-21：同一批次可暂存多版草稿，但单次提交对每个联系人只能选定 1 个版本。
      const seenContacts = new Set<string>();
      for (const draft of selectedDrafts) {
        const ref = draft.contactRef.toLowerCase();
        if (seenContacts.has(ref)) {
          conflict('OUTREACH_DRAFT_DUPLICATE_CONTACT', '同一联系人在单次提交中只能选定一个草稿版本，请通过 draftIds 指定保留版本');
        }
        seenContacts.add(ref);
      }
      requireBoundDrafts(selectedDrafts);
      if (selectedDrafts.length > this.maxRecipients) {
        conflict(
          'OUTREACH_BATCH_SIZE_EXCEEDED',
          `批次收件人 ${selectedDrafts.length} 超过单批上限 ${this.maxRecipients}`,
        );
      }
      if (tenant.role === 'member') {
        requireDraftSession(tenant);
        if (!this.config.FOLLOWUP_MESSAGE_LINKS_ENABLED ||
            !employeeRouteEnabled(this.config, tenant.workspaceId, 'legacy.assigned-draft')) {
          conflict('FOLLOWUP_DELIVERY_NOT_VERIFIED', '当前无法核验跟进交付');
        }
        // Only the selected private drafts are promoted to workspace visibility.
        // Revalidate their actual touches in this transaction, with no network calls under the batch lock.
        const touches = await tx.followupTouch.findMany({
          where: { workspaceId: tenant.workspaceId, draftId: { in: selectedDrafts.map(d => d.id) } },
          select: { id: true, draftId: true, engagementId: true,
            delivery: { select: { leadId: true, qualifiedLeadId: true, engagementId: true } } },
        });
        const byDraft = new Map(touches.map(touch => [touch.draftId, touch]));
        for (const draft of selectedDrafts) {
          const touch = byDraft.get(draft.id);
          if (!touch || touch.id !== draft.followupTouch?.id || touch.engagementId !== touch.delivery.engagementId) {
            conflict('FOLLOWUP_DELIVERY_NOT_VERIFIED', '请重新核实草稿交付来源');
          }
          await assertLegacyDelivery(tx, tenant, touch.delivery.leadId, touch.delivery.qualifiedLeadId, touch.engagementId);
        }
      }
      const selectedIdSet = new Set(selectedDrafts.map((d) => d.id));
      await this.separatePrivateDrafts(tx, tenant, batch, draftPool
        .filter(d => d.visibility === 'private' && !selectedIdSet.has(d.id)).map(d => d.id));
      const selectedContactRefs = new Set(selectedDrafts.map((d) => d.contactRef.toLowerCase()));
      // S-21：仅拒绝「与已选版本同一联系人」的其余草稿版本，绝不波及其他联系人的草稿。
      const unselectedIds = draftPool
        .filter((d) => d.visibility === 'workspace' && !selectedIdSet.has(d.id) && selectedContactRefs.has(d.contactRef.toLowerCase()))
        .map((d) => d.id);
      const decryptedDrafts = selectedDrafts.map((d) => this.decryptDraft(tenant.workspaceId, d));
      const nextHash = hashOutreachDrafts(decryptedDrafts);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + this.approvalTtlMs);
      const approval = await tx.outreachBatchApproval.create({
        data: {
          workspaceId: tenant.workspaceId,
          batchId,
          contentHash: nextHash,
          requestedBy: tenant.userId,
          expiresAt,
        },
      });
      if (unselectedIds.length > 0) {
        await tx.outreachDraft.updateMany({
          where: { batchId, id: { in: unselectedIds }, status: 'DRAFT' },
          data: { status: 'REJECTED', rejectionReason: 'alternate_version_not_selected' },
        });
      }
      await tx.outreachDraft.updateMany({
        where: { batchId, id: { in: [...selectedIdSet] }, status: 'DRAFT' },
        data: { status: 'PENDING_APPROVAL', contentHash: nextHash, visibility: 'workspace' },
      });
      await tx.outreachBatch.update({
        where: { id: batchId },
        data: {
          status: 'PENDING_APPROVAL',
          ...(mailboxOwnershipEnabled(this.config) ? await bindMailbox(tx, tenant, batch.mailboxId, now) : {}),
          contentHash: nextHash,
          submittedAt: now,
          decidedAt: null,
          queuedAt: null,
        },
      });
      await tx.outreachBatchEvent.create({
        data: {
          workspaceId: tenant.workspaceId,
          batchId,
          type: 'BATCH_SUBMITTED',
          actor: tenant.userId,
          detail: {
            approvalId: approval.id,
            contentHash: nextHash,
            expiresAt: expiresAt.toISOString(),
            ...(unselectedIds.length > 0 ? { unselectedAlternateCount: unselectedIds.length } : {}),
          },
        },
      });
      return { result: approval, contentHash: nextHash };
    });
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'outreach.batch.submitted',
      target: batchId,
      detail: { approvalId: result.id, contentHash },
    });
    return result;
  }

  async submitRetryApproval(tenant: OutreachTenant, batchId: string, sendId: string) {
    requireOutreachUser(tenant);
    if (tenant.role !== 'admin') throw new ForbiddenException();
    if (!UUID_RE.test(batchId) || !UUID_RE.test(sendId)) notFound();

    return this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await lockOutreachBatch(tx, tenant.workspaceId, batchId);
      await lockOutreachReplyStop(tx, tenant.workspaceId);
      const { send, contentHash } = await this.requireRetryableSend(tx, tenant, batchId, sendId);
      const where = { workspaceId: tenant.workspaceId, batchId, retryOfSendId: send.id };
      const now = new Date();
      const existing = await tx.outreachBatchApproval.findFirst({
        where: { ...where, state: { in: ['PENDING', 'APPROVED'] } },
        orderBy: { createdAt: 'desc' },
      });
      if (existing && existing.expiresAt > now) {
        if (existing.state === 'APPROVED') {
          conflict('OUTREACH_RETRY_ALREADY_APPROVED', '这次未发送的记录已有新的批准');
        }
        return existing;
      }
      if (existing) {
        await tx.outreachBatchApproval.update({
          where: { id: existing.id },
          data: existing.state === 'APPROVED'
            ? { state: 'EXPIRED' }
            : { state: 'EXPIRED', decidedAt: now, decisionReason: 'expired' },
        });
      }
      const approval = await tx.outreachBatchApproval.create({
        data: {
          ...where,
          contentHash,
          requestedBy: tenant.userId,
          expiresAt: new Date(now.getTime() + this.approvalTtlMs),
        },
      });
      await tx.outreachBatchEvent.create({
        data: {
          workspaceId: tenant.workspaceId, batchId, type: 'SEND_RETRY_SUBMITTED', actor: tenant.userId,
          detail: { sendId, draftId: send.draftId, approvalId: approval.id },
        },
      });
      return approval;
    });
  }

  private async requireRetryableSend(
    tx: Prisma.TransactionClient,
    tenant: OutreachTenant,
    batchId: string,
    sendId: string,
  ) {
    const { workspaceId } = tenant;
    const batch = await tx.outreachBatch.findFirst({ where: { workspaceId, id: batchId, ...visibleBatch(tenant) } });
    if (!batch) notFound();
    const send = await tx.outreachSend.findFirst({ where: { id: sendId, workspaceId, batchId } });
    if (!send) {
      throw new NotFoundException({
        error: { code: 'OUTREACH_SEND_NOT_FOUND', message: '发信记录不存在' },
      });
    }
    if (mailboxOwnershipEnabled(this.config)) {
      const original = await requireBoundMailbox(tx, workspaceId, readMailboxBinding(batch));
      if (original.address.toLowerCase() !== send.mailboxAddress.trim().toLowerCase()) throw mailboxChanged();
    }
    if (send.error === 'CONTENT_EVIDENCE_STALE') staleEvidence();
    if (send.deliveryState !== 'NOT_SENT' || !send.approvalId || batch.legacyHandoffUnconfirmed) {
      conflict('OUTREACH_SEND_RETRY_NOT_CONFIRMED', '只有明确未发送的记录可以申请重新审批');
    }
    // 调用方已持有 reply-stop 锁。受限地址不能借重试审批重新获得外发。
    const draft = await tx.outreachDraft.findFirst({
      where: { id: send.draftId, workspaceId, batchId, visibility: 'workspace', followupTouch: { isNot: null } },
      include: approvalDrafts.include,
    });
    if (!draft) notFound();
    const recipient = this.crypto
      ? this.crypto.decryptField(workspaceId, send.recipientEmail, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL)
      : send.recipientEmail;
    if (await localEmailSuppression(tx, workspaceId, this.crypto, recipient,
      { contactRef: draft.contactRef }) !== 'NO_LOCAL_MATCH' ||
      (await heldReviewDrafts(tx, workspaceId, [{ id: send.draftId, recipientEmail: recipient, companyName: draft?.companyName }], this.crypto)).size) {
      conflict(RECIPIENT_REVIEW_HOLD, '该收件人有待核或已确认的拒联，不能重新审批');
    }
    const previousApproval = await tx.outreachBatchApproval.findFirst({
      where: { id: send.approvalId, workspaceId, batchId, state: 'APPROVED' },
    });
    const latest = await tx.outreachSend.findFirst({
      where: { workspaceId, batchId, draftId: send.draftId },
      orderBy: { attempt: 'desc' },
    });
    const needsReview = await tx.outreachSend.findFirst({
      where: {
        workspaceId, batchId, draftId: send.draftId,
        OR: [
          { status: 'SENT' },
          { deliveryState: 'UNCONFIRMED' },
          { status: 'FAILED', deliveryState: null },
        ],
      },
      select: { id: true },
    });
    if (needsReview || batch.status !== 'QUEUED' || !batch.contentHash || previousApproval?.contentHash !== batch.contentHash ||
      latest?.id !== send.id || !draft || (draft.status !== 'FAILED' && draft.status !== 'APPROVED') ||
      draft.contactReplyStopId || draft.contentHash !== batch.contentHash) {
      conflict('OUTREACH_SEND_RETRY_STALE', '批次、草稿或历次发送记录已变化，无法为这次尝试重新审批');
    }
    return { send, draft, contentHash: batch.contentHash };
  }

  async decideApproval(
    tenant: OutreachTenant,
    batchId: string,
    approvalId: string,
    input: { decision: unknown; reason?: unknown; approvedDraftIds?: readonly string[] },
  ) {
    requireOutreachUser(tenant);
    if (!UUID_RE.test(batchId) || !UUID_RE.test(approvalId)) notFound();
    if (input.decision !== 'approve' && input.decision !== 'decline') {
      invalid('VALIDATION_ERROR', 'decision 必须是 approve 或 decline');
    }
    const reason =
      typeof input.reason === 'string' ? input.reason.trim().slice(0, 500) : null;
    await this.expireBatchIfStale(tenant, batchId);
    const run = (recheck?: RecheckApproval) => this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      if (recheck) await lockFollowupProjection(tx, tenant.workspaceId);
      await lockOutreachBatch(tx, tenant.workspaceId, batchId);
      const batch = await tx.outreachBatch.findFirst({
        where: {
          workspaceId: tenant.workspaceId,
          id: batchId,
          ...visibleBatch(tenant),
          NOT: { drafts: { some: { status: 'PENDING_APPROVAL', visibility: { not: 'workspace' } } } },
        },
      });
      if (!batch) notFound();
      const approval = await tx.outreachBatchApproval.findFirst({
        where: { id: approvalId, batchId, workspaceId: tenant.workspaceId },
      });
      if (!approval) {
        throw new NotFoundException({
          error: { code: 'OUTREACH_APPROVAL_NOT_FOUND', message: '审批不存在' },
        });
      }
      if (approval.state !== 'PENDING') {
        conflict('OUTREACH_APPROVAL_NOT_PENDING', '该审批已结束，不能重复裁决');
      }
      if (approval.retryOfSendId) await lockOutreachReplyStop(tx, tenant.workspaceId);
      const now = new Date();
      if (approval.expiresAt <= now) {
        conflict('OUTREACH_APPROVAL_EXPIRED', '审批已过期，请重新提交');
      }
      if (approval.retryOfSendId) {
        if (tenant.role !== 'admin') throw new ForbiddenException();
        if (input.approvedDraftIds !== undefined) {
          invalid('VALIDATION_ERROR', '重试审批只处理原邮件，不支持另选邮件');
        }
        const approve = input.decision === 'approve';
        if (approve) {
          const { send, draft, contentHash } = await this.requireRetryableSend(tx, tenant, batchId, approval.retryOfSendId);
          if (contentHash !== approval.contentHash) {
            conflict('OUTREACH_APPROVAL_CHANGED', '重试审批的内容已变化');
          }
          const candidates = [this.decryptDraft(tenant.workspaceId, draft)];
          if (!recheck) return { candidates };
          await recheck(tx, candidates);
          if (approval.expiresAt.getTime() <= Date.now()) conflict('OUTREACH_APPROVAL_EXPIRED', '审批已过期，请重新提交');
          const idempotencyKey = sendJobKey(batchId, send.draftId, send.attempt + 1);
          await tx.outreachSendJob.upsert({
            where: { idempotencyKey },
            create: {
              workspaceId: tenant.workspaceId,
              batchId,
              draftId: send.draftId,
              approvalId,
              idempotencyKey,
            },
            update: {
              approvalId,
              state: 'PENDING',
              attempts: 0,
              nextAttemptAt: now,
              claimToken: null,
              claimedAt: null,
              lastError: null,
            },
          });
          await tx.outreachDraft.update({
            where: { id: send.draftId, workspaceId: tenant.workspaceId, batchId },
            data: { status: 'APPROVED' },
          });
        }
        await tx.outreachBatchApproval.update({
          where: { id: approvalId },
          data: {
            state: approve ? 'APPROVED' : 'DECLINED',
            decidedBy: tenant.userId,
            decidedAt: now,
            decisionReason: reason,
          },
        });
        await tx.outreachBatchEvent.create({
          data: {
            workspaceId: tenant.workspaceId, batchId, actor: tenant.userId,
            type: approve ? 'SEND_RETRY_APPROVED' : 'SEND_RETRY_DECLINED',
            detail: { approvalId, sendId: approval.retryOfSendId, selfApproval: approval.requestedBy === tenant.userId },
          },
        });
        return { requestedBy: approval.requestedBy, retryOfSendId: approval.retryOfSendId };
      }
      if (batch.status !== 'PENDING_APPROVAL' || batch.contentHash !== approval.contentHash) {
        conflict('OUTREACH_APPROVAL_CHANGED', '该审批已不对应当前批次');
      }
      if (input.decision === 'approve') {
        const drafts = await tx.outreachDraft.findMany({
          where: { workspaceId: tenant.workspaceId, batchId, status: 'PENDING_APPROVAL', visibility: 'workspace' },
          ...approvalDrafts,
        });
        const selected = input.approvedDraftIds?.map((id) => id.toLowerCase());
        const selectedIds = selected ? new Set(selected) : null;
        const approvedDrafts = selectedIds ? drafts.filter((draft) => selectedIds.has(draft.id)) : drafts;
        if (!approvedDrafts.length || (selected && approvedDrafts.length !== selected.length)) {
          invalid('VALIDATION_ERROR', '请至少选择一封本批次的邮件，每封只可选择一次');
        }
        requireBoundDrafts(approvedDrafts);
        const decrypted = drafts.map((draft) => this.decryptDraft(tenant.workspaceId, draft));
        if (
          drafts.some((draft) => draft.status !== 'PENDING_APPROVAL' || draft.contentHash !== approval.contentHash) ||
          hashOutreachDrafts(decrypted) !== approval.contentHash
        ) {
          conflict('OUTREACH_APPROVAL_CHANGED', '邮件内容或范围已变化，请重新提交审批');
        }
        const candidates = selectedIds ? decrypted.filter(draft => selectedIds.has(draft.id)) : decrypted;
        if (!recheck) return { candidates };
        await recheck(tx, candidates);
        if (mailboxOwnershipEnabled(this.config)) {
          const original = readMailboxBinding(batch);
          if (!original || original.mailboxUserId !== approval.requestedBy ||
              original.mailboxBoundAt.getTime() !== batch.submittedAt?.getTime()) throw mailboxChanged();
          await requireBoundMailbox(tx, tenant.workspaceId, original);
        }
        if (approval.expiresAt.getTime() <= Date.now()) conflict('OUTREACH_APPROVAL_EXPIRED', '审批已过期，请重新提交');
        const contentHash = selectedIds ? hashOutreachDrafts(candidates) : approval.contentHash;
        const approvedIds = approvedDrafts.map((draft) => draft.id);
        const rejectedCount = drafts.length - approvedIds.length;
        await tx.outreachBatchApproval.update({
          where: { id: approvalId },
          data: {
            state: 'APPROVED',
            contentHash,
            decidedBy: tenant.userId,
            decidedAt: now,
            decisionReason: reason,
          },
        });
        await tx.outreachBatch.update({
          where: { id: batchId },
          data: { status: 'QUEUED', contentHash, decidedAt: now, queuedAt: now },
        });
        await tx.outreachDraft.updateMany({
          where: { batchId, id: { in: approvedIds }, status: 'PENDING_APPROVAL' },
          data: { status: 'APPROVED', contentHash, approvedBy: tenant.userId, approvedAt: now },
        });
        if (rejectedCount > 0) {
          await tx.outreachDraft.updateMany({
            where: { batchId, id: { notIn: approvedIds }, status: 'PENDING_APPROVAL' },
            data: { status: 'REJECTED', contentHash: null, rejectionReason: reason ?? 'not_selected' },
          });
        }
        await enqueueInitialSendJobs(tx, tenant.workspaceId, batchId, approvalId, approvedIds, now);
        await tx.outreachBatchEvent.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId,
            type: 'BATCH_APPROVED',
            actor: tenant.userId,
            detail: {
              approvalId, contentHash, submittedContentHash: approval.contentHash,
              approvedCount: approvedIds.length, rejectedCount,
              selfApproval: approval.requestedBy === tenant.userId,
            },
          },
        });
      } else {
        await tx.outreachBatchApproval.update({
          where: { id: approvalId },
          data: {
            state: 'DECLINED',
            decidedBy: tenant.userId,
            decidedAt: now,
            decisionReason: reason,
          },
        });
        await tx.outreachBatch.update({
          where: { id: batchId },
          data: { status: 'DECLINED', decidedAt: now },
        });
        await tx.outreachDraft.updateMany({
          where: { batchId, status: 'PENDING_APPROVAL' },
          data: { status: 'REJECTED', rejectionReason: reason ?? 'declined' },
        });
        await tx.outreachBatchEvent.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId,
            type: 'BATCH_DECLINED',
            actor: tenant.userId,
            detail: { approvalId, reason },
          },
        });
      }
      return { requestedBy: approval.requestedBy, retryOfSendId: null };
    });
    let decision = await run();
    if (decision.candidates) {
      const recheck = await verifyApprovalSources(this.followup, this.evidence, tenant, batchId, decision.candidates);
      decision = await run(recheck);
      if (decision.candidates) conflict('OUTREACH_APPROVAL_CHANGED', '审批范围已变化');
    }
    if (decision.retryOfSendId) {
      await this.audit.record({
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: input.decision === 'approve' ? 'outreach.send.retry_approved' : 'outreach.send.retry_declined',
        target: decision.retryOfSendId,
        detail: { batchId, approvalId, selfApproval: decision.requestedBy === tenant.userId },
      });
      if (input.decision === 'approve' && this.config.OUTREACH_AUTHORIZATION_AUTO_ISSUE) {
        await this.authorizationIssuer.issue(tenant, batchId).catch(async (error) => {
          await this.event(tenant, batchId, 'AUTHORIZATION_ISSUE_FAILED', {
            code: authorizationErrorCode(error),
          });
        });
      }
      return this.getBatch(tenant, batchId, 'receipt');
    }
    if (input.decision === 'approve') {
      await this.audit.record({
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'outreach.batch.approved',
        target: batchId,
        detail: { approvalId, selfApproval: decision.requestedBy === tenant.userId },
      });
      // P4-03 签发侧：默认不自动签发（OUTREACH_AUTHORIZATION_AUTO_ISSUE=false）；
      // 开启后审批即签发 v2 授权并绑定批次，失败只落事件、不回滚审批本身。
      if (this.config.OUTREACH_AUTHORIZATION_AUTO_ISSUE) {
        await this.authorizationIssuer.issue(tenant, batchId).catch(async (error) => {
          await this.event(tenant, batchId, 'AUTHORIZATION_ISSUE_FAILED', {
            code: authorizationErrorCode(error),
          });
        });
      }
    } else {
      await this.audit.record({
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'outreach.batch.declined',
        target: batchId,
        detail: { approvalId, reason },
      });
    }
    return this.getBatch(tenant, batchId, 'receipt');
  }

  /**
   * S-23：撤回尚未开始执行的批次（PENDING_APPROVAL / APPROVED / QUEUED 且 0 发送、无活跃锁、无已领取作业），
   * 同步作废既有审批、取消待发作业并吊销执行授权，退回 DRAFT 重新编辑。
   */
  async withdrawBatch(tenant: OutreachTenant, batchId: string) {
    requireOutreachUser(tenant);
    if (!UUID_RE.test(batchId)) notFound();
    await this.expireBatchIfStale(tenant, batchId);
    const now = new Date();
    const withdrawn = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await lockOutreachBatch(tx, tenant.workspaceId, batchId);
      // 与回信停发串行，避免读取草稿后、取消作业前停发依据发生变化。
      await lockOutreachReplyStop(tx, tenant.workspaceId);
      const batch = await tx.outreachBatch.findFirst({
        where: { workspaceId: tenant.workspaceId, id: batchId, ...visibleBatch(tenant) },
        include: {
          drafts: { select: { id: true, createdBy: true, status: true, contentHash: true, contactReplyStopId: true } },
          approvals: {
            where: {
              workspaceId: tenant.workspaceId, retryOfSendId: null,
              OR: [{ state: 'APPROVED' }, { state: 'DECLINED', decisionReason: 'withdrawn_for_edit' }],
            },
            orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }],
            select: { id: true, state: true, contentHash: true },
          },
        },
      });
      if (!batch) notFound();
      if (tenant.role === 'member') {
        const ownsAll = batch.createdBy === tenant.userId &&
          batch.drafts.every((d) => !d.createdBy || d.createdBy === tenant.userId);
        if (!ownsAll || batch.status !== 'PENDING_APPROVAL') {
          throw new ForbiddenException({
            error: { code: 'OUTREACH_DRAFT_PRIVATE', message: '普通成员只能撤回自己提交且尚未审批的待审草稿' },
          });
        }
      }
      if (!['PENDING_APPROVAL', 'APPROVED', 'QUEUED'].includes(batch.status)) {
        conflict('OUTREACH_BATCH_NOT_WITHDRAWABLE', '只有待审批或未开始发送的待发批次可以撤回重编');
      }
      if (batch.legacyHandoffUnconfirmed) {
        conflict('OUTREACH_BATCH_ALREADY_EXECUTED', '该批次存在未核对的旧发信交接记录，不能撤回重编');
      }
      if (batch.sendLockToken && (!batch.sendLockedUntil || batch.sendLockedUntil > now)) {
        conflict('OUTREACH_BATCH_ALREADY_EXECUTED', '该批次正在发送中，不能撤回重编');
      }
      const initialKeys = new Map(batch.drafts.map(draft => [sendJobKey(batchId, draft.id), draft]));
      const approvedKeys = [...initialKeys].filter(([, draft]) => draft.status === 'APPROVED');
      const originalApproval = batch.approvals.find(approval => approval.state === 'APPROVED');
      if (batch.drafts.some(draft => draft.status === 'SKIPPED') ||
          approvedKeys.some(([, draft]) => draft.contactReplyStopId || !originalApproval || !batch.contentHash ||
            originalApproval.contentHash !== batch.contentHash || draft.contentHash !== batch.contentHash)) {
        conflict('OUTREACH_BATCH_ALREADY_EXECUTED', '批次含已停发草稿或审批内容不一致，不能撤回重编');
      }
      // 空集合必须跳过写入，避免 Prisma 省略嵌套的空 OR 条件。
      const cancelledJobs = originalApproval && approvedKeys.length > 0
        ? await tx.outreachSendJob.updateMany({
          where: {
            workspaceId: tenant.workspaceId, batchId, approvalId: originalApproval.id, claimToken: null,
            AND: { OR: approvedKeys
              .map(([idempotencyKey, draft]) => ({ idempotencyKey, draftId: draft.id })) },
            OR: [
              { state: 'PENDING', OR: [{ lastError: null }, { lastError: { notIn: UNKNOWN_HANDOFF_ERRORS } }] },
              { state: 'FAILED', lastError: { in: PRE_HANDOFF_FAILURES } },
            ],
          },
          data: { state: 'CANCELLED', lastError: 'BATCH_WITHDRAWN' },
        }) : { count: 0 };

      // Worker 仅持作业行锁，可能在取消时完成 CLAIMED -> FAILED。再查台账和全部相关作业，遇阻整笔回滚。
      const [sendCount, remainingJobs] = await Promise.all([
        tx.outreachSend.count({ where: {
          workspaceId: tenant.workspaceId, OR: [{ batchId }, { draftId: { in: batch.drafts.map(draft => draft.id) } }],
        } }),
        tx.outreachSendJob.findMany({
          where: { workspaceId: tenant.workspaceId, OR: [{ batchId }, { idempotencyKey: { in: [...initialKeys.keys()] } }] },
          select: { idempotencyKey: true, draftId: true, batchId: true, approvalId: true, state: true, lastError: true, claimToken: true },
        }),
      ]);
      const reusableApprovals = new Set(batch.approvals.filter(approval =>
        approval.state === 'DECLINED' || (approval.id === originalApproval?.id && approval.contentHash === batch.contentHash),
      ).map(approval => approval.id));
      const jobsByKey = new Map(remainingJobs.map(job => [job.idempotencyKey, job]));
      const blocked = remainingJobs.some(job => {
        if (job.state !== 'CANCELLED' || job.claimToken || job.batchId !== batchId ||
            job.lastError !== 'BATCH_WITHDRAWN' || !job.approvalId || !reusableApprovals.has(job.approvalId) ||
            job.idempotencyKey !== sendJobKey(batchId, job.draftId)) return true;
        // 拆批或删稿后可保留旧撤回记录，本次批准只允许撤回仍属于它的草稿。
        return job.approvalId === originalApproval?.id && initialKeys.get(job.idempotencyKey)?.status !== 'APPROVED';
      });
      // 已批准草稿必须看到本次批准的首发作业。RLS 下缺行也不能证明作业可安全重批。
      const missingApprovedJob = approvedKeys.some(([key]) =>
        !originalApproval || jobsByKey.get(key)?.approvalId !== originalApproval.id);
      if (sendCount > 0 || blocked || missingApprovedJob) {
        conflict('OUTREACH_BATCH_ALREADY_EXECUTED', '该批次已开始投递或已有发送尝试，不能撤回重编');
      }

      const prevStatus = batch.status;
      const invalidatedApprovals = await tx.outreachBatchApproval.updateMany({
        where: { workspaceId: tenant.workspaceId, batchId, state: { in: ['PENDING', 'APPROVED'] } },
        data: {
          state: 'DECLINED',
          decidedBy: tenant.userId,
          decidedAt: now,
          decisionReason: 'withdrawn_for_edit',
        },
      });
      if (batch.authorizationId) {
        await tx.campaignExecutionAuthorization.updateMany({
          where: { workspaceId: tenant.workspaceId, id: batch.authorizationId, state: 'ISSUED' },
          data: {
            state: 'REVOKED',
            revokedAt: now,
            revokeReason: 'batch_withdrawn',
          },
        });
      }
      await tx.outreachDraft.updateMany({
        where: { batchId, status: { in: ['PENDING_APPROVAL', 'APPROVED', 'REJECTED'] } },
        data: {
          status: 'DRAFT',
          contentHash: null,
          approvedBy: null,
          approvedAt: null,
          rejectionReason: null,
          ...(tenant.role === 'member' ? { visibility: 'private' } : {}),
        },
      });
      await tx.outreachBatch.update({
        where: { id: batchId },
        data: {
          status: 'DRAFT',
          contentHash: null,
          authorizationId: null,
          submittedAt: null,
          decidedAt: null,
          queuedAt: null,
        },
      });
      await tx.outreachBatchEvent.create({
        data: {
          workspaceId: tenant.workspaceId,
          batchId,
          type: 'BATCH_WITHDRAWN',
          actor: tenant.userId,
          detail: {
            previousStatus: prevStatus,
            invalidatedApprovals: invalidatedApprovals.count,
            cancelledJobs: cancelledJobs.count,
          },
        },
      });
      return { previousStatus: prevStatus };
    });
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'outreach.batch.withdrawn',
      target: batchId,
      detail: withdrawn,
    });
    return this.getBatch(tenant, batchId, 'receipt');
  }

  async reopenBatch(tenant: OutreachTenant, batchId: string) {
    requireOutreachUser(tenant);
    if (!UUID_RE.test(batchId)) notFound();
    // 列表查询严格只读不落库过期态；显式重开时先按系统时间核验并落地过期，保证重开链路闭合。
    await this.expireBatchIfStale(tenant, batchId);
    const peek = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachBatch.findFirst({
        where: { workspaceId: tenant.workspaceId, id: batchId, ...visibleBatch(tenant) },
        select: { status: true },
      }),
    );
    if (!peek) notFound();
    // S-23：对尚未执行的 PENDING_APPROVAL / APPROVED / QUEUED 批次，复用撤回重编逻辑并作废旧批准与授权。
    if (['PENDING_APPROVAL', 'APPROVED', 'QUEUED'].includes(peek.status)) {
      return this.withdrawBatch(tenant, batchId);
    }
    await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await lockOutreachBatch(tx, tenant.workspaceId, batchId);
      const batch = await tx.outreachBatch.findFirst({
        where: { workspaceId: tenant.workspaceId, id: batchId, ...visibleBatch(tenant) },
        include: { drafts: { select: { id: true, createdBy: true } } },
      });
      if (!batch) notFound();
      if (tenant.role === 'member') {
        const ownsAll = batch.createdBy === tenant.userId &&
          batch.drafts.every((d) => !d.createdBy || d.createdBy === tenant.userId);
        if (!ownsAll) {
          throw new ForbiddenException({
            error: { code: 'OUTREACH_DRAFT_PRIVATE', message: '普通成员只能重开自己提交的草稿批次' },
          });
        }
      }
      if (batch.status !== 'DECLINED' && batch.status !== 'EXPIRED') {
        conflict('OUTREACH_BATCH_NOT_REOPENABLE', '只有被拒绝、过期或未开始执行的批次可以重新编辑');
      }
      await tx.outreachBatch.update({
        where: { id: batchId },
        data: {
          status: 'DRAFT',
          contentHash: null,
          submittedAt: null,
          decidedAt: null,
          queuedAt: null,
        },
      });
      await tx.outreachDraft.updateMany({
        where: { batchId, status: { in: ['REJECTED', 'PENDING_APPROVAL'] } },
        data: {
          status: 'DRAFT',
          rejectionReason: null,
          ...(tenant.role === 'member' ? { visibility: 'private' } : {}),
        },
      });
      await tx.outreachBatchEvent.create({
        data: {
          workspaceId: tenant.workspaceId,
          batchId,
          type: 'BATCH_REOPENED',
          actor: tenant.userId,
        },
      });
    });
    return this.getBatch(tenant, batchId, 'receipt');
  }

  /**
   * 中小租户一键确认通道（M9-PR2）：
   * 当企业多级审批策略（OUTREACH_ENTERPRISE_APPROVAL_REQUIRED）关闭时，允许管理员在自动合规预检通过后
   * 一步完成内容冻结、留痕确认、入队发送 job 并签发 ExecutionAuthorization v2；
   * 全部法律与声誉底线（DNC / 退订 / 禁运 / 制裁 / US-FR 页脚 / 熔断 / 预热上限）仍在发送器与预检中严格执行。
   */
  async quickConfirmBatch(
    tenant: OutreachTenant,
    batchId: string,
    options: { mailboxId?: string; draftIds?: readonly string[] } = {},
    selected?: PreflightMailboxes,
  ): Promise<{
    batchId: string;
    approvalId: string;
    contentHash: string;
    authorizationId: string | null;
    status: string;
  }> {
    requireOutreachUser(tenant);
    if (tenant.role !== 'admin') throw new ForbiddenException();
    if (!UUID_RE.test(batchId)) notFound();
    if (this.config.OUTREACH_ENTERPRISE_APPROVAL_REQUIRED) {
      conflict(
        'OUTREACH_ENTERPRISE_APPROVAL_REQUIRED',
        '当前企业审批策略要求走两段式提交与审批流程，已禁用一键确认发送',
      );
    }
    const mailboxId = options.mailboxId?.trim() || undefined;
    if (mailboxId && !UUID_RE.test(mailboxId)) {
      invalid('VALIDATION_ERROR', 'mailboxId must be a UUID');
    }
    const requestedDraftIds = options.draftIds?.length
      ? [...new Set(options.draftIds.map((id) => id.trim()).filter(Boolean))]
      : null;

    const run = (recheck?: RecheckApproval) => this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      if (recheck) await lockFollowupProjection(tx, tenant.workspaceId);
      await lockOutreachBatch(tx, tenant.workspaceId, batchId);
      await this.assertDraftPoolWritable(tx, tenant, batchId);
      const batch = await tx.outreachBatch.findFirst({
        where: { workspaceId: tenant.workspaceId, id: batchId, ...visibleBatch(tenant) },
        include: { drafts: { ...approvalDrafts, where: { status: 'DRAFT' } } },
      });
      if (!batch) notFound();
      if (batch.status !== 'DRAFT') {
        conflict('OUTREACH_BATCH_NOT_DRAFT', '只有草稿状态的批次可以使用一键确认通道');
      }
      const draftPool = batch.drafts;
      for (const draft of draftPool) this.assertDraftWritable(tenant, draft);
      if (draftPool.length === 0) {
        conflict('OUTREACH_BATCH_EMPTY', '批次内没有草稿');
      }
      let selectedDrafts = draftPool;
      if (requestedDraftIds) {
        const byId = new Map(draftPool.map((d) => [d.id, d]));
        selectedDrafts = requestedDraftIds.map((id) => {
          const found = byId.get(id);
          if (!found) conflict('OUTREACH_DRAFT_NOT_FOUND', '所选确认版本不属于该批次或不可确认');
          return found;
        });
      }
      const publishesPrivate = selectedDrafts.some(d => d.visibility === 'private');
      if (publishesPrivate && !requestedDraftIds) {
        invalid('VALIDATION_ERROR', '发送私有草稿须显式选择版本');
      }
      const seenContacts = new Set<string>();
      for (const draft of selectedDrafts) {
        const ref = draft.contactRef.toLowerCase();
        if (seenContacts.has(ref)) {
          conflict('OUTREACH_DRAFT_DUPLICATE_CONTACT', '同一联系人在单次确认中只能选定一个草稿版本，请指定 draftIds');
        }
        seenContacts.add(ref);
      }
      requireBoundDrafts(selectedDrafts);
      if (selectedDrafts.length > this.maxRecipients) {
        conflict(
          'OUTREACH_BATCH_SIZE_EXCEEDED',
          `批次收件人 ${selectedDrafts.length} 超过单批上限 ${this.maxRecipients}`,
        );
      }
      if (mailboxId && mailboxOwnershipEnabled(this.config)) {
        await chooseMailbox(tx, tenant, mailboxId);
      } else if (mailboxId) {
        const mailbox = await tx.outreachMailbox.findFirst({
          where: { id: mailboxId, workspaceId: tenant.workspaceId },
          select: { id: true, state: true, address: true },
        });
        if (!mailbox) {
          throw new NotFoundException({
            error: { code: 'OUTREACH_MAILBOX_NOT_FOUND', message: '发件信箱不存在' },
          });
        }
        if (mailbox.state !== 'ACTIVE') {
          conflict(
            'OUTREACH_MAILBOX_PAUSED',
            `发件信箱 ${mailbox.address} 处于 ${mailbox.state} 状态，无法用于一键确认发送`,
          );
        }
      }

      const decryptedDrafts = selectedDrafts.map((d) => this.decryptDraft(tenant.workspaceId, d));
      if (!recheck) return { candidates: decryptedDrafts };
      await recheck(tx, decryptedDrafts);
      const selectedIdSet = new Set(selectedDrafts.map((d) => d.id));
      await this.separatePrivateDrafts(tx, tenant, batch, draftPool
        .filter(d => d.visibility === 'private' && !selectedIdSet.has(d.id)).map(d => d.id));
      const selectedContactRefs = new Set(selectedDrafts.map((d) => d.contactRef.toLowerCase()));
      // S-21：仅拒绝「与已选版本同一联系人」的其余草稿版本，绝不波及其他联系人的草稿。
      const unselectedIds = draftPool
        .filter((d) => d.visibility === 'workspace' && !selectedIdSet.has(d.id) && selectedContactRefs.has(d.contactRef.toLowerCase()))
        .map((d) => d.id);
      const nextHash = hashOutreachDrafts(decryptedDrafts);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + this.approvalTtlMs);

      const approval = await tx.outreachBatchApproval.create({
        data: {
          workspaceId: tenant.workspaceId,
          batchId,
          contentHash: nextHash,
          state: 'APPROVED',
          requestedBy: tenant.userId,
          decidedBy: tenant.userId,
          decidedAt: now,
          decisionReason: 'SMB_ONE_CLICK_CONFIRM',
          expiresAt,
        },
      });
      if (unselectedIds.length > 0) {
        await tx.outreachDraft.updateMany({
          where: { batchId, id: { in: unselectedIds }, status: 'DRAFT' },
          data: { status: 'REJECTED', rejectionReason: 'alternate_version_not_selected' },
        });
      }
      await tx.outreachDraft.updateMany({
        where: { batchId, id: { in: [...selectedIdSet] }, status: 'DRAFT' },
        data: {
          status: 'APPROVED',
          contentHash: nextHash,
          approvedBy: tenant.userId,
          approvedAt: now,
          visibility: 'workspace',
        },
      });
      await tx.outreachBatch.update({
        where: { id: batchId },
        data: {
          status: 'QUEUED',
          contentHash: nextHash,
          submittedAt: now,
          decidedAt: now,
          queuedAt: now,
          ...(mailboxOwnershipEnabled(this.config)
            ? await bindMailbox(tx, tenant, mailboxId ?? batch.mailboxId, now, selected)
            : mailboxId ? { mailboxId } : {}),
        },
      });
      await enqueueInitialSendJobs(tx, tenant.workspaceId, batchId, approval.id, [...selectedIdSet], now);
      await tx.outreachBatchEvent.create({
        data: {
          workspaceId: tenant.workspaceId,
          batchId,
          type: 'BATCH_QUICK_CONFIRMED',
          actor: tenant.userId,
          detail: {
            approvalId: approval.id,
            contentHash: nextHash,
            mode: 'smb_one_click',
            ...(mailboxId ? { mailboxId } : {}),
          },
        },
      });
      // 私稿公开与授权签发一起提交，签发失败时整个确认事务回滚。
      const issued = publishesPrivate ? await this.authorizationIssuer.issueInTx(tx, tenant, batchId) : null;
      return { approvalId: approval.id, contentHash: nextHash, authorizationId: issued?.authorization.id ?? null };
    });

    let confirmed = await run();
    if (confirmed.candidates) {
      const recheck = await verifyApprovalSources(this.followup, this.evidence, tenant, batchId, confirmed.candidates);
      confirmed = await run(recheck);
      if (confirmed.candidates) conflict('OUTREACH_APPROVAL_CHANGED', '审批范围已变化');
    }
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'outreach.batch.quick_confirmed',
      target: batchId,
      detail: {
        approvalId: confirmed.approvalId,
        contentHash: confirmed.contentHash,
        ...(mailboxId ? { mailboxId } : {}),
      },
    });

    let authorizationId: string | null = confirmed.authorizationId;
    if (!authorizationId && this.authorizationIssuer?.issue) {
      const issued = await this.authorizationIssuer.issue(tenant, batchId);
      const authObj = (issued as { authorization?: { id?: unknown }; authorizationId?: unknown; id?: unknown });
      authorizationId =
        typeof authObj?.authorization?.id === 'string'
          ? authObj.authorization.id
          : typeof authObj?.authorizationId === 'string'
            ? authObj.authorizationId
            : typeof authObj?.id === 'string'
              ? authObj.id
              : null;
    }

    return {
      batchId,
      approvalId: confirmed.approvalId,
      contentHash: confirmed.contentHash,
      authorizationId,
      status: 'QUEUED',
    };
  }

  async requireDraftableBatchTx(
    tx: Prisma.TransactionClient,
    tenant: OutreachTenant,
    batchId: string,
  ) {
    if (!UUID_RE.test(batchId)) notFound();
    const batch = await tx.outreachBatch.findFirst({
      where: { workspaceId: tenant.workspaceId, id: batchId, ...visibleBatch(tenant) },
    });
    if (!batch) notFound();
    if (batch.status !== 'DRAFT') {
      conflict('OUTREACH_BATCH_NOT_DRAFT', '提交审批后草稿已冻结，需重新打开批次');
    }
    return batch;
  }

  async expireStaleBatches(tenant: OutreachTenant) {
    const stale = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachBatchApproval.findMany({
        where: {
          workspaceId: tenant.workspaceId,
          batch: visibleBatch(tenant),
          state: 'PENDING',
          retryOfSendId: null,
          expiresAt: { lte: new Date() },
        },
        select: { batchId: true },
      }),
    );
    for (const row of stale) {
      await this.expireBatchIfStale(tenant, row.batchId);
    }
  }

  private async expireBatchIfStale(tenant: OutreachTenant, batchId: string) {
    await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await lockOutreachBatch(tx, tenant.workspaceId, batchId);
      const approval = await tx.outreachBatchApproval.findFirst({
        where: {
          workspaceId: tenant.workspaceId,
          batchId,
          batch: visibleBatch(tenant),
          state: 'PENDING',
          retryOfSendId: null,
          expiresAt: { lte: new Date() },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (!approval) return;
      const now = new Date();
      await tx.outreachBatchApproval.update({
        where: { id: approval.id },
        data: { state: 'EXPIRED', decidedAt: now, decisionReason: 'expired' },
      });
      await tx.outreachBatch.update({
        where: { id: batchId },
        data: { status: 'EXPIRED', decidedAt: now },
      });
      await tx.outreachDraft.updateMany({
        where: { batchId, status: 'PENDING_APPROVAL' },
        data: { status: 'REJECTED', rejectionReason: 'expired' },
      });
      await tx.outreachBatchEvent.create({
        data: {
          workspaceId: tenant.workspaceId,
          batchId,
          type: 'BATCH_EXPIRED',
          actor: 'system',
          detail: { approvalId: approval.id },
        },
      });
    });
  }

  private async event(
    tenant: OutreachTenant,
    batchId: string,
    type: string,
    detail?: Record<string, unknown>,
  ) {
    await this.prisma
      .withWorkspace(tenant.workspaceId, (tx) =>
        tx.outreachBatchEvent.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId,
            type,
            actor: tenant.userId,
            detail: (detail ?? undefined) as Prisma.InputJsonValue | undefined,
          },
        }),
      )
      .catch(() => undefined);
  }
}

