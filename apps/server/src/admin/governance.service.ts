import { BadGatewayException, BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import {
  expectedGovernanceTarget,
  governanceRead,
  governanceWrite,
  type GovernanceRead,
  type GovernanceWrite,
} from '../shared/admin-governance.js';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { AdminDatabase } from './admin-database.js';
import { AdminBridgeClient } from './admin-bridge.client.js';

const invalid = () => new BadRequestException({ code: 'INVALID_GOVERNANCE_INPUT' });
const denied = () => new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });

@Injectable()
export class AdminGovernanceService {
  constructor(
    private readonly db: AdminDatabase,
    private readonly access: AdminAccessService,
    private readonly bridge: AdminBridgeClient,
  ) {}

  private async send(actor: AdminActor, method: 'read' | 'manage', body: GovernanceRead | GovernanceWrite) {
    const result = await this.bridge.request<{ data: unknown; requestId?: string }>({
      actorId: actor.opsUserId,
      action: method === 'manage' ? 'governance.manage' : 'governance.read',
      method: 'POST',
      path: '/api/internal/admin-bridge/ops/governance/' + method,
      body,
      timeoutMs: 45_000,
    });
    if (result.data == null) throw new BadGatewayException({ code: 'ADMIN_BRIDGE_INVALID_RESPONSE' });
    return result;
  }

  async read(actor: AdminActor, raw: unknown) {
    const parsed = governanceRead.safeParse(raw);
    if (!parsed.success) throw invalid();
    const grant = await this.db.$transaction((tx) =>
      this.access.requirePlatform(tx, actor, 'platform.governance.read'),
    );
    if (grant.platformRole !== 'super_admin') throw denied();
    return this.send(actor, 'read', parsed.data);
  }

  async manage(actor: AdminActor, raw: unknown) {
    const parsed = governanceWrite.safeParse(raw);
    if (!parsed.success) throw invalid();
    const request = parsed.data;
    await this.db.$transaction(async (tx) => {
      if (request.op === 'purge.request') {
        const grant = await this.access.requirePlatform(tx, actor, 'platform.governance.manage');
        if (grant.platformRole !== 'super_admin') throw denied();
        return;
      }
      await this.access.requirePlatformHighRisk(
        tx,
        actor,
        'platform.governance.manage',
        request.input.confirmation,
        expectedGovernanceTarget(request),
      );
    });
    return this.send(actor, 'manage', request);
  }
}
