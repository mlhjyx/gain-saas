import { Body, Controller, Get, Header, HttpCode, Inject, NotFoundException, Post, Query, Req, UseGuards } from '@nestjs/common';
import { maskEmailLocalPart } from '@gain-saas/shared';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';
import { z } from 'zod';
import { canonicalDigest } from '../followup/followup-outcome.service.js';
import { conflict, forbidden, invalid, uuid } from '../purchases/purchase-command.js';
import { actorForWrite, lockScope, requireActive, type Tx } from '../purchases/purchase-scope.js';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { lockMembershipActor } from '../tenant/available-admin.js';
import { TenantGuard, type TenantRequestContext } from '../tenant/tenant.guard.js';

const fields = { projectId: uuid, version: z.number().int().positive().lt(2147483647), requestId: uuid };
export const handoverCommand = z.discriminatedUnion('action', [
  z.strictObject({ ...fields, action: z.literal('offer'), recipientId: uuid }),
  z.strictObject({ ...fields, action: z.literal('accept') }),
  z.strictObject({ ...fields, action: z.literal('cancel') }),
]);
const listQuery = z.strictObject({ cursor: uuid.optional() });
const pageSize = 25;

type Person = { id: string; userId: string; name: string | null; email: string; admin: boolean;
  active: boolean; eligible: boolean; revision: string };
type Project = { id: string; title: string; version: number; ownerId: string; sellerId: string;
  adminId: string | null; recipientId: string | null; binding: string | null };
type Related = { id: string; projectId: string; ownerId: string | null; version: number; shared: boolean; sellerId: string | null };
type Command = z.infer<typeof handoverCommand>;

function changed(): never {
  conflict('HANDOVER_CHANGED', '交接对象或授权已变更，请刷新后核对');
}

function label(person: Person | undefined) {
  return person ? person.name?.trim() || maskEmailLocalPart(person.email) : null;
}

// One purchase event per project revision. Any intervening project edit
// invalidates the old offer. Filter by recipient before counting or paging.
async function projects(tx: Tx, ws: string, recipient?: string, cursor?: string, target?: string) {
  const where = Prisma.sql`
    FROM public.purchase_project p
    JOIN public.membership m ON m.workspace_id=p.workspace_id AND m.id=p.owner_membership_id
    JOIN public.users u ON u.id=m.user_id
    LEFT JOIN public.purchase_event e ON e.workspace_id=p.workspace_id AND e.project_id=p.id
      AND e.version=p.version AND e.kind='handover_offer'
    WHERE p.workspace_id=${ws}::uuid AND (m.status<>'active' OR u.status<>'active')
      ${recipient ? Prisma.sql`AND e.detail->>'recipientId'=${recipient}` : Prisma.empty}
      ${target ? Prisma.sql`AND p.id=${target}::uuid` : Prisma.empty}`;
  const total = target ? 0 : (await tx.$queryRaw<{ n:number }[]>`SELECT count(*)::int AS n ${where}`)[0]!.n;
  const rows = await tx.$queryRaw<Project[]>`
    SELECT p.id,p.title,p.version,p.owner_membership_id AS "ownerId",p.seller_company_id AS "sellerId",
           e.detail->>'adminId' AS "adminId",e.detail->>'recipientId' AS "recipientId",e.detail->>'binding' AS binding
    ${where} ${cursor ? Prisma.sql`AND p.id>${cursor}::uuid` : Prisma.empty}
    ORDER BY p.id LIMIT ${pageSize+1} ${target ? Prisma.sql`FOR UPDATE OF p` : Prisma.empty}`;
  return { rows:rows.slice(0,pageSize), total, nextCursor:rows.length>pageSize ? rows[pageSize-1]!.id : null };
}

async function people(tx: Tx, ws: string, ids?: string[], lock=false) {
  if (ids && ids.length===0) return new Map<string,Person>();
  const rows=await tx.$queryRaw<Person[]>`
    SELECT m.id,m.user_id AS "userId", m.employee_name AS name,u.email,m.role='admin' AS admin,
      (m.status='active' AND u.status='active') AS active,
      (m.status='active' AND u.status='active' AND public.app_can_login_workspace(m.user_id,m.workspace_id)) AS eligible,
      concat_ws('/',m.xmin,u.xmin) AS revision
    FROM public.membership m JOIN public.users u ON u.id=m.user_id
    WHERE m.workspace_id=${ws}::uuid
      ${ids ? Prisma.sql`AND m.id IN (${Prisma.join(ids.map(id=>Prisma.sql`${id}::uuid`))})` : Prisma.empty}
    ORDER BY m.id ${lock ? Prisma.sql`FOR SHARE OF m,u` : Prisma.empty}`;
  return new Map(rows.map(row=>[row.id,row]));
}

