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
import { AdminGuard, type AdminRequest } from './access.guard.js';
import { AdminEvaluationService } from './evaluation.service.js';

@Controller('support/:workspaceId/evaluation')
@UseGuards(AdminGuard)
export class AdminEvaluationController {
  constructor(private readonly evaluation: AdminEvaluationService) {}

  @Get('sets')
  @Header('Cache-Control', 'no-store')
  listSets(
    @Req() req: AdminRequest,
    @Param('workspaceId') workspaceId: string,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
  ) {
    return this.evaluation.listSets(req.admin, workspaceId, query, body);
  }

  @Get('runs')
  @Header('Cache-Control', 'no-store')
  listRuns(
    @Req() req: AdminRequest,
    @Param('workspaceId') workspaceId: string,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
  ) {
    return this.evaluation.listRuns(req.admin, workspaceId, query, body);
  }

  @Post('sets')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  createSet(
    @Req() req: AdminRequest,
    @Param('workspaceId') workspaceId: string,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
  ) {
    return this.evaluation.createSet(req.admin, workspaceId, query, body);
  }

  @Post('sets/:setId/labels')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  addLabels(
    @Req() req: AdminRequest,
    @Param('workspaceId') workspaceId: string,
    @Param('setId') setId: string,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
  ) {
    return this.evaluation.addLabels(req.admin, workspaceId, setId, query, body);
  }

  @Get('sets/:setId/report')
  @Header('Cache-Control', 'no-store')
  report(
    @Req() req: AdminRequest,
    @Param('workspaceId') workspaceId: string,
    @Param('setId') setId: string,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
  ) {
    return this.evaluation.report(req.admin, workspaceId, setId, query, body);
  }

  @Post('coverage')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  computeCoverage(
    @Req() req: AdminRequest,
    @Param('workspaceId') workspaceId: string,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
  ) {
    return this.evaluation.computeCoverage(req.admin, workspaceId, query, body);
  }
}
