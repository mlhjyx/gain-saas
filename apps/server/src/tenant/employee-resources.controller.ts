import { Body, Controller, Get, Header, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { evidenceBody } from '../bff/employee-resource-read.js';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { customerId } from './employee-customer-access.js';
import { rejectResource, resourceAction } from './employee-resource-access.js';
import { EmployeeResourcesService, type RestrictedRoute } from './employee-resources.service.js';
import { TenantGuard } from './tenant.guard.js';

const route = z.enum(['quote','attachment','export','run-summary','document','content']);
const filters = z.strictObject({
  action: resourceAction.optional(), cursor: customerId.optional(),
  limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/u).transform(Number).default(25),
});
const noStore = () => Header('Cache-Control', 'private, no-store');

function validGet(req: Request, query = false) {
  if (req.method !== 'GET' || req.body !== undefined || req.headers['transfer-encoding'] !== undefined ||
      (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') ||
      req.headers.range !== undefined || req.originalUrl.includes('#') || (!query && req.originalUrl.includes('?')))
    rejectResource('VALIDATION_ERROR');
}

@Controller('api/employees/resources')
@UseGuards(TenantGuard)
export class EmployeeResourcesController {
  constructor(private readonly service: EmployeeResourcesService) {}

  @Get()
  @noStore()
  list(@Req() req: Request) {
    validGet(req, true);
    const raw = req.originalUrl.split('?');
    if (raw.length > 2) rejectResource('VALIDATION_ERROR');
    const query = new URLSearchParams(raw[1] ?? '');
    const input = Object.fromEntries(query);
    const parsed = filters.safeParse(input);
    if (!parsed.success || query.size !== Object.keys(input).length) rejectResource('VALIDATION_ERROR');
    return this.service.list(req.tenant!, parsed.data);
  }

  @Get(':grantId/:kind')
  @noStore()
  async get(
    @Req() req: Request, @Param('grantId') grantId: string, @Param('kind') kind: string, @Res() res: Response,
  ) {
    validGet(req);
    const value = route.safeParse(kind);
    if (!value.success || !customerId.safeParse(grantId).success) rejectResource('VALIDATION_ERROR');
    return this.respond(req, res, grantId, value.data);
  }

  @Get(':grantId/page/:pageNumber')
  @noStore()
  page(
    @Req() req: Request, @Param('grantId') grantId: string, @Param('pageNumber') number: string, @Res() res: Response,
  ) {
    validGet(req);
    if (!customerId.safeParse(grantId).success || !/^(?:[1-9][0-9]{0,3}|10000)$/u.test(number))
      rejectResource('VALIDATION_ERROR');
    return this.respond(req, res, grantId, 'page', Number(number));
  }

  @Post(':grantId/evidence')
  @HttpCode(200)
  @OwnsRequestIdempotency()
  @noStore()
  async evidence(@Req() req: Request, @Param('grantId') grantId: string, @Body() body: unknown) {
    const query = evidenceBody.safeParse(body);
    if (req.originalUrl.includes('?') || !customerId.safeParse(grantId).success || !query.success)
      rejectResource('VALIDATION_ERROR');
    const result = await this.service.read(req.tenant!, 'evidence', grantId, query.data);
    if (result.kind !== 'json') rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
    return { data: result.data };
  }

  private async respond(req: Request, res: Response, grantId: string, kind: RestrictedRoute, page?: number) {
    const result = await this.service.read(req.tenant!, kind, grantId, undefined, page);
    if (result.kind === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ data: result.data }));
      return;
    }
    try {
      if (res.destroyed) return;
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', 'attachment; filename="' + result.filename + '"');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Content-Type', result.mime);
      if (result.kind === 'buffer') {
        res.setHeader('Content-Length', result.bytes.length);
        res.end(result.bytes);
        return;
      }
      res.setHeader('Content-Length', result.size);
      const remaining = result.until - Date.now();
      if (remaining <= 0) { res.destroy(); return; }
      await pipeline(result.handle.createReadStream({ start: 0 }), res, { signal: AbortSignal.timeout(remaining) });
    } catch {
      res.destroy();
    } finally {
      if (result.kind === 'file') await result.handle.close().catch(() => undefined);
    }
  }
}
