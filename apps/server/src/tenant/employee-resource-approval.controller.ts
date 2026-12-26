import { Body, Controller, Get, Header, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { organizationId } from './employee-organization-access.js';
import { rejectResource } from './employee-resource-access.js';
import { EmployeeResourceApprovalService } from './employee-resource-approval.service.js';
import { TenantGuard } from './tenant.guard.js';

const noCache = () => Header('Cache-Control', 'private, no-store');
const version = z.string().regex(/^[0-9a-f]{64}$/u);
const revoke = z.strictObject({
  requestId: organizationId,
  reason: z.string().regex(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u).trim().min(1).max(200),
  version,
});
// The source fixes the action, material version, purpose and parent duty.
// The owner selects a recipient and can only shorten its expiration.
const approve = revoke.extend({
  authorityId: organizationId,
  membershipId: organizationId,
  memberVersion: version,
  expiresAt: z.iso.datetime({ precision: 3 }).refine((value) => !value.startsWith('0000-')),
});

function command<T>(req: Request, schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (req.method !== 'POST' || /[?#]/u.test(req.originalUrl) || !parsed.success)
    rejectResource('VALIDATION_ERROR');
  return parsed.data;
}

@Controller('api/employees/resource-approvals')
@UseGuards(TenantGuard)
export class EmployeeResourceApprovalController {
  constructor(private readonly service: EmployeeResourceApprovalService) {}

  @Get()
  @noCache()
  list(@Req() req: Request) {
    if (
      req.method !== 'GET' || /[?#]/u.test(req.originalUrl) ||
      req.headers['transfer-encoding'] !== undefined ||
      (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') ||
      req.body !== undefined
    ) rejectResource('VALIDATION_ERROR');
    return this.service.list(req.tenant!);
  }

  @Post('grants')
  @HttpCode(200)
  @noCache()
  @OwnsRequestIdempotency()
  approve(@Req() req: Request, @Body() body: unknown) {
    return this.service.execute(req.tenant!, { operation: 'approve', ...command(req, approve, body) });
  }

  @Post('grants/:grantId/revoke')
  @HttpCode(200)
  @noCache()
  @OwnsRequestIdempotency()
  revoke(@Req() req: Request, @Param('grantId') id: string, @Body() body: unknown) {
    const grant = organizationId.safeParse(id);
    if (!grant.success) rejectResource('VALIDATION_ERROR');
    return this.service.execute(req.tenant!, {
      operation: 'revoke', grantId: grant.data, ...command(req, revoke, body),
    });
  }
}
