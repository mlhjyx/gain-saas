import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Header, HttpCode,
  Injectable, Param, Post, Req, ServiceUnavailableException, UseGuards,
} from '@nestjs/common';
import { maskEmailLocalPart } from '@gain-saas/shared';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod';
import { IdempotencyService } from '../shared/idempotency.service.js';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { PrismaService } from '../shared/prisma.service.js';
import { applyStatus, statusOptions, type StatusCommand } from './employee-status.js';
import { RealtimeEventsService } from './realtime-events.service.js';
import { lockMembershipActor } from './available-admin.js';
import { AuthThrottleService } from '../shared/auth-throttle.service.js';
import { normalizeEmailForThrottle } from './auth.helpers.js';
import { employeePosition, TenantGuard, type TenantRequestContext } from './tenant.guard.js';

const uuid = z.uuid().toLowerCase();
const request = z.strictObject({ requestId: uuid });
const statusChange = request.extend({
  reason:z.string().trim().min(1).max(200).regex(/^[^\p{Cc}\p{Cf}]+$/u),
  statusVersion:z.string().regex(/^[0-9a-f]{64}$/),
});
const create = request.extend({
  name: z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Cf}]+$/u),
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  position: z.enum(['sales','supervisor','admin']).default('sales'),
});
const assignment = statusChange.extend({
  name:create.shape.name, position:z.enum(['sales','supervisor','admin']),
});
const terminal = ['left','removed','departed','cancelled'];
type Tx = Prisma.TransactionClient;
type Action = 'create' | 'cancel' | 'resend';
type Command = { action: 'create'; input: z.infer<typeof create> } |
  { action: 'cancel' | 'resend'; input: { requestId: string; id: string } };
type Notice = { email: string; membershipId: string; requestId: string };

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new BadRequestException({error:{code:'VALIDATION_ERROR'}});
  return result.data;
}
const conflict = (code: string) => new ConflictException({error:{code}});
const forbidden = () => new ForbiddenException({error:{code:'COMPANY_ACCESS_PENDING'}});

// A reminder contains no activation credential. Delivery is deliberately
// unavailable until a separate identity notification channel is approved.
@Injectable()
export class EmployeeNotification {
  isAvailable(): boolean { return false; }
  async send(_message: Notice): Promise<void> { throw new Error('VERIFICATION_UNAVAILABLE'); }
}

async function authority(tx: Tx, tenant: TenantRequestContext, allowExisting=false) {
  const legacy=!tenant.identityOnly && allowExisting && tenant.role==='admin';
  if (!legacy && (!tenant.identityOnly || !tenant.canManageEmployees)) throw forbidden();
  const {workspaceId, userId, jti} = tenant;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'))`;
  const actor = await lockMembershipActor(tx,workspaceId,userId,true);
  if (legacy) {
    // Do not infer a new seat contract or grant enrollment from legacy admin status.
    const [session]=await tx.$queryRaw<Array<{clear:boolean}>>`
      SELECT public.app_employee_undisputed() AS clear FROM public.session s WHERE s.jti=${jti} AND s.realm='tenant'
        AND s.subject_type='user' AND s.subject_id=${userId} AND s.revoked_at IS NULL
        AND (s.workspace_id=${workspaceId}::uuid OR s.workspace_id IS NULL)
        AND s.expires_at>(clock_timestamp() AT TIME ZONE 'UTC')
        AND NOT EXISTS (SELECT FROM public.workspace_employee_policy WHERE workspace_id=${workspaceId}::uuid)
        AND NOT EXISTS (SELECT workspace_id FROM public.enterprise_owner_activation WHERE workspace_id=${workspaceId}::uuid)
        FOR SHARE OF s`;
    if (!session) throw forbidden();
    const company=await tx.enterprise.findUnique({where:{workspaceId},
      select:{ownerMembershipId:true,verificationStatus:true}});
    const ownerId=company?.ownerMembershipId??null;
    return {actorId:actor.id,ownerId,limit:null,legacy:true,verified:session.clear && (!company || company.verificationStatus==='verified'),
      positions:ownerId===actor.id?['sales','supervisor','admin']:['sales','supervisor']};
  }
  const [row] = await tx.$queryRaw<Array<{owner_id:string;seat_limit:number|null;position:string|null}>>`
    SELECT a.owner_id,a.seat_limit,m.position FROM public.app_employee_authority() a
      JOIN public.membership m ON m.id=${actor.id}::uuid
      JOIN public.session s ON s.workspace_id=m.workspace_id AND s.subject_id=m.user_id::text
      WHERE s.jti=${jti} AND s.realm='tenant' AND s.subject_type='user'
        AND s.revoked_at IS NULL AND s.expires_at > (clock_timestamp() AT TIME ZONE 'UTC') FOR SHARE OF s`;
  if (!row || (actor.id !== row.owner_id && row.position !== 'admin')) throw forbidden();
  return {
    actorId:actor.id, ownerId:row.owner_id, limit:row.seat_limit,legacy:false,verified:true,
    positions:actor.id === row.owner_id ? ['sales','supervisor','admin'] : ['sales','supervisor'],
  };
}

