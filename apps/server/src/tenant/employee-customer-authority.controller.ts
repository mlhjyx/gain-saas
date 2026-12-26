import { Body, Controller, ForbiddenException, Header, HttpCode, Inject, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { TLSSocket } from 'node:tls';
import type { AppConfig } from '../config/configuration.js';
import { assertInternalTls } from '../r4/internal-tls-only.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import {
  customerCheckSchema,
  CustomerReadError,
  freshCustomerRead,
  recheckCustomer,
} from './employee-customer-access.js';

@Controller('api/internal/v1/employee-lead-authority')
export class EmployeeCustomerAuthorityController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly db: PrismaService,
  ) {}

  // R4's second listener requires a client certificate. The employee read
  // principal cannot be a caller-configured subject or the discovery worker.
  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async check(@Req() req: Request, @Body() body: unknown) {
    assertInternalTls(req);
    const peer = req.socket as TLSSocket;
    const cn = this.config.EMPLOYEE_LEAD_API_CLIENT_CN;
    if (
      !this.config.R4_MTLS_PORT ||
      peer.localPort !== this.config.R4_MTLS_PORT ||
      peer.authorized !== true ||
      !cn ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(cn) ||
      cn === process.env.R4_DISCOVERY_CONTACT_WORKER_CN ||
      peer.getPeerCertificate()?.subject?.CN !== cn ||
      req.originalUrl !== '/api/internal/v1/employee-lead-authority'
    )
      throw new ForbiddenException();
    const parsed = customerCheckSchema.safeParse(body);
    if (!parsed.success) return { allowed: false, code: 'CUSTOMER_ACTION_DENIED' };
    const { claim, workspaceId, exp } = parsed.data;
    const now = Math.floor(Date.now() / 1000);
    if (claim.issuedAt > now || exp <= now || exp - claim.issuedAt > 15)
      return { allowed: false, code: 'AUTH_REQUIRED' };
    try {
      const current = await this.db.withWorkspace(
        workspaceId,
        (tx) => recheckCustomer(tx, this.config, parsed.data),
        freshCustomerRead,
      );
      const { requestId, requestDigest, membershipId, sessionRef, authorityRef, action, purpose, fieldProfile } =
        claim;
      const response = {
        allowed: true,
        complete: true,
        requestId,
        requestDigest,
        workspaceId,
        membershipId,
        sessionRef,
        authorityRef,
        action,
        purpose,
        fieldProfile,
        scopeVersion: current.scopeVersion,
        validUntil: new Date(current.deadline).toISOString(),
        rows: current.rows,
      };
      if (Buffer.byteLength(JSON.stringify(response)) > 4 * 1024 * 1024 || current.deadline <= Date.now()) {
        return { allowed: false, code: 'CUSTOMER_READ_UNAVAILABLE' };
      }
      return response;
    } catch (error) {
      const code = error instanceof CustomerReadError ? error.reason : 'CUSTOMER_READ_UNAVAILABLE';
      return { allowed: false, code: code === 'COMPANY_ACCESS_PENDING' ? 'CUSTOMER_ACTION_DENIED' : code };
    }
  }
}
