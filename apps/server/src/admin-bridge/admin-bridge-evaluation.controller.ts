import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AdminBridgeAction, AdminBridgeGuard, type AdminBridgeRequest } from './admin-bridge.guard.js';
import { AdminBridgeEvaluationService } from './admin-bridge-evaluation.service.js';

@Controller('api/internal/admin-bridge/support/:workspaceId/evaluation')
@UseGuards(AdminBridgeGuard)
export class AdminBridgeEvaluationController {
  constructor(private readonly evaluation: AdminBridgeEvaluationService) {}

  @Get('sets')
  @AdminBridgeAction('evaluation.sets.list')
  @Header('Cache-Control', 'no-store')
  listSets(
    @Param('workspaceId') workspaceIdRaw: string,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
  ) {
    this.evaluation.rejectWorkspaceOverride(query, body);
    const workspaceId = this.evaluation.assertWorkspacePath(workspaceIdRaw);
    return this.evaluation.listSets(workspaceId);
  }

  @Get('runs')
  @AdminBridgeAction('evaluation.runs.list')
  @Header('Cache-Control', 'no-store')
  listRuns(
    @Param('workspaceId') workspaceIdRaw: string,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
  ) {
    this.evaluation.rejectWorkspaceOverride(query, body);
    const workspaceId = this.evaluation.assertWorkspacePath(workspaceIdRaw);
    return this.evaluation.listRuns(workspaceId);
  }

  @Post('sets')
  @HttpCode(201)
  @AdminBridgeAction('evaluation.set.create')
  @Header('Cache-Control', 'no-store')
  createSet(
    @Param('workspaceId') workspaceIdRaw: string,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
    @Req() req: AdminBridgeRequest,
  ) {
    this.evaluation.rejectWorkspaceOverride(query, body);
    const workspaceId = this.evaluation.assertWorkspacePath(workspaceIdRaw);
    return this.evaluation.createSet(req.adminBridge, workspaceId, body);
  }

  @Post('sets/:setId/labels')
  @HttpCode(201)
  @AdminBridgeAction('evaluation.labels.upsert')
  @Header('Cache-Control', 'no-store')
  addLabels(
    @Param('workspaceId') workspaceIdRaw: string,
    @Param('setId') setIdRaw: string,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
    @Req() req: AdminBridgeRequest,
  ) {
    this.evaluation.rejectWorkspaceOverride(query, body);
    const workspaceId = this.evaluation.assertWorkspacePath(workspaceIdRaw);
    const setId = this.evaluation.assertUuidParam(setIdRaw, 'setId');
    return this.evaluation.addLabels(req.adminBridge, workspaceId, setId, body);
  }

  @Get('sets/:setId/report')
  @AdminBridgeAction('evaluation.report.read')
  @Header('Cache-Control', 'no-store')
  report(
    @Param('workspaceId') workspaceIdRaw: string,
    @Param('setId') setIdRaw: string,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
    @Req() req: AdminBridgeRequest,
  ) {
    this.evaluation.rejectWorkspaceOverride(query, body);
    const workspaceId = this.evaluation.assertWorkspacePath(workspaceIdRaw);
    const setId = this.evaluation.assertUuidParam(setIdRaw, 'setId');
    return this.evaluation.report(req.adminBridge, workspaceId, setId, query);
  }

  @Post('coverage')
  @HttpCode(200)
  @AdminBridgeAction('evaluation.coverage.compute')
  @Header('Cache-Control', 'no-store')
  computeCoverage(
    @Param('workspaceId') workspaceIdRaw: string,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
    @Req() req: AdminBridgeRequest,
  ) {
    this.evaluation.rejectWorkspaceOverride(query, body);
    const workspaceId = this.evaluation.assertWorkspacePath(workspaceIdRaw);
    return this.evaluation.computeCoverage(req.adminBridge, workspaceId, body);
  }
}