function available(limit:number|null, count:number) {
  return limit === null ? null : Math.max(0,limit-count);
}

@Controller('api/employees')
@UseGuards(TenantGuard)
export class EmployeesController {
  constructor(private readonly db:PrismaService, private readonly delivery:EmployeeNotification,
    private readonly idempotency:IdempotencyService, private readonly throttle:AuthThrottleService,
    private readonly realtime:RealtimeEventsService) {}

  // Revalidate the original grant as well as the current manager. Losing a
  // grant must stop reminders, but must not prevent releasing a reservation.
  private async reminderTargets(tx:Tx, workspaceId:string, ownerId:string, target?:string) {
    const openings = await tx.$queryRaw<Array<{
      id:string; issuer:string; request:string; name:string; email:string; position:string; fingerprint:string;
    }>>`
      SELECT m.id, g.user_id AS issuer, o.request_id AS request, m.employee_name AS name,
             u.email, m.position, o.fingerprint
      FROM public.employee_operation o
      JOIN public.membership m ON m.workspace_id=o.workspace_id AND m.id=o.membership_id
      JOIN public.users u ON u.id=m.user_id
      JOIN public.membership g ON g.workspace_id=o.workspace_id AND g.id=o.actor_id
      JOIN public.users gu ON gu.id=g.user_id
      WHERE o.workspace_id=${workspaceId}::uuid AND o.action='create' AND m.status='pending_activation'
        AND u.status='pending_activation' AND u.password_hash IS NULL
        AND g.role='admin' AND g.status='active' AND gu.status='active' AND btrim(gu.password_hash)<>''
        AND public.app_can_login_workspace(gu.id,o.workspace_id)
        AND (g.id=${ownerId}::uuid OR (g.position='admin' AND m.position<>'admin'))
        AND public.app_pending_employee_is_unique(m.id)
        ${target ? Prisma.sql`AND m.id=${target}::uuid FOR SHARE OF g,gu` : Prisma.empty}`;
    return new Set(openings.filter(o=>o.fingerprint===this.creationHash(workspaceId,o.issuer,{
      requestId:o.request,name:o.name,email:o.email,position:o.position,
    })).map(o=>o.id));
  }

