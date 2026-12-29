import { BadGatewayException, BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  channelReview, dispatchReview, expectedConfirmation, platformRead, platformWrite, workspaceRead,
} from '../shared/admin-resources.js';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { AdminDatabase } from './admin-database.js';
import { AdminBridgeClient } from './admin-bridge.client.js';

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const input = schema.safeParse(raw);
  if (!input.success) throw new BadRequestException({code: 'INVALID_RESOURCE_INPUT'});
  return input.data;
}

const actions = {
  read: 'resources.read',
  manage: 'resources.manage',
  review: 'resources.channel.review',
  workspace: 'resources.workspace.read',
  dispatch: 'resources.dispatch.review',
} as const;

@Injectable()
export class AdminResourcesService {
  constructor(private readonly db: AdminDatabase, private readonly access: AdminAccessService,
    private readonly bridge: AdminBridgeClient) {}

  private async send(actor: AdminActor, group: keyof typeof actions, body: Record<string, unknown>) {
    // A signed, fixed bridge endpoint per permission group. Never retry a submitted write.
    const result = await this.bridge.request<{data:unknown}>({
      actorId: actor.opsUserId, action: actions[group], method: 'POST',
      path: '/api/internal/admin-bridge/ops/resources/' + group, body, timeoutMs: 45_000,
    });
    if (result.data == null) throw new BadGatewayException({code:'ADMIN_BRIDGE_INVALID_RESPONSE'});
    return result;
  }

  async read(actor: AdminActor, raw: unknown) {
    const request = parse(platformRead, raw);
    await this.db.$transaction(tx => this.access.requirePlatform(tx, actor, 'platform.resources.read'));
    return this.send(actor, 'read', request);
  }

  async manage(actor: AdminActor, raw: unknown) {
    const request = parse(platformWrite, raw);
    const expected = expectedConfirmation(request);
    await this.db.$transaction(async tx => {
      if (expected && (request.op === 'provider.status' || request.op === 'source.delete' || request.op === 'schedule.action' || request.op === 'schedule.create')) {
        await this.access.requirePlatformHighRisk(tx, actor, 'platform.resources.manage', request.input.confirmation, expected);
      } else {
        const grant = await this.access.requirePlatform(tx, actor, 'platform.resources.manage');
        if (grant.platformRole !== 'super_admin') throw new ForbiddenException({code:'ADMIN_ACCESS_DENIED'});
      }
    });
    return this.send(actor, 'manage', request);
  }

  async review(actor: AdminActor, raw: unknown) {
    const request = parse(channelReview, raw);
    await this.db.$transaction(tx => this.access.requirePlatform(tx, actor, 'platform.channels.review'));
    return this.send(actor, 'review', request);
  }

  async workspace(actor: AdminActor, raw: unknown) {
    const request = parse(workspaceRead, raw);
    const grant = await this.db.$transaction(tx => this.access.require(tx, actor, request.workspaceId, 'diagnose'));
    return this.send(actor, 'workspace', {request, includeCost: grant.actions.includes('cost.read')});
  }

  async dispatch(actor: AdminActor, raw: unknown) {
    const request = parse(dispatchReview, raw);
    await this.db.$transaction(tx => this.access.require(tx, actor, request.workspaceId, 'dispatch.review'));
    return this.send(actor, 'dispatch', request);
  }
}
