import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpException,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import type { TaskRun } from '@prisma/client';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { PrismaService } from '../shared/prisma.service.js';
import { AuditService } from '../shared/audit.service.js';
import { publicErrorCode, rejectionDetails } from '../shared/http-error.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { DiscoveryDispatchService, assertLegacyReplay, legacyRequestHash, lockTaskPlan, requireIdlePlan, requireActiveTask } from './discovery-dispatch.service.js';
import { taskRunStatus, unresolved, validStatus } from './discovery-dispatch-state.js';
import { checkDispatchDeadline, DispatchSessionExpired, EngineHttp } from './engine-http.js';
import { canonicalExecuteBody, deliveryOptions, isManufacturerNetworkRevision } from './routes.js';
import {
  assertLatestSource, assertMoreSource, assertSourceBinding, deliveryTargetOf, discoveryResultVersion,
  DISCOVERY_DELIVERY_TARGETS, estimateDiscoveryRun, parseDiscoveryDeliveryTarget, parseDiscoveryMoreInput, sourceDeliveryTarget,
  type CheckedMoreAction, type DiscoveryMoreAction,
} from './discovery-fee-more.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** 任务与引擎响应均未提供 ICP 时使用的占位 UUID，保留该次寻源的历史记录。 */
const UNSCOPED_TASK_ICP_ID = '00000000-0000-4000-8000-000000000000';
const MAX_TASK_NAME = 200;
type AcquisitionTaskStatus = 'active' | 'paused' | 'archived';
type TaskRunAllocation =
  | { replayed: true; run: Pick<TaskRun, 'id' | 'engineRunId' | 'status'> }
  | { replayed: false; run: TaskRun; previousAttempt: string | null };
const TASK_STATUSES = new Set<AcquisitionTaskStatus>(['active', 'paused', 'archived']);
const ALLOWED_CREATE_FIELDS = new Set(['name', 'icpId']);
const ALLOWED_PATCH_FIELDS = new Set(['name', 'status']);
const CONFIRMATION_ONLY_FIELDS = ['confirmationAttemptId', 'seenScopeDigest', 'action'];
const ALL_CONFIRMATION_FIELDS = ['confirmationId', ...CONFIRMATION_ONLY_FIELDS];
const ALLOWED_TASK_STATUS_TRANSITIONS: Record<AcquisitionTaskStatus, ReadonlySet<AcquisitionTaskStatus>> = {
  active: new Set<AcquisitionTaskStatus>(['active', 'paused', 'archived']),
  paused: new Set<AcquisitionTaskStatus>(['active', 'paused', 'archived']),
  archived: new Set<AcquisitionTaskStatus>(['archived']),
};

function invalid(message: string): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}

interface TaskRow {
  id: string;
  icpId: string | null;
  name: string;
  status: string;
  createdBy: string;
  lastRunAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  _count?: { runs: number };
  runs?: Array<{
    id: string;
    engineRunId: string | null;
    planId?: string | null;
    attempt?: number;
    rerunOf?: string | null;
    dispatchState?: string | null;
    dispatchError?: string | null;
    dispatchRejectionDetails?: unknown;
    dispatchSnapshot?: unknown;
    requestedBy?: string;
    attemptKey?: string | null;
    trigger: string;
    status: string;
    startedAt: Date;
    finishedAt: Date | null;
  }>;
}

function dispatchProblem(run: { dispatchError?: string | null; dispatchRejectionDetails?: unknown }) {
  const dispatchError = publicErrorCode(run.dispatchError) ?? null;
  const details = rejectionDetails(dispatchError ?? '', run.dispatchRejectionDetails);
  return { dispatchError, ...(details ? { details } : {}) };
}

function responseData(body: unknown): Record<string, unknown> | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !('data' in body)) return;
  const data = (body as { data?: unknown }).data;
  return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : undefined;
}

function intentView(row: Pick<TaskRun, 'id' | 'status' | 'dispatchState' | 'engineRunId' | 'dispatchError' | 'dispatchRejectionDetails'>) {
  return { taskRunId: row.id, status: row.status, dispatchState: row.dispatchState, runId: row.engineRunId, ...dispatchProblem(row) };
}

const intentSelect = {
  id: true, status: true, dispatchState: true, engineRunId: true, dispatchError: true, dispatchRejectionDetails: true,
} as const;

const legacyReplaySelect = {
  id: true, engineRunId: true, status: true, planId: true, executionRequestSha256: true,
  dispatchState: true, requestedBy: true, taskId: true, attemptKey: true,
} as const;

