import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AdminBridgeAction, AdminBridgeGuard, type AdminBridgeRequest } from './admin-bridge.guard.js';
import { AdminBridgeProviderHealthService } from './admin-bridge-provider-health.service.js';

@Controller('api/internal/admin-bridge/ops/provider-health')
@UseGuards(AdminBridgeGuard)
export class AdminBridgeProviderHealthController {
  constructor(private readonly providerHealth: AdminBridgeProviderHealthService) {}

  @Get()
  @AdminBridgeAction('provider_health.read')
  @Header('Cache-Control', 'no-store')
  getSnapshot(@Query() query: Record<string, unknown>, @Req() req: AdminBridgeRequest) {
    const workspaceId = this.providerHealth.parseOptionalWorkspaceId(query);
    return this.providerHealth.getSnapshot(req.adminBridge, workspaceId);
  }

  @Post('refresh')
  @HttpCode(200)
  @AdminBridgeAction('provider_health.refresh')
  @Header('Cache-Control', 'no-store')
  refreshSnapshot(
    @Query() query: Record<string, unknown>,
    @Body() rawBody: unknown,
    @Req() req: AdminBridgeRequest,
  ) {
    if (rawBody !== undefined) {
      if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
        throw new BadRequestException({
          error: { code: 'VALIDATION_FAILED', message: '请求体必须为空对象' },
        });
      }
      if (Object.prototype.hasOwnProperty.call(rawBody, 'workspaceId')) {
        throw new BadRequestException({
          error: { code: 'VALIDATION_FAILED', message: 'workspaceId 只能通过 query 传入' },
        });
      }
    }
    const workspaceId = this.providerHealth.parseOptionalWorkspaceId(query);
    return this.providerHealth.refreshSnapshot(req.adminBridge, workspaceId);
  }
}
