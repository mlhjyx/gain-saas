import { Body, Controller, Get, Header, HttpCode, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';
import { z } from 'zod';
import { canonicalDigest } from '../followup/followup-outcome.service.js';
import { conflict, forbidden, invalid, missing, uuid } from '../purchases/purchase-command.js';
import { actorForWrite, lockScope, type Tx } from '../purchases/purchase-scope.js';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { PrismaService } from '../shared/prisma.service.js';
import { lockMembershipActor } from './available-admin.js';
import { TenantGuard, type TenantRequestContext } from './tenant.guard.js';

const query = z.strictObject({
  projectId: uuid.optional(), cursor: uuid.optional(),
  limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/).transform(Number).default(25),
});
const progress = z.strictObject({
  projectId: uuid, version: z.number().int().positive().lt(2147483647), commandId: uuid,
  nextStep: z.string().trim().min(1).max(500).refine(s => !/[\u0000-\u001f\u007f]/u.test(s)),
});
type Grant = { position:string; scope:string; departmentId:string|null };
type Summary = { id:string; title:string; state:string; version:number; nextStep:string; canEdit:boolean };

// Positions set a ceiling. No position (including owner) grants business access by itself.
export function allowsProjectScope(position:string, scope:string, departmentId:string|null) {
  if (!['owner','admin','supervisor','sales'].includes(position)) return false;
  if (scope === 'self') return true;
  if (scope === 'department') return position !== 'sales' && !!departmentId;
  return scope === 'enterprise' && (position === 'owner' || position === 'admin');
}

async function resolveAccess(tx:Tx, ctx:TenantRequestContext, write:boolean) {
  if (!ctx.identityOnly || !ctx.onboardingCompleted) forbidden();
  const { workspaceId, userId } = ctx;
  if (write) await lockScope(tx, workspaceId);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'))`;
  const actor = await lockMembershipActor(tx, workspaceId, userId, false);
  await actorForWrite(tx, ctx);
  const [grant] = await tx.$queryRaw<(Grant & {sellerId:string})[]>`
    SELECT a.position, a.scope, a.department_id AS "departmentId", p.seller_company_id AS "sellerId"
    FROM public.app_employee_authority() authority
    JOIN public.employee_project_access a ON a.workspace_id=${workspaceId}::uuid AND a.membership_id=${actor.id}::uuid
    JOIN public.membership m ON m.workspace_id=a.workspace_id AND m.id=a.membership_id
    JOIN public.workspace w ON w.id=a.workspace_id
    JOIN public.purchase_mode p ON p.workspace_id=w.id AND p.seller_company_id=w.onboarding_company_id
    WHERE a.revoked_at IS NULL AND p.mode='active' AND w.onboarding_completed_at IS NOT NULL
      AND public.app_employee_undisputed() AND authority.owner_id IS NOT NULL
      AND a.position=CASE WHEN authority.owner_id=m.id THEN 'owner' ELSE m.position END
      AND (m.role='admin' AND a.position IN ('owner','admin')
        OR m.role='member' AND a.position IN ('sales','supervisor'))`;
  if (!grant || !allowsProjectScope(grant.position,grant.scope,grant.departmentId)) forbidden();
  return { ...grant, id:actor.id, workspaceId };
}

// Summary only. Participation text, matching buyers and past authorship are not grants.
function readable(g:Awaited<ReturnType<typeof resolveAccess>>) {
  const sameDepartment = Prisma.sql`EXISTS (
    SELECT FROM public.employee_project_access colleague
    WHERE colleague.workspace_id=p.workspace_id AND colleague.membership_id=m.id
      AND colleague.revoked_at IS NULL AND colleague.department_id=${g.departmentId}::uuid)`;
  // A supervisor's explicit collaborations cannot exceed the department
  // ceiling, including when they have only a self grant or no department.
  const eligible = g.position === 'supervisor' ? sameDepartment : Prisma.sql`true`;
  return Prisma.sql`
    FROM public.purchase_project p
    JOIN public.membership m ON m.workspace_id=p.workspace_id AND m.id=p.owner_membership_id
    JOIN public.users u ON u.id=m.user_id
    WHERE p.workspace_id=${g.workspaceId}::uuid AND p.seller_company_id=${g.sellerId}::uuid
      AND EXISTS (SELECT FROM public.employee_project_access current_access
        WHERE current_access.workspace_id=p.workspace_id AND current_access.membership_id=${g.id}::uuid
          AND current_access.revoked_at IS NULL AND current_access.position=${g.position}
          AND current_access.scope=${g.scope}
          AND current_access.department_id IS NOT DISTINCT FROM ${g.departmentId}::uuid)
      AND m.status='active' AND u.status='active'
      AND (m.id=${g.id}::uuid OR ${g.scope}='enterprise'
        OR (${g.scope}='department' AND ${sameDepartment})
        OR (${eligible} AND EXISTS (
          SELECT FROM public.employee_project_collaboration c
          WHERE c.workspace_id=p.workspace_id AND c.project_id=p.id AND c.owner_membership_id=m.id
            AND c.membership_id=${g.id}::uuid AND c.revoked_at IS NULL AND c.expires_at>statement_timestamp())))`;
}