  @Get()
  @Header('Cache-Control','no-store')
  async list(@Req() req:Request) {
    const tenant=req.tenant!;
    const {workspaceId}=tenant;
    const data=await this.db.withWorkspace(workspaceId,async tx=>{
      const access=await authority(tx,tenant,true);
      const {ownerId,limit,legacy}=access;
      const positions=legacy?[]:access.positions;
      const rows=await tx.membership.findMany({
        where:{workspaceId,status:{notIn:terminal}},orderBy:[{createdAt:'asc'},{id:'asc'}],
        select:{id:true,userId:true,employeeName:true,position:true,role:true,status:true,
          user:{select:{email:true,status:true}}},
      });
      const changes=await statusOptions(tx,workspaceId,access,this.idempotency,rows.length);
      const logins=await tx.auditLog.groupBy({by:['actorId'],where:{realm:'tenant',workspaceId,action:'auth.login'},
        _max:{at:true}});
      const last=new Map(logins.map(r=>[r.actorId,r._max.at]));
      const notices=await tx.$queryRaw<Array<{membership_id:string;notification:string}>>`
        SELECT DISTINCT ON (membership_id) membership_id,notification
          FROM public.employee_operation
          WHERE workspace_id=${workspaceId}::uuid AND action IN ('create','resend')
          ORDER BY membership_id,(notification='pending') DESC,created_at DESC,request_id DESC`;
      const latest=new Map(notices.map(n=>[n.membership_id,n.notification]));
      const reserved=rows.filter(r=>r.status==='pending_activation').length;
      const notificationAvailable=!legacy && this.delivery.isAvailable();
      const eligible=ownerId && notificationAvailable && limit!==null && rows.length<=limit
        ? await this.reminderTargets(tx,workspaceId,ownerId) : new Set<string>();
      return {
        positions,notificationAvailable,...(legacy && {statusOnly:true}),
        seats:{limit,reserved,used:rows.length-reserved,available:available(limit,rows.length)},
        employees:rows.map(r=>{
          const position=legacy && !r.position && r.role==='admin' && r.id!==ownerId
            ? 'admin' : employeePosition(r,ownerId);
          const change=changes.get(r.id);
          const notification=latest.get(r.id)??'none';
          const canCancel=r.status==='pending_activation' && positions.includes(position) &&
            ['pending_activation','disabled'].includes(r.user.status) && r.role===(position==='admin'?'admin':'member');
          return {id:r.id,...(r.userId===tenant.userId && {userId:r.userId}),name:r.employeeName,email:maskEmailLocalPart(r.user.email),position,status:r.status,
            accountStatus:r.user.status,lastLoginAt:last.get(r.userId)??null,canCancel,
            ...(change?.needsAssignment && {needsAssignment:true,canAssign:change.canAssign}),
            canPause:change?.canPause??false,canResume:change?.canResume??false,statusVersion:change?.statusVersion??'',
            ...(r.status==='pending_activation' && {notification}),
            canResend:canCancel && r.user.status==='pending_activation' && notification!=='pending' &&
              eligible.has(r.id)};
        }),
      };
    });
    return {data};
  }

