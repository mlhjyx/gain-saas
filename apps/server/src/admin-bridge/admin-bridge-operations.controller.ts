import { BadRequestException, Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { operationsRead, operationsExport } from '../shared/admin-operations.js';
import { AdminBridgeAction, AdminBridgeGuard, type AdminBridgeRequest } from './admin-bridge.guard.js';
import { AdminBridgeOperationsService } from './admin-bridge-operations.service.js';

@Controller('api/internal/admin-bridge/ops/operations')
@UseGuards(AdminBridgeGuard)
export class AdminBridgeOperationsController {
  constructor(private readonly service: AdminBridgeOperationsService) {}

  @Post('read')
  @HttpCode(200)
  @AdminBridgeAction('operations.read')
  async read(@Req() req: AdminBridgeRequest, @Body() body: unknown) {
    const cmd = operationsRead.safeParse(body);
    if (!cmd.success) throw new BadRequestException({ error: { code: 'OPERATIONS_INVALID_FILTER' } });
    return { data: await this.service.read(req.adminBridge.actorId, cmd.data) };
  }

  @Post('export')
  @HttpCode(200)
  @AdminBridgeAction('operations.export')
  async download(@Req() req: AdminBridgeRequest, @Body() body: unknown) {
    const cmd = operationsExport.safeParse(body);
    if (!cmd.success) throw new BadRequestException({ error: { code: 'OPERATIONS_INVALID_EXPORT' } });
    return { data: await this.service.download(req.adminBridge.actorId, cmd.data) };
  }
}
