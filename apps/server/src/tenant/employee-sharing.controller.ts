import { Body, Controller, Get, Header, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { organizationId } from './employee-organization-access.js';
import { rejectSharing } from './employee-sharing-access.js';
import { EmployeeSharingService } from './employee-sharing.service.js';
import { TenantGuard } from './tenant.guard.js';

const noCache = () => Header('Cache-Control', 'private, no-store');
const version = z.string().regex(/^[0-9a-f]{64}$/u);
const utc = z.iso.datetime({ precision: 3 }).refine((value) => !value.startsWith('0000-'));
const revoke = z.strictObject({
  requestId: organizationId,
  reason: z.string().regex(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u).trim().min(1).max(200),
  version,
});
// Action, resource, current responsibility and department are all bound to
// the authority selected by the owner. There is no client-selected scope.
const approve = revoke.extend({
  authorityId: organizationId,
  membershipId: organizationId,
  memberVersion: version,
  expiresAt: utc,
  historyFrom: utc.optional(),
});

function command<T>(req: Request, schema: z.ZodType<T>, body: unknown): T {
  const input = schema.safeParse(body);
  if (req.method !== 'POST' || /[?#]/u.test(req.originalUrl) || !input.success)
    rejectSharing('VALIDATION_ERROR');
  return input.data;
}

@Controller('api/employees/sharing')
@UseGuards(TenantGuard)
export class EmployeeSharingController {
  constructor(private readonly service: EmployeeSharingService) {}

  @Get()
  @noCache()
  list(@Req() req: Request) {
    if (
      req.method !== 'GET' || /[?#]/u.test(req.originalUrl) ||
      req.headers['transfer-encoding'] !== undefined ||
      (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') ||
      req.body !== undefined
    ) rejectSharing('VALIDATION_ERROR');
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
    if (!grant.success) rejectSharing('VALIDATION_ERROR');
    return this.service.execute(req.tenant!, {
      operation: 'revoke', grantId: grant.data, ...command(req, revoke, body),
    });
  }
}
