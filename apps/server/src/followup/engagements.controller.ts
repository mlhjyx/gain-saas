import {
  BadRequestException,
  Body,
  ConflictException,
  ForbiddenException,
  Controller,
  Get,
  Header,
  Inject,
  NotFoundException,
  Optional,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Request } from 'express';
import { EngineHttp } from '../bff/engine-http.js';
import { emptyHandoff, readDraftHandoff } from './draft-source.js';
import { verifyLeadHandoff } from './lead-handoff-verify.js';
import type { AppConfig } from '../config/configuration.js';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { IDEMPOTENCY_KEY_PATTERN, IDEMPOTENCY_TTL_MS } from '../shared/idempotency.service.js';
import { AuditService } from '../shared/audit.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { AdminGuard } from '../tenant/admin.guard.js';
import { lockMembershipActor } from '../tenant/available-admin.js';
import { TenantGuard, type TenantRequestContext } from '../tenant/tenant.guard.js';
import { customerRequestExpiry, employeeRouteEnabled, rejectCustomer } from '../tenant/employee-customer-access.js';
import { canonicalDigest } from './followup-outcome.service.js';
import { availableEngagementWhere, lockActiveOwner } from './ownership.js';
import { followupUuid } from './delivery-projection.js';

const deliverySummary = {
  id: true,
  qualifiedLeadId: true,
  qualificationEventId: true,
  leadId: true,
  icpId: true,
  icpVersion: true,
  snapshotVersion: true,
  contactRevision: true,
  candidateBatchRef: true,
  campaignId: true,
  validUntil: true,
  createdAt: true,
  contactPlans: {
    orderBy: { revision: 'desc' },
    select: { id: true, status: true, missingReason: true },
    take: 1,
  },
} satisfies Prisma.FollowupDeliverySelect;

function notFound(): never {
  throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '该跟进档案不存在' } });
}

function invalid(): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '跟进档案编号或分页参数无效' } });
}

type SummaryQuery = { after?: string; afterTouch?: string; afterThread?: string; limit?: string };

function cutoff(cursor: { id: string; createdAt: Date } | null) {
  return cursor ? { OR: [
    { createdAt: { gt: cursor.createdAt } },
    { createdAt: cursor.createdAt, id: { gt: cursor.id } },
  ] } : {};
}

function page<T extends { id: string }>(rows: T[], pageSize: number) {
  const items = rows.slice(0, pageSize);
  return { items, nextCursor: rows.length > pageSize ? items.at(-1)!.id : null };
}

@Controller('api/followup/engagements')
@UseGuards(TenantGuard)
export class FollowupEngagementsController {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly engine: EngineHttp,
    @Optional() private readonly crypto?: PiiCryptoService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  // TenantGuard authenticates the browser first. A closed route has a uniform
  // answer, even for an unknown or suspended assignment. Never look up a
  // target to decide whether to check the caller's session or workspace.
  private handoffBlock(tenant?: TenantRequestContext): 'disabled' | 'unreceived' | null {
    if (!tenant) {
      if (!this.config.FOLLOWUP_ENGAGEMENTS_ENABLED) notFound();
      rejectCustomer('AUTH_REQUIRED');
    }
    if (tenant.identityOnly) rejectCustomer('COMPANY_ACCESS_PENDING');
    if (tenant.role === 'member') {
      customerRequestExpiry(tenant);
      if (!this.config.FOLLOWUP_ENGAGEMENTS_ENABLED) rejectCustomer('CUSTOMER_ACTION_DENIED');
      if (!this.config.FOLLOWUP_MESSAGE_LINKS_ENABLED) return 'disabled';
      if (!employeeRouteEnabled(this.config, tenant.workspaceId, 'legacy.assigned-draft')) return 'unreceived';
    } else if (!this.config.FOLLOWUP_ENGAGEMENTS_ENABLED) notFound();
    return null;
  }

