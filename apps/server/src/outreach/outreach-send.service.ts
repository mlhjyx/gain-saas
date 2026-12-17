import { dispatchableBatchScope, visibleBatch, visibleDraft, visibleDraftEvents } from './outreach-draft-access.js';
import { currentMarketingEvidence } from './outreach-marketing-evidence.js';
import type { ExactContact } from './outreach-eligibility.checker.js';
import { isRecoveryHeld } from '../shared/recovery-hold.js';
import { ReplyAdviceStore } from './reply-advice.store.js';
import {
  confirmedEvent, handoffEvidence, mismatch, receiptEvent, receiptFingerprint, requestedEvent,
  requireReviewer, settleStoppedBatches, type HandoffInput,
} from './outreach-handoff.js';
import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ContentEvidenceService, emailAction, emailAttachments } from '../content-evidence/content-evidence.service.js';
import { randomUUID } from 'node:crypto';
import { Prisma, type OutreachBatchApproval, type OutreachDraft, type OutreachSend } from '@prisma/client';
import { OutreachAuthorizationIssuer } from '../campaign/outreach-authorization.issuer.js';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { appendFollowupOutcome, linkOutcomeTouch, outcomeTouch } from '../followup/followup-outcome.service.js';
import { FollowupDraftEvidenceService } from '../followup/draft-evidence.service.js';
import { FollowupMailLinksService } from '../followup/mail-links.service.js';
import { requireServiceActor, type FollowupServiceActor } from '../followup/service-principals.service.js';
import { isOutreachServiceActor, requireOutreachUser } from './outreach-actor.js';
import { AuditService } from '../shared/audit.service.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { lockFollowupClass } from '../shared/followup-classification.js';
import { manualReplyFreezeDigest, hashDraftField, hashJson, hashOutreachDrafts, validOutreachSubject } from './outreach-content.js';
import {
  OUTREACH_DNC_CHECKER,
  type OutreachTenant,
} from './outreach-consent.service.js';
import { canonicalizeSuppressionChannel } from '@gain-saas/shared';
import {
  GLOBAL_SUPPRESSION_CHANGED,
  GLOBAL_SUPPRESSION_GATE_UNAVAILABLE,
  GLOBAL_SUPPRESSION_PENDING,
  inspectWorkspacePendingSuppressions,
  RECIPIENT_SUPPRESSION_PENDING,
  type ScopedSuppressionInspection,
} from './outreach-global-suppression.service.js';
import type { OutreachDncChecker } from './outreach-dnc.checker.js';
import {
  allowsEmailOutreach,
  ELIGIBILITY_DISABLED,
  OUTREACH_ELIGIBILITY_CHECKER,
  requiresEngineReview,
  type EngineEligibilityCatchAllPolicy,
  type EngineEligibilityResult,
  type EngineEligibilityState,
  type OutreachEligibilityChecker,
} from './outreach-eligibility.checker.js';
import { OutreachBounceWritebackService } from './outreach-bounce-writeback.service.js';
import {
  OutreachAuthorizationConsumer,
  type OutreachAuthorizationGrant,
} from './outreach-authorization.consumer.js';
import {
  evaluateEmailJurisdiction,
  normalizeCountry,
  outreachJurisdictionPolicy,
} from './outreach-jurisdiction.js';
import { lockOutreachBatch, lockOutreachContact, lockOutreachReplyStop } from './outreach-dispatch-lock.js';
import { OutreachExperimentsService } from './outreach-experiments.service.js';
import {
  OutreachFooterService,
  type ResolvedOutreachFooters,
  type SuggestedEngineAddressField,
  type UsPostalAddressSource,
} from './outreach-footer.service.js';
import { OutreachHealthService } from './outreach-health.service.js';
import { OutreachMailboxService } from './outreach-mailbox.service.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';
import { sendJobKey, type ClaimedSendJob } from './outreach-send-jobs.service.js';
import { OutreachSendGate } from './outreach-send.gate.js';
import { OutreachSendControls } from './outreach-send-controls.js';
import {
  isPermanentBounceCode,
  isSmtpBounceWritebackStep,
  OUTREACH_SANDBOX_MAILBOX,
  OUTREACH_TRANSPORT,
  smtpConfirmedNotSent,
  smtpFailureTelemetry,
  type OutreachMailMessage,
  type OutreachSmtpCredentials,
  type OutreachTransport,
} from './outreach-smtp.transport.js';
import { OutreachUnsubscribeService } from './outreach-unsubscribe.service.js';
import { RECIPIENT_REVIEW_HOLD } from './outreach-recipient-review.js';
import { heldReviewDrafts, reviewAddressKey } from './outreach-recipient-review.store.js';

const OPTED_OUT_CODE = 'OUTREACH_OPTED_OUT';

/** 预检里先于待核判定的既有码；交接前复查同样让它们优先，避免已有停联长期显示为待核。 */
function precedesReviewHold(code: string | undefined): string | undefined {
  return code === OPTED_OUT_CODE || code === 'OUTREACH_HOLDOUT' || code?.startsWith('OUTREACH_DNC_BLOCKED')
    ? code : undefined;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// SENT 也纳入校验：重试/续发时已发送的草稿仍必须带完整批准证据，跳过由台账决定。
const SENDABLE_DRAFT_STATUSES = new Set(['APPROVED', 'FAILED', 'SENT']);

function notFound(): never {
  throw new NotFoundException({
    error: { code: 'OUTREACH_BATCH_NOT_FOUND', message: '触达批次不存在' },
  });
}
function conflict(code: string, message: string): never {
  throw new ConflictException({ error: { code, message } });
}

function errorCodeOf(error: unknown, fallback: string): string {
  const code = (error as { response?: { error?: { code?: unknown } } })?.response?.error?.code;
  return typeof code === 'string' ? code : fallback;
}

function errorMessageOf(error: unknown, fallback: string): string {
  // Nest HttpException 的 .message 对对象响应恒为 "Conflict Exception"；具体原因在 response.error.message。
  const message = (error as { response?: { error?: { message?: unknown } } })?.response?.error
    ?.message;
  if (typeof message === 'string' && message) return message;
  return error instanceof Error && error.message ? error.message : fallback;
}

/** 仅对外暴露白名单跟进核验/制裁业务码与固定安全说明，绝不将未知内部 Error.message 写入可见事件。 */
function safeFollowupDeferReason(rawCode: string): { code: string; reason: string } {
  switch (rawCode) {
    case 'OUTREACH_SANCTIONS_HOLD':
      return {
        code: 'OUTREACH_SANCTIONS_HOLD',
        reason: '买家命中或疑似命中制裁名单（OFAC / EU FSF），已拦截发送，请在线索页核查制裁复核结论',
      };
    case 'OUTREACH_SANCTIONS_NOT_SCREENED':
      return {
        code: 'OUTREACH_SANCTIONS_NOT_SCREENED',
        reason: '买家尚未对照最新一期制裁名单完成核验，暂不发送，请稍后重试或联系平台运营重筛',
      };
    case 'FOLLOWUP_SOURCE_REQUIRED':
      return {
        code: 'FOLLOWUP_SOURCE_REQUIRED',
        reason: '草稿缺少有效的系统获客交付绑定，请核对来源后再发',
      };
    default:
      return {
        code: 'FOLLOWUP_DELIVERY_NOT_VERIFIED',
        reason: '无法确认交付与收件地址的归属或有效期，请核对后再发',
      };
  }
}

export interface OutreachSharedSendBudget {
  /** 单次多选点击共享的剩余发送上限（防止逐封调用绕过 OUTREACH_SEND_BATCH_LIMIT）。 */
  remainingBatchLimit: number;
  /** 按实际发件出口地址累计的半开熔断已投递/待确认数（防止逐封调用绕过 HALF_OPEN 限额）。 */
  halfOpenConsumedByScope: Map<string, number>;
}

function extractSnapshotLocation(snapshot: unknown): { city?: string | null; timeZone?: string | null } {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return {};
  const root = snapshot as Record<string, unknown>;
  const companyRef =
    root.company_ref && typeof root.company_ref === 'object' && !Array.isArray(root.company_ref)
      ? (root.company_ref as Record<string, unknown>)
      : null;
  const company =
    root.company && typeof root.company === 'object' && !Array.isArray(root.company)
      ? (root.company as Record<string, unknown>)
      : null;
  const pickStr = (...vals: unknown[]): string | null => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return null;
  };
  return {
    city: pickStr(companyRef?.city, company?.city, root.city),
    timeZone: pickStr(companyRef?.timezone, companyRef?.time_zone, company?.timezone, company?.time_zone),
  };
}

interface SendBatchOptions {
  claims?: readonly ClaimedSendJob[];
  signal?: AbortSignal;
  issueOnSend?: boolean;
  /** 仅针对批次内指定单封草稿执行发送（用于单行强制发送或重发）。 */
  draftId?: string;
  /** S-51 / S-52 + 人工单封免限：true 时跳过发送时段、星期与邮箱日/周/同域小时上限（自动队列始终为 false）。 */
  manualSingle?: boolean;
  /** 经管理员二次确认跳过收件国家非工作日/非发送时段限制（绝不跳过禁联/退订/制裁/审批）。 */
  overrideSendWindow?: boolean;
  /** 用户在发送窗口提示窗明确选择延缓推送的草稿列表（服务端无条件记为已顺延，本次绝不进入 SMTP）。 */
  deferDraftIds?: readonly string[];
  /** 多选统一发送时跨单封调用共享的限额与半开熔断计数。 */
  sharedBudget?: OutreachSharedSendBudget;
}

export interface OutreachSendSummary {
  batchId: string;
  status: string;
  sent: number;
  failed: number;
  skipped: number;
  /** 发送窗口外/同域限速顺延的封数（不写台账，草稿保持待发）。 */
  deferred: number;
  /** 影子模式（CAMPAIGN_EXECUTION_SHADOW）下只记录不投递的封数。 */
  shadowed: number;
  results: Array<{
    draftId: string;
    status: 'SENT' | 'FAILED' | 'SKIPPED' | 'DEFERRED' | 'SHADOWED';
    messageId?: string;
    error?: string;
    /** S-77：顺延后推算的下次可发时刻（ISO）。 */
    nextAttemptAt?: string;
  }>;
}

type SendEvidence = Awaited<ReturnType<FollowupDraftEvidenceService['verifySend']>> | null;

interface DraftPreflight {
  marketingEvidence?: 'consent' | 'purpose';
  checkedBuyerCompanyId?: string;
  skip?: {
    code: string;
    message: string;
    countryCode: string;
    jurisdictionPolicy: string;
  };
  /** S-02 / S-03：非拦截型合规提示（英国或国家不明）。 */
  advisoryCode?: 'JURISDICTION_UK_ADVISORY' | 'JURISDICTION_COUNTRY_UNKNOWN_ADVISORY';
  advisoryMessage?: string;
  /** 该法域要求的页脚行（US 物理地址 / FR 来源告知），发送时拼装。 */
  footerLines: string[];
  /** 引擎联系点核验四态（开启 OUTREACH_ENGINE_ELIGIBILITY_ENABLED 时填充，用于 catch-all 送达控量）。 */
  emailState?: EngineEligibilityState;
  /** 引擎返回的 catch-all 送达策略上限（可选，只收紧不放宽 SaaS env）。 */
  catchAllPolicy?: EngineEligibilityCatchAllPolicy | null;
}

interface PreflightDraft {
  subject: string;
  body: string;
  followupTouch?: { delivery: { engagement: { buyerCompanyId: string } } } | null;
  batchId: string;
  id: string;
  contactPointId: string | null;
  contactRef: string;
  recipientEmail: string;
  countryCode: string | null;
  companyName: string | null;
  city?: string | null;
  timeZone?: string | null;
}

/**
 * 触达发送执行器（M2 步 11-3，P4 首波扩展）。
 * 门序：总开关 → 批次状态 → 审批未过期且内容哈希一致 → 逐封已批准 → 单批规模
 * → SMTP 已配置 → 执行授权 v2（batchId/内容哈希/收件人集合/caps/schedule/jurisdiction）
 * → 退信/投诉熔断 → 法域同意门（DE/AT 无 OPT_IN 不发；US/FR 页脚必需）→ DNC（fail-closed）
 * → 控制面（信箱日/周上限、收件人当地窗口、同域限速）。
 * 批次级门（总开关/批次状态/审批与内容哈希/逐封批准/单批规模/SMTP/执行授权/熔断）
 * 任一不满足即整批拒绝（不发送任何一封）；逐封门（法域同意/DNC）不满足时该封 SKIPPED、
 * 其余照发；窗口/限速/信箱额度不满足时该封顺延（草稿保持待发，不写失败台账）。
 * `CAMPAIGN_EXECUTION_SHADOW=true`（默认）时只做全部门序校验与事件记录，不投递、不消费授权。
 */
export interface OutreachBatchPreflightSummary {
  batchId: string;
  status: string;
  totalDrafts: number;
  readyCount: number;
  skippedCount: number;
  windowBlockedCount: number;
  sanctionsBlockedCount: number;
  enterpriseApprovalRequired: boolean;
  quickConfirmAllowed: boolean;
  sendEnabled: boolean;
  shadowMode: boolean;
  mailbox: {
    ready: boolean;
    source: 'byo' | 'env' | 'sandbox' | 'none';
    address: string | null;
    authMode: string | null;
    error?: string;
  };
  health: {
    ok: boolean;
    error?: string;
  };
  footer?: {
    usPostalAddress: string | null;
    usPostalAddressSource: UsPostalAddressSource;
    suggestedUsPostalAddress: string | null;
    suggestedUsPostalAddressField: SuggestedEngineAddressField | null;
    needsUsPostalAddress: boolean;
    frSourceNoticeCustomized: boolean;
  };
  drafts: Array<{
    draftId: string;
    contactRef: string;
    countryCode: string | null;
    jurisdictionPolicy: string;
    allowed: boolean;
    skipCode?: string;
    skipMessage?: string;
    needsUsPostalAddress?: boolean;
    windowBlocked?: boolean;
    windowReasonKind?: 'non_workday' | 'outside_hours';
    windowLocalTime?: string;
    windowRange?: string;
    windowBlockReason?: string;
    sanctionsCode?: 'OUTREACH_SANCTIONS_HOLD' | 'OUTREACH_SANCTIONS_NOT_SCREENED';
    sanctionsMessage?: string;
    advisoryCode?: 'JURISDICTION_UK_ADVISORY' | 'JURISDICTION_COUNTRY_UNKNOWN_ADVISORY';
    advisoryMessage?: string;
    timezoneWarning?: string;
    footerLinesCount: number;
    footerLines?: string[];
  }>;
}

export interface OutreachEmailsPreflightSummary {
  totalDrafts: number;
  readyCount: number;
  skippedCount: number;
  windowBlockedCount: number;
  sanctionsBlockedCount: number;
  enterpriseApprovalRequired: boolean;
  sendEnabled: boolean;
  shadowMode: boolean;
  mailbox: OutreachBatchPreflightSummary['mailbox'];
  health: OutreachBatchPreflightSummary['health'];
  footer?: OutreachBatchPreflightSummary['footer'];
  drafts: Array<
    OutreachBatchPreflightSummary['drafts'][number] & {
      batchId: string;
      batchStatus: string;
      draftStatus: string;
    }
  >;
}

const BATCH_SEND_LOCK_TTL_MS = 10 * 60_000;
const HANDOFF_UNCONFIRMED = 'OUTREACH_HANDOFF_UNCONFIRMED';
const REAPPROVAL_REQUIRED = 'OUTREACH_REAPPROVAL_REQUIRED';

const CAPACITY_REASONS: Readonly<Record<string, string>> = {
  OUTREACH_CATCH_ALL_DOMAIN_DAILY_CAP: '该收件域今日通配邮箱名额已满，顺延到次日',
  OUTREACH_CATCH_ALL_MAILBOX_DAILY_CAP: '该发件信箱今日通配邮箱名额已满，顺延到次日',
  OUTREACH_MAILBOX_DAILY_CAP: '该发件信箱今日名额已满',
  OUTREACH_MAILBOX_WEEKLY_CAP: '该发件信箱本周名额已满',
  OUTREACH_MAILBOX_CHANGED: '发件信箱已变更或停用，请核对',
  OUTREACH_WINDOW_CLOSED: '当前不在收件人的当地发送时段',
  OUTREACH_DOMAIN_RATE_LIMITED: '该收件域已达到每小时上限',
};

type BatchSendLock = { token: string; mode: 'db' | 'memory' };

interface DraftDispatch {
  draft: OutreachDraft;
  previous?: OutreachSend;
  approval: OutreachBatchApproval;
  claim?: ClaimedSendJob;
}

type DispatchDecision =
  | { status: 'SKIPPED' | 'DEFERRED'; code: string; nextAttemptAt?: Date }
  | { status: 'PERMITTED'; sendId: string; jobId?: string; reservedAt: Date; message: OutreachMailMessage };

function needsHandoffReview(send: OutreachSend): boolean {
  return send.deliveryState === 'UNCONFIRMED' || (send.status === 'FAILED' && !send.deliveryState);
}

@Injectable()
export class OutreachSendService {
  static assertManualPermit(workspaceId: string, s: import('./manual-reply.types.js').State) {
    if (process.env.NODE_ENV !== 'test' || process.env.COMMUNICATION_MODE !== 'stub' ||
        process.env.COMMUNICATION_MAIL_LAB !== '1' || s.status !== 'UNCONFIRMED' ||
        !s.approvalId || !(s.expires > Date.now()) || s.attempt?.envelope.workspaceId !== workspaceId ||
        s.digest !== manualReplyFreezeDigest(workspaceId, s)) {
      throw new ConflictException('MANUAL_REPLY_CONFLICT');
    }
  }

  /** 仅在无 $queryRaw 的单测替身 Prisma 下退回进程内锁；真实 Postgres 一律走数据库行级租约锁。 */
  private readonly fallbackInFlight = new Set<string>();

  constructor(
    private readonly evidence: ContentEvidenceService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly gate: OutreachSendGate,
    @Inject(OUTREACH_TRANSPORT) private readonly transport: OutreachTransport,
    @Inject(OUTREACH_DNC_CHECKER) private readonly dnc: OutreachDncChecker,
    @Inject(OUTREACH_ELIGIBILITY_CHECKER) private readonly eligibility: OutreachEligibilityChecker,
    private readonly writeback: OutreachBounceWritebackService,
    private readonly unsubscribe: OutreachUnsubscribeService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly controls: OutreachSendControls,
    private readonly authorization: OutreachAuthorizationConsumer,
    private readonly authorizationIssuer: OutreachAuthorizationIssuer,
    private readonly mailboxes: OutreachMailboxService,
    private readonly health: OutreachHealthService,
    private readonly experiments: OutreachExperimentsService,
    @Optional() private readonly crypto?: PiiCryptoService,
    @Optional() private readonly followupDraft?: FollowupDraftEvidenceService,
    @Optional() private readonly followupMail?: FollowupMailLinksService,
    @Optional() private readonly footers?: OutreachFooterService,
    @Optional() private readonly replyAdvice?: ReplyAdviceStore,
  ) {}

  private async resolveFooters(
    tenant: OutreachTenant | FollowupServiceActor<'outreach_send'>,
    drafts: ReadonlyArray<{ id: string; recipientEmail: string; countryCode: string | null }>,
    options: { includeUsEngineLookup?: boolean } = {},
  ): Promise<ResolvedOutreachFooters> {
    if (this.footers) {
      return this.footers.resolveForDrafts(tenant as OutreachTenant, drafts, options);
    }
    const globalUs = this.config.OUTREACH_US_POSTAL_ADDRESS?.trim() || undefined;
    const globalFr = this.config.OUTREACH_FR_SOURCE_NOTICE?.trim() || undefined;
    return {
      usPostalAddress: globalUs,
      usPostalAddressSource: globalUs ? 'global_fallback' : 'missing',
      suggestedUsPostalAddress: null,
      suggestedUsPostalAddressField: null,
      frSourceNoticeTemplate: undefined,
      globalFrSourceNotice: globalFr,
      provenanceByDraftId: new Map(),
    };
  }

