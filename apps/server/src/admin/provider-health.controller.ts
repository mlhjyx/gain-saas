import {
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
import { AdminGuard, type AdminRequest } from './access.guard.js';
import { AdminProviderHealthService } from './provider-health.service.js';

@Controller('ops/provider-health')
@UseGuards(AdminGuard)
export class AdminProviderHealthController {
  constructor(private readonly providerHealth: AdminProviderHealthService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  getSnapshot(@Req() req: AdminRequest, @Query() query: Record<string, unknown>) {
    return this.providerHealth.getSnapshot(req.admin, query);
  }

  @Post('refresh')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  refreshSnapshot(
    @Req() req: AdminRequest,
    @Query() query: Record<string, unknown>,
    @Body() rawBody: unknown,
  ) {
    return this.providerHealth.refreshSnapshot(req.admin, query, rawBody);
  }
}