  /** S-186：按线索 ID 走服务端真实队列核验与公司级禁联判断，绝不伪造 queue='recommended'。 */
  @Get('by-lead/:leadId/verify-handoff')
  @Header('Cache-Control', 'no-store')
  async verifyHandoff(@Req() req: Request, @Param('leadId') id: string) {
    const blocked = this.handoffBlock(req.tenant);
    const leadId = followupUuid(id) ?? invalid();
    // A 404 tells older clients to use a cached lead or scan the queue.
    if (blocked) return { data: { confirmed: false, suppressed: false, sanctionsHold: false,
      reason: blocked === 'disabled' ? 'disabled' : 'not_found', lead: null } };
    return {
      data: await verifyLeadHandoff(this.prisma, this.engine, req.tenant!, leadId, this.crypto),
    };
  }

  @Get('by-lead/:leadId')
  @Header('Cache-Control', 'no-store')
  async byLead(
    @Req() req: Request, @Param('leadId') id: string, @Query('qualifiedLeadId') requested?: string,
  ) {
    const blocked = this.handoffBlock(req.tenant);
    const leadId = followupUuid(id) ?? invalid();
    const qualifiedLeadId = requested === undefined ? null : followupUuid(requested) ?? invalid();
    if (blocked) return { data: emptyHandoff(leadId, blocked) };
    return { data: await readDraftHandoff(
      this.prisma, this.engine, req.tenant!, leadId, qualifiedLeadId, this.config.FOLLOWUP_MESSAGE_LINKS_ENABLED,
      this.crypto, undefined, this.audit,
    ) };
  }

  @Get('by-qualified-lead/:qualifiedLeadId')
  @Header('Cache-Control', 'no-store')
  byQualifiedLead(
    @Req() req: Request, @Param('qualifiedLeadId') id: string,
    @Query() query: SummaryQuery,
  ) {
    return this.detail(req.tenant!, { qualifiedLeadId: followupUuid(id) ?? invalid() }, query);
  }

  @Get(':engagementId')
  @Header('Cache-Control', 'no-store')
  byId(
    @Req() req: Request, @Param('engagementId') id: string,
    @Query() query: SummaryQuery,
  ) {
    return this.detail(req.tenant!, { engagementId: followupUuid(id) ?? invalid() }, query);
  }

