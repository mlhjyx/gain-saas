import { BadRequestException, Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { channelReview, dispatchReview, platformRead, platformWrite, workspaceRead } from '../shared/admin-resources.js';
import { AdminBridgeAction, AdminBridgeGuard, type AdminBridgeRequest } from './admin-bridge.guard.js';
import { AdminBridgeResourcesService } from './admin-bridge-resources.service.js';

const workspaceCommand = z.strictObject({ request: workspaceRead, includeCost: z.boolean() });
function validated<T>(schema: z.ZodType<T>, raw: unknown): T {
  const input = schema.safeParse(raw);
  if (!input.success) throw new BadRequestException({code:'INVALID_RESOURCE_INPUT'});
  return input.data;
}

@Controller('api/internal/admin-bridge/ops/resources')
@UseGuards(AdminBridgeGuard)
export class AdminBridgeResourcesController {
  constructor(private readonly service: AdminBridgeResourcesService) {}

  @Post('read') @HttpCode(200)
  @AdminBridgeAction('resources.read')
  async read(@Req() req: AdminBridgeRequest, @Body() body: unknown) {
    return {data: await this.service.read(req.adminBridge.actorId, validated(platformRead, body))};
  }

  @Post('manage') @HttpCode(200)
  @AdminBridgeAction('resources.manage')
  manage(@Req() req: AdminBridgeRequest, @Body() body: unknown) {
    return this.service.manage(req.adminBridge, validated(platformWrite, body));
  }

  @Post('review') @HttpCode(200)
  @AdminBridgeAction('resources.channel.review')
  review(@Req() req: AdminBridgeRequest, @Body() body: unknown) {
    return this.service.review(req.adminBridge, validated(channelReview, body));
  }

  @Post('workspace') @HttpCode(200)
  @AdminBridgeAction('resources.workspace.read')
  async workspace(@Body() body: unknown) {
    const {request, includeCost} = validated(workspaceCommand, body);
    return {data: await this.service.workspace(request, includeCost)};
  }

  @Post('dispatch') @HttpCode(200)
  @AdminBridgeAction('resources.dispatch.review')
  async dispatch(@Req() req: AdminBridgeRequest, @Body() body: unknown) {
    return {data: await this.service.dispatch(req.adminBridge.actorId, validated(dispatchReview, body))};
  }
}
