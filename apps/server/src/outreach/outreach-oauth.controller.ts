import {
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { AdminGuard } from '../tenant/admin.guard.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { OutreachOAuthService } from './outreach-oauth.service.js';

/**
 * BYO 发信箱 Google Workspace / Microsoft 365 OAuth2 授权端点：
 * 企业管理员和个人邮箱属主各用自己的授权入口。回调根据加密 state
 * 复查原入口的权限，再换取并加密落库令牌。
 */
@Controller('api/outreach')
export class OutreachOAuthController {
  constructor(private readonly oauth: OutreachOAuthService) {}

  // Each attempt needs a fresh, short-lived state bound to the current caller.
  @Post('mailboxes/:mailboxId/oauth/:provider/start')
  @OwnsRequestIdempotency()
  @UseGuards(TenantGuard, AdminGuard)
  async start(
    @Req() req: Request,
    @Param('mailboxId') mailboxId: string,
    @Param('provider') provider: string,
  ) {
    return {
      data: await this.oauth.startAuthorization(req.tenant!, mailboxId, provider),
    };
  }

  @Post('mailboxes/personal/:mailboxId/oauth/:provider/start')
  @OwnsRequestIdempotency()
  @UseGuards(TenantGuard)
  async startPersonal(
    @Req() req: Request,
    @Param('mailboxId') mailboxId: string,
    @Param('provider') provider: string,
  ) {
    return {
      data: await this.oauth.startAuthorization(req.tenant!, mailboxId, provider, true),
    };
  }

  @Get('oauth/:provider/callback')
  @UseGuards(TenantGuard)
  async callback(
    @Req() req: Request,
    @Param('provider') provider: string,
    @Query('code') code?: string,
    @Query('state') state?: string,
    @Query('error') error?: string,
  ) {
    return {
      data: await this.oauth.handleCallback(req.tenant!, provider, { code, state, error }),
    };
  }
}
