import { visibleBatch, visibleDraft } from './outreach-draft-access.js';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { T1AttachmentRef } from '@gain-saas/shared';
import { OutreachAuthorizationIssuer } from '../campaign/outreach-authorization.issuer.js';
import type { AppConfig } from '../config/configuration.js';
import { ContentEvidenceService, emailAction } from '../content-evidence/content-evidence.service.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { FollowupDraftEvidenceService } from '../followup/draft-evidence.service.js';
import { AuditService } from '../shared/audit.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { recordMarketingEvidence } from './outreach-marketing-evidence.js';
import { requireOutreachUser } from './outreach-actor.js';
import {
  normalizeDraft,
  OutreachBatchService,
  type OutreachDraftInput,
} from './outreach-batch.service.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { hashOutreachDrafts } from './outreach-content.js';
import { lockOutreachBatch, lockOutreachContact } from './outreach-dispatch-lock.js';
import {
  GLOBAL_SUPPRESSION_CHANGED,
  GLOBAL_SUPPRESSION_GATE_UNAVAILABLE,
  GLOBAL_SUPPRESSION_PENDING,
  inspectWorkspacePendingSuppressions,
  RECIPIENT_SUPPRESSION_PENDING,
} from './outreach-global-suppression.service.js';
import { canonicalizeSuppressionChannel } from '@gain-saas/shared';
import { sendJobKey } from './outreach-send-jobs.service.js';
import { OutreachSendGate } from './outreach-send.gate.js';
import {
  OutreachSendService,
  type OutreachEmailsPreflightSummary,
  type OutreachSharedSendBudget,
} from './outreach-send.service.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MACHINE_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const OWNED_SINGLE_CONTAINER_MODES = new Set(['single_email', 'detached_single_email']);

const STOP_REMAINING_CODES = new Set([
  'OUTREACH_SEND_DISABLED',
  'OUTREACH_MAILBOX_PAUSED',
  'OUTREACH_SMTP_NOT_CONFIGURED',
  'OUTREACH_SANDBOX_SMTP_NOT_CONFIGURED',
  'OUTREACH_MAILBOX_CHANGED',
  'OUTREACH_WORKSPACE_UNCLASSIFIED',
  'OUTREACH_WORKSPACE_CLASS_CHANGED',
  'OUTREACH_DNC_UNAVAILABLE',
  'OUTREACH_HOLDOUT_UNAVAILABLE',
  'OUTREACH_MAILBOX_TIMEOUT',
  GLOBAL_SUPPRESSION_GATE_UNAVAILABLE,
  GLOBAL_SUPPRESSION_PENDING,
  GLOBAL_SUPPRESSION_CHANGED,
]);

function invalid(code: string, message: string): never {
  throw new BadRequestException({ error: { code, message } });
}

function conflict(code: string, message: string): never {
  throw new ConflictException({ error: { code, message } });
}

function notFound(code = 'OUTREACH_DRAFT_NOT_FOUND', message = '触达邮件不存在'): never {
  throw new NotFoundException({ error: { code, message } });
}

function errorCodeOf(error: unknown, fallback: string): string {
  const code = (error as { response?: { error?: { code?: unknown } } })?.response?.error?.code;
  return typeof code === 'string' && code ? code : fallback;
}

/** 仅允许公开白名单格式的大写业务码进入发送响应，绝不向网络响应回传原始 SMTP 服务器拒收文本。 */
function sanitizePublicErrorCode(raw: string | undefined, fallback = 'OUTREACH_SMTP_REJECTED'): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return MACHINE_CODE_RE.test(trimmed) ? trimmed : fallback;
}

/** 容器名永不落明文收件邮箱（防绕过 OutreachDraft.recipientEmail 加密进入批次名/事件/审计包）。 */
function deriveSingleEmailBatchName(
  companyName: string | null | undefined,
  subject: string,
): string {
  const prefix = (companyName ?? '').trim() || '单封邮件';
  const cleanSubject = subject.trim();
  const combined = cleanSubject ? `${prefix} · ${cleanSubject}` : prefix;
  return combined.slice(0, 200);
}

interface EmailListCursor {
  createdAt: Date;
  id: string;
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt.toISOString(), i: id }), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): EmailListCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { c?: unknown; i?: unknown };
    if (typeof parsed.c !== 'string' || typeof parsed.i !== 'string' || !UUID_RE.test(parsed.i)) {
      invalid('VALIDATION_ERROR', '游标格式不合法');
    }
    const createdAt = new Date(parsed.c);
    if (Number.isNaN(createdAt.getTime())) {
      invalid('VALIDATION_ERROR', '游标时间不合法');
    }
    return { createdAt, id: parsed.i };
  } catch {
    invalid('VALIDATION_ERROR', '游标格式不合法');
  }
}

export interface ListOutreachEmailsInput {
  limit?: number;
  cursor?: string;
}

export interface CreateOutreachEmailInput extends OutreachDraftInput {
  campaignId?: string;
  experimentId?: string;
  mailboxId?: string;
  clientRequestId?: string;
}

export interface SendOutreachEmailsInput {
  draftIds: readonly string[];
  mailboxId?: string;
  overrideSendWindow?: boolean;
  overrideDraftIds?: readonly string[];
  deferDraftIds?: readonly string[];
}

export interface OutreachEmailsSendSummary {
  sent: number;
  failed: number;
  skipped: number;
  deferred: number;
  shadowed: number;
  notAttempted: number;
  results: Array<{
    batchId: string;
    draftId: string;
    status: 'SENT' | 'FAILED' | 'SKIPPED' | 'DEFERRED' | 'SHADOWED' | 'NOT_ATTEMPTED';
    messageId?: string;
    error?: string;
  }>;
}

/**
 * 单封邮件视图与多选统一发送服务（零 DB 迁移）：
 * - 列表读取严格只读（普通成员与管理员均零写入），支持稳定游标分页；
 * - 新建单封邮件支持 clientRequestId 事务内幂等防重，容器名绝不落明文收件邮箱；
 * - 多选统一发送在冻结前统一完成总开关、企业审批、工作空间分类、禁联同步、全出口信箱/熔断、
 *   逐封资格（DNC/法域/回复停发/审批有效期/holdout fail-closed）与实时制裁（fail-closed）预检；
 * - 对 DRAFT 批次的成员比对、条件拆批（仅复制已解析的最新附件与来源证明）、一键确认冻结与
 *   ExecutionAuthorization v2 签发在单一事务内原子完成；
 * - 逐封调用发送执行器时共享单次请求限额与按发件出口累计的半开熔断计数，响应剥离原始 SMTP 文本。
 */
