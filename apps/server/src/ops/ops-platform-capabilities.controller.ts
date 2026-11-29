import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { OpsGuard, type OpsRequest } from './ops.guard.js';
import { OpsPlatformCapabilitiesService } from './ops-platform-capabilities.service.js';

/**
 * Wave 3 运营台剩余断联能力 BFF 代理控制器：
 * - 全量受 OpsGuard 保护（未登录/普通租户会话一律 401 fail-closed）；
 * - 透传引擎 ops-agents / metrics/billing-reconciliation / evaluation/* 能力并落 ops 审计。
 */
@Controller('api/ops')
@UseGuards(OpsGuard)
export class OpsPlatformCapabilitiesController {
  constructor(private readonly capabilities: OpsPlatformCapabilitiesService) {}

  @Get('provider-health')
  async providerHealth(
    @Query('workspaceId') workspaceId: string | undefined,
    @Req() req: OpsRequest,
  ) {
    return {
      data: await this.capabilities.getProviderHealth(req.opsUser!.id, workspaceId),
    };
  }

  @Post('provider-health/refresh')
  @HttpCode(200)
  async refreshProviderHealth(
    @Query('workspaceId') queryWorkspaceId: string | undefined,
    @Body() body: unknown,
    @Req() req: OpsRequest,
  ) {
    const bodyWorkspaceId =
      body && typeof body === 'object' && typeof (body as { workspaceId?: unknown }).workspaceId === 'string'
        ? (body as { workspaceId: string }).workspaceId
        : undefined;
    return {
      data: await this.capabilities.refreshProviderHealth(
        req.opsUser!.id,
        queryWorkspaceId ?? bodyWorkspaceId,
      ),
    };
  }

  @Get('ops-agents')
  async listOpsAgents(@Req() req: OpsRequest) {
    return { agents: await this.capabilities.listOpsAgents(req.opsUser!.id) };
  }

  @Patch('ops-agents/:agentKey/status')
  @HttpCode(200)
  async setOpsAgentStatus(
    @Param('agentKey') agentKey: string,
    @Body() body: unknown,
    @Req() req: OpsRequest,
  ) {
    return { data: await this.capabilities.setOpsAgentStatus(req.opsUser!.id, agentKey, body) };
  }

  @Get('metrics/billing-reconciliation')
  async billingReconciliation(
    @Query('workspaceId') workspaceId: string | undefined,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Req() req: OpsRequest,
  ) {
    return {
      data: await this.capabilities.billingReconciliation(req.opsUser!.id, {
        workspaceId,
        from,
        to,
      }),
    };
  }

  @Get('evaluation/sets')
  async listEvaluationSets(@Query('workspaceId') workspaceId: string | undefined) {
    return { data: await this.capabilities.listEvaluationSets(workspaceId ?? '') };
  }

  @Post('evaluation/sets')
  @HttpCode(201)
  async createEvaluationSet(@Body() body: unknown, @Req() req: OpsRequest) {
    return { data: await this.capabilities.createEvaluationSet(req.opsUser!.id, body) };
  }

  @Post('evaluation/sets/:id/labels')
  @HttpCode(201)
  async addEvaluationLabels(
    @Param('id') setId: string,
    @Body() body: unknown,
    @Req() req: OpsRequest,
  ) {
    return { data: await this.capabilities.addEvaluationLabels(req.opsUser!.id, setId, body) };
  }

  @Get('evaluation/sets/:id/report')
  async evaluationReport(
    @Param('id') setId: string,
    @Query('workspaceId') workspaceId: string | undefined,
    @Query('runId') runId: string | undefined,
    @Query('providerKey') providerKey: string | undefined,
    @Query('k') k: string | undefined,
    @Req() req: OpsRequest,
  ) {
    return {
      data: await this.capabilities.evaluationReport(req.opsUser!.id, setId, {
        workspaceId,
        runId,
        providerKey,
        k,
      }),
    };
  }

  @Get('evaluation/coverage')
  async evaluationCoverage(
    @Query('workspaceId') workspaceId: string | undefined,
    @Query('sourceA') sourceA: string | undefined,
    @Query('sourceB') sourceB: string | undefined,
    @Query('region') region: string | undefined,
    @Query('category') category: string | undefined,
    @Req() req: OpsRequest,
  ) {
    return {
      data: await this.capabilities.evaluationCoverage(req.opsUser!.id, {
        workspaceId,
        sourceA,
        sourceB,
        region,
        category,
      }),
    };
  }
}