function taskView(row: TaskRow, userId: string) {
  const runs = (row.runs ?? []).map((run) => ({
    id: run.id,
    runId: run.engineRunId,
    planId: run.planId ?? null,
    attempt: run.attempt ?? 1,
    rerunOf: run.rerunOf ?? null,
    dispatchState: run.dispatchState ?? null,
    ...(run.requestedBy === userId ? {
      ownRun: true, deliveryTarget: deliveryTargetOf(run.dispatchSnapshot), intentId: run.attemptKey, ...dispatchProblem(run),
    } : {}),
    historicalUnverified: !run.dispatchState && !run.engineRunId,
    trigger: run.trigger,
    status: run.status,
    startedAt: run.startedAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
  }));
  return {
    id: row.id,
    icpId: row.icpId,
    name: row.name,
    status: row.status,
    createdBy: row.createdBy,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    runCount: row._count?.runs ?? runs.length,
    runs,
  };
}

/**
 * Run 2.0（M0②）：挖掘任务对象（AcquisitionTask / TaskRun）。
 *
 * - 任务绑定引擎侧 ICP。每次执行创建一条 TaskRun，经 BFF 调用
 *   `POST /query-plans/:id/execute`，并通过 `taskRef` 传入 taskId 和 taskRunId。
 * - TaskRun.status 镜像引擎 run 状态：事件消费者在 `DiscoveryRunCompleted` 时回写，
 *   未确认受理时保留 RUNNING 等待原任务完成事件，仅确定未发送或被拒绝才写 FAILED。
 */