@Injectable()
export class OutreachEmailsService {
  private readonly maxRecipients: number;
  private readonly approvalTtlMs: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly batches: OutreachBatchService,
    private readonly sends: OutreachSendService,
    private readonly gate: OutreachSendGate,
    private readonly evidence: ContentEvidenceService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() private readonly followup?: FollowupDraftEvidenceService,
    @Optional() private readonly authorizationIssuer?: OutreachAuthorizationIssuer,
    @Optional() private readonly crypto?: PiiCryptoService,
  ) {
    this.maxRecipients = config.OUTREACH_BATCH_MAX_RECIPIENTS ?? 50;
    this.approvalTtlMs = (config.OUTREACH_APPROVAL_TTL_HOURS ?? 168) * 3_600_000;
  }

  /**
   * 严格只读列表查询：绝不执行任何数据库写入（满足普通成员严格只读要求），
   * 过期未决审批按当前系统时间派生展示状态；支持按 (createdAt DESC, id DESC) 稳定游标分页。
   */
  async listEmails(tenant: OutreachTenant, input: ListOutreachEmailsInput = {}) {
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 200);
    const cursor = input.cursor ? decodeCursor(input.cursor) : null;
    const now = new Date();

    const { pageDrafts, batchesForPage, pendingApprovalRows, summaryRows } = await this.prisma.withWorkspace(
      tenant.workspaceId,
      async (tx) => {
        // S-160：未提交的私有草稿仅对作者可见；工作空间共享草稿和已提审草稿全空间可见。
        const visibilityFilter = visibleDraft(tenant);
        const draftPage = await tx.outreachDraft.findMany({
          where: {
            workspaceId: tenant.workspaceId,
            AND: [
              visibilityFilter,
              ...(cursor
                ? [{
                    OR: [
                      { createdAt: { lt: cursor.createdAt } },
                      { createdAt: cursor.createdAt, id: { lt: cursor.id } },
                    ],
                  }]
                : []),
            ],
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: limit + 1,
          select: { id: true, batchId: true, createdAt: true },
        });

        const hasMore = draftPage.length > limit;
        const pageSlice = hasMore ? draftPage.slice(0, limit) : draftPage;
        const pageBatchIds = [...new Set(pageSlice.map((d) => d.batchId))];
        const pageDraftIdSet = new Set(pageSlice.map((d) => d.id));

        const [batchRows, pendingRows, allMetaRows] = await Promise.all([
          pageBatchIds.length > 0
            ? tx.outreachBatch.findMany({
                where: { workspaceId: tenant.workspaceId, id: { in: pageBatchIds }, ...visibleBatch(tenant) },
                include: {
                  drafts: {
                    where: { id: { in: [...pageDraftIdSet] }, ...visibilityFilter },
                    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                    include: {
                      followupTouch: {
                        select: {
                          deliveryId: true,
                          engagementId: true,
                          delivery: { select: { leadId: true, qualifiedLeadId: true } },
                        },
                      },
                    },
                  },
                  _count: { select: { drafts: true } },
                  approvals: { orderBy: { createdAt: 'desc' } },
                  events: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
                  sends: {
                    where: { draftId: { in: [...pageDraftIdSet] } },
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
              })
            : Promise.resolve([]),
          // 仅对待审批批次加载草稿预览（支持逐封审批复核，避免加载历史已发邮件正文）。
          tx.outreachBatch.findMany({
            where: { workspaceId: tenant.workspaceId, status: 'PENDING_APPROVAL', ...visibleBatch(tenant) },
            orderBy: { updatedAt: 'desc' },
            select: {
              id: true,
              name: true,
              drafts: {
                where: { visibility: 'workspace', status: 'PENDING_APPROVAL' },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                select: {
                  id: true,
                  subject: true,
                  companyName: true,
                  countryCode: true,
                  recipientEmail: true,
                  body: true,
                },
              },
              approvals: {
                where: { state: 'PENDING', retryOfSendId: null },
                orderBy: { createdAt: 'desc' },
                take: 1,
                select: { id: true, expiresAt: true },
              },
            },
          }),
          // 轻量全量状态投影（不读正文/不读邮箱密文），用于全局计数与待核回执汇总。
          tx.outreachBatch.findMany({
            where: { workspaceId: tenant.workspaceId, ...visibleBatch(tenant) },
            select: {
              id: true,
              status: true,
              legacyHandoffUnconfirmed: true,
              drafts: {
                where: visibilityFilter,
                select: { id: true, status: true },
              },
              approvals: {
                where: { state: 'PENDING', retryOfSendId: null },
                orderBy: { createdAt: 'desc' },
                take: 1,
                select: { id: true, expiresAt: true },
              },
              events: {
                where: { type: 'DRAFT_DEFERRED' },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                select: { detail: true, createdAt: true },
              },
              sends: {
                orderBy: [{ attempt: 'desc' }, { createdAt: 'desc' }],
                select: {
                  draftId: true,
                  status: true,
                  deliveryState: true,
                  createdAt: true,
                },
              },
            },
          }),
        ]);

        return {
          pageDrafts: { slice: pageSlice, hasMore },
          batchesForPage: batchRows,
          pendingApprovalRows: pendingRows,
          summaryRows: allMetaRows,
        };
      },
    );

    const enterpriseApprovalRequired = Boolean(this.config.OUTREACH_ENTERPRISE_APPROVAL_REQUIRED);
    const itemsById = new Map<string, Record<string, unknown>>();

    for (const batch of batchesForPage) {
      if (batch.drafts.length === 0) continue;
      const { sends, _count, ...batchWithoutRawSends } = batch;
      const latestPendingApproval = batch.approvals.find(
        (approval) => approval.state === 'PENDING' && !approval.retryOfSendId,
      );
      const derivedExpired =
        batch.status === 'PENDING_APPROVAL' &&
        Boolean(latestPendingApproval && latestPendingApproval.expiresAt.getTime() <= now.getTime());
      const effectiveBatchStatus = derivedExpired ? 'EXPIRED' : batch.status;

      const decryptedBatch = {
        ...batchWithoutRawSends,
        status: effectiveBatchStatus,
        drafts: batchWithoutRawSends.drafts.map((draft) =>
          this.batches.decryptDraft(tenant.workspaceId, draft),
        ),
      };
      const withAttachments = this.batches.attachDraftAttachments(decryptedBatch);
      const enriched = this.batches.attachDraftDispatchMeta(withAttachments, sends);

      const batchApproval = batch.approvals.find(
        (approval) => approval.state === 'APPROVED' && !approval.retryOfSendId,
      );
      const isSingleDraftBatch = _count.drafts === 1;
      // E 组：人工单封不受批准时效限制；多封批量仍要求 7 天内有效批准。
      const batchApprovalValid = Boolean(
        batchApproval && (isSingleDraftBatch || batchApproval.expiresAt.getTime() > now.getTime()),
      );

      const batchSendCount = sends.length;
      for (const draft of enriched.drafts) {
        const effectiveDisplayStatus = derivedExpired ? 'EXPIRED' : draft.displayStatus;
        const isEditableDraft = effectiveBatchStatus === 'DRAFT' && draft.status === 'DRAFT';
        const isOwnPrivate = draft.visibility === 'private' && draft.createdBy === tenant.userId;
        const canWriteThisDraft =
          tenant.role === 'admin'
            ? !(draft.visibility === 'private' && draft.createdBy && draft.createdBy !== tenant.userId)
            : isOwnPrivate;
        const isBound = Boolean(draft.followupTouch);
        const hasValidApproval = batchApprovalValid || Boolean(draft.hasApprovedRetry);
        const isQueuedSendable =
          effectiveBatchStatus === 'QUEUED' &&
          !batch.legacyHandoffUnconfirmed &&
          !draft.needsHandoffReview &&
          !draft.contactReplyStopId &&
          isBound &&
          hasValidApproval &&
          (effectiveDisplayStatus === 'APPROVED' ||
            (effectiveDisplayStatus === 'DEFERRED' &&
              draft.statusReasonCode !== 'OUTREACH_SANCTIONS_HOLD'));
        const canSelectForSend =
          tenant.role === 'admin' &&
          (enterpriseApprovalRequired
            ? isQueuedSendable
            : (isEditableDraft && isBound && canWriteThisDraft) || isQueuedSendable);
        // S-160：成员可提审自己的已关联私有草稿（即使未开启企业审批，成员也走提审给管理员批准的路径）。
        const canSelectForSubmit =
          isEditableDraft &&
          isBound &&
          canWriteThisDraft &&
          (enterpriseApprovalRequired || tenant.role === 'member');
        // S-23：未执行的待审批/已批准/待发批次也可撤回重编。
        const isUnexecutedSubmitted =
          ['PENDING_APPROVAL', 'APPROVED', 'QUEUED'].includes(effectiveBatchStatus) &&
          !batch.legacyHandoffUnconfirmed &&
          batchSendCount === 0;
        const canReopenBatch =
          effectiveBatchStatus === 'DECLINED' ||
          effectiveBatchStatus === 'EXPIRED' ||
          (isUnexecutedSubmitted &&
            (tenant.role === 'admin' ||
              (effectiveBatchStatus === 'PENDING_APPROVAL' && draft.createdBy === tenant.userId)));

        itemsById.set(draft.id, {
          ...draft,
          displayStatus: effectiveDisplayStatus,
          ...(derivedExpired
            ? {
                statusReasonCode: 'OUTREACH_APPROVAL_EXPIRED',
                statusReasonDetail: '待审批已超过有效期，需重新打开批次后再提交审批或发送',
              }
            : {}),
          batchId: batch.id,
          batchName: batch.name,
          batchStatus: effectiveBatchStatus,
          batchDraftCount: _count.drafts,
          canEdit: isEditableDraft && canWriteThisDraft,
          canDelete: isEditableDraft && canWriteThisDraft,
          canSelectForSend,
          canSelectForSubmit,
          canReopenBatch,
        });
      }
    }

    const items = pageDrafts.slice
      .map((entry) => itemsById.get(entry.id))
      .filter((item): item is Record<string, unknown> => Boolean(item));
    const lastEntry = pageDrafts.slice[pageDrafts.slice.length - 1];
    const nextCursor = pageDrafts.hasMore && lastEntry
      ? encodeCursor(lastEntry.createdAt, lastEntry.id)
      : null;

    // 全局计数、待审批批次（含逐封预览信息以支持 M10 逐封批准/拒绝原因）及待核回执批次
    const counts = {
      all: 0,
      pending: 0,
      pendingApproval: 0,
      deferred: 0,
      sent: 0,
      failed: 0,
    };
    const pendingApprovalBatches: Array<{
      batchId: string;
      batchName: string;
      approvalId: string;
      expiresAt: Date;
      draftCount: number;
      drafts: Array<{
        id: string;
        recipientEmail: string;
        companyName: string | null;
        countryCode: string | null;
        subject: string;
        bodyPreview: string;
      }>;
    }> = [];
    for (const pending of pendingApprovalRows) {
      if (pending.drafts.length === 0) continue;
      const latestPending = pending.approvals[0];
      if (!latestPending || latestPending.expiresAt.getTime() <= now.getTime()) continue;
      pendingApprovalBatches.push({
        batchId: pending.id,
        batchName: pending.name,
        approvalId: latestPending.id,
        expiresAt: latestPending.expiresAt,
        draftCount: pending.drafts.length,
        drafts: pending.drafts.map((d) => ({
          id: d.id,
          recipientEmail: this.batches.decryptDraftEmail(tenant.workspaceId, d.recipientEmail),
          companyName: d.companyName,
          countryCode: d.countryCode,
          subject: d.subject,
          bodyPreview: d.body.slice(0, 300),
        })),
      });
    }

    const handoffReviewBatchIds = new Set<string>();

    for (const batch of summaryRows) {
      if (batch.drafts.length === 0) continue;
      const latestPending = batch.approvals[0];
      const derivedExpired =
        batch.status === 'PENDING_APPROVAL' &&
        Boolean(latestPending && latestPending.expiresAt.getTime() <= now.getTime());

      if (batch.legacyHandoffUnconfirmed) {
        handoffReviewBatchIds.add(batch.id);
      }

      const latestSendByDraft = new Map<string, (typeof batch.sends)[number]>();
      for (const send of batch.sends) {
        if (!latestSendByDraft.has(send.draftId)) {
          latestSendByDraft.set(send.draftId, send);
        }
        if (send.deliveryState === 'UNCONFIRMED' || (send.status === 'FAILED' && send.deliveryState === null)) {
          handoffReviewBatchIds.add(batch.id);
        }
      }
      const latestDeferByDraft = new Map<string, Date>();
      for (const ev of batch.events) {
        const detail = ev.detail as { draftId?: unknown } | null;
        if (typeof detail?.draftId === 'string' && !latestDeferByDraft.has(detail.draftId)) {
          latestDeferByDraft.set(detail.draftId, ev.createdAt);
        }
      }

      for (const draft of batch.drafts) {
        counts.all += 1;
        const latestSend = latestSendByDraft.get(draft.id);
        const latestDefer = latestDeferByDraft.get(draft.id);
        let displayStatus: string = draft.status;
        if (derivedExpired) {
          displayStatus = 'EXPIRED';
        } else if (latestSend?.status === 'SENT') {
          displayStatus = 'SENT';
        } else if (latestSend?.status === 'SKIPPED' || draft.status === 'SKIPPED') {
          displayStatus = 'SKIPPED';
        } else if (
          draft.status === 'APPROVED' &&
          latestDefer &&
          (!latestSend || latestDefer.getTime() >= latestSend.createdAt.getTime())
        ) {
          displayStatus = 'DEFERRED';
        } else if (latestSend?.status === 'FAILED' || draft.status === 'FAILED') {
          displayStatus = 'FAILED';
        }

        if (displayStatus === 'DRAFT' || displayStatus === 'APPROVED') {
          counts.pending += 1;
        } else if (displayStatus === 'PENDING_APPROVAL') {
          counts.pendingApproval += 1;
        } else if (displayStatus === 'DEFERRED') {
          counts.deferred += 1;
        } else if (displayStatus === 'SENT') {
          counts.sent += 1;
        } else if (
          displayStatus === 'FAILED' ||
          displayStatus === 'SKIPPED' ||
          displayStatus === 'REJECTED' ||
          displayStatus === 'EXPIRED'
        ) {
          counts.failed += 1;
        }
      }
    }

    return {
      items,
      nextCursor,
      enterpriseApprovalRequired,
      counts,
      pendingApprovalBatches,
      handoffReviewBatchIds: [...handoffReviewBatchIds],
    };
  }

  async createEmail(tenant: OutreachTenant, input: CreateOutreachEmailInput) {
    requireOutreachUser(tenant);
    const normalized = normalizeDraft(input);
    const validatedAttachments = this.batches.validateAttachmentsOrThrow(input.attachments);
    let campaignId: string | null = null;
    if (input.campaignId !== undefined && input.campaignId !== null) {
      if (!UUID_RE.test(input.campaignId)) invalid('VALIDATION_ERROR', 'campaignId must be a UUID');
      campaignId = input.campaignId;
    }
    let experimentId: string | null = null;
    if (input.experimentId !== undefined && input.experimentId !== null) {
      if (!UUID_RE.test(input.experimentId)) invalid('VALIDATION_ERROR', 'experimentId must be a UUID');
      experimentId = input.experimentId;
    }
    let mailboxId: string | null = null;
    if (input.mailboxId !== undefined && input.mailboxId !== null) {
      if (!UUID_RE.test(input.mailboxId)) invalid('VALIDATION_ERROR', 'mailboxId must be a UUID');
      mailboxId = input.mailboxId;
    }
    let clientRequestId: string | null = null;
    if (input.clientRequestId !== undefined && input.clientRequestId !== null) {
      if (!UUID_RE.test(input.clientRequestId)) {
        invalid('VALIDATION_ERROR', 'clientRequestId must be a UUID');
      }
      clientRequestId = input.clientRequestId;
    }

    const selection = await this.batches.selectOptionalFollowup(
      tenant,
      input,
      normalized.contactRef,
      normalized.recipientEmail,
    );
    const visibility = tenant.role === 'member' ? 'private' : 'workspace';
    const batchName = deriveSingleEmailBatchName(normalized.companyName, normalized.subject);

    const { email: created, idempotentHit } = await this.prisma.withWorkspace(
      tenant.workspaceId,
      async (tx) => {
        if (campaignId !== null) {
          const campaign = await tx.campaign.findFirst({
            where: { id: campaignId, workspaceId: tenant.workspaceId },
            select: { id: true },
          });
          if (!campaign) notFound('CAMPAIGN_NOT_FOUND', 'campaign 不存在');
        }
        if (experimentId !== null) {
          const exp = await tx.outreachExperiment.findFirst({
            where: { id: experimentId, workspaceId: tenant.workspaceId },
            select: { id: true, campaignId: true },
          });
          if (!exp) notFound('OUTREACH_EXPERIMENT_NOT_FOUND', '实验不存在');
          if (campaignId && exp.campaignId && exp.campaignId !== campaignId) {
            invalid('VALIDATION_ERROR', 'experimentId 与 campaignId 不一致');
          }
        }
        if (mailboxId !== null) {
          const mailbox = await tx.outreachMailbox.findFirst({
            where: { id: mailboxId, workspaceId: tenant.workspaceId },
            select: { id: true },
          });
          if (!mailbox) notFound('OUTREACH_MAILBOX_NOT_FOUND', '发件信箱不存在');
        }

        await lockFollowupProjection(tx, tenant.workspaceId);

        // M13：同一保存意图的重试按 clientRequestId 幂等返回原草稿，防止网络丢响应产生重复可发邮件。
        // 幂等键限定本人（actor），他人的 clientRequestId 不得命中并读取其草稿。
        if (clientRequestId) {
          const existingCreatedEvent = await tx.outreachBatchEvent.findFirst({
            where: {
              workspaceId: tenant.workspaceId,
              actor: tenant.userId,
              type: 'BATCH_CREATED',
              detail: { path: ['clientRequestId'], equals: clientRequestId },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: { batchId: true },
          });
          if (existingCreatedEvent) {
            const existingBatch = await tx.outreachBatch.findFirst({
              where: { workspaceId: tenant.workspaceId, id: existingCreatedEvent.batchId, ...visibleBatch(tenant) },
              include: {
                drafts: {
                  orderBy: { createdAt: 'asc' },
                  take: 1,
                  include: {
                    followupTouch: {
                      select: {
                        deliveryId: true,
                        engagementId: true,
                        delivery: { select: { leadId: true, qualifiedLeadId: true } },
                      },
                    },
                  },
                },
                events: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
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
                approvals: { orderBy: { createdAt: 'desc' } },
              },
            });
            const existingDraft = existingBatch?.drafts[0];
            if (existingBatch && existingDraft) {
              const { sends, ...rest } = existingBatch;
              const decrypted = {
                ...rest,
                drafts: [this.batches.decryptDraft(tenant.workspaceId, existingDraft)],
              };
              const withAtt = this.batches.attachDraftAttachments(decrypted);
              const enriched = this.batches.attachDraftDispatchMeta(withAtt, sends);
              const d = enriched.drafts[0]!;
              // 与列表口径一致按角色、写权、绑定与批次态计算权限位；已离开 DRAFT 的条目交由列表刷新给出。
              const isEditableDraft = existingBatch.status === 'DRAFT' && d.status === 'DRAFT';
              const canWriteThisDraft =
                tenant.role === 'admin'
                  ? !(d.visibility === 'private' && d.createdBy && d.createdBy !== tenant.userId)
                  : d.visibility === 'private' && d.createdBy === tenant.userId;
              const isBound = Boolean(d.followupTouch);
              const approvalRequired = Boolean(this.config.OUTREACH_ENTERPRISE_APPROVAL_REQUIRED);
              const writableBoundDraft = isEditableDraft && isBound && canWriteThisDraft;
              return {
                idempotentHit: true,
                email: {
                  ...d,
                  batchId: existingBatch.id,
                  batchName: existingBatch.name,
                  batchStatus: existingBatch.status,
                  batchDraftCount: existingBatch.drafts.length,
                  canEdit: isEditableDraft && canWriteThisDraft,
                  canDelete: isEditableDraft && canWriteThisDraft,
                  canSelectForSend: tenant.role === 'admin' && !approvalRequired && writableBoundDraft,
                  canSelectForSubmit:
                    writableBoundDraft && (approvalRequired || tenant.role === 'member'),
                  canReopenBatch:
                    existingBatch.status === 'DECLINED' || existingBatch.status === 'EXPIRED',
                },
              };
            }
          }
        }

        const batch = await tx.outreachBatch.create({
          data: {
            workspaceId: tenant.workspaceId,
            campaignId,
            experimentId,
            ...(mailboxId ? { mailboxId } : {}),
            name: batchName,
            createdBy: tenant.userId,
          },
        });
        await lockOutreachBatch(tx, tenant.workspaceId, batch.id);
        await lockOutreachContact(tx, tenant.workspaceId, normalized.contactRef);

        await tx.outreachBatchEvent.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId: batch.id,
            actor: tenant.userId,
            type: 'BATCH_CREATED',
            detail: {
              name: batchName,
              mode: 'single_email',
              ...(mailboxId ? { mailboxId } : {}),
              ...(experimentId ? { experimentId } : {}),
              ...(clientRequestId ? { clientRequestId } : {}),
            },
          },
        });

        const draft = await tx.outreachDraft.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId: batch.id,
            ...normalized,
            createdBy: tenant.userId,
            visibility,
            recipientEmail: this.batches.encryptDraftEmail(tenant.workspaceId, normalized.recipientEmail),
          },
        });

        if (selection) {
          if (!this.followup) {
            conflict('FOLLOWUP_DELIVERY_NOT_VERIFIED', '当前无法核验跟进交付');
          }
          await this.followup.bindDraft(tx, tenant.workspaceId, draft.id, selection);
        }

        await tx.outreachBatchEvent.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId: batch.id,
            actor: tenant.userId,
            type: 'DRAFT_ADDED',
            detail: selection
              ? {
                  draftId: draft.id,
                  contactRef: normalized.contactRef,
                  deliveryId: selection.deliveryId,
                  engagementId: selection.engagementId,
                  source: selection.source,
                }
              : {
                  draftId: draft.id,
                  contactRef: normalized.contactRef,
                  unbound: true,
                },
          },
        });

        if (validatedAttachments && validatedAttachments.length > 0) {
          await tx.outreachBatchEvent.create({
            data: {
              workspaceId: tenant.workspaceId,
              batchId: batch.id,
              actor: tenant.userId,
              type: 'DRAFT_ATTACHMENTS_SET',
              detail: {
                draftId: draft.id,
                attachments: validatedAttachments as unknown as Prisma.InputJsonValue,
              },
            },
          });
        }

        const clear = this.batches.decryptDraft(tenant.workspaceId, draft);
        const attachments: T1AttachmentRef[] = validatedAttachments ?? [];
        if (selection) {
          await this.evidence.bind(
            tenant,
            emailAction(clear, attachments),
            input.evidenceDraftId,
            selection.source,
            tx,
            selection.legacyOfferingIds,
            selection.review,
          );
        }

        const isBound = Boolean(selection);
        return {
          idempotentHit: false,
          email: {
            ...clear,
            batchId: batch.id,
            batchName: batch.name,
            batchStatus: batch.status,
            batchDraftCount: 1,
            attachments,
            displayStatus: 'DRAFT',
            statusReasonCode: null,
            statusReasonDetail: null,
            statusReasonMeta: null,
            needsHandoffReview: false,
            canForceSendWindow: false,
            canRetrySend: false,
            latestSendId: null,
            latestDeliveryState: null,
            hasApprovedRetry: false,
            sentAt: null,
            canEdit: true,
            canDelete: true,
            canSelectForSend:
              tenant.role === 'admin' && isBound && !this.config.OUTREACH_ENTERPRISE_APPROVAL_REQUIRED,
            canSelectForSubmit:
              isBound && (Boolean(this.config.OUTREACH_ENTERPRISE_APPROVAL_REQUIRED) || tenant.role === 'member'),
            canReopenBatch: false,
            followupTouch: selection
              ? {
                  deliveryId: selection.deliveryId,
                  engagementId: selection.engagementId,
                  delivery: {
                    leadId: selection.source.leadId,
                    qualifiedLeadId: selection.source.qualifiedLeadId,
                  },
                }
              : null,
          },
        };
      },
    );

    if (!idempotentHit) {
      await this.audit.record({
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'outreach.email.created',
        target: created.id,
        detail: {
          batchId: created.batchId,
          ...(selection
            ? {
                deliveryId: selection.deliveryId,
                ...(selection.contactPointId
                  ? { recipientKind: 'contact', contactPointId: selection.contactPointId }
                  : { recipientKind: 'company_channel' }),
              }
            : { unbound: true }),
          ...(visibility === 'private' ? { visibility } : {}),
        },
      });
    }

    return created;
  }

  async updateEmail(tenant: OutreachTenant, draftId: string, input: OutreachDraftInput) {
    requireOutreachUser(tenant);
    if (!UUID_RE.test(draftId)) notFound();
    const existing = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachDraft.findFirst({
        where: { workspaceId: tenant.workspaceId, id: draftId, ...visibleDraft(tenant) },
        select: { id: true, batchId: true },
      }),
    );
    if (!existing) notFound();
    return this.batches.updateDraft(tenant, existing.batchId, draftId, input);
  }

  async deleteEmail(tenant: OutreachTenant, draftId: string) {
    requireOutreachUser(tenant);
    if (!UUID_RE.test(draftId)) notFound();

    const deletedInfo = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      if (this.followup) await lockFollowupProjection(tx, tenant.workspaceId);
      const existing = await tx.outreachDraft.findFirst({
        where: { workspaceId: tenant.workspaceId, id: draftId, ...visibleDraft(tenant) },
        select: { id: true, batchId: true, visibility: true, createdBy: true },
      });
      if (!existing) notFound();
      this.batches.assertDraftWritable(tenant, existing);

      await lockOutreachBatch(tx, tenant.workspaceId, existing.batchId);
      await this.batches.requireDraftableBatchTx(tx, tenant, existing.batchId);

      await this.batches.deleteDraftInTx(tx, tenant, existing.batchId, draftId);

      const [remainingDrafts, sendCount, approvalCount, createdEvent] = await Promise.all([
        tx.outreachDraft.count({ where: { workspaceId: tenant.workspaceId, batchId: existing.batchId } }),
        tx.outreachSend.count({ where: { workspaceId: tenant.workspaceId, batchId: existing.batchId } }),
        tx.outreachBatchApproval.count({ where: { workspaceId: tenant.workspaceId, batchId: existing.batchId } }),
        tx.outreachBatchEvent.findFirst({
          where: { workspaceId: tenant.workspaceId, batchId: existing.batchId, type: 'BATCH_CREATED' },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { detail: true },
        }),
      ]);

      // M5：仅自动清理本功能创建的单封容器（mode = single_email / detached_single_email），
      // 绝不级联删除人工创建的历史批次及其审计事件。
      const createdMode = (createdEvent?.detail as { mode?: unknown } | null)?.mode;
      const isOwnedSingleContainer =
        typeof createdMode === 'string' && OWNED_SINGLE_CONTAINER_MODES.has(createdMode);

      let batchCleaned = false;
      if (isOwnedSingleContainer && remainingDrafts === 0 && sendCount === 0 && approvalCount === 0) {
        await tx.outreachBatch.delete({ where: { id: existing.batchId } });
        batchCleaned = true;
      } else {
        await tx.outreachBatchEvent.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId: existing.batchId,
            actor: tenant.userId,
            type: 'DRAFT_REMOVED',
            detail: { draftId },
          },
        });
      }

      return { batchId: existing.batchId, batchCleaned };
    });

    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'outreach.email.deleted',
      target: draftId,
      detail: deletedInfo,
    });

    return { removed: true, draftId, ...deletedInfo };
  }

  async recordMarketingEvidence(tenant: OutreachTenant, draftId: string, body: unknown) {
    requireOutreachUser(tenant);
    return this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      recordMarketingEvidence(tx, tenant, draftId, body, this.crypto));
  }

  async preflightEmails(
    tenant: OutreachTenant,
    input: { draftIds: readonly string[]; mailboxId?: string },
  ): Promise<OutreachEmailsPreflightSummary> {
    const uniqueIds = this.normalizeDraftIds(input.draftIds);
    return this.sends.preflightDraftSelection(tenant, uniqueIds, {
      ...(input.mailboxId ? { mailboxId: input.mailboxId } : {}),
      manualSingle: uniqueIds.length === 1,
    });
  }

  async sendEmails(
    tenant: OutreachTenant,
    input: SendOutreachEmailsInput,
  ): Promise<OutreachEmailsSendSummary> {
    requireOutreachUser(tenant);
    if (tenant.role !== 'admin') throw new ForbiddenException();

    const uniqueIds = this.normalizeDraftIds(input.draftIds);
    const idSet = new Set(uniqueIds);
    const deferIds = [...new Set((input.deferDraftIds ?? []).map((id) => id.trim()).filter(Boolean))];
    for (const deferId of deferIds) {
      if (!UUID_RE.test(deferId) || !idSet.has(deferId)) {
        invalid('VALIDATION_ERROR', '延缓推送列表中的邮件必须包含在本次勾选的邮件中');
      }
    }
    const deferSet = new Set(deferIds);

    // M6：支持精确按邮件 ID 范围覆盖发送窗口（overrideDraftIds）；兼容单封/旧调用布尔开关。
    const explicitOverrideIds = [
      ...new Set((input.overrideDraftIds ?? []).map((id) => id.trim()).filter(Boolean)),
    ];
    for (const overrideId of explicitOverrideIds) {
      if (!UUID_RE.test(overrideId) || !idSet.has(overrideId)) {
        invalid('VALIDATION_ERROR', '强发确认列表中的邮件必须包含在本次勾选的邮件中');
      }
      if (deferSet.has(overrideId)) {
        invalid('VALIDATION_ERROR', '同一封邮件不能同时指定跳过发送窗口与延缓推送');
      }
    }
    if (input.overrideSendWindow === true && deferSet.size > 0 && explicitOverrideIds.length === 0) {
      invalid('VALIDATION_ERROR', '不能同时指定跳过发送窗口与延缓推送列表');
    }
    const overrideSet = new Set<string>(
      explicitOverrideIds.length > 0
        ? explicitOverrideIds
        : input.overrideSendWindow === true
          ? uniqueIds
          : [],
    );

    // M6：强发意图走持久化审计直写（不吞错），审计写入失败则立即终止覆盖请求。
    if (overrideSet.size > 0) {
      try {
        await this.prisma.auditLog.create({
          data: {
            realm: 'tenant',
            actorId: tenant.userId,
            workspaceId: tenant.workspaceId,
            action: 'outreach.emails.send_override_requested',
            target: uniqueIds[0]!,
            detail: {
              draftIds: uniqueIds,
              overrideDraftIds: [...overrideSet],
            } as Prisma.InputJsonValue,
          },
        });
      } catch {
        throw new ServiceUnavailableException({
          error: {
            code: 'OUTREACH_AUDIT_UNAVAILABLE',
            message: '审计留痕写入失败，已中止非工作日覆盖发送',
          },
        });
      }
    }

    // 1. 门禁前置：发信总开关关闭时直接拒绝，绝不冻结任何 DRAFT 草稿。
    this.gate.assertEnabled();

    // 2. 读取所选草稿、父批次与发送状态，校验全部处于结构可处理态。
    const loaded = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachDraft.findMany({
        where: { workspaceId: tenant.workspaceId, id: { in: uniqueIds }, ...visibleDraft(tenant) },
        include: {
          batch: {
            select: {
              id: true,
              status: true,
              campaignId: true,
              mailboxId: true,
              legacyHandoffUnconfirmed: true,
            },
          },
          followupTouch: { select: { id: true } },
        },
      }),
    );
    const byId = new Map(loaded.map((row) => [row.id, row]));
    if (byId.size !== uniqueIds.length) {
      notFound('OUTREACH_DRAFT_NOT_FOUND', '部分勾选的邮件不存在或已被删除');
    }

    const existingSends = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachSend.findMany({
        where: { workspaceId: tenant.workspaceId, draftId: { in: uniqueIds } },
        select: { draftId: true, status: true, deliveryState: true },
      }),
    );
    const unresolvedDraftIds = new Set<string>();
    const sentDraftIds = new Set<string>();
    for (const send of existingSends) {
      if (send.status === 'SENT') sentDraftIds.add(send.draftId);
      if (send.deliveryState === 'UNCONFIRMED' || (send.status === 'FAILED' && send.deliveryState === null)) {
        unresolvedDraftIds.add(send.draftId);
      }
    }

    const orderedDrafts = uniqueIds.map((id) => byId.get(id)!);
    let hasDraftPhase = false;
    for (const draft of orderedDrafts) {
      if (!draft.followupTouch) {
        conflict('FOLLOWUP_SOURCE_REQUIRED', '所选邮件存在未关联已采纳买家线索的草稿，请先补全来源');
      }
      if (draft.batch.legacyHandoffUnconfirmed || unresolvedDraftIds.has(draft.id)) {
        conflict('OUTREACH_HANDOFF_UNCONFIRMED', '所选邮件包含交接结果待核对的记录，请先核对回执');
      }
      if (draft.contactReplyStopId) {
        conflict('OUTREACH_REPLY_STOPPED', '所选邮件包含已有客户回复的联系人，已停止自动外发');
      }
      if (sentDraftIds.has(draft.id)) {
        conflict('OUTREACH_DRAFT_NOT_SENDABLE', '所选邮件包含已发送记录，不能重复发送');
      }
      const isDraft = draft.batch.status === 'DRAFT' && draft.status === 'DRAFT';
      const isQueuedApproved = draft.batch.status === 'QUEUED' && draft.status === 'APPROVED';
      if (!isDraft && !isQueuedApproved) {
        conflict(
          'OUTREACH_DRAFT_NOT_SENDABLE',
          '所选邮件包含当前状态不可直接发送的条目，请刷新后只勾选待发送或已顺延邮件',
        );
      }
      if (isDraft) {
        hasDraftPhase = true;
      } else if (draft.visibility !== 'workspace') {
        notFound('OUTREACH_DRAFT_NOT_FOUND', '待发邮件不可用');
      }
    }

    // 3. 企业审批模式下拒绝直接跳过审批。
    if (hasDraftPhase && this.config.OUTREACH_ENTERPRISE_APPROVAL_REQUIRED) {
      conflict(
        'OUTREACH_ENTERPRISE_APPROVAL_REQUIRED',
        '当前企业审批策略要求先提交审批，批准后再执行发送',
      );
    }

    // 4. 工作空间分类与 S-44 范围化禁联待同步检查（可证明隔离时仅停受影响对象；范围不明仍整空间停发）。
    const followupClass = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.followupWorkspaceClass.findUnique({ where: { workspaceId: tenant.workspaceId } }),
    );
    if (!followupClass || followupClass.dataClass === 'unclassified') {
      conflict('OUTREACH_WORKSPACE_UNCLASSIFIED', '工作空间分类待核实，暂停发送');
    }
    const sandbox = followupClass.dataClass !== 'live';
    const shadow = this.config.CAMPAIGN_EXECUTION_SHADOW === true;
    let pendingSuppressionEmails: ReadonlySet<string> = new Set<string>();
    if (!sandbox && !shadow) {
      const inspection = await this.prisma
        .withWorkspace(tenant.workspaceId, (tx) =>
          inspectWorkspacePendingSuppressions(tx, tenant.workspaceId, this.crypto),
        )
        .catch(() => null);
      if (!inspection) {
        throw new ServiceUnavailableException({
          error: { code: GLOBAL_SUPPRESSION_GATE_UNAVAILABLE, message: '暂时无法确认本空间禁联同步状态' },
        });
      }
      if (inspection.mode === 'workspace_block') {
        throw new ServiceUnavailableException({
          error: { code: GLOBAL_SUPPRESSION_PENDING, message: '本空间退订或投诉待同步且范围无法确认，暂停真实发信' },
        });
      }
      pendingSuppressionEmails = inspection.pendingEmails;
    }

    // 5. 发送前只读预检：逐出口信箱/测试出口、熔断、逐封资格（DNC/法域/holdout fail-closed）与实时制裁（fail-closed）。
    const isManualSingle = uniqueIds.length === 1;
    const preflight = await this.sends.preflightDraftSelection(tenant, uniqueIds, {
      ...(input.mailboxId ? { mailboxId: input.mailboxId } : {}),
      manualSingle: isManualSingle,
    });
    if (!preflight.health.ok) {
      conflict('OUTREACH_MAILBOX_PAUSED', preflight.health.error ?? '发信健康度熔断中，暂不可发送');
    }
    if (!shadow && !preflight.mailbox.ready) {
      if (preflight.mailbox.source === 'byo') {
        conflict('OUTREACH_MAILBOX_PAUSED', preflight.mailbox.error ?? '所选发件信箱暂不可用');
      }
      if (preflight.mailbox.source === 'sandbox') {
        throw new ServiceUnavailableException({
          error: {
            code: 'OUTREACH_SANDBOX_SMTP_NOT_CONFIGURED',
            message: preflight.mailbox.error ?? '未启用本地测试收件箱，拒绝发送',
          },
        });
      }
      throw new ServiceUnavailableException({
        error: {
          code: 'OUTREACH_SMTP_NOT_CONFIGURED',
          message: preflight.mailbox.error ?? 'SMTP 出口未配置，拒绝发送',
        },
      });
    }

    // S-44 + S-45：多选发送中，受待同步退订影响或存在制裁疑点的草稿仅隔离该条目（保持 DRAFT 并在结果中汇报 SKIPPED），
    // 其余独立通过核验的草稿照常发送；全部不可发时在首次冻结前拒绝。
    const verdictByDraftId = new Map(preflight.drafts.map((v) => [v.draftId, v]));
    const suppressedPendingByDraftId = new Set<string>();
    if (pendingSuppressionEmails.size > 0) {
      for (const draft of orderedDrafts) {
        const plain = this.batches.decryptDraftEmail(tenant.workspaceId, draft.recipientEmail);
        const canonical = canonicalizeSuppressionChannel('email', plain);
        if (!canonical || pendingSuppressionEmails.has(canonical)) {
          suppressedPendingByDraftId.add(draft.id);
        }
      }
    }
    const actionableIds = uniqueIds.filter(
      (id) => verdictByDraftId.get(id)?.allowed === true && !suppressedPendingByDraftId.has(id),
    );
    if (actionableIds.length === 0) {
      if (suppressedPendingByDraftId.size > 0) {
        throw new ServiceUnavailableException({
          error: {
            code: RECIPIENT_SUPPRESSION_PENDING,
            message: '所选收件人的退订或投诉正在同步，暂不发信',
          },
        });
      }
      const firstSanctions = preflight.drafts.find((item) => Boolean(item.sanctionsCode));
      if (firstSanctions?.sanctionsCode) {
        conflict(
          firstSanctions.sanctionsCode,
          firstSanctions.sanctionsMessage ?? '所选邮件命中制裁名单或未完成最新制裁核验，已拦截发送',
        );
      }
      const firstBlocked = preflight.drafts.find((item) => !item.allowed);
      if (firstBlocked?.skipCode === 'OUTREACH_HOLDOUT_UNAVAILABLE') {
        throw new ServiceUnavailableException({
          error: {
            code: 'OUTREACH_HOLDOUT_UNAVAILABLE',
            message: firstBlocked.skipMessage ?? '暂时无法核验战役实验留出组状态，暂停发送',
          },
        });
      }
      conflict(
        firstBlocked?.skipCode ?? 'OUTREACH_NO_SENDABLE_DRAFTS',
        firstBlocked?.skipMessage ?? '所选邮件均不满足发送条件，未冻结任何草稿',
      );
    }

    // M1 + S-44 + S-45 混合选择保护：仅对 allowed=true 且不在待同步退订名单的草稿执行冻结与外发，
    // 被隔离的草稿保持 DRAFT 可编辑并如实汇报 SKIPPED（含制裁码/待同步退订码）。
    const preflightSkippedResults: OutreachEmailsSendSummary['results'] = [];
    for (const draft of orderedDrafts) {
      if (suppressedPendingByDraftId.has(draft.id)) {
        preflightSkippedResults.push({
          batchId: draft.batch.id,
          draftId: draft.id,
          status: 'SKIPPED',
          error: RECIPIENT_SUPPRESSION_PENDING,
        });
        continue;
      }
      const verdict = verdictByDraftId.get(draft.id);
      if (verdict?.allowed) continue;
      preflightSkippedResults.push({
        batchId: draft.batch.id,
        draftId: draft.id,
        status: 'SKIPPED',
        error: sanitizePublicErrorCode(
          verdict?.sanctionsCode ?? verdict?.skipCode,
          'OUTREACH_DRAFT_NOT_SENDABLE',
        ),
      });
    }

    const actionableDrafts = actionableIds.map((id) => byId.get(id)!);

    // 6. B2 + M3 + M4 + M5：在单一工作空间事务内持批次锁重读成员集合、原子完成条件拆批、一键确认冻结与授权签发。
    const effectiveBatchByDraft = await this.prepareAndConfirmDraftsAtomically(
      tenant,
      actionableDrafts,
      input.mailboxId,
    );

    // 7. B1 + M3 + M12：按勾选顺序调用受控发送执行器，跨单封共享单批上限与按发件出口累计的半开熔断限额。
    const sharedBudget: OutreachSharedSendBudget = {
      remainingBatchLimit: this.config.OUTREACH_SEND_BATCH_LIMIT,
      halfOpenConsumedByScope: new Map(),
    };

    const summary: OutreachEmailsSendSummary = {
      sent: 0,
      failed: 0,
      skipped: preflightSkippedResults.length,
      deferred: 0,
      shadowed: 0,
      notAttempted: 0,
      results: [...preflightSkippedResults],
    };

    let stoppedByCode: string | null = null;
    for (const draftId of actionableIds) {
      const batchId = effectiveBatchByDraft.get(draftId)!;
      if (stoppedByCode) {
        summary.notAttempted += 1;
        summary.results.push({
          batchId,
          draftId,
          status: 'NOT_ATTEMPTED',
          error: stoppedByCode,
        });
        continue;
      }

      const isDeferred = deferSet.has(draftId);
      const isWindowOverridden = overrideSet.has(draftId);
      try {
        const single = await this.sends.sendManually(tenant, batchId, {
          draftId,
          manualSingle: isManualSingle,
          ...(isWindowOverridden ? { overrideSendWindow: true } : {}),
          ...(isDeferred ? { deferDraftIds: [draftId] } : {}),
          sharedBudget,
        });
        summary.sent += single.sent;
        summary.failed += single.failed;
        summary.skipped += single.skipped;
        summary.deferred += single.deferred;
        summary.shadowed += single.shadowed;

        for (const item of single.results) {
          const safeError = sanitizePublicErrorCode(item.error);
          summary.results.push({
            batchId,
            draftId: item.draftId,
            status: item.status,
            ...(item.messageId ? { messageId: item.messageId } : {}),
            ...(safeError ? { error: safeError } : {}),
          });
          if (safeError && STOP_REMAINING_CODES.has(safeError)) {
            stoppedByCode = safeError;
          }
        }
      } catch (err) {
        const code = sanitizePublicErrorCode(errorCodeOf(err, 'OUTREACH_SEND_FAILED'), 'OUTREACH_SEND_FAILED')!;
        if (summary.results.length === 0) throw err;
        summary.failed += 1;
        summary.results.push({ batchId, draftId, status: 'FAILED', error: code });
        if (STOP_REMAINING_CODES.has(code)) {
          stoppedByCode = code;
        }
      }
    }

    return summary;
  }

  /** 企业审批及成员提审通道（S-160）：单事务持锁比对成员集合，原子拆离（如部分勾选）并提交审批。 */
  async submitEmails(tenant: OutreachTenant, input: { draftIds: readonly string[] }) {
    requireOutreachUser(tenant);
    const uniqueIds = this.normalizeDraftIds(input.draftIds);

    const submitted = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await lockFollowupProjection(tx, tenant.workspaceId);

      const initialDrafts = await tx.outreachDraft.findMany({
        where: { workspaceId: tenant.workspaceId, id: { in: uniqueIds }, ...visibleDraft(tenant) },
        select: { id: true, batchId: true, visibility: true, createdBy: true },
      });
      if (initialDrafts.length !== uniqueIds.length) {
        notFound('OUTREACH_DRAFT_NOT_FOUND', '部分勾选的邮件不存在或已被删除');
      }
      for (const draft of initialDrafts) {
        this.batches.assertDraftWritable(tenant, draft);
      }

      const oldBatchIds = [...new Set(initialDrafts.map((d) => d.batchId))].sort();
      for (const batchId of oldBatchIds) {
        await lockOutreachBatch(tx, tenant.workspaceId, batchId);
      }

      const selectedByOldBatch = new Map<string, string[]>();
      const lockedDrafts = await tx.outreachDraft.findMany({
        where: { workspaceId: tenant.workspaceId, id: { in: uniqueIds }, ...visibleDraft(tenant) },
        include: { followupTouch: { select: { id: true } } },
      });
      if (lockedDrafts.length !== uniqueIds.length) {
        notFound('OUTREACH_DRAFT_NOT_FOUND', '部分勾选的邮件不存在或已被删除');
      }
      for (const draft of lockedDrafts) {
        this.batches.assertDraftWritable(tenant, draft);
        if (!oldBatchIds.includes(draft.batchId)) conflict('OUTREACH_BATCH_NOT_DRAFT', '批次已变化，请刷新列表后重试');
        if (!draft.followupTouch) {
          conflict('FOLLOWUP_SOURCE_REQUIRED', '所选邮件存在未关联已采纳买家线索的草稿，请先补全来源');
        }
        if (draft.status !== 'DRAFT') {
          conflict('OUTREACH_BATCH_NOT_DRAFT', '只有草稿状态的邮件可以提交审批');
        }
        const list = selectedByOldBatch.get(draft.batchId) ?? [];
        list.push(draft.id);
        selectedByOldBatch.set(draft.batchId, list);
      }

      const targetBatchIds: string[] = [];
      for (const oldBatchId of oldBatchIds) {
        const selectedIds = selectedByOldBatch.get(oldBatchId) ?? [];
        if (selectedIds.length === 0) continue;
        const resolved = await this.resolveOrDetachDraftBatchInTx(
          tx,
          tenant,
          oldBatchId,
          selectedIds,
        );
        for (const targetBatchId of resolved.targetBatchIds) {
          targetBatchIds.push(targetBatchId);
        }
      }

      const uniqueTargetBatches = [...new Set(targetBatchIds)];
      const now = new Date();
      const expiresAt = new Date(now.getTime() + this.approvalTtlMs);
      for (const batchId of uniqueTargetBatches) {
        const batch = await tx.outreachBatch.findFirst({
          where: { workspaceId: tenant.workspaceId, id: batchId, ...visibleBatch(tenant) },
          include: {
            drafts: {
              orderBy: { createdAt: 'asc' },
              include: { followupTouch: { select: { id: true } } },
            },
          },
        });
        if (!batch || batch.status !== 'DRAFT') {
          conflict('OUTREACH_BATCH_NOT_DRAFT', '批次状态已变化，请刷新后重试');
        }
        if (batch.drafts.length === 0) {
          conflict('OUTREACH_BATCH_EMPTY', '批次内没有草稿');
        }
        if (batch.drafts.some(d => d.status !== 'DRAFT' || !uniqueIds.includes(d.id))) {
          conflict('OUTREACH_BATCH_NOT_DRAFT', '批次内包含未勾选或已冻结的邮件');
        }
        if (batch.drafts.some((d) => !d.followupTouch)) {
          conflict('FOLLOWUP_SOURCE_REQUIRED', '所选邮件存在未关联已采纳买家线索的草稿');
        }
        const decrypted = batch.drafts.map((d) => this.batches.decryptDraft(tenant.workspaceId, d));
        const contentHash = hashOutreachDrafts(decrypted);
        const approval = await tx.outreachBatchApproval.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId,
            contentHash,
            state: 'PENDING',
            requestedBy: tenant.userId,
            expiresAt,
          },
        });
        await tx.outreachDraft.updateMany({
          where: { batchId, status: 'DRAFT', id: { in: uniqueIds } },
          data: { status: 'PENDING_APPROVAL', contentHash, visibility: 'workspace' },
        });
        await tx.outreachBatch.update({
          where: { id: batchId },
          data: { status: 'PENDING_APPROVAL', contentHash, submittedAt: now },
        });
        await tx.outreachBatchEvent.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId,
            type: 'BATCH_SUBMITTED',
            actor: tenant.userId,
            detail: { approvalId: approval.id, contentHash, expiresAt: expiresAt.toISOString() },
          },
        });
      }

      return { submittedBatchIds: uniqueTargetBatches, count: uniqueIds.length };
    });

    for (const batchId of submitted.submittedBatchIds) {
      await this.audit.record({
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'outreach.batch.submitted',
        target: batchId,
        detail: { via: 'emails.submit' },
      });
    }

    return submitted;
  }

  /**
   * 单事务原子准备：持批次锁重读所有受影响 DRAFT 批次的真实成员集合，
   * 若存在未勾选兄弟草稿（含并发刚追加的草稿）则先原子拆离，随后对所有目标 DRAFT 批次
   * 原子完成一键确认冻结与 ExecutionAuthorization v2 签发（任一步失败整事务回滚）。
   */
  private async prepareAndConfirmDraftsAtomically(
    tenant: OutreachTenant,
    actionableDrafts: ReadonlyArray<{ id: string; batch: { id: string; status: string } }>,
    mailboxId?: string,
  ): Promise<Map<string, string>> {
    const effectiveBatchByDraft = new Map<string, string>();
    const draftPhaseIds: string[] = [];
    for (const draft of actionableDrafts) {
      if (draft.batch.status === 'DRAFT') {
        draftPhaseIds.push(draft.id);
      } else {
        effectiveBatchByDraft.set(draft.id, draft.batch.id);
      }
    }
    if (draftPhaseIds.length === 0) return effectiveBatchByDraft;

    const confirmedMeta = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await lockFollowupProjection(tx, tenant.workspaceId);

      // 校验显式指定的发件箱处于 ACTIVE
      if (mailboxId) {
        if (!UUID_RE.test(mailboxId)) invalid('VALIDATION_ERROR', 'mailboxId must be a UUID');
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
            `发件信箱 ${mailbox.address} 处于 ${mailbox.state} 状态，无法用于发送`,
          );
        }
      }

      const initialDraftRows = await tx.outreachDraft.findMany({
        where: { workspaceId: tenant.workspaceId, id: { in: draftPhaseIds }, ...visibleDraft(tenant) },
        select: { id: true, batchId: true },
      });
      if (initialDraftRows.length !== draftPhaseIds.length) {
        notFound('OUTREACH_DRAFT_NOT_FOUND', '部分勾选的邮件不存在或已被删除');
      }

      const oldBatchIds = [...new Set(initialDraftRows.map((d) => d.batchId))].sort();
      for (const oldBatchId of oldBatchIds) {
        await lockOutreachBatch(tx, tenant.workspaceId, oldBatchId);
      }

      const lockedDraftRows = await tx.outreachDraft.findMany({
        where: { workspaceId: tenant.workspaceId, id: { in: draftPhaseIds }, ...visibleDraft(tenant) },
        include: { followupTouch: { select: { id: true } } },
      });
      if (lockedDraftRows.length !== draftPhaseIds.length) {
        notFound('OUTREACH_DRAFT_NOT_FOUND', '部分勾选的邮件不存在或已被删除');
      }

      const selectedByOldBatch = new Map<string, string[]>();
      for (const draft of lockedDraftRows) {
        this.batches.assertDraftWritable(tenant, draft);
        if (!oldBatchIds.includes(draft.batchId)) conflict('OUTREACH_BATCH_NOT_DRAFT', '批次已变化，请刷新列表后重试');
        if (!draft.followupTouch) {
          conflict('FOLLOWUP_SOURCE_REQUIRED', '所选邮件存在未关联已采纳买家线索的草稿');
        }
        if (draft.status !== 'DRAFT') {
          conflict('OUTREACH_DRAFT_NOT_SENDABLE', '草稿状态已变化，请刷新列表后重试');
        }
        const list = selectedByOldBatch.get(draft.batchId) ?? [];
        list.push(draft.id);
        selectedByOldBatch.set(draft.batchId, list);
      }

      const batchesToConfirm: string[] = [];
      const draftToBatch = new Map<string, string>();
      for (const oldBatchId of oldBatchIds) {
        const selectedIds = selectedByOldBatch.get(oldBatchId) ?? [];
        if (selectedIds.length === 0) continue;
        const resolved = await this.resolveOrDetachDraftBatchInTx(
          tx,
          tenant,
          oldBatchId,
          selectedIds,
        );
        for (const [dId, bId] of resolved.draftToBatch.entries()) {
          draftToBatch.set(dId, bId);
        }
        for (const bId of resolved.targetBatchIds) {
          batchesToConfirm.push(bId);
        }
      }

      const uniqueBatchesToConfirm = [...new Set(batchesToConfirm)];
      const now = new Date();
      const expiresAt = new Date(now.getTime() + this.approvalTtlMs);
      const audits: Array<{ batchId: string; approvalId: string; contentHash: string }> = [];

      for (const batchId of uniqueBatchesToConfirm) {
        const batch = await tx.outreachBatch.findFirst({
          where: { workspaceId: tenant.workspaceId, id: batchId, ...visibleBatch(tenant) },
          include: {
            drafts: {
              orderBy: { createdAt: 'asc' },
              include: { followupTouch: { select: { id: true } } },
            },
          },
        });
        if (!batch || batch.status !== 'DRAFT') {
          conflict('OUTREACH_BATCH_NOT_DRAFT', '批次状态已变化，请刷新后重试');
        }
        if (batch.drafts.length === 0) {
          conflict('OUTREACH_BATCH_EMPTY', '批次内没有草稿');
        }
        if (batch.drafts.some(d => d.status !== 'DRAFT' || !draftPhaseIds.includes(d.id))) {
          conflict('OUTREACH_BATCH_NOT_DRAFT', '批次内包含未勾选或已冻结的邮件');
        }
        if (batch.drafts.some((d) => !d.followupTouch)) {
          conflict('FOLLOWUP_SOURCE_REQUIRED', '批次内存在未关联买家线索的草稿');
        }
        if (batch.drafts.length > this.maxRecipients) {
          conflict(
            'OUTREACH_BATCH_SIZE_EXCEEDED',
            `批次收件人 ${batch.drafts.length} 超过单批上限 ${this.maxRecipients}`,
          );
        }

        const decryptedDrafts = batch.drafts.map((d) => this.batches.decryptDraft(tenant.workspaceId, d));
        const nextHash = hashOutreachDrafts(decryptedDrafts);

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
        await tx.outreachDraft.updateMany({
          where: { batchId, status: 'DRAFT', id: { in: draftPhaseIds } },
          data: {
            status: 'APPROVED',
            visibility: 'workspace',
            contentHash: nextHash,
            approvedBy: tenant.userId,
            approvedAt: now,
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
            ...(mailboxId ? { mailboxId } : {}),
          },
        });
        await tx.outreachSendJob.createMany({
          data: batch.drafts.map((draft) => ({
            workspaceId: tenant.workspaceId,
            batchId,
            draftId: draft.id,
            idempotencyKey: sendJobKey(batchId, draft.id),
            approvalId: approval.id,
          })),
          skipDuplicates: true,
        });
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

        if (this.authorizationIssuer?.issueInTx) {
          await this.authorizationIssuer.issueInTx(tx, tenant, batchId);
        } else if (batch.drafts.some(d => d.visibility === 'private')) {
          conflict('CAMPAIGN_AUTHORIZATION_INVALID', '私有草稿发送必须完成执行授权');
        }
        audits.push({ batchId, approvalId: approval.id, contentHash: nextHash });
      }

      return { draftToBatch, audits };
    });

    for (const [dId, bId] of confirmedMeta.draftToBatch.entries()) {
      effectiveBatchByDraft.set(dId, bId);
    }
    for (const item of confirmedMeta.audits) {
      await this.audit.record({
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'outreach.batch.quick_confirmed',
        target: item.batchId,
        detail: {
          approvalId: item.approvalId,
          contentHash: item.contentHash,
          ...(mailboxId ? { mailboxId } : {}),
        },
      });
    }

    return effectiveBatchByDraft;
  }

  /**
   * 已持有 oldBatchId 锁的事务内部辅助：
   * 重读 oldBatch 的真实成员集合；若存在任何未被勾选的草稿，将所选草稿各自拆离到独立单封容器，
   * 且仅复制已解析的最新有效来源证明与最新附件事件（保留原 createdAt 与原 detail 结构）。
   */
  private async resolveOrDetachDraftBatchInTx(
    tx: Prisma.TransactionClient,
    tenant: OutreachTenant,
    oldBatchId: string,
    selectedIds: readonly string[],
  ): Promise<{ draftToBatch: Map<string, string>; targetBatchIds: string[] }> {
    const oldBatch = await tx.outreachBatch.findFirst({
      where: { workspaceId: tenant.workspaceId, id: oldBatchId, ...visibleBatch(tenant) },
      include: {
        drafts: { select: { id: true, status: true } },
        _count: { select: { sends: true } },
      },
    });
    if (!oldBatch || oldBatch.status !== 'DRAFT') {
      conflict('OUTREACH_BATCH_NOT_DRAFT', '原批次状态已变化，请刷新列表后重试');
    }

    const selectedSet = new Set(selectedIds);
    const hasUnselectedSibling = oldBatch.drafts.some((d) => !selectedSet.has(d.id));
    if (!hasUnselectedSibling) {
      const draftToBatch = new Map<string, string>();
      for (const dId of selectedIds) draftToBatch.set(dId, oldBatchId);
      return { draftToBatch, targetBatchIds: [oldBatchId] };
    }

    // M5：区分活跃审批（PENDING/APPROVED）与已结束历史审批（REJECTED/EXPIRED）；
    // 合法重开的 DRAFT 批次允许局部拆分，仅存在活跃审批或历史发送记录时拒绝拆分。
    const activeApprovalCount = await tx.outreachBatchApproval.count({
      where: {
        workspaceId: tenant.workspaceId,
        batchId: oldBatchId,
        state: { in: ['PENDING', 'APPROVED'] },
      },
    });
    if (oldBatch._count.sends > 0 || activeApprovalCount > 0) {
      conflict('OUTREACH_BATCH_NOT_DRAFT', '原批次存在历史发送或有效审批记录，请刷新列表后重试');
    }

    const draftToBatch = new Map<string, string>();
    const targetBatchIds: string[] = [];

    for (const draftId of selectedIds) {
      const draft = await tx.outreachDraft.findFirst({
        where: { workspaceId: tenant.workspaceId, id: draftId, batchId: oldBatchId, ...visibleDraft(tenant) },
      });
      if (!draft || draft.status !== 'DRAFT') {
        conflict('OUTREACH_DRAFT_NOT_SENDABLE', '草稿状态已变化，请刷新列表后重试');
      }

      const clearDraft = this.batches.decryptDraft(tenant.workspaceId, draft);
      const newBatchName = deriveSingleEmailBatchName(clearDraft.companyName, clearDraft.subject);

      const newBatch = await tx.outreachBatch.create({
        data: {
          workspaceId: tenant.workspaceId,
          campaignId: oldBatch.campaignId,
          experimentId: oldBatch.experimentId,
          mailboxId: oldBatch.mailboxId,
          name: newBatchName,
          createdBy: tenant.userId,
        },
      });
      await lockOutreachBatch(tx, tenant.workspaceId, newBatch.id);

      await tx.outreachBatchEvent.create({
        data: {
          workspaceId: tenant.workspaceId,
          batchId: newBatch.id,
          actor: tenant.userId,
          type: 'BATCH_CREATED',
          detail: {
            name: newBatchName,
            mode: 'detached_single_email',
            sourceBatchId: oldBatchId,
            draftId,
          },
        },
      });

      // M4：在原批次锁内确定性解析当前唯一生效的来源证明事件与唯一最新附件事件，
      // 仅写入已解析的当前快照并保留原 createdAt，彻底避免同时间戳随机 UUID 乱序。
      const latestProofEvent =
        (await tx.outreachBatchEvent.findFirst({
          where: {
            workspaceId: tenant.workspaceId,
            batchId: oldBatchId,
            type: { in: ['DRAFT_ADDED', 'DRAFT_EDITED'] },
            AND: [
              { detail: { path: ['draftId'], equals: draftId } },
              { detail: { path: ['source'], not: Prisma.AnyNull } },
            ],
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        })) ??
        (await tx.outreachBatchEvent.findFirst({
          where: {
            workspaceId: tenant.workspaceId,
            batchId: oldBatchId,
            type: 'DRAFT_ADDED',
            detail: { path: ['draftId'], equals: draftId },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }));

      if (latestProofEvent) {
        await tx.outreachBatchEvent.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId: newBatch.id,
            actor: latestProofEvent.actor,
            type: latestProofEvent.type,
            createdAt: latestProofEvent.createdAt,
            detail: (latestProofEvent.detail ?? undefined) as Prisma.InputJsonValue | undefined,
          },
        });
      }

      const latestAttachmentEvent = await tx.outreachBatchEvent.findFirst({
        where: {
          workspaceId: tenant.workspaceId,
          batchId: oldBatchId,
          type: 'DRAFT_ATTACHMENTS_SET',
          detail: { path: ['draftId'], equals: draftId },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      if (latestAttachmentEvent) {
        await tx.outreachBatchEvent.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId: newBatch.id,
            actor: latestAttachmentEvent.actor,
            type: latestAttachmentEvent.type,
            createdAt: latestAttachmentEvent.createdAt,
            detail: (latestAttachmentEvent.detail ?? undefined) as Prisma.InputJsonValue | undefined,
          },
        });
      }

      await tx.outreachDraft.update({
        where: { id: draftId },
        data: { batchId: newBatch.id },
      });

      await tx.outreachBatchEvent.create({
        data: {
          workspaceId: tenant.workspaceId,
          batchId: oldBatchId,
          actor: tenant.userId,
          type: 'DRAFT_DETACHED',
          detail: { draftId, targetBatchId: newBatch.id },
        },
      });

      draftToBatch.set(draftId, newBatch.id);
      targetBatchIds.push(newBatch.id);
    }

    return { draftToBatch, targetBatchIds };
  }

  private normalizeDraftIds(rawIds: readonly string[]): string[] {
    const uniqueIds = [...new Set(rawIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) {
      invalid('VALIDATION_ERROR', '请至少勾选一封邮件');
    }
    if (uniqueIds.length > this.maxRecipients) {
      conflict(
        'OUTREACH_BATCH_SIZE_EXCEEDED',
        `单次最多勾选 ${this.maxRecipients} 封邮件，请分批发送`,
      );
    }
    if (uniqueIds.some((id) => !UUID_RE.test(id))) {
      invalid('VALIDATION_ERROR', 'draftIds 必须全部为有效 UUID');
    }
    return uniqueIds;
  }
}
