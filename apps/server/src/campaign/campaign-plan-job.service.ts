import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { PrismaService } from '../shared/prisma.service.js';
import { AuditService } from '../shared/audit.service.js';
import { CampaignService, type CampaignTenant } from './campaign.service.js';
import { CampaignPlanEngineClient } from './campaign-plan-engine.client.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { PLANNER_CALLBACK_OVERDUE, planRecoveryView, plannerDbNow, recordLatePlannerResult } from './campaign-plan-recovery.js';

/**
 * M2.1：受限 Campaign 规划 job 的编排（docs/superpowers/plans/2026-11-08-campaign-planner-m2-1.md
 * §3/§4.2/§5，本仓侧）。job 是异步的：BFF 触发引擎工作流 → 引擎经内部回调交付原始计划
 * （plan_hash 单一权威在本仓）或回写失败；本服务负责两侧状态机与幂等。
 *
 * 租户隔离沿用 M2.0：所有查询 workspaceId 过滤；跨租户一律 404。
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ERROR_TOKEN = /^[A-Z][A-Z0-9_]{0,63}$/;
const PLANNER_ACTOR = 'service:campaign-plan';

const createJobBody = z.object({
  objective: z.string().trim().min(1).max(500).optional(),
  icpId: z.string().uuid().optional(),
  audienceSizeCap: z.number().int().min(1).max(1000).optional(),
  // M2.2：请求级重规划次数（0–2，缺省 0）。计划会原样回声该值；
  // ≥1 时人工拒绝会触发一次自动重生成（CampaignReplanService）。
  maxReplans: z.number().int().min(0).max(2).optional(),
});

const replanHistoryEntry = z.object({
  round: z.number().int().min(0).max(2),
  reasonCode: z.string().regex(ERROR_TOKEN).max(32),
  issues: z
    .array(
      z.object({
        path: z.string().max(200),
        message: z.string().max(300),
      }),
    )
    .max(50)
    .optional(),
});

const replanHistorySchema = z.array(replanHistoryEntry).max(3);

const completeBody = z.object({
  jobId: z.string().uuid(),
  workspaceId: z.string().uuid(),
  campaignId: z.string().uuid(),
  plan: z.unknown(),
  replanHistory: replanHistorySchema.optional(),
});

const jobFailureBody = z.object({
  workspaceId: z.string().uuid(),
  // M2.2：NEEDS_HUMAN = 重规划预算耗尽；FAILED = 其它终态失败。
  state: z.enum(['FAILED', 'NEEDS_HUMAN']),
  replanHistory: replanHistorySchema.optional(),
  error: z.string().regex(ERROR_TOKEN),
  issues: z
    .array(
      z.object({
        path: z.string().max(200),
        message: z.string().max(300),
      }),
    )
    .max(50)
    .optional(),
});

function campaignNotFound(): never {
  throw new NotFoundException({ error: { code: 'CAMPAIGN_NOT_FOUND', message: 'campaign 不存在' } });
}

function jobNotFound(): never {
  throw new NotFoundException({ error: { code: 'CAMPAIGN_PLAN_JOB_NOT_FOUND', message: '规划 job 不存在' } });
}

function stateConflict(code: string, message: string): never {
  throw new ConflictException({ error: { code, message } });
}

export interface CampaignPlanJobView {
  id: string;
  campaignId: string;
  state: string;
  objective: string;
  error: string | null;
  issues: Prisma.JsonValue | null;
  replanHistory: Prisma.JsonValue | null;
  planHash: string | null;
  revisionId: string | null;
  createdAt: Date;
  updatedAt: Date;
  recovery: {
    disposedAt: Date;
    queuedForOps: boolean;
    lateSuccessAt: Date | null;
    lateFailureAt: Date | null;
  } | null;
}

@Injectable()
export class CampaignPlanJobService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly campaigns: CampaignService,
    private readonly engine: CampaignPlanEngineClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** 逐轮重规划轨迹（M2.2）：交付成功或终态回写时落 campaign_decision_trace。 */
  private async writeReplanTraces(
    tx: Prisma.TransactionClient,
    input: {
      workspaceId: string;
      campaignId: string;
      jobId: string;
      history: readonly {
        round: number;
        reasonCode: string;
        issues?: readonly { path: string; message: string }[] | undefined;
      }[];
    },
  ): Promise<void> {
    for (const entry of input.history) {
      await tx.campaignDecisionTrace.create({
        data: {
          workspaceId: input.workspaceId,
          campaignId: input.campaignId,
          traceId: `campaign-plan:${input.jobId}`,
          stepType: 'campaign.replan.round',
          actor: PLANNER_ACTOR,
          actorType: 'service',
          decisionType: 'campaign.replan',
          chosenOption: `round:${entry.round}`,
          reasonCode: entry.reasonCode,
          evidence: {
            jobId: input.jobId,
            round: entry.round,
            ...(entry.issues !== undefined ? { issues: entry.issues } : {}),
          } as unknown as Prisma.InputJsonValue,
        },
      });
    }
  }

  private toView(job: {
    id: string;
    campaignId: string;
    state: string;
    objective: string;
    error: string | null;
    issues: Prisma.JsonValue | null;
    replanHistory: Prisma.JsonValue | null;
    planHash: string | null;
    revisionId: string | null;
    createdAt: Date;
    updatedAt: Date;
    recovery?: Prisma.CampaignPlanJobRecoveryGetPayload<{ select: typeof planRecoveryView }> | null;
  }): CampaignPlanJobView {
    return {
      id: job.id,
      campaignId: job.campaignId,
      state: job.state,
      objective: job.objective,
      error: job.error,
      issues: job.issues,
      replanHistory: job.replanHistory ?? null,
      planHash: job.planHash,
      revisionId: job.revisionId,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      recovery: job.recovery ? {
        disposedAt: job.recovery.disposedAt,
        queuedForOps: job.recovery.responsibleUserId === null,
        lateSuccessAt: job.recovery.lateSuccessAt,
        lateFailureAt: job.recovery.lateFailureAt ?? job.recovery.lateFailureEventAt,
      } : null,
    };
  }

  /** POST /api/campaigns/:campaignId/plan-drafts（admin）。同 campaign 同时只允许一个活跃 job。 */
  async createPlanDraft(
    tenant: CampaignTenant,
    campaignId: string,
    body: unknown,
  ): Promise<CampaignPlanJobView> {
    if (!UUID_RE.test(campaignId)) campaignNotFound();
    const parsed = createJobBody.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        error: { code: 'VALIDATION_ERROR', message: '规划参数不合法' },
      });
    }
    const { jobId, job } = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const campaign = await tx.campaign.findFirst({
        where: { id: campaignId, workspaceId: tenant.workspaceId },
      });
      if (!campaign) campaignNotFound();
      const objective = parsed.data.objective ?? campaign.objective.trim();
      if (objective.length === 0) {
        throw new BadRequestException({
          error: { code: 'VALIDATION_ERROR', message: 'objective 必填' },
        });
      }

      const nextJobId = randomUUID();
      try {
        const createdJob = await tx.campaignPlanJob.create({
          data: {
            id: nextJobId,
            workspaceId: tenant.workspaceId,
            campaignId,
            state: 'PENDING',
            objective,
            ...(parsed.data.icpId !== undefined ? { icpId: parsed.data.icpId } : {}),
            engineRunRef: `campaign-plan-${nextJobId}`,
            createdBy: tenant.userId,
            updatedAt: await plannerDbNow(tx),
          },
        });
        return { jobId: nextJobId, job: createdJob };
      } catch (error) {
        // 部分唯一索引 (campaign_id) WHERE state IN ('PENDING','RUNNING') → Prisma P2002。
        if (
          error &&
          typeof error === 'object' &&
          (error as { code?: unknown }).code === 'P2002'
        ) {
          stateConflict('CAMPAIGN_PLAN_JOB_ACTIVE', '该 Campaign 已有进行中的规划 job');
        }
        throw error;
      }
    });
    const objective = job.objective;

    let accepted = true;
    try {
      await this.engine.trigger({
        workspaceId: tenant.workspaceId,
        campaignId,
        jobId,
        objective,
        ...(parsed.data.icpId !== undefined ? { icpId: parsed.data.icpId } : {}),
        audienceSizeCap: Math.min(
          parsed.data.audienceSizeCap ?? this.config.CAMPAIGN_AUDIENCE_SIZE_CAP_MAX,
          this.config.CAMPAIGN_AUDIENCE_SIZE_CAP_MAX,
        ),
        ...(parsed.data.maxReplans !== undefined ? { maxReplans: parsed.data.maxReplans } : {}),
      });
    } catch (error) {
      // A timeout or 5xx may have lost the response after dispatch. Keep waiting.
      if (error instanceof BadGatewayException) {
        accepted = false;
      } else {
        await this.prisma
          .withWorkspace(tenant.workspaceId, (tx) =>
            tx.campaignPlanJob.updateMany({
              where: { id: jobId, workspaceId: tenant.workspaceId, state: 'PENDING' },
              data: {
                state: 'FAILED',
                error: 'CAMPAIGN_PLAN_TRIGGER_FAILED',
                issues: [
                  { path: '', message: '引擎触发失败，请重试' },
                ] as unknown as Prisma.InputJsonValue,
              },
            }),
          )
          .catch(() => undefined);
        throw error;
      }
    }

    const created = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await tx.campaignPlanJob.updateMany({
        where: { id: jobId, workspaceId: tenant.workspaceId, state: 'PENDING' },
        data: { state: accepted ? 'RUNNING' : 'PENDING', updatedAt: await plannerDbNow(tx) },
      });
      return tx.campaignPlanJob.findFirst({
        where: { id: jobId, workspaceId: tenant.workspaceId },
        include: { recovery: { select: planRecoveryView } },
      });
    });
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'campaign.plan_job.created',
      target: `campaign/${campaignId}`,
      detail: { jobId },
    });
    return this.toView(created ?? job);
  }

  /** GET /api/campaigns/:campaignId/plan-drafts/:jobId（轮询；跨租户 404）。 */
  async getPlanJob(
    tenant: CampaignTenant,
    campaignId: string,
    jobId: string,
  ): Promise<CampaignPlanJobView> {
    if (!UUID_RE.test(campaignId) || !UUID_RE.test(jobId)) jobNotFound();
    const job = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.campaignPlanJob.findFirst({
        where: { id: jobId, campaignId, workspaceId: tenant.workspaceId },
        include: { recovery: { select: planRecoveryView } },
      }),
    );
    if (!job) jobNotFound();
    return this.toView(job);
  }

  async getLatestPlanJob(tenant: CampaignTenant, campaignId: string): Promise<CampaignPlanJobView | null> {
    if (!UUID_RE.test(campaignId)) campaignNotFound();
    return this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const where = { campaignId, workspaceId: tenant.workspaceId };
      const job = await tx.campaignPlanJob.findFirst({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: { recovery: { select: planRecoveryView } },
      });
      if (job) return this.toView(job);
      const campaign = await tx.campaign.findFirst({
        where: { id: campaignId, workspaceId: tenant.workspaceId },
        select: { id: true },
      });
      if (!campaign) campaignNotFound();
      return null;
    });
  }

  /**
   * 内部回调：引擎交付原始 CampaignPlan（服务身份）。
   * 幂等：job 已 SUCCEEDED 且 (jobId, plan_hash) 相同 → 返回已存在 revision；
   * 相同 job 不同 plan_hash → 409。校验失败 → 400 CAMPAIGN_PLAN_INVALID（issues 供引擎落 job）。
   */
  async completePlanJob(input: unknown): Promise<{
    revisionId: string;
    revisionNo: number;
    planHash: string;
    state: string;
    idempotent: boolean;
  }> {
    const parsed = completeBody.safeParse(input);
    if (!parsed.success) {
      throw new BadRequestException({
        error: { code: 'CAMPAIGN_PLAN_JOB_REPORT_INVALID', message: '回调参数不合法' },
      });
    }
    const { jobId, workspaceId, campaignId, plan } = parsed.data;
    const replanHistory = parsed.data.replanHistory;
    const { plan: validated, planHash } = this.campaigns.validateRevisionPlan(plan);

    const result = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      await lockFollowupProjection(tx, workspaceId);
      const existing = await tx.campaignPlanJob.findFirst({
        where: { id: jobId, workspaceId, campaignId },
        include: { recovery: { select: { jobId: true } } },
      });
      if (!existing) jobNotFound();
      if (existing.recovery && existing.state === 'NEEDS_HUMAN' && existing.error === PLANNER_CALLBACK_OVERDUE) {
        await recordLatePlannerResult(tx, workspaceId, jobId, { kind: 'success', planHash });
        return { kind: 'late' } as const;
      }
      if (existing.state === 'SUCCEEDED') {
        if (existing.planHash === planHash && existing.revisionId) {
          const revision = await tx.campaignRevision.findFirst({
            where: { id: existing.revisionId, workspaceId },
          });
          if (revision) {
            return {
              kind: 'idempotent' as const,
              revisionId: revision.id,
              revisionNo: revision.revisionNo,
              planHash,
              state: revision.state,
              idempotent: true,
            };
          }
        }
        stateConflict('CAMPAIGN_PLAN_JOB_CONFLICT', 'job 已完成且计划不同');
      }
      if (existing.state === 'FAILED' || existing.state === 'NEEDS_HUMAN') {
        stateConflict('CAMPAIGN_PLAN_JOB_CONFLICT', 'job 已终结');
      }
      const created = await this.campaigns.createRevisionRecord(tx, {
        workspaceId,
        campaignId,
        actorId: PLANNER_ACTOR,
        actorType: 'service',
        plan: validated,
        planHash,
        reasonCode: 'PLANNER_DRAFT_VALIDATED',
      });
      if (replanHistory !== undefined && replanHistory.length > 0) {
        await this.writeReplanTraces(tx, {
          workspaceId,
          campaignId,
          jobId,
          history: replanHistory,
        });
      }
      const updated = await tx.campaignPlanJob.updateMany({
        where: { id: jobId, workspaceId, state: { in: ['PENDING', 'RUNNING'] } },
        data: {
          state: 'SUCCEEDED',
          planHash,
          revisionId: created.id,
          ...(replanHistory !== undefined
            ? { replanHistory: replanHistory as unknown as Prisma.InputJsonValue }
            : {}),
        },
      });
      if (updated.count !== 1) {
        throw new ConflictException({
          error: { code: 'CAMPAIGN_PLAN_JOB_CONFLICT', message: 'job 状态已变化' },
        });
      }
      return { kind: 'created', revision: created } as const;
    });
    if (result.kind === 'late') {
      stateConflict('CAMPAIGN_PLAN_JOB_CONFLICT', '规划等待已结束，迟到结果已登记待人工核对');
    }
    if (result.kind === 'idempotent') {
      const { kind: _kind, ...revision } = result;
      return revision;
    }
    const revision = result.revision;

    await this.audit.record({
      realm: 'service',
      actorId: PLANNER_ACTOR,
      workspaceId,
      action: 'campaign.revision.created',
      target: `campaign/${campaignId}`,
      detail: { revisionId: revision.id, planHash, revisionNo: revision.revisionNo, jobId },
    });
    return {
      revisionId: revision.id,
      revisionNo: revision.revisionNo,
      planHash,
      state: revision.state,
      idempotent: false,
    };
  }

  /**
   * 内部回写：引擎把 job 置终态 FAILED 或 NEEDS_HUMAN（闭集错误码 + 有界 issues + 逐轮历史）。
   * 幂等：已同态且同错误码 → 200 no-op；已终结且状态不同 → 409。
   */
  async reportJobFailure(jobId: string, input: unknown): Promise<CampaignPlanJobView> {
    if (!UUID_RE.test(jobId)) jobNotFound();
    const parsed = jobFailureBody.safeParse(input);
    if (!parsed.success) {
      throw new BadRequestException({
        error: { code: 'CAMPAIGN_PLAN_JOB_REPORT_INVALID', message: '回写参数不合法' },
      });
    }
    const { workspaceId, error, issues } = parsed.data;
    const targetState = parsed.data.state;
    const replanHistory = parsed.data.replanHistory;
    const { job, updatedCount, raced, refreshed } = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      await lockFollowupProjection(tx, workspaceId);
      const found = await tx.campaignPlanJob.findFirst({
        where: { id: jobId, workspaceId },
        include: { recovery: { select: planRecoveryView } },
      });
      if (!found) jobNotFound();
      if (found.state === 'SUCCEEDED') {
        stateConflict('CAMPAIGN_PLAN_JOB_CONFLICT', 'job 已完成，不能再回写失败');
      }
      if (found.recovery && found.state === 'NEEDS_HUMAN' && found.error === PLANNER_CALLBACK_OVERDUE) {
        await recordLatePlannerResult(tx, workspaceId, jobId, { kind: 'failure', error });
        const recorded = await tx.campaignPlanJob.findFirstOrThrow({
          where: { id: jobId, workspaceId },
          include: { recovery: { select: planRecoveryView } },
        });
        return { job: recorded, updatedCount: 0, raced: null, refreshed: null };
      }
      if (found.state === 'FAILED' || found.state === 'NEEDS_HUMAN') {
        if (found.state === targetState && found.error === error) {
          return { job: found, updatedCount: 0, raced: found, refreshed: found };
        }
        stateConflict('CAMPAIGN_PLAN_JOB_CONFLICT', 'job 已终结且终态不同');
      }
      const result = await tx.campaignPlanJob.updateMany({
        where: { id: jobId, workspaceId, state: { in: ['PENDING', 'RUNNING'] } },
        data: {
          state: targetState,
          error,
          ...(issues !== undefined
            ? { issues: issues as unknown as Prisma.InputJsonValue }
            : {}),
          ...(replanHistory !== undefined
            ? { replanHistory: replanHistory as unknown as Prisma.InputJsonValue }
            : {}),
        },
      });
      if (result.count === 1 && replanHistory !== undefined && replanHistory.length > 0) {
        await this.writeReplanTraces(tx, {
          workspaceId,
          campaignId: found.campaignId,
          jobId,
          history: replanHistory,
        });
      }
      if (result.count !== 1) {
        const racedRow = await tx.campaignPlanJob.findFirst({
          where: { id: jobId, workspaceId },
        });
        return { job: found, updatedCount: result.count, raced: racedRow, refreshed: null };
      }
      const nextRefreshed = await tx.campaignPlanJob.findFirst({
        where: { id: jobId, workspaceId },
      });
      return { job: found, updatedCount: result.count, raced: null, refreshed: nextRefreshed };
    });
    if (job.state === 'FAILED' || job.state === 'NEEDS_HUMAN') {
      return this.toView(job);
    }
    if (updatedCount !== 1) {
      if (raced?.state === targetState && raced.error === error) return this.toView(raced);
      stateConflict('CAMPAIGN_PLAN_JOB_CONFLICT', 'job 状态已变化');
    }
    await this.audit.record({
      realm: 'service',
      actorId: PLANNER_ACTOR,
      workspaceId,
      action:
        targetState === 'NEEDS_HUMAN'
          ? 'campaign.plan_job.needs_human'
          : 'campaign.plan_job.failed',
      target: `campaign/${job.campaignId}`,
      detail: { jobId, error },
    });
    if (!refreshed) jobNotFound();
    return this.toView(refreshed);
  }
}
