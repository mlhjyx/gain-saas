import { purgeJoinRequests } from '../tenant/join-requests.service.js';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { lockFollowupClass } from '../shared/followup-classification.js';
import { z } from 'zod';
import { enqueueChannelCleanup } from '../channels/cleanup/channel-cleanup-intent.js';
import type { AppConfig } from '../config/configuration.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { WORKSPACE_PURGE_AUDIT_REFERENCES } from '../shared/audit.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { RealtimeEventsService } from '../tenant/realtime-events.service.js';
import { OpsWorkspacePurgePolicy } from './ops-workspace-purge-policy.service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// eslint-disable-next-line no-control-regex -- 拒绝幂等键中的控制字符。
const NO_CONTROL_CHARS_RE = /^[^\u0000-\u001f\u007f]+$/;

const PurgeWorkspaceBodySchema = z
  .object({
    idempotencyKey: z
      .string()
      .regex(NO_CONTROL_CHARS_RE, 'idempotencyKey 不能包含控制字符')
      .transform((value) => value.trim())
      .refine((value) => value.length >= 1 && value.length <= 128, 'idempotencyKey 长度须在 1..128 之间')
      .optional(),
    // 首次清理必填；同幂等键重试 FAILED 回执时空间名已匿名为 PURGED，不再校验。
    confirmName: z.string().min(1).optional(),
    approvalId: z.string().uuid().transform((value) => value.toLowerCase()).optional(),
  })
  .strict();

// A 202 acknowledges submission only. Never join a status from an unrelated
// request, even when both requests refer to the same workspace.
const engineReceipt = z.object({
  data: z.object({
    id: z.uuid(), workspaceId: z.uuid(), idempotencyKey: z.string().min(1),
    requestedBy: z.uuid(), status: z.enum(['PENDING', 'RUNNING', 'COMPLETED', 'FAILED']),
  }),
});

function matchingReceipt(raw: unknown, workspaceId: string, request: {
  idempotencyKey: string; requestedBy: string; enginePurgeReceiptId?: string | null;
}) {
  const parsed = engineReceipt.safeParse(raw);
  if (!parsed.success) return null;
  const row = parsed.data.data;
  return row.workspaceId.toLowerCase() === workspaceId.toLowerCase() &&
    row.idempotencyKey === request.idempotencyKey && row.requestedBy.toLowerCase() === request.requestedBy.toLowerCase() &&
    (!request.enginePurgeReceiptId || row.id.toLowerCase() === request.enginePurgeReceiptId.toLowerCase())
    ? row : null;
}
const mismatch = () => new ConflictException({error:{code:'WORKSPACE_PURGE_STATE_MISMATCH'}});
type AdminPurgeSelection = {kind:'first'} | {kind:'retry';receiptId:string;name:string;expectedUpdatedAt:string};

export interface WorkspacePurgeReceiptDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly idempotencyKey: string;
  readonly status: string;
  readonly requestedBy: string;
  readonly offboardingRequestId: string | null;
  readonly forced: boolean;
  readonly exceptionApprovalId: string | null;
  readonly exceptionReason: string | null;
  readonly approvedBy: string | null;
  readonly approvedAt: string | null;
  readonly revokedSessions: number;
  readonly deletedCounts: Record<string, number>;
  readonly enginePurgeReceiptId: string | null;
  readonly enginePurgeStatus: string | null;
  readonly errorCode: string | null;
  readonly updatedAt: string;
  readonly startedAt: string;
  readonly completedAt: string | null;
}

interface PurgeReceiptRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly idempotencyKey: string;
  readonly status: string;
  readonly requestedBy: string;
  readonly offboardingRequestId: string | null;
  readonly forced: boolean;
  readonly exceptionApprovalId: string | null;
  readonly exceptionReason: string | null;
  readonly approvedBy: string | null;
  readonly approvedAt: Date | null;
  readonly revokedSessions: number;
  readonly deletedCounts: unknown;
  readonly campaignPlanJobIds?: unknown;
  readonly enginePurgeReceiptId: string | null;
  readonly enginePurgeStatus: string | null;
  readonly errorCode: string | null;
  readonly updatedAt: Date;
  readonly startedAt: Date;
  readonly completedAt: Date | null;
}