  /** 管理员为跟进档案指派或取消负责人（供成员按分配范围查看决策人公开职务与公司渠道）。 */
  @Post(':engagementId/owner')
  @OwnsRequestIdempotency()
  @UseGuards(AdminGuard)
  async assignOwner(
    @Req() req: Request,
    @Param('engagementId') rawId: string,
    @Body() rawBody: unknown,
  ) {
    if (!this.config.FOLLOWUP_ENGAGEMENTS_ENABLED) notFound();
    const engagementId = followupUuid(rawId) ?? invalid();
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) invalid();
    const { ownerMembershipId: rawOwner, version } = rawBody as Record<string, unknown>;
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1 || version > 2_147_483_647) {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '请重新读取跟进档案并提供有效版本' } });
    }
    const ownerMembershipId = rawOwner === null
      ? null
      : typeof rawOwner === 'string'
        ? followupUuid(rawOwner) ?? invalid()
        : invalid();

    return this.changeOwner(req, engagementId, { kind: 'owner', ownerMembershipId, version });
  }

  /** 只允许领取从未分配或已明确取消分配的跟进。 */
  @Post(':engagementId/claim')
  @OwnsRequestIdempotency()
  async claimOwner(@Req() req: Request, @Param('engagementId') rawId: string) {
    if (!this.config.FOLLOWUP_ENGAGEMENTS_ENABLED) notFound();
    return this.changeOwner(req, followupUuid(rawId) ?? invalid(), { kind: 'claim' });
  }

  private async changeOwner(
    req: Request, engagementId: string,
    action: { kind: 'claim' } | { kind: 'owner'; ownerMembershipId: string | null; version: number },
  ) {
    const { workspaceId, userId } = req.tenant!;
    const header = req.headers?.['idempotency-key'];
    const key = Array.isArray(header) ? header[0] : header;
    if (key && !IDEMPOTENCY_KEY_PATTERN.test(key)) {
      throw new BadRequestException({ error: { code: 'IDEMPOTENCY_KEY_INVALID' } });
    }
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'))`;
      const caller = await lockMembershipActor(tx, workspaceId, userId, action.kind === 'owner');
      const [session] = await tx.$queryRaw<{ valid: boolean }[]>`
        SELECT true AS valid FROM public.session WHERE jti=${req.tenant!.jti}
          AND realm='tenant' AND subject_type='user' AND subject_id=${userId}
          AND (workspace_id=${workspaceId}::uuid OR workspace_id IS NULL)
          AND revoked_at IS NULL AND expires_at>(clock_timestamp() AT TIME ZONE 'UTC')
          AND ${req.tenant!.exp} > extract(epoch FROM clock_timestamp())
          AND public.app_employee_undisputed()
          AND NOT EXISTS (SELECT FROM public.workspace_employee_policy WHERE workspace_id=${workspaceId}::uuid)
          AND NOT EXISTS (SELECT workspace_id FROM public.enterprise_owner_activation WHERE workspace_id=${workspaceId}::uuid)
          FOR SHARE`;
      if (!session) throw new ForbiddenException({error:{code:'NOT_A_MEMBER'}});
      const [engagement] = await tx.$queryRaw<Array<{ ownerId: string | null; state: string; version: number }>>`
        SELECT owner_membership_id AS "ownerId", state, version FROM public.followup_engagement
        WHERE workspace_id = ${workspaceId}::uuid AND id = ${engagementId}::uuid FOR UPDATE`;
      if (!engagement) notFound();
      const previous = engagement.ownerId;
      const ownerMembershipId = action.kind === 'claim' ? caller.id : action.ownerMembershipId;
      const assigned = () => new ConflictException({
        error: { code: 'ENGAGEMENT_ALREADY_ASSIGNED', message: '该跟进已有负责人，失效负责人请通过交接流程处理' },
      });
      if (previous !== null && !await lockActiveOwner(tx, workspaceId, previous, 'current')) throw assigned();

      // The generic cache bypasses current ownership checks. Check and save
      // the receipt under the same row lock, binding the key to the caller.
      const scope = `POST /api/followup/engagements/:engagementId/${action.kind}/${engagementId}`;
      const receipt = key ? { workspaceId, scope, key } : null;
      const requestHash = canonicalDigest([caller.id, req.body ?? null, action]);
      if (receipt) {
        const prior = await tx.idempotencyRecord.findUnique({ where: { workspaceId_scope_key: receipt } });
        if (prior) {
          if (prior.requestHash !== requestHash) {
            throw new ConflictException({ error: { code: 'IDEMPOTENCY_KEY_REUSED' } });
          }
          if (previous !== ownerMembershipId) throw assigned();
          return prior.responseBody;
        }
      }
      if (action.kind === 'claim') {
        if (previous !== null) throw assigned();
        if (['paused', 'closed'].includes(engagement.state)) {
          throw new ConflictException({
            error: { code: 'ENGAGEMENT_NOT_CLAIMABLE', message: '该跟进已暂停或已关闭，当前不能领取' },
          });
        }
      } else {
        // Exact retries above return the original receipt. New writes must use the version the admin saw.
        if (action.version !== engagement.version) {
          throw new ConflictException({
            error: { code: 'ENGAGEMENT_VERSION_CONFLICT', message: '跟进档案已经更新，请核对当前负责人后再操作' },
          });
        }
        if (ownerMembershipId !== null && !await lockActiveOwner(tx, workspaceId, ownerMembershipId, 'recipient')) {
          throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '目标成员不在当前活跃工作空间内' } });
        }
      }
      const updated = await tx.followupEngagement.update({
        where: { id: engagementId, workspaceId },
        data: { ownerMembershipId, version: { increment: 1 } },
        select: { id: true, ownerMembershipId: true, updatedAt: true },
      });
      const body = { data: { ...updated, updatedAt: updated.updatedAt.toISOString() } };
      if (receipt) {
        await tx.idempotencyRecord.create({ data: {
          ...receipt, requestHash, responseStatus: 201, responseBody: body,
          expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
        } });
      }
      await tx.auditLog.create({ data: {
        realm: 'tenant', actorId: userId, workspaceId, target: engagementId,
        action: action.kind === 'claim' ? 'followup.engagement.claim_owner' : 'followup.engagement.assign_owner',
        detail: { ownerMembershipId, previousOwnerMembershipId: previous },
      } });
      return body;
    });
  }

  private async detail(
    tenant: TenantRequestContext, key: { engagementId: string } | { qualifiedLeadId: string },
    { after, afterTouch, afterThread, limit }: SummaryQuery,
  ) {
    if (!this.config.FOLLOWUP_ENGAGEMENTS_ENABLED) notFound();
    if (limit !== undefined && (typeof limit !== 'string' || !/^(?:[1-9]\d?|100)$/.test(limit))) invalid();
    const cursorId = after === undefined ? null : followupUuid(after) ?? invalid();
    const touchCursorId = afterTouch === undefined ? null : followupUuid(afterTouch) ?? invalid();
    const threadCursorId = afterThread === undefined ? null : followupUuid(afterThread) ?? invalid();
    const pageSize = limit === undefined ? 25 : Number(limit);

    const { workspaceId } = tenant;
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      const selected = 'qualifiedLeadId' in key ? await tx.followupDelivery.findUnique({
        where: { workspaceId_qualifiedLeadId: { workspaceId, qualifiedLeadId: key.qualifiedLeadId } },
        select: deliverySummary,
      }) : null;
      const engagement = await tx.followupEngagement.findFirst({
        where: {
          ...availableEngagementWhere(workspaceId, tenant.role === 'admin'),
          ...('engagementId' in key ? { id: key.engagementId } : {
            deliveries: { some: { workspaceId, qualifiedLeadId: key.qualifiedLeadId } },
          }),
        },
        select: {
          id: true, buyerCompanyId: true, productLineId: true, sellerCompanyId: true,
          ownerMembershipId: true, state: true, holdReason: true, version: true, createdAt: true, updatedAt: true,
        },
      });
      if (!engagement) notFound();
      const scope = { workspaceId, engagementId: engagement.id };
      const cursor = cursorId ? await tx.followupDelivery.findFirst({
        where: { ...scope, id: cursorId }, select: { id: true, createdAt: true },
      }) : null;
      if (cursorId && !cursor) invalid();
      const rows = await tx.followupDelivery.findMany({
        where: { ...scope, ...cutoff(cursor) },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: pageSize + 1,
        select: deliverySummary,
      });
      const summary = await this.activity(tx, scope, touchCursorId, threadCursorId, pageSize);
      return {
        data: {
          ...engagement,
          selectedDelivery: selected,
          deliveries: page(rows, pageSize),
          ...summary,
        },
      };
    }, { isolationLevel: 'RepeatableRead' });
  }

  private async activity(
    tx: Prisma.TransactionClient, scope: { workspaceId: string; engagementId: string },
    touchId: string | null, threadId: string | null, limit: number,
  ) {
    if (!this.config.FOLLOWUP_MESSAGE_LINKS_ENABLED) return { touches: page([], limit), threads: page([], limit) };
    const [touchCursor, threadCursor] = await Promise.all([
      touchId ? tx.followupTouch.findFirst({ where: { ...scope, id: touchId }, select: { id: true } }) : null,
      threadId ? tx.followupThread.findFirst({ where: { ...scope, id: threadId, claimState: 'linked' }, select: { id: true } }) : null,
    ]);
    if ((touchId && !touchCursor) || (threadId && !threadCursor)) invalid();
    const [touches, threads] = await Promise.all([
      tx.followupTouch.findMany({
        where: scope, take: limit + 1,
        ...(touchCursor && { cursor: { id: touchCursor.id }, skip: 1 }),
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, deliveryId: true, draftId: true, createdAt: true, channel: true,
          draft: { select: { status: true } } },
      }),
      tx.followupThread.findMany({
        where: { ...scope, claimState: 'linked' }, take: limit + 1,
        ...(threadCursor && { cursor: { id: threadCursor.id }, skip: 1 }),
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, touchId: true, createdAt: true,
          messages: {
            where: { erasedAt: null }, orderBy: [{ arrivedAt: 'desc' }, { id: 'desc' }], take: 10,
            select: { id: true, direction: true, sendId: true, replyId: true, arrivedAt: true,
              send: { select: { attempt: true, status: true, deliveryState: true } } },
          } },
      }),
    ]);
    return { touches: page(touches, limit), threads: page(threads, limit) };
  }
}
