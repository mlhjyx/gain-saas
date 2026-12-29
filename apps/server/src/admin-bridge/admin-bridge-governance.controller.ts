import { BadRequestException, Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { governanceRead, governanceWrite } from '../shared/admin-governance.js';
import { AdminBridgeAction, AdminBridgeGuard, type AdminBridgeRequest } from './admin-bridge.guard.js';
import { AdminBridgeGovernanceService } from './admin-bridge-governance.service.js';

const invalid = () => new BadRequestException({ error: { code: 'INVALID_GOVERNANCE_INPUT' } });

@Controller('api/internal/admin-bridge/ops/governance')
@UseGuards(AdminBridgeGuard)
export class AdminBridgeGovernanceController {
  constructor(private readonly service: AdminBridgeGovernanceService) {}

  @Post('read')
  @HttpCode(200)
  @AdminBridgeAction('governance.read')
  async read(@Req() req: AdminBridgeRequest, @Body() raw: unknown) {
    const parsed = governanceRead.safeParse(raw);
    if (!parsed.success) throw invalid();
    return { data: await this.service.read(req.adminBridge.actorId, parsed.data) };
  }

  @Post('manage')
  @HttpCode(200)
  @AdminBridgeAction('governance.manage')
  async manage(@Req() req: AdminBridgeRequest, @Body() raw: unknown) {
    const parsed = governanceWrite.safeParse(raw);
    if (!parsed.success) throw invalid();
    const data = await this.service.manage(req.adminBridge, parsed.data);
    // An approval or purge is audited under its durable original ID.
    const requestId = parsed.data.op === 'agent.status' ? req.adminBridge.jti : data.id;
    return { data, requestId };
  }
}