@Controller('api/employees/projects')
@UseGuards(TenantGuard)
export class EmployeeProjectsController {
  constructor(private readonly db:PrismaService) {}

  @Get()
  @Header('Cache-Control','private, no-store')
  async list(@Req() req:Request, @Query() raw:unknown) {
    if (raw && typeof raw === 'object' && 'format' in raw) forbidden();
    const parsed=query.safeParse(raw);
    if (!parsed.success) invalid();
    const {projectId,cursor,limit}=parsed.data;
    const ctx=req.tenant!;
    return this.db.withWorkspace(ctx.workspaceId,async tx=>{
      const g=await resolveAccess(tx,ctx,false);
      const [page]=await tx.$queryRaw<Array<{total:number; items:Summary[]}>>`
        WITH visible AS (
          SELECT p.id ${readable(g)}
          ${projectId ? Prisma.sql`AND p.id=${projectId}::uuid` : Prisma.empty}
        ), page AS (
          SELECT p.id,p.title,p.state,p.version,
            CASE WHEN (SELECT e.kind FROM public.purchase_event e
              WHERE e.workspace_id=p.workspace_id AND e.project_id=p.id AND e.kind IN ('revoke','accepted','edit')
              ORDER BY e.version DESC LIMIT 1)='revoke' THEN '' ELSE p.next_step END AS "nextStep",
            (p.owner_membership_id=${g.id}::uuid AND p.state NOT IN ('won','lost')) AS "canEdit"
          FROM visible v JOIN public.purchase_project p ON p.id=v.id AND p.workspace_id=${ctx.workspaceId}::uuid
          ${cursor ? Prisma.sql`WHERE v.id>${cursor}::uuid` : Prisma.empty}
          ORDER BY v.id LIMIT ${limit+1}
        )
        SELECT (SELECT count(*)::int FROM visible) AS total, coalesce(json_agg(page ORDER BY id),'[]') AS items FROM page`;
      const items=page!.items.slice(0,limit);
      return {data:{items,total:page!.total,position:g.position,scope:g.scope,
        nextCursor:page!.items.length>limit ? items.at(-1)!.id : null}};
    });
  }

  @Post()
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @OwnsRequestIdempotency()
  async update(@Req() req:Request, @Body() raw:unknown) {
    const parsed=progress.safeParse(raw);
    if (!parsed.success) invalid();
    const {projectId,version,commandId,nextStep}=parsed.data;
    const ctx=req.tenant!, {workspaceId,userId}=ctx;
    return this.db.withWorkspace(workspaceId,async tx=>{
      const g=await resolveAccess(tx,ctx,true);
      const where={workspaceId,id:projectId,ownerMembershipId:g.id,sellerCompanyId:g.sellerId,
        owner:{is:{projectAccess:{is:{revokedAt:null,position:g.position,scope:g.scope,departmentId:g.departmentId}}}}};
      const project=await tx.purchaseProject.findFirst({where,select:{version:true,state:true}});
      if (!project) missing();
      const digest=canonicalDigest(['employee-project-progress',g.id,parsed.data]);
      const prior=await tx.purchaseEvent.findUnique({where:{workspaceId_commandId:{workspaceId,commandId}}});
      if (prior) {
        if (prior.digest!==digest || prior.actorId!==userId || prior.projectId!==projectId ||
            prior.version!==version+1 || prior.kind!=='edit') conflict('PURCHASE_COMMAND_CONFLICT','请核对原操作');
        return {data:{projectId,commandId,version:prior.version}};
      }
      if (project.version!==version) conflict('PURCHASE_VERSION_CONFLICT','请刷新项目后重试');
      if (project.state==='won' || project.state==='lost') forbidden();
      const updated=await tx.purchaseProject.updateMany({
        where:{...where,version},data:{nextStep,version:{increment:1}},
      });
      if (updated.count!==1) conflict('PURCHASE_VERSION_CONFLICT','请刷新项目后重试');
      const receipt={projectId,commandId,version:version+1};
      await tx.purchaseEvent.create({data:{workspaceId,...receipt,actorId:userId,digest,
        kind:'edit',occurredAt:new Date(),detail:{nextStep}}});
      await tx.auditLog.create({data:{workspaceId,realm:'tenant',actorId:userId,target:projectId,
        action:'employee.project.progress',detail:{commandId,version:version+1}}});
      return {data:receipt};
    },{requireTopLevel:true});
  }
}