// Only an explicit delivery or linked mail thread establishes a relationship.
// Never infer ownership from buyer name, mailbox, or other CRM similarities.
async function related(tx:Tx, ws:string, ids:string[], lock=false) {
  if (!ids.length) return [];
  return tx.$queryRaw<Related[]>`
    WITH links AS (
      SELECT l.project_id, d.engagement_id
      FROM public.purchase_link l
      JOIN public.purchase_source s ON s.workspace_id=l.workspace_id AND s.id=l.source_id
      JOIN public.followup_delivery d ON d.workspace_id=s.workspace_id AND d.id=s.delivery_id
      WHERE l.workspace_id=${ws}::uuid AND l.active
      UNION
      SELECT l.project_id, t.engagement_id
      FROM public.purchase_link l
      JOIN public.purchase_source s ON s.workspace_id=l.workspace_id AND s.id=l.source_id
      JOIN public.followup_thread t ON t.workspace_id=s.workspace_id AND t.id=s.thread_id
      WHERE l.workspace_id=${ws}::uuid AND l.active AND s.origin='mail' AND t.claim_state='linked'
    )
    SELECT f.id,x.project_id AS "projectId", f.owner_membership_id AS "ownerId", f.version,
      f.seller_company_id AS "sellerId",
      x.shared
    FROM public.followup_engagement f JOIN (
      SELECT project_id,engagement_id,count(*) OVER (PARTITION BY engagement_id)>1 AS shared FROM links
    ) x ON x.engagement_id=f.id
    WHERE f.workspace_id=${ws}::uuid AND x.project_id IN (${Prisma.join(ids.map(id=>Prisma.sql`${id}::uuid`))})
    ORDER BY f.id ${lock ? Prisma.sql`FOR UPDATE OF f` : Prisma.empty}`;
}

export function blocked(project:Project, links:Related[]) {
  return links.some(row=>row.shared || row.ownerId!==project.ownerId ||
    (row.sellerId!==null && row.sellerId!==project.sellerId));
}

// Recheck all three identities, including a pause followed by reactivation.
// The digest is a stale-state guard, never a grant or a replacement for RLS.
export function snapshot(p:Project, version:number, owner:Person, admin:Person, recipient:Person, links:Related[]) {
  return canonicalDigest([p.id,p.sellerId,version,owner.id,owner.revision,admin.id,admin.revision,
    recipient.id,recipient.revision,links.map(f=>[f.id,f.ownerId,f.version])]);
}

function current(p:Project, members:Map<string,Person>, links:Related[]) {
  const owner=members.get(p.ownerId);
  const admin=p.adminId && members.get(p.adminId);
  const recipient=p.recipientId && members.get(p.recipientId);
  return !!(owner && !owner.active && admin && admin.admin && admin.eligible && recipient && recipient.eligible &&
    !blocked(p,links) && p.binding===snapshot(p,p.version,owner,admin,recipient,links));
}

async function authorize(tx:Tx, ctx:TenantRequestContext, write=false) {
  if (ctx.identityOnly) forbidden();
  // Page reads use a stable snapshot without serializing ingestion.
  const space=write ? await lockScope(tx,ctx.workspaceId) : await tx.workspace.findUnique({
    where:{id:ctx.workspaceId},select:{status:true,onboardingCompanyId:true,purchaseMode:true},
  });
  if (space?.status!=='ACTIVE' || space.purchaseMode?.sellerCompanyId!==space.onboardingCompanyId) forbidden();
  requireActive(space.purchaseMode?.mode);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'))`;
  // Lock the account before the session in the same order as suspension.
  if (write) await lockMembershipActor(tx,ctx.workspaceId,ctx.userId,false);
  const actor=await actorForWrite(tx,ctx);
  const [gate]=await tx.$queryRaw<{ok:boolean}[]>`
    SELECT public.app_can_login_workspace(${ctx.userId}::uuid,${ctx.workspaceId}::uuid)
      AND public.app_employee_undisputed()
      AND NOT EXISTS (SELECT FROM public.workspace_employee_policy WHERE workspace_id=${ctx.workspaceId}::uuid)
      AND NOT EXISTS (SELECT workspace_id FROM public.enterprise_owner_activation WHERE workspace_id=${ctx.workspaceId}::uuid) AS ok`;
  if (!gate?.ok) forbidden();
  return actor;
}

function identities(rows:Project[]) {
  return rows.flatMap(row=>[row.ownerId,...(row.adminId?[row.adminId]:[]),...(row.recipientId?[row.recipientId]:[])]);
}

@Controller('api/purchase-handovers')
@UseGuards(TenantGuard)
export class PurchaseHandoverController {
  constructor(private readonly db:PrismaService, @Inject(APP_CONFIG) private readonly config:AppConfig) {}

  private requireEnabled() {
    // A handover must never skip the linked follow-ups during a rollback.
    if (!this.config.FOLLOWUP_ENGAGEMENTS_ENABLED) {
      throw new NotFoundException({error:{code:'NOT_FOUND'}});
    }
  }

