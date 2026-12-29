import { BadGatewayException, BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import {
  operationsRead,
  operationsExport,
  operationsWrite,
  operationsTarget,
  type OperationsRead,
  type OperationsExport,
} from '../shared/admin-operations.js';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { AdminDatabase } from './admin-database.js';
import { AdminBridgeClient } from './admin-bridge.client.js';

@Injectable()
export class AdminOperationsService {
  constructor(
    private readonly db: AdminDatabase,
    private readonly access: AdminAccessService,
    private readonly bridge: AdminBridgeClient,
  ) {}
  private async invoke(actor: AdminActor, body: OperationsRead | OperationsExport) {
    const download = 'kind' in body;
    const grant = await this.db.$transaction((tx) =>
      this.access.requirePlatform(tx, actor, download ? 'platform.operations.export' : 'platform.operations.read'),
    );
    if (grant.platformRole !== 'super_admin') throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
    const result = await this.bridge.request<{ data: unknown }>({
      actorId: actor.opsUserId,
      method: 'POST',
      action: download ? 'operations.export' : 'operations.read',
      timeoutMs: 45000,
      path: '/api/internal/admin-bridge/ops/operations/' + (download ? 'export' : 'read'),
      body,
    });
    if (result.data == null) throw new BadGatewayException({ code: 'ADMIN_BRIDGE_INVALID_RESPONSE' });
    return result;
  }

  read(actor: AdminActor, raw: unknown) {
    const parsed = operationsRead.safeParse(raw);
    if (!parsed.success) throw new BadRequestException({ code: 'OPERATIONS_INVALID_FILTER' });
    return this.invoke(actor, parsed.data);
  }

  async manage(actor: AdminActor, raw: unknown) {
    const parsed = operationsWrite.safeParse(raw);
    if (!parsed.success) throw new BadRequestException({ code: 'OPERATIONS_INVALID_ACTION' });
    const cmd = parsed.data;
    await this.db.$transaction((tx) =>
      this.access.requirePlatformHighRisk(
        tx,
        actor,
        `platform.operations.${cmd.op}`,
        cmd.input.confirmation,
        operationsTarget(cmd),
      ),
    );
    const result = await this.bridge.request<{ data: Record<string, unknown> }>({
      actorId: actor.opsUserId,
      method: 'POST',
      action: `operations.${cmd.op}`,
      path: '/api/internal/admin-bridge/ops/operations/' + cmd.op,
      body: cmd,
      timeoutMs: 45000,
    });
    const row = result.data;
    const success =
      row &&
      typeof row.auditId === 'string' &&
      (cmd.op === 'account'
        ? row.id === cmd.userId && row.status === cmd.input.status
        : cmd.op === 'classify'
          ? row.workspaceId === cmd.workspaceId &&
            row.dataClass === cmd.input.class &&
            row.version === cmd.input.expectedVersion + 1
          : row.eventId === cmd.eventId &&
            typeof row.id === 'string' &&
            (row.status === 'ALREADY_APPLIED' ||
              (['QUEUED', 'SUCCEEDED', 'FAILED'].includes(String(row.status)) &&
                row.fromGeneration === cmd.input.expectedGeneration &&
                row.toGeneration === cmd.input.expectedGeneration + 1)));
    if (!success) throw new BadGatewayException({ code: 'OPERATIONS_UNCONFIRMED' });
    return result;
  }

  download(actor: AdminActor, raw: unknown) {
    const parsed = operationsExport.safeParse(raw);
    if (!parsed.success) throw new BadRequestException({ code: 'OPERATIONS_INVALID_EXPORT' });
    return this.invoke(actor, parsed.data);
  }
}
