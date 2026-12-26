import { Body, Controller, ForbiddenException, Header, HttpCode, Inject, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { TLSSocket } from 'node:tls';
import type { AppConfig } from '../config/configuration.js';
import { assertInternalTls } from '../r4/internal-tls-only.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { freshCustomerRead } from './employee-customer-access.js';
import { ResourceError } from './employee-resource-access.js';
import { resourceCheck, resourceDecision } from './employee-resource-decision.js';

const denied = { allowed: false, code: 'EMPLOYEE_RESOURCE_DENIED' } as const;

@Controller('api/internal/v1/employee-resource-authority')
export class EmployeeResourceAuthorityController {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig, private readonly db: PrismaService) {}

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async check(@Req() req: Request, @Body() body: unknown) {
    assertInternalTls(req);
    const peer = req.socket as TLSSocket;
    const cn = this.config.EMPLOYEE_RESOURCE_API_CLIENT_CN;
    if (!this.config.R4_MTLS_PORT || peer.localPort !== this.config.R4_MTLS_PORT ||
        peer.authorized !== true || !cn || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(cn) ||
        cn === process.env.R4_DISCOVERY_CONTACT_WORKER_CN || cn === this.config.EMPLOYEE_LEAD_API_CLIENT_CN ||
        peer.getPeerCertificate()?.subject?.CN !== cn || req.originalUrl !== '/api/internal/v1/employee-resource-authority') {
      throw new ForbiddenException();
    }
    const input = resourceCheck.safeParse(body);
    if (!input.success) return denied;
    const { workspaceId, userId, claim, exp } = input.data;
    const now = Math.floor(Date.now() / 1000);
    if (claim.issuedAt > now || exp <= now) return { allowed: false, code: 'AUTH_REQUIRED' };
    try {
      const actor = { userId, workspaceId, sessionRef: claim.sessionRef, exp };
      const current = await this.db.withWorkspace(workspaceId, tx =>
        resourceDecision(tx, this.config, actor, claim.action, claim.grantId), freshCustomerRead);
      if (!current.target || current.grant.purpose !== claim.purpose ||
          current.enterpriseId !== claim.enterpriseId || current.membershipId !== claim.membershipId ||
          current.sessionRef !== claim.sessionRef) return denied;
      if (current.authorityRef !== claim.authorityRef || current.scopeVersion !== claim.scopeVersion)
        return { allowed: false, code: 'RESOURCE_CHANGED' };
      const until = Math.min(current.deadline, exp * 1000);
      if (!(until > Date.now())) return denied;
      const response = {
        allowed: true, complete: true, workspaceId, userId, claim,
        validUntil: new Date(until).toISOString(), target: current.target, rows: current.rows,
      };
      if (Buffer.byteLength(JSON.stringify(response)) > 4 * 1024 * 1024)
        return { allowed: false, code: 'EMPLOYEE_RESOURCE_UNAVAILABLE' };
      return response;
    } catch (error) {
      if (error instanceof ResourceError) {
        if (error.reason === 'AUTH_REQUIRED' || error.reason === 'RESOURCE_CHANGED')
          return { allowed: false, code: error.reason };
        if (error.getStatus() < 500) return denied;
      }
      return { allowed: false, code: 'EMPLOYEE_RESOURCE_UNAVAILABLE' };
    }
  }
}
