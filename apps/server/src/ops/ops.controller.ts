import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Optional,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { PrismaService } from '../shared/prisma.service.js';
import { OpsGuard, type OpsRequest } from './ops.guard.js';
import { OpsChannelsService } from './ops-channels.service.js';
import { OpsAlertsService } from './ops-alerts.service.js';
import { OpsCampaignMetricsService } from './ops-campaign-metrics.service.js';
import { OpsWorkspacePurgeService } from './ops-workspace-purge.service.js';
import { OpsWorkspacePurgePolicy } from './ops-workspace-purge-policy.service.js';
import { OpsService } from './ops.service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AUDIT_REALMS = new Set(['ops', 'tenant', 'service']);
const DAY_MS = 24 * 60 * 60 * 1000;

@Controller('api/ops')
@UseGuards(OpsGuard)
export class OpsController {
  constructor(
    private readonly ops: OpsService,
    private readonly opsChannels: OpsChannelsService,
    private readonly campaignMetrics: OpsCampaignMetricsService,
    private readonly purgePolicy: OpsWorkspacePurgePolicy,
    private readonly prisma: PrismaService,
    @Optional() private readonly workspacePurge?: OpsWorkspacePurgeService,
    @Optional() private readonly opsAlerts?: OpsAlertsService,
  ) {}

  @Get('overview')
  overview() {
    return this.ops.overview();
  }

  /** 5 项生产不可静默自动告警（制裁新鲜度 / 外发熔断 / 富集供应商异常 / 钱包滞留预占 / 引擎与队列健康）。 */
  @Get('alerts')
  alerts() {
    if (!this.opsAlerts) {
      throw new ServiceUnavailableException({
        error: { code: 'OPS_ALERTS_UNAVAILABLE', message: '运维告警服务未装配' },
      });
    }
    return this.opsAlerts.evaluate();
  }

