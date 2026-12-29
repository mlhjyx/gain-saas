import { BadRequestException, Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import {
  operationsRead,
  operationsExport,
  operationsWrite,
  operationsTarget,
  type OperationsWrite,
} from '../shared/admin-operations.js';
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

  private async manage(req: AdminBridgeRequest, op: OperationsWrite['op'], body: unknown) {
    const parsed = operationsWrite.safeParse(body);
    if (!parsed.success || parsed.data.op !== op)
      throw new BadRequestException({ error: { code: 'OPERATIONS_INVALID_ACTION' } });
    const target = operationsTarget(parsed.data);
    const confirmation = parsed.data.input.confirmation;
    if (
      confirmation.targetId !== target.targetId ||
      confirmation.targetLabel !== target.targetLabel ||
      confirmation.consequence !== target.consequence
    )
      throw new BadRequestException({ error: { code: 'HIGH_RISK_CONFIRMATION_REQUIRED' } });
    return { data: await this.service.manage(req.adminBridge.actorId, parsed.data) };
  }

  @Post('account')
  @HttpCode(200)
  @AdminBridgeAction('operations.account')
  account(@Req() req: AdminBridgeRequest, @Body() body: unknown) {
    return this.manage(req, 'account', body);
  }

  @Post('classify')
  @HttpCode(200)
  @AdminBridgeAction('operations.classify')
  classify(@Req() req: AdminBridgeRequest, @Body() body: unknown) {
    return this.manage(req, 'classify', body);
  }

  @Post('replay')
  @HttpCode(200)
  @AdminBridgeAction('operations.replay')
  replay(@Req() req: AdminBridgeRequest, @Body() body: unknown) {
    return this.manage(req, 'replay', body);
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