function parseDeletedCounts(raw: unknown): Record<string, number> {
  const counts: Record<string, number> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        counts[key] = value;
      }
    }
  }
  return counts;
}

function mergeDeletedCounts(prevRaw: unknown, next: Record<string, number>): Record<string, number> {
  const merged = parseDeletedCounts(prevRaw);
  for (const [key, value] of Object.entries(next)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (value > 0 || !(key in merged)) {
        merged[key] = (merged[key] ?? 0) + value;
      }
    }
  }
  return merged;
}

function mergeUuidList(prevRaw: unknown, next: string[], limit = 100): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (value: unknown) => {
    if (out.length >= limit) return;
    if (typeof value === 'string' && UUID_RE.test(value) && !seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  };
  if (Array.isArray(prevRaw)) {
    for (const item of prevRaw) push(item);
  }
  for (const item of next) push(item);
  return out;
}

function isUniqueViolation(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'P2002');
}

function serializeReceipt(row: PurgeReceiptRow): WorkspacePurgeReceiptDto {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    idempotencyKey: row.idempotencyKey,
    status: row.status,
    requestedBy: row.requestedBy,
    offboardingRequestId: row.offboardingRequestId,
    forced: row.forced,
    exceptionApprovalId: row.exceptionApprovalId,
    exceptionReason: row.exceptionReason,
    approvedBy: row.approvedBy,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    revokedSessions: row.revokedSessions,
    deletedCounts: parseDeletedCounts(row.deletedCounts),
    enginePurgeReceiptId: row.enginePurgeReceiptId,
    enginePurgeStatus: row.enginePurgeStatus,
    errorCode: row.errorCode,
    updatedAt: row.updatedAt.toISOString(),
    startedAt: row.startedAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
  };
}

/**
 * 运营整空间物理清理服务（MT-P1）：
 * 1. 检查专门清理权限和内部服务令牌。首次执行复核空间名称、停用周期及例外批准。
 * 2. 在 gain_saas 租户上下文事务（含 workspace 级事务咨询锁）内完成：吊销并清除全部会话、停用 workspace_registry、
 *    归档匿名化 workspace、按外键安全顺序清空租户业务与个人数据表、脱敏租户审计日志、落 IN_PROGRESS 回执
 *    （同时持久化无 PII 的 campaignPlanJobIds，确保 FAILED 重试不丢失且累计保留首次真实计数）。
 * 3. 事务外调用引擎 POST /api/v1/internal/workspaces/:id/purge（x-service-token）清理引擎数据与 MinIO。
 * 4. 引擎成功后将回执标 COMPLETED 并记 ops 审计；引擎失败标 FAILED 并抛 502（可同幂等键重试）。
 */
