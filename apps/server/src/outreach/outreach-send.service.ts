import {
  currentBatchMailbox, currentBoundMailbox, preflightBoundMailbox, readMailboxBinding,
  type MailboxBinding, type PreflightBatch, type StoredMailboxBinding, type PreflightMailboxes,
} from './mailbox-binding.js';
import { rememberDispatchRequest, sanitizePublicErrorCode } from './mailbox-send-receipts.js';
import type { MailboxOperator } from './mailbox-receipts.js';
import { mailboxChanged, mailboxOwnershipEnabled } from './mailbox-ownership.js';
import { mailboxReadScope, requireMailboxRead, visibleSenderEvent, type MailboxReader } from './mailbox-content.js';
import { dispatchableBatchScope, visibleBatch, visibleDraft, visibleDraftEvents } from './outreach-draft-access.js';
import { mailAuthorityCurrent, mailExecutorCurrent, senderRevision, type MailExecution } from './outreach-mail-authority.js';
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
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { assertManualReplyContent, ContentEvidenceService, type EmailEvidenceProof } from '../content-evidence/content-evidence.service.js';
import { randomUUID } from 'node:crypto';
import { Prisma, type OutreachBatchApproval, type OutreachDraft, type OutreachSend } from '@prisma/client';
import { OutreachAuthorizationIssuer } from '../campaign/outreach-authorization.issuer.js';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { lockActiveOwner } from '../followup/ownership.js';
import { appendFollowupOutcome, linkOutcomeTouch, outcomeTouch } from '../followup/followup-outcome.service.js';
import { FollowupDraftEvidenceService } from '../followup/draft-evidence.service.js';
import { FollowupMailLinksService } from '../followup/mail-links.service.js';
import type { FollowupServiceActor } from '../followup/service-principals.service.js';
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
import { canonicalizeSuppressionChannel, OUTREACH_JURISDICTION_VERSION } from '@gain-saas/shared';
import {
  GLOBAL_SUPPRESSION_CHANGED,
  GLOBAL_SUPPRESSION_GATE_UNAVAILABLE,
  GLOBAL_SUPPRESSION_PENDING,
  inspectWorkspacePendingSuppressions,
  RECIPIENT_SUPPRESSION_PENDING,
  type ScopedSuppressionInspection,
} from './outreach-global-suppression.service.js';
import { prepareLocalSuppressionWrite } from './local-suppression-protection.js';
import { DNC_CONTACT_CHANGED, DNC_RECIPIENT_REVIEW, localEmailSuppression, noLocalSuppressionKeys, type OutreachDncChecker } from './outreach-dnc.checker.js';
import {
  allowsEmailOutreach,
  allowsVerifiedReply,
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
  evaluateConsentPolicy,
  evaluateEmailJurisdiction,
  evaluateVerifiedReplyJurisdiction,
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
import {
  bindMailSender, claimedSenderMatches, failDeniedClaim, inheritedSenderCurrent, sendJobKey,
  type ClaimedSendJob, type MailBinding,
} from './outreach-send-jobs.service.js';
import { OutreachSendGate } from './outreach-send.gate.js';
import { OutreachSendControls, type SendWindowCheck } from './outreach-send-controls.js';
import {
  isPermanentBounceCode,
  isSmtpBounceWritebackStep,
  ManualReplyPreBodyBlockedError,
  OUTREACH_SANDBOX_MAILBOX,
  OUTREACH_TRANSPORT,
  smtpConfirmedNotSent,
  smtpFailureTelemetry,
  smtpPreBodyBlockCode,
  type OutreachMailMessage,
  type OutreachSmtpCredentials,
  type OutreachTransport,
} from './outreach-smtp.transport.js';
import {
  formalManualReplyEnabled,
  type Receipt as ManualReplyReceipt,
  type Source as ManualReplySource,
  type State as ManualReplyState,
} from './manual-reply.types.js';
import { singleAddress } from './manual-reply-headers.js';
import { ManualReplyStore } from './manual-reply.store.js';
import { ManualReplySourceService } from './manual-reply-source.service.js';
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
    windowReasonKind?: SendWindowCheck['reasonKind'];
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
const PRIVATE_MAILBOX_UNAVAILABLE = '原发件箱暂不可用，请联系邮箱负责人复核';
const REAPPROVAL_REQUIRED = 'OUTREACH_REAPPROVAL_REQUIRED';

function manualHandoffEvents(tx: Prisma.TransactionClient, send: OutreachSend) {
  return tx.outreachBatchEvent.findMany({
    where: {
      workspaceId: send.workspaceId, batchId: send.batchId, type: { in: ['SEND_PERMITTED', receiptEvent] },
      detail: { path: ['sendId'], equals: send.id },
    },
  });
}

// A settled row stays immutable. A second receipt must not hide a valid
// contradiction. Verify each one against the original, unique permit.
function settledManualReply(send: OutreachSend, events: Awaited<ReturnType<typeof manualHandoffEvents>>) {
  const permits = events.filter(event => event.type === 'SEND_PERMITTED');
  for (const event of events) {
    if (event.type !== receiptEvent) continue;
    const { proof } = handoffEvidence(send, [...permits, event]);
    if (proof && proof !== send.deliveryState) return 'UNCONFIRMED' as const;
  }
  return send.deliveryState;
}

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
  | { status: 'SKIPPED' | 'DEFERRED' | 'FAILED'; code: string; nextAttemptAt?: Date }
  | { status: 'PERMITTED'; sendId: string; authorizationUse: number; jobId?: string; inheritedSender?: MailBinding; reservedAt: Date; message: OutreachMailMessage };

function missingSender(error: unknown): false {
  if (errorCodeOf(error, '') === 'FOLLOWUP_SERVICE_PRINCIPAL_REQUIRED') return false;
  throw error;
}

// Keep the refusal in the reservation transaction. A later draft or audit
// failure must not make a rejected claim eligible for a fresh invocation.
async function refuseOrdinaryClaim(tx: Prisma.TransactionClient, claim?: ClaimedSendJob): Promise<DispatchDecision> {
  if (!claim) conflict('OUTREACH_JOB_SCOPE_MISMATCH', '后台发送必须绑定已认领作业');
  claim.denied = REAPPROVAL_REQUIRED;
  return await failDeniedClaim(tx, claim)
    ? { status: 'FAILED', code: REAPPROVAL_REQUIRED }
    : { status: 'DEFERRED', code: 'OUTREACH_JOB_NOT_AVAILABLE' };
}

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
  private readonly logger = new Logger(OutreachSendService.name);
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
    @Optional() @Inject(forwardRef(() => ManualReplyStore)) private readonly manualReplyStore?: ManualReplyStore,
    @Optional() @Inject(forwardRef(() => ManualReplySourceService)) private readonly manualReplySources?: ManualReplySourceService,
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
    selected?: PreflightMailboxes,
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
      selected,
      batch,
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
    selected?: PreflightMailboxes,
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

    const owned = mailboxOwnershipEnabled(this.config);
    // Two orders can use the same mailbox under different owners or
    // versions. Check each frozen order independently of unsubmitted drafts.
    const targets = new Map<string, { id: string | null; batch: PreflightBatch }>();
    for (const { batch } of ordered) {
      const draft = batch.status === 'DRAFT';
      const id = (draft ? requestedMailboxId : null) ?? batch.mailboxId ?? null;
      const key = !draft && owned ? 'order:' + batch.id : 'box:' + id;
      targets.set(key, { id, batch });
    }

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
      // The local transport replaces SMTP, but draft confirmation still
      // needs a usable mailbox and an existing order still needs its binding.
      if (owned) {
        for (const { id, batch } of targets.values()) {
          const { box } = await this.resolvePreflightMailbox(tenant, id, now, selected, batch);
          if (!box) throw mailboxChanged();
        }
      }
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
      let firstReadyMailbox: OutreachBatchPreflightSummary['mailbox'] | null = null;
      let firstFailedMailbox: OutreachBatchPreflightSummary['mailbox'] | null = null;
      for (const { id, batch } of targets.values()) {
        const envCheck = await this.inspectPreflightEnvironment(tenant, id, now, selected, batch);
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

  private async resolvePreflightMailbox(
    tenant: OutreachTenant,
    preferredMailboxId: string | null,
    now: Date,
    selected: PreflightMailboxes | undefined,
    batch: PreflightBatch,
  ) {
    const owned = mailboxOwnershipEnabled(this.config);
    if (owned && batch.status !== 'DRAFT') {
      return this.prisma.withWorkspace(tenant.workspaceId, tx =>
        preflightBoundMailbox(tx, tenant, batch, preferredMailboxId, now));
    }
    const box = this.mailboxes.findActiveByoMailbox
      ? await this.mailboxes.findActiveByoMailbox(tenant.workspaceId, preferredMailboxId, tenant)
      : null;
    if (owned && box && box.state === 'ACTIVE' && box.smtpHost && box.credentialsCiphertext &&
        (!preferredMailboxId || box.id === preferredMailboxId)) {
      selected?.set(preferredMailboxId, { id: box.id, version: box.ownershipVersion });
    }
    return { box, reveal: true };
  }

  private async inspectPreflightEnvironment(
    tenant: OutreachTenant,
    preferredMailboxId: string | null,
    now: Date,
    selected: PreflightMailboxes | undefined,
    batch: PreflightBatch,
  ): Promise<{
    mailboxInfo: OutreachBatchPreflightSummary['mailbox'];
    healthOk: boolean;
    healthError?: string;
  }> {
    const { box: byoMailbox, reveal } = await this.resolvePreflightMailbox(
      tenant, preferredMailboxId, now, selected, batch,
    );
    if (mailboxOwnershipEnabled(this.config) && !byoMailbox) {
      return { mailboxInfo: { ready: false, source: 'none', address: null, authMode: null,
        error: '没有可用且已配置的发件邮箱' }, healthOk: false };
    }

    let mailboxInfo: OutreachBatchPreflightSummary['mailbox'];
    const defaultAddress = this.config.OUTREACH_SMTP_FROM_ADDRESS?.trim().toLowerCase();
    const healthAddress = byoMailbox?.address ?? defaultAddress;
    // 与实际准发相同：明确选中的信箱不可被其他 BYO 或不同地址的默认出口替代。
    if (preferredMailboxId && byoMailbox?.id !== preferredMailboxId) {
      mailboxInfo = { ready: false, source: 'none', address: null, authMode: null, error: '所选发件信箱不可用' };
    } else if (byoMailbox && byoMailbox.state !== 'ACTIVE') {
      mailboxInfo = {
        ready: false, source: 'byo', address: byoMailbox.address, authMode: byoMailbox.authMode,
        error: `发件信箱 ${byoMailbox.address} 处于 ${byoMailbox.state}`,
      };
    } else if (byoMailbox?.credentialsCiphertext && byoMailbox.smtpHost) {
      mailboxInfo = { ready: true, source: 'byo', address: byoMailbox.address, authMode: byoMailbox.authMode };
    } else if (byoMailbox && byoMailbox.address.trim().toLowerCase() !== defaultAddress) {
      mailboxInfo = {
        ready: false, source: 'none', address: byoMailbox.address, authMode: null,
        error: '所选发件信箱缺少 SMTP 配置',
      };
    } else {
      try {
        this.transport.ensureConfigured();
        mailboxInfo = {
          ready: true, source: 'env', address: this.config.OUTREACH_SMTP_FROM_ADDRESS ?? null, authMode: 'password',
        };
      } catch (err) {
        mailboxInfo = {
          ready: false, source: 'none', address: byoMailbox?.address ?? null, authMode: null,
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

    if (!reveal) {
      mailboxInfo = { ...mailboxInfo, address: null, authMode: null };
      if (!healthOk) healthError = PRIVATE_MAILBOX_UNAVAILABLE;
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
    const windowCheck = !plan.skip && !sanctionsIssue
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
      ...(windowCheck && !windowCheck.allowed && (!manualSingle || windowCheck.timezoneUnknown)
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

  async sendManually(
    tenant: MailboxOperator,
    batchId: string,
    options: {
      draftId?: string;
      manualSingle?: boolean;
      overrideSendWindow?: boolean;
      deferDraftIds?: readonly string[];
      sharedBudget?: OutreachSharedSendBudget;
    } = {},
  ): Promise<OutreachSendSummary> {
    // A multi-email request already recorded its operator before splitting the order.
    if (!options.sharedBudget && tenant.mailboxRequest) await rememberDispatchRequest(this.prisma, tenant);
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
    const execution: MailExecution = { startedAt: new Date() };
    if (isOutreachServiceActor(tenant)) {
      const actor = tenant;
      if (!options.claims?.length || options.issueOnSend ||
          options.claims.some(job => job.workspaceId !== actor.workspaceId || job.batchId !== batchId || job.purpose !== 'ORDINARY')) {
        conflict('OUTREACH_JOB_SCOPE_MISMATCH', '后台发送必须绑定当前空间和批次的已认领作业');
      }
      const claims = options.claims;
      execution.serviceRevision = await this.prisma.withWorkspace(actor.workspaceId,
        tx => bindMailSender(tx, actor, claims), { requireTopLevel: true });
      if (claims.every(claim => claim.denied)) {
        return { batchId, status: 'QUEUED', sent: 0, failed: claims.length, skipped: 0, deferred: 0, shadowed: 0,
          results: claims.map(claim => ({ draftId: claim.draftId, status: 'FAILED', error: claim.denied })) };
      }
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
      return await this.doSendBatch(tenant, batchId, lock, options, execution);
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
    execution: MailExecution,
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
      (manualSingle === true || manualSingle === undefined) &&
      issueOnSend === true && tenant.role === 'admin' && !tenant.senderActor &&
      (Boolean(targetDraftId) || decryptedDrafts.length === 1);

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

    // The submitter owns the selection. Neither the approver nor a service
    // principal can replace that identity on a deferred send or a retry.
    const owned = mailboxOwnershipEnabled(this.config);
    const mailboxBinding = owned ? readMailboxBinding(batch) : null;
    const preferredMailboxId = batch.mailboxId ?? null;
    if (!owned && batch.mailboxBoundAt) {
      return reject('OUTREACH_MAILBOX_CHANGED', '原邮箱归属暂不可核实，已停止本次发送');
    }
    // A different ownership generation cannot become valid again. Use the
    // worker's original-claim refusal path, which also protects late receipts.
    // Database failures still propagate to the ordinary transient retry path.
    const rejectBinding = (message: string) => {
      if (tenant.senderActor && claims) {
        for (const claim of claims) claim.denied ??= REAPPROVAL_REQUIRED;
      }
      return reject('OUTREACH_MAILBOX_CHANGED', message);
    };
    if (owned && (!mailboxBinding || mailboxBinding.mailboxUserId !== approval?.requestedBy ||
        mailboxBinding.mailboxBoundAt.getTime() !== batch.submittedAt?.getTime())) {
      return rejectBinding('未能确认原提交人的邮箱，请重新提交审批');
    }
    const frozenBox = owned ? await this.prisma.withWorkspace(tenant.workspaceId,
      tx => currentBoundMailbox(tx, tenant.workspaceId, mailboxBinding)) : null;
    if (owned && (!frozenBox || !frozenBox.smtpHost || !frozenBox.credentialsCiphertext)) {
      return rejectBinding('原提交人的发信邮箱已不可用，请重新提交审批');
    }
    const revealSender =
      !owned || frozenBox?.kind === 'shared' || mailboxBinding?.mailboxUserId === tenant.userId;
    // Rejections are also written to the tenant-wide audit log. Even the
    // owner of a personal mailbox must not publish its connection diagnostics.
    const shareMailboxReason = revealSender && frozenBox?.kind !== 'personal';
    const rejectMailbox = (code: string, reason: string, status?: 'conflict' | 'unavailable') =>
      reject(code, shareMailboxReason ? reason : PRIVATE_MAILBOX_UNAVAILABLE, status);
    const byoMailbox = sandbox ? null : owned ? frozenBox : this.mailboxes.findActiveByoMailbox
      ? await this.mailboxes.findActiveByoMailbox(tenant.workspaceId, preferredMailboxId) : null;
    let smtpCredentials: OutreachSmtpCredentials | undefined;
    if (byoMailbox) {
      if (byoMailbox.state !== 'ACTIVE') {
        await rejectMailbox('OUTREACH_MAILBOX_PAUSED', `发件信箱 ${byoMailbox.address} 处于 ${byoMailbox.state}，整批停发`);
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
              owned ? { ciphertext: byoMailbox.credentialsCiphertext!, ownershipVersion: byoMailbox.ownershipVersion } : undefined,
            )) ?? undefined;
        } catch (error) {
          await rejectMailbox(
            'OUTREACH_SMTP_NOT_CONFIGURED',
            error instanceof Error ? error.message : 'BYO 发信箱凭据解析失败，拒绝发送',
            'unavailable',
          );
        }
      }
    }

    if (owned && !sandbox && !smtpCredentials) {
      return rejectMailbox('OUTREACH_SMTP_NOT_CONFIGURED', '原发信箱缺少可用的连接配置');
    }
    try {
      this.transport.ensureConfigured(smtpCredentials, sandbox);
    } catch (error) {
      await rejectMailbox(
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
      if (claim?.denied) {
        results.push({ draftId: draft.id, status: 'FAILED', error: claim.denied });
        continue;
      }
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
      await rejectMailbox('OUTREACH_MAILBOX_PAUSED', `发件信箱 ${mailboxAsset.address} 处于 ${mailboxAsset.state}，整批停发`);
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
      await rejectMailbox(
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
      await rejectMailbox(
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
        const windowOptions = {
          ...draftLoc,
          manualTimezoneOverrideConfirmed: effectiveOverrideSendWindow,
        };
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
          const win = this.controls.checkSendWindow(draft.countryCode, deferNow, windowOptions);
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
        let contentProof: EmailEvidenceProof | null = null;
        if (!plan.skip) {
          try {
            contentProof = await this.evidence.verifyEmail(tenant.workspaceId, batchId, draft);
          } catch (error) {
            if (error instanceof ConflictException) {
              const code = 'CONTENT_EVIDENCE_STALE';
              await this.stopStaleEvidence(tenant, candidate, lock, execution, shadow);
              if (shadow) shadowedCount += 1;
              results.push({ draftId: draft.id, status: shadow ? 'SHADOWED' : 'FAILED', error: code });
            } else {
              const code = 'CONTENT_EVIDENCE_UNAVAILABLE';
              deferredCount += 1;
              results.push({ draftId: draft.id, status: 'DEFERRED', error: code });
              await this.recordDraftEvent(tenant, batchId, draft, 'DRAFT_DEFERRED', { code });
            }
            continue;
          }
        }
        let verified: SendEvidence = null;
        if (!plan.skip) {
          try {
            if (!this.followupDraft) conflict('FOLLOWUP_DELIVERY_NOT_VERIFIED', '当前无法核验跟进交付');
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
        if (verified && contentProof?.companyId !== verified.source.sellerCompanyId) {
          const code = 'CONTENT_EVIDENCE_STALE';
          await this.stopStaleEvidence(tenant, candidate, lock, execution, shadow);
          if (shadow) shadowedCount += 1;
          results.push({ draftId: draft.id, status: shadow ? 'SHADOWED' : 'FAILED', error: code });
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
              ? this.controls.checkSendWindow(draft.countryCode, shadowNow, windowOptions)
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
            execution, verifiedTouchId, verified, contentProof, mailboxId: mailboxAsset?.id ?? null, preferredMailboxId, mailboxBinding,
            overrideSendWindow: effectiveOverrideSendWindow,
            manualSingle: effectiveManualSingle,
            location: draftLoc,
          }, signal,
        ).catch(async (error) => {
          // A failed refusal write must reach the worker as a failure,
          // never as a deferred draft after a partially successful batch.
          if (candidate.claim?.denied) throw error;
          signal?.throwIfAborted();
          const code = errorCodeOf(error, 'OUTREACH_DISPATCH_UNAVAILABLE');
          if (code === 'CONTENT_EVIDENCE_STALE' || code === 'CONTENT_EVIDENCE_REQUIRED') {
            await this.stopStaleEvidence(tenant, candidate, lock, execution);
            return { status: 'FAILED', code: 'CONTENT_EVIDENCE_STALE' } as const;
          }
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
            ? this.controls.checkSendWindow(draft.countryCode, deferCheckNow, windowOptions)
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

        let block: string | null = null;
        if (suppressionInspection) {
          const latest = await this.prisma
            .withWorkspace(tenant.workspaceId, (tx) =>
              inspectWorkspacePendingSuppressions(tx, tenant.workspaceId, this.crypto),
            )
            .catch(() => null);
          const canonicalAddr = canonicalizeSuppressionChannel('email', draft.recipientEmail);
          if (!latest) {
            block = GLOBAL_SUPPRESSION_GATE_UNAVAILABLE;
          } else if (latest.mode === 'workspace_block') {
            block = GLOBAL_SUPPRESSION_PENDING;
          } else if (latest.mode === 'scoped' && (!canonicalAddr || latest.pendingEmails.has(canonicalAddr))) {
            block = RECIPIENT_SUPPRESSION_PENDING;
          }
        }
        // 其他入口可直接写入引擎禁联，工作台同步版本不会随之变化。
        if (!block) {
          const latestDnc = await this.dnc.check(tenant, [draft.recipientEmail]).catch(() => null);
          const reasons = latestDnc?.get(draft.recipientEmail.trim().toLowerCase()) ?? [];
          if (!latestDnc) block = GLOBAL_SUPPRESSION_CHANGED;
          else if (reasons.includes(DNC_CONTACT_CHANGED)) block = 'OUTREACH_CONTACT_POINT_CHANGED';
          else if (reasons.length === 1 && reasons[0] === DNC_RECIPIENT_REVIEW) block = RECIPIENT_REVIEW_HOLD;
          else if (reasons.length) block = 'OUTREACH_DNC_BLOCKED';
        }
        // 同一地址可能已换归属。已绑定交付需要继续匹配原联系人、
        // 联系点和来源，不能用新归属取得对旧草稿的发送资格。
        if (!block && verified && this.followupDraft) {
          try {
            const current = await this.followupDraft.verifySend(tenant.workspaceId, draft.id, draft.recipientEmail,
              { tenant, batchId, draft });
            if (current.touchId !== verified.touchId) block = 'FOLLOWUP_DELIVERY_NOT_VERIFIED';
          } catch (error) {
            block = safeFollowupDeferReason(errorCodeOf(error, 'FOLLOWUP_DELIVERY_NOT_VERIFIED')).code;
          }
        }
        if (!block && verified && contentProof) {
          try {
            const current = await this.evidence.verifyEmail(tenant.workspaceId, batchId, draft, verified.source.sellerCompanyId);
            if (current.fingerprint !== contentProof.fingerprint || current.validUntil <= Date.now()) {
              block = 'CONTENT_EVIDENCE_STALE';
            }
          } catch (error) {
            block = error instanceof ConflictException ? 'CONTENT_EVIDENCE_STALE' : 'CONTENT_EVIDENCE_UNAVAILABLE';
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
        // Read after external verifiers, using the same stop lock as protection writers.
        // Release the transaction before invoking SMTP.
        const checkLocalHandoff = () => this.prisma.withWorkspace(tenant.workspaceId, async tx => {
          // Serialize with delivery refresh, owner changes and suspension.
          // Release these locks before the next SMTP operation.
          await lockFollowupProjection(tx, tenant.workspaceId);
          await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(
            hashtext('workspace-membership'), hashtext(${tenant.workspaceId.toLowerCase()}))`;
          await lockOutreachBatch(tx, tenant.workspaceId, batchId);
          await lockOutreachReplyStop(tx, tenant.workspaceId);
          await lockOutreachContact(tx, tenant.workspaceId, draft.contactRef);
          // Re-read the latest consent and its draft-bound evidence under the
          // contact lock before connecting and again before submitting DATA.
          const consent = await tx.outreachConsent.findFirst({
            where: { workspaceId: tenant.workspaceId, contactRef: draft.contactRef, channel: 'email' },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          });
          const local = await localEmailSuppression(tx, tenant.workspaceId, this.crypto, draft.recipientEmail,
            { contactRef: draft.contactRef, consentId: consent?.id ?? null }).catch(() => null);
          if (!local) return 'OUTREACH_LOCAL_SUPPRESSION_UNAVAILABLE';
          if (local !== 'NO_LOCAL_MATCH') return RECIPIENT_REVIEW_HOLD;
          const marketingEvidence = await currentMarketingEvidence(tx, tenant.workspaceId, draft, consent, this.crypto);
          const consentDecision = evaluateConsentPolicy({
            countryCode: draft.countryCode, consentStatus: consent?.status ?? 'MISSING', marketingEvidence,
          });
          if (!consentDecision.allowed) return consentDecision.code ?? 'JURISDICTION_REVIEW_REQUIRED';
          const approval = candidate.approval;
          if (!(await mailAuthorityCurrent(tx, tenant.workspaceId, approval, draft))) return REAPPROVAL_REQUIRED;
          // Lock the original reservation and its authorization through the local
          // decision. A final ordinary use remains ISSUED with uses == maxUses.
          const [binding] = await tx.$queryRaw<{ expiresAt: Date; replyStopId: string | null }[]>`
            SELECT ap.expires_at AS "expiresAt", d.contact_reply_stop_id AS "replyStopId"
            FROM public.outreach_send s
            JOIN public.outreach_draft d ON d.workspace_id=s.workspace_id AND d.id=s.draft_id AND d.batch_id=s.batch_id
            JOIN public.outreach_batch b ON b.workspace_id=s.workspace_id AND b.id=s.batch_id
            JOIN public.outreach_batch_approval ap ON ap.workspace_id=b.workspace_id AND ap.batch_id=b.id AND ap.id=s.approval_id
            JOIN public.campaign_execution_authorization a ON a.workspace_id=b.workspace_id AND a.id=b.authorization_id
            WHERE s.workspace_id=${tenant.workspaceId}::uuid AND s.id=${decision.sendId}::uuid
              AND s.batch_id=${batchId}::uuid AND s.draft_id=${draft.id}::uuid
              AND s.message_id=${messageId} AND s.delivery_state='UNCONFIRMED'
              AND b.purpose='ORDINARY' AND b.status='QUEUED' AND b.content_hash=${approval.contentHash}
              AND ap.purpose='ORDINARY' AND ap.state='APPROVED' AND ap.content_hash=b.content_hash
              AND ap.id=${approval.id}::uuid AND ap.decided_by=${approval.decidedBy}
              AND ap.decided_at AT TIME ZONE 'UTC'=${approval.decidedAt}::timestamptz
              AND ap.retry_of_send_id IS NOT DISTINCT FROM ${approval.retryOfSendId}::uuid
              AND a.id=${grant.authorizationId}::uuid AND s.authorization_id=a.id
              AND s.authorization_use=${decision.authorizationUse}::int AND s.authorization_use BETWEEN 1 AND a.uses
              AND a.uses<=a.max_uses AND a.max_uses=${grant.maxUses}::int
            FOR SHARE OF ap,s,a`;
          if (!binding) return REAPPROVAL_REQUIRED;
          if (binding.replyStopId) return 'AUTO_STOPPED_CONTACT_REPLIED';
          // Reuse the read-only scope, expiry, schedule and revocation checks.
          // Nested workspace calls share these locks. Never consume a second use.
          const current = await this.authorization.authorizeBatch(
            tenant, { ...batch, authorizationId: grant.authorizationId }, decryptedDrafts, [draft.id],
            { ignoreExpiry: effectiveManualSingle },
          );
          if (current.campaignId !== grant.campaignId || hashJson(current.action) !== hashJson(grant.action)) {
            return 'OUTREACH_AUTHORIZATION_SCOPE_MISMATCH';
          }
          if (decision.inheritedSender &&
              !(await inheritedSenderCurrent(tx, tenant.workspaceId, approval.id, decision.inheritedSender))) return REAPPROVAL_REQUIRED;
          if (!(await mailExecutorCurrent(tx, tenant, execution))) return REAPPROVAL_REQUIRED;
          if (owned && !(await currentBatchMailbox(tx, tenant.workspaceId, batchId, mailboxBinding))) {
            return 'OUTREACH_MAILBOX_CHANGED';
          }
          if (!sandbox && !(await this.ordinaryMailboxCurrent(
            tx, tenant.workspaceId, batchId, preferredMailboxId, mailboxAsset?.id ?? null, effectiveMailboxAddress,
          ))) return 'OUTREACH_MAILBOX_CHANGED';
          // Recheck the original selection. A new owner or touch cannot
          // supply a replacement source for an in-flight message.
          if (!verified || !this.followupDraft) return 'FOLLOWUP_DELIVERY_NOT_VERIFIED';
          const touch = await tx.followupTouch.findUnique({
            where: {
              workspaceId_draftId: { workspaceId: tenant.workspaceId, draftId: draft.id },
              deliveryId: verified.deliveryId, engagementId: verified.engagementId,
            },
            select: { id: true },
          });
          if (touch?.id !== verified.touchId) return 'FOLLOWUP_DELIVERY_NOT_VERIFIED';
          const ownerId = verified.source.ownerMembershipId;
          if (ownerId && !(await lockActiveOwner(tx, tenant.workspaceId, ownerId, 'current'))) {
            return 'FOLLOWUP_DELIVERY_NOT_VERIFIED';
          }
          await this.followupDraft.recheckDraft(tx, tenant.workspaceId, verified);
          if (!effectiveManualSingle) {
            const now = Date.now();
            if (Math.min(approval.expiresAt.getTime(), binding.expiresAt.getTime()) <= now) return 'OUTREACH_APPROVAL_EXPIRED';
            if (Math.min(grant.expiresAt.getTime(), current.expiresAt.getTime()) <= now) return 'CAMPAIGN_AUTHORIZATION_EXPIRED';
            if (current.action.schedule && now >= Date.parse(current.action.schedule.notAfter)) return 'OUTREACH_SCHEDULE_OUT_OF_WINDOW';
          }
          return null;
        }).catch(error => errorCodeOf(error, 'OUTREACH_DISPATCH_UNAVAILABLE'));
        const localHandoffBlock = await checkLocalHandoff();
        const recoveryHeld = isRecoveryHeld(tenant.workspaceId);
        if (localHandoffBlock || recoveryHeld || signal?.aborted) {
          const error = recoveryHeld ? 'RECOVERY_HOLD' : localHandoffBlock ?? 'OUTREACH_MAILBOX_TIMEOUT';
          await this.finishDispatch(tenant, draft, decision, { deliveryState: 'NOT_SENT', status: 'FAILED', error });
          signal?.throwIfAborted();
          results.push({ draftId: draft.id, status: 'FAILED', error });
          if (recoveryHeld) break;
          continue;
        }
        let receipt: { messageId: string };
        try {
          receipt = await this.transport.send({
            ...decision.message, signal,
            beforeBodySubmit: async () => {
              const code = await checkLocalHandoff();
              if (code) throw new ManualReplyPreBodyBlockedError(code);
            },
          }, smtpCredentials, sandbox);
        } catch (error) {
          const notSent = smtpConfirmedNotSent(error);
          const telemetry = smtpFailureTelemetry(error);
          const blockCode = smtpPreBodyBlockCode(error);
          const message = blockCode ?? telemetry.smtpResponse ?? '发送交接失败';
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
          // Keep the provider diagnostic on the attempt. A response can be
          // stored for replay and read by someone other than the sender.
          const failure = owned
            ? sanitizePublicErrorCode(blockCode ?? undefined) ?? 'OUTREACH_SMTP_REJECTED'
            : message;
          results.push({ draftId: draft.id, status: 'FAILED', error: notSent ? failure : HANDOFF_UNCONFIRMED });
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
        // An existing approval can be dispatched by a different employee.
        // Its message identifier contains the original sender's domain.
        results.push({ draftId: draft.id, status: 'SENT', ...(revealSender ? { messageId: receipt.messageId } : {}) });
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

  // The batch may have no explicit selection. Keep checking the actual mailbox
  // picked for this attempt, never a newly resolved default or replacement.
  private async ordinaryMailboxCurrent(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    batchId: string,
    preferredMailboxId: string | null,
    mailboxId: string | null,
    address: string,
  ): Promise<boolean> {
    if (!mailboxId || (preferredMailboxId !== null && preferredMailboxId !== mailboxId)) return false;
    const [current] = await tx.$queryRaw<{
      preferredMailboxId: string | null; address: string; state: string;
    }[]>`
      SELECT b.mailbox_id AS "preferredMailboxId", m.address, m.state
      FROM public.outreach_batch b
      JOIN public.outreach_mailbox m ON m.workspace_id = b.workspace_id
      WHERE b.workspace_id = ${workspaceId}::uuid AND b.id = ${batchId}::uuid AND m.id = ${mailboxId}::uuid
      FOR SHARE OF b, m`;
    return current?.state === 'ACTIVE' && current.preferredMailboxId === preferredMailboxId &&
      current.address.trim().toLowerCase() === address;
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

  private async stopStaleEvidence(
    tenant: OutreachTenant, candidate: DraftDispatch, lock: BatchSendLock, execution: MailExecution, shadow = false,
  ) {
    if (shadow) {
      await this.recordDraftEvent(tenant, candidate.draft.batchId, candidate.draft, 'SEND_SHADOWED',
        { wouldSkip: 'CONTENT_EVIDENCE_STALE' });
      return;
    }
    const { workspaceId } = tenant;
    const { draft, previous, approval, claim } = candidate;
    const { batchId } = draft;
    const idempotencyKey = sendJobKey(batchId, draft.id, (previous?.attempt ?? 0) + 1);
    await this.prisma.withWorkspace(workspaceId, async tx => {
      if (tenant.senderActor && !(await mailExecutorCurrent(tx, tenant, execution).catch(missingSender))) {
        await refuseOrdinaryClaim(tx, claim);
        return;
      }
      await lockOutreachBatch(tx, workspaceId, batchId);
      const batch = await tx.outreachBatch.findFirst({
        where: { workspaceId, id: batchId, status: 'QUEUED', contentHash: approval.contentHash,
          approvals: { some: { id: approval.id, state: 'APPROVED' } },
          ...(lock.mode === 'db' ? { sendLockToken: lock.token, sendLockedUntil: { gt: new Date() } } : {}) },
        select: { id: true },
      });
      if (!batch) return;
      const latest = await tx.outreachSend.findFirst({
        where: { workspaceId, batchId, draftId: draft.id },
        orderBy: { attempt: 'desc' },
      });
      if (latest?.id !== previous?.id || (latest && latest.deliveryState !== 'NOT_SENT')) return;
      const key = { workspaceId, batchId, draftId: draft.id, idempotencyKey };
      const failure = { state: 'FAILED' as const, claimToken: null, lastError: REAPPROVAL_REQUIRED };
      // A synchronous first attempt may have no job yet. Persist the same
      // stop as a queued attempt, without recording any transport attempt.
      const inserted = !claim ? await tx.outreachSendJob.createMany({
        data: { ...key, ...failure, approvalId: approval.id }, skipDuplicates: true,
      }) : null;
      const updated = await tx.outreachSendJob.updateMany({
        where: { ...key, approvalId: approval.id,
          ...(claim ? { id: claim.id, state: 'CLAIMED', claimToken: claim.claimToken }
            : { OR: [{ state: 'PENDING' },
              { state: 'FAILED', lastError: { notIn: [HANDOFF_UNCONFIRMED, REAPPROVAL_REQUIRED] } }] }) },
        data: failure,
      });
      if (inserted?.count || updated.count) {
        await tx.outreachBatchEvent.create({ data: {
          workspaceId, batchId, actor: tenant.userId, type: 'DRAFT_DEFERRED',
          detail: { draftId: draft.id, code: 'CONTENT_EVIDENCE_STALE', requiresReapproval: true },
        } });
      }
    });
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
      execution: MailExecution;
      verifiedTouchId: string | null;
      verified: SendEvidence;
      contentProof: EmailEvidenceProof | null;
      mailboxId: string | null;
      preferredMailboxId: string | null;
      mailboxBinding?: MailboxBinding | null;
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
      // 排序为投影、分类、空间、批次、空间停发、联系人、作业、草稿、授权。
      await lockFollowupClass(tx, workspaceId, 'shared');
      await tx.$queryRaw`
        SELECT id FROM public.workspace WHERE id = ${workspaceId}::uuid FOR SHARE
      `;
      const workspace = await tx.workspace.findUnique({
        where: { id: workspaceId },
        select: { status: true, followupClass: { select: { version: true } } },
      });
      if (workspace?.status !== 'ACTIVE' || workspace.followupClass?.version !== expectedClassVersion) {
        return { status: 'DEFERRED', code: 'OUTREACH_WORKSPACE_CLASS_CHANGED' };
      }
      if (tenant.senderActor && !(await mailExecutorCurrent(tx, tenant, followup.execution).catch(missingSender))) {
        return refuseOrdinaryClaim(tx, claim);
      }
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
      if (job?.state === 'FAILED' && job.approvalId === approval.id && job.lastError === REAPPROVAL_REQUIRED) {
        return { status: 'FAILED', code: REAPPROVAL_REQUIRED } as const;
      }
      const jobAvailable = claim
        ? job?.id === claim.id && job.state === 'CLAIMED' && job.claimToken === claim.claimToken
        : job?.state === 'PENDING' || stoppedByReply || queueFailedBeforeHandoff || (!job && !previous);
      if (!jobAvailable) {
        return { status: 'DEFERRED', code: 'OUTREACH_JOB_NOT_AVAILABLE' };
      }
      if ((job?.approvalId && job.approvalId !== approval.id) || (previous && !job?.approvalId)) {
        conflict('OUTREACH_APPROVAL_CHANGED', '当前作业不属于这次批准');
      }

      if (tenant.senderActor && (!claim || !job ||
          !claimedSenderMatches(job, claim, tenant.senderActor.principalId, approval.id))) {
        return refuseOrdinaryClaim(tx, claim);
      }
      const inheritedSender = !claim && job
        ? { id: job.id, approvalId: job.approvalId, senderApprovalId: job.senderApprovalId,
            senderPrincipalId: job.senderPrincipalId, senderAuthorityVersion: job.senderAuthorityVersion }
        : undefined;
      if (inheritedSender && !(await inheritedSenderCurrent(tx, workspaceId, approval.id, inheritedSender))) {
        return { status: 'FAILED', code: REAPPROVAL_REQUIRED };
      }

      const replyId = currentDraft.contactReplyStopId;
      // 交接前在 reply-stop 锁内复查：预检之后才提交的待核也能拦下，且记为跳过，解除后不会自动补发。
      const consent = await tx.outreachConsent.findFirst({
        where: { workspaceId, contactRef: draft.contactRef, channel: 'email' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const localSuppression = await localEmailSuppression(tx, workspaceId, this.crypto, draft.recipientEmail,
        { contactRef: draft.contactRef, consentId: consent?.id ?? null });
      const reviewHeld = localSuppression !== 'NO_LOCAL_MATCH' ||
        (await heldReviewDrafts(tx, workspaceId, [draft], this.crypto)).size > 0;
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

      if (!(await mailAuthorityCurrent(tx, workspaceId, currentApproval, currentDraft)) ||
          !(await mailExecutorCurrent(tx, tenant, followup.execution).catch(missingSender))) {
        if (tenant.senderActor && claim) return refuseOrdinaryClaim(tx, claim);
        return { status: 'FAILED', code: REAPPROVAL_REQUIRED };
      }
      if (mailboxOwnershipEnabled(this.config) &&
          !(await currentBatchMailbox(tx, workspaceId, batchId, followup.mailboxBinding ?? null, batch))) {
        if (tenant.senderActor && claim) return refuseOrdinaryClaim(tx, claim);
        return { status: 'FAILED', code: 'OUTREACH_MAILBOX_CHANGED' };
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
      if (!followup.contentProof) return { status: 'DEFERRED', code: 'CONTENT_EVIDENCE_UNAVAILABLE' };
      await this.evidence.recheckEmail(tx, workspaceId, batchId, draft.id, followup.contentProof);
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
      return { status: 'PERMITTED', sendId: row.id, authorizationUse, jobId: job?.id, inheritedSender, reservedAt, message };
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
        select: { legacyHandoffUnconfirmed: true, mailboxId: true } });
      if (!batch) notFound();
      const scope = await mailboxReadScope(tx, tenant, this.config);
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
        const canReadSender = !scope || (!!batch.mailboxId &&
          scope.addressesById.get(batch.mailboxId) === row.mailboxAddress.trim().toLowerCase());
        // A verified delivery outcome belongs to the business record, even
        // when the reader cannot see the sender or a domain-bearing Message-ID.
        const known = evidence.known && !batch.legacyHandoffUnconfirmed;
        return {
          sendId: row.id, draftId: row.draftId, attempt: row.attempt, createdAt: row.createdAt.toISOString(),
          mailboxDomain: canReadSender ? row.mailboxAddress.split('@')[1] ?? null : null,
          messageId: known && canReadSender ? row.messageId : null,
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
    const pendingReview = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const { workspaceId } = tenant;
      const protection = hardReject
        ? await prepareLocalSuppressionWrite(tx, workspaceId, this.crypto ?? noLocalSuppressionKeys)
        : null;
      if (!protection) {
        await lockFollowupProjection(tx, workspaceId);
        await lockFollowupClass(tx, workspaceId, 'shared');
      }
      if (hardReject) {
        await lockOutreachBatch(tx, workspaceId, draft.batchId);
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
      let protectionPending = false;
      if (protection && hardReject && saved.deliveryState === 'NOT_SENT' && saved.bounceType === 'HARD') {
        const address = this.crypto
          ? this.crypto.decryptField(workspaceId, saved.recipientEmail, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL)
          : saved.recipientEmail;
        if (address.trim().toLowerCase() !== draft.recipientEmail.trim().toLowerCase()) {
          conflict('OUTREACH_RECEIPT_MISMATCH', '硬退信地址与原发送不一致');
        }
        // 所有永久性 5xx 硬退（含 5.1.1 / 5.1.10 / 5.7.1 / 裸 550 等）均在同一事务内落本空间精确地址锁，
        // 消除有联系点回写排空前重发窗口，且使用 email_bounce 通道不连坐同公司其他职能邮箱。
        if (!hardReject.code || isPermanentBounceCode(hardReject.code)) {
          const recorded = await protection.record({
            purpose: 'OUTREACH', signal: 'hard_bounce', sourceType: 'smtp_send',
            sourceEventId: saved.id, targetOrdinal: 0, effectiveFrom: new Date(),
            address, syncState: draft.contactPointId ? 'PENDING' : 'LOCAL_ONLY',
          });
          protectionPending = recorded.status === 'HELD_PENDING_REVIEW';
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
      return protectionPending;
    });
    if (pendingReview) this.logger.warn('OUTREACH_SMTP_LOCAL_PROTECTION_PENDING_REVIEW');
  }

  /**
   * 从原发送记录沿线程追溯原始 ORDINARY 批次、草稿、实验归属和 FollowupTouch，支持多轮人工回复而无需创建虚构的第二个 FollowupTouch。
   */
  async traceManualReplyOriginTx(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    source: Pick<ManualReplySource, 'sendId' | 'draftId' | 'contactRef' | 'threadId' | 'mailboxId'>,
  ): Promise<{
    originSendId: string;
    originBatchId: string;
    originDraftId: string;
    experimentId: string | null;
    companyName: string | null;
    contactPointId: string | null;
    countryCode: string | null;
    claimState: string;
    hasFollowupTouch: boolean;
  } | null> {
    let send = source.sendId;
    const visited = new Set<string>();
    let origin: {
      sendId: string;
      batchId: string;
      draftId: string;
      experimentId: string | null;
      companyName: string | null;
      contactPointId: string | null;
      countryCode: string | null;
    } | null = null;
    for (;;) {
      if (visited.has(send) || visited.size > 32) return null;
      visited.add(send);
      const [row] = await tx.$queryRaw<{
        sendId: string;
        batchId: string;
        draftId: string;
        purpose: string;
        experimentId: string | null;
        manualReplyId: string | null;
        companyName: string | null;
        contactPointId: string | null;
        countryCode: string | null;
      }[]>`
        SELECT n.id AS "sendId", b.id AS "batchId", n.draft_id AS "draftId", b.purpose,
               b.experiment_id AS "experimentId", b.manual_reply_id AS "manualReplyId",
               d.company_name AS "companyName", d.contact_point_id AS "contactPointId",
               d.country_code AS "countryCode"
        FROM public.outreach_send n
        JOIN public.outreach_batch b ON b.workspace_id = n.workspace_id AND b.id = n.batch_id
        JOIN public.outreach_draft d ON d.workspace_id = n.workspace_id AND d.id = n.draft_id AND d.batch_id = b.id
        WHERE n.workspace_id = ${workspaceId}::uuid
          AND n.id = ${send}::uuid
          AND d.contact_ref = ${source.contactRef}::uuid
        FOR SHARE OF n, b, d
      `;
      if (!row || (visited.size === 1 && row.draftId !== source.draftId)) return null;
      if (row.purpose === 'ORDINARY') {
        origin = {
          sendId: row.sendId,
          batchId: row.batchId,
          draftId: row.draftId,
          experimentId: row.experimentId,
          companyName: row.companyName,
          contactPointId: row.contactPointId,
          countryCode: row.countryCode,
        };
        break;
      }
      if (row.purpose !== 'MANUAL_REPLY' || !row.manualReplyId) return null;
      const [parent] = await tx.$queryRaw<{ sourceSendId: string }[]>`
        SELECT r.source_send_id AS "sourceSendId"
        FROM public.outreach_manual_reply r
        JOIN public.followup_message m ON m.workspace_id = r.workspace_id AND m.id = r.message_id
        WHERE r.workspace_id = ${workspaceId}::uuid
          AND r.reply_id = ${row.manualReplyId}::uuid
          AND r.thread_id = ${source.threadId}::uuid
          AND r.mailbox_id = ${source.mailboxId}::uuid
          AND m.thread_id = r.thread_id
          AND m.mailbox_id = r.mailbox_id
          AND m.reply_id = r.reply_id
          AND m.erased_at IS NULL
          AND m.erasure_hold_at IS NULL
          AND (m.retention_until IS NULL OR m.retention_until > clock_timestamp())
        FOR SHARE OF r, m
      `;
      if (!parent) return null;
      send = parent.sourceSendId;
    }
    const [thread] = await tx.$queryRaw<{ claimState: string }[]>`
      SELECT claim_state AS "claimState"
      FROM public.followup_thread
      WHERE workspace_id = ${workspaceId}::uuid AND id = ${source.threadId}::uuid
    `;
    if (!thread || !['linked', 'legacy_matched'].includes(thread.claimState)) return null;
    const touch = await tx.followupTouch.findUnique({
      where: { workspaceId_draftId: { workspaceId, draftId: origin.draftId } },
      select: { id: true },
    });
    if (thread.claimState === 'linked' && !touch) return null;
    return {
      originSendId: origin.sendId,
      originBatchId: origin.batchId,
      originDraftId: origin.draftId,
      experimentId: origin.experimentId,
      companyName: origin.companyName,
      contactPointId: origin.contactPointId,
      countryCode: origin.countryCode,
      claimState: thread.claimState,
      hasFollowupTouch: Boolean(touch),
    };
  }

  private mapManualComplianceReason(code: string): string {
    if (['UNSUBSCRIBE', 'COMPLAINT', 'BOUNCE', 'REFUSAL', 'DNC_HELD', 'MAILBOX_UNAVAILABLE',
      'MAILBOX_MISMATCH', 'SOURCE_CHANGED', 'EXTERNAL_REPLY_SENT', 'APPROVAL_EXPIRED', 'APPROVAL_REQUIRED',
      'APPROVAL_DECLINED', 'MANUAL_REPLY_BLOCKED', 'BLOCKED_CONSENT', 'BLOCKED_SANCTIONS',
      'BLOCKED_JURISDICTION', 'BLOCKED_QUOTA', 'BLOCKED_EXPERIMENT', 'BLOCKED_FOOTER',
      'BLOCKED_WORKSPACE', 'BLOCKED_HANDOFF', 'MANUAL_REPLY_DISABLED', 'OUTREACH_SEND_DISABLED'].includes(code)) {
      return code;
    }
    if (code === OPTED_OUT_CODE) return 'UNSUBSCRIBE';
    if (code === 'OUTREACH_HOLDOUT' || code === 'OUTREACH_HOLDOUT_UNAVAILABLE') return 'BLOCKED_EXPERIMENT';
    if (code === 'OUTREACH_SANCTIONS_HOLD' || code === 'OUTREACH_SANCTIONS_NOT_SCREENED') return 'BLOCKED_SANCTIONS';
    if (code.startsWith('OUTREACH_DNC') || code === RECIPIENT_REVIEW_HOLD ||
        code === GLOBAL_SUPPRESSION_PENDING || code === GLOBAL_SUPPRESSION_GATE_UNAVAILABLE ||
        code === RECIPIENT_SUPPRESSION_PENDING || code === GLOBAL_SUPPRESSION_CHANGED) return 'DNC_HELD';
    if (code.startsWith('JURISDICTION_') || code === 'OUTREACH_COMMERCIAL_REFUSED') return 'BLOCKED_JURISDICTION';
    if (code.includes('FOOTER') || code.includes('POSTAL') || code.includes('FR_SOURCE')) return 'BLOCKED_FOOTER';
    if (code.includes('CAP') || code.includes('WINDOW') || code.includes('QUOTA')) return 'BLOCKED_QUOTA';
    if (code.startsWith('OUTREACH_MAILBOX') || code === 'OUTREACH_SMTP_NOT_CONFIGURED') return 'MAILBOX_UNAVAILABLE';
    if (code === 'OUTREACH_WORKSPACE_UNCLASSIFIED' || code === 'OUTREACH_WORKSPACE_CLASS_CHANGED') return 'BLOCKED_WORKSPACE';
    if (code === 'OUTREACH_CONSENT_NOT_VERIFIED') return 'BLOCKED_CONSENT';
    if (code === 'FOLLOWUP_DELIVERY_NOT_VERIFIED' || code === 'FOLLOWUP_SOURCE_REQUIRED' ||
        code === 'OUTREACH_CONTACT_POINT_CHANGED' || code === 'OUTREACH_ELIGIBILITY_DISABLED' ||
        code.startsWith('OUTREACH_ELIGIBILITY')) return 'SOURCE_CHANGED';
    return 'MANUAL_REPLY_BLOCKED';
  }

  /**
   * 仅解析锁定的原 BYO 发信箱，绝不回退到工作空间其他活跃邮箱或全局环境 SMTP 出口。
   */
  private async loadLockedManualMailbox(
    workspaceId: string,
    mailboxId: string,
    expectedAddress: string,
    reader?: MailboxReader,
  ): Promise<{
    mailbox: {
      id: string; workspaceId: string; address: string; displayName: string;
      state: string; healthState: string; dailyCap: number; weeklyCap: number;
    };
    credentials: OutreachSmtpCredentials;
  }> {
    const mailbox = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      if (mailboxOwnershipEnabled(this.config)) await requireMailboxRead(tx, workspaceId, mailboxId, reader);
      return tx.outreachMailbox.findFirst({
        where: { workspaceId, id: mailboxId },
        include: { domain: { select: { state: true, healthState: true } } },
      });
    });
    if (!mailbox || mailbox.state !== 'ACTIVE' || mailbox.healthState !== 'CLOSED' ||
        mailbox.address.trim().toLowerCase() !== expectedAddress.trim().toLowerCase() ||
        mailbox.domain?.state !== 'ACTIVE' || mailbox.domain?.healthState !== 'CLOSED' ||
        !mailbox.smtpHost || !mailbox.credentialsCiphertext) {
      conflict('MAILBOX_UNAVAILABLE', '锁定发件邮箱不可用、已停用或缺少 BYO 凭据');
    }
    const credentials = await this.mailboxes.resolveSmtpCredentialsForMailbox(workspaceId, mailbox,
      mailboxOwnershipEnabled(this.config) ? { ciphertext: mailbox.credentialsCiphertext, ownershipVersion: mailbox.ownershipVersion } : undefined);
    if (mailboxOwnershipEnabled(this.config)) {
      await this.prisma.withWorkspace(workspaceId, tx =>
        requireMailboxRead(tx, workspaceId, mailboxId, reader, mailbox.ownershipVersion));
    }
    if (!credentials || credentials.fromAddress.trim().toLowerCase() !== expectedAddress.trim().toLowerCase()) {
      conflict('MAILBOX_UNAVAILABLE', '锁定发件邮箱凭据解析失败');
    }
    try {
      this.transport.ensureConfigured(credentials, false);
    } catch {
      conflict('MAILBOX_UNAVAILABLE', '锁定发件邮箱 SMTP 配置未就绪');
    }
    return { mailbox, credentials };
  }

  /**
   * 校验手工回复批准策略：当执行时启用企业审批策略，禁止放行一键确认伪批准记录。
   */
  private async checkManualReplyApprovalPolicyTx(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    batchId: string,
    approval: { id: string; state: string; expiresAt: Date; decisionReason: string | null },
    nowMs: number,
  ): Promise<string | null> {
    if (approval.state !== 'APPROVED' || approval.expiresAt.getTime() <= nowMs) {
      return 'APPROVAL_EXPIRED';
    }
    if (this.config.OUTREACH_ENTERPRISE_APPROVAL_REQUIRED === true) {
      if (approval.decisionReason === 'MANUAL_REPLY_ONE_CLICK_CONFIRM') {
        return 'APPROVAL_REQUIRED';
      }
      const events = await tx.outreachBatchEvent.findMany({
        where: {
          workspaceId,
          batchId,
          type: { in: ['BATCH_APPROVED', 'BATCH_QUICK_CONFIRMED'] },
        },
        select: { type: true, detail: true },
      });
      const matchesApproval = (detail: unknown) =>
        Boolean(
          detail &&
            typeof detail === 'object' &&
            !Array.isArray(detail) &&
            (detail as Record<string, unknown>).approvalId === approval.id,
        );
      const hasExplicitApproval = events.some(
        (ev) => ev.type === 'BATCH_APPROVED' && matchesApproval(ev.detail),
      );
      const hasQuickConfirm = events.some(
        (ev) => ev.type === 'BATCH_QUICK_CONFIRMED' && matchesApproval(ev.detail),
      );
      if (!hasExplicitApproval || hasQuickConfirm) {
        return 'APPROVAL_REQUIRED';
      }
    }
    return null;
  }

  /**
   * 正式手工回复：入队确认前的只读外部合规预检（不持 DB 锁等待引擎 HTTP）。
   */
  async preflightManualReplyConfirm(
    actor: OutreachTenant,
    source: ManualReplySource,
    draft: { subject: string; body: string },
  ): Promise<
    | { ok: true; origin: NonNullable<Awaited<ReturnType<OutreachSendService['traceManualReplyOriginTx']>>> }
    | { ok: false; code: string }
  > {
    const ws = actor.workspaceId;
    if (!formalManualReplyEnabled(this.config, ws)) return { ok: false, code: 'MANUAL_REPLY_DISABLED' };
    if (!this.gate.enabled() || this.isShadowMode()) return { ok: false, code: 'OUTREACH_SEND_DISABLED' };
    if (isRecoveryHeld(ws)) return { ok: false, code: 'BLOCKED_HANDOFF' };
    try {
      assertManualReplyContent(draft.subject, draft.body);
    } catch {
      return { ok: false, code: 'MANUAL_REPLY_BLOCKED' };
    }
    const base = await this.prisma.withWorkspace(ws, async (tx) => {
      const cls = await tx.followupWorkspaceClass.findUnique({ where: { workspaceId: ws } });
      // Match the Sent importer before clearReason locks the contact and mailbox.
      await lockOutreachReplyStop(tx, ws);
      const clearBlock = this.manualReplyStore
        ? await this.manualReplyStore.clearReason(tx, ws, source, true)
        : null;
      const origin = await this.traceManualReplyOriginTx(tx, ws, source);
      return { dataClass: cls?.dataClass ?? null, clearBlock, origin };
    });
    if (base.clearBlock) return { ok: false, code: base.clearBlock };
    if (base.dataClass !== 'live') return { ok: false, code: 'BLOCKED_WORKSPACE' };
    if (!base.origin) return { ok: false, code: 'SOURCE_CHANGED' };
    const origin = base.origin;
    if (!origin.hasFollowupTouch || !this.followupDraft) {
      return { ok: false, code: 'BLOCKED_SANCTIONS' };
    }

    let lockedBox: Awaited<ReturnType<OutreachSendService['loadLockedManualMailbox']>>;
    try {
      lockedBox = await this.loadLockedManualMailbox(ws, source.mailboxId, source.from, actor);
    } catch (e) {
      return { ok: false, code: this.mapManualComplianceReason(errorCodeOf(e, 'MAILBOX_UNAVAILABLE')) };
    }
    if (origin.experimentId) {
      try {
        const held = await this.experiments.holdoutContactsForExperiment(actor, origin.experimentId, [source.contactRef]);
        if (held.has(source.contactRef)) return { ok: false, code: 'BLOCKED_EXPERIMENT' };
      } catch {
        return { ok: false, code: 'BLOCKED_EXPERIMENT' };
      }
    }
    try {
      await this.followupDraft.verifyManualReplyOrigin(ws, origin.originDraftId, source.to, {
        tenant: actor,
        batchId: origin.originBatchId,
        draft: {
          contactRef: source.contactRef,
          contactPointId: origin.contactPointId,
          companyName: origin.companyName,
          countryCode: origin.countryCode,
        },
      });
    } catch (e) {
      return { ok: false, code: this.mapManualComplianceReason(errorCodeOf(e, 'FOLLOWUP_DELIVERY_NOT_VERIFIED')) };
    }
    const ext = await this.checkManualReplyExternalCompliance(actor, source, origin);
    if (!ext.ok) return { ok: false, code: ext.code };

    const now = new Date();
    const fromLower = source.from.trim().toLowerCase();
    const fromDomain = fromLower.split('@')[1];
    try {
      await this.controls.assertHealthy(actor, now, { mailboxAddress: fromLower, domain: fromDomain });
      await this.health.assertBatchAllowed(actor, { mailboxAddress: fromLower, domain: fromDomain });
      const control = await this.controls.beginBatch(actor, now, {
        mailbox: {
          address: fromLower,
          dailyCap: lockedBox.mailbox.dailyCap,
          weeklyCap: lockedBox.mailbox.weeklyCap,
        },
      });
      const quotaVerdict = this.controls.checkDraft(control, {
        recipientEmail: source.to,
        countryCode: source.countryCode,
        now,
        isCatchAll: ext.emailState === 'CATCH_ALL_RISKY',
        catchAllDomainDailyCap: ext.catchAllPolicy?.domainDailyCap,
        catchAllMailboxDailyCap: ext.catchAllPolicy?.mailboxDailyCap,
      });
      if (quotaVerdict.action !== 'SEND') {
        return { ok: false, code: this.mapManualComplianceReason(quotaVerdict.code) };
      }
    } catch (e) {
      return { ok: false, code: this.mapManualComplianceReason(errorCodeOf(e, 'MAILBOX_UNAVAILABLE')) };
    }
    return { ok: true, origin };
  }

  private async checkManualReplyExternalCompliance(
    tenant: OutreachTenant,
    source: ManualReplySource,
    origin: { originDraftId: string; companyName: string | null; countryCode: string | null; contactPointId: string | null },
  ): Promise<
    | {
        ok: true;
        emailState?: EngineEligibilityState;
        catchAllPolicy?: EngineEligibilityCatchAllPolicy | null;
        footerLines: string[];
      }
    | { ok: false; code: string }
  > {
    const ws = tenant.workspaceId;
    const toLower = source.to.trim().toLowerCase();
    try {
      const suppressed = await this.dnc.check(tenant, [toLower]);
      const hit = suppressed.get(toLower);
      if (hit && hit.length > 0) {
        if (hit.includes(DNC_CONTACT_CHANGED)) return { ok: false, code: 'SOURCE_CHANGED' };
        return { ok: false, code: 'DNC_HELD' };
      }
    } catch {
      return { ok: false, code: 'DNC_HELD' };
    }
    const enabled = this.config.OUTREACH_ENGINE_ELIGIBILITY_ENABLED === true;
    const country = normalizeCountry(source.countryCode);
    if (country !== normalizeCountry(origin.countryCode) || source.contactPointId !== origin.contactPointId) {
      return { ok: false, code: 'SOURCE_CHANGED' };
    }
    if ((source.contactPointId || country === 'FR') && !enabled) {
      return { ok: false, code: 'SOURCE_CHANGED' };
    }
    let emailState: EngineEligibilityState | undefined;
    let catchAllPolicy: EngineEligibilityCatchAllPolicy | null | undefined;
    if (enabled) {
      try {
        const res = await this.eligibility.check(
          tenant,
          [toLower],
          source.contactPointId ? { contactPointId: source.contactPointId } : undefined,
        );
        const outcome = res.get(toLower);
        if (requiresEngineReview(outcome)) return { ok: false, code: 'BLOCKED_JURISDICTION' };
        if (outcome?.diffusionCommerciale === false) return { ok: false, code: 'BLOCKED_JURISDICTION' };
        if (source.contactPointId) {
          if (!outcome?.found || outcome.contactPointId !== source.contactPointId ||
              !allowsVerifiedReply(outcome, source.contactPointId, source.countryCode)) {
            return { ok: false, code: 'SOURCE_CHANGED' };
          }
          emailState = outcome.state;
          if (outcome.catchAllPolicy !== undefined) catchAllPolicy = outcome.catchAllPolicy;
        } else if (outcome && outcome.found !== false) {
          if (!allowsVerifiedReply(outcome, null, source.countryCode)) {
            return { ok: false, code: 'SOURCE_CHANGED' };
          }
          emailState = outcome.state;
          if (outcome.catchAllPolicy !== undefined) catchAllPolicy = outcome.catchAllPolicy;
        }
      } catch {
        return { ok: false, code: 'SOURCE_CHANGED' };
      }
    }
    const consent = await this.prisma.withWorkspace(ws, (tx) =>
      tx.outreachConsent.findFirst({
        where: { workspaceId: ws, contactRef: source.contactRef, channel: 'email' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    );
    const resolvedFooters = await this.resolveFooters(tenant, [
      { id: origin.originDraftId, recipientEmail: toLower, countryCode: source.countryCode },
    ]);
    const decision = evaluateVerifiedReplyJurisdiction(source, {
      companyName: origin.companyName,
      consentStatus: consent?.status ?? 'MISSING',
      usPostalAddress: resolvedFooters.usPostalAddress,
      frSourceNotice: resolvedFooters.frSourceNoticeTemplate,
      globalFrSourceNotice: resolvedFooters.globalFrSourceNotice,
      contactProvenanceSource: resolvedFooters.provenanceByDraftId.get(origin.originDraftId) ?? null,
    });
    if (!decision.allowed) {
      return { ok: false, code: this.mapManualComplianceReason(decision.code ?? 'JURISDICTION_REVIEW_REQUIRED') };
    }
    const pending = await this.prisma
      .withWorkspace(ws, (tx) => inspectWorkspacePendingSuppressions(tx, ws, this.crypto))
      .catch(() => null);
    const canonicalAddr = canonicalizeSuppressionChannel('email', toLower);
    if (!pending || pending.mode === 'workspace_block' ||
        (pending.mode === 'scoped' && (!canonicalAddr || pending.pendingEmails.has(canonicalAddr)))) {
      return { ok: false, code: 'DNC_HELD' };
    }
    return {
      ok: true,
      emailState,
      catchAllPolicy,
      footerLines: decision.footerLines,
    };
  }

  /**
   * 正式单封人工回复的 Worker 发送入口（仅限 outreach_send 服务身份 + 已认领 MANUAL_REPLY 作业）。
   * 复用批次锁、准发事务、v2 授权消费、真实退订、归档绑定、建连前及 DATA 正文前复查、独立协议回执和单向收敛结算。
   */
  async sendManualReplyBatch(
    actor: FollowupServiceActor<'outreach_send'>,
    batchId: string,
    claim: ClaimedSendJob,
    leaseToken?: string,
    signal?: AbortSignal,
  ): Promise<{
    status: 'SENT' | 'FAILED' | 'DEFERRED' | 'CANCELLED';
    error?: string;
    nextAttemptAt?: string;
  }> {
    if (!isOutreachServiceActor(actor) || claim.purpose !== 'MANUAL_REPLY' ||
        claim.workspaceId !== actor.workspaceId || claim.batchId !== batchId) {
      conflict('OUTREACH_JOB_SCOPE_MISMATCH', '人工回复后台发送必须绑定已认领的 MANUAL_REPLY 作业');
    }
    if (!UUID_RE.test(batchId)) notFound();
    const ws = actor.workspaceId;
    // Bind this invocation before waiting for the batch lock. Re-enabling the
    // same principal cannot authorize an already running SMTP handoff.
    const serviceRevision = await this.prisma.withWorkspace(ws,
      tx => bindMailSender(tx, actor, [claim]), { requireTopLevel: true });
    if (claim.denied) return { status: 'FAILED', error: claim.denied };
    const tenant: OutreachTenant = {
      workspaceId: ws,
      userId: actor.principalId,
      role: 'member',
      senderActor: actor,
    };
    signal?.throwIfAborted();

    const lock = await this.acquireBatchSendLock(tenant, batchId);
    try {
      return await this.doSendManualReplyBatch(tenant, actor, batchId, claim, lock, serviceRevision, leaseToken, signal);
    } finally {
      await this.releaseBatchSendLock(tenant, batchId, lock);
    }
  }

  private async doSendManualReplyBatch(
    tenant: OutreachTenant,
    serviceActor: FollowupServiceActor<'outreach_send'>,
    batchId: string,
    claim: ClaimedSendJob,
    lock: BatchSendLock,
    serviceRevision: string,
    leaseToken: string | undefined,
    signal?: AbortSignal,
  ): Promise<{
    status: 'SENT' | 'FAILED' | 'DEFERRED' | 'CANCELLED';
    error?: string;
    nextAttemptAt?: string;
  }> {
    const ws = tenant.workspaceId;
    const loaded = await this.prisma.withWorkspace(ws, async (tx) => {
      const batch = await tx.outreachBatch.findFirst({
        where: { workspaceId: ws, id: batchId, purpose: 'MANUAL_REPLY' },
        include: {
          drafts: { where: { purpose: 'MANUAL_REPLY' } },
          approvals: { where: { purpose: 'MANUAL_REPLY' }, orderBy: { createdAt: 'desc' } },
          sends: true,
        },
      });
      if (!batch) return null;
      const job = await tx.outreachSendJob.findFirst({
        where: { workspaceId: ws, id: claim.id, batchId, purpose: 'MANUAL_REPLY' },
      });
      const replyRow = batch.manualReplyId
        ? await tx.outreachManualReply.findUnique({
            where: { workspaceId_replyId: { workspaceId: ws, replyId: batch.manualReplyId } },
          })
        : null;
      return { batch, job, replyRow };
    });

    if (!loaded) return { status: 'CANCELLED', error: 'OUTREACH_BATCH_NOT_FOUND' };
    const { batch, job, replyRow } = loaded;
    const draft = batch.drafts[0];
    const approval = batch.approvals.find((a) => a.id === batch.manualApprovalId);

    // 已经存在 outreach_send 台账：绝不再发第二次！
    if (batch.sends.length > 0) {
      const original = batch.sends[0]!.deliveryState;
      const reconciled = await this.reconcileManualReplyReceipt(tenant, batchId).catch(() => null);
      if (original !== 'NOT_SENT' && reconciled === 'ACCEPTED') return { status: 'SENT' };
      // A newly determined non-send is still reported as pending on this first
      // worker pass. Only a previously settled non-send may return NOT_SENT.
      const notSent = original === 'NOT_SENT' && reconciled === 'NOT_SENT';
      return { status: 'FAILED', error: notSent ? 'NOT_SENT' : HANDOFF_UNCONFIRMED };
    }
    if (!draft || !approval || !batch.manualReplyId || !batch.manualRequestId || !batch.manualSendId || !batch.authorizationId) {
      return { status: 'FAILED', error: 'MANUAL_REPLY_CONFLICT' };
    }
    if (!job || job.state !== 'CLAIMED' || job.claimToken !== claim.claimToken) {
      return { status: 'DEFERRED', error: 'OUTREACH_JOB_NOT_AVAILABLE' };
    }

    // 回退或开关关闭：未准发作业按 claimToken 收束为 NOT_SENT，绝不创建 outreach_send 或调用传输。
    if (batch.mailboxBoundAt && !mailboxOwnershipEnabled(this.config)) {
      return {status:'DEFERRED', error:'OUTREACH_MAILBOX_CHANGED', nextAttemptAt:new Date(Date.now()+60_000).toISOString()};
    }
    if (!formalManualReplyEnabled(this.config, ws)) {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, 'MANUAL_REPLY_DISABLED');
      return { status: 'FAILED', error: 'MANUAL_REPLY_DISABLED' };
    }
    if (!this.gate.enabled() || this.isShadowMode()) {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, 'OUTREACH_SEND_DISABLED');
      return { status: 'FAILED', error: 'OUTREACH_SEND_DISABLED' };
    }
    if (isRecoveryHeld(ws)) {
      return { status: 'DEFERRED', error: 'RECOVERY_HOLD', nextAttemptAt: new Date(Date.now() + 60_000).toISOString() };
    }
    if (!replyRow || !this.crypto) {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, 'SOURCE_CHANGED');
      return { status: 'FAILED', error: 'SOURCE_CHANGED' };
    }
    let state: ManualReplyState;
    try {
      state = JSON.parse(
        this.crypto.decryptSecret(ws, replyRow.snapshot, 'manual/v1/' + batch.manualReplyId),
      ) as ManualReplyState;
    } catch {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, 'MANUAL_REPLY_CONFLICT');
      return { status: 'FAILED', error: 'MANUAL_REPLY_CONFLICT' };
    }
    const digest = manualReplyFreezeDigest(ws, state);
    if (!state.attempt || state.attempt.requestId !== batch.manualRequestId ||
        state.attempt.envelope.sendId !== batch.manualSendId || !state.attempt.owner ||
        state.approvalId !== batch.manualApprovalId || state.digest !== digest ||
        batch.contentHash !== digest || state.draft.version !== batch.manualVersion ||
        state.status !== 'UNCONFIRMED' || state.attempt.phase !== 'queued') {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, 'MANUAL_REPLY_CONFLICT');
      return { status: 'FAILED', error: 'MANUAL_REPLY_CONFLICT' };
    }
    if (approval.state !== 'APPROVED' || approval.expiresAt.getTime() <= Date.now() || state.expires <= Date.now()) {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, 'APPROVAL_EXPIRED');
      return { status: 'FAILED', error: 'APPROVAL_EXPIRED' };
    }
    const approvalPolicyBlock = await this.prisma.withWorkspace(ws, (tx) =>
      this.checkManualReplyApprovalPolicyTx(tx, ws, batch.id, approval, Date.now()),
    );
    if (approvalPolicyBlock) {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, approvalPolicyBlock);
      return { status: 'FAILED', error: approvalPolicyBlock };
    }
    try {
      assertManualReplyContent(state.draft.subject, state.draft.body);
    } catch {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, 'MANUAL_REPLY_BLOCKED');
      return { status: 'FAILED', error: 'MANUAL_REPLY_BLOCKED' };
    }

    // 批准与入队确认可能由两人完成。各自从原操作时点起核验，不借用后台服务身份。
    const confirmation = { userId: state.attempt.owner, queuedAt: batch.queuedAt };
    const owned = mailboxOwnershipEnabled(this.config);
    const mailboxBinding = owned ? readMailboxBinding(batch) : null;
    const authorityCurrent = await this.prisma.withWorkspace(ws, async (tx) => {
      if (!await mailAuthorityCurrent(tx, ws, approval, draft, confirmation)) return false;
      if (!owned) return true;
      return !!mailboxBinding && mailboxBinding.mailboxUserId === confirmation.userId &&
        mailboxBinding.mailboxBoundAt.getTime() === confirmation.queuedAt?.getTime() &&
        !!await currentBoundMailbox(tx, ws, mailboxBinding);
    });
    if (!authorityCurrent) {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, 'MANUAL_REPLY_BLOCKED');
      return { status: 'FAILED', error: 'MANUAL_REPLY_BLOCKED' };
    }

    // 核实正式 IMAP 原件与来源绑定
    if (!this.manualReplySources) {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, 'SOURCE_UNVERIFIED');
      return { status: 'FAILED', error: 'SOURCE_UNVERIFIED' };
    }
    const resolved = await this.manualReplySources.resolveForService(ws, batch.manualReplyId, mailboxBinding ?? undefined);
    if (!resolved.source) {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, resolved.reason);
      return { status: 'FAILED', error: resolved.reason };
    }
    const freshSource = resolved.source;
    const expectedSourceHash = hashJson([
      freshSource.replyId, freshSource.messageId, freshSource.threadId, freshSource.mailboxId,
      freshSource.sendId, freshSource.draftId, freshSource.contactRef, freshSource.contactPointId,
      freshSource.countryCode, freshSource.from, freshSource.to, freshSource.subject,
      freshSource.parentMessageId, freshSource.references, freshSource.text,
    ]);
    if (expectedSourceHash !== state.sourceDigest ||
        freshSource.from !== state.source.from || freshSource.to !== state.source.to ||
        freshSource.mailboxId !== state.source.mailboxId || freshSource.threadId !== state.source.threadId ||
        freshSource.sendId !== state.source.sendId || freshSource.parentMessageId !== state.source.parentMessageId) {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, 'SOURCE_CHANGED');
      return { status: 'FAILED', error: 'SOURCE_CHANGED' };
    }

    // 核实工作空间分类 = live + 追溯原 ORDINARY 批次与交付
    const originState = await this.prisma.withWorkspace(ws, async (tx) => {
      const cls = await tx.followupWorkspaceClass.findUnique({ where: { workspaceId: ws } });
      const origin = await this.traceManualReplyOriginTx(tx, ws, freshSource);
      return { cls, origin };
    });
    if (!originState.cls || originState.cls.dataClass !== 'live') {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, 'BLOCKED_WORKSPACE');
      return { status: 'FAILED', error: 'BLOCKED_WORKSPACE' };
    }
    if (!originState.origin) {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, 'SOURCE_CHANGED');
      return { status: 'FAILED', error: 'SOURCE_CHANGED' };
    }
    const origin = originState.origin;

    // 核实 v2 单次授权（严格 purpose = MANUAL_REPLY、不可跳过过期）
    const env = state.attempt.envelope;
    const headersHash = hashJson([env.messageId, env.inReplyTo, env.references]);
    let grant: OutreachAuthorizationGrant;
    try {
      grant = await this.authorization.authorizeBatch(
        tenant,
        { id: batch.id, campaignId: null, authorizationId: batch.authorizationId, contentHash: batch.contentHash },
        [{ id: draft.id, contactRef: draft.contactRef, countryCode: draft.countryCode, contentHash: draft.contentHash }],
        [draft.id],
        {
          expectedPurpose: 'MANUAL_REPLY',
          manualReplyBinding: {
            replyId: batch.manualReplyId,
            version: batch.manualVersion!,
            requestId: batch.manualRequestId,
            sendId: batch.manualSendId,
            mailboxId: freshSource.mailboxId,
            draftId: draft.id,
            approvalId: approval.id,
            headersHash,
          },
        },
      );
    } catch (e) {
      const rawCode = errorCodeOf(e, 'CAMPAIGN_AUTHORIZATION_INVALID');
      const mapped = rawCode === 'CAMPAIGN_AUTHORIZATION_EXPIRED' ? 'APPROVAL_EXPIRED' : 'MANUAL_REPLY_BLOCKED';
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, mapped);
      return { status: 'FAILED', error: mapped };
    }

    // 加载锁定原 BYO 发信箱与凭据（严禁回退）
    let lockedBox: Awaited<ReturnType<OutreachSendService['loadLockedManualMailbox']>>;
    try {
      lockedBox = await this.loadLockedManualMailbox(ws, freshSource.mailboxId, freshSource.from,
        mailboxBinding ? { binding: mailboxBinding } : undefined);
    } catch (e) {
      const code = this.mapManualComplianceReason(errorCodeOf(e, 'MAILBOX_UNAVAILABLE'));
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, code);
      return { status: 'FAILED', error: code };
    }
    if (!origin.hasFollowupTouch || !this.followupDraft) {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, 'BLOCKED_SANCTIONS');
      return { status: 'FAILED', error: 'BLOCKED_SANCTIONS' };
    }
    let verifiedOrigin: SendEvidence;
    try {
      verifiedOrigin = await this.followupDraft.verifyManualReplyOrigin(ws, origin.originDraftId, freshSource.to, {
        tenant,
        batchId: origin.originBatchId,
        draft: {
          contactRef: freshSource.contactRef,
          contactPointId: origin.contactPointId,
          companyName: origin.companyName,
          countryCode: origin.countryCode,
        },
      });
    } catch (e) {
      const code = this.mapManualComplianceReason(errorCodeOf(e, 'FOLLOWUP_DELIVERY_NOT_VERIFIED'));
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, code);
      return { status: 'FAILED', error: code };
    }
    const extCompliance = await this.checkManualReplyExternalCompliance(tenant, freshSource, origin);
    if (!extCompliance.ok) {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, extCompliance.code);
      return { status: 'FAILED', error: extCompliance.code };
    }

    const now = new Date();
    const fromLower = freshSource.from.trim().toLowerCase();
    const fromDomain = fromLower.split('@')[1];
    try {
      await this.controls.assertHealthy(tenant, now, { mailboxAddress: fromLower, domain: fromDomain });
      await this.health.assertBatchAllowed(tenant, { mailboxAddress: fromLower, domain: fromDomain });
      const control = await this.controls.beginBatch(tenant, now, {
        mailbox: {
          address: fromLower,
          dailyCap: lockedBox.mailbox.dailyCap,
          weeklyCap: lockedBox.mailbox.weeklyCap,
        },
      });
      const quotaVerdict = this.controls.checkDraft(control, {
        recipientEmail: freshSource.to,
        countryCode: freshSource.countryCode,
        now,
        isCatchAll: extCompliance.emailState === 'CATCH_ALL_RISKY',
        catchAllDomainDailyCap: extCompliance.catchAllPolicy?.domainDailyCap,
        catchAllMailboxDailyCap: extCompliance.catchAllPolicy?.mailboxDailyCap,
      });
      if (quotaVerdict.action !== 'SEND') {
        const qCode = this.mapManualComplianceReason(quotaVerdict.code);
        await this.settleManualReplyPreReserve(ws, batch, draft, claim, qCode);
        return { status: 'FAILED', error: qCode };
      }
    } catch (e) {
      const code = this.mapManualComplianceReason(errorCodeOf(e, 'MAILBOX_UNAVAILABLE'));
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, code);
      return { status: 'FAILED', error: code };
    }
    if (origin.experimentId) {
      try {
        const held = await this.experiments.holdoutContactsForExperiment(tenant, origin.experimentId, [freshSource.contactRef]);
        if (held.has(freshSource.contactRef)) {
          await this.settleManualReplyPreReserve(ws, batch, draft, claim, 'BLOCKED_EXPERIMENT');
          return { status: 'FAILED', error: 'BLOCKED_EXPERIMENT' };
        }
      } catch {
        return { status: 'DEFERRED', error: 'OUTREACH_HOLDOUT_UNAVAILABLE', nextAttemptAt: new Date(Date.now() + 60_000).toISOString() };
      }
    }
    const resolvedFooters = await this.resolveFooters(tenant, [
      { id: origin.originDraftId, recipientEmail: freshSource.to, countryCode: freshSource.countryCode },
    ]);

    // 原子准发事务：锁内复查全部条件、消费单次授权、签发退订、创建 UNCONFIRMED outreach_send、归档原线程、置作业不可重排。
    signal?.throwIfAborted();
    const reserveOutcome = await this.prepareManualReplyDispatch(
      tenant, serviceActor, batch, draft, approval, state, freshSource, origin, verifiedOrigin,
      grant, claim, lock, serviceRevision, leaseToken, originState.cls.version, resolvedFooters, extCompliance, signal,
    );
    if (reserveOutcome.status === 'DEFERRED') {
      return {
        status: 'DEFERRED',
        error: reserveOutcome.code,
        ...(reserveOutcome.nextAttemptAt ? { nextAttemptAt: reserveOutcome.nextAttemptAt.toISOString() } : {}),
      };
    }
    if (reserveOutcome.status === 'BLOCKED') {
      await this.settleManualReplyPreReserve(ws, batch, draft, claim, reserveOutcome.code);
      return { status: 'FAILED', error: reserveOutcome.code };
    }

    const { dispatch, message, bareMessageId, reservedAt } = reserveOutcome;
    const expectedClassVersion = originState.cls.version;
    const decryptedDraft: OutreachDraft = { ...draft, recipientEmail: freshSource.to };

    // 交接前（连接前 + DATA 正文写出前）复用同一实时复查函数，绝不在持 DB 锁时等待网络响应；
    // commitHandoff=true 时在所有检查通过后，在同一短锁事务末尾对授权行 FOR UPDATE 并原子转 CONSUMED。
    const preHandoffCheck = async (commitHandoff: boolean): Promise<void> => {
      if (signal?.aborted) throw new ManualReplyPreBodyBlockedError('OUTREACH_MAILBOX_TIMEOUT');
      if (isRecoveryHeld(ws)) throw new ManualReplyPreBodyBlockedError('RECOVERY_HOLD');
      if (!formalManualReplyEnabled(this.config, ws)) throw new ManualReplyPreBodyBlockedError('MANUAL_REPLY_DISABLED');
      if (!this.gate.enabled() || this.isShadowMode()) throw new ManualReplyPreBodyBlockedError('OUTREACH_SEND_DISABLED');
      try {
        assertManualReplyContent(state.draft.subject, state.draft.body);
      } catch {
        throw new ManualReplyPreBodyBlockedError('MANUAL_REPLY_BLOCKED');
      }
      // 实时制裁与联系人绑定复查（无 DB 锁等待网络）
      if (!origin.hasFollowupTouch || !this.followupDraft) {
        throw new ManualReplyPreBodyBlockedError('BLOCKED_SANCTIONS');
      }
      let freshVerifiedOrigin: SendEvidence;
      try {
        freshVerifiedOrigin = await this.followupDraft.verifyManualReplyOrigin(ws, origin.originDraftId, freshSource.to, {
          tenant,
          batchId: origin.originBatchId,
          draft: {
            contactRef: freshSource.contactRef,
            contactPointId: origin.contactPointId,
            companyName: origin.companyName,
            countryCode: origin.countryCode,
          },
        });
      } catch (e) {
        throw new ManualReplyPreBodyBlockedError(
          this.mapManualComplianceReason(errorCodeOf(e, 'FOLLOWUP_DELIVERY_NOT_VERIFIED')),
        );
      }
      // 跨系统禁联、引擎资格与通配邮箱状态实时复查（先于本地短锁，避免在持锁事务中等待网络响应）
      const latestExt = await this.checkManualReplyExternalCompliance(tenant, freshSource, origin);
      if (!latestExt.ok) {
        throw new ManualReplyPreBodyBlockedError(latestExt.code);
      }
      // 本地短锁复查：覆盖空间分类、服务身份、原出站 M0 与原入站 M1 归档、退订/硬退、审批模式与授权原子提交点。
      const localBlock = await this.prisma.withWorkspace(ws, async (tx) => {
        await lockFollowupProjection(tx, ws);
        await lockFollowupClass(tx, ws, 'shared');
        const cls = await tx.followupWorkspaceClass.findUnique({ where: { workspaceId: ws } });
        if (!cls || cls.dataClass !== 'live' || cls.version !== expectedClassVersion) {
          return 'BLOCKED_WORKSPACE';
        }
        try {
          if (await senderRevision(tx, serviceActor) !== serviceRevision) return 'MANUAL_REPLY_BLOCKED';
        } catch {
          return 'MANUAL_REPLY_BLOCKED';
        }
        await lockOutreachBatch(tx, ws, batch.id);
        await lockOutreachReplyStop(tx, ws);
        await lockOutreachContact(tx, ws, freshSource.contactRef);
        const [curBatch] = await tx.$queryRaw<{
          status: string; sendLockToken: string | null; sendLockedUntil: Date | null;
          workerLeaseToken: string | null; workerLeaseUntil: Date | null; queuedAt: Date | null;
        }[]>`
          SELECT status::text AS status, queued_at AS "queuedAt", send_lock_token AS "sendLockToken", send_locked_until AS "sendLockedUntil",
                 worker_lease_token AS "workerLeaseToken", worker_lease_until AS "workerLeaseUntil"
          FROM public.outreach_batch
          WHERE workspace_id = ${ws}::uuid AND id = ${batch.id}::uuid AND purpose = 'MANUAL_REPLY'
          FOR SHARE
        `;
        const nowMs = Date.now();
        if (!curBatch || curBatch.status !== 'QUEUED' ||
            (lock.mode === 'db' && (curBatch.sendLockToken !== lock.token || !curBatch.sendLockedUntil || curBatch.sendLockedUntil.getTime() <= nowMs)) ||
            (leaseToken && (curBatch.workerLeaseToken !== leaseToken || !curBatch.workerLeaseUntil || curBatch.workerLeaseUntil.getTime() <= nowMs))) {
          return 'MANUAL_REPLY_CONFLICT';
        }
        const curSend = await tx.outreachSend.findFirst({
          where: { workspaceId: ws, id: dispatch.sendId },
          select: { deliveryState: true },
        });
        if (!curSend || curSend.deliveryState !== 'UNCONFIRMED') return 'MANUAL_REPLY_CONFLICT';
        if (!this.manualReplyStore || !this.manualReplySources) return 'MANUAL_REPLY_BLOCKED';
        if (curBatch.queuedAt?.getTime() !== confirmation.queuedAt?.getTime() ||
            !(await mailAuthorityCurrent(tx, ws, approval, draft, confirmation))) {
          return 'MANUAL_REPLY_BLOCKED';
        }
        const retainedUntil = await this.manualReplyStore.archiveDeadline(tx, ws, state.source, dispatch.sendId);
        if (!(retainedUntil > nowMs)) return 'SOURCE_CHANGED';
        if (owned && !(await currentBatchMailbox(tx, ws, batch.id, mailboxBinding))) return 'MAILBOX_UNAVAILABLE';
        const retained = await this.manualReplySources.retainedForService(tx, ws, freshSource, mailboxBinding ?? undefined);
        if (!retained.ok) return retained.reason;
        const latestOrigin = await this.traceManualReplyOriginTx(tx, ws, freshSource);
        if (!latestOrigin) return 'SOURCE_CHANGED';
        if (!latestOrigin.hasFollowupTouch) return 'BLOCKED_SANCTIONS';
        if (freshVerifiedOrigin && this.followupDraft) {
          try {
            await this.followupDraft.recheckDraft(tx, ws, freshVerifiedOrigin, 'MANUAL_REPLY');
          } catch {
            return 'SOURCE_CHANGED';
          }
        }
        const clearBlock = await this.manualReplyStore.clearReason(tx, ws, state.source, true);
        if (clearBlock) return clearBlock;
        if (await this.manualReplyStore.dispatchHeld(tx, ws, state.source, origin.companyName)) {
          return 'DNC_HELD';
        }
        // B-R06：按最新实时通配风险与收紧上限复核配额（排除本笔已占位事件，防止自扣），
        // 并在最终 commitHandoff 原子提交时确保恰好有一条 CATCH_ALL_SEND_RECORDED（不丢失、不重复）。
        let needsCatchAllRecord = false;
        const recipientDomain = freshSource.to.trim().toLowerCase().split('@')[1] ?? '';
        if (latestExt.emailState === 'CATCH_ALL_RISKY') {
          const checkNow = new Date();
          const dayStart = new Date(
            Date.UTC(checkNow.getUTCFullYear(), checkNow.getUTCMonth(), checkNow.getUTCDate()),
          );
          const batchCatchAllEvents = await tx.outreachBatchEvent.findMany({
            where: { workspaceId: ws, batchId: batch.id, type: 'CATCH_ALL_SEND_RECORDED' },
            select: { id: true, createdAt: true, detail: true },
          });
          const ownCatchAllEvent = batchCatchAllEvents.find((ev) => {
            const detail =
              ev.detail && typeof ev.detail === 'object' && !Array.isArray(ev.detail)
                ? (ev.detail as Record<string, unknown>)
                : null;
            return detail?.sendId === dispatch.sendId;
          });
          const latestControl = await this.controls.beginBatch(tenant, checkNow, {
            capsOverride: grant.action.caps,
            mailbox: {
              address: fromLower,
              dailyCap: lockedBox.mailbox.dailyCap,
              weeklyCap: lockedBox.mailbox.weeklyCap,
            },
          });
          const adjustedByDomain = new Map(latestControl.catchAllDailyByDomain);
          let adjustedMailboxSent = latestControl.catchAllDailySent;
          if (ownCatchAllEvent && ownCatchAllEvent.createdAt >= dayStart) {
            adjustedMailboxSent = Math.max(0, adjustedMailboxSent - 1);
            if (recipientDomain) {
              adjustedByDomain.set(
                recipientDomain,
                Math.max(0, (adjustedByDomain.get(recipientDomain) ?? 0) - 1),
              );
            }
          }
          const catchAllVerdict = this.controls.checkDraft(
            {
              ...latestControl,
              catchAllDailySent: adjustedMailboxSent,
              catchAllDailyByDomain: adjustedByDomain,
            },
            {
              now: checkNow,
              recipientEmail: freshSource.to,
              countryCode: freshSource.countryCode,
              manualSingle: true,
              isCatchAll: true,
              catchAllDomainDailyCap: latestExt.catchAllPolicy?.domainDailyCap,
              catchAllMailboxDailyCap: latestExt.catchAllPolicy?.mailboxDailyCap,
            },
          );
          if (catchAllVerdict.action !== 'SEND') {
            return this.mapManualComplianceReason(catchAllVerdict.code);
          }
          needsCatchAllRecord = !ownCatchAllEvent;
        }
        const [curApproval] = await tx.$queryRaw<{
          id: string; state: string; expiresAt: Date; decisionReason: string | null;
        }[]>`
          SELECT id, state::text AS state, expires_at AS "expiresAt", decision_reason AS "decisionReason"
          FROM public.outreach_batch_approval
          WHERE workspace_id = ${ws}::uuid AND id = ${approval.id}::uuid AND purpose = 'MANUAL_REPLY'
            AND batch_id = ${batch.id}::uuid AND decided_by = ${approval.decidedBy}
            AND decided_at AT TIME ZONE 'UTC' = ${approval.decidedAt}::timestamptz AND retry_of_send_id IS NULL
          FOR SHARE
        `;
        if (!curApproval) return 'APPROVAL_EXPIRED';
        const approvalErr = await this.checkManualReplyApprovalPolicyTx(
          tx, ws, batch.id, curApproval, Date.now(),
        );
        if (approvalErr) return approvalErr;
        // 最终授权叶子锁：commitHandoff=true 时以 FOR UPDATE 与 revokeAuthorization 严格串行；
        // 锁等待结束后在同一最终消费决定内重新核实服务身份、审批状态与 clock_timestamp() 有效期（保留 SELECT 最小权限）。
        const [curAuth] = commitHandoff
          ? await tx.$queryRaw<{ state: string; revokedAt: Date | null; expiresAt: Date }[]>`
              SELECT state::text AS state, revoked_at AS "revokedAt", expires_at AS "expiresAt"
              FROM public.campaign_execution_authorization
              WHERE workspace_id = ${ws}::uuid
                AND id = ${batch.authorizationId!}::uuid
                AND purpose = 'MANUAL_REPLY'
              FOR UPDATE
            `
          : await tx.$queryRaw<{ state: string; revokedAt: Date | null; expiresAt: Date }[]>`
              SELECT state::text AS state, revoked_at AS "revokedAt", expires_at AS "expiresAt"
              FROM public.campaign_execution_authorization
              WHERE workspace_id = ${ws}::uuid
                AND id = ${batch.authorizationId!}::uuid
                AND purpose = 'MANUAL_REPLY'
              FOR SHARE
            `;
        // B-R04：锁等待结束后重验服务身份与审批状态（READ COMMITTED 刷新快照，不扩应用角色表权限）
        try {
          if (await senderRevision(tx, serviceActor) !== serviceRevision) return 'MANUAL_REPLY_BLOCKED';
        } catch {
          return 'MANUAL_REPLY_BLOCKED';
        }
        const postLockApproval = await tx.outreachBatchApproval.findFirst({
          where: { workspaceId: ws, id: approval.id, purpose: 'MANUAL_REPLY' },
          select: { id: true, state: true, expiresAt: true, decisionReason: true },
        });
        if (!postLockApproval) return 'APPROVAL_EXPIRED';
        const postLockApprovalErr = await this.checkManualReplyApprovalPolicyTx(
          tx, ws, batch.id, postLockApproval, Date.now(),
        );
        if (postLockApprovalErr) return postLockApprovalErr;
        const finalNowMs = Date.now();
        if (!curAuth || curAuth.state !== 'ISSUED' || curAuth.revokedAt || curAuth.expiresAt.getTime() <= finalNowMs) {
          return curAuth?.revokedAt || curAuth?.state === 'REVOKED' ? 'MANUAL_REPLY_BLOCKED' : 'APPROVAL_EXPIRED';
        }
        if (signal?.aborted) return 'OUTREACH_MAILBOX_TIMEOUT';
        if (commitHandoff) {
          const consumedCount = await tx.$executeRaw`
            UPDATE public.campaign_execution_authorization AS a
            SET state = 'CONSUMED'::"CampaignAuthorizationState"
            WHERE a.workspace_id = ${ws}::uuid
              AND a.id = ${batch.authorizationId!}::uuid
              AND a.purpose = 'MANUAL_REPLY'
              AND a.state = 'ISSUED'::"CampaignAuthorizationState"
              AND a.revoked_at IS NULL
              AND a.expires_at AT TIME ZONE 'UTC' > clock_timestamp()
              AND EXISTS (
                SELECT 1
                FROM public.followup_service_principal p
                JOIN public.workspace w ON w.id = p.workspace_id
                WHERE p.workspace_id = a.workspace_id
                  AND p.id = ${serviceActor.principalId}::uuid
                  AND p.job_code = 'outreach_send'
                  AND p.enabled = true
                  AND p.xmin::text = ${serviceRevision}
                  AND w.status = 'ACTIVE'
                  AND w.status_note IS DISTINCT FROM 'PURGED'
                  AND NOT EXISTS (
                    SELECT 1 FROM public.workspace_purge_receipt r WHERE r.workspace_id = w.id
                  )
              )
              AND EXISTS (
                SELECT 1
                FROM public.followup_workspace_class c
                WHERE c.workspace_id = a.workspace_id
                  AND c.class = 'live'
                  AND c.version = ${expectedClassVersion}
              )
              AND EXISTS (
                SELECT 1
                FROM public.outreach_batch_approval ap
                WHERE ap.workspace_id = a.workspace_id
                  AND ap.id = ${approval.id}::uuid
                  AND ap.batch_id = ${batch.id}::uuid
                  AND ap.purpose = 'MANUAL_REPLY'
                  AND ap.state = 'APPROVED'::"OutreachBatchApprovalState"
                  AND ap.expires_at AT TIME ZONE 'UTC' > clock_timestamp()
              )
          `;
          if (consumedCount !== 1) return 'MANUAL_REPLY_BLOCKED';
          if (needsCatchAllRecord) {
            await tx.outreachBatchEvent.create({
              data: {
                workspaceId: ws,
                batchId: batch.id,
                type: 'CATCH_ALL_SEND_RECORDED',
                createdAt: reservedAt,
                actor: tenant.userId,
                detail: {
                  manualReply: true,
                  draftId: draft.id,
                  contactRef: draft.contactRef,
                  countryCode: normalizeCountry(draft.countryCode),
                  jurisdictionPolicy: outreachJurisdictionPolicy(draft.countryCode, {
                    companyName: draft.companyName,
                  }),
                  stage: 'PRE_BODY',
                  sendId: dispatch.sendId,
                  mailboxAddress: fromLower,
                  emailState: 'CATCH_ALL_RISKY',
                  recipientDomain,
                } as Prisma.InputJsonValue,
              },
            });
          }
        }
        return null;
      }).catch(() => 'MANUAL_REPLY_BLOCKED');
      if (localBlock) throw new ManualReplyPreBodyBlockedError(localBlock);
      if (signal?.aborted) throw new ManualReplyPreBodyBlockedError('OUTREACH_MAILBOX_TIMEOUT');
    };

    // 1. 建连前复查（不进入 CONSUMED，建连前及握手期仍可撤销）
    try {
      await preHandoffCheck(false);
    } catch (e) {
      const code = smtpPreBodyBlockCode(e) ?? 'MANUAL_REPLY_BLOCKED';
      const settled = await this.finishManualReplyDispatch(
        tenant, batch, decryptedDraft, dispatch, state,
        { deliveryState: 'NOT_SENT', status: 'FAILED', error: code },
        code,
      );
      return { status: 'FAILED', error: settled === 'NOT_SENT' ? code : HANDOFF_UNCONFIRMED };
    }

    // 2. 调用真实传输（含 DATA 354 之后、正文写出之前的 beforeBodySubmit 最终复查与原子 CONSUMED 提交点）
    const attemptStartedAt = Date.now();
    let receipt: { messageId: string };
    try {
      receipt = await this.transport.send(
        { ...message, beforeBodySubmit: () => preHandoffCheck(true), signal },
        lockedBox.credentials,
        false,
      );
    } catch (error) {
      const notSent = smtpConfirmedNotSent(error);
      const blockCode = smtpPreBodyBlockCode(error);
      const telemetry = smtpFailureTelemetry(error);
      const errMsg = blockCode ?? telemetry.smtpResponse ?? '发送交接失败';
      const { smtpEnhancedCode, smtpStep, ...dispatchTelemetry } = telemetry;
      if (notSent && !blockCode && telemetry.smtpStatusCode !== null &&
          telemetry.smtpStatusCode >= 400 && telemetry.smtpStatusCode < 500) {
        await this.journalReceipt(tenant, decryptedDraft, dispatch, fromLower, bareMessageId, telemetry.smtpStatusCode, new Date())
          .catch(() => undefined);
      }
      const manualReason = blockCode
        ?? (notSent ? (telemetry.bounceType === 'HARD' ? 'BOUNCE' : 'NOT_SENT') : 'HANDOFF_UNCONFIRMED');
      const hardReject = !blockCode && notSent && telemetry.bounceType === 'HARD' && isSmtpBounceWritebackStep(smtpStep)
        ? { code: [telemetry.smtpStatusCode, smtpEnhancedCode].filter(Boolean).join(' ') }
        : undefined;
      const settled = await this.finishManualReplyDispatch(
        tenant, batch, decryptedDraft, dispatch, state,
        {
          ...dispatchTelemetry,
          deliveryState: notSent ? 'NOT_SENT' : 'UNCONFIRMED',
          status: 'FAILED',
          error: errMsg.slice(0, 1000),
          latencyMs: Date.now() - attemptStartedAt,
        },
        manualReason,
        hardReject,
      );
      if (notSent && settled !== 'NOT_SENT') return { status: 'FAILED', error: HANDOFF_UNCONFIRMED };
      if (notSent && !blockCode && telemetry.bounceType === 'HARD') {
        await this.mailboxes.recordHardBounce(lockedBox.mailbox.workspaceId, lockedBox.mailbox.id, reservedAt).catch(() => undefined);
        await this.recordDraftEvent(tenant, batch.id, decryptedDraft, 'SEND_HARD_REJECTED', {
          code: 'OUTREACH_SMTP_HARD_REJECT',
          smtpStatusCode: telemetry.smtpStatusCode,
          ...(smtpEnhancedCode ? { smtpEnhancedCode } : {}),
          ...(smtpStep ? { smtpStep } : {}),
          response: telemetry.smtpResponse,
        }).catch(() => undefined);
      }
      return { status: 'FAILED', error: manualReason };
    }

    // 3. 250 确认接收：先独立提交协议回执，再单向收敛业务状态与计数。
    const observedAt = new Date();
    await this.journalReceipt(tenant, decryptedDraft, dispatch, fromLower, receipt.messageId, 250, observedAt);
    const settled = await this.finishManualReplyDispatch(
      tenant, batch, decryptedDraft, dispatch, state,
      {
        deliveryState: 'ACCEPTED',
        status: 'SENT',
        messageId: receipt.messageId,
        smtpStatusCode: 250,
        sentAt: observedAt,
        latencyMs: observedAt.getTime() - attemptStartedAt,
      },
      null,
    );
    return settled === 'ACCEPTED' ? { status: 'SENT' } : { status: 'FAILED', error: HANDOFF_UNCONFIRMED };
  }

  private async prepareManualReplyDispatch(
    tenant: OutreachTenant,
    serviceActor: FollowupServiceActor<'outreach_send'>,
    batch: StoredMailboxBinding & { id: string; mailboxId: string | null; contentHash: string | null; authorizationId: string | null; manualReplyId: string | null; manualVersion: number | null; manualRequestId: string | null; manualSendId: string | null; queuedAt: Date | null },
    draft: OutreachDraft,
    approval: OutreachBatchApproval,
    state: ManualReplyState,
    source: ManualReplySource,
    origin: NonNullable<Awaited<ReturnType<OutreachSendService['traceManualReplyOriginTx']>>>,
    verifiedOrigin: SendEvidence,
    grant: OutreachAuthorizationGrant,
    claim: ClaimedSendJob,
    lock: BatchSendLock,
    serviceRevision: string,
    leaseToken: string | undefined,
    expectedClassVersion: number,
    resolvedFooters: ResolvedOutreachFooters,
    extCompliance: {
      emailState?: EngineEligibilityState;
      catchAllPolicy?: EngineEligibilityCatchAllPolicy | null;
    },
    signal?: AbortSignal,
  ): Promise<
    | { status: 'DEFERRED'; code: string; nextAttemptAt?: Date }
    | { status: 'BLOCKED'; code: string }
    | {
        status: 'PERMITTED';
        dispatch: Extract<DispatchDecision, { status: 'PERMITTED' }>;
        message: OutreachMailMessage;
        bareMessageId: string;
        reservedAt: Date;
      }
  > {
    const ws = tenant.workspaceId;
    const replyId = batch.manualReplyId!;
    const env = state.attempt!.envelope;
    const bareMessageId = env.messageId.slice(1, -1);
    return this.prisma.withWorkspace(ws, async (tx) => {
      await lockFollowupProjection(tx, ws);
      await lockFollowupClass(tx, ws, 'shared');
      const cls = await tx.followupWorkspaceClass.findUnique({ where: { workspaceId: ws } });
      if (!cls || cls.dataClass !== 'live' || cls.version !== expectedClassVersion) {
        return { status: 'BLOCKED', code: 'BLOCKED_WORKSPACE' };
      }
      // A failed cancellation must leave a terminal job, even if the
      // worker crashes before settling the reply and its unused grant.
      const currentRevision = await senderRevision(tx, serviceActor).catch(missingSender);
      if (currentRevision !== serviceRevision) {
        claim.denied = 'MANUAL_REPLY_BLOCKED';
        if (!(await failDeniedClaim(tx, claim))) {
          return { status: 'DEFERRED', code: 'OUTREACH_JOB_NOT_AVAILABLE' };
        }
        return { status: 'BLOCKED', code: claim.denied };
      }
      await lockOutreachBatch(tx, ws, batch.id);
      await lockOutreachReplyStop(tx, ws);
      await lockOutreachContact(tx, ws, source.contactRef);

      await tx.$executeRaw`
        SELECT id FROM public.outreach_send_job
        WHERE workspace_id = ${ws}::uuid AND id = ${claim.id}::uuid
        FOR UPDATE
      `;
      await tx.$executeRaw`
        SELECT reply_id FROM public.outreach_manual_reply
        WHERE workspace_id = ${ws}::uuid AND reply_id = ${replyId}::uuid
        FOR UPDATE
      `;

      if (signal?.aborted) return { status: 'DEFERRED', code: 'OUTREACH_MAILBOX_TIMEOUT' };
      if (!formalManualReplyEnabled(this.config, ws)) return { status: 'BLOCKED', code: 'MANUAL_REPLY_DISABLED' };
      if (!this.gate.enabled() || this.isShadowMode()) return { status: 'BLOCKED', code: 'OUTREACH_SEND_DISABLED' };

      const curBatch = await tx.outreachBatch.findFirst({
        where: { workspaceId: ws, id: batch.id, purpose: 'MANUAL_REPLY' },
      });
      const now = new Date();
      if (!curBatch || curBatch.status !== 'QUEUED' || curBatch.authorizationId !== batch.authorizationId ||
          curBatch.contentHash !== batch.contentHash || curBatch.mailboxId !== source.mailboxId) {
        return { status: 'BLOCKED', code: 'MANUAL_REPLY_CONFLICT' };
      }
      if (lock.mode === 'db' && (curBatch.sendLockToken !== lock.token || !curBatch.sendLockedUntil || curBatch.sendLockedUntil <= now)) {
        return { status: 'DEFERRED', code: 'OUTREACH_BATCH_SEND_IN_PROGRESS' };
      }
      if (leaseToken && (curBatch.workerLeaseToken !== leaseToken || !curBatch.workerLeaseUntil || curBatch.workerLeaseUntil <= now)) {
        return { status: 'DEFERRED', code: 'OUTREACH_BATCH_SEND_IN_PROGRESS' };
      }
      const curJob = await tx.outreachSendJob.findFirst({
        where: { workspaceId: ws, id: claim.id, batchId: batch.id, purpose: 'MANUAL_REPLY' },
      });
      if (!curJob || curJob.state !== 'CLAIMED' || curJob.claimToken !== claim.claimToken) {
        return { status: 'DEFERRED', code: 'OUTREACH_JOB_NOT_AVAILABLE' };
      }
      if (!claimedSenderMatches(curJob, claim, serviceActor.principalId, approval.id)) {
        return { status: 'BLOCKED', code: 'MANUAL_REPLY_BLOCKED' };
      }
      const curApproval = await tx.outreachBatchApproval.findFirst({
        where: { workspaceId: ws, id: approval.id, batchId: batch.id, purpose: 'MANUAL_REPLY', state: 'APPROVED' },
      });
      if (!curApproval || curApproval.contentHash !== curBatch.contentHash || curApproval.expiresAt <= now) {
        return { status: 'BLOCKED', code: 'APPROVAL_EXPIRED' };
      }
      const approvalPolicyErr = await this.checkManualReplyApprovalPolicyTx(
        tx, ws, batch.id, curApproval, now.getTime(),
      );
      if (approvalPolicyErr) {
        return { status: 'BLOCKED', code: approvalPolicyErr };
      }
      const existingBatchSend = await tx.outreachSend.findFirst({
        where: { workspaceId: ws, batchId: batch.id },
        select: { id: true },
      });
      if (existingBatchSend) return { status: 'BLOCKED', code: HANDOFF_UNCONFIRMED };

      if (!this.manualReplyStore || !this.manualReplySources) {
        return { status: 'BLOCKED', code: 'MANUAL_REPLY_BLOCKED' };
      }
      if (curBatch.queuedAt?.getTime() !== batch.queuedAt?.getTime() ||
          !(await mailAuthorityCurrent(tx, ws, curApproval, draft,
            { userId: state.attempt!.owner, queuedAt: curBatch.queuedAt }))) {
        return { status: 'BLOCKED', code: 'MANUAL_REPLY_BLOCKED' };
      }
      const mailboxBinding = mailboxOwnershipEnabled(this.config) ? readMailboxBinding(batch) : null;
      if (mailboxOwnershipEnabled(this.config) && !(await currentBatchMailbox(tx, ws, batch.id, mailboxBinding, curBatch))) {
        return { status: 'BLOCKED', code: 'MAILBOX_UNAVAILABLE' };
      }
      const retained = await this.manualReplySources.retainedForService(tx, ws, source, mailboxBinding ?? undefined);
      if (!retained.ok) return { status: 'BLOCKED', code: retained.reason };

      if (verifiedOrigin && this.followupDraft) {
        try {
          await this.followupDraft.recheckDraft(tx, ws, verifiedOrigin, 'MANUAL_REPLY');
        } catch {
          return { status: 'BLOCKED', code: 'SOURCE_CHANGED' };
        }
      }
      try {
        assertManualReplyContent(state.draft.subject, state.draft.body);
      } catch {
        return { status: 'BLOCKED', code: 'MANUAL_REPLY_BLOCKED' };
      }
      const clearBlock = await this.manualReplyStore.clearReason(tx, ws, state.source, true);
      if (clearBlock) return { status: 'BLOCKED', code: clearBlock };
      if (await this.manualReplyStore.dispatchHeld(tx, ws, state.source, origin.companyName)) {
        return { status: 'BLOCKED', code: 'DNC_HELD' };
      }
      if (origin.experimentId) {
        const [exp] = await tx.$queryRaw<{ state: string }[]>`
          SELECT state FROM public.outreach_experiment
          WHERE workspace_id = ${ws}::uuid AND id = ${origin.experimentId}::uuid
          FOR SHARE
        `;
        if (!exp || (exp.state === 'RUNNING' && await tx.outreachExperimentAssignment.findFirst({
          where: {
            workspaceId: ws,
            experimentId: origin.experimentId,
            subjectType: 'contact',
            subjectRef: source.contactRef,
            arm: 'holdout',
          },
          select: { id: true },
        }))) {
          return { status: 'BLOCKED', code: 'BLOCKED_EXPERIMENT' };
        }
      }
      const consent = await tx.outreachConsent.findFirst({
        where: { workspaceId: ws, contactRef: source.contactRef, channel: 'email' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const localDecision = evaluateVerifiedReplyJurisdiction(source, {
        companyName: origin.companyName,
        consentStatus: consent?.status ?? 'MISSING',
        usPostalAddress: resolvedFooters.usPostalAddress,
        frSourceNotice: resolvedFooters.frSourceNoticeTemplate,
        globalFrSourceNotice: resolvedFooters.globalFrSourceNotice,
        contactProvenanceSource: resolvedFooters.provenanceByDraftId.get(origin.originDraftId) ?? null,
      });
      if (!localDecision.allowed) {
        return { status: 'BLOCKED', code: this.mapManualComplianceReason(localDecision.code ?? 'JURISDICTION_REVIEW_REQUIRED') };
      }

      // 同址历史未决（UNCONFIRMED / legacy FAILED）核查：覆盖普通及人工发送台账。
      const addressLower = source.to.trim().toLowerCase();
      let after: string | undefined;
      for (;;) {
        const unresolved = await tx.outreachSend.findMany({
          where: {
            workspaceId: ws,
            ...(after ? { id: { gt: after } } : {}),
            OR: [{ deliveryState: 'UNCONFIRMED' }, { status: 'FAILED', deliveryState: null }],
          },
          select: { id: true, recipientEmail: true },
          orderBy: { id: 'asc' },
          take: 128,
        });
        if (unresolved.some((row) => {
          const email = this.crypto
            ? this.crypto.decryptField(ws, row.recipientEmail, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL)
            : row.recipientEmail;
          return email.trim().toLowerCase() === addressLower;
        })) {
          return { status: 'DEFERRED', code: HANDOFF_UNCONFIRMED };
        }
        if (unresolved.length < 128) break;
        after = unresolved[unresolved.length - 1]!.id;
      }

      // 配额与发送窗口复查：传递通配邮箱状态与上限，禁止复用 manualSingle 豁免。
      const reservedAt = new Date();
      const plainDraftForCap: OutreachDraft = { ...draft, recipientEmail: addressLower };
      const capVerdict = await this.checkCapacity(
        tenant,
        grant,
        plainDraftForCap,
        {
          footerLines: localDecision.footerLines,
          emailState: extCompliance.emailState,
          catchAllPolicy: extCompliance.catchAllPolicy,
        },
        source.from.trim().toLowerCase(),
        source.mailboxId,
        reservedAt,
        false,
        false,
      );
      if (capVerdict.action === 'DEFER') {
        if (capVerdict.code === 'OUTREACH_MAILBOX_CHANGED') {
          return { status: 'DEFERRED', code: capVerdict.code, nextAttemptAt: capVerdict.nextAttemptAt };
        }
        return { status: 'BLOCKED', code: this.mapManualComplianceReason(capVerdict.code) };
      }

      signal?.throwIfAborted();
      const authorizationUse = await this.authorization.consumeForDraft(tenant, grant, draft.id, {
        expectedPurpose: 'MANUAL_REPLY',
        ignoreExpiry: false,
      });
      const unsubscribe = await this.unsubscribe.issue(tenant, source.contactRef, addressLower, false);
      const unsubscribeUrl = this.unsubscribeUrl(unsubscribe.token);
      const footer = [
        '---',
        ...localDecision.footerLines,
        `Désinscription / Abmelden / Unsubscribe: ${unsubscribeUrl}`,
      ].join('\r\n');
      const message: OutreachMailMessage = {
        to: addressLower,
        subject: state.draft.subject,
        body: `${state.draft.body}\r\n\r\n${footer}`,
        messageId: bareMessageId,
        headers: {
          'In-Reply-To': env.inReplyTo,
          References: env.references.join(' '),
          'List-Unsubscribe': `<${unsubscribeUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      };

      const row = await tx.outreachSend.create({
        data: {
          id: env.sendId,
          workspaceId: ws,
          batchId: batch.id,
          draftId: draft.id,
          attempt: 1,
          approvalId: approval.id,
          authorizationId: grant.authorizationId,
          authorizationUse,
          unsubscribeTokenId: unsubscribe.tokenId,
          mailboxAddress: source.from.trim().toLowerCase(),
          recipientEmail: this.encryptSendEmail(ws, addressLower),
          messageId: bareMessageId,
          subjectHash: hashDraftField(state.draft.subject),
          bodyHash: hashDraftField(state.draft.body),
          status: 'FAILED',
          deliveryState: 'UNCONFIRMED',
          error: HANDOFF_UNCONFIRMED,
          createdAt: reservedAt,
        },
      });
      if (extCompliance.emailState === 'CATCH_ALL_RISKY') {
        await tx.outreachBatchEvent.create({
          data: {
            workspaceId: ws,
            batchId: batch.id,
            type: 'CATCH_ALL_SEND_RECORDED',
            createdAt: reservedAt,
            actor: tenant.userId,
            detail: {
              manualReply: true,
              draftId: draft.id,
              contactRef: draft.contactRef,
              countryCode: normalizeCountry(draft.countryCode),
              jurisdictionPolicy: outreachJurisdictionPolicy(draft.countryCode, {
                companyName: draft.companyName,
              }),
              stage: 'RESERVED',
              sendId: row.id,
              mailboxAddress: source.from.trim().toLowerCase(),
              emailState: extCompliance.emailState,
              recipientDomain: addressLower.split('@')[1]?.trim().toLowerCase(),
            } as Prisma.InputJsonValue,
          },
        });
      }
      if (!this.followupMail) throw new Error('FOLLOWUP_MAIL_LINKS_UNAVAILABLE');
      await this.followupMail.bindFormalManualReply(tx, state.source, env);
      // 准发提交后立刻将作业置为不可自动重排的 FAILED（待核对），崩溃绝不重发。
      await tx.outreachSendJob.update({
        where: { id: curJob.id },
        data: { state: 'FAILED', claimToken: null, lastError: HANDOFF_UNCONFIRMED },
      });
      await tx.outreachBatchEvent.create({
        data: {
          workspaceId: ws,
          batchId: batch.id,
          type: 'SEND_PERMITTED',
          actor: tenant.userId,
          detail: {
            manualReply: true,
            draftId: draft.id,
            sendId: row.id,
            approvalId: approval.id,
            authorizationId: grant.authorizationId,
            authorizationUse,
            attempt: 1,
            jobId: curJob.id,
          } as Prisma.InputJsonValue,
        },
      });

      // 同步更新加密快照与动作回执为 reserved / UNCONFIRMED
      const nextState: ManualReplyState = {
        ...state,
        status: 'UNCONFIRMED',
        reasonCode: 'HANDOFF_UNCONFIRMED',
        attempt: { ...state.attempt!, phase: 'reserved', claimToken: claim.claimToken },
      };
      await this.manualReplyStore.save(tx, ws, nextState, true);
      const oldReceipt = await this.manualReplyStore.receipt(tx, ws, replyId, state.attempt!.requestId);
      if (oldReceipt) {
        oldReceipt.view = {
          ...oldReceipt.view,
          status: 'UNCONFIRMED',
          reasonCode: 'HANDOFF_UNCONFIRMED',
        };
        await this.manualReplyStore.record(
          tx,
          { workspaceId: ws, userId: state.attempt!.owner!, role: 'admin' },
          replyId,
          state.attempt!.requestId,
          'send',
          oldReceipt,
          true,
        );
      }
      return {
        status: 'PERMITTED',
        dispatch: { status: 'PERMITTED', sendId: row.id, authorizationUse, jobId: curJob.id, reservedAt, message },
        message,
        bareMessageId,
        reservedAt,
      };
    }, { requireTopLevel: true });
  }

  /**
   * 准发前按认领令牌或本次认领已提交的明确拒绝终结作业，不写 outreach_send、不消耗授权，
   * 更新加密回复状态为 NOT_SENT 并记录 lastNotSentSendId 供明确重试核对。
   */
  private async settleManualReplyPreReserve(
    workspaceId: string,
    batch: { id: string; manualReplyId: string | null; manualRequestId: string | null; manualSendId: string | null; authorizationId: string | null },
    draft: OutreachDraft,
    claim: ClaimedSendJob,
    reasonCode: string,
  ): Promise<void> {
    await this.prisma.withWorkspace(workspaceId, async (tx) => {
      await lockOutreachBatch(tx, workspaceId, batch.id);
      await lockOutreachReplyStop(tx, workspaceId);
      const hasSend = await tx.outreachSend.findFirst({
        where: { workspaceId, batchId: batch.id },
        select: { id: true },
      });
      if (hasSend) return;
      const updatedJob = await tx.outreachSendJob.updateMany({
        where: {
          workspaceId,
          id: claim.id,
          batchId: batch.id,
          purpose: 'MANUAL_REPLY',
          draftId: draft.id,
          ...(claim.denied
            ? { state: 'FAILED', claimToken: null, attempts: claim.attempts, lastError: claim.denied }
            : { state: 'CLAIMED', claimToken: claim.claimToken }),
        },
        data: { state: 'CANCELLED', claimToken: null, claimedAt: null, lastError: reasonCode.slice(0, 1000) },
      });
      if (updatedJob.count !== 1) return;
      await tx.outreachDraft.updateMany({
        where: { workspaceId, id: draft.id, batchId: batch.id, purpose: 'MANUAL_REPLY' },
        data: { status: 'FAILED', rejectionReason: reasonCode.slice(0, 500) },
      });
      await tx.outreachBatch.updateMany({
        where: { workspaceId, id: batch.id, purpose: 'MANUAL_REPLY', status: 'QUEUED' },
        data: { status: reasonCode === 'APPROVAL_EXPIRED' ? 'EXPIRED' : 'COMPLETED' },
      });
      if (batch.authorizationId) {
        await tx.campaignExecutionAuthorization.updateMany({
          where: { workspaceId, id: batch.authorizationId, purpose: 'MANUAL_REPLY', state: 'ISSUED', uses: 0 },
          data: {
            state: reasonCode === 'APPROVAL_EXPIRED' ? 'EXPIRED' : 'REVOKED',
            ...(reasonCode === 'APPROVAL_EXPIRED' ? {} : { revokedAt: new Date(), revokeReason: reasonCode.slice(0, 200) }),
          },
        });
      }
      if (reasonCode === 'APPROVAL_EXPIRED') {
        await tx.outreachBatchApproval.updateMany({
          where: { workspaceId, batchId: batch.id, purpose: 'MANUAL_REPLY', state: 'APPROVED' },
          data: { state: 'EXPIRED', decisionReason: 'expired' },
        });
      }
      if (batch.manualReplyId && this.manualReplyStore && this.crypto) {
        const replyRow = await tx.outreachManualReply.findUnique({
          where: { workspaceId_replyId: { workspaceId, replyId: batch.manualReplyId } },
        });
        if (replyRow) {
          const s = JSON.parse(
            this.crypto.decryptSecret(workspaceId, replyRow.snapshot, 'manual/v1/' + batch.manualReplyId),
          ) as ManualReplyState;
          if (s.attempt && s.attempt.envelope.sendId === batch.manualSendId && s.status === 'UNCONFIRMED') {
            s.status = 'NOT_SENT';
            s.attempt.phase = 'settled';
            s.lastNotSentSendId = batch.manualSendId ?? s.attempt.envelope.sendId;
            s.approvalId = null;
            s.batchId = null;
            s.draftId = null;
            s.expires = 0;
            s.reasonCode = reasonCode;
            await this.manualReplyStore.save(tx, workspaceId, s, true);
            if (batch.manualRequestId && s.attempt.owner) {
              const old = await this.manualReplyStore.receipt(tx, workspaceId, batch.manualReplyId, batch.manualRequestId);
              if (old) {
                old.view = {
                  ...old.view,
                  status: 'NOT_SENT',
                  reasonCode,
                  approvalId: null,
                  sendId: s.lastNotSentSendId,
                };
                await this.manualReplyStore.record(
                  tx,
                  { workspaceId, userId: s.attempt.owner, role: 'admin' },
                  batch.manualReplyId,
                  batch.manualRequestId,
                  'send',
                  old,
                  true,
                );
              }
            }
          }
        }
      }
    }, { requireTopLevel: true });
  }

  /**
   * 单向收敛结算：在单事务中完成 outreach_send / outreach_draft / outreach_batch / outreach_send_job /
   * 邮箱计数器 / 硬退本地保护与回写 / followup_outcome / 加密 OutreachManualReply 及动作回执。
   * 迟到结果绝不覆盖确定终态；即使原件在传输途中被擦除，账目与计数仍正常落库。
   */
  private async finishManualReplyDispatch(
    tenant: OutreachTenant,
    batch: { id: string; manualReplyId: string | null; manualRequestId: string | null; manualSendId: string | null },
    draft: OutreachDraft,
    dispatch: Pick<Extract<DispatchDecision, { status: 'PERMITTED' }>, 'status' | 'sendId' | 'jobId'>,
    state: ManualReplyState,
    receipt: Prisma.OutreachSendUpdateInput & { status: 'SENT' | 'FAILED'; deliveryState: 'ACCEPTED' | 'NOT_SENT' | 'UNCONFIRMED' },
    manualReasonCode: string | null,
    hardReject?: { code: string },
    reconciliationFingerprint?: string,
  ): Promise<NonNullable<OutreachSend['deliveryState']>> {
    const ws = tenant.workspaceId;
    return this.prisma.withWorkspace(ws, async (tx) => {
      const protection = hardReject
        ? await prepareLocalSuppressionWrite(tx, ws, this.crypto ?? noLocalSuppressionKeys)
        : null;
      if (!protection) {
        await lockFollowupProjection(tx, ws);
        await lockFollowupClass(tx, ws, 'shared');
      }
      await lockOutreachBatch(tx, ws, batch.id);
      await lockOutreachReplyStop(tx, ws);
      await lockOutreachContact(tx, ws, draft.contactRef);

      const current = await tx.outreachSend.findFirst({
        where: { id: dispatch.sendId, workspaceId: ws, batchId: batch.id, draftId: draft.id },
      });
      if (!current) conflict('OUTREACH_RECEIPT_MISMATCH', '人工回复发送记录不存在');
      // Another result or receipt may have arrived while we waited for the
      // batch lock. Recheck the original proof before making any changes.
      if (reconciliationFingerprint !== undefined) {
        const latest = handoffEvidence(current, await manualHandoffEvents(tx, current));
        if (latest.receipt?.fingerprint !== reconciliationFingerprint || latest.proof !== receipt.deliveryState) {
          return 'UNCONFIRMED';
        }
      }
      if (current.deliveryState !== 'UNCONFIRMED') {
        return current.deliveryState === receipt.deliveryState ? current.deliveryState : 'UNCONFIRMED';
      }

      const accepted = receipt.deliveryState === 'ACCEPTED';
      const notSent = receipt.deliveryState === 'NOT_SENT';
      const saved = await tx.outreachSend.update({
        where: { id: dispatch.sendId, workspaceId: ws, deliveryState: 'UNCONFIRMED' },
        data: accepted ? { ...receipt, error: null, bounceType: null, smtpResponse: null } : receipt,
      });

      if (notSent) {
        // 确认未发出：删除未擦除的出站占位归档，保留已擦除墓碑。
        await tx.followupMessage.deleteMany({
          where: {
            workspaceId: ws,
            sendId: dispatch.sendId,
            direction: 'outbound',
            erasedAt: null,
            erasureHoldAt: null,
          },
        });
      }

      if (protection && hardReject && saved.deliveryState === 'NOT_SENT' && saved.bounceType === 'HARD') {
        const address = this.crypto
          ? this.crypto.decryptField(ws, saved.recipientEmail, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL)
          : saved.recipientEmail;
        if (!hardReject.code || isPermanentBounceCode(hardReject.code)) {
          await protection.record({
            purpose: 'OUTREACH',
            signal: 'hard_bounce',
            sourceType: 'smtp_send',
            sourceEventId: saved.id,
            targetOrdinal: 0,
            effectiveFrom: new Date(),
            address,
            syncState: draft.contactPointId ? 'PENDING' : 'LOCAL_ONLY',
          });
          await tx.outreachConsent.create({
            data: {
              workspaceId: ws,
              contactRef: draft.contactRef,
              channel: 'email_bounce',
              status: 'OPT_OUT',
              source: 'smtp:hard_bounce',
              lawfulBasis: 'undeliverable',
              evidence: {
                sendId: saved.id,
                bounceAddressKey: reviewAddressKey(this.crypto, ws, address.trim().toLowerCase()),
                ...(hardReject.code ? { smtpCode: hardReject.code } : {}),
              },
            },
          });
        }
        if (draft.contactPointId) {
          await this.writeback.enqueueTx(tx, ws, {
            contactPointId: draft.contactPointId,
            origin: { kind: 'send', id: saved.id },
            event: 'hard_bounce',
            messageId: 'saas-smtp-' + saved.id,
            smtpCode: hardReject.code,
            receivedAt: saved.createdAt,
          });
        }
      }

      if (dispatch.jobId) {
        await tx.outreachSendJob.updateMany({
          where: {
            id: dispatch.jobId,
            workspaceId: ws,
            batchId: batch.id,
            draftId: draft.id,
            purpose: 'MANUAL_REPLY',
            state: { not: 'CANCELLED' },
          },
          data: {
            state: accepted ? 'DONE' : 'FAILED',
            claimToken: null,
            lastError: accepted ? null : (manualReasonCode ?? (notSent ? 'NOT_SENT' : HANDOFF_UNCONFIRMED)).slice(0, 1000),
          },
        });
      }
      await tx.outreachDraft.updateMany({
        where: { id: draft.id, workspaceId: ws, batchId: batch.id, purpose: 'MANUAL_REPLY' },
        data: { status: accepted ? 'SENT' : 'FAILED' },
      });
      if (accepted || notSent) {
        await tx.outreachBatch.updateMany({
          where: { id: batch.id, workspaceId: ws, purpose: 'MANUAL_REPLY' },
          data: { status: accepted ? 'SENT' : 'COMPLETED' },
        });
      }

      if (accepted && saved.sentAt && saved.smtpStatusCode === 250) {
        const mailbox = await tx.outreachMailbox.findUnique({
          where: { workspaceId_address: { workspaceId: ws, address: saved.mailboxAddress } },
          select: { id: true, workspaceId: true, domainId: true, lastSendAt: true },
        });
        if (mailbox) {
          await this.mailboxes.recordSend(mailbox, draft.recipientEmail, saved.createdAt);
          if (mailbox.lastSendAt && mailbox.lastSendAt > saved.createdAt) {
            await tx.outreachMailbox.update({
              where: { id: mailbox.id, workspaceId: ws },
              data: { lastSendAt: mailbox.lastSendAt },
            });
          }
        }
        const message = await tx.followupMessage.findUnique({
          where: { workspaceId_sendId: { workspaceId: ws, sendId: saved.id } },
          include: { thread: { include: { touch: outcomeTouch } } },
        });
        const link = linkOutcomeTouch(message?.thread?.touch, message?.threadId ?? undefined);
        await appendFollowupOutcome(tx, {
          workspaceId: ws,
          origin: { kind: 'send', id: saved.id, revision: 2 },
          stamp: { kind: 'send', id: saved.id, revision: 2 },
          eventType: 'smtp_accepted',
          producerCode: 'outreach_sender',
          actorKind: tenant.senderActor ? 'service' : 'user',
          actorRef: tenant.userId,
          observed: 'system_observed',
          occurredAt: saved.sentAt,
          link: { ...link, subjectRef: link.subjectRef ?? draft.contactRef, contactPointId: link.contactPointId ?? draft.contactPointId },
          evidence: { kind: 'send_attempt', id: saved.id },
        });
        await tx.auditLog.create({
          data: {
            workspaceId: ws,
            realm: tenant.senderActor ? 'service' : 'tenant',
            actorId: tenant.userId,
            action: 'outreach.smtp.accepted',
            target: saved.id,
            detail: { reason: 'smtp_receipt', smtpStatusCode: 250, manualReply: true },
          },
        });
      }

      // 同步收敛加密 OutreachManualReply 及动作回执（若原件尚未被擦除）
      if (batch.manualReplyId && this.manualReplyStore && this.crypto) {
        const replyRow = await tx.outreachManualReply.findUnique({
          where: { workspaceId_replyId: { workspaceId: ws, replyId: batch.manualReplyId } },
        });
        if (replyRow) {
          const cur = JSON.parse(
            this.crypto.decryptSecret(ws, replyRow.snapshot, 'manual/v1/' + batch.manualReplyId),
          ) as ManualReplyState;
          if (cur.attempt && cur.attempt.envelope.sendId === dispatch.sendId && cur.status === 'UNCONFIRMED') {
            cur.status = receipt.deliveryState;
            cur.attempt.phase = 'settled';
            cur.reasonCode = accepted ? null : (manualReasonCode ?? (notSent ? 'NOT_SENT' : 'HANDOFF_UNCONFIRMED'));
            if (notSent) {
              cur.lastNotSentSendId = dispatch.sendId;
              cur.approvalId = null;
              cur.batchId = null;
              cur.draftId = null;
              cur.expires = 0;
            }
            await this.manualReplyStore.save(tx, ws, cur, true);
            if (batch.manualRequestId && state.attempt?.owner) {
              const old = await this.manualReplyStore.receipt(tx, ws, batch.manualReplyId, batch.manualRequestId);
              if (old) {
                old.view = {
                  ...old.view,
                  status: cur.status,
                  reasonCode: cur.reasonCode,
                  approvalId: cur.approvalId,
                  sendId: dispatch.sendId,
                };
                await this.manualReplyStore.record(
                  tx,
                  { workspaceId: ws, userId: state.attempt.owner, role: 'admin' },
                  batch.manualReplyId,
                  batch.manualRequestId,
                  'send',
                  old,
                  true,
                );
              }
            }
          }
        }
      }
      return receipt.deliveryState;
    }, { requireTopLevel: true });
  }

  /**
   * 独立协议回执对账：若 250 回执已落库（SMTP_HANDOFF_RECEIPT）但后续业务写回崩溃，
   * 通过原发送标识与指纹校验完成一次性收敛，绝不重发邮件。
   */
  async reconcileManualReplyReceipt(
    tenant: OutreachTenant,
    batchId: string,
  ): Promise<'ACCEPTED' | 'NOT_SENT' | 'UNCONFIRMED' | null> {
    const ws = tenant.workspaceId;
    const loaded = await this.prisma.withWorkspace(ws, async (tx) => {
      const batch = await tx.outreachBatch.findFirst({
        where: { workspaceId: ws, id: batchId, purpose: 'MANUAL_REPLY' },
        include: { drafts: { where: { purpose: 'MANUAL_REPLY' } }, sends: true },
      });
      if (!batch || batch.sends.length !== 1 || !batch.drafts[0]) return null;
      const send = batch.sends[0]!;
      if (!send.deliveryState) return { done: null };
      const events = await manualHandoffEvents(tx, send);
      if (send.deliveryState !== 'UNCONFIRMED') return { done: settledManualReply(send, events) };
      const evidence = handoffEvidence(send, events);
      if (!evidence.known || !evidence.proof || !evidence.receipt) return { done: 'UNCONFIRMED' as const };
      const replyRow = batch.manualReplyId
        ? await tx.outreachManualReply.findUnique({
            where: { workspaceId_replyId: { workspaceId: ws, replyId: batch.manualReplyId } },
          })
        : null;
      return { batch, draft: batch.drafts[0]!, send, evidence, replyRow };
    });
    if (!loaded) return null;
    if ('done' in loaded) return loaded.done ?? null;
    const { batch, draft, send, evidence, replyRow } = loaded;
    if (!evidence.proof || !evidence.receipt) return 'UNCONFIRMED';
    const proof = evidence.proof;
    const receiptProof = evidence.receipt;
    const recipient = this.decryptDraftEmail(ws, draft.recipientEmail);
    const plainDraft: OutreachDraft = { ...draft, recipientEmail: recipient };
    const state = replyRow && this.crypto
      ? (JSON.parse(this.crypto.decryptSecret(ws, replyRow.snapshot, 'manual/v1/' + batch.manualReplyId!)) as ManualReplyState)
      : ({
          id: batch.id,
          source: {
            replyId: batch.manualReplyId ?? '',
            messageId: '',
            threadId: '',
            mailboxId: batch.mailboxId ?? '',
            sendId: send.id,
            draftId: draft.id,
            contactRef: draft.contactRef,
            contactPointId: draft.contactPointId,
            countryCode: draft.countryCode,
            from: send.mailboxAddress,
            to: recipient,
            subject: '',
            parentMessageId: '',
            references: [],
          },
          sourceDigest: '',
          draft: { version: batch.manualVersion ?? 1, subject: '', body: '' },
          status: 'UNCONFIRMED',
          approvalId: batch.manualApprovalId,
          expires: 0,
          digest: batch.contentHash,
          reasonCode: 'HANDOFF_UNCONFIRMED',
        } satisfies ManualReplyState);
    const accepted = proof === 'ACCEPTED';
    return this.finishManualReplyDispatch(
      tenant,
      batch,
      plainDraft,
      { status: 'PERMITTED', sendId: send.id, jobId: evidence.jobId },
      state,
      {
        status: accepted ? 'SENT' : 'FAILED',
        deliveryState: proof,
        messageId: send.messageId ?? undefined,
        smtpStatusCode: receiptProof.statusCode,
        ...(accepted ? { sentAt: new Date(receiptProof.observedAt) } : { bounceType: 'SOFT', error: 'NOT_SENT' }),
      },
      accepted ? null : 'NOT_SENT',
      undefined,
      receiptProof.fingerprint,
    );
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
      this.prisma.withWorkspace(tenant.workspaceId, async tx => {
        const held = await heldReviewDrafts(tx, tenant.workspaceId, drafts, this.crypto);
        for (const draft of drafts) {
          if (await localEmailSuppression(tx, tenant.workspaceId, this.crypto, draft.recipientEmail,
            { contactRef: draft.contactRef, consentId: latest.get(draft.contactRef)?.id ?? null }) !== 'NO_LOCAL_MATCH') {
            held.add(draft.id);
          }
        }
        return held;
      }),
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
          const reviewOnly = hit.length === 1 && hit[0] === DNC_RECIPIENT_REVIEW;
          entry.skip = {
            ...(reviewOnly
              ? { code: RECIPIENT_REVIEW_HOLD, message: '收件人历史限制待核，暂不发送' }
              : hit.includes(DNC_CONTACT_CHANGED)
                ? { code: 'OUTREACH_CONTACT_POINT_CHANGED', message: '无法确认收件邮箱的联系人归属' }
                : { code: `OUTREACH_DNC_BLOCKED: ${hit.join(',')}`, message: '收件邮箱在禁联名单或全局抑制中' }),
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
      // Apply the reader's scope to the batch being exported. A separate
      // eligibility query could see an earlier version of the batch.
      const scope = await mailboxReadScope(tx, tenant, this.config);
      const assembled = await this.assembleAuditPackageTx(tx, tenant, batchId, scope?.ids);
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
    readableMailboxIds?: string[],
  ) {
    const batch = await tx.outreachBatch.findFirst({
      where: {
        workspaceId: tenant.workspaceId, id: batchId, ...visibleBatch(tenant),
        // Legacy batches without a surviving sender still carry company
        // approval evidence. Only export an identity for a readable mailbox.
        ...(readableMailboxIds && { AND: [{ OR: [
          { mailboxId: { in: readableMailboxIds } }, { mailboxId: null },
        ] }] }),
      },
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
    const owned = mailboxOwnershipEnabled(this.config);
    const senderAddressFromConfig = owned ? undefined : this.config.OUTREACH_SMTP_FROM_ADDRESS?.toLowerCase();
    const mailboxAsset = preferredMailboxId
      ? await tx.outreachMailbox.findFirst({
          where: { workspaceId: tenant.workspaceId, id: preferredMailboxId },
        })
      : owned ? null : senderAddressFromConfig
        ? await tx.outreachMailbox.findFirst({
            where: { workspaceId: tenant.workspaceId, address: senderAddressFromConfig },
          })
        : await tx.outreachMailbox.findFirst({
            where: { workspaceId: tenant.workspaceId, state: 'ACTIVE' },
            orderBy: { createdAt: 'asc' },
          });
    const senderAddress = mailboxAsset?.address.toLowerCase() ?? senderAddressFromConfig;
    const senderDomain = senderAddress?.split('@')[1];
    const [domainRow, breakers] = await Promise.all([
      senderDomain
        ? tx.outreachDomain.findFirst({
            where: { workspaceId: tenant.workspaceId, domain: senderDomain },
          })
        : Promise.resolve(null),
      tx.outreachBreaker.findMany({
        where: { workspaceId: tenant.workspaceId, ...(owned && { OR: [
          { scope: 'workspace' },
          ...(senderDomain ? [{ scope: 'domain', scopeRef: senderDomain }] : []),
          ...(senderAddress ? [{ scope: 'mailbox', scopeRef: senderAddress }] : []),
        ] }) },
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
      jurisdictionPolicyVersion: OUTREACH_JURISDICTION_VERSION,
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
              messageId: !readableMailboxIds ||
                (senderAddress && send.mailboxAddress?.toLowerCase() === senderAddress)
                ? send.messageId : null,
              error: readableMailboxIds && send.error && !/^[A-Z][A-Z0-9_]{1,80}$/.test(send.error)
                ? 'OUTREACH_SEND_FAILED' : send.error,
              sentAt: send.sentAt?.toISOString() ?? null,
              createdAt: send.createdAt.toISOString(),
            })),
        };
      }),
      events: visibleDraftEvents(batch.events, batch.drafts, batch.name).map((event) => ({
        type: event.type,
        actor: event.actor,
        detail: readableMailboxIds
          ? visibleSenderEvent(event, preferredMailboxId, senderAddress ?? null).detail
          : event.detail,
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
