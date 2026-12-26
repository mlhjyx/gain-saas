import { Controller, Get, Header, Inject, Param, Query, Req, UseGuards } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { customerId, followupProjectBindings } from './employee-customer-access.js';
import { currentShares } from './employee-shared-reads.js';
import { employeeSharingEnabled, rejectSharing } from './employee-sharing-access.js';
import { readEmployeeSummary } from './employee-summary-scope.js';
import { TenantGuard } from './tenant.guard.js';

const state = z.enum(['pending_contact', 'following_up', 'responded', 'opportunity']);
const filters = z.strictObject({
  cursor: customerId.optional(), state: state.optional(),
  limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/u).transform(Number).default(25),
});
const row = z.strictObject({ id: customerId, state });

@Controller('api/employees/followups')
@UseGuards(TenantGuard)
export class EmployeeFollowupsController {
  constructor(private readonly db: PrismaService, @Inject(APP_CONFIG) private readonly config: AppConfig) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@Req() req: Request, @Query() raw: unknown) {
    const parsed = filters.safeParse(raw);
    if (!parsed.success) rejectSharing('VALIDATION_ERROR');
    return this.read(req, parsed.data);
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  async detail(@Req() req: Request, @Param('id') id: string) {
    if (!customerId.safeParse(id).success || req.originalUrl.includes('?')) rejectSharing('VALIDATION_ERROR');
    const result = await this.read(req, { limit: 1 }, id);
    if (!result.data.items.length) rejectSharing('NOT_FOUND');
    return { data: result.data.items[0]! };
  }

  private read(req: Request, query: z.infer<typeof filters>, id?: string) {
    const who = req.tenant!;
    const { workspaceId } = who;
    if (!employeeSharingEnabled(this.config, workspaceId) || !this.config.FOLLOWUP_ENGAGEMENTS_ENABLED)
      rejectSharing('COMPANY_ACCESS_PENDING');
    if (req.method !== 'GET' || req.body !== undefined || req.headers['transfer-encoding'] !== undefined ||
        (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0'))
      rejectSharing('VALIDATION_ERROR');
    // No thread, free-form note, reply, customer identity or historical
    // activity is projected, even when a contact grant also exists.
    return readEmployeeSummary(this.db, this.config, who, 'followup.read', async ({ tx, shared }) => {
      if (!shared || !this.config.FOLLOWUP_ENGAGEMENTS_ENABLED) rejectSharing('EMPLOYEE_SHARING_DENIED');
      const { cursor, limit } = query;
      const [page] = await tx.$queryRaw<Array<{ total: number; items: unknown }>>`
        ${followupProjectBindings(workspaceId)}, visible AS MATERIALIZED (
          SELECT f.id,f.state FROM public.followup_engagement f
          JOIN (${currentShares(shared)}) a ON a.resource_id=f.id AND a.owner_id=f.owner_membership_id
          JOIN public.workspace w ON w.id=f.workspace_id
          LEFT JOIN projects p ON p.engagement_id=f.id
          WHERE f.workspace_id=${workspaceId}::uuid
            AND f.state IN ('pending_contact','following_up','responded','opportunity')
            AND (f.hold_reason IS NULL OR f.hold_reason='live_qualification_required')
            AND coalesce(f.seller_company_id,p.seller_id)=w.onboarding_company_id
            AND (p.engagement_id IS NULL OR (p.consistent AND p.seller_id=w.onboarding_company_id
              AND p.detached_deliveries IS NULL AND (p.owner_id IS NULL OR p.owner_id=f.owner_membership_id)))
            AND (SELECT c.status FROM public.outreach_consent c
              WHERE c.workspace_id=f.workspace_id AND c.contact_ref=f.buyer_company_id AND c.channel='email'
              ORDER BY c.created_at DESC,c.id DESC LIMIT 1) IS DISTINCT FROM 'OPT_OUT'
            ${id ? Prisma.sql`AND f.id=${id}::uuid` : Prisma.empty}
            ${query.state ? Prisma.sql`AND f.state=${query.state}` : Prisma.empty}
        ), page AS (
          SELECT * FROM visible ${cursor ? Prisma.sql`WHERE id>${cursor}::uuid` : Prisma.empty}
          ORDER BY id LIMIT ${limit + 1}
        )
        SELECT (SELECT count(*)::int FROM visible) AS total,coalesce(json_agg(page ORDER BY id),'[]') AS items FROM page`;
      if (!page) rejectSharing('EMPLOYEE_SHARING_UNAVAILABLE');
      const rows = row.array().parse(page.items);
      const items = rows.slice(0, limit);
      return { items, total: page.total, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
    });
  }
}