@Injectable()
export class OpsWorkspacePurgeService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeEventsService,
    private readonly policy: OpsWorkspacePurgePolicy,
  ) {}

  async getPurgeReceipt(workspaceId: string): Promise<WorkspacePurgeReceiptDto | null> {
    this.assertUuid(workspaceId);
    const row = await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.workspacePurgeReceipt.findFirst({
        where: { workspaceId },
        orderBy: { startedAt: 'desc' },
      }),
    );
    if (!row) return null;

    if (row.status !== 'COMPLETED') return serializeReceipt(row);
    const unavailable = (errorCode: string) =>
      ({ ...serializeReceipt(row), enginePurgeStatus: null, errorCode });
    if (!row.enginePurgeReceiptId) return unavailable('ENGINE_PURGE_RECEIPT_INVALID');
    if (row.enginePurgeStatus === 'COMPLETED') return serializeReceipt(row);
    const token = this.config.WORKSPACE_PURGE_INTERNAL_SERVICE_TOKEN?.trim();
    if (!token) return unavailable('WORKSPACE_PURGE_NOT_CONFIGURED');
    const observed = await this.fetchEnginePurgeStatus(row, token);
    if (!observed.ok) return unavailable(observed.errorCode);
    if (observed.status === row.enginePurgeStatus) return serializeReceipt(row);
    // A late read cannot override a concurrent retry or a later terminal state.
    return this.prisma.withWorkspace(workspaceId, async tx => {
      await tx.workspacePurgeReceipt.updateMany({
        where: { id: row.id, workspaceId, status: row.status, enginePurgeReceiptId: row.enginePurgeReceiptId,
          enginePurgeStatus: row.enginePurgeStatus, completedAt: row.completedAt },
        data: { enginePurgeStatus: observed.status },
      });
      return serializeReceipt(await tx.workspacePurgeReceipt.findUniqueOrThrow({where:{id:row.id}}));
    });
  }

  async purgeWorkspace(
    workspaceId: string,
    body: unknown,
    opsActorId: string,
    selection?: AdminPurgeSelection,
  ): Promise<WorkspacePurgeReceiptDto> {
    this.assertUuid(workspaceId);
    this.policy.assertExecutor(opsActorId);
    const token = this.config.WORKSPACE_PURGE_INTERNAL_SERVICE_TOKEN?.trim();
    if (!token) {
      throw new ServiceUnavailableException({
        error: {
          code: 'WORKSPACE_PURGE_NOT_CONFIGURED',
          message: '未配置工作空间物理清理服务令牌（WORKSPACE_PURGE_INTERNAL_SERVICE_TOKEN），拒绝执行清理',
        },
      });
    }

    const parsed = PurgeWorkspaceBodySchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        error: { code: 'VALIDATION_ERROR', message: '工作空间物理清理参数不合法' },
      });
    }

    const { confirmName, approvalId } = parsed.data;
    const idempotencyKey = parsed.data.idempotencyKey ?? `purge-${workspaceId}`;
    const lockWorkspaceId = workspaceId.toLowerCase();

    const phase1 = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      // 串行化同一工作空间的物理清理请求，防止并发击穿唯一索引产生 500
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('workspace-purge'), hashtext(${lockWorkspaceId}))`;

      // 跟进投影先持投影锁，创建事实时才读取空间分类。
      await lockFollowupProjection(tx, workspaceId);
      await lockFollowupClass(tx, workspaceId, 'exclusive');
      const now = new Date();

      const existing = await tx.workspacePurgeReceipt.findFirst({
        where: { workspaceId, idempotencyKey },
      });
      if (selection?.kind === 'first' && existing) throw mismatch();
      if (selection?.kind === 'retry' && (!existing || existing.id !== selection.receiptId ||
          existing.updatedAt.toISOString() !== selection.expectedUpdatedAt ||
          !(existing.status === 'FAILED' || (existing.status === 'COMPLETED' && existing.enginePurgeStatus === 'FAILED')))) {
        throw mismatch();
      }
      if (existing) {
        if (approvalId) throw this.policy.invalidApproval();
        if (existing.status === 'COMPLETED' && selection?.kind !== 'retry') {
          return { replay: true as const, receipt: serializeReceipt(existing) };
        }
        if (existing.status === 'IN_PROGRESS') {
          throw new ConflictException({
            error: { code: 'WORKSPACE_PURGE_IN_PROGRESS', message: '该工作空间物理清理正在进行中' },
          });
        }
      }

      const isFailedRetry = existing?.status === 'FAILED' || selection?.kind === 'retry';

      // 先锁父行，序列化企业主档、任职的外键插入，再用新语句读取已提交的状态。
      await tx.$queryRaw`SELECT id FROM public.workspace WHERE id = ${workspaceId}::uuid FOR UPDATE`;
      const workspace = await tx.workspace.findUnique({ where: { id: workspaceId } });
      if (!workspace) {
        throw new NotFoundException({ error: { code: 'WORKSPACE_NOT_FOUND', message: '工作空间不存在' } });
      }

      if (!isFailedRetry && workspace.status === 'ARCHIVED' && workspace.statusNote === 'PURGED') {
        if (approvalId) throw this.policy.invalidApproval();
        throw new ConflictException({
          error: {
            code: 'WORKSPACE_PURGE_ALREADY_STARTED',
            message: '该工作空间已进入物理清理，请查看回执或使用原幂等键重试',
          },
        });
      }

      if (!isFailedRetry && (!confirmName || confirmName !== workspace.name)) {
        throw new BadRequestException({
          error: { code: 'CONFIRM_NAME_MISMATCH', message: '请输入当前工作空间的完整名称' },
        });
      }
      // 兼容期只清理旧版可创建的身份。首次与 FAILED 重试都在消费批准、归档前检查，
      // 锁住任职及账号至事务结束，避免检查后转为待激活、暂停等受保护状态。
      const [identity] = await tx.$queryRaw<Array<{ protected: boolean }>>`
        WITH employees AS MATERIALIZED (
          SELECT m.status, m.role, u.status AS account_status, u.password_hash IS NULL AS passwordless
          FROM public.membership m JOIN public.users u ON u.id = m.user_id
          WHERE m.workspace_id = ${workspaceId}::uuid
          ORDER BY m.user_id FOR UPDATE OF m FOR SHARE OF u
        )
        SELECT EXISTS (SELECT 1 FROM public.enterprise WHERE workspace_id = ${workspaceId}::uuid)
          OR EXISTS (
            SELECT 1 FROM employees
            WHERE status NOT IN ('active', 'left', 'removed') OR role NOT IN ('admin', 'member')
              OR account_status NOT IN ('active', 'disabled') OR passwordless
          ) AS protected`;
      if (identity.protected) {
        throw new ConflictException({ error: {
          code: 'WORKSPACE_PURGE_IDENTITY_REVIEW_REQUIRED',
          message: '工作空间涉及企业主档或新身份状态，须先核实数据保留要求',
        } });
      }

      if (selection?.kind === 'retry') {
        // Local erasure has committed. Reuse its audit, counts, original actor,
        // downstream request and cleanup intent without repeating deletion.
        if (!existing || workspace.name !== selection.name || workspace.status !== 'ARCHIVED' ||
            workspace.statusNote !== 'PURGED') throw mismatch();
        const resumed = await tx.workspacePurgeReceipt.updateMany({
          where: { id:existing.id, workspaceId, status:existing.status,
            enginePurgeStatus:existing.enginePurgeStatus, updatedAt:existing.updatedAt },
          data: { status:'IN_PROGRESS', errorCode:null, completedAt:null },
        });
        if (resumed.count !== 1) throw mismatch();
        await tx.auditLog.create({data:{
          realm:'ops', workspaceId, actorId:opsActorId, action:'workspace.purge.retried', target:existing.id,
        }});
        return {replay:false as const, receiptId:existing.id, requestedBy:existing.requestedBy,
          campaignPlanJobIds:mergeUuidList(existing.campaignPlanJobIds, [], 100),
          enginePurgeReceiptId:existing.enginePurgeReceiptId};
      }

      const exception = isFailedRetry
        ? null
        : await this.policy.authorizeStart(tx, workspaceId, workspace, opsActorId, now, approvalId);

      // 首次清理：名称校验与归档合在同一条写入中，避免并发改名后按旧名称清理。
      // 同幂等键重试 FAILED：首次已通过名称校验且本地已匿名归档，只认已清理状态，不再比对名称。
      const archived = await tx.workspace.updateMany({
        where: isFailedRetry
          ? { id: workspaceId, status: 'ARCHIVED', statusNote: 'PURGED' }
          : { id: workspaceId, name: confirmName, status: workspace.status, inactiveSince: workspace.inactiveSince },
        data: {
          status: 'ARCHIVED',
          name: 'PURGED',
          onboardingCompanyId: null,
          statusNote: 'PURGED',
          statusUpdatedAt: now,
          statusUpdatedBy: opsActorId,
        },
      });
      if (archived.count !== 1) {
        if (isFailedRetry) {
          throw new ConflictException({
            error: { code: 'WORKSPACE_PURGE_STATE_MISMATCH', message: '回执为失败但工作空间不处于已清理状态，请人工核对' },
          });
        }
        throw new ConflictException({
          error: { code: 'WORKSPACE_PURGE_STATE_MISMATCH', message: '工作空间名称或停用状态已变更，请重新核对' },
        });
      }

      const planJobs = await tx.campaignPlanJob.findMany({
        where: { workspaceId },
        select: { id: true },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      const campaignPlanJobIds = mergeUuidList(
        existing?.campaignPlanJobIds,
        planJobs.map((j) => j.id),
        100,
      );

      // 1. 吊销并清除该工作空间全部会话（先 revoke 统计活跃数，再删会话表行）
      const revoked = await tx.session.updateMany({
        where: { workspaceId, revokedAt: null },
        data: { revokedAt: now },
      });
      const deletedSessions = await tx.session.deleteMany({ where: { workspaceId } });

      // 2. 停用事件消费游标，保留已匿名化的工作空间壳记录与 registry。
      await tx.workspaceRegistry.updateMany({
        where: { workspaceId },
        data: { enabled: false, cursor: null },
      });

      // 3. 按外键子表先于父表清理租户业务与个人数据表
      const where = { workspaceId };
      const tableDeletions: Array<[string, () => Promise<{ count: number }>]> = [
        ['workspace_join_request', () => purgeJoinRequests(tx, workspaceId)],
        ['company_onboarding_suggestion', () => tx.companyOnboardingSuggestion.deleteMany({ where })],
        ['contact_lookup_request', () => tx.contactLookupRequest.deleteMany({ where })],
        ['outreach_recipient_review', () => tx.outreachRecipientReview.deleteMany({ where })],
        ['chat_personal_reminder', () => tx.chatPersonalReminder.deleteMany({ where })],
        ['purchase_quote_dispatch', () => tx.purchaseQuoteDispatch.deleteMany({ where })],
        ['purchase_quote_attachment', () => tx.purchaseQuoteAttachment.deleteMany({ where })],
        ['purchase_quote_version', () => tx.purchaseQuoteVersion.deleteMany({ where })],
        ['purchase_event', () => tx.purchaseEvent.deleteMany({ where })],
        ['purchase_link', () => tx.purchaseLink.deleteMany({ where })],
        ['followup_thread_attribution', () => tx.followupThreadAttribution.deleteMany({ where })],
        ['purchase_source', () => tx.purchaseSource.deleteMany({ where })],
        ['purchase_project', () => tx.purchaseProject.deleteMany({ where })],
        ['purchase_buyer', () => tx.purchaseBuyer.deleteMany({ where })],
        ['purchase_mode', () => tx.purchaseMode.deleteMany({ where })],
        ['content_evidence_draft', () => tx.contentEvidenceDraft.deleteMany({ where })],
        ['followup_outbox', async () => ({ count: await tx.$executeRaw`
          DELETE FROM public.followup_outbox WHERE workspace_id = ${workspaceId}::uuid
        ` })],
        ['followup_outcome_event', async () => ({ count: await tx.$executeRaw`
          DELETE FROM public.followup_outcome_event WHERE workspace_id = ${workspaceId}::uuid
        ` })],
        ['followup_message_subject', () => tx.followupMessageSubject.deleteMany({ where })],
        ['followup_message', () => tx.followupMessage.deleteMany({ where })],
        ['followup_thread', () => tx.followupThread.deleteMany({ where })],
        ['followup_touch', () => tx.followupTouch.deleteMany({ where })],
        ['followup_contact_plan_ref', () => tx.followupContactPlanRef.deleteMany({ where })],
        ['followup_delivery', () => tx.followupDelivery.deleteMany({ where })],
        ['followup_engagement', () => tx.followupEngagement.deleteMany({ where })],
        ['outreach_send_job', () => tx.outreachSendJob.deleteMany({ where })],
        ['outreach_send', () => tx.outreachSend.deleteMany({ where })],
        ['outreach_bounce_writeback', () => tx.outreachBounceWriteback.deleteMany({ where })],
        ['outreach_draft', () => tx.outreachDraft.deleteMany({ where })],
        ['outreach_batch_approval', () => tx.outreachBatchApproval.deleteMany({ where })],
        ['outreach_batch_event', () => tx.outreachBatchEvent.deleteMany({ where })],
        ['outreach_audit_package', () => tx.outreachAuditPackage.deleteMany({ where })],
        ['outreach_batch', () => tx.outreachBatch.deleteMany({ where })],
        ['outreach_reply', () => tx.outreachReply.deleteMany({ where })],
        ['outreach_unsubscribe_token', () => tx.outreachUnsubscribeToken.deleteMany({ where })],
        ['outreach_consent', () => tx.outreachConsent.deleteMany({ where })],
        ['outreach_call_attempt', () => tx.outreachCallAttempt.deleteMany({ where })],
        ['outreach_call_basis', () => tx.outreachCallBasis.deleteMany({ where })],
        ['outreach_experiment_assignment', () => tx.outreachExperimentAssignment.deleteMany({ where })],
        ['outreach_experiment', () => tx.outreachExperiment.deleteMany({ where })],
        ['outreach_metric_snapshot', () => tx.outreachMetricSnapshot.deleteMany({ where })],
        ['outreach_health_event', () => tx.outreachHealthEvent.deleteMany({ where })],
        ['outreach_breaker', () => tx.outreachBreaker.deleteMany({ where })],
        ['outreach_seed_test', () => tx.outreachSeedTest.deleteMany({ where })],
        ['outreach_mailbox_counter', () => tx.outreachMailboxCounter.deleteMany({ where })],
        ['outreach_mailbox', () => tx.outreachMailbox.deleteMany({ where })],
        ['outreach_workspace_footer_config', () => tx.outreachWorkspaceFooterConfig.deleteMany({ where })],
        ['outreach_domain_counter', () => tx.outreachDomainCounter.deleteMany({ where })],
        ['outreach_domain', () => tx.outreachDomain.deleteMany({ where })],
        ['outreach_template_version', () => tx.outreachTemplateVersion.deleteMany({ where })],
        ['legal_review', () => tx.legalReview.deleteMany({ where })],
        ['opportunity_outcome', () => tx.opportunityOutcome.deleteMany({ where })],
        ['sao', () => tx.sao.deleteMany({ where })],
        ['qgo', () => tx.qgo.deleteMany({ where })],
        ['campaign_plan_job', () => tx.campaignPlanJob.deleteMany({ where })],
        ['campaign_approval', () => tx.campaignApproval.deleteMany({ where })],
        ['campaign_audience', () => tx.campaignAudience.deleteMany({ where })],
        ['campaign_decision_trace', () => tx.campaignDecisionTrace.deleteMany({ where })],
        ['campaign_execution_authorization', () => tx.campaignExecutionAuthorization.deleteMany({ where })],
        ['campaign_revision', () => tx.campaignRevision.deleteMany({ where })],
        ['campaign', () => tx.campaign.deleteMany({ where })],
        ['task_run', () => tx.taskRun.deleteMany({ where })],
        ['acquisition_task', () => tx.acquisitionTask.deleteMany({ where })],
        ['discovery_run_link', () => tx.discoveryRunLink.deleteMany({ where })],
        ['qualified_lead', () => tx.qualifiedLead.deleteMany({ where })],
        ['event_replay_operation', () => tx.eventReplayOperation.deleteMany({ where })],
        ['event_inbox', () => tx.eventInbox.deleteMany({ where })],
        ['notification', () => tx.notification.deleteMany({ where })],
        ['feedback_submission', () => tx.feedbackSubmission.deleteMany({ where })],
        ['idempotency_record', () => tx.idempotencyRecord.deleteMany({ where })],
        ['deletion_mirror', () => tx.deletionMirror.deleteMany({ where })],
        ['workspace_compliance_declaration', () => tx.workspaceComplianceDeclaration.deleteMany({ where })],
        ['workspace_storage_quota', () => tx.workspaceStorageQuota.deleteMany({ where })],
        ['invitation', () => tx.invitation.deleteMany({ where })],
        ['membership', () => tx.membership.deleteMany({ where })],
      ];

      const freshDeletedCounts: Record<string, number> = {
        session: deletedSessions.count,
      };
      const followupDeletions = await tx.$queryRaw<Array<{ table_name: string; deleted: number }>>`
        SELECT table_name, deleted FROM public.app_purge_followup_data()
      `;
      const localSuppressionDeletions = await tx.$queryRaw<Array<{ table_name: string; deleted: number }>>`
        SELECT table_name, deleted FROM public.app_purge_local_suppression()
      `;
      for (const { table_name, deleted } of [...followupDeletions, ...localSuppressionDeletions]) {
        if (deleted > 0) freshDeletedCounts[table_name] = deleted;
      }
      for (const [tableName, runDelete] of tableDeletions) {
        const res = await runDelete();
        if (res.count > 0) {
          freshDeletedCounts[tableName] = res.count;
        }
      }
      const [removedPrincipals] = await tx.$queryRaw<Array<{ count: number }>>`
        SELECT public.app_purge_followup_service_principals() AS count
      `;
      if (removedPrincipals.count) freshDeletedCounts.followup_service_principal = removedPrincipals.count;

      // 4. 各域审计清除主体副本，清理操作只存审批或回执 ID 的审计可保留。
      const redactedAudit = await tx.auditLog.updateMany({
        where: {
          workspaceId,
          OR: [{ target: { not: null } }, { detail: { not: { redacted: true } } }],
          NOT: WORKSPACE_PURGE_AUDIT_REFERENCES,
        },
        data: { detail: { redacted: true }, target: null },
      });
      if (redactedAudit.count > 0) {
        freshDeletedCounts.tenant_audit_redacted = redactedAudit.count;
      }

      const totalRevokedSessions = (existing?.revokedSessions ?? 0) + revoked.count;
      const mergedDeletedCounts = isFailedRetry
        ? mergeDeletedCounts(existing?.deletedCounts, freshDeletedCounts)
        : freshDeletedCounts;

      // 5. 重试保留首次执行人与审批信息，并累加清理计数。
      let receiptRow: PurgeReceiptRow;
      if (existing) {
        receiptRow = await tx.workspacePurgeReceipt.update({
          where: { id: existing.id },
          data: {
            status: 'IN_PROGRESS',
            revokedSessions: totalRevokedSessions,
            deletedCounts: mergedDeletedCounts,
            campaignPlanJobIds,
            errorCode: null,
            completedAt: null,
          },
        });
      } else {
        try {
          receiptRow = await tx.workspacePurgeReceipt.create({
            data: {
              workspaceId,
              idempotencyKey,
              status: 'IN_PROGRESS',
              requestedBy: opsActorId,
              forced: Boolean(exception),
              ...exception,
              revokedSessions: totalRevokedSessions,
              deletedCounts: mergedDeletedCounts,
              campaignPlanJobIds,
            },
          });
        } catch (err) {
          if (isUniqueViolation(err)) {
            throw new ConflictException({
              error: { code: 'WORKSPACE_PURGE_IN_PROGRESS', message: '该工作空间物理清理正在进行中' },
            });
          }
          throw err;
        }
      }

      await enqueueChannelCleanup(tx, {
        workspaceId, requestId: receiptRow.id, kind: 'workspace', approvedScope: {},
        requestedBy: receiptRow.requestedBy,
      });
      await tx.auditLog.create({ data: {
        realm: 'ops',
        actorId: opsActorId,
        workspaceId,
        action: isFailedRetry ? 'workspace.purge.retried' : 'workspace.purge.started',
        target: receiptRow.id,
      } });
      return {
        replay: false as const,
        receiptId: receiptRow.id,
        requestedBy: receiptRow.requestedBy,
        enginePurgeReceiptId:receiptRow.enginePurgeReceiptId,
        campaignPlanJobIds,
      };
    });

    if (phase1.replay) {
      return phase1.receipt;
    }
    this.realtime.disconnectWorkspaceAccess(workspaceId);

    // Phase 2（事务外）：调用引擎内部整空间物理清理接口
    const engineResult = await this.invokeEnginePurge(workspaceId, token, {
      idempotencyKey,
      requestedBy: phase1.requestedBy,
      campaignPlanJobIds: phase1.campaignPlanJobIds,
    }, phase1.enginePurgeReceiptId);

    if (!engineResult.ok) {
      await this.prisma.withWorkspace(workspaceId, async (tx) => {
        await tx.workspacePurgeReceipt.update({
          where: { id: phase1.receiptId },
          data: {
            status: 'FAILED',
            errorCode: engineResult.errorCode,
          },
        });
        await tx.auditLog.create({ data: {
          realm: 'ops', actorId: opsActorId, workspaceId, action: 'workspace.purge.failed', target: phase1.receiptId,
        } });
      });
      throw new HttpException(
        {
          error: {
            code: engineResult.errorCode,
            message: '引擎侧工作空间物理清理调用失败，已记录失败回执，可携同一幂等键重试',
          },
          meta: { requestId:phase1.receiptId },
        },
        502,
      );
    }

    const completedAt = new Date();
    const completed = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const receipt = await tx.workspacePurgeReceipt.update({
        where: { id: phase1.receiptId },
        data: {
          status: 'COMPLETED',
          enginePurgeReceiptId: engineResult.receiptId,
          enginePurgeStatus: engineResult.status,
          errorCode: null,
          completedAt,
        },
      });
      await tx.auditLog.create({ data: {
        realm: 'ops', actorId: opsActorId, workspaceId, action: 'workspace.purge', target: receipt.id,
      } });
      return receipt;
    });

    return serializeReceipt(completed);
  }

  private async invokeEnginePurge(
    workspaceId: string,
    token: string,
    payload: {
      readonly idempotencyKey: string;
      readonly requestedBy: string;
      readonly campaignPlanJobIds: string[];
    },
    enginePurgeReceiptId?: string | null,
  ): Promise<
    | { readonly ok: true; readonly receiptId: string; readonly status: string }
    | { readonly ok: false; readonly errorCode: string }
  > {
    const base = this.config.ENGINE_ORIGIN.replace(/\/$/, '');
    const url = `${base}/api/v1/internal/workspaces/${encodeURIComponent(workspaceId)}/purge`;
    try {
      const response = await fetch(url, {
        method: 'POST', redirect: 'error',
        headers: {
          'content-type': 'application/json',
          'x-service-token': token,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      let parsed: Record<string, unknown> | null = null;
      if (text) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
      }
      if (!response.ok) {
        const errObj = parsed?.error as Record<string, unknown> | undefined;
        const rawCode =
          typeof errObj?.code === 'string' && errObj.code.trim()
            ? errObj.code.trim()
            : `ENGINE_PURGE_HTTP_${response.status}`;
        return { ok: false, errorCode: rawCode.slice(0, 64) };
      }
      const result = response.status === 202 && matchingReceipt(parsed, workspaceId, {...payload,enginePurgeReceiptId});
      return result && result.status !== 'FAILED' ? {ok:true, receiptId:result.id, status:result.status}
        : {ok:false, errorCode:'ENGINE_PURGE_RECEIPT_INVALID'};
    } catch {
      return { ok: false, errorCode: 'ENGINE_PURGE_UNREACHABLE' };
    }
  }

  private async fetchEnginePurgeStatus(row: PurgeReceiptRow, token: string) {
    const base = this.config.ENGINE_ORIGIN.replace(/\/$/, '');
    const url = base + '/api/v1/internal/workspaces/' + encodeURIComponent(row.workspaceId) + '/purge';
    try {
      const response = await fetch(url, {
        method: 'GET', redirect: 'error', headers: { 'x-service-token': token },
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status !== 200) return {ok:false as const,errorCode:'ENGINE_PURGE_UNAVAILABLE'};
      const result = matchingReceipt(await response.json(), row.workspaceId, row);
      return result ? {ok:true as const,status:result.status}
        : {ok:false as const,errorCode:'ENGINE_PURGE_RECEIPT_INVALID'};
    } catch {
      return {ok:false as const,errorCode:'ENGINE_PURGE_UNAVAILABLE'};
    }
  }

  private assertUuid(value: string): void {
    if (!UUID_RE.test(value)) {
      throw new NotFoundException({ error: { code: 'WORKSPACE_NOT_FOUND', message: '工作空间不存在' } });
    }
  }
}
