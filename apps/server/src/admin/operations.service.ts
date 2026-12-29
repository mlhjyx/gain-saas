import { BadGatewayException, BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import {
  operationsRead,
  operationsExport,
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

  download(actor: AdminActor, raw: unknown) {
    const parsed = operationsExport.safeParse(raw);
    if (!parsed.success) throw new BadRequestException({ code: 'OPERATIONS_INVALID_EXPORT' });
    return this.invoke(actor, parsed.data);
  }
}
