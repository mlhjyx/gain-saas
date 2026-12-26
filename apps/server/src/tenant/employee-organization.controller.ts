import { Body, Controller, Get, Header, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { organizationId, rejectOrganization } from './employee-organization-access.js';
import { EmployeeOrganizationService } from './employee-organization.service.js';
import { TenantGuard } from './tenant.guard.js';

const noCache = () => Header('Cache-Control', 'private, no-store');
const text = z.string().regex(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u).trim().min(1);
const version = z.string().regex(/^[0-9a-f]{64}$/u);
const request = z.strictObject({ requestId: organizationId, reason: text.max(200) });
const department = request.extend({ name: text.max(80) });
const change = request.extend({ version });
const transfer = change.extend({
  position: z.enum(['admin', 'sales', 'supervisor']),
  // A missing value must never accidentally remove the current department.
  departmentId: organizationId.nullable(),
});
const scope = change.extend({ membershipId: organizationId, managerVersion: version });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const input = schema.safeParse(value);
  if (!input.success) rejectOrganization('VALIDATION_ERROR');
  return input.data;
}

function command<T>(req: Request, schema: z.ZodType<T>, body: unknown): T {
  if (req.method !== 'POST' || /[?#]/u.test(req.originalUrl)) rejectOrganization('VALIDATION_ERROR');
  return parse(schema, body);
}

@Controller('api/employees/organization')
@UseGuards(TenantGuard)
export class EmployeeOrganizationController {
  constructor(private readonly service: EmployeeOrganizationService) {}

  @Get()
  @noCache()
  list(@Req() req: Request) {
    if (
      req.method !== 'GET' ||
      /[?#]/u.test(req.originalUrl) ||
      req.headers['transfer-encoding'] !== undefined ||
      (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') ||
      req.body !== undefined
    ) rejectOrganization('VALIDATION_ERROR');
    return this.service.list(req.tenant!);
  }

  @Post('departments')
  @HttpCode(200)
  @noCache()
  @OwnsRequestIdempotency()
  createDepartment(@Req() req: Request, @Body() body: unknown) {
    return this.service.execute(req.tenant!, {
      action: 'createDepartment', ...command(req, department, body),
    });
  }

  @Post('departments/:departmentId/disable')
  @HttpCode(200)
  @noCache()
  @OwnsRequestIdempotency()
  disableDepartment(@Req() req: Request, @Param('departmentId') id: string, @Body() body: unknown) {
    return this.service.execute(req.tenant!, {
      action: 'disableDepartment', departmentId: parse(organizationId, id), ...command(req, change, body),
    });
  }

  @Post('members/:membershipId/change')
  @HttpCode(200)
  @noCache()
  @OwnsRequestIdempotency()
  change(@Req() req: Request, @Param('membershipId') id: string, @Body() body: unknown) {
    return this.service.execute(req.tenant!, {
      action: 'transfer', membershipId: parse(organizationId, id), ...command(req, transfer, body),
    });
  }

  @Post('managers/:managerMembershipId/grant')
  @HttpCode(200)
  @noCache()
  @OwnsRequestIdempotency()
  grant(@Req() req: Request, @Param('managerMembershipId') id: string, @Body() body: unknown) {
    return this.service.execute(req.tenant!, {
      action: 'grantScope', managerMembershipId: parse(organizationId, id), ...command(req, scope, body),
    });
  }

  @Post('managers/:managerMembershipId/revoke')
  @HttpCode(200)
  @noCache()
  @OwnsRequestIdempotency()
  revoke(@Req() req: Request, @Param('managerMembershipId') id: string, @Body() body: unknown) {
    return this.service.execute(req.tenant!, {
      action: 'revokeScope', managerMembershipId: parse(organizationId, id), ...command(req, scope, body),
    });
  }
}
