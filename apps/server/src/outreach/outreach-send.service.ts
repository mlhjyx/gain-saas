import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma, type OutreachBatchApproval, type OutreachDraft, type OutreachSend } from '@prisma/client';
import { OutreachAuthorizationIssuer } from '../campaign/outreach-authorization.issuer.js';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { appendFollowupOutcome, linkOutcomeTouch, outcomeTouch } from '../followup/followup-outcome.service.js';
import { FollowupDraftEvidenceService } from '../followup/draft-evidence.service.js';
import { FollowupMailLinksService } from '../followup/mail-links.service.js';
import type { FollowupServiceActor } from '../followup/service-principals.service.js';
import { isOutreachServiceActor, requireOutreachUser } from './outreach-actor.js';
import { AuditService } from '../shared/audit.service.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { lockFollowupClass } from '../shared/followup-classification.js';
import { hashDraftField, hashJson, hashOutreachDrafts } from './outreach-content.js';
import {
  OUTREACH_DNC_CHECKER,
  type OutreachTenant,
} from './outreach-consent.service.js';
import {
  GLOBAL_SUPPRESSION_CHANGED, GLOBAL_SUPPRESSION_GATE_UNAVAILABLE, GLOBAL_SUPPRESSION_PENDING, readGlobalSuppressionGate,
} from './outreach-global-suppression.service.js';
import type { OutreachDncChecker } from './outreach-dnc.checker.js';
import {
  OUTREACH_ELIGIBILITY_CHECKER,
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
import { OutreachHealthService } from './outreach-health.service.js';
import { OutreachMailboxService } from './outreach-mailbox.service.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';
import { sendJobKey, type ClaimedSendJob } from './outreach-send-jobs.service.js';
import { OutreachSendGate } from './outreach-send.gate.js';
import { OutreachSendControls } from './outreach-send-controls.js';
import {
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

interface SendBatchOptions {
  claims?: readonly ClaimedSendJob[];
  signal?: AbortSignal;
  issueOnSend?: boolean;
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
  }>;
}

interface DraftPreflight {
  skip?: {
    code: string;
    message: string;
    countryCode: string;
    jurisdictionPolicy: string;
  };
  /** 该法域要求的页脚行（US 物理地址 / FR 来源告知），发送时拼装。 */
  footerLines: string[];
  /** 引擎联系点核验四态（开启 OUTREACH_ENGINE_ELIGIBILITY_ENABLED 时填充，用于 catch-all 送达控量）。 */
  emailState?: EngineEligibilityState;
  /** 引擎返回的 catch-all 送达策略上限（可选，只收紧不放宽 SaaS env）。 */
  catchAllPolicy?: EngineEligibilityCatchAllPolicy | null;
}

interface PreflightDraft {
  id: string;
  contactRef: string;
  recipientEmail: string;
  countryCode: string | null;
  companyName: string | null;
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
  enterpriseApprovalRequired: boolean;
  quickConfirmAllowed: boolean;
  sendEnabled: boolean;
  shadowMode: boolean;
  mailbox: {
    ready: boolean;
    source: 'byo' | 'env' | 'none';
    address: string | null;
    authMode: string | null;
    error?: string;
  };
  health: {
    ok: boolean;
    error?: string;
  };
  drafts: Array<{
    draftId: string;
    contactRef: string;
    countryCode: string | null;
    jurisdictionPolicy: string;
    allowed: boolean;
    skipCode?: string;
    skipMessage?: string;
    footerLinesCount: number;
  }>;
}

const BATCH_SEND_LOCK_TTL_MS = 10 * 60_000;
const HANDOFF_UNCONFIRMED = 'OUTREACH_HANDOFF_UNCONFIRMED';
const REAPPROVAL_REQUIRED = 'OUTREACH_REAPPROVAL_REQUIRED';

type BatchSendLock = { token: string; mode: 'db' | 'memory' };

interface DraftDispatch {
  draft: OutreachDraft;
  previous?: OutreachSend;
  approval: OutreachBatchApproval;
  claim?: ClaimedSendJob;
}

type DispatchDecision =
  | { status: 'SKIPPED' | 'DEFERRED'; code: string }
  | { status: 'PERMITTED'; sendId: string; jobId?: string };

function needsHandoffReview(send: OutreachSend): boolean {
  return send.deliveryState === 'UNCONFIRMED' || (send.status === 'FAILED' && !send.deliveryState);
}

@Injectable()
export class OutreachSendService {
  /** 仅在无 $queryRaw 的单测替身 Prisma 下退回进程内锁；真实 Postgres 一律走数据库行级租约锁。 */
  private readonly fallbackInFlight = new Set<string>();

  constructor(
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
  ) {}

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
    options: { mailboxId?: string } = {},
  ): Promise<OutreachBatchPreflightSummary> {
    if (!UUID_RE.test(batchId)) notFound();
    const batch = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachBatch.findFirst({
        where: { workspaceId: tenant.workspaceId, id: batchId },
        include: {
          drafts: { where: { status: { not: 'REJECTED' } }, orderBy: { createdAt: 'asc' } },
        },
      }),
    );
    if (!batch) notFound();

    const decryptedDrafts = batch.drafts.map((draft) => ({
      ...draft,
      recipientEmail: this.decryptDraftEmail(tenant.workspaceId, draft.recipientEmail),
    }));

    const now = new Date();
    const preferredMailboxId =
      options.mailboxId?.trim() || (batch as { mailboxId?: string | null }).mailboxId || null;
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
      await this.controls.assertHealthy(tenant, now);
      await this.health.assertBatchAllowed(tenant, {
        mailboxAddress: healthAddress,
        domain: healthAddress?.split('@')[1],
      });
    } catch (err) {
      healthOk = false;
      healthError = errorMessageOf(err, '发信健康度熔断中');
    }

    const holdout =
      batch.campaignId !== null
        ? await this.experiments
            .holdoutContacts(
              tenant,
              batch.campaignId,
              decryptedDrafts.map((draft) => draft.contactRef),
            )
            .catch(() => new Set<string>())
        : new Set<string>();

    const preflightMap = await this.preflightDrafts(tenant, decryptedDrafts, holdout);
    const draftVerdicts = decryptedDrafts.map((draft) => {
      const plan = preflightMap.get(draft.id) ?? { footerLines: [] };
      const policy = outreachJurisdictionPolicy(draft.countryCode, {
        companyName: draft.companyName,
      });
      return {
        draftId: draft.id,
        contactRef: draft.contactRef,
        countryCode: draft.countryCode,
        jurisdictionPolicy: plan.skip?.jurisdictionPolicy ?? policy,
        allowed: !plan.skip,
        ...(plan.skip
          ? { skipCode: plan.skip.code, skipMessage: plan.skip.message }
          : {}),
        footerLinesCount: plan.footerLines.length,
      };
    });
    const readyCount = draftVerdicts.filter((d) => d.allowed).length;
    const skippedCount = draftVerdicts.length - readyCount;
    const enterpriseApprovalRequired = Boolean(this.config.OUTREACH_ENTERPRISE_APPROVAL_REQUIRED);

    return {
      batchId: batch.id,
      status: batch.status,
      totalDrafts: draftVerdicts.length,
      readyCount,
      skippedCount,
      enterpriseApprovalRequired,
      quickConfirmAllowed:
        !enterpriseApprovalRequired && batch.status === 'DRAFT' && readyCount > 0 && healthOk,
      sendEnabled: this.gate.enabled(),
      shadowMode: this.isShadowMode(),
      mailbox: mailboxInfo,
      health: { ok: healthOk, ...(healthError ? { error: healthError } : {}) },
      drafts: draftVerdicts,
    };
  }

  sendBatch(
    tenant: OutreachTenant | FollowupServiceActor<'outreach_send'>,
    batchId: string,
    claims?: readonly ClaimedSendJob[],
    signal?: AbortSignal,
  ): Promise<OutreachSendSummary> {
    return this.runSendBatch(tenant, batchId, { claims, signal });
  }

  sendManually(tenant: OutreachTenant, batchId: string): Promise<OutreachSendSummary> {
    return this.runSendBatch(tenant, batchId, { issueOnSend: true });
  }

  private async runSendBatch(
    tenant: OutreachTenant | FollowupServiceActor<'outreach_send'>,
    batchId: string,
    options: SendBatchOptions,
  ): Promise<OutreachSendSummary> {
    if (isOutreachServiceActor(tenant)) {
      // The current engine DNC read needs compliance:manage. A service job has no user scopes.
      throw new ServiceUnavailableException({ error: {
        code: 'OUTREACH_DNC_SERVICE_AUTH_REQUIRED', message: '后台发送等待专用禁联检查权限',
      } });
    }
    requireOutreachUser(tenant);
    if (!UUID_RE.test(batchId)) notFound();
    options.signal?.throwIfAborted();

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
    { claims, signal, issueOnSend }: SendBatchOptions,
  ): Promise<OutreachSendSummary> {
    signal?.throwIfAborted();
    const batch = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachBatch.findFirst({
        where: { workspaceId: tenant.workspaceId, id: batchId },
        include: {
          drafts: { where: { status: { not: 'REJECTED' } }, orderBy: { createdAt: 'asc' } },
          approvals: {
            where: { state: 'APPROVED' },
            orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }],
          },
          sends: true,
        },
      }),
    );
    if (!batch) notFound();
    const decryptedDrafts = batch.drafts.map((draft) => ({
      ...draft,
      recipientEmail: this.decryptDraftEmail(tenant.workspaceId, draft.recipientEmail),
    }));

    try {
      this.gate.assertEnabled();
    } catch (error) {
      await this.rejectBatch(
        tenant,
        batchId,
        'OUTREACH_SEND_DISABLED',
        error instanceof Error ? error.message : '发送通道未开启',
        'conflict',
      );
    }

    if (batch.status === 'SENT') {
      await this.rejectBatch(tenant, batchId, 'OUTREACH_BATCH_ALREADY_SENT', '该批次已发送，不能重复发送');
    }
    if (batch.status === 'COMPLETED') {
      await this.rejectBatch(
        tenant,
        batchId,
        'OUTREACH_BATCH_ALREADY_COMPLETED',
        '该批次已处理完毕，不能重复发送',
      );
    }
    if (batch.status !== 'QUEUED') {
      await this.rejectBatch(
        tenant,
        batchId,
        'OUTREACH_BATCH_NOT_QUEUED',
        '只有已批准进入待发队列的批次可以发送',
      );
    }
    if (decryptedDrafts.length === 0) {
      await this.rejectBatch(tenant, batchId, 'OUTREACH_BATCH_EMPTY', '批次内没有草稿');
    }

    if (batch.legacyHandoffUnconfirmed) {
      await this.rejectBatch(
        tenant, batchId, 'OUTREACH_LEGACY_HANDOFF_UNCONFIRMED', '旧授权用量缺少逐封台账，需核对后处理',
      );
    }
    const approval = batch.approvals.find((row) => !row.retryOfSendId);
    if (!approval || !batch.contentHash || approval.contentHash !== batch.contentHash) {
      await this.rejectBatch(
        tenant,
        batchId,
        'OUTREACH_APPROVAL_MISSING',
        '批次缺少与当前内容匹配的批准，拒绝发送',
      );
    }
    if (batch.approvals.every((row) => row.expiresAt.getTime() <= Date.now())) {
      await this.rejectBatch(
        tenant,
        batchId,
        'OUTREACH_APPROVAL_EXPIRED',
        '批准已过期，需重新提交审批后才能发送',
      );
    }
    if (hashOutreachDrafts(decryptedDrafts) !== batch.contentHash) {
      await this.rejectBatch(
        tenant,
        batchId,
        'OUTREACH_CONTENT_CHANGED',
        '批次内容与批准时不一致，拒绝发送',
      );
    }

    for (const draft of decryptedDrafts) {
      // 已按退订/DNC 跳过的草稿不再参与发送，也不再要求重新批准。
      if (draft.status === 'SKIPPED') continue;
      if (
        !SENDABLE_DRAFT_STATUSES.has(draft.status) ||
        !draft.approvedBy ||
        !draft.approvedAt ||
        draft.contentHash !== batch.contentHash
      ) {
        await this.rejectBatch(
          tenant,
          batchId,
          'OUTREACH_DRAFT_NOT_APPROVED',
          `草稿 ${draft.id} 未获批准或批准已失效，整批拒绝发送`,
        );
      }
    }

    const followupClass = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.followupWorkspaceClass.findUnique({ where: { workspaceId: tenant.workspaceId } }),
    );
    if (!followupClass || followupClass.dataClass === 'unclassified') {
      return this.rejectBatch(tenant, batchId, 'OUTREACH_WORKSPACE_UNCLASSIFIED', '工作空间分类待核实，暂停发送');
    }
    const sandbox = followupClass.dataClass !== 'live';
    // Bind the DNC checks to this workspace's pending suppression gate & revision,
    // including opt-outs queued and acknowledged while the checks are in flight.
    let suppressionGate: Awaited<ReturnType<typeof readGlobalSuppressionGate>> | null = null;
    if (!sandbox && this.config.CAMPAIGN_EXECUTION_SHADOW !== true) {
      suppressionGate = await this.prisma
        .withWorkspace(tenant.workspaceId, (tx) => readGlobalSuppressionGate(tx))
        .catch(() => null);
      if (!suppressionGate) {
        return this.rejectBatch(tenant, batchId, GLOBAL_SUPPRESSION_GATE_UNAVAILABLE, '暂时无法确认本空间禁联同步状态', 'unavailable');
      }
      if (suppressionGate.pending_count > 0n) {
        return this.rejectBatch(tenant, batchId, GLOBAL_SUPPRESSION_PENDING, '本空间退订或投诉待同步，暂停真实发信', 'unavailable');
      }
    }

    // 优先加载租户自有 BYO 加密凭据发信箱；未配置时兼容回退旧 env 出口。
    const preferredMailboxId = (batch as { mailboxId?: string | null }).mailboxId ?? null;
    const byoMailbox = !sandbox && this.mailboxes.findActiveByoMailbox
      ? await this.mailboxes.findActiveByoMailbox(tenant.workspaceId, preferredMailboxId).catch(() => null)
      : null;
    let smtpCredentials: OutreachSmtpCredentials | undefined;
    if (byoMailbox) {
      if (byoMailbox.state !== 'ACTIVE') {
        await this.rejectBatch(
          tenant,
          batchId,
          'OUTREACH_MAILBOX_PAUSED',
          `发件信箱 ${byoMailbox.address} 处于 ${byoMailbox.state}，整批停发`,
        );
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
          await this.rejectBatch(
            tenant,
            batchId,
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
      await this.rejectBatch(
        tenant,
        batchId,
        'OUTREACH_SMTP_NOT_CONFIGURED',
        error instanceof Error ? error.message : 'SMTP 出口未配置，拒绝发送',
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
      } else if (!activeApproval || activeApproval.expiresAt <= now) {
        results.push({ draftId: draft.id, status: 'FAILED', error: 'OUTREACH_APPROVAL_EXPIRED' });
      } else {
        ready.push({ draft, previous, approval: activeApproval, claim });
      }
    }
    const pending = ready.slice(0, this.config.OUTREACH_SEND_BATCH_LIMIT);
    const pendingDrafts = pending.map(({ draft }) => draft);

    // 管理员点发送时按需签发，随后走相同的批次与逐封授权校验。
    let grant!: OutreachAuthorizationGrant;
    try {
      const authorizationId = issueOnSend
        ? (await this.authorizationIssuer.issue(tenant, batchId, { forSend: true })).authorization.id
        : batch.authorizationId;
      grant = await this.authorization.authorizeBatch(
        tenant,
        { ...batch, authorizationId },
        decryptedDrafts,
        pendingDrafts.map((draft) => draft.id),
      );
    } catch (error) {
      await this.rejectBatch(
        tenant,
        batchId,
        errorCodeOf(error, 'CAMPAIGN_AUTHORIZATION_INVALID'),
        errorMessageOf(error, '执行授权校验失败'),
      );
    }

    // G6：退信/投诉熔断（滚动窗口），命中即整批停发。
    try {
      await this.controls.assertHealthy(tenant, now);
    } catch (error) {
      await this.rejectBatch(
        tenant,
        batchId,
        errorCodeOf(error, 'OUTREACH_MAILBOX_PAUSED'),
        errorMessageOf(error, '发送健康度熔断'),
      );
    }
    // 发件信箱资产（P4-02 + M9 BYO）：状态非 ACTIVE 整批停发；日/周上限取 min(env, 信箱, 授权)；
    // 用量优先读落库计数（跨进程/重启一致），无资产时回退台账回读。
    const mailboxAsset = sandbox ? null :
      byoMailbox ??
      (await this.mailboxes
        .ensureDefaultMailbox(tenant.workspaceId, this.config.OUTREACH_SMTP_FROM_ADDRESS, {
          dailyCap: this.config.OUTREACH_MAILBOX_DAILY_CAP,
          weeklyCap: this.config.OUTREACH_MAILBOX_WEEKLY_CAP,
        })
        .catch(() => null));
    if (mailboxAsset && mailboxAsset.state !== 'ACTIVE') {
      await this.rejectBatch(
        tenant,
        batchId,
        'OUTREACH_MAILBOX_PAUSED',
        `发件信箱 ${mailboxAsset.address} 处于 ${mailboxAsset.state}，整批停发`,
      );
    }
    const effectiveHealthAddress = sandbox ? OUTREACH_SANDBOX_MAILBOX :
      smtpCredentials?.fromAddress ?? mailboxAsset?.address ?? this.config.OUTREACH_SMTP_FROM_ADDRESS;
    const effectiveMailboxAddress = effectiveHealthAddress ?? this.controls.mailboxAddress();
    // P4-08：持久化熔断器（OPEN 整批停发；HALF_OPEN 限制小批复核），先于逐封循环检查。
    let halfOpenCap: number | undefined;
    try {
      const verdict = await this.health.assertBatchAllowed(tenant, {
        mailboxAddress: effectiveHealthAddress,
        domain: effectiveHealthAddress?.split('@')[1],
      });
      halfOpenCap = verdict.maxSend;
    } catch (error) {
      await this.rejectBatch(
        tenant,
        batchId,
        errorCodeOf(error, 'OUTREACH_MAILBOX_PAUSED'),
        errorMessageOf(error, '发送已熔断，等待运营复核'),
      );
    }
    const mailboxUsage = mailboxAsset
      ? await this.mailboxes.usage(mailboxAsset.workspaceId, mailboxAsset.id, now).catch(() => undefined)
      : undefined;
    const controlState = await this.controls.beginBatch(tenant, now, {
      capsOverride: grant.action.caps,
      mailbox: mailboxAsset
        ? {
            dailyCap: mailboxAsset.dailyCap,
            weeklyCap: mailboxAsset.weeklyCap,
            address: mailboxAsset.address,
          }
        : undefined,
      usage: mailboxUsage,
    });

    // 逐封预检：法域同意 → DNC（控制面在发送循环内逐封评估，见下方 checkDraft）。
    // P4-09：运行中实验的 holdout 联系人在实验窗口内不得触达（含手工发送路径）。
    const holdout =
      batch.campaignId !== null
        ? await this.experiments
            .holdoutContacts(
              tenant,
              batch.campaignId,
              pendingDrafts.map((draft) => draft.contactRef),
            )
            .catch(() => new Set<string>())
        : new Set<string>();

    let preflight!: Map<string, DraftPreflight>;
    try {
      preflight = await this.preflightDrafts(tenant, pendingDrafts, holdout);
    } catch (error) {
      await this.rejectBatch(
        tenant,
        batchId,
        errorCodeOf(error, 'OUTREACH_DNC_UNAVAILABLE'),
        errorMessageOf(error, '禁联名单检查失败'),
        'unavailable',
      );
    }

    const shadow = this.config.CAMPAIGN_EXECUTION_SHADOW === true;
    let deferredCount = 0;
    let shadowedCount = 0;
    let potentiallyAccepted = 0;
    for (const candidate of pending) {
      signal?.throwIfAborted();
      const { draft, previous } = candidate;
      const attempt = (previous?.attempt ?? 0) + 1;
      const plan = preflight.get(draft.id) ?? { footerLines: [] };
      if (plan.skip && shadow) {
        await this.recordDraftEvent(tenant, batchId, draft, 'SEND_SHADOWED', {
          wouldSkip: plan.skip.code,
          reason: plan.skip.message,
        });
        shadowedCount += 1;
        results.push({ draftId: draft.id, status: 'SHADOWED', error: plan.skip.code });
        continue;
      }
      // 控制面逐封评估（必须在发送循环内）：计数随本批已成功发送递进，
      // 否则单批可以突破信箱日/周上限、同域每小时限速与 catch-all 送达控量。
      const isCatchAll = plan.emailState === 'CATCH_ALL_RISKY';
      const verdict = this.controls.checkDraft(controlState, {
        recipientEmail: draft.recipientEmail,
        countryCode: draft.countryCode,
        now,
        isCatchAll,
        catchAllDomainDailyCap: plan.catchAllPolicy?.domainDailyCap,
        catchAllMailboxDailyCap: plan.catchAllPolicy?.mailboxDailyCap,
      });
      if (!plan.skip && verdict.action === 'DEFER') {
        const reason =
          verdict.code === 'OUTREACH_CATCH_ALL_DOMAIN_DAILY_CAP'
            ? '该收件域今日 catch-all 首封控量上限已满，顺延到次日发送'
            : verdict.code === 'OUTREACH_CATCH_ALL_MAILBOX_DAILY_CAP'
              ? '发件信箱今日 catch-all 控量上限已满，顺延到次日发送'
              : '信箱额度已满、发送窗口未开或同收件域限速，顺延到下一窗口';
        await this.recordDraftEvent(tenant, batchId, draft, 'DRAFT_DEFERRED', {
          code: verdict.code,
          reason,
          ...(isCatchAll ? { emailState: 'CATCH_ALL_RISKY' } : {}),
        });
        deferredCount += 1;
        results.push({ draftId: draft.id, status: 'DEFERRED', error: verdict.code });
        continue;
      }
      if (shadow) {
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
      if (
        !plan.skip && halfOpenCap !== undefined &&
        potentiallyAccepted >= halfOpenCap
      ) {
        // 熔断 HALF_OPEN 复核期：只允许小批（默认 ≤10 封），其余顺延到复核通过之后。
        await this.recordDraftEvent(tenant, batchId, draft, 'DRAFT_DEFERRED', {
          code: 'OUTREACH_HALF_OPEN_CAP',
          reason: '熔断半开复核期限制小批发送，顺延到复核通过后',
        });
        deferredCount += 1;
        results.push({ draftId: draft.id, status: 'DEFERRED', error: 'OUTREACH_HALF_OPEN_CAP' });
        continue;
      }

      let verifiedTouchId: string | null = null;
      if (!plan.skip && this.followupDraft) {
        try {
          verifiedTouchId = await this.followupDraft.verifySend(tenant.workspaceId, draft.id, draft.recipientEmail);
        } catch {
          deferredCount += 1;
          results.push({ draftId: draft.id, status: 'DEFERRED', error: 'FOLLOWUP_DELIVERY_NOT_VERIFIED' });
          continue;
        }
      }
      const domain = effectiveMailboxAddress.split('@')[1];
      const messageId = `${randomUUID()}@${domain && /^[a-zA-Z0-9.-]{1,219}$/.test(domain) ? domain : 'localhost'}`;
      let mailPayload: OutreachMailMessage | undefined;
      let unsubscribeTokenId: string | undefined;
      if (!plan.skip) {
        const unsubscribe = await this.unsubscribe.issue(
          tenant, draft.contactRef, sandbox ? OUTREACH_SANDBOX_MAILBOX : draft.recipientEmail, sandbox,
        );
        unsubscribeTokenId = unsubscribe.tokenId;
        const unsubscribeUrl = this.unsubscribeUrl(unsubscribe.token);
        const footer = ['---', ...plan.footerLines, `Abmelden / Unsubscribe: ${unsubscribeUrl}`].join(
          '\r\n',
        );
        mailPayload = {
          to: draft.recipientEmail,
          subject: draft.subject,
          body: `${draft.body}\r\n\r\n${footer}`,
          messageId,
          headers: {
            'List-Unsubscribe': `<${unsubscribeUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          },
        };
      }

      signal?.throwIfAborted();
      const decision = await this.prepareDispatch(
        tenant, grant, candidate, lock, effectiveMailboxAddress, messageId, followupClass.version, suppressionGate?.revision ?? null, plan.skip, signal,
        { verifiedTouchId, unsubscribeTokenId, mailboxId: mailboxAsset?.address.toLowerCase() === effectiveMailboxAddress.toLowerCase()
          ? mailboxAsset.id : null },
      ).catch((error) => {
        signal?.throwIfAborted();
        return this.rejectBatch(
          tenant,
          batchId,
          errorCodeOf(error, 'OUTREACH_DISPATCH_UNAVAILABLE'),
          errorMessageOf(error, '逐封发送判定失败'),
        );
      });
      if (decision.status === 'SKIPPED') skippedDraftIds.add(draft.id);
      if (decision.status === 'DEFERRED') deferredCount += 1;
      if (decision.status !== 'PERMITTED') {
        results.push({ draftId: draft.id, status: decision.status, error: decision.code });
        if (decision.code === 'OUTREACH_WORKSPACE_CLASS_CHANGED' ||
            decision.code === GLOBAL_SUPPRESSION_PENDING || decision.code === GLOBAL_SUPPRESSION_CHANGED) break;
        continue;
      }

      if (suppressionGate) {
        const latest = await this.prisma
          .withWorkspace(tenant.workspaceId, (tx) => readGlobalSuppressionGate(tx))
          .catch(() => null);
        const block = !latest ? GLOBAL_SUPPRESSION_GATE_UNAVAILABLE
          : latest.pending_count > 0n ? GLOBAL_SUPPRESSION_PENDING
          : latest.revision !== suppressionGate.revision ? GLOBAL_SUPPRESSION_CHANGED : null;
        if (block) {
          await this.finishDispatch(tenant, draft, decision, { deliveryState: 'NOT_SENT', status: 'FAILED', error: block });
          results.push({ draftId: draft.id, status: 'FAILED', error: block });
          break;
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
      let receipt: { messageId: string };
      try {
        receipt = await this.transport.send(mailPayload!, smtpCredentials, sandbox);
      } catch (error) {
        const notSent = smtpConfirmedNotSent(error);
        const telemetry = smtpFailureTelemetry(error);
        const message = telemetry.smtpResponse ?? '发送交接失败';
        const { smtpEnhancedCode, smtpStep, ...dispatchTelemetry } = telemetry;
        await this.finishDispatch(tenant, draft, decision, {
          ...dispatchTelemetry,
          deliveryState: notSent ? 'NOT_SENT' : 'UNCONFIRMED',
          status: 'FAILED',
          error: message.slice(0, 1000),
          latencyMs: Date.now() - attemptStartedAt,
        });
        if (notSent && telemetry.bounceType === 'HARD') {
          if (mailboxAsset) {
            await this.mailboxes.recordHardBounce(mailboxAsset.workspaceId, mailboxAsset.id, now).catch(() => undefined);
          }
          await this.recordDraftEvent(tenant, batchId, draft, 'SEND_HARD_REJECTED', {
            code: 'OUTREACH_SMTP_HARD_REJECT',
            smtpStatusCode: telemetry.smtpStatusCode,
            ...(smtpEnhancedCode ? { smtpEnhancedCode } : {}),
            ...(smtpStep ? { smtpStep } : {}),
            response: telemetry.smtpResponse,
          });
          if (!sandbox && draft.contactPointId && isSmtpBounceWritebackStep(smtpStep)) {
            const smtpCode =
              smtpEnhancedCode && telemetry.smtpStatusCode !== null
                ? `${telemetry.smtpStatusCode} ${smtpEnhancedCode}`
                : smtpEnhancedCode ?? (telemetry.smtpStatusCode !== null ? String(telemetry.smtpStatusCode) : undefined);
            await this.writeback
              .enqueue(tenant, {
                contactPointId: draft.contactPointId,
                origin: { kind: 'send', id: decision.sendId },
                event: 'hard_bounce',
                messageId: `saas-smtp-${draft.id}-${attempt}`,
                smtpCode,
                receivedAt: now,
              })
              .catch(() => undefined);
          }
        }
        if (!notSent) {
          potentiallyAccepted += 1;
          this.controls.recordSent(controlState, draft.recipientEmail, { isCatchAll });
          if (isCatchAll) {
            const recipientDomain = draft.recipientEmail.split('@')[1]?.toLowerCase() ?? '';
            await this.recordDraftEvent(tenant, batchId, draft, 'CATCH_ALL_SEND_RECORDED', {
              mailboxAddress: effectiveMailboxAddress.toLowerCase(),
              recipientDomain,
              emailState: 'CATCH_ALL_RISKY',
            }).catch(() => undefined);
          }
        }
        results.push({ draftId: draft.id, status: 'FAILED', error: notSent ? message : HANDOFF_UNCONFIRMED });
        continue;
      }

      await this.finishDispatch(tenant, draft, decision, {
        deliveryState: 'ACCEPTED',
        status: 'SENT',
        messageId: receipt.messageId,
        smtpStatusCode: 250,
        sentAt: new Date(),
        latencyMs: Date.now() - attemptStartedAt,
      });
      potentiallyAccepted += 1;
      this.controls.recordSent(controlState, draft.recipientEmail, { isCatchAll });
      if (isCatchAll) {
        const recipientDomain = draft.recipientEmail.split('@')[1]?.toLowerCase() ?? '';
        await this.recordDraftEvent(tenant, batchId, draft, 'CATCH_ALL_SEND_RECORDED', {
          mailboxAddress: effectiveMailboxAddress.toLowerCase(),
          recipientDomain,
          emailState: 'CATCH_ALL_RISKY',
        }).catch(() => undefined);
      }
      if (mailboxAsset) {
        await this.mailboxes.recordSend(mailboxAsset, draft.recipientEmail, now).catch(async () => {
          await this.recordDraftEvent(tenant, batchId, draft, 'MAILBOX_COUNTER_STALE', {
            reason: '发送成功但信箱计数落库失败，需人工核对配额',
          });
        });
      }
      sentDraftIds.add(draft.id);
      results.push({ draftId: draft.id, status: 'SENT', messageId: receipt.messageId });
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
      realm: 'tenant',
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
      },
    });

    await this.persistAuditPackage(tenant, batchId, tenant.userId);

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

  private async prepareDispatch(
    tenant: OutreachTenant,
    grant: OutreachAuthorizationGrant,
    candidate: DraftDispatch,
    lock: BatchSendLock,
    mailboxAddress: string,
    messageId: string,
    expectedClassVersion: number,
    expectedSuppressionRevision: bigint | null,
    skip?: DraftPreflight['skip'],
    signal?: AbortSignal,
    followup?: { verifiedTouchId: string | null; mailboxId: string | null; unsubscribeTokenId?: string },
  ): Promise<DispatchDecision> {
    const { workspaceId } = tenant;
    const { batchId, authorizationId } = grant;
    const { draft, approval, previous, claim } = candidate;
    const attempt = (previous?.attempt ?? 0) + 1;
    const idempotencyKey = sendJobKey(batchId, draft.id, attempt);
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      // 与空间清理、派生和回信保持相同锁序。
      if (this.followupDraft) await lockFollowupProjection(tx, workspaceId);
      // 排序为投影、分类、批次、空间停发、联系人、作业、草稿、授权。
      await lockFollowupClass(tx, workspaceId, 'shared');
      const workspace = await tx.workspace.findUnique({
        where: { id: workspaceId },
        select: { status: true, followupClass: { select: { version: true } } },
      });
      if (workspace?.status !== 'ACTIVE' || workspace.followupClass?.version !== expectedClassVersion) {
        return { status: 'DEFERRED', code: 'OUTREACH_WORKSPACE_CLASS_CHANGED' };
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
      const currentApproval = batch.approvals.find((row) => previous
        ? row.retryOfSendId === previous.id
        : !row.retryOfSendId,
      );
      if (currentApproval?.id !== approval.id || currentApproval.contentHash !== batch.contentHash ||
        currentApproval.expiresAt <= new Date()) {
        conflict('OUTREACH_APPROVAL_CHANGED', '当前草稿的批准已变化或过期');
      }
      const currentDraft = await tx.outreachDraft.findFirst({
        where: { id: draft.id, batchId, workspaceId },
      });
      if (currentDraft?.status === 'SKIPPED') {
        return { status: 'SKIPPED', code: 'OUTREACH_DRAFT_STOPPED' };
      }
      if (!currentDraft || currentDraft.status !== 'APPROVED' ||
        currentDraft.contentHash !== draft.contentHash || currentDraft.approvedBy !== draft.approvedBy ||
        currentDraft.approvedAt?.getTime() !== draft.approvedAt?.getTime() ||
        currentDraft.contactRef !== draft.contactRef || currentDraft.contactPointId !== draft.contactPointId ||
        currentDraft.countryCode !== draft.countryCode || currentDraft.companyName !== draft.companyName ||
        currentDraft.subject !== draft.subject || currentDraft.body !== draft.body ||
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
      const consent = await tx.outreachConsent.findFirst({
        where: { workspaceId, contactRef: draft.contactRef, channel: 'email' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const localDecision = evaluateEmailJurisdiction({
        countryCode: draft.countryCode,
        companyName: draft.companyName,
        consentStatus: consent?.status ?? 'MISSING',
        usPostalAddress: this.config.OUTREACH_US_POSTAL_ADDRESS,
        frSourceNotice: this.config.OUTREACH_FR_SOURCE_NOTICE,
      });
      const skipCode = replyId ? 'AUTO_STOPPED_CONTACT_REPLIED'
        : stoppedByReply ? job!.lastError
          : skip?.code ?? (!localDecision.allowed ? localDecision.code ?? 'JURISDICTION_REVIEW_REQUIRED' : null);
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
          reason: replyId || stoppedByReply ? '已收到回信或停发记录' : skip?.message ?? localDecision.message,
          ...(replyId ? { replyId } : {}),
        });
        return { status: 'SKIPPED', code: skipCode };
      }

      if (this.followupDraft) {
        const touch = await tx.followupTouch.findUnique({
          where: { workspaceId_draftId: { workspaceId, draftId: draft.id } },
          include: { delivery: { include: {
            engagement: { select: { buyerCompanyId: true } }, qualifiedLead: { select: { snapshot: true } },
          } } },
        });
        if ((touch?.id ?? null) !== (followup?.verifiedTouchId ?? null)) {
          return { status: 'DEFERRED', code: 'FOLLOWUP_DELIVERY_CHANGED' };
        }
        if (touch) this.followupDraft.requireCurrentLink(touch, draft.recipientEmail);
      }
      if (expectedSuppressionRevision !== null) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('outreach-global-dnc'), 0)`;
        const latest = await readGlobalSuppressionGate(tx);
        if (latest.pending_count > 0n) return { status: 'DEFERRED', code: GLOBAL_SUPPRESSION_PENDING };
        if (latest.revision !== expectedSuppressionRevision) {
          return { status: 'DEFERRED', code: GLOBAL_SUPPRESSION_CHANGED };
        }
      }
      signal?.throwIfAborted();
      const authorizationUse = await this.authorization.consumeForDraft(tenant, grant, draft.id);
      signal?.throwIfAborted();
      if (currentApproval.expiresAt <= new Date()) {
        conflict('OUTREACH_APPROVAL_EXPIRED', '批准在逐封判定过程中过期');
      }
      const row = await tx.outreachSend.create({
        data: {
          ...sendData, authorizationUse, messageId, unsubscribeTokenId: followup?.unsubscribeTokenId, status: 'FAILED',
          deliveryState: 'UNCONFIRMED', error: HANDOFF_UNCONFIRMED,
        },
      });
      if (followup?.verifiedTouchId) {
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
      });
      return { status: 'PERMITTED', sendId: row.id, jobId: job?.id };
    });
  }

  private async finishDispatch(
    tenant: OutreachTenant,
    draft: OutreachDraft,
    dispatch: Extract<DispatchDecision, { status: 'PERMITTED' }>,
    receipt: Prisma.OutreachSendUpdateInput & { status: 'SENT' | 'FAILED'; deliveryState: string },
  ): Promise<void> {
    await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const { workspaceId } = tenant;
      await lockFollowupProjection(tx, workspaceId);
      await lockFollowupClass(tx, workspaceId, 'shared');
      // 与回复对原作业、草稿的写入保持相同顺序。UNKNOWN 不会掩盖后来成功回写的 250。
      const saved = await tx.outreachSend.update({
        where: { id: dispatch.sendId, workspaceId: tenant.workspaceId, deliveryState: 'UNCONFIRMED' },
        data: receipt,
      });
      if (dispatch.jobId) {
        await tx.outreachSendJob.update({
          where: { id: dispatch.jobId },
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
        const message = await tx.followupMessage.findUnique({
          where: { workspaceId_sendId: { workspaceId, sendId: saved.id } },
          include: { thread: { include: { touch: outcomeTouch } } },
        });
        const link = linkOutcomeTouch(message?.thread?.touch, message?.threadId ?? undefined);
        await appendFollowupOutcome(tx, {
          workspaceId, origin: { kind: 'send', id: saved.id, revision: 2 },
          stamp: { kind: 'send', id: saved.id, revision: 2 }, eventType: 'smtp_accepted',
          producerCode: 'outreach_sender', actorKind: 'user', actorRef: tenant.userId, observed: 'system_observed',
          occurredAt: saved.sentAt, link: { ...link, subjectRef: link.subjectRef ?? draft.contactRef, contactPointId: link.contactPointId ?? draft.contactPointId },
          evidence: { kind: 'send_attempt', id: saved.id },
        });
        await tx.auditLog.create({ data: {
          workspaceId, realm: 'tenant', actorId: tenant.userId, action: 'outreach.smtp.accepted', target: saved.id,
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
  ): Promise<void> {
    // 不顺延吞错：影子/顺延事件是这两种运行状态的唯一证据，写失败必须暴露。
    await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachBatchEvent.create({
        data: {
          workspaceId: tenant.workspaceId,
          batchId,
          type,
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
  ): Promise<never> {
    await this.prisma
      .withWorkspace(tenant.workspaceId, (tx) =>
        tx.outreachBatchEvent.create({
          data: {
            workspaceId: tenant.workspaceId,
            batchId,
            type: 'BATCH_REJECTED',
            actor: tenant.userId,
            detail: { code, message } as Prisma.InputJsonValue,
          },
        }),
      )
      .catch(() => undefined);
    await this.persistAuditPackage(tenant, batchId, tenant.userId).catch(() => undefined);
    await this.audit
      .record({
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'outreach.batch.rejected',
        target: batchId,
        detail: { code, message },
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
      const decision = evaluateEmailJurisdiction({
        countryCode: draft.countryCode,
        companyName: draft.companyName,
        consentStatus: latest.get(draft.contactRef)?.status ?? 'MISSING',
        usPostalAddress: this.config.OUTREACH_US_POSTAL_ADDRESS,
        frSourceNotice: this.config.OUTREACH_FR_SOURCE_NOTICE,
      });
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
        result.set(draft.id, { footerLines: decision.footerLines });
      }
    }

    const remaining = drafts.filter((draft) => !result.get(draft.id)?.skip);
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
    // 可投递性预检（缺口 3，P1-16 接线）：置于 DNC 合规门之后——合规优先，
    // 且被合规门拦下的草稿不再消耗引擎调用。质量门：引擎四态里 VALID 或通过送达风控门槛的
    // CATCH_ALL_RISKY（allowedActions 含 outreach）放行，其中 CATCH_ALL_RISKY 透传状态给
    // 发送控制面执行全市场统一的收件域/信箱每日控量；引擎不可达与合规门同语义 fail-closed
    // （整批拒绝），开关关闭时不调用。
    if (this.config.OUTREACH_ENGINE_ELIGIBILITY_ENABLED === true) {
      const forCheck = drafts.filter((draft) => !result.get(draft.id)?.skip);
      if (forCheck.length > 0) {
        let outcomes: Map<string, EngineEligibilityResult>;
        try {
          outcomes = await this.eligibility.check(
            tenant,
            forCheck.map((draft) => draft.recipientEmail),
          );
        } catch {
          throw new ServiceUnavailableException({
            error: {
              code: 'OUTREACH_ELIGIBILITY_UNAVAILABLE',
              message: '联系人可触达性检查失败，拒绝发送',
            },
          });
        }
        for (const draft of forCheck) {
          const outcome = outcomes.get(draft.recipientEmail.trim().toLowerCase());
          const entry = result.get(draft.id)!;
          if (!outcome || !outcome.allowedActions.includes('outreach')) {
            entry.skip = {
              code: `OUTREACH_ELIGIBILITY_BLOCKED: ${outcome?.state ?? 'UNKNOWN'}`,
              message:
                outcome?.state === 'CATCH_ALL_RISKY'
                  ? '该 Catch-All 邮箱当前策略未放行（评分低于送达门槛、catch-all 发送已关闭或法域需事先同意）'
                  : outcome?.recommendedChannel === 'linkedin_first'
                    ? '该联系人所在法域需事先同意，建议改走领英人工首触达（不发冷邮）'
                    : '引擎联系人核验未通过（仅 VALID 或通过送达控量门槛的 CATCH_ALL_RISKY 邮箱可发送）',
              countryCode: normalizeCountry(draft.countryCode),
              jurisdictionPolicy: outreachJurisdictionPolicy(draft.countryCode, {
                companyName: draft.companyName,
              }),
            };
          } else {
            entry.emailState = outcome.state;
            if (outcome.catchAllPolicy !== undefined) {
              entry.catchAllPolicy = outcome.catchAllPolicy;
            }
          }
        }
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
      where: { workspaceId: tenant.workspaceId, id: batchId },
      include: {
        drafts: { orderBy: { createdAt: 'asc' } },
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
      jurisdictionPolicyVersion: 'outreach-jurisdiction/v0',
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
      events: batch.events.map((event) => ({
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