  @Get('workspaces/:workspaceId/campaign-plan-recoveries')
  async plannerRecoveryQueue(
    @Param('workspaceId') workspaceId: string,
    @Query('jobId') jobId?: string,
    @Query('after') after?: string,
  ) {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!uuid.test(workspaceId) ||
        (jobId !== undefined && (typeof jobId !== 'string' || !uuid.test(jobId))) ||
        (after !== undefined && (typeof after !== 'string' || !uuid.test(after) || jobId !== undefined))) {
      throw new BadRequestException({ error: { code: 'PLANNER_RECOVERY_INVALID_FILTER' } });
    }
    const pageSize = 25;
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      const anchor = after ? await tx.campaignPlanJobRecovery.findFirst({
        where: { workspaceId, jobId: after, responsibleUserId: null },
        select: { disposedAt: true, jobId: true },
      }) : null;
      if (after && !anchor) {
        throw new BadRequestException({ error: { code: 'PLANNER_RECOVERY_INVALID_FILTER' } });
      }
      const rows = await tx.campaignPlanJobRecovery.findMany({
        where: {
          workspaceId,
          ...(jobId ? { jobId } : { responsibleUserId: null }),
          ...(anchor ? {
            OR: [
              { disposedAt: { lt: anchor.disposedAt } },
              { disposedAt: anchor.disposedAt, jobId: { lt: anchor.jobId } },
            ],
          } : {}),
        },
        orderBy: [{ disposedAt: 'desc' }, { jobId: 'desc' }],
        take: pageSize + 1,
      });
      const items = rows.slice(0, pageSize);
      return { items, next: rows.length > pageSize ? items.at(-1)?.jobId ?? null : null };
    });
  }

  /**
   * M2.2 Campaign 指标（设计 §5）：审批通过率 / 每通过计划成本 / 人工修改距离 / 重规划轮次分布。
   * 只读、ops 专属（OpsGuard 之后），租户接口不可达。窗口缺省近 28 天，最长 365 天。
   */
  @Get('campaign-metrics')
  async campaignMetricsQuery(@Query() query: Record<string, unknown>) {
    const to = typeof query.to === 'string' ? new Date(query.to) : new Date();
    const from = typeof query.from === 'string' ? new Date(query.from) : new Date(to.getTime() - 28 * DAY_MS);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) {
      throw new BadRequestException({ error: { code: 'OPS_CAMPAIGN_METRICS_INVALID_FILTERS' } });
    }
    if (to.getTime() - from.getTime() > 365 * DAY_MS) {
      throw new BadRequestException({ error: { code: 'OPS_CAMPAIGN_METRICS_INVALID_FILTERS' } });
    }
    const workspaceId = typeof query.workspaceId === 'string' ? query.workspaceId : undefined;
    if (workspaceId !== undefined && !UUID_RE.test(workspaceId)) {
      throw new BadRequestException({ error: { code: 'OPS_CAMPAIGN_METRICS_INVALID_FILTERS' } });
    }
    return {
      metrics: await this.campaignMetrics.campaignMetrics({
        from,
        to,
        ...(workspaceId !== undefined ? { workspaceId } : {}),
      }),
    };
  }

  // GET /probe 已移除:概览内部直接调用 service.probe(),无页面/脚本使用该 HTTP 路由(2026-11-03 清理)。

  @Get('providers')
  async providers() {
    return { providers: await this.ops.providers() };
  }

  @Post('providers/:key/status')
  @HttpCode(200)
  async providerStatus(@Param('key') key: string, @Body() body: Record<string, unknown>, @Req() req: OpsRequest) {
    const status = typeof body.status === 'string' ? body.status : '';
    return { data: await this.ops.setProviderStatus(key, status, req.opsUser!.id) };
  }

  /** 平台渠道数据源（P3）：注册/治理/启停/试跑只属于运营台，经 saas-ops 引擎身份落库。 */
  @Get('channels')
  async channels(@Req() req: OpsRequest) {
    return { channels: await this.opsChannels.list(req.opsUser!.id) };
  }

  @Post('channels')
  @HttpCode(201)
  async createChannel(@Body() body: unknown, @Req() req: OpsRequest) {
    return { data: await this.opsChannels.create(req.opsUser!.id, body) };
  }

  @Patch('channels/:id')
  async updateChannel(@Param('id') id: string, @Body() body: unknown, @Req() req: OpsRequest) {
    return { data: await this.opsChannels.patch(req.opsUser!.id, id, body) };
  }

  /** v3.0：渠道详情（manifest + 健康摘要 + 密钥已配置/未配置）。 */
  @Get('channels/:id')
  async channelDetail(@Param('id') id: string, @Req() req: OpsRequest) {
    return { data: await this.opsChannels.detail(req.opsUser!.id, id) };
  }

  /** v3.0 保存即测试（probe）。 */
  @Post('channels/:id/test')
  @HttpCode(200)
  async testChannel(@Param('id') id: string, @Req() req: OpsRequest) {
    return { data: await this.opsChannels.test(req.opsUser!.id, id) };
  }

  @Get('channels/:id/records')
  async channelRecords(
    @Param('id') id: string,
    @Query('limit') limit: string | undefined,
    @Query('reviewStatus') reviewStatus: string | undefined,
    @Req() req: OpsRequest,
  ) {
    return { data: await this.opsChannels.records(req.opsUser!.id, id, limit, reviewStatus) };
  }

  @Post('channels/:id/records/review')
  @HttpCode(200)
  async reviewChannelRecords(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: OpsRequest,
  ) {
    return { data: await this.opsChannels.reviewRecords(req.opsUser!.id, id, body) };
  }

  @Get('sources')
  async sources(
    @Query('status') status?: string,
    @Query('q') q?: string,
    @Query('limit') limit?: string,
  ) {
    return { sources: await this.ops.sources({ status, q, limit: Number(limit) || undefined }) };
  }

  @Get('sources/:id')
  source(@Param('id') id: string) {
    return this.ops.source(id);
  }

  @Post('sources')
  @HttpCode(201)
  async createSource(@Body() body: unknown, @Req() req: OpsRequest) {
    return { data: await this.ops.createSource(body, req.opsUser!.id) };
  }

  @Patch('sources/:id')
  async updateSource(@Param('id') id: string, @Body() body: unknown, @Req() req: OpsRequest) {
    return { data: await this.ops.updateSource(id, body, req.opsUser!.id) };
  }

  @Post('sources/:id/status')
  @HttpCode(200)
  async sourceStatus(@Param('id') id: string, @Body() body: Record<string, unknown>, @Req() req: OpsRequest) {
    const status = typeof body.status === 'string' ? body.status : '';
    return { data: await this.ops.setSourceStatus(id, status, req.opsUser!.id) };
  }

  @Delete('sources/:id')
  async deleteSource(@Param('id') id: string, @Req() req: OpsRequest) {
    return { data: await this.ops.deleteSource(id, req.opsUser!.id) };
  }

  @Post('workspaces/:id/status')
  @HttpCode(200)
  async workspaceStatus(@Param('id') id: string, @Body() body: Record<string, unknown>, @Req() req: OpsRequest) {
    const status = typeof body.status === 'string' ? body.status : '';
    const note = typeof body.note === 'string' ? body.note : undefined;
    return { data: await this.ops.setWorkspaceStatus(id, status, req.opsUser!.id, note) };
  }

  @Get('workspaces')
  async workspaces() {
    return { workspaces: await this.ops.workspaces() };
  }

  @Get('reconcile/workspaces')
  async reconcileWorkspaces() {
    return { data: await this.ops.reconcileWorkspaces() };
  }

  @Get('workspaces/:id/detail')
  async workspaceDetail(@Param('id') id: string) {
    return { data: await this.ops.workspaceDetail(id) };
  }

  @Get('workspaces/:id/followup-class')
  async getWorkspaceFollowupClass(@Param('id') id: string) {
    return { data: await this.ops.getWorkspaceFollowupClass(id) };
  }

  @Put('workspaces/:id/followup-class')
  async updateWorkspaceFollowupClass(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: OpsRequest,
  ) {
    return { data: await this.ops.updateWorkspaceFollowupClass(id, body, req.opsUser!.id) };
  }

  @Get('workspaces/:id/storage-quota')
  async getWorkspaceStorageQuota(@Param('id') id: string) {
    return { data: await this.ops.getWorkspaceStorageQuota(id) };
  }

  @Put('workspaces/:id/storage-quota')
  async updateWorkspaceStorageQuota(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: OpsRequest,
  ) {
    return { data: await this.ops.updateWorkspaceStorageQuota(id, body, req.opsUser!.id) };
  }

  @Get('workspaces/:id/purge')
  async getWorkspacePurgeReceipt(@Param('id') id: string) {
    if (!this.workspacePurge) {
      throw new ServiceUnavailableException({
        error: { code: 'WORKSPACE_PURGE_NOT_CONFIGURED', message: '工作空间物理清理服务未就绪' },
      });
    }
    return { data: await this.workspacePurge.getPurgeReceipt(id) };
  }

  @Get('workspaces/:id/purge/eligibility')
  async getPurgeEligibility(@Param('id') id: string, @Req() req: OpsRequest) {
    return { data: await this.purgePolicy.eligibility(id, req.opsUser!.id) };
  }

  @Post('workspaces/:id/purge/approvals')
  async requestPurgeApproval(@Param('id') id: string, @Body() body: unknown, @Req() req: OpsRequest) {
    return { data: await this.purgePolicy.requestApproval(id, req.opsUser!.id, body) };
  }

  @Post('workspaces/:id/purge/approvals/:approvalId/approve')
  @HttpCode(200)
  async approvePurgeException(@Param('id') id: string, @Param('approvalId') approvalId: string, @Req() req: OpsRequest) {
    return { data: await this.purgePolicy.approve(id, approvalId, req.opsUser!.id) };
  }

  @Post('workspaces/:id/purge')
  @HttpCode(202)
  async purgeWorkspace(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: OpsRequest,
  ) {
    if (!this.workspacePurge) {
      throw new ServiceUnavailableException({
        error: { code: 'WORKSPACE_PURGE_NOT_CONFIGURED', message: '工作空间物理清理服务未就绪' },
      });
    }
    return { data: await this.workspacePurge.purgeWorkspace(id, body, req.opsUser!.id) };
  }

  @Get('users')
  async users(@Query('q') q?: string) {
    return { users: await this.ops.users(q) };
  }

  @Post('users/:id/status')
  @HttpCode(200)
  async userStatus(@Param('id') id: string, @Body() body: Record<string, unknown>, @Req() req: OpsRequest) {
    const status = typeof body.status === 'string' ? body.status : '';
    return { data: await this.ops.setUserStatus(id, status, req.opsUser!.id) };
  }

  @Get('workspaces/:id/runs')
  async runs(@Param('id') id: string) {
    return { runs: await this.ops.runs(id) };
  }

  @Get('workspaces/:id/leads')
  async leads(@Param('id') id: string) {
    return { leads: await this.ops.leads(id) };
  }

  @Get('workspaces/:id/outbox')
  async outbox(@Param('id') id: string) {
    return { outbox: await this.ops.outbox(id) };
  }

  @Get('workspaces/:id/provider-attribution')
  async providerAttribution(@Param('id') id: string) {
    return { providers: await this.ops.providerAttribution(id) };
  }
  /** M2 步 10：候选批次（qualify 每批一条 CandidateBatchCompleted 的事件投影）。 */
  @Get('workspaces/:id/candidate-batches')
  async candidateBatches(@Param('id') id: string, @Query('limit') limit?: string) {
    return { batches: await this.ops.candidateBatches(id, { limit: Number(limit) || undefined }) };
  }

  @Get('workspaces/:id/traces')
  async traces(@Param('id') id: string, @Query('status') status?: string, @Query('limit') limit?: string) {
    return { traces: await this.ops.traces(id, { status, limit: Number(limit) || undefined }) };
  }

  @Get('fetches')
  async fetches(@Query('status') status?: string, @Query('limit') limit?: string) {
    return { fetches: await this.ops.fetches({ status, limit: Number(limit) || undefined }) };
  }

  @Get('changes')
  async changes(@Query('type') type?: string, @Query('limit') limit?: string) {
    return { changes: await this.ops.changes({ type, limit: Number(limit) || undefined }) };
  }

  @Get('export/sources')
  async exportSources(@Res() res: Response, @Req() req: OpsRequest, @Query('status') status?: string) {
    const { csv, filename } = await this.ops.exportSources(req.opsUser!.id, status);
    sendCsv(res, csv, filename);
  }

  @Get('export/fetches')
  async exportFetches(@Res() res: Response, @Req() req: OpsRequest, @Query('status') status?: string) {
    const { csv, filename } = await this.ops.exportFetches(req.opsUser!.id, status);
    sendCsv(res, csv, filename);
  }

  @Get('export/entities')
  async exportEntities(
    @Res() res: Response,
    @Req() req: OpsRequest,
    @Query('sourceId') sourceId?: string,
    @Query('search') search?: string,
  ) {
    const { csv, filename } = await this.ops.exportEntities(req.opsUser!.id, sourceId, search);
    sendCsv(res, csv, filename);
  }

  @Get('export/leads')
  async exportLeads(
    @Res() res: Response,
    @Req() req: OpsRequest,
    @Query('workspaceId') workspaceId?: string,
    @Query('queue') queue?: string,
  ) {
    const { csv, filename } = await this.ops.exportLeads(req.opsUser!.id, workspaceId, queue);
    sendCsv(res, csv, filename);
  }

  @Get('audit')
  async audit(
    @Query('limit') limit?: string,
    @Query('workspaceId') workspaceId?: string,
    @Query('realm') realm?: string,
  ) {
    if (workspaceId !== undefined && !UUID_RE.test(workspaceId)) {
      throw new BadRequestException({ error: { code: 'VALIDATION', message: 'workspaceId 必须是 UUID' } });
    }
    if (realm !== undefined && !AUDIT_REALMS.has(realm)) {
      throw new BadRequestException({ error: { code: 'VALIDATION', message: 'realm 必须是 ops | tenant | service' } });
    }
    return {
      entries: await this.ops.auditLog(Number(limit) || 100, {
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(realm !== undefined ? { realm: realm as 'ops' | 'tenant' | 'service' } : {}),
      }),
    };
  }

  @Get('schedules')
  async schedules() {
    return this.ops.schedules();
  }

  @Get('workflows')
  async workflows(@Query('status') status?: string, @Query('limit') limit?: string) {
    return { workflows: await this.ops.workflows(status, Number(limit) || 50) };
  }

  @Post('schedules')
  @HttpCode(201)
  async createSchedule(@Body() body: Record<string, unknown>, @Req() req: OpsRequest) {
    const scheduleId = typeof body.scheduleId === 'string' ? body.scheduleId.trim() : '';
    const workflowType = typeof body.workflowType === 'string' ? body.workflowType.trim() : '';
    const intervalMinutes = Number(body.intervalMinutes);
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(scheduleId) || !workflowType || !Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 525600) {
      throw new BadRequestException({ error: { code: 'VALIDATION', message: 'scheduleId/workflowType/intervalMinutes 不合法' } });
    }
    return {
      data: await this.ops.createSchedule(
        { scheduleId, workflowType, intervalMinutes, ...(typeof body.note === 'string' ? { note: body.note.slice(0, 200) } : {}) },
        req.opsUser!.id,
      ),
    };
  }

  @Post('schedules/:id/pause')
  @HttpCode(200)
  async pauseSchedule(@Param('id') id: string, @Body() body: Record<string, unknown>, @Req() req: OpsRequest) {
    return { data: await this.ops.pauseSchedule(id, typeof body.note === 'string' ? body.note.slice(0, 200) : undefined, req.opsUser!.id) };
  }

  @Post('schedules/:id/unpause')
  @HttpCode(200)
  async unpauseSchedule(@Param('id') id: string, @Req() req: OpsRequest) {
    return { data: await this.ops.unpauseSchedule(id, req.opsUser!.id) };
  }

  @Post('schedules/:id/trigger')
  @HttpCode(200)
  async triggerSchedule(@Param('id') id: string, @Req() req: OpsRequest) {
    return { data: await this.ops.triggerSchedule(id, req.opsUser!.id) };
  }

  @Delete('schedules/:id')
  async deleteSchedule(@Param('id') id: string, @Req() req: OpsRequest) {
    return { data: await this.ops.deleteSchedule(id, req.opsUser!.id) };
  }
}

function sendCsv(res: Response, csv: string, filename: string): void {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(csv);
}