  @Post()
  @HttpCode(200)
  @OwnsRequestIdempotency()
  open(@Req() req:Request,@Body() body:unknown) {
    return this.execute(req.tenant!,{action:'create',input:parse(create,body)});
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @OwnsRequestIdempotency()
  cancel(@Req() req:Request,@Param('id') id:string,@Body() body:unknown) {
    return this.execute(req.tenant!,{action:'cancel',input:{...parse(request,body),id:parse(uuid,id)}});
  }

  @Post(':id/resend')
  @HttpCode(200)
  @OwnsRequestIdempotency()
  resend(@Req() req:Request,@Param('id') id:string,@Body() body:unknown) {
    return this.execute(req.tenant!,{action:'resend',input:{...parse(request,body),id:parse(uuid,id)}});
  }

  @Post(':id/pause')
  @HttpCode(200)
  @OwnsRequestIdempotency()
  pause(@Req() req:Request,@Param('id') id:string,@Body() body:unknown) {
    return this.changeStatus(req.tenant!,{id:parse(uuid,id),action:'pause',...parse(statusChange,body)});
  }

  @Post(':id/resume')
  @HttpCode(200)
  @OwnsRequestIdempotency()
  resume(@Req() req:Request,@Param('id') id:string,@Body() body:unknown) {
    return this.changeStatus(req.tenant!,{id:parse(uuid,id),action:'resume',...parse(statusChange,body)});
  }

  @Post(':id/assign')
  @HttpCode(200)
  @OwnsRequestIdempotency()
  assign(@Req() req:Request,@Param('id') id:string,@Body() body:unknown) {
    return this.changeStatus(req.tenant!,{id:parse(uuid,id),action:'assign',...parse(assignment,body)});
  }

  private async changeStatus(tenant:TenantRequestContext,cmd:StatusCommand) {
    const {action,id}=cmd;
    const {workspaceId,userId}=tenant;
    const result=await this.db.withWorkspace(workspaceId,async tx=>{
      const access=await authority(tx,tenant,true);
      const occupied=await tx.membership.count({where:{workspaceId,status:{notIn:terminal}}});
      return applyStatus(tx,workspaceId,userId,access,cmd,this.idempotency,occupied,async()=>{
        // Emergency revocation must not compete with restorations or other employees.
        if (action==='pause') {
          await this.throttle.consume(this.throttle.keyFor('employee-pause:target',[workspaceId,id]),
            {limit:5,windowMs:15*60_000});
        } else await this.limit(action,workspaceId,access.actorId);
      });
    },{requireTopLevel:true}).finally(()=>this.throttle.pruneExpired());
    if (result) {
      if (action==='pause' || action==='assign') this.realtime.disconnectWorkspaceAccess(workspaceId,result.userId);
      this.realtime.disconnectSessions(result.sessions);
    }
    return {data:{id,notification:'none'}};
  }

  private creationHash(workspaceId:string, userId:string,
    input:{requestId:string;name:string;email:string;position:string}) {
    return this.idempotency.requestHash([workspaceId,userId,'create',input.requestId,input.name,input.email,input.position]);
  }

  // The shared throttle uses the current workspace transaction. Count
  // successful operations and mailbox conflicts, never a receipt replay.
  private async limit(action:Action|'resume'|'assign', workspace:string, actor:string) {
    const windowMs=15*60_000;
    const prefix='employee-'+action;
    await this.throttle.consume(this.throttle.keyFor(prefix+':workspace',workspace),{limit:120,windowMs});
    await this.throttle.consume(this.throttle.keyFor(prefix+':actor',[workspace,actor]),{limit:30,windowMs});
  }

  // Keep existing resend keys so a rollout preserves in-progress windows.
  // A delivery attempt consumes quota even if its final receipt says failed.
  private async limitNotice(workspace:string, id:string, email:string) {
    await this.throttle.consume(this.throttle.keyFor('employee-resend:target',[workspace,id]),
      {limit:1,windowMs:60_000});
    await this.throttle.consume(this.throttle.keyFor('employee-resend:mailbox',normalizeEmailForThrottle(email)),
      {limit:5,windowMs:15*60_000});
  }

  private async execute(tenant:TenantRequestContext,cmd:Command) {
    const {workspaceId,userId}=tenant;
    const {requestId}=cmd.input;
    const where={workspaceId_requestId:{workspaceId,requestId}};
    // Persist a canonical request hash, not a login-secret-dependent value.
    // A session key rotation must not strand a reservation.
    const fingerprint=cmd.action==='create'
      ? this.creationHash(workspaceId,userId,cmd.input)
      : this.idempotency.requestHash([workspaceId,userId,cmd.action,requestId,cmd.input.id]);
    const result=await this.db.withWorkspace(workspaceId,async tx=>{
      const {actorId,ownerId,positions,limit}=await authority(tx,tenant);
      const prior=await tx.employeeOperation.findUnique({where});
      if (prior) {
        if (prior.actorId!==actorId || prior.fingerprint!==fingerprint) throw conflict('REQUEST_CONFLICT');
        const target=await tx.membership.findUnique({where:{id:prior.membershipId},select:{position:true}});
        if (!target?.position || !positions.includes(target.position)) throw forbidden();
        return {data:{id:prior.membershipId,notification:prior.notification}};
      }
      let id:string, email:string, position:string;
      if (cmd.action==='create') {
        ({email,position}=cmd.input);
        if (!positions.includes(position)) throw forbidden();
        if (limit===null) throw conflict('SEATS_UNCONFIRMED');
        const count=await tx.membership.count({where:{workspaceId,status:{notIn:terminal}}});
        if (count>=limit) throw conflict('SEAT_LIMIT_REACHED');
        await this.limit(cmd.action,workspaceId,actorId);
        // Never attach an existing account or use its status as a public response.
        const uid=randomUUID();
        const inserted=await tx.$executeRaw`INSERT INTO public.users(id,email,status,updated_at)
          SELECT ${uid}::uuid,${email},'pending_activation',(clock_timestamp() AT TIME ZONE 'UTC')
          WHERE NOT EXISTS (SELECT FROM public.users WHERE lower(btrim(email))=${email})
          ON CONFLICT (email) DO NOTHING`;
        if (!inserted) {
          // Return a marker so that the throttle and redacted audit commit.
          // Do not disclose or record the matched email, account or enterprise.
          await tx.auditLog.create({data:{realm:'tenant',workspaceId,actorId:userId,
            action:'enterprise.employee.conflict',detail:{actorMembershipId:actorId,requestId}}});
          return null;
        }
        const member=await tx.membership.create({data:{workspaceId,userId:uid,position,employeeName:cmd.input.name,
          role:position==='admin'?'admin':'member',status:'pending_activation'}});
        id=member.id;
      } else {
        id=cmd.input.id;
        const [target]=await tx.$queryRaw<Array<{user_id:string;email:string;position:string;role:string}>>`
          SELECT m.user_id,u.email,m.position,m.role FROM public.membership m JOIN public.users u ON m.user_id=u.id
          WHERE m.workspace_id=${workspaceId}::uuid AND m.id=${id}::uuid AND m.status='pending_activation'
            AND (u.status='pending_activation' OR (${cmd.action}='cancel' AND u.status='disabled'))
            AND u.password_hash IS NULL FOR UPDATE OF m,u`;
        if (!target?.position || id===ownerId) throw conflict('EMPLOYEE_CHANGED');
        const [valid]=await tx.$queryRaw<{ok:boolean}[]>`
          SELECT public.app_pending_employee_is_unique(${id}::uuid) AS ok`;
        if (!valid?.ok) throw conflict('EMPLOYEE_CHANGED');
        ({email,position}=target);
        if (!positions.includes(position) || target.role!==(position==='admin'?'admin':'member')) throw forbidden();
        const original=await tx.employeeOperation.findFirst({
          where:{workspaceId,membershipId:id,action:'create'},
          select:{requestId:true,fingerprint:true,actor:{select:{userId:true}},target:{select:{employeeName:true}}},
        });
        // The receipt binds the original mailbox and position. A later change
        // must be reconciled; never send a reminder to a replacement mailbox.
        if (!original?.target.employeeName || original.fingerprint!==this.creationHash(workspaceId,original.actor.userId,{
          requestId:original.requestId,name:original.target.employeeName,email,position,
        })) throw conflict('EMPLOYEE_CHANGED');
        if (cmd.action==='cancel') {
          await this.limit(cmd.action,workspaceId,actorId);
          await tx.membership.update({where:{id},data:{status:'cancelled'}});
          await tx.user.update({where:{id:target.user_id},data:{status:'disabled'}});
        } else {
          if (limit===null) throw conflict('SEATS_UNCONFIRMED');
          if (await tx.membership.count({where:{workspaceId,status:{notIn:terminal}}})>limit) throw conflict('SEAT_LIMIT_REACHED');
          const pending=await tx.employeeOperation.findFirst({
            where:{workspaceId,membershipId:id,notification:'pending'},select:{requestId:true},
          });
          if (pending || !(await this.reminderTargets(tx,workspaceId,ownerId,id)).has(id)) {
            throw conflict('EMPLOYEE_CHANGED');
          }
        }
      }
      const notification=cmd.action==='cancel'?'none':this.delivery.isAvailable()?'pending':'unavailable';
      if (cmd.action==='resend') {
        if (notification==='unavailable') throw new ServiceUnavailableException({error:{code:'VERIFICATION_UNAVAILABLE'}});
        await this.limit(cmd.action,workspaceId,actorId);
      }
      if (notification==='pending') await this.limitNotice(workspaceId,id,email);
      // PostgreSQL now() denotes transaction start, possibly before a lock wait.
      const [{at}]=await tx.$queryRaw<{at:Date}[]>`SELECT clock_timestamp() AS at`;
      await tx.employeeOperation.create({data:{workspaceId,requestId,actorId,membershipId:id,createdAt:at,
        action:cmd.action,fingerprint,notification}});
      const actions:Record<Action,string>={create:'created',cancel:'cancelled',resend:'resent'};
      await tx.auditLog.create({data:{realm:'tenant',workspaceId,actorId:userId,target:id,
        action:'enterprise.employee.'+actions[cmd.action],detail:{position,requestId,actorMembershipId:actorId,notification}}});
      return {data:{id,notification},notice:notification==='pending'?{email,membershipId:id,requestId}:undefined};
    },{requireTopLevel:true}).finally(()=>this.throttle.pruneExpired());
    if (!result) throw conflict('EMPLOYMENT_CONFLICT');
    if (!result.notice) return {data:result.data};

    // Only the inserting request owns delivery. A lost result stays pending;
    // replay never automatically sends again or re-opens a cancelled identity.
    let notification='sent';
    try { await this.delivery.send(result.notice); } catch { notification='failed'; }
    const {id}=result.data;
    await this.db.withWorkspace(workspaceId,async tx=>{
      await tx.employeeOperation.update({where,data:{notification},select:{requestId:true}});
      await tx.auditLog.create({data:{realm:'tenant',workspaceId,actorId:userId,target:id,
        action:'enterprise.employee.notification',detail:{notification,requestId}}});
    });
    return {data:{id,notification}};
  }
}