  private decryptDraftEmail(workspaceId: string, stored: string): string {
    if (!this.crypto) return stored;
    return this.crypto.decryptField(
      workspaceId,
      stored,
      OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL,
    );
  }

  private encryptSendEmail(workspaceId: string, email: string): string {
    if (!this.crypto) return email;
    return this.crypto.encryptField(
      workspaceId,
      email,
      OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL,
    );
  }

  isShadowMode(): boolean {
    return this.config.CAMPAIGN_EXECUTION_SHADOW !== false;
  }

  private async acquireBatchSendLock(
    tenant: OutreachTenant,
    batchId: string,
  ): Promise<BatchSendLock> {
    const supportsSqlLock = typeof (this.prisma as { $queryRaw?: unknown }).$queryRaw === 'function';
    if (!supportsSqlLock) {
      const lockKey = `${tenant.workspaceId}:${batchId}`;
      if (this.fallbackInFlight.has(lockKey)) {
        conflict('OUTREACH_BATCH_SEND_IN_PROGRESS', '该批次正在发送，请稍后刷新');
      }
      this.fallbackInFlight.add(lockKey);
      return { token: lockKey, mode: 'memory' };
    }

    const lockToken = randomUUID();
    const now = new Date();
    const lockUntil = new Date(now.getTime() + BATCH_SEND_LOCK_TTL_MS);
    const outcome = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`
        UPDATE public.outreach_batch
        SET send_lock_token = ${lockToken}::uuid,
            send_locked_until = ${lockUntil}
        WHERE id = ${batchId}::uuid
          AND workspace_id = ${tenant.workspaceId}::uuid
          AND (send_lock_token IS NULL OR send_locked_until <= ${now})
        RETURNING id
      `;
      if (rows.length > 0) return 'acquired' as const;
      const exists = await tx.outreachBatch.findFirst({
        where: { id: batchId, workspaceId: tenant.workspaceId },
        select: { id: true },
      });
      return exists ? ('locked' as const) : ('missing' as const);
    });
    if (outcome === 'missing') notFound();
    if (outcome === 'locked') {
      conflict('OUTREACH_BATCH_SEND_IN_PROGRESS', '该批次正在发送，请稍后刷新');
    }
    return { token: lockToken, mode: 'db' };
  }

  private async releaseBatchSendLock(
    tenant: OutreachTenant,
    batchId: string,
    lock: BatchSendLock,
  ): Promise<void> {
    if (lock.mode === 'memory') {
      this.fallbackInFlight.delete(lock.token);
      return;
    }
    await this.prisma
      .withWorkspace(tenant.workspaceId, (tx) =>
        tx.$executeRaw`
          UPDATE public.outreach_batch
          SET send_lock_token = NULL,
              send_locked_until = NULL
          WHERE id = ${batchId}::uuid
            AND workspace_id = ${tenant.workspaceId}::uuid
            AND send_lock_token = ${lock.token}::uuid
        `,
      )
      .catch(() => undefined);
  }

  /**
   * 批次发送前只读合规自动预检（M9-PR2）：
   * 汇总法域同意、US/FR 页脚、DNC（fail-closed）、退信/投诉熔断与 BYO/环境发信箱就绪度，
   * 供中小租户「自动预检 → 一键确认发送」快捷通道使用。
   */
  async preflightBatch(
    tenant: OutreachTenant,
    batchId: string,
    options: { mailboxId?: string; draftId?: string } = {},
  ): Promise<OutreachBatchPreflightSummary> {
    if (!UUID_RE.test(batchId)) notFound();
    const batch = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachBatch.findFirst({
        where: { workspaceId: tenant.workspaceId, id: batchId, ...visibleBatch(tenant) },
        include: {
          approvals: {
            where: { state: 'APPROVED' },
            orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }],
            select: { retryOfSendId: true, expiresAt: true, contentHash: true },
          },
          sends: { select: { id: true, draftId: true, status: true, deliveryState: true, attempt: true } },
          drafts: {
            where: { status: { not: 'REJECTED' }, ...visibleDraft(tenant) },
            orderBy: { createdAt: 'asc' },
            include: {
              followupTouch: {
                select: { delivery: { select: { qualifiedLead: { select: { snapshot: true } }, engagement: { select: { buyerCompanyId: true } } } } },
              },
            },
          },
        },
      }),
    );
    if (!batch) notFound();

    const decryptedDrafts = batch.drafts.map((draft) => {
      const loc = extractSnapshotLocation(draft.followupTouch?.delivery?.qualifiedLead?.snapshot);
      return {
        ...draft,
        recipientEmail: this.decryptDraftEmail(tenant.workspaceId, draft.recipientEmail),
        city: loc.city ?? null,
        timeZone: loc.timeZone ?? null,
      };
    });
    const targetDraftId = options.draftId?.trim();
    if (targetDraftId && !decryptedDrafts.some((draft) => draft.id === targetDraftId)) {
      throw new NotFoundException({
        error: { code: 'OUTREACH_DRAFT_NOT_FOUND', message: '批次内未找到指定邮件草稿' },
      });
    }
    const isSendPhase = batch.status === 'QUEUED' || batch.status === 'APPROVED';
    const candidateDrafts = targetDraftId
      ? decryptedDrafts.filter((draft) => draft.id === targetDraftId)
      : isSendPhase
        ? decryptedDrafts.filter((draft) => draft.status === 'APPROVED')
        : decryptedDrafts.filter((draft) => draft.status !== 'SENT' && draft.status !== 'SKIPPED');

    const now = new Date();
    const preferredMailboxId =
      options.mailboxId?.trim() || (batch as { mailboxId?: string | null }).mailboxId || null;
    const { mailboxInfo, healthOk, healthError } = await this.inspectPreflightEnvironment(
      tenant,
      preferredMailboxId,
      now,
    );

    // S-32：仅对显式声明参试（experimentId 非空）的批次应用实验留出。
    const experimentId = (batch as { experimentId?: string | null }).experimentId ?? null;
    let holdout = new Set<string>();
    if (experimentId !== null && candidateDrafts.length > 0) {
      try {
        holdout = await this.experiments.holdoutContactsForExperiment(
          tenant,
          experimentId,
          candidateDrafts.map((draft) => draft.contactRef),
        );
      } catch {
        throw new ServiceUnavailableException({
          error: {
            code: 'OUTREACH_HOLDOUT_UNAVAILABLE',
            message: '暂时无法核验参试实验留出组状态，暂停发送，请稍后重试',
          },
        });
      }
    }

    // 与旧的人工发送入口一致，按原批次范围判断单封，不按过滤后剩余的候选数判断。
    const manualSingle = Boolean(targetDraftId) || (batch.status === 'QUEUED' &&
      decryptedDrafts.filter((draft) => draft.status !== 'DRAFT' && draft.visibility === 'workspace').length === 1);
    const structuralBlock = this.preflightStructure(
      candidateDrafts.map((draft) => ({ ...draft, batch })), batch.sends, now, manualSingle, batch.contentHash,
    );
    const eligible = candidateDrafts.filter((draft) => !structuralBlock.has(draft.id));
    const preflightMap = await this.preflightDrafts(tenant, eligible, holdout);
    const sanctionsMap = await this.inspectDraftSanctionsFailClosed(tenant, eligible.map((draft) => draft.id));
    const draftVerdicts = candidateDrafts.map((draft) => {
      const block = structuralBlock.get(draft.id);
      if (block) return this.blockedPreflightVerdict(draft, block);
      return this.buildPreflightDraftVerdict(
        draft, preflightMap.get(draft.id)!, sanctionsMap.get(draft.id), now, Boolean(targetDraftId),
      );
    });
    const readyCount = draftVerdicts.filter((d) => d.allowed).length;
    const skippedCount = draftVerdicts.length - readyCount;
    const windowBlockedCount = draftVerdicts.filter((d) => d.windowBlocked === true).length;
    const sanctionsBlockedCount = draftVerdicts.filter((d) => Boolean(d.sanctionsCode)).length;
    const enterpriseApprovalRequired = Boolean(this.config.OUTREACH_ENTERPRISE_APPROVAL_REQUIRED);
    const needsUsPostalAddress = draftVerdicts.some((d) => d.needsUsPostalAddress === true);
    const hasAnyUsDraft =
      needsUsPostalAddress ||
      draftVerdicts.some((d) => (d.countryCode ?? '').trim().toUpperCase() === 'US');
    const resolvedFooterSummary = await this.resolveFooters(tenant, [], {
      includeUsEngineLookup: hasAnyUsDraft,
    });

    return {
      batchId: batch.id,
      status: batch.status,
      totalDrafts: draftVerdicts.length,
      readyCount,
      skippedCount,
      windowBlockedCount,
      sanctionsBlockedCount,
      enterpriseApprovalRequired,
      quickConfirmAllowed:
        !enterpriseApprovalRequired && batch.status === 'DRAFT' && readyCount > 0 && healthOk,
      sendEnabled: this.gate.enabled(),
      shadowMode: this.isShadowMode(),
      mailbox: mailboxInfo,
      health: { ok: healthOk, ...(healthError ? { error: healthError } : {}) },
      footer: {
        usPostalAddress: resolvedFooterSummary.usPostalAddress ?? null,
        usPostalAddressSource: resolvedFooterSummary.usPostalAddressSource,
        suggestedUsPostalAddress: resolvedFooterSummary.suggestedUsPostalAddress,
        suggestedUsPostalAddressField: resolvedFooterSummary.suggestedUsPostalAddressField,
        needsUsPostalAddress,
        frSourceNoticeCustomized: Boolean(resolvedFooterSummary.frSourceNoticeTemplate),
      },
      drafts: draftVerdicts,
    };
  }

  private preflightStructure(
    ordered: ReadonlyArray<OutreachDraft & Pick<PreflightDraft, 'followupTouch'> & {
      batch: {
        status: string;
        legacyHandoffUnconfirmed: boolean;
        approvals: readonly Pick<OutreachBatchApproval, 'retryOfSendId' | 'expiresAt' | 'contentHash'>[];
      };
    }>,
    sends: readonly Pick<OutreachSend, 'id' | 'draftId' | 'status' | 'deliveryState' | 'attempt'>[],
    now: Date,
    manualSingle: boolean,
    batchContentHash?: string | null,
  ) {
    // 整理历史发送记录，用于与真实执行器对齐的逐封资格判定（已发/待核回执/重试审批/审批过期）。
    // 旧数据缺少回执集合时，不能按空台账放行。
    const historyAvailable = Array.isArray(sends);
    const sendsByDraft = new Map<string, (typeof sends)[number][]>();
    for (const send of historyAvailable ? sends : []) {
      const list = sendsByDraft.get(send.draftId) ?? [];
      list.push(send);
      sendsByDraft.set(send.draftId, list);
    }

    const structuralBlock = new Map<string, { code: string; message: string }>();
    for (const draft of ordered) {
      if (!draft.followupTouch) {
        structuralBlock.set(draft.id, {
          code: 'FOLLOWUP_SOURCE_REQUIRED',
          message: '请先为草稿选择已采纳的买家线索和收件邮箱',
        });
        continue;
      }
      const draftSends = sendsByDraft.get(draft.id) ?? [];
      const hasUnconfirmed =
        !historyAvailable || draft.batch.legacyHandoffUnconfirmed ||
        draftSends.some(
          (s) => s.deliveryState === 'UNCONFIRMED' || (s.status === 'FAILED' && s.deliveryState === null),
        );
      if (hasUnconfirmed) {
        structuralBlock.set(draft.id, {
          code: 'OUTREACH_HANDOFF_UNCONFIRMED',
          message: '所选邮件包含交接结果待核对的记录，请先核对回执',
        });
        continue;
      }
      if (draft.contactReplyStopId) {
        structuralBlock.set(draft.id, {
          code: 'OUTREACH_REPLY_STOPPED',
          message: '该联系人已有回复，已停止自动外发',
        });
        continue;
      }
      if (draftSends.some((s) => s.status === 'SENT') || draft.status === 'SENT') {
        structuralBlock.set(draft.id, {
          code: 'OUTREACH_DRAFT_NOT_SENDABLE',
          message: '该邮件已发送，不能重复发送',
        });
        continue;
      }
      if (draft.status === 'SKIPPED' || draftSends.some((s) => s.status === 'SKIPPED')) {
        structuralBlock.set(draft.id, {
          code: 'OUTREACH_DRAFT_NOT_SENDABLE',
          message: '该邮件已被合规规则跳过，不可发送',
        });
        continue;
      }
      const isDraft = draft.batch.status === 'DRAFT' && draft.status === 'DRAFT';
      const isQueuedSendableStatus =
        draft.batch.status === 'QUEUED' && (draft.status === 'APPROVED' || draft.status === 'FAILED');
      if (!isDraft && !isQueuedSendableStatus) {
        structuralBlock.set(draft.id, {
          code: 'OUTREACH_DRAFT_NOT_SENDABLE',
          message: '该邮件当前状态不可直接发送，请刷新列表后确认',
        });
        continue;
      }
      if (isQueuedSendableStatus) {
        const latestSend = draftSends.reduce<(typeof draftSends)[number] | undefined>(
          (latest, row) => (!latest || row.attempt > latest.attempt ? row : latest),
          undefined,
        );
        const batchApproval = draft.batch.approvals.find((a) => !a.retryOfSendId);
        const activeApproval = latestSend
          ? draft.batch.approvals.find((a) => a.retryOfSendId === latestSend.id)
          : batchApproval;
        if (latestSend && (latestSend.deliveryState !== 'NOT_SENT' || !activeApproval)) {
          structuralBlock.set(draft.id, {
            code: 'OUTREACH_REAPPROVAL_REQUIRED',
            message: '失败邮件重发前需要有效的单封重发批准',
          });
          continue;
        }
        // 旧批次有完整的冻结摘要。人工单封仅豁免时效，不能豁免审批记录及内容匹配。
        if (batchContentHash !== undefined) {
          if (!batchContentHash || batchApproval?.contentHash !== batchContentHash ||
              activeApproval?.contentHash !== batchContentHash) {
            structuralBlock.set(draft.id, {
              code: 'OUTREACH_APPROVAL_CHANGED',
              message: '当前邮件与批准内容不一致，请重新核对批准',
            });
            continue;
          }
          if (draft.status !== 'APPROVED' || !draft.approvedAt || !draft.approvedBy ||
              draft.contentHash !== batchContentHash) {
            structuralBlock.set(draft.id, {
              code: 'OUTREACH_DRAFT_NOT_APPROVED',
              message: '草稿未获批准或批准已失效',
            });
            continue;
          }
        }
        if (!activeApproval || (!manualSingle && activeApproval.expiresAt.getTime() <= now.getTime())) {
          structuralBlock.set(draft.id, {
            code: 'OUTREACH_APPROVAL_EXPIRED',
            message: '批准已过期，需重新确认或审批后才能发送',
          });
          continue;
        }
      }
    }
    return structuralBlock;
  }

  /**
   * 跨单封/多封已勾选邮件的发送前只读合规预检：
   * 复用与 preflightBatch / sendBatch 完全一致的工作空间分类、逐出口信箱与熔断、逐封可发资格
   * （来源/回执/回复停发/历史已发/审批有效期）、法域同意、DNC、实验 holdout（fail-closed）、
   * 实时制裁核验（fail-closed）与目标国家发送窗口评估。
   */
  async preflightDraftSelection(
    tenant: OutreachTenant,
    draftIds: readonly string[],
    options: { mailboxId?: string; manualSingle?: boolean } = {},
  ): Promise<OutreachEmailsPreflightSummary> {
    const uniqueIds = [...new Set(draftIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0 || uniqueIds.some((id) => !UUID_RE.test(id))) {
      throw new NotFoundException({
        error: { code: 'OUTREACH_DRAFT_NOT_FOUND', message: '未找到指定邮件草稿' },
      });
    }

    const { rows, sends, followupClass } = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const [draftRows, sendRows, wsClass] = await Promise.all([
        tx.outreachDraft.findMany({
          where: {
            workspaceId: tenant.workspaceId,
            id: { in: uniqueIds },
            ...visibleDraft(tenant),
          },
          include: {
            batch: {
              select: {
                id: true,
                status: true,
                campaignId: true,
                experimentId: true,
                mailboxId: true,
                legacyHandoffUnconfirmed: true,
                approvals: {
                  where: { state: 'APPROVED' },
                  orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }],
                  select: { id: true, retryOfSendId: true, expiresAt: true, contentHash: true },
                },
              },
            },
            followupTouch: {
              select: {
                id: true,
                delivery: { select: { qualifiedLead: { select: { snapshot: true } }, engagement: { select: { buyerCompanyId: true } } } },
              },
            },
          },
        }),
        tx.outreachSend.findMany({
          where: { workspaceId: tenant.workspaceId, draftId: { in: uniqueIds } },
          select: { id: true, draftId: true, attempt: true, status: true, deliveryState: true },
        }),
        tx.followupWorkspaceClass.findUnique({ where: { workspaceId: tenant.workspaceId } }),
      ]);
      return { rows: draftRows, sends: sendRows, followupClass: wsClass };
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    if (byId.size !== uniqueIds.length) {
      throw new NotFoundException({
        error: { code: 'OUTREACH_DRAFT_NOT_FOUND', message: '部分所选邮件不存在或已删除' },
      });
    }

    const ordered = uniqueIds.map((id) => {
      const row = byId.get(id)!;
      const loc = extractSnapshotLocation(row.followupTouch?.delivery?.qualifiedLead?.snapshot);
      return {
        ...row,
        recipientEmail: this.decryptDraftEmail(tenant.workspaceId, row.recipientEmail),
        city: loc.city ?? null,
        timeZone: loc.timeZone ?? null,
      };
    });

    const requestedMailboxId = options.mailboxId?.trim() || null;
    if (requestedMailboxId) {
      for (const row of ordered) {
        if (
          row.batch.status !== 'DRAFT' &&
          row.batch.mailboxId &&
          row.batch.mailboxId !== requestedMailboxId
        ) {
          conflict('OUTREACH_MAILBOX_CHANGED', '已批准进入队列的邮件已绑定发件信箱，不能更换为其他信箱');
        }
      }
    }

    const now = new Date();
    let mailboxInfo: OutreachBatchPreflightSummary['mailbox'];
    let healthOk = true;
    let healthError: string | undefined;

    if (!followupClass || followupClass.dataClass === 'unclassified') {
      mailboxInfo = {
        ready: false,
        source: 'none',
        address: null,
        authMode: null,
        error: '工作空间分类待核实，暂停发送',
      };
      healthOk = false;
      healthError = '工作空间分类待核实，暂停发送';
    } else if (followupClass.dataClass !== 'live') {
      // 测试/沙盒空间使用本地测试出口，不能误按生产 SMTP 配置阻断或误放行。
      try {
        this.transport.ensureConfigured(undefined, true);
        mailboxInfo = {
          ready: true,
          source: 'sandbox',
          address: OUTREACH_SANDBOX_MAILBOX,
          authMode: null,
        };
      } catch (err) {
        mailboxInfo = {
          ready: false,
          source: 'sandbox',
          address: OUTREACH_SANDBOX_MAILBOX,
          authMode: null,
          error: err instanceof Error ? err.message : '未启用本地测试收件箱，拒绝发送',
        };
      }
      try {
        await this.controls.assertHealthy(tenant, now, {
          mailboxAddress: OUTREACH_SANDBOX_MAILBOX,
          domain: OUTREACH_SANDBOX_MAILBOX.split('@')[1],
        });
        await this.health.assertBatchAllowed(tenant, {
          mailboxAddress: OUTREACH_SANDBOX_MAILBOX,
          domain: OUTREACH_SANDBOX_MAILBOX.split('@')[1],
        });
      } catch (err) {
        healthOk = false;
        healthError = errorMessageOf(err, '发信健康度熔断中');
      }
    } else {
      // 生产空间：按每封邮件实际生效的发件箱去重逐一检查，绝不把多个不同邮箱折叠成默认邮箱。
      const effectiveMailboxIds = [
        ...new Set(
          ordered.map((row) =>
            row.batch.status === 'DRAFT'
              ? (requestedMailboxId ?? row.batch.mailboxId ?? null)
              : (row.batch.mailboxId ?? null),
          ),
        ),
      ];
      let firstReadyMailbox: OutreachBatchPreflightSummary['mailbox'] | null = null;
      let firstFailedMailbox: OutreachBatchPreflightSummary['mailbox'] | null = null;
      for (const mbId of effectiveMailboxIds) {
        const envCheck = await this.inspectPreflightEnvironment(tenant, mbId, now);
        if (!envCheck.mailboxInfo.ready && !firstFailedMailbox) {
          firstFailedMailbox = envCheck.mailboxInfo;
        } else if (envCheck.mailboxInfo.ready && !firstReadyMailbox) {
          firstReadyMailbox = envCheck.mailboxInfo;
        }
        if (!envCheck.healthOk && healthOk) {
          healthOk = false;
          healthError = envCheck.healthError;
        }
      }
      mailboxInfo =
        firstFailedMailbox ??
        firstReadyMailbox ?? {
          ready: false,
          source: 'none',
          address: null,
          authMode: null,
          error: '尚未配置可用发信箱',
        };
    }

    const structuralBlock = this.preflightStructure(ordered, sends, now, options.manualSingle === true);
    const eligibleForCompliance = ordered.filter((draft) => !structuralBlock.has(draft.id));

    // S-32：仅对显式参试（experimentId 非空）的批次核查实验留出组；独立人工任务与非参试批次不触发留出。
    const holdoutByExperiment = new Map<string, Set<string>>();
    const holdoutFailedExperiments = new Set<string>();
    const refsByExperiment = new Map<string, string[]>();
    for (const draft of eligibleForCompliance) {
      const expId = draft.batch.experimentId;
      if (!expId) continue;
      const list = refsByExperiment.get(expId) ?? [];
      list.push(draft.contactRef);
      refsByExperiment.set(expId, list);
    }
    await Promise.all(
      [...refsByExperiment.entries()].map(async ([experimentId, refs]) => {
        try {
          const set = await this.experiments.holdoutContactsForExperiment(tenant, experimentId, refs);
          holdoutByExperiment.set(experimentId, set);
        } catch {
          // fail-closed：参试任务的留出组查询失败时绝不按空集合放行。
          holdoutFailedExperiments.add(experimentId);
        }
      }),
    );

    const preflightMap = new Map<string, DraftPreflight>();
    const complianceDrafts = eligibleForCompliance.filter(
      (draft) => !draft.batch.experimentId || !holdoutFailedExperiments.has(draft.batch.experimentId),
    );
    if (complianceDrafts.length > 0) {
      const holdoutUnion = new Set<string>();
      const boundByExperiment = new Map<string, typeof complianceDrafts>();
      for (const draft of complianceDrafts) {
        const key = draft.batch.experimentId ?? '__none__';
        const group = boundByExperiment.get(key) ?? [];
        group.push(draft);
        boundByExperiment.set(key, group);
      }
      for (const [key, group] of boundByExperiment.entries()) {
        const groupHoldout = key === '__none__' ? holdoutUnion : (holdoutByExperiment.get(key) ?? holdoutUnion);
        const partial = await this.preflightDrafts(tenant, group, groupHoldout);
        for (const [id, verdict] of partial.entries()) preflightMap.set(id, verdict);
      }
    }

    const sanctionsMap = await this.inspectDraftSanctionsFailClosed(
      tenant,
      eligibleForCompliance.map((draft) => draft.id),
    );
    const isManualSingle = options.manualSingle === true;

    const draftVerdicts = ordered.map((draft) => {
      const blocked = structuralBlock.get(draft.id);
      if (blocked) {
        return {
          ...this.blockedPreflightVerdict(draft, blocked),
          batchId: draft.batch.id,
          batchStatus: draft.batch.status,
          draftStatus: draft.status,
        };
      }
      if (draft.batch.experimentId && holdoutFailedExperiments.has(draft.batch.experimentId)) {
        const policy = outreachJurisdictionPolicy(draft.countryCode, {
          companyName: draft.companyName,
        });
        const sanctionsIssue = sanctionsMap.get(draft.id);
        return {
          draftId: draft.id,
          batchId: draft.batch.id,
          batchStatus: draft.batch.status,
          draftStatus: draft.status,
          contactRef: draft.contactRef,
          countryCode: draft.countryCode,
          jurisdictionPolicy: policy,
          allowed: false,
          skipCode: 'OUTREACH_HOLDOUT_UNAVAILABLE',
          skipMessage: '暂时无法核验参试实验留出组状态，暂停发送，请稍后重试',
          ...(sanctionsIssue
            ? { sanctionsCode: sanctionsIssue.code, sanctionsMessage: sanctionsIssue.message }
            : {}),
          footerLinesCount: 0,
        };
      }
      const verdict = this.buildPreflightDraftVerdict(
        draft,
        preflightMap.get(draft.id)!,
        sanctionsMap.get(draft.id),
        now,
        isManualSingle,
      );
      return {
        ...verdict,
        batchId: draft.batch.id,
        batchStatus: draft.batch.status,
        draftStatus: draft.status,
      };
    });

    const readyCount = draftVerdicts.filter((d) => d.allowed).length;
    const skippedCount = draftVerdicts.length - readyCount;
    const windowBlockedCount = draftVerdicts.filter((d) => d.windowBlocked === true).length;
    const sanctionsBlockedCount = draftVerdicts.filter((d) => Boolean(d.sanctionsCode)).length;
    const enterpriseApprovalRequired = Boolean(this.config.OUTREACH_ENTERPRISE_APPROVAL_REQUIRED);
    const needsUsPostalAddress = draftVerdicts.some((d) => d.needsUsPostalAddress === true);
    const hasAnyUsDraft =
      needsUsPostalAddress ||
      draftVerdicts.some((d) => (d.countryCode ?? '').trim().toUpperCase() === 'US');
    const resolvedFooterSummary = await this.resolveFooters(tenant, [], {
      includeUsEngineLookup: hasAnyUsDraft,
    });

    return {
      totalDrafts: draftVerdicts.length,
      readyCount,
      skippedCount,
      windowBlockedCount,
      sanctionsBlockedCount,
      enterpriseApprovalRequired,
      sendEnabled: this.gate.enabled(),
      shadowMode: this.isShadowMode(),
      mailbox: mailboxInfo,
      health: { ok: healthOk, ...(healthError ? { error: healthError } : {}) },
      footer: {
        usPostalAddress: resolvedFooterSummary.usPostalAddress ?? null,
        usPostalAddressSource: resolvedFooterSummary.usPostalAddressSource,
        suggestedUsPostalAddress: resolvedFooterSummary.suggestedUsPostalAddress,
        suggestedUsPostalAddressField: resolvedFooterSummary.suggestedUsPostalAddressField,
        needsUsPostalAddress,
        frSourceNoticeCustomized: Boolean(resolvedFooterSummary.frSourceNoticeTemplate),
      },
      drafts: draftVerdicts,
    };
  }

  private async inspectPreflightEnvironment(
    tenant: OutreachTenant,
    preferredMailboxId: string | null,
    now: Date,
  ): Promise<{
    mailboxInfo: OutreachBatchPreflightSummary['mailbox'];
    healthOk: boolean;
    healthError?: string;
  }> {
    const byoMailbox = this.mailboxes.findActiveByoMailbox
      ? await this.mailboxes.findActiveByoMailbox(tenant.workspaceId, preferredMailboxId).catch(() => null)
      : null;

    let mailboxInfo: OutreachBatchPreflightSummary['mailbox'];
    let healthAddress = this.config.OUTREACH_SMTP_FROM_ADDRESS;
    if (
      byoMailbox &&
      (byoMailbox as { credentialsCiphertext?: string | null }).credentialsCiphertext &&
      (byoMailbox as { smtpHost?: string | null }).smtpHost
    ) {
      healthAddress = byoMailbox.address;
      if (byoMailbox.state !== 'ACTIVE') {
        mailboxInfo = {
          ready: false,
          source: 'byo',
          address: byoMailbox.address,
          authMode: (byoMailbox as { authMode?: string }).authMode ?? 'password',
          error: `发件信箱 ${byoMailbox.address} 处于 ${byoMailbox.state}`,
        };
      } else {
        mailboxInfo = {
          ready: true,
          source: 'byo',
          address: byoMailbox.address,
          authMode: (byoMailbox as { authMode?: string }).authMode ?? 'password',
        };
      }
    } else {
      try {
        this.transport.ensureConfigured();
        mailboxInfo = {
          ready: true,
          source: 'env',
          address: this.config.OUTREACH_SMTP_FROM_ADDRESS ?? null,
          authMode: 'password',
        };
      } catch (err) {
        mailboxInfo = {
          ready: false,
          source: 'none',
          address: byoMailbox?.address ?? null,
          authMode: null,
          error: err instanceof Error ? err.message : '尚未配置可用发信箱',
        };
      }
    }

    let healthOk = true;
    let healthError: string | undefined;
    try {
      await this.controls.assertHealthy(tenant, now, {
        mailboxAddress: healthAddress,
        domain: healthAddress?.split('@')[1],
      });
      await this.health.assertBatchAllowed(tenant, {
        mailboxAddress: healthAddress,
        domain: healthAddress?.split('@')[1],
      });
    } catch (err) {
      healthOk = false;
      healthError = errorMessageOf(err, '发信健康度熔断中');
    }

    return { mailboxInfo, healthOk, healthError };
  }

  private async inspectDraftSanctionsFailClosed(
    tenant: OutreachTenant,
    activeDraftIds: readonly string[],
  ): Promise<
    Map<string, { code: 'OUTREACH_SANCTIONS_HOLD' | 'OUTREACH_SANCTIONS_NOT_SCREENED'; message: string }>
  > {
    const sanctionsMap = new Map<
      string,
      { code: 'OUTREACH_SANCTIONS_HOLD' | 'OUTREACH_SANCTIONS_NOT_SCREENED'; message: string }
    >();
    if (activeDraftIds.length === 0) return sanctionsMap;
    if (!this.followupDraft) {
      // fail-closed：制裁核验服务缺失时绝不当作清白放行。
      for (const id of activeDraftIds) {
        sanctionsMap.set(id, {
          code: 'OUTREACH_SANCTIONS_NOT_SCREENED',
          message: '制裁核验服务当前未就绪，暂不发送，请稍后重试或联系平台运营核查',
        });
      }
      return sanctionsMap;
    }
    try {
      return await this.followupDraft.inspectDraftSanctions(tenant, activeDraftIds);
    } catch {
      // fail-closed：实时制裁预检异常绝不当作已放行。
      for (const id of activeDraftIds) {
        sanctionsMap.set(id, {
          code: 'OUTREACH_SANCTIONS_NOT_SCREENED',
          message: '暂时无法取得最新制裁名单核验结果，暂不发送，请稍后重试或联系平台运营核查',
        });
      }
      return sanctionsMap;
    }
  }

  private blockedPreflightVerdict(
    draft: PreflightDraft,
    block: { code: string; message: string },
  ): OutreachBatchPreflightSummary['drafts'][number] {
    return {
      draftId: draft.id,
      contactRef: draft.contactRef,
      countryCode: draft.countryCode,
      jurisdictionPolicy: outreachJurisdictionPolicy(draft.countryCode, { companyName: draft.companyName }),
      allowed: false,
      skipCode: block.code,
      skipMessage: block.message,
      footerLinesCount: 0,
    };
  }

  private buildPreflightDraftVerdict(
    draft: PreflightDraft,
    plan: DraftPreflight,
    sanctionsFromFollowup:
      | { code: 'OUTREACH_SANCTIONS_HOLD' | 'OUTREACH_SANCTIONS_NOT_SCREENED'; message: string }
      | undefined,
    now: Date,
    manualSingle = false,
  ): OutreachBatchPreflightSummary['drafts'][number] {
    const policy = outreachJurisdictionPolicy(draft.countryCode, {
      companyName: draft.companyName,
    });
    const skipSanctions =
      plan.skip?.code === 'OUTREACH_SANCTIONS_HOLD' ||
      plan.skip?.code === 'OUTREACH_SANCTIONS_NOT_SCREENED'
        ? {
            code: plan.skip.code as 'OUTREACH_SANCTIONS_HOLD' | 'OUTREACH_SANCTIONS_NOT_SCREENED',
            message: plan.skip.message,
          }
        : undefined;
    const sanctionsIssue = sanctionsFromFollowup ?? skipSanctions;
    // S-50 + S-51 / S-52：优先按城市时区评估窗口；人工单封发送不受发送时段与星期限制。
    const windowCheck = !plan.skip && !sanctionsIssue && !manualSingle
      ? this.controls.checkSendWindow(draft.countryCode, now, {
          city: draft.city,
          timeZone: draft.timeZone,
        })
      : null;
    return {
      draftId: draft.id,
      contactRef: draft.contactRef,
      countryCode: draft.countryCode,
      jurisdictionPolicy: plan.skip?.jurisdictionPolicy ?? policy,
      allowed: !plan.skip && !sanctionsIssue,
      ...(plan.skip
        ? {
            skipCode: plan.skip.code,
            skipMessage: plan.skip.message,
            ...(plan.skip.code === 'JURISDICTION_US_POSTAL_ADDRESS_REQUIRED'
              ? { needsUsPostalAddress: true }
              : {}),
          }
        : {}),
      ...(plan.advisoryCode
        ? { advisoryCode: plan.advisoryCode, advisoryMessage: plan.advisoryMessage }
        : {}),
      ...(windowCheck?.warning ? { timezoneWarning: windowCheck.warning } : {}),
      ...(windowCheck && !windowCheck.allowed
        ? {
            windowBlocked: true,
            ...(windowCheck.reasonKind ? { windowReasonKind: windowCheck.reasonKind } : {}),
            ...(windowCheck.localTime ? { windowLocalTime: windowCheck.localTime } : {}),
            ...(windowCheck.windowRange ? { windowRange: windowCheck.windowRange } : {}),
            windowBlockReason: windowCheck.reason,
          }
        : {}),
      ...(sanctionsIssue
        ? { sanctionsCode: sanctionsIssue.code, sanctionsMessage: sanctionsIssue.message }
        : {}),
      footerLinesCount: plan.footerLines.length,
      footerLines: plan.footerLines,
    };
  }

  sendBatch(
    tenant: OutreachTenant | FollowupServiceActor<'outreach_send'>,
    batchId: string,
    claims?: readonly ClaimedSendJob[],
    signal?: AbortSignal,
  ): Promise<OutreachSendSummary> {
    // 自动任务（worker）永远不豁免发送时段、星期和信箱/收件域限额。
    return this.runSendBatch(tenant, batchId, { claims, signal, manualSingle: false });
  }

  sendManually(
    tenant: OutreachTenant,
    batchId: string,
    options: {
      draftId?: string;
      manualSingle?: boolean;
      overrideSendWindow?: boolean;
      deferDraftIds?: readonly string[];
      sharedBudget?: OutreachSharedSendBudget;
    } = {},
  ): Promise<OutreachSendSummary> {
    return this.runSendBatch(tenant, batchId, {
      issueOnSend: true,
      ...(options.draftId ? { draftId: options.draftId } : {}),
      ...(options.manualSingle !== undefined ? { manualSingle: options.manualSingle } : {}),
      ...(options.overrideSendWindow ? { overrideSendWindow: true } : {}),
      ...(options.deferDraftIds?.length ? { deferDraftIds: [...options.deferDraftIds] } : {}),
      ...(options.sharedBudget ? { sharedBudget: options.sharedBudget } : {}),
    });
  }

  private async runSendBatch(
    tenant: OutreachTenant | FollowupServiceActor<'outreach_send'>,
    batchId: string,
    options: SendBatchOptions,
  ): Promise<OutreachSendSummary> {
    if (isOutreachServiceActor(tenant)) {
      const actor = tenant;
      if (!options.claims?.length || options.issueOnSend ||
          options.claims.some(job => job.workspaceId !== actor.workspaceId || job.batchId !== batchId)) {
        conflict('OUTREACH_JOB_SCOPE_MISMATCH', '后台发送必须绑定当前空间和批次的已认领作业');
      }
      await this.prisma.withWorkspace(actor.workspaceId, tx => requireServiceActor(tx, actor, 'outreach_send'));
      tenant = { workspaceId: actor.workspaceId, userId: actor.principalId, role: 'member', senderActor: actor };
    } else {
      requireOutreachUser(tenant);
    }
    if (!UUID_RE.test(batchId)) notFound();
    options.signal?.throwIfAborted();

    if (isRecoveryHeld(tenant.workspaceId)) {
      return { batchId, status: 'RECOVERY_HOLD', sent: 0, failed: 0, skipped: 0, deferred: 0, shadowed: 0, results: [] };
    }
    const allowed = await this.prisma.withWorkspace(tenant.workspaceId, tx =>
      tx.outreachBatch.findFirst({
        where: {
          workspaceId: tenant.workspaceId,
          id: batchId,
          ...dispatchableBatchScope,
          AND: { drafts: { some: { visibility: 'workspace', status: { notIn: ['DRAFT', 'REJECTED'] } } } },
        },
        select: { id: true },
      }),
    );
    if (!allowed) notFound();
    const lock = await this.acquireBatchSendLock(tenant, batchId);
    try {
      return await this.doSendBatch(tenant, batchId, lock, options);
    } finally {
      await this.releaseBatchSendLock(tenant, batchId, lock);
    }
  }

  private async doSendBatch(
    tenant: OutreachTenant,
    batchId: string,
    lock: BatchSendLock,
    {
      claims,
      signal,
      issueOnSend,
      draftId: targetDraftId,
      manualSingle,
      overrideSendWindow,
      deferDraftIds,
      sharedBudget,
    }: SendBatchOptions,
  ): Promise<OutreachSendSummary> {
    if (overrideSendWindow && tenant.role !== 'admin') {
      conflict('OUTREACH_WINDOW_OVERRIDE_FORBIDDEN', '仅工作空间管理员可确认跳过发送时间窗限制');
    }
    const effectiveOverrideSendWindow = overrideSendWindow === true;
    const deferDraftIdList = [...new Set(deferDraftIds ?? [])];
    const deferDraftIdSet = new Set(deferDraftIdList);
    if (effectiveOverrideSendWindow && deferDraftIdSet.size > 0) {
      conflict('VALIDATION_ERROR', '不能同时指定跳过发送窗口与延缓推送列表');
    }
    const auditContext: Record<string, unknown> = {
      ...(targetDraftId ? { targetDraftId } : {}),
      ...(effectiveOverrideSendWindow ? { overrideSendWindow: true } : {}),
      ...(deferDraftIdList.length > 0 ? { deferDraftIds: deferDraftIdList } : {}),
    };
    const reject = (
      code: string,
      message: string,
      status: 'conflict' | 'unavailable' = 'conflict',
    ): Promise<never> => this.rejectBatch(tenant, batchId, code, message, status, auditContext);
    signal?.throwIfAborted();
    const batch = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachBatch.findFirst({
        where: { workspaceId: tenant.workspaceId, id: batchId, ...dispatchableBatchScope },
        include: {
          drafts: {
            where: { visibility: 'workspace', status: { notIn: ['REJECTED', 'DRAFT'] } },
            orderBy: { createdAt: 'asc' },
            include: {
              followupTouch: {
                select: { delivery: { select: { qualifiedLead: { select: { snapshot: true } }, engagement: { select: { buyerCompanyId: true } } } } },
              },
            },
          },
          approvals: {
            where: { state: 'APPROVED' },
            orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }],
          },
          sends: true,
        },
      }),
    );
    if (!batch) notFound();
    const locationByDraftId = new Map<string, { city?: string | null; timeZone?: string | null }>();
    const decryptedDrafts = batch.drafts.map((draft) => {
      locationByDraftId.set(draft.id, extractSnapshotLocation(draft.followupTouch?.delivery?.qualifiedLead?.snapshot));
      return {
        ...draft,
        recipientEmail: this.decryptDraftEmail(tenant.workspaceId, draft.recipientEmail),
      };
    });
    const validDraftIds = new Set(decryptedDrafts.map((draft) => draft.id));
    if (targetDraftId && !validDraftIds.has(targetDraftId)) {
      throw new NotFoundException({
        error: { code: 'OUTREACH_DRAFT_NOT_FOUND', message: '批次内未找到指定邮件草稿' },
      });
    }
    for (const id of deferDraftIdList) {
      if (!validDraftIds.has(id)) {
        throw new NotFoundException({
          error: { code: 'OUTREACH_DRAFT_NOT_FOUND', message: '批次内未找到指定延缓草稿' },
        });
      }
    }
    if (isRecoveryHeld(tenant.workspaceId)) {
      const results = batch.drafts.filter(draft => (!targetDraftId || targetDraftId === draft.id) &&
        draft.status === 'APPROVED').map(draft => ({
          draftId: draft.id, status: 'DEFERRED' as const, error: 'RECOVERY_HOLD',
        }));
      return { batchId, status: batch.status, sent: 0, failed: 0, skipped: 0, deferred: results.length, shadowed: 0, results };
    }
    // 管理员发起跳过发送窗口的强发请求：进入任何判定/拒绝前先落持久化事件与审计，确保被拒请求也可完整追溯。
    if (effectiveOverrideSendWindow) {
      await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
        tx.outreachBatchEvent.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId,
            type: 'SEND_WINDOW_OVERRIDE_REQUESTED',
            actor: tenant.userId,
            detail: auditContext as Prisma.InputJsonValue,
          },
        }),
      );
      await this.audit.record({
        realm: tenant.senderActor ? 'service' : 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'outreach.batch.send_override_requested',
        target: batchId,
        detail: auditContext,
      });
    }

    try {
      this.gate.assertEnabled();
    } catch (error) {
      await reject(
        'OUTREACH_SEND_DISABLED',
        error instanceof Error ? error.message : '发送通道未开启',
        'conflict',
      );
    }

    if (batch.status === 'SENT') {
      await reject('OUTREACH_BATCH_ALREADY_SENT', '该批次已发送，不能重复发送');
    }
    if (batch.status === 'COMPLETED') {
      await reject('OUTREACH_BATCH_ALREADY_COMPLETED', '该批次已处理完毕，不能重复发送');
    }
    if (batch.status !== 'QUEUED') {
      await reject('OUTREACH_BATCH_NOT_QUEUED', '只有已批准进入待发队列的批次可以发送');
    }
    if (decryptedDrafts.length === 0) {
      await reject('OUTREACH_BATCH_EMPTY', '批次内没有草稿');
    }

    if (batch.legacyHandoffUnconfirmed) {
      await reject('OUTREACH_LEGACY_HANDOFF_UNCONFIRMED', '旧授权用量缺少逐封台账，需核对后处理');
    }
    // E 组（S-25/S-51/S-52）：人工单封豁免提前判定（仅非 worker 队列且明确单封人工触发，多封或后台作业一律为 false）。
    const effectiveManualSingle =
      !claims?.length &&
      (manualSingle === true ||
        (manualSingle === undefined &&
          issueOnSend === true &&
          (Boolean(targetDraftId) || decryptedDrafts.length === 1)));

    const approval = batch.approvals.find((row) => !row.retryOfSendId);
    if (!approval || !batch.contentHash || approval.contentHash !== batch.contentHash) {
      await reject('OUTREACH_APPROVAL_MISSING', '批次缺少与当前内容匹配的批准，拒绝发送');
    }
    if (!effectiveManualSingle && batch.approvals.every((row) => row.expiresAt.getTime() <= Date.now())) {
      await reject('OUTREACH_APPROVAL_EXPIRED', '批准已过期，需重新提交审批后才能发送');
    }
    if (hashOutreachDrafts(decryptedDrafts) !== batch.contentHash) {
      await reject('OUTREACH_CONTENT_CHANGED', '批次内容与批准时不一致，拒绝发送');
    }

    for (const draft of decryptedDrafts) {
      // 已按退订/DNC 跳过的草稿不再参与发送，也不再要求重新批准。
      if (draft.status === 'SKIPPED') continue;
      if (!validOutreachSubject(draft.subject)) {
        await reject('OUTREACH_CONTENT_CHANGED', '主题格式无效，请修改后重新审批');
      }
      if (
        !SENDABLE_DRAFT_STATUSES.has(draft.status) ||
        !draft.approvedBy ||
        !draft.approvedAt ||
        draft.contentHash !== batch.contentHash
      ) {
        await reject(
          'OUTREACH_DRAFT_NOT_APPROVED',
          `草稿 ${draft.id} 未获批准或批准已失效，整批拒绝发送`,
        );
      }
    }

    const followupClass = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.followupWorkspaceClass.findUnique({ where: { workspaceId: tenant.workspaceId } }),
    );
    if (!followupClass || followupClass.dataClass === 'unclassified') {
      return reject('OUTREACH_WORKSPACE_UNCLASSIFIED', '工作空间分类待核实，暂停发送');
    }
    const sandbox = followupClass.dataClass !== 'live';
    // S-44：可证明范围隔离时仅暂停受待同步退订/投诉影响的邮箱，其余收件人照常发信；范围不明时保守停整个空间。
    let suppressionInspection: ScopedSuppressionInspection | null = null;
    if (!sandbox && this.config.CAMPAIGN_EXECUTION_SHADOW !== true) {
      suppressionInspection = await this.prisma
        .withWorkspace(tenant.workspaceId, (tx) =>
          inspectWorkspacePendingSuppressions(tx, tenant.workspaceId, this.crypto),
        )
        .catch(() => null);
      if (!suppressionInspection) {
        return reject(GLOBAL_SUPPRESSION_GATE_UNAVAILABLE, '暂时无法确认本空间禁联同步状态', 'unavailable');
      }
      if (suppressionInspection.mode === 'workspace_block') {
        return reject(GLOBAL_SUPPRESSION_PENDING, '本空间退订或投诉待同步且范围无法确认，暂停真实发信', 'unavailable');
      }
    }

    // 优先加载租户自有 BYO 加密凭据发信箱；未配置时兼容回退旧 env 出口。
    const preferredMailboxId = (batch as { mailboxId?: string | null }).mailboxId ?? null;
    const byoMailbox = !sandbox && this.mailboxes.findActiveByoMailbox
      ? await this.mailboxes.findActiveByoMailbox(tenant.workspaceId, preferredMailboxId)
      : null;
    let smtpCredentials: OutreachSmtpCredentials | undefined;
    if (byoMailbox) {
      if (byoMailbox.state !== 'ACTIVE') {
        await reject('OUTREACH_MAILBOX_PAUSED', `发件信箱 ${byoMailbox.address} 处于 ${byoMailbox.state}，整批停发`);
      }
      if (
        (byoMailbox as { credentialsCiphertext?: string | null }).credentialsCiphertext &&
        (byoMailbox as { smtpHost?: string | null }).smtpHost &&
        this.mailboxes.resolveSmtpCredentialsForMailbox
      ) {
        try {
          smtpCredentials =
            (await this.mailboxes.resolveSmtpCredentialsForMailbox(
              tenant.workspaceId,
              byoMailbox,
            )) ?? undefined;
        } catch (error) {
          await reject(
            'OUTREACH_SMTP_NOT_CONFIGURED',
            error instanceof Error ? error.message : 'BYO 发信箱凭据解析失败，拒绝发送',
            'unavailable',
          );
        }
      }
    }

    try {
      this.transport.ensureConfigured(smtpCredentials, sandbox);
    } catch (error) {
      await reject(
        sandbox ? 'OUTREACH_SANDBOX_SMTP_NOT_CONFIGURED' : 'OUTREACH_SMTP_NOT_CONFIGURED',
        error instanceof Error
          ? error.message
          : sandbox
            ? '未启用本地测试收件箱，拒绝发送'
            : 'SMTP 出口未配置，拒绝发送',
        'unavailable',
      );
    }

    await this.persistAuditPackage(tenant, batchId, tenant.userId);

    const sentDraftIds = new Set(
      batch.sends.filter((send) => send.status === 'SENT').map((send) => send.draftId),
    );
    const handoffReviewIds = new Set(
      batch.sends.filter(needsHandoffReview).map((send) => send.draftId),
    );
    const skippedDraftIds = new Set([
      ...batch.sends.filter((send) => send.status === 'SKIPPED').map((send) => send.draftId),
      ...decryptedDrafts.filter((draft) => draft.status === 'SKIPPED').map((draft) => draft.id),
    ].filter((id) => !handoffReviewIds.has(id)));
    const now = new Date();
    const ready: DraftDispatch[] = [];
    const results: OutreachSendSummary['results'] = [];
    const claimsByDraft = new Map(claims?.map((job) => [job.draftId, job]));
    for (const draft of decryptedDrafts) {
      const claim = claimsByDraft.get(draft.id);
      if (claims && !claim) continue;
      if (targetDraftId && draft.id !== targetDraftId) continue;
      if (sentDraftIds.has(draft.id) || skippedDraftIds.has(draft.id)) continue;

      const sends = batch.sends.filter((row) => row.draftId === draft.id);
      const previous = sends.reduce<OutreachSend | undefined>(
        (latest, row) => !latest || row.attempt > latest.attempt ? row : latest, undefined,
      );
      const activeApproval = previous
        ? batch.approvals.find((row) => row.retryOfSendId === previous.id)
        : approval;
      if (handoffReviewIds.has(draft.id) || (!previous && draft.status !== 'APPROVED')) {
        results.push({ draftId: draft.id, status: 'FAILED', error: HANDOFF_UNCONFIRMED });
      } else if (previous && (previous.deliveryState !== 'NOT_SENT' || !activeApproval)) {
        results.push({ draftId: draft.id, status: 'FAILED', error: REAPPROVAL_REQUIRED });
      } else if (!activeApproval || (!effectiveManualSingle && activeApproval.expiresAt <= now)) {
        results.push({ draftId: draft.id, status: 'FAILED', error: 'OUTREACH_APPROVAL_EXPIRED' });
      } else {
        ready.push({ draft, previous, approval: activeApproval, claim });
      }
    }
    const batchLimit = sharedBudget
      ? Math.min(this.config.OUTREACH_SEND_BATCH_LIMIT, Math.max(0, sharedBudget.remainingBatchLimit))
      : this.config.OUTREACH_SEND_BATCH_LIMIT;
    const pending: DraftDispatch[] = [];
    const batchLimitDeferred: DraftDispatch[] = [];
    let nonDeferredIncluded = 0;
    for (const candidate of ready) {
      if (deferDraftIdSet.has(candidate.draft.id)) {
        pending.push(candidate);
        continue;
      }
      if (nonDeferredIncluded < batchLimit) {
        pending.push(candidate);
        nonDeferredIncluded += 1;
      } else if (sharedBudget) {
        batchLimitDeferred.push(candidate);
      }
    }
    const pendingDrafts = pending.map(({ draft }) => draft);
    const dispatchDrafts = pendingDrafts.filter((draft) => !deferDraftIdSet.has(draft.id));

    // 管理员点发送时按需签发，随后走相同的批次与逐封授权校验（仅对拟真实尝试发送的草稿核算授权用量）。
    let grant!: OutreachAuthorizationGrant;
    try {
      const authorizationId = issueOnSend
        ? (
            await this.authorizationIssuer.issue(tenant, batchId, {
              forSend: true,
              manualSingle: effectiveManualSingle,
            })
          ).authorization.id
        : batch.authorizationId;
      grant = await this.authorization.authorizeBatch(
        tenant,
        { ...batch, authorizationId },
        decryptedDrafts,
        dispatchDrafts.map((draft) => draft.id),
        { ignoreExpiry: effectiveManualSingle },
      );
    } catch (error) {
      await reject(
        errorCodeOf(error, 'CAMPAIGN_AUTHORIZATION_INVALID'),
        errorMessageOf(error, '执行授权校验失败'),
      );
    }

    // 发件信箱资产（P4-02 + M9 BYO）：状态非 ACTIVE 整批停发；日/周上限取 min(env, 信箱, 授权)；
    // 用量优先读落库计数（跨进程/重启一致），无资产时回退台账回读。
    const mailboxAsset = sandbox ? null : byoMailbox ??
      await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
        // 首次发信也可能有多个批次并发建默认信箱，不能因唯一键竞争而绕过信箱上限。
        await lockOutreachReplyStop(tx, tenant.workspaceId);
        return this.mailboxes.ensureDefaultMailbox(tenant.workspaceId, this.config.OUTREACH_SMTP_FROM_ADDRESS, {
          dailyCap: this.config.OUTREACH_MAILBOX_DAILY_CAP,
          weeklyCap: this.config.OUTREACH_MAILBOX_WEEKLY_CAP,
        });
      });
    if (mailboxAsset && mailboxAsset.state !== 'ACTIVE') {
      await reject('OUTREACH_MAILBOX_PAUSED', `发件信箱 ${mailboxAsset.address} 处于 ${mailboxAsset.state}，整批停发`);
    }
    // 与实际传输的 MAIL FROM 一致。绑定信箱失效时不能偷偷换成另一条出口。
    const effectiveMailboxAddress = sandbox ? OUTREACH_SANDBOX_MAILBOX :
      (smtpCredentials?.fromAddress ?? this.controls.mailboxAddress()).trim().toLowerCase();
    if (!sandbox && ((preferredMailboxId && mailboxAsset?.id !== preferredMailboxId) ||
      (mailboxAsset && mailboxAsset.address.trim().toLowerCase() !== effectiveMailboxAddress))) {
      return reject('OUTREACH_MAILBOX_CHANGED', '发件信箱与实际发送地址不一致，暂停发送');
    }
    // G6 + S-81：退信/投诉实时熔断按实际发件信箱/发件域核算，仅在来源不明时回落工作空间级保护。
    try {
      await this.controls.assertHealthy(tenant, now, {
        mailboxAddress: effectiveMailboxAddress,
        domain: effectiveMailboxAddress.split('@')[1],
      });
    } catch (error) {
      await reject(
        errorCodeOf(error, 'OUTREACH_MAILBOX_PAUSED'),
        errorMessageOf(error, '发送健康度熔断'),
      );
    }
    // P4-08：持久化熔断器（OPEN 整批停发；HALF_OPEN 限制小批复核），先于逐封循环检查。
    let halfOpenCap: number | undefined;
    try {
      const verdict = await this.health.assertBatchAllowed(tenant, {
        mailboxAddress: effectiveMailboxAddress,
        domain: effectiveMailboxAddress.split('@')[1],
      });
      halfOpenCap = verdict.maxSend;
    } catch (error) {
      await reject(
        errorCodeOf(error, 'OUTREACH_MAILBOX_PAUSED'),
        errorMessageOf(error, '发送已熔断，等待运营复核'),
      );
    }
    // 延缓项不占用本次授权次数，但仍须检查资格，不能把停发或未核验显示成可强发的窗口顺延。
    const deferredBlocks = deferDraftIdSet.size ? this.preflightStructure(
      pendingDrafts.filter((draft) => deferDraftIdSet.has(draft.id)).map((draft) => ({ ...draft, batch })),
      batch.sends, now, effectiveManualSingle, batch.contentHash,
    ) : undefined;
    const complianceDrafts = deferredBlocks?.size
      ? pendingDrafts.filter((draft) => !deferredBlocks.has(draft.id))
      : pendingDrafts;
    // S-32：仅对显式参试（experimentId 非空）的任务执行实验留出校验（查询故障 fail-closed）。
    let holdout = new Set<string>();
    const batchExperimentId = (batch as { experimentId?: string | null }).experimentId ?? null;
    if (batchExperimentId !== null && complianceDrafts.length > 0) {
      try {
        holdout = await this.experiments.holdoutContactsForExperiment(
          tenant,
          batchExperimentId,
          complianceDrafts.map((draft) => draft.contactRef),
        );
      } catch {
        await reject(
          'OUTREACH_HOLDOUT_UNAVAILABLE',
          '暂时无法核验参试实验留出组状态，暂停发送，请稍后重试',
          'unavailable',
        );
      }
    }
    let preflight!: Map<string, DraftPreflight>;
    try {
      preflight = await this.preflightDrafts(tenant, complianceDrafts, holdout);
    } catch (error) {
      await reject(
        errorCodeOf(error, 'OUTREACH_DNC_UNAVAILABLE'),
        errorMessageOf(error, '禁联名单检查失败'),
        'unavailable',
      );
    }

    // 旧批次直发没有邮件列表传入的 manualSingle 和全选预检。显式延缓项也不会走交接前的 verifySend。
    if (issueOnSend && (manualSingle === undefined || deferDraftIdSet.size > 0)) {
      const sanctions = await this.inspectDraftSanctionsFailClosed(tenant, complianceDrafts.map((draft) => draft.id));
      for (const draft of complianceDrafts) {
        const issue = sanctions.get(draft.id);
        const plan = preflight.get(draft.id)!;
        // 保留已有禁联、回复等停发原因及锁内处理，影子模式仍按原计划记 wouldSkip。
        if (issue && !plan.skip) {
          plan.skip = {
            ...issue,
            countryCode: normalizeCountry(draft.countryCode),
            jurisdictionPolicy: outreachJurisdictionPolicy(draft.countryCode, { companyName: draft.companyName }),
          };
        }
      }
    }

    const shadow = this.config.CAMPAIGN_EXECUTION_SHADOW === true;
    let deferredCount = 0;
    let shadowedCount = 0;
    let potentiallyAccepted = 0;
    let interrupted: { error: unknown } | undefined;
    try {
      for (const excess of batchLimitDeferred) {
        await this.recordDraftEvent(tenant, batchId, excess.draft, 'DRAFT_DEFERRED', {
          code: 'OUTREACH_SEND_BATCH_LIMIT',
          reason: '单次勾选超过单批发送上限，已延缓留待下次发送',
        });
        deferredCount += 1;
        results.push({ draftId: excess.draft.id, status: 'DEFERRED', error: 'OUTREACH_SEND_BATCH_LIMIT' });
      }
      for (const [index, candidate] of pending.entries()) {
        signal?.throwIfAborted();
        const { draft, previous } = candidate;
        const attempt = (previous?.attempt ?? 0) + 1;
        const draftLoc = locationByDraftId.get(draft.id);
        // S-44：受本空间待同步退订/投诉影响的收件人仅暂停该封，不影响同批其他正常收件人。
        if (suppressionInspection && suppressionInspection.mode === 'scoped') {
          const canonicalAddr = canonicalizeSuppressionChannel('email', draft.recipientEmail);
          if (!canonicalAddr || suppressionInspection.pendingEmails.has(canonicalAddr)) {
            await this.recordDraftEvent(tenant, batchId, draft, 'DRAFT_DEFERRED', {
              code: RECIPIENT_SUPPRESSION_PENDING,
              reason: '该收件人退订或投诉正在同步，暂不发送，不影响其他收件人',
              countryCode: normalizeCountry(draft.countryCode),
            });
            deferredCount += 1;
            results.push({ draftId: draft.id, status: 'DEFERRED', error: RECIPIENT_SUPPRESSION_PENDING });
            continue;
          }
        }
        // 显式延缓不进入准发、不改变任务状态。先记录实际阻断原因，只有通过检查才按窗口顺延。
        if (deferDraftIdSet.has(draft.id)) {
          const issue = deferredBlocks?.get(draft.id) ?? preflight.get(draft.id)!.skip;
          if (issue) {
            await this.recordDraftEvent(tenant, batchId, draft, 'DRAFT_DEFERRED', {
              code: issue.code, reason: issue.message,
            });
            deferredCount += 1;
            results.push({ draftId: draft.id, status: 'DEFERRED', error: issue.code });
            continue;
          }
          const deferNow = new Date();
          const win = this.controls.checkSendWindow(draft.countryCode, deferNow, draftLoc);
          const cc = normalizeCountry(draft.countryCode);
          const nextAttemptAt = this.controls
            .computeNextSendableAt('OUTREACH_WINDOW_CLOSED', {
              now: deferNow,
              countryCode: draft.countryCode,
              city: draftLoc?.city,
              timeZone: draftLoc?.timeZone,
            })
            .toISOString();
          await this.recordDraftEvent(tenant, batchId, draft, 'DRAFT_DEFERRED', {
            code: 'OUTREACH_WINDOW_CLOSED',
            reason:
              win.reason ??
              `邮件目标国家（${cc || '目标国家'}）当前非工作日或非发送时段，已按确认延缓推送`,
            countryCode: cc,
            windowReasonKind: win.reasonKind ?? 'user_deferred',
            localTime: win.localTime,
            windowRange: win.windowRange,
            nextAttemptAt,
            userDeferred: true,
          });
          deferredCount += 1;
          results.push({ draftId: draft.id, status: 'DEFERRED', error: 'OUTREACH_WINDOW_CLOSED', nextAttemptAt });
          continue;
        }
        if (sharedBudget) {
          sharedBudget.remainingBatchLimit = Math.max(0, sharedBudget.remainingBatchLimit - 1);
        }
        let plan = preflight.get(draft.id)!;
        if (plan.skip && shadow) {
          await this.recordDraftEvent(tenant, batchId, draft, 'SEND_SHADOWED', {
            wouldSkip: plan.skip.code,
            reason: plan.skip.message,
          });
          shadowedCount += 1;
          results.push({ draftId: draft.id, status: 'SHADOWED', error: plan.skip.code });
          continue;
        }
        if (shadow) {
          const shadowNow = new Date();
          const verdict = await this.checkCapacity(
            tenant, grant, draft, plan, effectiveMailboxAddress, mailboxAsset?.id ?? null, shadowNow,
            effectiveOverrideSendWindow, effectiveManualSingle, draftLoc,
          );
          if (verdict.action === 'DEFER') {
            const win = verdict.code === 'OUTREACH_WINDOW_CLOSED'
              ? this.controls.checkSendWindow(draft.countryCode, shadowNow, draftLoc)
              : undefined;
            const nextAttemptAt = verdict.nextAttemptAt?.toISOString();
            await this.recordDraftEvent(tenant, batchId, draft, 'DRAFT_DEFERRED', {
              code: verdict.code,
              reason: win?.reason ?? CAPACITY_REASONS[verdict.code],
              countryCode: normalizeCountry(draft.countryCode),
              ...(win?.reasonKind ? { windowReasonKind: win.reasonKind } : {}),
              ...(win?.localTime ? { localTime: win.localTime } : {}),
              ...(win?.windowRange ? { windowRange: win.windowRange } : {}),
              ...(nextAttemptAt ? { nextAttemptAt } : {}),
            });
            deferredCount += 1;
            results.push({
              draftId: draft.id,
              status: 'DEFERRED',
              error: verdict.code,
              ...(nextAttemptAt ? { nextAttemptAt } : {}),
            });
            continue;
          }
          await this.recordDraftEvent(tenant, batchId, draft, 'SEND_SHADOWED', {
            authorizationId: grant.authorizationId,
            jurisdictionPolicy: outreachJurisdictionPolicy(draft.countryCode, {
              companyName: draft.companyName,
            }),
            footerLines: plan.footerLines.length,
          });
          shadowedCount += 1;
          results.push({ draftId: draft.id, status: 'SHADOWED' });
          continue;
        }
        const sharedHalfOpenUsed =
          sharedBudget?.halfOpenConsumedByScope.get(effectiveMailboxAddress) ?? 0;
        if (
          !plan.skip && halfOpenCap !== undefined &&
          sharedHalfOpenUsed + potentiallyAccepted >= halfOpenCap
        ) {
          // 熔断 HALF_OPEN 复核期：只允许小批（默认 ≤10 封），跨多选调用按发件出口共享限额。
          await this.recordDraftEvent(tenant, batchId, draft, 'DRAFT_DEFERRED', {
            code: 'OUTREACH_HALF_OPEN_CAP',
            reason: '熔断半开复核期限制小批发送，顺延到复核通过后',
          });
          deferredCount += 1;
          results.push({ draftId: draft.id, status: 'DEFERRED', error: 'OUTREACH_HALF_OPEN_CAP' });
          continue;
        }

        if (!plan.skip) {
          try {
            const attachments = await this.prisma.withWorkspace(tenant.workspaceId, tx =>
              emailAttachments(tx, tenant.workspaceId, batchId, draft.id));
            await this.evidence.verify(tenant.workspaceId, emailAction(draft, attachments));
          } catch {
            const code = 'CONTENT_EVIDENCE_REVIEW_REQUIRED';
            deferredCount += 1;
            results.push({ draftId: draft.id, status: 'DEFERRED', error: code });
            await this.recordDraftEvent(tenant, batchId, draft, 'DRAFT_DEFERRED', { code });
            continue;
          }
        }
        let verified: SendEvidence = null;
        if (!plan.skip && this.followupDraft) {
          try {
            verified = await this.followupDraft.verifySend(tenant.workspaceId, draft.id, draft.recipientEmail,
              { tenant, batchId, draft });
          } catch (error) {
            const rawCode = errorCodeOf(error, 'FOLLOWUP_DELIVERY_NOT_VERIFIED');
            const safe = safeFollowupDeferReason(rawCode);
            deferredCount += 1;
            results.push({ draftId: draft.id, status: 'DEFERRED', error: safe.code });
            await this.recordDraftEvent(tenant, batchId, draft, 'DRAFT_DEFERRED', {
              code: safe.code,
              reason: safe.reason,
              countryCode: normalizeCountry(draft.countryCode),
            });
            continue;
          }
        }
        const verifiedTouchId = verified?.touchId ?? null;
        // 前一封等待交接或读取来源包期间可能退订或变更联系点。只复查原本拟发送的草稿。
        if ((index > 0 || verifiedTouchId || !draft.contactPointId || plan.marketingEvidence || plan.checkedBuyerCompanyId) && !plan.skip) {
          try {
            const refreshed = (await this.preflightDrafts(tenant, [draft], holdout, verified)).get(draft.id)!;
            // 本轮已识别的个人点消失后，不得以查无此点改走公司渠道。
            if (plan.emailState && !refreshed.emailState && !refreshed.skip) {
              refreshed.skip = {
                code: 'OUTREACH_CONTACT_POINT_CHANGED', message: '复查时原联系点已失效，暂不发送',
                countryCode: normalizeCountry(draft.countryCode),
                jurisdictionPolicy: outreachJurisdictionPolicy(draft.countryCode),
              };
            }
            plan = refreshed;
          } catch (error) {
            const code = errorCodeOf(error, 'OUTREACH_DISPATCH_UNAVAILABLE');
            if (!results.length) return reject(code, '发送前复查失败', 'unavailable');
            deferredCount += 1;
            results.push({ draftId: draft.id, status: 'DEFERRED', error: code });
            await this.recordDraftEvent(tenant, batchId, draft, 'DRAFT_DEFERRED', { code });
            break;
          }
        }
        const domain = effectiveMailboxAddress.split('@')[1];
        const messageId = `${randomUUID()}@${domain && /^[a-zA-Z0-9.-]{1,219}$/.test(domain) ? domain : 'localhost'}`;
        signal?.throwIfAborted();
        const decision = await this.prepareDispatch(
          tenant, grant, candidate, lock, effectiveMailboxAddress, messageId, followupClass.version,
          suppressionInspection?.revision ?? null, plan, sandbox,
          {
            verifiedTouchId, verified, mailboxId: mailboxAsset?.id ?? null, preferredMailboxId,
            overrideSendWindow: effectiveOverrideSendWindow,
            manualSingle: effectiveManualSingle,
            location: draftLoc,
          }, signal,
        ).catch((error) => {
          signal?.throwIfAborted();
          const code = errorCodeOf(error, 'OUTREACH_DISPATCH_UNAVAILABLE');
          if (
            code === 'FOLLOWUP_DELIVERY_NOT_VERIFIED' ||
            code === 'FOLLOWUP_SOURCE_REQUIRED' ||
            code === 'OUTREACH_SANCTIONS_HOLD' ||
            code === 'OUTREACH_SANCTIONS_NOT_SCREENED'
          ) {
            const safe = safeFollowupDeferReason(code);
            return { status: 'DEFERRED', code: safe.code, reason: safe.reason } as const;
          }
          if (results.length) return { status: 'DEFERRED', code, stopBatch: true } as const;
          return reject(
            code,
            errorMessageOf(error, '逐封发送判定失败'),
          );
        });
        if (decision.status === 'SKIPPED') skippedDraftIds.add(draft.id);
        let nextAttemptAtIso: string | undefined;
        if (decision.status === 'DEFERRED') {
          deferredCount += 1;
          const deferCheckNow = new Date();
          const win = decision.code === 'OUTREACH_WINDOW_CLOSED'
            ? this.controls.checkSendWindow(draft.countryCode, deferCheckNow, draftLoc)
            : undefined;
          const explicitNext = 'nextAttemptAt' in decision && decision.nextAttemptAt instanceof Date
            ? decision.nextAttemptAt
            : undefined;
          nextAttemptAtIso = explicitNext?.toISOString();
          const decisionReason = 'reason' in decision && decision.reason ? decision.reason : undefined;
          await this.recordDraftEvent(tenant, batchId, draft, 'DRAFT_DEFERRED', {
            code: decision.code, emailState: plan.emailState,
            reason: decisionReason ?? win?.reason ?? plan.skip?.message ?? CAPACITY_REASONS[decision.code],
            countryCode: normalizeCountry(draft.countryCode),
            ...(win?.reasonKind ? { windowReasonKind: win.reasonKind } : {}),
            ...(win?.localTime ? { localTime: win.localTime } : {}),
            ...(win?.windowRange ? { windowRange: win.windowRange } : {}),
            ...(nextAttemptAtIso ? { nextAttemptAt: nextAttemptAtIso } : {}),
            ...(plan.skip && { jurisdictionPolicy: plan.skip.jurisdictionPolicy }),
          });
        }
        if (decision.status !== 'PERMITTED') {
          results.push({
            draftId: draft.id,
            status: decision.status,
            error: decision.code,
            ...(nextAttemptAtIso ? { nextAttemptAt: nextAttemptAtIso } : {}),
          });
          if ('stopBatch' in decision || decision.code === 'OUTREACH_WORKSPACE_CLASS_CHANGED' ||
              decision.code === GLOBAL_SUPPRESSION_PENDING || decision.code === GLOBAL_SUPPRESSION_CHANGED) break;
          continue;
        }

        if (suppressionInspection) {
          const latest = await this.prisma
            .withWorkspace(tenant.workspaceId, (tx) =>
              inspectWorkspacePendingSuppressions(tx, tenant.workspaceId, this.crypto),
            )
            .catch(() => null);
          const canonicalAddr = canonicalizeSuppressionChannel('email', draft.recipientEmail);
          let block: string | null = null;
          if (!latest) {
            block = GLOBAL_SUPPRESSION_GATE_UNAVAILABLE;
          } else if (latest.mode === 'workspace_block') {
            block = GLOBAL_SUPPRESSION_PENDING;
          } else if (latest.mode === 'scoped' && (!canonicalAddr || latest.pendingEmails.has(canonicalAddr))) {
            block = RECIPIENT_SUPPRESSION_PENDING;
          } else if (latest.revision !== suppressionInspection.revision) {
            // 新退订已完成同步（即使空间内仍有其他收件人待同步）：复核该单封邮箱的引擎 DNC 状态后再放行。
            const dncCheck = await this.dnc.check(tenant, [draft.recipientEmail]).catch(() => null);
            if (!dncCheck) block = GLOBAL_SUPPRESSION_CHANGED;
            else if ((dncCheck.get(draft.recipientEmail.trim().toLowerCase())?.length ?? 0) > 0) {
              block = 'OUTREACH_DNC_BLOCKED';
            }
          }
          if (block) {
            await this.finishDispatch(tenant, draft, decision, { deliveryState: 'NOT_SENT', status: 'FAILED', error: block });
            results.push({ draftId: draft.id, status: 'FAILED', error: block });
            if (block === GLOBAL_SUPPRESSION_GATE_UNAVAILABLE || block === GLOBAL_SUPPRESSION_PENDING || block === GLOBAL_SUPPRESSION_CHANGED) {
              break;
            }
            continue;
          }
        }

        // 超时可能发生在准发提交期间。尚未调用传输时可以确认本封未发。
        if (signal?.aborted) {
          await this.finishDispatch(tenant, draft, decision, {
            deliveryState: 'NOT_SENT',
            status: 'FAILED',
            error: 'OUTREACH_MAILBOX_TIMEOUT',
          });
          signal.throwIfAborted();
        }

        // 此时准发和消费序号已经提交。任何结果写回失败都保留待核对记录。
        const attemptStartedAt = Date.now();
        if (isRecoveryHeld(tenant.workspaceId)) {
          await this.finishDispatch(tenant, draft, decision, {
            deliveryState: 'NOT_SENT', status: 'FAILED', error: 'RECOVERY_HOLD',
          });
          results.push({ draftId: draft.id, status: 'FAILED', error: 'RECOVERY_HOLD' });
          break;
        }
        let receipt: { messageId: string };
        try {
          receipt = await this.transport.send(decision.message, smtpCredentials, sandbox);
        } catch (error) {
          const notSent = smtpConfirmedNotSent(error);
          const telemetry = smtpFailureTelemetry(error);
          const message = telemetry.smtpResponse ?? '发送交接失败';
          const { smtpEnhancedCode, smtpStep, ...dispatchTelemetry } = telemetry;
          if (notSent && telemetry.smtpStatusCode !== null && telemetry.smtpStatusCode >= 400 &&
              telemetry.smtpStatusCode < 500) {
            await this.journalReceipt(tenant, draft, decision, effectiveMailboxAddress, messageId, telemetry.smtpStatusCode, new Date());
          }
          await this.finishDispatch(tenant, draft, decision, {
            ...dispatchTelemetry,
            deliveryState: notSent ? 'NOT_SENT' : 'UNCONFIRMED',
            status: 'FAILED',
            error: message.slice(0, 1000),
            latencyMs: Date.now() - attemptStartedAt,
          }, !sandbox && notSent && telemetry.bounceType === 'HARD' && isSmtpBounceWritebackStep(smtpStep)
            ? { code: [telemetry.smtpStatusCode, smtpEnhancedCode].filter(Boolean).join(' ') } : undefined);
          if (notSent && telemetry.bounceType === 'HARD') {
            if (mailboxAsset) {
              await this.mailboxes.recordHardBounce(mailboxAsset.workspaceId, mailboxAsset.id, decision.reservedAt).catch(() => undefined);
            }
            await this.recordDraftEvent(tenant, batchId, draft, 'SEND_HARD_REJECTED', {
              code: 'OUTREACH_SMTP_HARD_REJECT',
              smtpStatusCode: telemetry.smtpStatusCode,
              ...(smtpEnhancedCode ? { smtpEnhancedCode } : {}),
              ...(smtpStep ? { smtpStep } : {}),
              response: telemetry.smtpResponse,
            });
          }
          if (!notSent) {
            potentiallyAccepted += 1;
            if (sharedBudget) {
              sharedBudget.halfOpenConsumedByScope.set(
                effectiveMailboxAddress,
                (sharedBudget.halfOpenConsumedByScope.get(effectiveMailboxAddress) ?? 0) + 1,
              );
            }
          }
          results.push({ draftId: draft.id, status: 'FAILED', error: notSent ? message : HANDOFF_UNCONFIRMED });
          continue;
        }

        const observedAt = new Date();
        await this.journalReceipt(tenant, draft, decision, effectiveMailboxAddress, receipt.messageId, 250, observedAt);
        await this.finishDispatch(tenant, draft, decision, {
          deliveryState: 'ACCEPTED',
          status: 'SENT',
          messageId: receipt.messageId,
          smtpStatusCode: 250,
          sentAt: observedAt,
          latencyMs: observedAt.getTime() - attemptStartedAt,
        });
        potentiallyAccepted += 1;
        if (sharedBudget) {
          sharedBudget.halfOpenConsumedByScope.set(
            effectiveMailboxAddress,
            (sharedBudget.halfOpenConsumedByScope.get(effectiveMailboxAddress) ?? 0) + 1,
          );
        }
        sentDraftIds.add(draft.id);
        results.push({ draftId: draft.id, status: 'SENT', messageId: receipt.messageId });
      }
    } catch (error) {
      // 例如后续回执写入失败或发送被取消。先保存前序动作审计，再让调用方处理原异常。
      if (!results.length) throw error;
      interrupted = { error };
    }

    // A sibling may have stopped a draft while SMTP was in flight. Only a
    // persisted stop with no unresolved attempt can finish that draft.
    if (batch.drafts.some(draft => !sentDraftIds.has(draft.id))) {
      const stopped = await this.prisma.withWorkspace(tenant.workspaceId, tx =>
        tx.outreachBatch.findFirst({
          where: { id: batchId, workspaceId: tenant.workspaceId },
          select: {
            drafts: { where: { status: 'SKIPPED' }, select: { id: true } },
            sends: {
              where: { OR: [{ deliveryState: 'UNCONFIRMED' }, { status: 'FAILED', deliveryState: null }] },
              select: { draftId: true },
            },
          },
        }),
      );
      if (stopped) {
        const unresolved = new Set(stopped.sends.map(send => send.draftId));
        for (const { id } of stopped.drafts) if (!unresolved.has(id)) skippedDraftIds.add(id);
        for (const id of unresolved) skippedDraftIds.delete(id);
      }
    }
    const allSent = batch.drafts.every((draft) => sentDraftIds.has(draft.id));
    const allTerminal = batch.drafts.every(
      (draft) => sentDraftIds.has(draft.id) || skippedDraftIds.has(draft.id),
    );
    const failed = results.filter((result) => result.status === 'FAILED').length;
    const sent = results.filter((result) => result.status === 'SENT').length;
    const skipped = results.filter((result) => result.status === 'SKIPPED').length;
    const attemptedDraftIds = new Set(
      results
        .filter((result) => result.status !== 'DEFERRED' && result.status !== 'SHADOWED')
        .map((result) => result.draftId),
    );
    const remaining = batch.drafts.filter(
      (draft) =>
        !sentDraftIds.has(draft.id) &&
        !skippedDraftIds.has(draft.id) &&
        !attemptedDraftIds.has(draft.id),
    ).length;

    if (allSent) {
      await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
        Promise.all([
          tx.outreachBatch.update({
            where: {
              id: batchId, workspaceId: tenant.workspaceId, status: 'QUEUED',
              ...(lock.mode === 'db' ? { sendLockToken: lock.token } : {}),
            },
            data: { status: 'SENT' },
          }),
          tx.outreachBatchEvent.create({
            data: {
              workspaceId: tenant.workspaceId,
              batchId,
              type: 'BATCH_SENT',
              actor: tenant.userId,
              detail: { sent, failed },
            },
          }),
        ]),
      );
    } else if (allTerminal) {
      await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
        Promise.all([
          tx.outreachBatch.update({
            where: {
              id: batchId, workspaceId: tenant.workspaceId, status: 'QUEUED',
              ...(lock.mode === 'db' ? { sendLockToken: lock.token } : {}),
            },
            data: { status: 'COMPLETED' },
          }),
          tx.outreachBatchEvent.create({
            data: {
              workspaceId: tenant.workspaceId,
              batchId,
              type: 'BATCH_COMPLETED',
              actor: tenant.userId,
              detail: { sent, failed, skipped },
            },
          }),
        ]),
      );
    } else if (results.length > 0) {
      await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
        tx.outreachBatchEvent.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId,
            type: 'BATCH_SEND_PARTIAL',
            actor: tenant.userId,
            detail: { sent, failed, skipped, deferred: deferredCount, shadowed: shadowedCount, remaining },
          },
        }),
      );
    }

    await this.audit.record({
      realm: tenant.senderActor ? 'service' : 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: allSent
        ? 'outreach.batch.sent'
        : allTerminal
          ? 'outreach.batch.completed'
          : 'outreach.batch.send_partial',
      target: batchId,
      detail: {
        sent,
        failed,
        skipped,
        deferred: deferredCount,
        shadowed: shadowedCount,
        authorizationId: grant.authorizationId,
        ...auditContext,
      },
    });

    await this.persistAuditPackage(tenant, batchId, tenant.userId);
    if (interrupted) throw interrupted.error;

    return {
      batchId,
      status: allSent ? 'SENT' : allTerminal ? 'COMPLETED' : 'QUEUED',
      sent,
      failed,
      skipped,
      deferred: deferredCount,
      shadowed: shadowedCount,
      results,
    };
  }

  private async checkCapacity(
    tenant: OutreachTenant,
    grant: OutreachAuthorizationGrant,
    draft: OutreachDraft,
    plan: DraftPreflight,
    address: string,
    mailboxId: string | null,
    now: Date,
    overrideSendWindow = false,
    manualSingle = false,
    location?: { city?: string | null; timeZone?: string | null },
  ): Promise<{ action: 'SEND' } | { action: 'DEFER'; code: string; nextAttemptAt?: Date }> {
    const { workspaceId } = tenant;
    const mailbox = mailboxId ? await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.outreachMailbox.findFirst({
        where: { workspaceId, id: mailboxId },
        select: { address: true, state: true, dailyCap: true, weeklyCap: true },
      })) : null;
    if (mailboxId && (mailbox?.state !== 'ACTIVE' || mailbox.address.trim().toLowerCase() !== address)) {
      return { action: 'DEFER', code: 'OUTREACH_MAILBOX_CHANGED' } as const;
    }
    const state = await this.controls.beginBatch(tenant, now, {
      capsOverride: grant.action.caps,
      mailbox: { ...mailbox, address },
      usage: mailboxId ? await this.mailboxes.usage(workspaceId, mailboxId, now) : undefined,
    });
    const verdict = this.controls.checkDraft(state, {
      now,
      recipientEmail: draft.recipientEmail,
      countryCode: draft.countryCode,
      city: location?.city,
      timeZone: location?.timeZone,
      manualSingle,
      overrideSendWindow,
      isCatchAll: plan.emailState === 'CATCH_ALL_RISKY',
      catchAllDomainDailyCap: plan.catchAllPolicy?.domainDailyCap,
      catchAllMailboxDailyCap: plan.catchAllPolicy?.mailboxDailyCap,
    });
    if (verdict.action === 'DEFER') {
      const nextAttemptAt = this.controls.computeNextSendableAt(verdict.code, {
        now,
        countryCode: draft.countryCode,
        city: location?.city,
        timeZone: location?.timeZone,
        recipientEmail: draft.recipientEmail,
        state,
        fallbackSeconds: this.config.OUTREACH_SEND_JOB_DEFER_SECONDS,
      });
      return { ...verdict, nextAttemptAt };
    }
    return verdict;
  }

  private async prepareDispatch(
    tenant: OutreachTenant,
    grant: OutreachAuthorizationGrant,
    candidate: DraftDispatch,
    lock: BatchSendLock,
    mailboxAddress: string,
    messageId: string,
    expectedClassVersion: number,
    expectedSuppressionRevision: bigint | null,
    plan: DraftPreflight,
    sandbox: boolean,
    followup: {
      verifiedTouchId: string | null;
      verified: SendEvidence;
      mailboxId: string | null;
      preferredMailboxId: string | null;
      overrideSendWindow?: boolean;
      manualSingle?: boolean;
      location?: { city?: string | null; timeZone?: string | null };
    },
    signal?: AbortSignal,
  ): Promise<DispatchDecision> {
    const { workspaceId } = tenant;
    const { batchId, authorizationId } = grant;
    const { draft, approval, previous, claim } = candidate;
    const { skip } = plan;
    const attempt = (previous?.attempt ?? 0) + 1;
    const idempotencyKey = sendJobKey(batchId, draft.id, attempt);
    const resolvedFooters = await this.resolveFooters(tenant, [draft]);
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      // 与空间清理、派生和回信保持相同锁序。
      await lockFollowupProjection(tx, workspaceId);
      // 排序为投影、分类、批次、空间停发、联系人、作业、草稿、授权。
      await lockFollowupClass(tx, workspaceId, 'shared');
      const workspace = await tx.workspace.findUnique({
        where: { id: workspaceId },
        select: { status: true, followupClass: { select: { version: true } } },
      });
      if (workspace?.status !== 'ACTIVE' || workspace.followupClass?.version !== expectedClassVersion) {
        return { status: 'DEFERRED', code: 'OUTREACH_WORKSPACE_CLASS_CHANGED' };
      }
      if (tenant.senderActor) await requireServiceActor(tx, tenant.senderActor, 'outreach_send');
      await lockOutreachBatch(tx, workspaceId, batchId);
      await lockOutreachReplyStop(tx, workspaceId);
      await lockOutreachContact(tx, workspaceId, draft.contactRef);
      await tx.$executeRaw?.(Prisma.sql`
        SELECT id FROM public.outreach_send_job
        WHERE workspace_id = ${workspaceId}::uuid AND idempotency_key = ${idempotencyKey}
        FOR UPDATE
      `);
      await tx.$executeRaw?.(Prisma.sql`
        SELECT id FROM public.outreach_draft
        WHERE workspace_id = ${workspaceId}::uuid AND id = ${draft.id}::uuid
        FOR UPDATE
      `);

      const batch = await tx.outreachBatch.findFirst({
        where: { id: batchId, workspaceId },
        include: {
          approvals: {
            where: { state: 'APPROVED' },
            orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }],
          },
        },
      });
      if (lock.mode === 'db' && (
        batch?.sendLockToken !== lock.token || !batch.sendLockedUntil || batch.sendLockedUntil <= new Date()
      )) {
        return { status: 'DEFERRED', code: 'OUTREACH_BATCH_SEND_IN_PROGRESS' };
      }
      if (!batch || batch.status !== 'QUEUED' || batch.authorizationId !== authorizationId ||
        batch.contentHash !== approval.contentHash || batch.legacyHandoffUnconfirmed) {
        conflict('OUTREACH_APPROVAL_CHANGED', '批次内容、状态或授权已变化，请重新读取批次');
      }
      if (!sandbox && batch.mailboxId !== followup.preferredMailboxId) {
        return { status: 'DEFERRED', code: 'OUTREACH_MAILBOX_CHANGED' };
      }
      const currentApproval = batch.approvals.find((row) => previous
        ? row.retryOfSendId === previous.id
        : !row.retryOfSendId,
      );
      if (
        currentApproval?.id !== approval.id ||
        currentApproval.contentHash !== batch.contentHash ||
        (!followup.manualSingle && currentApproval.expiresAt <= new Date())
      ) {
        conflict('OUTREACH_APPROVAL_CHANGED', '当前草稿的批准已变化或过期');
      }
      const currentDraft = await tx.outreachDraft.findFirst({
        where: { id: draft.id, batchId, workspaceId, visibility: 'workspace' },
      });
      if (currentDraft?.status === 'SKIPPED') {
        return { status: 'SKIPPED', code: 'OUTREACH_DRAFT_STOPPED' };
      }
      if (!currentDraft || currentDraft.status !== 'APPROVED' ||
        currentDraft.contentHash !== draft.contentHash || currentDraft.approvedBy !== draft.approvedBy ||
        currentDraft.approvedAt?.getTime() !== draft.approvedAt?.getTime() ||
        currentDraft.contactRef !== draft.contactRef || currentDraft.contactPointId !== draft.contactPointId ||
        currentDraft.countryCode !== draft.countryCode || currentDraft.companyName !== draft.companyName ||
        !validOutreachSubject(currentDraft.subject) || currentDraft.subject !== draft.subject || currentDraft.body !== draft.body ||
        this.decryptDraftEmail(workspaceId, currentDraft.recipientEmail) !== draft.recipientEmail) {
        conflict('OUTREACH_DRAFT_NOT_APPROVED', '草稿内容或批准已变化，拒绝发送');
      }
      const latest = await tx.outreachSend.findFirst({
        where: { workspaceId, batchId, draftId: draft.id },
        orderBy: { attempt: 'desc' },
      });
      if (latest?.id !== previous?.id || (latest && latest.deliveryState !== 'NOT_SENT')) {
        return { status: 'DEFERRED', code: 'OUTREACH_ATTEMPT_CHANGED' };
      }

      const job = await tx.outreachSendJob.findFirst({ where: { workspaceId, idempotencyKey } });
      const stoppedByReply = !claim && job?.state === 'CANCELLED' && (
        job.lastError === 'AUTO_STOPPED_CONTACT_REPLIED' || job.lastError === 'AUTO_STOPPED_COMPANY_REPLIED'
      );
      // 排队已耗尽而当次没有准发记录时，管理员可继续原有的已批准尝试。
      const queueFailedBeforeHandoff = job?.state === 'FAILED' && job.approvalId === approval.id &&
        job.lastError !== HANDOFF_UNCONFIRMED && job.lastError !== REAPPROVAL_REQUIRED;
      const jobAvailable = claim
        ? job?.id === claim.id && job.state === 'CLAIMED' && job.claimToken === claim.claimToken
        : job?.state === 'PENDING' || stoppedByReply || queueFailedBeforeHandoff || (!job && !previous);
      if (!jobAvailable) {
        return { status: 'DEFERRED', code: 'OUTREACH_JOB_NOT_AVAILABLE' };
      }
      if ((job?.approvalId && job.approvalId !== approval.id) || (previous && !job?.approvalId)) {
        conflict('OUTREACH_APPROVAL_CHANGED', '当前作业不属于这次批准');
      }

      const replyId = currentDraft.contactReplyStopId;
      // 交接前在 reply-stop 锁内复查：预检之后才提交的待核也能拦下，且记为跳过，解除后不会自动补发。
      const reviewHeld = (await heldReviewDrafts(tx, workspaceId, [draft], this.crypto)).size > 0;
      const consent = await tx.outreachConsent.findFirst({
        where: { workspaceId, contactRef: draft.contactRef, channel: 'email' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const marketingEvidence = await currentMarketingEvidence(tx, workspaceId, draft, consent, this.crypto);
      const localDecision = evaluateEmailJurisdiction({
        marketingEvidence,
        countryCode: draft.countryCode,
        companyName: draft.companyName,
        consentStatus: consent?.status ?? 'MISSING',
        usPostalAddress: resolvedFooters.usPostalAddress,
        frSourceNotice: resolvedFooters.frSourceNoticeTemplate,
        globalFrSourceNotice: resolvedFooters.globalFrSourceNotice,
        contactProvenanceSource: resolvedFooters.provenanceByDraftId.get(draft.id) ?? null,
      });
      // 已有停联（回信、同公司停发、退订、禁联）与实验留出照原码记录；其余情况下受限地址一律记为跳过，
      // 不按可顺延的码延后，解除后也不会自动补发。
      let skipCode = replyId ? 'AUTO_STOPPED_CONTACT_REPLIED'
        : stoppedByReply ? job!.lastError
        : reviewHeld ? (localDecision.code === OPTED_OUT_CODE ? OPTED_OUT_CODE
          : precedesReviewHold(skip?.code) ?? RECIPIENT_REVIEW_HOLD)
          : !localDecision.allowed ? localDecision.code ?? 'JURISDICTION_REVIEW_REQUIRED' : skip?.code;
      if (skipCode === 'JURISDICTION_REVIEW_REQUIRED' || skipCode === ELIGIBILITY_DISABLED.code ||
        skipCode === 'FOLLOWUP_DELIVERY_NOT_VERIFIED' || skipCode === 'OUTREACH_CONSENT_NOT_VERIFIED' ||
        skipCode === 'OUTREACH_CONTACT_POINT_CHANGED' ||
        skipCode === 'OUTREACH_SANCTIONS_HOLD' || skipCode === 'OUTREACH_SANCTIONS_NOT_SCREENED') {
        return { status: 'DEFERRED', code: skipCode };
      }
      // Keep the existing permanent stops ahead of pending advice. Never wait for a network call under this lock.
      if (!skipCode && this.replyAdvice) {
        const decision = await this.replyAdvice.beforeDispatch(tx, workspaceId, draft.recipientEmail);
        if (decision === 'waiting') return {
          status: 'DEFERRED', code: 'OUTREACH_REPLY_ADVICE_PENDING', nextAttemptAt: new Date(Date.now() + 30_000),
        };
        if (decision === 'review') skipCode = RECIPIENT_REVIEW_HOLD;
      }
      const sendData = {
        workspaceId, batchId, draftId: draft.id, attempt, authorizationId, approvalId: approval.id,
        recipientEmail: this.encryptSendEmail(workspaceId, draft.recipientEmail),
        subjectHash: hashDraftField(draft.subject),
        bodyHash: hashDraftField(draft.body),
        mailboxAddress,
      };
      if (skipCode) {
        await tx.outreachSend.create({
          data: { ...sendData, status: 'SKIPPED', error: skipCode.slice(0, 1000) },
        });
        await tx.outreachDraft.update({ where: { id: draft.id }, data: { status: 'SKIPPED' } });
        if (job && !stoppedByReply) {
          await tx.outreachSendJob.update({
            where: { id: job.id }, data: { state: 'DONE', claimToken: null, lastError: skipCode },
          });
        }
        await this.recordDraftEvent(tenant, batchId, draft, 'DRAFT_SKIPPED', {
          code: skipCode,
          reason: replyId || stoppedByReply ? '已收到回信或停发记录'
            : skipCode === RECIPIENT_REVIEW_HOLD ? '该收件人有待核或已确认的拒联'
            : skipCode === localDecision.code && localDecision.message ? localDecision.message
            : skip?.message ?? localDecision.message,
          ...(replyId ? { replyId } : {}),
        });
        return { status: 'SKIPPED', code: skipCode };
      }

      if (plan.marketingEvidence !== marketingEvidence) {
        return { status: 'DEFERRED', code: 'OUTREACH_CONSENT_NOT_VERIFIED' };
      }
      if (!this.followupDraft) return { status: 'DEFERRED', code: 'FOLLOWUP_DELIVERY_NOT_VERIFIED' };
      const touch = await tx.followupTouch.findUnique({
        where: { workspaceId_draftId: { workspaceId, draftId: draft.id } },
        include: { delivery: { include: {
          engagement: { select: { buyerCompanyId: true } }, qualifiedLead: { select: { snapshot: true } },
        } } },
      });
      if (!touch || touch.id !== followup.verifiedTouchId || !followup.verified) {
        return { status: 'DEFERRED', code: 'FOLLOWUP_DELIVERY_CHANGED' };
      }
      if ((normalizeCountry(currentDraft.countryCode) === 'FR' || plan.checkedBuyerCompanyId) &&
          (!plan.checkedBuyerCompanyId || plan.checkedBuyerCompanyId !== touch.delivery.engagement.buyerCompanyId)) {
        return { status: 'DEFERRED', code: 'FOLLOWUP_DELIVERY_NOT_VERIFIED' };
      }
      this.followupDraft.requireCurrentLink(touch, draft.recipientEmail);
      await this.followupDraft.recheckDraft(tx, workspaceId, followup.verified);
      // 空间级 reply-stop 锁覆盖查询及准发写入。跨批次、换联系人编号或 UTC
      // 跨日都不能证明上一次未发。台账使用随机密文，只在本空间内解密比较。
      const address = draft.recipientEmail.trim().toLowerCase();
      let after: string | undefined;
      for (;;) {
        const unresolved: { id: string; recipientEmail: string }[] = await tx.outreachSend.findMany({
          where: {
            workspaceId, ...(after && { id: { gt: after } }),
            OR: [{ deliveryState: 'UNCONFIRMED' }, { status: 'FAILED', deliveryState: null }],
          },
          select: { id: true, recipientEmail: true }, orderBy: { id: 'asc' }, take: 128,
        });
        if (unresolved.some((row) => {
          const email = this.crypto
            ? this.crypto.decryptField(workspaceId, row.recipientEmail, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL)
            : row.recipientEmail;
          return email.trim().toLowerCase() === address;
        })) return { status: 'DEFERRED', code: HANDOFF_UNCONFIRMED };
        if (unresolved.length < 128) break;
        after = unresolved[unresolved.length - 1]!.id;
      }
      if (expectedSuppressionRevision !== null) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('outreach-global-dnc'), 0)`;
        const latest = await inspectWorkspacePendingSuppressions(tx, workspaceId, this.crypto);
        if (latest.mode === 'workspace_block') {
          return { status: 'DEFERRED', code: GLOBAL_SUPPRESSION_PENDING };
        }
        if (latest.mode === 'scoped') {
          const canonicalAddr = canonicalizeSuppressionChannel('email', draft.recipientEmail);
          if (!canonicalAddr || latest.pendingEmails.has(canonicalAddr)) {
            return { status: 'DEFERRED', code: RECIPIENT_SUPPRESSION_PENDING };
          }
        }
      }
      // lockOutreachReplyStop 已在本事务内串行化同空间的各批次。嵌套 withWorkspace
      // 共用该事务，复查用量、消费授权和写准发占位一同提交，传输在提交后进行。
      const reservedAt = new Date();
      const verdict = await this.checkCapacity(
        tenant, grant, draft, plan, mailboxAddress, followup.mailboxId, reservedAt,
        followup.overrideSendWindow === true,
        followup.manualSingle === true,
        followup.location,
      );
      if (verdict.action === 'DEFER') {
        return {
          status: 'DEFERRED',
          code: verdict.code,
          ...(verdict.nextAttemptAt ? { nextAttemptAt: verdict.nextAttemptAt } : {}),
        };
      }
      signal?.throwIfAborted();
      const authorizationUse = await this.authorization.consumeForDraft(tenant, grant, draft.id, {
        ignoreExpiry: followup.manualSingle === true,
      });
      signal?.throwIfAborted();
      if (!followup.manualSingle && currentApproval.expiresAt <= new Date()) {
        conflict('OUTREACH_APPROVAL_EXPIRED', '批准在逐封判定过程中过期');
      }
      const unsubscribe = await this.unsubscribe.issue(
        tenant, draft.contactRef, sandbox ? OUTREACH_SANDBOX_MAILBOX : draft.recipientEmail, sandbox,
      );
      const unsubscribeUrl = this.unsubscribeUrl(unsubscribe.token);
      const effectiveFooterLines =
        localDecision.footerLines.length > 0 ? localDecision.footerLines : plan.footerLines;
      const footer = [
        '---',
        ...effectiveFooterLines,
        `Désinscription / Abmelden / Unsubscribe: ${unsubscribeUrl}`,
      ].join('\r\n');
      const message: OutreachMailMessage = {
        to: draft.recipientEmail,
        subject: draft.subject,
        body: `${draft.body}\r\n\r\n${footer}`,
        messageId,
        headers: {
          'List-Unsubscribe': `<${unsubscribeUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      };
      const row = await tx.outreachSend.create({
        data: {
          ...sendData, createdAt: reservedAt, authorizationUse, messageId, unsubscribeTokenId: unsubscribe.tokenId, status: 'FAILED',
          deliveryState: 'UNCONFIRMED', error: HANDOFF_UNCONFIRMED,
        },
      });
      if (plan.emailState === 'CATCH_ALL_RISKY') {
        await this.recordDraftEvent(tenant, batchId, draft, 'CATCH_ALL_SEND_RECORDED', {
          stage: 'RESERVED', sendId: row.id, mailboxAddress, emailState: plan.emailState,
          recipientDomain: draft.recipientEmail.split('@')[1]?.trim().toLowerCase(),
        }, reservedAt);
      }
      if (followup.verifiedTouchId) {
        if (!this.followupMail) throw new Error('FOLLOWUP_MAIL_LINKS_UNAVAILABLE');
        await this.followupMail.recordOutbound(tx, workspaceId, followup.verifiedTouchId,
          row.id, messageId, draft.recipientEmail, followup.mailboxId);
      }
      if (job) {
        // 许可后即使进程消失，队列也不能重新发这封。
        await tx.outreachSendJob.update({
          where: { id: job.id }, data: { state: 'FAILED', claimToken: null, lastError: HANDOFF_UNCONFIRMED },
        });
      }
      await this.recordDraftEvent(tenant, batchId, draft, 'SEND_PERMITTED', {
        sendId: row.id, approvalId: approval.id, authorizationId, authorizationUse, attempt,
        ...(job ? { jobId: job.id } : {}),
        ...(followup.overrideSendWindow ? { overrideSendWindow: true } : {}),
      });
      return { status: 'PERMITTED', sendId: row.id, jobId: job?.id, reservedAt, message };
    });
  }

  // Commit the protocol result independently before updating business records.
  // A crash before this commit remains unknown. Hard bounces also need their
  // original suppression/writeback path and cannot be released by this review.
  private async journalReceipt(
    tenant: OutreachTenant, draft: OutreachDraft,
    dispatch: Extract<DispatchDecision, { status: 'PERMITTED' }>,
    mailboxAddress: string, messageId: string, statusCode: number, at: Date,
  ) {
    const { workspaceId } = tenant;
    await this.prisma.withWorkspace(workspaceId, async tx => {
      const row = await tx.outreachSend.findFirst({ where: {
        workspaceId, id: dispatch.sendId, batchId: draft.batchId, draftId: draft.id,
        mailboxAddress, messageId, deliveryState: 'UNCONFIRMED',
      } });
      if (!row || !messageId || dispatch.message.messageId !== messageId) mismatch();
      const observedAt = at.toISOString();
      await tx.outreachBatchEvent.create({ data: {
        workspaceId, batchId: draft.batchId, actor: tenant.userId, type: receiptEvent,
        detail: { draftId: draft.id, sendId: row.id, statusCode, observedAt,
          fingerprint: receiptFingerprint(row, statusCode, observedAt) },
      } });
    });
  }

  async listHandoffs(tenant: OutreachTenant, batchId: string) {
    if (!UUID_RE.test(batchId)) notFound();
    const { workspaceId } = tenant;
    return this.prisma.withWorkspace(workspaceId, async tx => {
      await requireReviewer(tx, tenant);
      const batch = await tx.outreachBatch.findFirst({ where: { workspaceId, id: batchId, ...dispatchableBatchScope },
        select: { legacyHandoffUnconfirmed: true } });
      if (!batch) notFound();
      const pending = await tx.outreachSend.findMany({
        where: { workspaceId, batchId, status: 'FAILED',
          OR: [{ deliveryState: 'UNCONFIRMED' }, { deliveryState: null }] },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      if (!pending.length) return [];
      const events = await tx.outreachBatchEvent.findMany({ where: {
        workspaceId, batchId, type: { in: ['SEND_PERMITTED', receiptEvent, requestedEvent] },
      } });
      return pending.map(row => {
        const evidence = handoffEvidence(row, events);
        const known = evidence.known && !batch.legacyHandoffUnconfirmed;
        return {
          sendId: row.id, draftId: row.draftId, attempt: row.attempt, createdAt: row.createdAt.toISOString(),
          mailboxDomain: row.mailboxAddress.split('@')[1] ?? null, messageId: known ? row.messageId : null,
          known, proof: known ? evidence.proof : null, requested: evidence.requested,
          statusCode: known ? evidence.receipt?.statusCode ?? null : null,
        };
      });
    });
  }

  async reviewHandoff(tenant: OutreachTenant, batchId: string, input: HandoffInput) {
    if (!UUID_RE.test(batchId)) notFound();
    const { workspaceId, userId } = tenant;
    return this.prisma.withWorkspace(workspaceId, async tx => {
      await lockFollowupProjection(tx, workspaceId);
      await lockFollowupClass(tx, workspaceId, 'shared');
      await requireReviewer(tx, tenant);
      await lockOutreachBatch(tx, workspaceId, batchId);
      await lockOutreachReplyStop(tx, workspaceId);
      const batch = await tx.outreachBatch.findFirst({
        where: { workspaceId, id: batchId, ...dispatchableBatchScope },
        include: { drafts: { where: { visibility: 'workspace', status: { notIn: ['REJECTED', 'DRAFT'] } } } },
      });
      if (!batch || batch.legacyHandoffUnconfirmed || !batch.contentHash) mismatch();
      if (batch.sendLockToken && (!batch.sendLockedUntil || batch.sendLockedUntil > new Date())) {
        conflict('OUTREACH_BATCH_SEND_IN_PROGRESS', '本批次仍在执行，请稍后刷新。');
      }
      const row = await tx.outreachSend.findFirst({
        where: { workspaceId, batchId, id: input.sendId, messageId: input.messageId,
          mailboxAddress: input.mailboxAddress },
      });
      if (!row?.messageId || !row.approvalId || !row.authorizationId || !row.authorizationUse) mismatch();
      const events = await tx.outreachBatchEvent.findMany({
        where: { workspaceId, batchId, type: { in: ['SEND_PERMITTED', receiptEvent, requestedEvent, confirmedEvent] },
          detail: { path: ['sendId'], equals: row.id } },
      });
      const evidence = handoffEvidence(row, events);
      if (!evidence.known) mismatch();
      if (row.deliveryState !== 'UNCONFIRMED' || row.status !== 'FAILED') {
        if (input.action === 'confirm' && evidence.confirmed && row.deliveryState === evidence.proof) {
          return { state: row.deliveryState, replayed: true };
        }
        mismatch();
      }
      const drafts = batch.drafts.map(draft => ({
        ...draft, recipientEmail: this.decryptDraftEmail(workspaceId, draft.recipientEmail),
      }));
      const draft = drafts.find(item => item.id === row.draftId);
      if (!draft || draft.contentHash !== batch.contentHash || !draft.approvedAt || !draft.approvedBy ||
          hashOutreachDrafts(drafts) !== batch.contentHash || row.subjectHash !== hashDraftField(draft.subject) ||
          row.bodyHash !== hashDraftField(draft.body)) mismatch();
      await lockOutreachContact(tx, workspaceId, draft.contactRef);
      const recipient = this.crypto
        ? this.crypto.decryptField(workspaceId, row.recipientEmail, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL)
        : row.recipientEmail;
      if (recipient !== draft.recipientEmail) mismatch();
      const approval = await tx.outreachBatchApproval.findFirst({
        where: { workspaceId, batchId, id: row.approvalId, contentHash: batch.contentHash, state: 'APPROVED' },
      });
      const latest = await tx.outreachSend.findFirst({
        where: { workspaceId, batchId, draftId: draft.id }, orderBy: { attempt: 'desc' },
      });
      // Confirm the original use, without reauthorizing it or changing expiry.
      const consumed = await tx.campaignExecutionAuthorization.findFirst({
        where: { workspaceId, id: row.authorizationId, uses: { gte: row.authorizationUse } },
        select: { id: true },
      });
      if (!approval || !consumed || latest?.id !== row.id) mismatch();
      if (evidence.jobId && !await tx.outreachSendJob.findFirst({ where: {
        workspaceId, batchId, draftId: draft.id, id: evidence.jobId,
        idempotencyKey: sendJobKey(batchId, draft.id, row.attempt), approvalId: row.approvalId,
      } })) mismatch();
      if (input.action === 'request' && evidence.requested) return { state: 'UNCONFIRMED', replayed: true };
      const confirm = input.action === 'confirm';
      if (confirm) {
        if (!evidence.receipt || !evidence.proof) mismatch();
        const accepted = evidence.proof === 'ACCEPTED';
        // Nested withWorkspace joins this transaction, including the existing
        // counters and outcome. This path never calls the transport or enqueues a job.
        await this.finishDispatch(tenant, draft, {
          status: 'PERMITTED', sendId: row.id, jobId: evidence.jobId,
        }, {
          status: accepted ? 'SENT' : 'FAILED', deliveryState: evidence.proof,
          messageId: row.messageId, smtpStatusCode: evidence.receipt.statusCode,
          ...(accepted ? { sentAt: new Date(evidence.receipt.observedAt) }
            : { bounceType: 'SOFT', error: REAPPROVAL_REQUIRED }),
        });
        if (batch.status === 'QUEUED') {
          await settleStoppedBatches(tx, workspaceId, [batchId], userId, { reason: 'receipt_review', sendId: row.id });
        }
      }
      const state = confirm ? evidence.proof : 'UNCONFIRMED';
      const detail = { sendId: row.id, draftId: row.draftId, attempt: row.attempt, state };
      await tx.outreachBatchEvent.create({ data: { workspaceId, batchId, actor: userId,
        type: confirm ? confirmedEvent : requestedEvent, detail } });
      await tx.auditLog.create({ data: { workspaceId, realm: 'tenant', actorId: userId,
        action: 'outreach.handoff.' + input.action, target: row.id, detail } });
      await this.persistAuditPackage(tenant, batchId, userId);
      return { state, replayed: false };
    });
  }

  private async finishDispatch(
    tenant: OutreachTenant,
    draft: OutreachDraft,
    dispatch: Pick<Extract<DispatchDecision, { status: 'PERMITTED' }>, 'status' | 'sendId' | 'jobId'>,
    receipt: Prisma.OutreachSendUpdateInput & { status: 'SENT' | 'FAILED'; deliveryState: string },
    hardReject?: { code: string },
  ): Promise<void> {
    await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const { workspaceId } = tenant;
      await lockFollowupProjection(tx, workspaceId);
      await lockFollowupClass(tx, workspaceId, 'shared');
      if (hardReject) {
        await lockOutreachReplyStop(tx, workspaceId);
        await lockOutreachContact(tx, workspaceId, draft.contactRef);
      }
      // 重复确认不再写作业、计数或业务事件。迟到的未知结果不能覆盖终态。
      const current = await tx.outreachSend.findFirst({
        where: { id: dispatch.sendId, workspaceId, batchId: draft.batchId, draftId: draft.id },
        select: { deliveryState: true, messageId: true },
      });
      if (!current || (receipt.messageId && current.messageId !== receipt.messageId)) {
        conflict('OUTREACH_RECEIPT_MISMATCH', '回执与原发送尝试不一致');
      }
      if (current.deliveryState !== 'UNCONFIRMED') {
        if (current.deliveryState === receipt.deliveryState || receipt.deliveryState === 'UNCONFIRMED') return;
        conflict('OUTREACH_RECEIPT_CONFLICT', '回执与已确认的交接结果冲突，需核对');
      }
      const saved = await tx.outreachSend.update({
        where: { id: dispatch.sendId, workspaceId: tenant.workspaceId, deliveryState: 'UNCONFIRMED' },
        data: receipt.deliveryState === 'ACCEPTED'
          ? { ...receipt, error: null, bounceType: null, smtpResponse: null }
          : receipt,
      });
      if (hardReject && saved.deliveryState === 'NOT_SENT' && saved.bounceType === 'HARD') {
        const address = this.crypto
          ? this.crypto.decryptField(workspaceId, saved.recipientEmail, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL)
          : saved.recipientEmail;
        if (address.trim().toLowerCase() !== draft.recipientEmail.trim().toLowerCase()) {
          conflict('OUTREACH_RECEIPT_MISMATCH', '硬退信地址与原发送不一致');
        }
        // 所有永久性 5xx 硬退（含 5.1.1 / 5.1.10 / 5.7.1 / 裸 550 等）均在同一事务内落本空间精确地址锁，
        // 消除有联系点回写排空前重发窗口，且使用 email_bounce 通道不连坐同公司其他职能邮箱。
        if (!hardReject.code || isPermanentBounceCode(hardReject.code)) {
          await tx.outreachConsent.create({ data: {
            workspaceId, contactRef: draft.contactRef, channel: 'email_bounce', status: 'OPT_OUT',
            source: 'smtp:hard_bounce', lawfulBasis: 'undeliverable',
            evidence: {
              sendId: saved.id,
              bounceAddressKey: reviewAddressKey(this.crypto, workspaceId, address.trim().toLowerCase()),
              ...(hardReject.code ? { smtpCode: hardReject.code } : {}),
            },
          } });
        }
        if (draft.contactPointId) {
          await this.writeback.enqueueTx(tx, workspaceId, {
            contactPointId: draft.contactPointId, origin: { kind: 'send', id: saved.id },
            event: 'hard_bounce', messageId: 'saas-smtp-' + saved.id,
            smtpCode: hardReject.code, receivedAt: saved.createdAt,
          });
        }
      }
      if (dispatch.jobId) {
        await tx.outreachSendJob.updateMany({
          where: {
            id: dispatch.jobId, workspaceId, batchId: saved.batchId, draftId: saved.draftId,
            idempotencyKey: sendJobKey(saved.batchId, saved.draftId, saved.attempt),
            state: { not: 'CANCELLED' },
          },
          data: {
            state: receipt.status === 'SENT' ? 'DONE' : 'FAILED',
            lastError: receipt.status === 'SENT' ? null
              : receipt.deliveryState === 'NOT_SENT' ? REAPPROVAL_REQUIRED : HANDOFF_UNCONFIRMED,
          },
        });
      }
      await tx.outreachDraft.updateMany({
        where: {
          id: draft.id, workspaceId: tenant.workspaceId,
          ...(receipt.status === 'FAILED' ? { status: { in: ['APPROVED', 'FAILED'] } } : {}),
        },
        data: { status: receipt.status },
      });
      if (saved.deliveryState === 'ACCEPTED' && saved.sentAt && saved.smtpStatusCode === 250) {
        // 只有第一次确认能递进资产计数，迟到确认也归属原准发日。写回失败时整笔仍待核。
        if (saved.mailboxAddress !== OUTREACH_SANDBOX_MAILBOX) {
          const mailbox = await tx.outreachMailbox.findUnique({
            where: { workspaceId_address: { workspaceId, address: saved.mailboxAddress } },
            select: { id: true, workspaceId: true, domainId: true, lastSendAt: true },
          });
          if (mailbox) {
            await this.mailboxes.recordSend(mailbox, draft.recipientEmail, saved.createdAt);
            if (mailbox.lastSendAt && mailbox.lastSendAt > saved.createdAt) {
              await tx.outreachMailbox.update({
                where: { id: mailbox.id, workspaceId }, data: { lastSendAt: mailbox.lastSendAt },
              });
            }
          }
        }
        const message = await tx.followupMessage.findUnique({
          where: { workspaceId_sendId: { workspaceId, sendId: saved.id } },
          include: { thread: { include: { touch: outcomeTouch } } },
        });
        const link = linkOutcomeTouch(message?.thread?.touch, message?.threadId ?? undefined);
        await appendFollowupOutcome(tx, {
          workspaceId, origin: { kind: 'send', id: saved.id, revision: 2 },
          stamp: { kind: 'send', id: saved.id, revision: 2 }, eventType: 'smtp_accepted',
          producerCode: 'outreach_sender', actorKind: tenant.senderActor ? 'service' : 'user', actorRef: tenant.userId, observed: 'system_observed',
          occurredAt: saved.sentAt, link: { ...link, subjectRef: link.subjectRef ?? draft.contactRef, contactPointId: link.contactPointId ?? draft.contactPointId },
          evidence: { kind: 'send_attempt', id: saved.id },
        });
        await tx.auditLog.create({ data: {
          workspaceId, realm: tenant.senderActor ? 'service' : 'tenant', actorId: tenant.userId, action: 'outreach.smtp.accepted', target: saved.id,
          detail: { reason: 'smtp_receipt', smtpStatusCode: 250 },
        } });
      }
    });
  }

  private async recordDraftEvent(
    tenant: OutreachTenant,
    batchId: string,
    draft: PreflightDraft,
    type: string,
    detail: Record<string, unknown>,
    createdAt?: Date,
  ): Promise<void> {
    // 不顺延吞错：影子/顺延事件是这两种运行状态的唯一证据，写失败必须暴露。
    await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachBatchEvent.create({
        data: {
          workspaceId: tenant.workspaceId,
          batchId,
          type,
          createdAt,
          actor: tenant.userId,
          detail: {
            draftId: draft.id,
            contactRef: draft.contactRef,
            countryCode: normalizeCountry(draft.countryCode),
            jurisdictionPolicy: outreachJurisdictionPolicy(draft.countryCode, {
              companyName: draft.companyName,
            }),
            ...detail,
          } as Prisma.InputJsonValue,
        },
      }),
    );
  }

  /**
   * 门拒绝也留审计工件（13-1 G4）：批次事件 + 审计包 + audit.record，然后抛 409/503。
   * 不写 outreach_send：没有发生任何发送尝试。
   */
  private async rejectBatch(
    tenant: OutreachTenant,
    batchId: string,
    code: string,
    message: string,
    status: 'conflict' | 'unavailable' = 'conflict',
    extraDetail: Record<string, unknown> = {},
  ): Promise<never> {
    const detail = { code, message, ...extraDetail };
    await this.prisma
      .withWorkspace(tenant.workspaceId, (tx) =>
        tx.outreachBatchEvent.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId,
            type: 'BATCH_REJECTED',
            actor: tenant.userId,
            detail: detail as Prisma.InputJsonValue,
          },
        }),
      )
      .catch(() => undefined);
    await this.persistAuditPackage(tenant, batchId, tenant.userId).catch(() => undefined);
    await this.audit
      .record({
        realm: tenant.senderActor ? 'service' : 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'outreach.batch.rejected',
        target: batchId,
        detail,
      })
      .catch(() => undefined);
    if (status === 'unavailable') {
      throw new ServiceUnavailableException({ error: { code, message } });
    }
    throw new ConflictException({ error: { code, message } });
  }

  private unsubscribeUrl(token: string): string {
    const base = this.config.OUTREACH_UNSUBSCRIBE_BASE_URL.replace(/\/+$/, '');
    return `${base}/api/public/outreach/unsubscribe?token=${encodeURIComponent(token)}`;
  }

  /**
   * 发送前逐封预检（P4-01）：
   * 1) 法域同意门（DE/AT 无 OPT_IN 不发；US/FR 缺页脚配置不发；其它法域 REVIEW_REQUIRED）；
   * 2) DNC 命中（租户/平台），查询失败 fail closed（整批不发送）。
   * 控制面（窗口/限速/额度）在发送循环里逐封评估——必须看到本批已发计数才有效。
   */
  private async preflightDrafts(
    tenant: OutreachTenant,
    drafts: ReadonlyArray<PreflightDraft>,
    holdout: ReadonlySet<string> = new Set(),
    currentEvidence?: SendEvidence,
  ): Promise<Map<string, DraftPreflight>> {
    const result = new Map<string, DraftPreflight>();
    if (drafts.length === 0) return result;

    const contactRefs = [...new Set(drafts.map((draft) => draft.contactRef))];
    const consents = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachConsent.findMany({
        where: {
          workspaceId: tenant.workspaceId,
          channel: 'email',
          contactRef: { in: contactRefs },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    );
    const latest = new Map<string, (typeof consents)[number]>();
    for (const consent of consents) {
      if (!latest.has(consent.contactRef)) latest.set(consent.contactRef, consent);
    }
    // 疑似拒联待核或已确认拒联：同地址跨批次、跨联系人都受限，开关关闭后照样生效。
    // 判定顺序：实验留出 → 已有退订 → 禁联 → 待核。待核只顶替其余可顺延或可补救的码，
    // 确保受限草稿记为跳过，同时不遮住既有永久停联。
    const [reviewHeld, resolvedFooters] = await Promise.all([
      this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
        heldReviewDrafts(tx, tenant.workspaceId, drafts, this.crypto)),
      this.resolveFooters(tenant, drafts),
    ]);
    const heldDraftIds = new Set<string>();
    for (const draft of drafts) {
      if (holdout.has(draft.contactRef)) {
        result.set(draft.id, {
          skip: {
            code: 'OUTREACH_HOLDOUT',
            message: '该联系人属于运行中实验的 holdout 组，实验窗口内不得触达',
            countryCode: normalizeCountry(draft.countryCode),
            jurisdictionPolicy: outreachJurisdictionPolicy(draft.countryCode, {
              companyName: draft.companyName,
            }),
          },
          footerLines: [],
        });
        continue;
      }
      const marketingEvidence = outreachJurisdictionPolicy(draft.countryCode) === 'OPT_OUT'
        ? undefined
        : await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
          currentMarketingEvidence(tx, tenant.workspaceId, draft, latest.get(draft.contactRef), this.crypto));
      const decision = evaluateEmailJurisdiction({
        marketingEvidence,
        countryCode: draft.countryCode,
        companyName: draft.companyName,
        consentStatus: latest.get(draft.contactRef)?.status ?? 'MISSING',
        usPostalAddress: resolvedFooters.usPostalAddress,
        frSourceNotice: resolvedFooters.frSourceNoticeTemplate,
        globalFrSourceNotice: resolvedFooters.globalFrSourceNotice,
        contactProvenanceSource: resolvedFooters.provenanceByDraftId.get(draft.id) ?? null,
      });
      if (decision.code !== OPTED_OUT_CODE && reviewHeld.has(draft.id)) {
        heldDraftIds.add(draft.id);
        result.set(draft.id, {
          skip: {
            code: RECIPIENT_REVIEW_HOLD,
            message: '该收件人有待核或已确认的拒联，暂不发送',
            countryCode: normalizeCountry(draft.countryCode),
            jurisdictionPolicy: decision.policy,
          },
          footerLines: [],
        });
        continue;
      }
      if (!decision.allowed) {
        result.set(draft.id, {
          skip: {
            code: decision.code ?? 'JURISDICTION_REVIEW_REQUIRED',
            message: decision.message ?? '法域策略拒绝',
            countryCode: normalizeCountry(draft.countryCode),
            jurisdictionPolicy: decision.policy,
          },
          footerLines: [],
        });
      } else {
        result.set(draft.id, {
          footerLines: decision.footerLines,
          marketingEvidence,
          ...(decision.advisoryCode
            ? { advisoryCode: decision.advisoryCode, advisoryMessage: decision.advisoryMessage }
            : {}),
        });
      }
    }

    // 受限草稿照常查禁联：命中时显示禁联码；禁联服务不可用时整批失败关闭。
    const remaining = drafts.filter((draft) => !result.get(draft.id)?.skip || heldDraftIds.has(draft.id));
    if (remaining.length > 0) {
      let suppressed: Map<string, string[]>;
      try {
        suppressed = await this.dnc.check(
          tenant,
          remaining.map((draft) => draft.recipientEmail),
        );
      } catch {
        throw new ServiceUnavailableException({
          error: {
            code: 'OUTREACH_DNC_UNAVAILABLE',
            message: '禁联名单检查失败，拒绝发送',
          },
        });
      }
      for (const draft of remaining) {
        const hit = suppressed.get(draft.recipientEmail.trim().toLowerCase());
        if (hit && hit.length > 0) {
          const entry = result.get(draft.id)!;
          entry.skip = {
            code: `OUTREACH_DNC_BLOCKED: ${hit.join(',')}`,
            message: '收件邮箱在禁联名单或全局抑制中',
            countryCode: normalizeCountry(draft.countryCode),
            jurisdictionPolicy: outreachJurisdictionPolicy(draft.countryCode, {
              companyName: draft.companyName,
            }),
          };
        }
      }
    }
    const forCheck = drafts.filter((draft) => !result.get(draft.id)?.skip);
    const enabled = this.config.OUTREACH_ENGINE_ELIGIBILITY_ENABLED === true;
    const check = async (emails: string[], exact?: ExactContact) => {
      try {
        return await this.eligibility.check(tenant, emails, exact);
      } catch {
        throw new ServiceUnavailableException({
          error: { code: 'OUTREACH_ELIGIBILITY_UNAVAILABLE', message: '联系人可触达性检查失败，拒绝发送' },
        });
      }
    };
    // 法国须精确核对公司的登记限制，用途和同意也只针对本封的目标转交。
    const exactRequired = (draft: PreflightDraft) =>
      normalizeCountry(draft.countryCode) === 'FR' || Boolean(result.get(draft.id)?.marketingEvidence);
    const ordinary = forCheck.filter((draft) => !exactRequired(draft));
    const outcomes = enabled && ordinary.length
      ? await check(ordinary.map((draft) => draft.recipientEmail)) : undefined;
    for (const draft of forCheck) {
      const entry = result.get(draft.id)!;
      const countryCode = normalizeCountry(draft.countryCode);
      const jurisdictionPolicy = outreachJurisdictionPolicy(draft.countryCode, { companyName: draft.companyName });
      const email = draft.recipientEmail.trim().toLowerCase();
      let outcome = outcomes?.get(email);
      const stop = (code: string, message: string) => {
        entry.skip = { code, message, countryCode, jurisdictionPolicy };
      };
      if ((draft.contactPointId || countryCode === 'FR') && !enabled) {
        stop(ELIGIBILITY_DISABLED.code, ELIGIBILITY_DISABLED.message);
        continue;
      }
      let buyerCompanyId = draft.followupTouch?.delivery.engagement.buyerCompanyId;
      // 同一地址可能属于多个联系点。禁止把另一人的资格套到本次交付。
      if (!draft.contactPointId) {
        try {
          if (!this.followupDraft) throw new Error('缺少来源核验服务');
          const verified = currentEvidence !== undefined ? currentEvidence :
            await this.followupDraft.verifySend(tenant.workspaceId, draft.id, draft.recipientEmail,
              { tenant, batchId: draft.batchId, draft });
          if (!verified || verified.email !== draft.recipientEmail ||
              !verified.companyChannelRef || verified.contactPointId !== null) {
            throw new Error('交付与草稿不匹配');
          }
          buyerCompanyId = verified.source.buyerCompanyId;
        } catch (error) {
          const safe = safeFollowupDeferReason(errorCodeOf(error, 'FOLLOWUP_DELIVERY_NOT_VERIFIED'));
          stop(safe.code, safe.reason);
          continue;
        }
      }
      if (exactRequired(draft)) {
        if (!buyerCompanyId || buyerCompanyId !== draft.followupTouch?.delivery.engagement.buyerCompanyId) {
          stop('FOLLOWUP_DELIVERY_NOT_VERIFIED', '无法核对买方登记来源，暂不发送');
          continue;
        }
        entry.checkedBuyerCompanyId = buyerCompanyId;
        // 公司邮箱即使不查个人点，也必须有本次交付绑定的同一买方。
        if (!enabled) continue;
        outcome = (await check([email], {
          buyerCompanyId,
          ...(draft.contactPointId ? { contactPointId: draft.contactPointId } : {}),
          ...(entry.marketingEvidence === 'consent' ? { hasExplicitConsent: true } : {}),
          ...(entry.marketingEvidence === 'purpose' ? { hasPurposeEvidence: true } : {}),
        })).get(email);
        if (!outcome || outcome.buyerCompanyId !== buyerCompanyId || outcome.diffusionCommerciale === undefined) {
          stop('FOLLOWUP_DELIVERY_NOT_VERIFIED', '无法核对买方登记来源，暂不发送');
          continue;
        }
      }
      if (!exactRequired(draft) && draft.contactPointId && outcome?.found && outcome.contactPointId !== draft.contactPointId) {
        outcome = (await check([email], { contactPointId: draft.contactPointId })).get(email);
      }
      if (outcome?.diffusionCommerciale === false) {
        stop('OUTREACH_COMMERCIAL_REFUSED', '登记来源明确拒绝商业推介，禁止营销发送');
        continue;
      }
      // 公司渠道可能没有个人联系点。即使查无此点，登记地与本封适用的市场也不能冲突。
      const registered = normalizeCountry(outcome?.countryCode);
      if (registered && registered !== countryCode &&
          !(['GB', 'UK'].includes(registered) && ['GB', 'UK'].includes(countryCode)) &&
          (exactRequired(draft) || registered === 'FR' || outreachJurisdictionPolicy(registered) !== 'OPT_OUT')) {
        stop('FOLLOWUP_DELIVERY_NOT_VERIFIED', '买方登记市场与邮件交付不一致，暂不发送');
        continue;
      }
      // 未查询不能写为 VALID，查询已开启时也只有明确查无此点才可单用交付依据。
      if (!draft.contactPointId && (!enabled || outcome?.found === false)) continue;
      if (requiresEngineReview(outcome)) {
        entry.skip = { code: 'JURISDICTION_EMBARGOED', message: '该收件人位于制裁禁运国家或地区，禁止发信',
          countryCode, jurisdictionPolicy: 'REVIEW_REQUIRED' };
      } else if (draft.contactPointId && (!outcome?.found || outcome.contactPointId !== draft.contactPointId)) {
        stop('OUTREACH_CONTACT_POINT_CHANGED', '当前核验的联系点与草稿绑定不一致，暂不发送');
      } else if (!outcome || !allowsEmailOutreach(outcome, draft.contactPointId)) {
        stop(`OUTREACH_ELIGIBILITY_BLOCKED: ${outcome?.state ?? 'UNKNOWN'}`,
          outcome?.state === 'CATCH_ALL_RISKY'
            ? '该通配邮箱当前未通过送达风险检查'
            : '引擎联系人核验未通过，暂不发送');
      } else {
        entry.emailState = outcome.state;
        if (outcome.catchAllPolicy !== undefined) entry.catchAllPolicy = outcome.catchAllPolicy;
      }
    }

    return result;
  }

  /**
   * 审计包预览/导出：谁批、何时、发什么、合规依据，全部来自当前数据库事实。
   * 发送前后各持久化一份（内容寻址），保证事后可追溯。
   */
  async getAuditPackage(tenant: OutreachTenant, batchId: string) {
    if (!UUID_RE.test(batchId)) notFound();
    return this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const assembled = await this.assembleAuditPackageTx(tx, tenant, batchId);
      if (!assembled) notFound();
      const persisted = await tx.outreachAuditPackage.findFirst({
        where: {
          workspaceId: tenant.workspaceId,
          batchId,
          packageHash: assembled.packageHash,
        },
      });
      return {
        package: assembled.package,
        packageHash: assembled.packageHash,
        persistedAt: persisted?.createdAt ?? null,
      };
    });
  }

  private async persistAuditPackage(
    tenant: OutreachTenant,
    batchId: string,
    actor: string,
  ) {
    await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const assembled = await this.assembleAuditPackageTx(tx, tenant, batchId);
      if (!assembled) return;
      const exists = await tx.outreachAuditPackage.findFirst({
        where: { batchId, packageHash: assembled.packageHash },
        select: { id: true },
      });
      if (exists) return;
      await tx.outreachAuditPackage
        .create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId,
            contentHash: assembled.contentHash,
            package: assembled.package as Prisma.InputJsonValue,
            packageHash: assembled.packageHash,
            createdBy: actor,
          },
        })
        .catch(() => undefined);
    });
  }

  private async assembleAuditPackageTx(
    tx: Prisma.TransactionClient,
    tenant: OutreachTenant,
    batchId: string,
  ) {
    const batch = await tx.outreachBatch.findFirst({
      where: { workspaceId: tenant.workspaceId, id: batchId, ...visibleBatch(tenant) },
      include: {
        drafts: { where: visibleDraft(tenant), orderBy: { createdAt: 'asc' } },
        approvals: { orderBy: { createdAt: 'desc' } },
        events: { orderBy: { createdAt: 'asc' } },
        sends: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!batch) return null;

    const contactRefs = [...new Set(batch.drafts.map((draft) => draft.contactRef))];
    const consents =
      contactRefs.length > 0
        ? await tx.outreachConsent.findMany({
            where: {
              workspaceId: tenant.workspaceId,
              channel: 'email',
              contactRef: { in: contactRefs },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          })
        : [];
    const latestConsent = new Map<string, (typeof consents)[number]>();
    for (const consent of consents) {
      if (!latestConsent.has(consent.contactRef)) {
        latestConsent.set(consent.contactRef, consent);
      }
    }

    const batchApprovals = batch.approvals.filter((row) => !row.retryOfSendId);
    const approval = batchApprovals.find((row) => row.state === 'APPROVED') ?? batchApprovals[0] ?? null;

    // P4-14 + M9 BYO 审计包扩展：优先读取批次绑定或租户 BYO 发信箱，回退旧 env 地址。
    const preferredMailboxId = (batch as { mailboxId?: string | null }).mailboxId ?? null;
    const senderAddressFromConfig = this.config.OUTREACH_SMTP_FROM_ADDRESS?.toLowerCase();
    const mailboxAsset = preferredMailboxId
      ? await tx.outreachMailbox.findFirst({
          where: { workspaceId: tenant.workspaceId, id: preferredMailboxId },
        })
      : senderAddressFromConfig
        ? await tx.outreachMailbox.findFirst({
            where: { workspaceId: tenant.workspaceId, address: senderAddressFromConfig },
          })
        : await tx.outreachMailbox.findFirst({
            where: { workspaceId: tenant.workspaceId, state: 'ACTIVE' },
            orderBy: { createdAt: 'asc' },
          });
    const senderAddress = mailboxAsset?.address ?? senderAddressFromConfig;
    const senderDomain = senderAddress?.split('@')[1];
    const [domainRow, breakers] = await Promise.all([
      senderDomain
        ? tx.outreachDomain.findFirst({
            where: { workspaceId: tenant.workspaceId, domain: senderDomain },
          })
        : Promise.resolve(null),
      tx.outreachBreaker.findMany({
        where: { workspaceId: tenant.workspaceId },
      }),
    ]);
    const latestSeed = domainRow
      ? await tx.outreachSeedTest.findFirst({
          where: { domainId: domainRow.id },
          orderBy: { testedAt: 'desc' },
        })
      : null;

    const packageData = {
      schemaVersion: 'outreach-audit-package/v1',
      generatedAt: new Date().toISOString(),
      workspaceId: tenant.workspaceId,
      batch: {
        id: batch.id,
        name: batch.name,
        campaignId: batch.campaignId,
        authorizationId: batch.authorizationId,
        status: batch.status,
        legacyHandoffUnconfirmed: batch.legacyHandoffUnconfirmed,
        contentHash: batch.contentHash,
        createdBy: batch.createdBy,
        submittedAt: batch.submittedAt?.toISOString() ?? null,
        decidedAt: batch.decidedAt?.toISOString() ?? null,
        queuedAt: batch.queuedAt?.toISOString() ?? null,
      },
      approval: approval
        ? {
            id: approval.id,
            state: approval.state,
            contentHash: approval.contentHash,
            requestedBy: approval.requestedBy,
            decidedBy: approval.decidedBy,
            decidedAt: approval.decidedAt?.toISOString() ?? null,
            expiresAt: approval.expiresAt.toISOString(),
            decisionReason: approval.decisionReason,
            selfApproval:
              approval.requestedBy !== null && approval.requestedBy === approval.decidedBy,
          }
        : null,
      authorization: {
        id: batch.authorizationId,
        consumedUses: new Set(batch.sends
          .filter((send) => send.authorizationId === batch.authorizationId && send.authorizationUse != null)
          .map((send) => send.authorizationUse)).size,
      },
      mailbox: mailboxAsset
        ? {
            address: mailboxAsset.address,
            warmupStage: mailboxAsset.warmupStage,
            state: mailboxAsset.state,
            dailyCap: mailboxAsset.dailyCap,
            weeklyCap: mailboxAsset.weeklyCap,
            lastSendAt: mailboxAsset.lastSendAt?.toISOString() ?? null,
          }
        : null,
      seedTest: latestSeed
        ? {
            testedAt: latestSeed.testedAt.toISOString(),
            provider: latestSeed.provider,
            inboxPct: latestSeed.inboxPct,
            spamPct: latestSeed.spamPct,
            reportRef: latestSeed.reportRef,
          }
        : null,
      jurisdictionPolicyVersion: 'outreach-jurisdiction/v1',
      health: {
        breakers: breakers.map((breaker) => ({
          scope: breaker.scope,
          scopeRef: breaker.scopeRef,
          state: breaker.state,
          reason: breaker.reason,
          openedAt: breaker.openedAt?.toISOString() ?? null,
        })),
      },
      drafts: batch.drafts.map((draft) => {
        const consent = latestConsent.get(draft.contactRef);
        const decryptedEmail = this.decryptDraftEmail(tenant.workspaceId, draft.recipientEmail);
        return {
          draftId: draft.id,
          contactRef: draft.contactRef,
          recipientEmail: decryptedEmail,
          countryCode: draft.countryCode,
          jurisdictionPolicy: outreachJurisdictionPolicy(draft.countryCode, {
            companyName: draft.companyName,
          }),
          companyName: draft.companyName,
          subject: draft.subject,
          body: draft.body,
          subjectHash: hashDraftField(draft.subject),
          bodyHash: hashDraftField(draft.body),
          contentHash: draft.contentHash,
          status: draft.status,
          approvedBy: draft.approvedBy,
          approvedAt: draft.approvedAt?.toISOString() ?? null,
          complianceBasis: {
            consentStatus: consent?.status ?? null,
            consentSource: consent?.source ?? null,
            lawfulBasis: consent?.lawfulBasis ?? null,
            consentRecordedAt: consent?.createdAt.toISOString() ?? null,
            approvalContentHash: approval?.contentHash ?? null,
          },
          sends: batch.sends
            .filter((send) => send.draftId === draft.id)
            .map((send) => ({
              sendId: send.id,
              attempt: send.attempt,
              status: send.status,
              deliveryState: send.deliveryState,
              approvalId: send.approvalId,
              authorizationId: send.authorizationId,
              authorizationUse: send.authorizationUse,
              messageId: send.messageId,
              error: send.error,
              sentAt: send.sentAt?.toISOString() ?? null,
              createdAt: send.createdAt.toISOString(),
            })),
        };
      }),
      events: visibleDraftEvents(batch.events, batch.drafts, batch.name).map((event) => ({
        type: event.type,
        actor: event.actor,
        detail: event.detail,
        createdAt: event.createdAt.toISOString(),
      })),
    };
    // 内容寻址只覆盖事实：generatedAt 每次组装都不同，若计入哈希则 persistedAt 永远匹配不到。
    const hashablePackage = Object.fromEntries(
      Object.entries(packageData).filter(([key]) => key !== 'generatedAt'),
    );
    return {
      package: packageData,
      packageHash: hashJson(hashablePackage),
      contentHash: batch.contentHash ?? hashJson(hashablePackage),
    };
  }
}