@Controller('api/tasks')
@UseGuards(TenantGuard)
export class AcquisitionTasksController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly engine: EngineHttp,
    private readonly dispatch: DiscoveryDispatchService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get()
  async list(@Req() req: Request, @Query('icpId') icpId?: string) {
    const tenant = req.tenant!;
    if (icpId !== undefined && !UUID.test(icpId)) invalid('icpId 必须是 UUID');
    const rows = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.acquisitionTask.findMany({
        where: { workspaceId: tenant.workspaceId, ...(icpId ? { icpId } : {}) },
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: {
          runs: { orderBy: { createdAt: 'desc' }, take: 20 },
          _count: { select: { runs: true } },
        },
      }),
    );
    return { data: (rows as unknown as TaskRow[]).map(row => taskView(row, tenant.userId)) };
  }

  /** S-235：工作台服务端精确计数（不依赖列表 take=50 / runs take=20 截断）。 */
  @Get('summary')
  async summary(@Req() req: Request, @Query('icpId') icpId?: string) {
    const tenant = req.tenant!;
    if (icpId !== undefined && !UUID.test(icpId)) invalid('icpId 必须是 UUID');
    const taskWhere = { workspaceId: tenant.workspaceId, ...(icpId ? { icpId } : {}) };
    const counts = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const [totalTasks, activeTasks, totalRuns, runningRuns] = await Promise.all([
        tx.acquisitionTask.count({ where: taskWhere }),
        tx.acquisitionTask.count({ where: { ...taskWhere, status: 'active' } }),
        tx.taskRun.count({
          where: {
            workspaceId: tenant.workspaceId,
            ...(icpId ? { task: { icpId } } : {}),
          },
        }),
        tx.taskRun.count({
          where: {
            workspaceId: tenant.workspaceId,
            status: 'RUNNING',
            ...(icpId ? { task: { icpId } } : {}),
          },
        }),
      ]);
      return { totalTasks, activeTasks, totalRuns, runningRuns };
    });
    return { data: counts };
  }

  @Get(':taskId')
  async getOne(@Req() req: Request, @Param('taskId') taskId: string, @Query('planId') planId?: string) {
    const { workspaceId, userId } = req.tenant!;
    if (!UUID.test(taskId)) invalid('taskId 必须是 UUID');
    if (planId !== undefined && (typeof planId !== 'string' || !UUID.test(planId))) invalid('planId 必须是 UUID');
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      const task = await tx.acquisitionTask.findFirst({
        where: { id: taskId, workspaceId },
        include: {
          runs: { orderBy: { createdAt: 'desc' }, take: 20 },
          _count: { select: { runs: true } },
        },
      });
      if (!task) throw new NotFoundException({ error: { code: 'TASK_NOT_FOUND', message: '任务不存在' } });
      const data = taskView(task as unknown as TaskRow, userId);
      if (!planId) return { data };

      const pending = await tx.taskRun.findFirst({
        where: { workspaceId, taskId, planId, requestedBy: userId,
          attemptKey: { not: null }, dispatchState: { in: unresolved } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { ...intentSelect, attemptKey: true, planId: true },
      });
      return { data: { ...data, pendingIntent: pending
        ? { ...intentView(pending), planId: pending.planId, intentId: pending.attemptKey }
        : null } };
    });
  }

  @Patch(':taskId')
  async update(
    @Req() req: Request,
    @Param('taskId') taskId: string,
    @Body() body: Record<string, unknown>,
  ) {
    const tenant = req.tenant!;
    if (!UUID.test(taskId)) invalid('taskId 必须是 UUID');
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      invalid('请求体必须是 JSON 对象');
    }
    const unknownFields = Object.keys(body).filter((key) => !ALLOWED_PATCH_FIELDS.has(key));
    if (unknownFields.length > 0) {
      invalid(`不允许更新的字段：${unknownFields.join(', ')}`);
    }

    let nextName: string | undefined;
    if (Object.prototype.hasOwnProperty.call(body, 'name') && body.name !== undefined) {
      if (typeof body.name !== 'string') {
        invalid(`name 必须是 1–${MAX_TASK_NAME} 个字符`);
      }
      const trimmed = body.name.trim();
      if (trimmed.length < 1 || trimmed.length > MAX_TASK_NAME) {
        invalid(`name 必须是 1–${MAX_TASK_NAME} 个字符`);
      }
      nextName = trimmed;
    }

    let nextStatus: AcquisitionTaskStatus | undefined;
    if (Object.prototype.hasOwnProperty.call(body, 'status') && body.status !== undefined) {
      if (typeof body.status !== 'string' || !TASK_STATUSES.has(body.status as AcquisitionTaskStatus)) {
        invalid('status 必须是 active、paused 或 archived');
      }
      nextStatus = body.status as AcquisitionTaskStatus;
    }

    if (nextName === undefined && nextStatus === undefined) {
      invalid('至少需要提供 name 或 status');
    }

    const { existing, updated } = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM acquisition_task WHERE workspace_id=${tenant.workspaceId}::uuid AND id=${taskId}::uuid FOR UPDATE`;
      const current = await tx.acquisitionTask.findFirst({
        where: { id: taskId, workspaceId: tenant.workspaceId },
      });
      if (!current) {
        throw new NotFoundException({ error: { code: 'TASK_NOT_FOUND', message: '任务不存在' } });
      }
      if (nextStatus === 'archived' && await tx.taskRun.count({ where: {
        workspaceId: tenant.workspaceId, taskId, dispatchState: { in: unresolved },
      } })) throw new ConflictException({ error: { code: 'DISPATCH_ARCHIVE_BLOCKED' } });
      if (nextStatus !== undefined) {
        const currentStatus = current.status as AcquisitionTaskStatus;
        if (!ALLOWED_TASK_STATUS_TRANSITIONS[currentStatus]?.has(nextStatus)) {
          throw new BadRequestException({
            error: { code: 'INVALID_STATE', message: '已归档的任务不允许恢复或暂停' },
          });
        }
      }
      const data: { name?: string; status?: AcquisitionTaskStatus } = {};
      if (nextName !== undefined) data.name = nextName;
      if (nextStatus !== undefined) data.status = nextStatus;

      const saved = await tx.acquisitionTask.update({
        where: { id: current.id },
        data,
        include: {
          runs: { orderBy: { createdAt: 'desc' }, take: 20 },
          _count: { select: { runs: true } },
        },
      });
      return { existing: current, updated: saved };
    });

    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'acquisition.task.update',
      target: updated.id,
      detail: {
        ...(nextName !== undefined ? { nameChanged: existing.name !== updated.name } : {}),
        ...(nextStatus !== undefined ? { fromStatus: existing.status, toStatus: updated.status } : {}),
      },
    });

    return { data: taskView(updated as unknown as TaskRow, tenant.userId) };
  }

  @Post()
  async create(@Req() req: Request, @Body() body: Record<string, unknown>) {
    const tenant = req.tenant!;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      invalid('请求体必须是 JSON 对象');
    }
    if (Object.keys(body).some((key) => !ALLOWED_CREATE_FIELDS.has(key))) {
      invalid('创建任务只能提供任务名称和关联画像');
    }
    const icpId = body.icpId;
    if (icpId !== undefined && icpId !== null && (typeof icpId !== 'string' || !UUID.test(icpId))) {
      invalid('icpId 必须是 UUID');
    }
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (name.length < 1 || name.length > MAX_TASK_NAME) {
      invalid(`name 必须是 1–${MAX_TASK_NAME} 个字符`);
    }
    const task = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.acquisitionTask.create({
        data: {
          workspaceId: tenant.workspaceId,
          icpId: (icpId as string | null | undefined) ?? null,
          name,
          createdBy: tenant.userId,
        },
      }),
    );
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'acquisition.task.create',
      target: task.id,
      detail: { icpId: task.icpId },
    });
    return { data: taskView({ ...task, runs: [] } as unknown as TaskRow, tenant.userId) };
  }

  @Get(':taskId/dispatch-intents/:attemptId')
  async readIntent(@Req() req: Request, @Param('taskId') taskId: string, @Param('attemptId') attemptId: string) {
    if (!UUID.test(taskId) || !UUID.test(attemptId)) invalid('任务和操作编号必须是 UUID');
    const { workspaceId, userId } = req.tenant!;
    const row = await this.prisma.withWorkspace(workspaceId, tx => tx.taskRun.findFirst({
      where: { workspaceId, taskId, requestedBy: userId, attemptKey: attemptId },
      select: intentSelect,
    }));
    return { data: row ? intentView(row) : null };
  }

  /** Wave2 B2-6c：只读费用/时长预估。绝不调用 execute，也不预留或结算额度。 */
  @Get(':taskId/runs/:taskRunId/estimate')
  async estimateMore(
    @Req() req: Request,
    @Param('taskId') taskId: string,
    @Param('taskRunId') taskRunId: string,
    @Query('deliveryTarget') deliveryTargetInput?: string,
  ) {
    if (!UUID.test(taskId) || !UUID.test(taskRunId)) invalid('任务和运行编号必须是 UUID');
    const requested = deliveryTargetInput === undefined ? undefined : parseDiscoveryDeliveryTarget(deliveryTargetInput);
    const tenant = req.tenant!;
    const run = await this.prisma.withWorkspace(tenant.workspaceId, (tx) => tx.taskRun.findFirst({
      where: { workspaceId: tenant.workspaceId, taskId, id: taskRunId, requestedBy: tenant.userId, task: { status: 'active' } },
      select: { id: true, planId: true, engineRunId: true, status: true, startedAt: true, finishedAt: true, dispatchSnapshot: true },
    }));
    if (!run) throw new NotFoundException({ error: { code: 'DISCOVERY_RUN_NOT_FOUND' } });
    if (!['DONE', 'PARTIAL'].includes(run.status)) {
      throw new ConflictException({ error: { code: 'DISCOVERY_ESTIMATE_REQUIRES_TERMINAL_RUN' } });
    }
    if (!run.planId || !run.engineRunId) throw new ConflictException({ error: { code: 'DISCOVERY_ESTIMATE_UNAVAILABLE' } });
    const [sourceResponse, quoteResponse] = await Promise.all([
      this.engine.call(tenant, 'GET', `/discovery-runs/${run.engineRunId}`, { timeoutMs: 5_000, cache: 'no-store', redirect: 'error' }),
      this.engine.call(tenant, 'GET', `/query-plans/${run.planId}/execution-context`, { timeoutMs: 5_000, cache: 'no-store', redirect: 'error' }),
    ]);
    const source = responseData(sourceResponse.body);
    if (sourceResponse.status !== 200 || !source) throw new ConflictException({ error: { code: 'DISCOVERY_ESTIMATE_UNAVAILABLE' } });
    assertSourceBinding(source, run, taskId);
    const quote = quoteResponse.status === 200 ? responseData(quoteResponse.body) : undefined;
    const stats = source.stats && typeof source.stats === 'object' && !Array.isArray(source.stats)
      ? source.stats as Record<string, unknown> : {};
    const sourceTarget = sourceDeliveryTarget(run.dispatchSnapshot, stats);
    const target = requested ?? (sourceTarget === 1000 ? 'all' : run.status === 'PARTIAL' ? sourceTarget
      : DISCOVERY_DELIVERY_TARGETS[DISCOVERY_DELIVERY_TARGETS.indexOf(sourceTarget) + 1]);
    if (!target) throw new ConflictException({ error: { code: 'DISCOVERY_MORE_TARGET_NOT_GREATER' } });
    const startedAt = run.startedAt.getTime();
    const finishedAt = run.finishedAt?.getTime() ?? (typeof source.completedAt === 'string' ? Date.parse(source.completedAt) : NaN);
    const duration = Number.isFinite(finishedAt) && finishedAt >= startedAt ? Math.ceil((finishedAt - startedAt) / 1000) : null;
    const estimate = estimateDiscoveryRun({
      target,
      engineQuoteCents: quote?.estimatedCostCents ?? stats.estimatedCostCents,
      engineEstimatedVolume: quote?.estimatedVolume ?? stats.estimatedVolume,
      sourceDurationSeconds: duration,
      sourceTarget,
      actualCostCents: stats.actualCostCents ?? stats.costActualCents,
    });
    return { data: { ...estimate, sourceTarget, target, sourceRunId: run.engineRunId, resultVersion: discoveryResultVersion(source) } };
  }

  /** Wave2 B2-6c：显式“再要更多”。绑定源 run、计划和回读结果版本，复用 execute 的幂等键。 */
  @Post(':taskId/runs/:taskRunId/more')
  async more(
    @Req() req: Request,
    @Param('taskId') taskId: string,
    @Param('taskRunId') taskRunId: string,
    @Body() rawInput: Record<string, unknown>,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!UUID.test(taskId) || !UUID.test(taskRunId)) invalid('任务和运行编号必须是 UUID');
    const input = parseDiscoveryMoreInput(rawInput);
    const tenant = req.tenant!;
    if (ALL_CONFIRMATION_FIELDS.some(field => Object.hasOwn(req.query ?? {}, field))) invalid('确认参数必须使用对应的请求入口');
    const action = { ...input, sourceTaskRunId: taskRunId.toLowerCase(), startedAt: new Date() };
    const replay = async () => {
      const prior = await this.dispatch.replayMore(tenant, taskId, action);
      if (prior) res.status(unresolved.includes(prior.data.dispatchState ?? '') ? 202 : 200);
      return prior;
    };
    const prior = await replay();
    if (prior) return prior;
    let checked;
    try {
      checked = await this.checkMoreSource(req, taskId, action);
    } catch (error) {
      // A competing request may have committed while the live source was read.
      const winner = await replay();
      if (winner) return winner;
      throw error;
    }
    const result = await this.dispatchRun(req, taskId, checked.body, res, { ...action, sourceStatus: checked.status });
    return { ...result, more: { sourceRunId: checked.body.resumeRunId, resultVersion: input.resultVersion } };
  }

  private async checkMoreSource(req: Request, taskId: string, input: DiscoveryMoreAction) {
    const tenant = req.tenant!;
    const run = await this.prisma.withWorkspace(tenant.workspaceId, (tx) => tx.taskRun.findFirst({
      where: { workspaceId: tenant.workspaceId, taskId, id: input.sourceTaskRunId, requestedBy: tenant.userId, task: { status: 'active' } },
      select: { id: true, planId: true, engineRunId: true, status: true, dispatchSnapshot: true },
    }));
    if (!run || !run.planId || !run.engineRunId) throw new NotFoundException({ error: { code: 'DISCOVERY_RUN_NOT_FOUND' } });
    const sourceResponse = await this.engine.call(tenant, 'GET', `/discovery-runs/${run.engineRunId}`, { timeoutMs: 5_000, cache: 'no-store', redirect: 'error' });
    const source = responseData(sourceResponse.body);
    if (sourceResponse.status !== 200 || !source) throw new ConflictException({ error: { code: 'DISCOVERY_RESULT_UNAVAILABLE' } });
    const body = run.dispatchSnapshot && typeof run.dispatchSnapshot === 'object' && !Array.isArray(run.dispatchSnapshot)
      ? (run.dispatchSnapshot as Record<string, unknown>).body : undefined;
    const sourceTarget = sourceDeliveryTarget(run.dispatchSnapshot, source.stats);
    const sourceConfirmationId = body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>).confirmationId : undefined;
    const sourceRevision = body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>).manufacturerNetworkRevision : undefined;
    if (sourceRevision !== undefined && !isManufacturerNetworkRevision(sourceRevision)) {
      throw new ConflictException({ error: { code: 'DISCOVERY_MORE_SOURCE_BINDING_INVALID' } });
    }
    assertSourceBinding(source, run, taskId);
    assertMoreSource({
      taskRunStatus: run.status,
      sourceRunId: String(source.id),
      requestedResumeRunId: input.resumeRunId,
      expectedSourceRunId: run.engineRunId,
      expectedResultVersion: discoveryResultVersion(source),
      resultVersion: input.resultVersion,
      sourceTarget,
      requestedTarget: input.deliveryTarget,
    });
    return { status: run.status, body: {
      planId: run.planId,
      attemptId: input.actionId,
      ...(typeof sourceConfirmationId === 'string' && UUID.test(sourceConfirmationId)
        ? { confirmationId: sourceConfirmationId } : {}),
      ...(sourceRevision === undefined ? {} : { manufacturerNetworkRevision: sourceRevision }),
      ...(body && typeof body === 'object' ? deliveryOptions(body as Record<string, unknown>) : {}),
      deliveryTarget: input.deliveryTarget,
      resumeRunId: run.engineRunId,
    } };
  }

  @Get(':taskId/runs/:taskRunId')
  async readRun(@Req() req: Request, @Param('taskId') taskId: string, @Param('taskRunId') taskRunId: string) {
    return { data: await this.dispatch.get(req.tenant!, taskId, taskRunId) };
  }

  @Post(':taskId/runs/:taskRunId/resume')
  async resume(@Req() req: Request, @Param('taskId') taskId: string, @Param('taskRunId') taskRunId: string,
    @Body() input: Record<string, unknown>, @Res({ passthrough: true }) res: Response) {
    const data = await this.dispatch.resume(req.tenant!, taskId, taskRunId, input);
    res.status(unresolved.includes(data.dispatchState ?? '') ? 202 : 200);
    return { data };
  }

  @Post(':taskId/runs')
  async startRun(
    @Req() req: Request,
    @Param('taskId') taskId: string,
    @Body() body: Record<string, unknown>,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (Object.hasOwn(body ?? {}, 'resumeRunId') || Object.hasOwn(req.query ?? {}, 'resumeRunId')) {
      invalid('请从任务历史选择要继续的运行');
    }
    return this.dispatchRun(req, taskId, body, res);
  }

  private async dispatchRun(req: Request, taskId: string, body: Record<string, unknown>, res: Response, more?: CheckedMoreAction) {
    const tenant = req.tenant!;
    if (!UUID.test(taskId)) invalid('taskId 必须是 UUID');
    const planId = typeof body?.planId === 'string' ? body.planId : '';
    if (!UUID.test(planId)) invalid('planId 必须是 UUID');
    if (CONFIRMATION_ONLY_FIELDS.some(field => Object.hasOwn(body, field)) ||
        ALL_CONFIRMATION_FIELDS.some(field => Object.hasOwn(req.query ?? {}, field))) {
      invalid('确认参数必须使用对应的请求入口');
    }
    const confirmationBound = Object.hasOwn(body, 'confirmationId');
    const explicitAttempt = Object.hasOwn(body, 'attemptId');
    const rawAttemptId = explicitAttempt ? body.attemptId : undefined;
    if ((confirmationBound || explicitAttempt) && (typeof rawAttemptId !== 'string' || !UUID.test(rawAttemptId))) {
      invalid('attemptId 必须是 UUID');
    }
    if (confirmationBound && (typeof body.confirmationId !== 'string' || !UUID.test(body.confirmationId))) {
      invalid('confirmationId 必须是 UUID');
    }

    // The legacy fallback allocates in a second transaction. Keep the
    // original request time across the first plan lock and both transactions.
    const startedAt = new Date();
    const managed = await this.dispatch.start(tenant, taskId, planId, body, more);
    if (managed) {
      // Preserve the pre-verification endpoint's narrow 201 response.
      if (managed.replayed && !managed.dispatchState && !this.config.DISCOVERY_DISPATCH_VERIFY_ENABLED &&
          !this.config.DISCOVERY_STRICT_WORKSPACES?.some(id => id.toLowerCase() === tenant.workspaceId.toLowerCase())) {
        return { data: { taskRunId: managed.taskRunId, runId: managed.runId, status: managed.status, replayed: true } };
      }
      res.status(unresolved.includes(managed.dispatchState ?? '') ? 202 : managed.replayed ? 200 : 201);
      return { data: managed };
    }
    if (confirmationBound) throw new ServiceUnavailableException({ error: { code: 'MANAGED_ADMISSION_UNAVAILABLE' } });
    if (this.config.DISCOVERY_STRICT_WORKSPACES?.some(id => id.toLowerCase() === tenant.workspaceId.toLowerCase())) {
      throw new ConflictException({ error: { code: 'CONFIRMATION_REQUIRED' } });
    }

    const task = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.acquisitionTask.findFirst({
        where: { id: taskId, workspaceId: tenant.workspaceId },
      }),
    );
    if (!task) {
      throw new NotFoundException({ error: { code: 'TASK_NOT_FOUND', message: '任务不存在' } });
    }
    // P1 attempt 维度：attemptId 由前端在「用户意图」粒度生成（双击复用同一键）；老客户端不带时，
    // 开关打开则服务端兜底生成一次性 attempt（行为等同现状，但同一计划不再被防重放砖化）。
    // 单一能力语义：任一 attempt 开关打开都视为「引擎镜像已支持 attemptId」——
    // 兼容只启用 ENGINE_DISCOVER_ATTEMPT_ID_ENABLED 的部署。
    const attemptPassthroughEnabled =
      this.config.ENGINE_RETRY_ATTEMPT_ID_ENABLED || this.config.ENGINE_DISCOVER_ATTEMPT_ID_ENABLED ||
      (this.config.ENGINE_MANUFACTURER_NETWORK_ENABLED && isManufacturerNetworkRevision(body?.manufacturerNetworkRevision));
    const attemptId: string | undefined =
      typeof rawAttemptId === 'string'
        ? rawAttemptId
        : attemptPassthroughEnabled
          ? randomUUID()
          : undefined;

    let canonical: ReturnType<typeof canonicalExecuteBody>;
    try {
      canonical = canonicalExecuteBody({ ...body, attemptId }, {
        writeAttemptId: attemptPassthroughEnabled,
        manufacturerNetwork: this.config.ENGINE_MANUFACTURER_NETWORK_ENABLED,
      });
    } catch {
      invalid('当前搜索配置不可用，请刷新后重试');
    }
    requireActiveTask(task.status);
    const allocated = await this.allocateRun(tenant.workspaceId, task.id, planId, tenant.userId, attemptId, canonical, more);
    if (allocated.replayed) {
      const replayed = allocated.run;
      return {
        data: { taskRunId: replayed.id, runId: replayed.engineRunId ?? null, status: replayed.status ?? 'RUNNING', replayed: true },
      };
    }
    const { run, previousAttempt } = allocated;
    const { role, sessionDeadline } = await this.dispatch.authorizeLegacySend(tenant, run, startedAt);

    let response: Awaited<ReturnType<EngineHttp['call']>>;
    try {
      checkDispatchDeadline(sessionDeadline);
      response = await this.engine.call({ ...tenant, role }, 'POST', `/query-plans/${planId}/execute`, {
        redirect: 'error', cache: 'no-store', sessionDeadline,
        body: {
          taskRef: { taskId: task.id, taskRunId: run.id },
          ...canonical,
        },
      });
    } catch (error) {
      if (error instanceof DispatchSessionExpired) return this.dispatch.rejectExpiredSend(run);
      // A transport error does not establish whether execution was admitted.
      // Leave the allocation unbound for the original taskRef completion event.
      throw new HttpException({ error: { code: 'MODEL_UPSTREAM_UNUSABLE', message: '引擎受理结果待核实' } }, 502);
    }

    const upstream = response.body as { error?: { code?: unknown; message?: unknown }; data?: unknown } | null;
    const data = responseData(upstream);
    if (response.status === 409 && upstream && upstream.data === undefined && publicErrorCode(upstream.error?.code)
        && typeof upstream.error?.message === 'string') {
      // The legacy execute contract defines a structured 409 as non-admission.
      // Never overwrite a concurrent completion.
      await this.prisma.withWorkspace(tenant.workspaceId, tx => tx.taskRun.updateMany({
        where: { id: run.id, workspaceId: tenant.workspaceId, dispatchState: null, engineRunId: null, status: 'RUNNING' },
        data: { status: 'FAILED', dispatchError: 'LEGACY_REJECTED', finishedAt: new Date() },
      }));
    }
    if (response.status >= 400) throw this.engine.clientException(response.status, response.body, response.headers);
    if (response.status !== 202 || upstream?.error !== undefined || !data || typeof data.runId !== 'string'
      || !UUID.test(data.runId) || !validStatus(data.status)) {
      throw new HttpException({ error: { code: 'MODEL_UPSTREAM_UNUSABLE', message: '引擎受理结果待核实' } }, 502);
    }

    const engineRunId = data.runId;
    const runStatus = taskRunStatus(data.status);
    const resolvedIcpId =
      task.icpId ??
      (typeof data.icpId === 'string' && UUID.test(data.icpId) ? data.icpId : UNSCOPED_TASK_ICP_ID);
    const persistedStatus = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const attempt = { id: run.id, workspaceId: tenant.workspaceId };
      // A completion event can bind the run and report its outcome while the 202 is in flight.
      await tx.taskRun.updateMany({
        where: { ...attempt, engineRunId: null, status: 'RUNNING' },
        data: { engineRunId, status: runStatus },
      });
      const linkedRun = await tx.taskRun.findUnique({
        where: { ...attempt, engineRunId },
        select: { status: true },
      });
      if (!linkedRun) {
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: '寻源任务不存在' },
        });
      }
      // 无论 task.icpId 是否为空，都登记 discovery_run_link 供寻源历史查询。
      // 不泄露 runId 是否属于其他工作空间，统一返回 404 NOT_FOUND。
      const existingLink = await tx.discoveryRunLink.findFirst({ where: { runId: engineRunId } });
      if (existingLink && existingLink.workspaceId !== tenant.workspaceId) {
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: '寻源任务不存在' },
        });
      }
      if (existingLink) {
        await tx.discoveryRunLink.update({
          where: { runId: engineRunId },
          data: { planId, icpId: resolvedIcpId },
        });
      } else {
        try {
          await tx.discoveryRunLink.create({
            data: {
              runId: engineRunId,
              workspaceId: tenant.workspaceId,
              planId,
              icpId: resolvedIcpId,
            },
          });
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          if (code === 'P2002' || code === '42501') {
            throw new NotFoundException({
              error: { code: 'NOT_FOUND', message: '寻源任务不存在' },
            });
          }
          throw error;
        }
      }
      await tx.acquisitionTask.update({
        where: { id: task.id },
        data: { lastRunAt: new Date() },
      });
      return linkedRun.status;
    });
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'acquisition.task_run.start',
      target: run.id,
      detail: { taskId: task.id, planId, runId: data.runId },
    });

    return {
      data: {
        taskRunId: run.id,
        runId: data.runId,
        status: persistedStatus,
        attempt: run.attempt,
        rerunOf: previousAttempt,
        replayed: false,
      },
    };
  }

  /**
   * 事务内串行化 attempt 取号（锁任务行）：attempt=max+1，rerunOf=同任务同 plan 的上一 TaskRun。
   * 并发双击撞 (taskId, attemptKey) 唯一索引（P2002）时读回赢家行，按重放返回。
   */
  private async allocateRun(
    workspaceId: string,
    taskId: string,
    planId: string,
    requestedBy: string,
    attemptId: string | undefined,
    canonical: ReturnType<typeof canonicalExecuteBody>,
    more?: CheckedMoreAction,
  ): Promise<TaskRunAllocation> {
    const { resumeRunId } = canonical;
    if (resumeRunId && !more) invalid('请从任务历史选择要继续的运行');
    const executionRequestSha256 = legacyRequestHash(planId, canonical);
    try {
      return await this.prisma.withWorkspace(workspaceId, async (tx) => {
        await lockTaskPlan(tx, workspaceId, planId, attemptId);
        if (attemptId && await tx.taskRun.findFirst({ where: { workspaceId, OR: [
          { id: attemptId }, { attemptKey: attemptId, NOT: { taskId } },
        ] }, select: { id: true } })) throw new ConflictException({ error: { code: 'TASK_ATTEMPT_REQUEST_CONFLICT' } });

        await tx.$queryRaw`SELECT id FROM acquisition_task WHERE workspace_id=${workspaceId}::uuid AND id=${taskId}::uuid FOR UPDATE`;
        const task = await tx.acquisitionTask.findFirst({ where: { workspaceId, id: taskId }, select: { status: true } });
        if (!task) throw new NotFoundException({ error: { code: 'TASK_NOT_FOUND' } });
        // A concurrent request may have completed while we waited for the task/intent locks.
        if (attemptId) {
          const existing = await tx.taskRun.findFirst({ where: { workspaceId, taskId, attemptKey: attemptId },
            select: legacyReplaySelect });
          if (existing) {
            assertLegacyReplay(existing, taskId, planId, requestedBy, attemptId, canonical);
            return { replayed: true, run: existing };
          }
        }
        const pending = await tx.taskRun.findFirst({ where: { workspaceId, planId, dispatchState: { in: unresolved } } });
        if (pending) throw new ConflictException({ error: { code: 'DISCOVERY_DISPATCH_PENDING' } });
        requireActiveTask(task.status);
        await requireIdlePlan(tx, workspaceId, planId, requestedBy);
        if (resumeRunId && more) await assertLatestSource(tx, { workspaceId, taskId, planId, requestedBy }, resumeRunId, more, false);
        const last = await tx.taskRun.findFirst({
          where: { taskId },
          orderBy: { attempt: 'desc' },
          select: { attempt: true },
        });
        const previous = await tx.taskRun.findFirst({
          where: { taskId, planId },
          orderBy: { createdAt: 'desc' },
          select: { id: true },
        });
        const created = await tx.taskRun.create({
          data: {
            workspaceId,
            taskId,
            requestedBy,
            trigger: 'manual',
            planId,
            attempt: (last?.attempt ?? 0) + 1,
            ...(attemptId ? { attemptKey: attemptId } : {}),
            ...(executionRequestSha256 ? { executionRequestSha256 } : {}),
            ...(previous ? { rerunOf: previous.id } : {}),
          },
        });
        return { replayed: false, run: created, previousAttempt: previous?.id ?? null };
      }, { requireTopLevel: true });
    } catch (error) {
      if (attemptId && (error as { code?: string } | null)?.code === 'P2002') {
        const replayed = await this.prisma.withWorkspace(workspaceId, (tx) =>
          tx.taskRun.findFirst({
            where: { workspaceId, taskId, attemptKey: attemptId },
            select: legacyReplaySelect,
          }),
        );
        if (replayed) {
          assertLegacyReplay(replayed, taskId, planId, requestedBy, attemptId, canonical);
          return { replayed: true, run: replayed };
        }
      }
      throw error;
    }
  }
}