  @Get()
  @Header('Cache-Control','private, no-store')
  async list(@Req() req:Request,@Query() input:unknown) {
    this.requireEnabled();
    const query=listQuery.safeParse(input);
    if (!query.success) invalid();
    const ctx=req.tenant!, ws=ctx.workspaceId;
    return this.db.withWorkspace(ws,async tx=>{
      const actor=await authorize(tx,ctx);
      const {rows,total,nextCursor}=await projects(tx,ws,actor.admin?undefined:actor.id,query.data.cursor);
      const members=await people(tx,ws,actor.admin?undefined:identities(rows));
      const relatedRows=await related(tx,ws,rows.map(p=>p.id));
      const targets=actor.admin ? [...members.values()].filter(m=>m.eligible) : [];
      const labels=new Map<string,number>();
      for (const target of targets) {
        const text=label(target)!;
        labels.set(text,(labels.get(text)??0)+1);
      }
      const candidates=targets.map(target=>{
        const name=label(target)!;
        return {id:target.id,name:labels.get(name)===1?name:name+' · '+target.id.slice(0,8)};
      });
      const items=rows.map(p=>{
        const links=relatedRows.filter(f=>f.projectId===p.id);
        const held=blocked(p,links);
        const offered=!!p.recipientId;
        const stale=offered && !current(p,members,links);
        return {projectId:p.id,version:p.version,title:actor.admin?p.title:null,
          formerOwnerName:actor.admin?label(members.get(p.ownerId)):null,
          recipientId:actor.admin?p.recipientId:null,
          recipientName:actor.admin && p.recipientId ? label(members.get(p.recipientId)):null,
          canOffer:actor.admin && !held,canCancel:actor.admin && offered,
          canAccept:p.recipientId===actor.id && !stale,stale,followupCount:links.length,blocked:held};
      });
      return {data:{admin:actor.admin,total,nextCursor,candidates,items}};
    },{isolationLevel:'RepeatableRead'});
  }

  @Post()
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @OwnsRequestIdempotency()
  async change(@Req() req:Request,@Body() input:unknown) {
    this.requireEnabled();
    const parsed=handoverCommand.safeParse(input);
    if (!parsed.success) invalid();
    const ctx=req.tenant!, cmd=parsed.data;
    return this.db.withWorkspace(ctx.workspaceId,async tx=>{
      const actor=await authorize(tx,ctx,true);
      return {data:await apply(tx,ctx,actor,cmd)};
    },{requireTopLevel:true});
  }
}

async function apply(tx:Tx, ctx:TenantRequestContext, actor:{id:string;admin:boolean},cmd:Command) {
  const {workspaceId:ws,userId}=ctx;
  const {action,projectId,requestId}=cmd;
  if (action!=='accept' && !actor.admin) forbidden();
  const digest=canonicalDigest(['purchase-handover',actor.id,cmd]);
  const prior=await tx.purchaseEvent.findUnique({where:{workspaceId_commandId:{workspaceId:ws,commandId:requestId}}});
  if (prior) {
    if (prior.digest!==digest || prior.actorId!==userId || prior.kind!=='handover_'+action ||
        prior.projectId!==projectId || prior.version!==cmd.version+1) changed();
    return {projectId,version:prior.version,action,requestId};
  }
  const {rows}=await projects(tx,ws,undefined,undefined,projectId);
  const p=rows[0];
  if (!p || (action==='accept' && p.recipientId!==actor.id)) changed();
  if (cmd.version!==p.version || (action==='cancel' && !p.recipientId)) changed();
  const ids=[...identities(rows),actor.id];
  if (cmd.action==='offer') ids.push(cmd.recipientId);
  const members=await people(tx,ws,ids,true);
  const owner=members.get(p.ownerId),me=members.get(actor.id);
  if (!owner || owner.active || !me?.eligible || (!me.admin && action!=='accept')) changed();
  const links=await related(tx,ws,[projectId],true);
  const version=p.version+1;
  let binding:string|null=null;
  if (cmd.action==='offer') {
    const recipient=members.get(cmd.recipientId);
    if (!recipient?.eligible || blocked(p,links)) changed();
    binding=snapshot(p,version,owner,me,recipient,links);
  }
  if (action==='accept' && !current(p,members,links)) changed();
  const updated=await tx.purchaseProject.updateMany({
    where:{id:projectId,workspaceId:ws,version:p.version,ownerMembershipId:p.ownerId},
    data:{version,...(action==='accept' && {ownerMembershipId:actor.id})},
  });
  if (updated.count!==1) changed();
  if (action==='accept') {
    for (const link of links) {
      const result=await tx.followupEngagement.updateMany({
        where:{workspaceId:ws,id:link.id,version:link.version,ownerMembershipId:p.ownerId},
        data:{ownerMembershipId:actor.id,version:{increment:1}},
      });
      if (result.count!==1) changed();
    }
  }
  const detail={previousOwnerId:p.ownerId,adminId:action==='offer'?actor.id:p.adminId,
    recipientId:cmd.action==='offer'?cmd.recipientId:p.recipientId,binding,
    engagementIds:links.map(f=>f.id)};
  await tx.purchaseEvent.create({data:{workspaceId:ws,projectId,version,actorId:userId,
    commandId:requestId,digest,kind:'handover_'+action,occurredAt:new Date(),detail}});
  await tx.auditLog.create({data:{workspaceId:ws,realm:'tenant',actorId:userId,target:projectId,
    action:'purchase.handover.'+action,detail:{...detail,requestId,version}}});
  return {projectId,version,action,requestId};
}
