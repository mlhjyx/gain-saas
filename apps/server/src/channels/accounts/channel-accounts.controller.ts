import {
  Body, Controller, Delete, Get, Header, Headers, HttpCode, Optional, Param, Post, Query, Redirect, Req, Res, UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { OwnsRequestIdempotency } from '../../shared/idempotency.interceptor.js';
import { AdminGuard } from '../../tenant/admin.guard.js';
import { TenantGuard } from '../../tenant/tenant.guard.js';
import { requireChannelSameOrigin } from '../channel-origin.js';
import { ChannelChanges } from '../events/channel-changes.service.js';
import { ChannelAccountsService } from './channel-accounts.service.js';

@Controller('api/channels/accounts')
@UseGuards(TenantGuard)
export class ChannelAccountsController {
  constructor(private readonly accounts: ChannelAccountsService, @Optional() private readonly changes?: ChannelChanges) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() req: Request) {
    return { data: await this.accounts.list(req.tenant!.workspaceId) };
  }

  /** TikTok 发布设置只读：任意空间成员可查（发布页配置需要），仅限本空间已连接 TikTok 账号。 */
  @Get(':id/tiktok-settings')
  @Header('Cache-Control', 'private, no-store')
  async tiktokSettings(@Req() req: Request, @Param('id') id: string) {
    return { data: await this.accounts.tiktokSettings(req.tenant!, id) };
  }

  @Post('sync')
  @OwnsRequestIdempotency()
  @UseGuards(AdminGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async sync(@Req() req: Request) {
    requireChannelSameOrigin(req, '同步渠道账号');
    const { affected, checked, unverifiedAccountIds } = await this.accounts.sync(req.tenant!);
    for (const account of affected) this.changes?.account(req.tenant!.workspaceId, account);
    return { data: { changed: affected.length, checked, unverifiedAccountIds } };
  }

  @Post('connection-attempts')
  @OwnsRequestIdempotency()
  @UseGuards(AdminGuard)
  @Header('Cache-Control', 'private, no-store')
  async start(@Req() req: Request, @Body() body: { provider?: unknown } | undefined, @Headers('idempotency-key') key?: string) {
    return { data: await this.accounts.start(req.tenant!, body?.provider, key) };
  }

  @Get('connection-attempts/:id')
  @UseGuards(AdminGuard)
  @Header('Cache-Control', 'private, no-store')
  async attempt(@Req() req: Request, @Param('id') id: string) {
    const data = await this.accounts.attempt(req.tenant!, id);
    if ('account' in data && data.account) this.changes?.account(req.tenant!.workspaceId, data.account);
    return { data };
  }

  @Get('connection-attempts/:id/authorize')
  @UseGuards(AdminGuard)
  @Header('Cache-Control', 'private, no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @Redirect(undefined, 302)
  async authorize(@Req() req: Request, @Param('id') id: string) {
    return { url: await this.accounts.authorize(req.tenant!, id) };
  }

  @Post('connection-attempts/:id/refresh')
  @OwnsRequestIdempotency()
  @UseGuards(AdminGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async refresh(@Req() req: Request, @Param('id') id: string) {
    const data = await this.accounts.attempt(req.tenant!, id, true);
    if ('account' in data && data.account) this.changes?.account(req.tenant!.workspaceId, data.account);
    return { data };
  }

  @Post('connection-attempts/:id/destinations')
  @OwnsRequestIdempotency()
  @UseGuards(AdminGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async select(@Req() req: Request, @Param('id') id: string, @Body() body: {
    snapshotVersion?: unknown; destinationIds?: unknown;
  } | undefined, @Headers('idempotency-key') key?: string) {
    const data = await this.accounts.select(req.tenant!, id, body ?? {}, key);
    for (const { account } of data) this.changes?.account(req.tenant!.workspaceId, account);
    return { data };
  }

  @Post('connection-attempts/:id/cancel')
  @OwnsRequestIdempotency()
  @UseGuards(AdminGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async cancel(@Req() req: Request, @Param('id') id: string) {
    return { data: await this.accounts.cancel(req.tenant!, id) };
  }

  @Post(':id/reauthorize')
  @OwnsRequestIdempotency()
  @UseGuards(AdminGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async reauthorize(@Req() req: Request, @Param('id') id: string) {
    return { data: await this.accounts.reauthorize(req.tenant!, id) };
  }

  @Post(':id/disable')
  @OwnsRequestIdempotency()
  @UseGuards(AdminGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async disable(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body?: { expectedResourceVersion?: unknown },
    @Query('expectedResourceVersion') queryVersion?: string,
    @Headers('x-resource-version') headerVersion?: string,
    @Headers('if-match') ifMatch?: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const data = await this.accounts.disable(req.tenant!, id, {
      expectedResourceVersion: body?.expectedResourceVersion ?? queryVersion ?? headerVersion ?? ifMatch,
      idempotencyKey,
    });
    this.changes?.account(req.tenant!.workspaceId, data);
    return { data };
  }

  @Delete(':id')
  @OwnsRequestIdempotency()
  @UseGuards(AdminGuard)
  @Header('Cache-Control', 'private, no-store')
  async unbind(
    @Req() req: Request,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
    @Body() body?: { expectedResourceVersion?: unknown },
    @Query('expectedResourceVersion') queryVersion?: string,
    @Headers('x-resource-version') headerVersion?: string,
    @Headers('if-match') ifMatch?: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const data = await this.accounts.unbind(req.tenant!, id, {
      expectedResourceVersion: body?.expectedResourceVersion ?? queryVersion ?? headerVersion ?? ifMatch,
      idempotencyKey,
    });
    this.changes?.account(req.tenant!.workspaceId, data);
    res.status(data.unbindPending ? 202 : 200);
    return { data };
  }
}
