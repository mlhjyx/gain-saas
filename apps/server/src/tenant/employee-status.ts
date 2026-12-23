import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { IdempotencyService } from '../shared/idempotency.service.js';
import { hasOtherAvailableAdmin } from './available-admin.js';

type Tx = Prisma.TransactionClient;
type Authority = {actorId:string; ownerId:string; positions:string[]; limit:number|null};
type Candidate = {
  id:string; userId:string; role:string; position:string; status:string;
  revision:string; accountOk:boolean; resumable:boolean;
  issuer:string|null; opening:string|null; name:string; email:string; fingerprint:string|null;
};

export type StatusCommand = {
  action:'pause'|'resume'; id:string; requestId:string; reason:string; statusVersion:string;
};

const changed = () => new ConflictException({error:{code:'EMPLOYEE_CHANGED'}});
const forbidden = () => new ForbiddenException({error:{code:'COMPANY_ACCESS_PENDING'}});

// The directory and mutations share the same eligibility rules. Version is
// an opaque stale-form check only. The write still locks and authorizes both
// parties independently, including after an intervening pause and resume.
export async function statusOptions(tx:Tx, workspaceId:string, access:Authority,
  hashes:IdempotencyService, occupied:number, target?:string) {
  const rows = await tx.$queryRaw<Candidate[]>`
    SELECT m.id, m.user_id AS "userId", m.role, m.position, m.status, m.employee_name AS name, u.email,
           concat_ws('/',m.xmin,u.xmin,m.pause_request_id) AS revision,
           (u.status='active' AND btrim(u.password_hash)<>'') AS "accountOk",
           CASE WHEN m.status='paused' THEN public.app_employee_can_resume(m.id) ELSE false END AS resumable,
           o.request_id AS opening, o.fingerprint, g.user_id AS issuer
    FROM public.membership m JOIN public.users u ON u.id=m.user_id
    LEFT JOIN public.employee_operation o ON o.workspace_id=m.workspace_id AND o.membership_id=m.id AND o.action='create'
    LEFT JOIN public.membership g ON g.workspace_id=o.workspace_id AND g.id=o.actor_id
    WHERE m.workspace_id=${workspaceId}::uuid AND m.status IN ('active','paused')
      AND m.position IS NOT NULL AND m.id<>${access.actorId}::uuid AND m.id<>${access.ownerId}::uuid
      ${target ? Prisma.sql`AND m.id=${target}::uuid FOR UPDATE OF m,u` : Prisma.empty}`;
  const options = new Map<string,{canPause:boolean;canResume:boolean;statusVersion:string;member:Candidate}>();
  for (const row of rows) {
    if (!access.positions.includes(row.position) || row.role!==(row.position==='admin'?'admin':'member')) {
      if (target) throw forbidden();
      continue;
    }
    const statusVersion = hashes.requestHash([workspaceId,row.id,row.userId,row.revision,row.status,row.role,row.position]);
    // Revocation must remain possible during a seat dispute or platform ban.
    // Restoration additionally requires the original verified employment.
    const canResume = row.status==='paused' && row.resumable && row.accountOk && access.limit!==null &&
      occupied<=access.limit && !!row.issuer && !!row.opening &&
      row.fingerprint===hashes.requestHash([workspaceId,row.issuer,'create',row.opening,row.name,row.email,row.position]);
    options.set(row.id,{member:row,statusVersion,canPause:row.status==='active',canResume});
  }
  return options;
}

export async function applyStatus(tx:Tx, workspaceId:string, userId:string, access:Authority,
  cmd:StatusCommand, hashes:IdempotencyService, occupied:number) {
  const {id,action,requestId,statusVersion,reason}=cmd;
  if (id===access.ownerId || id===access.actorId) throw forbidden();
  const fingerprint=hashes.requestHash([workspaceId,userId,action,requestId,id,statusVersion,reason]);
  const prior=await tx.employeeOperation.findUnique({where:{workspaceId_requestId:{workspaceId,requestId}}});
  if (prior) {
    if (prior.actorId!==access.actorId || prior.fingerprint!==fingerprint || prior.action!==action ||
        prior.membershipId!==id) throw new ConflictException({error:{code:'REQUEST_CONFLICT'}});
    const member=await tx.membership.findFirst({where:{workspaceId,id},select:{position:true}});
    if (!member?.position || !access.positions.includes(member.position)) throw forbidden();
    return null;
  }
  const entry=(await statusOptions(tx,workspaceId,access,hashes,occupied,id)).get(id);
  if (!entry || entry.statusVersion!==statusVersion) throw changed();
  const {member}=entry;
  if (action==='resume') {
    if (access.limit===null) throw new ConflictException({error:{code:'SEATS_UNCONFIRMED'}});
    if (occupied>access.limit) throw new ConflictException({error:{code:'SEAT_LIMIT_REACHED'}});
    if (!entry.canResume) throw changed();
  } else {
    if (!entry.canPause) throw changed();
    if (member.role==='admin' && !await hasOtherAvailableAdmin(tx,workspaceId,id)) {
      throw new ConflictException({error:{code:'LAST_ADMIN'}});
    }
  }
  const status=action==='pause'?'paused':'active';
  await tx.membership.update({where:{workspaceId_id:{workspaceId,id}},
    data:{status,pauseRequestId:action==='pause'?requestId:null}});
  if (action==='resume') {
    const [decision]=await tx.$queryRaw<{ok:boolean}[]>`
      SELECT public.app_can_login_workspace(${member.userId}::uuid,${workspaceId}::uuid) AS ok`;
    if (!decision?.ok) throw changed();
  }
  const sessions=await tx.session.updateManyAndReturn({
    where:{realm:'tenant',subjectType:'user',subjectId:member.userId,revokedAt:null,OR:[{workspaceId},{workspaceId:null}]},
    data:{revokedAt:new Date()},select:{jti:true},
  });
  await tx.employeeOperation.create({data:{workspaceId,requestId,actorId:access.actorId,membershipId:id,
    action,fingerprint,notification:'none'}});
  await tx.auditLog.create({data:{realm:'tenant',workspaceId,actorId:userId,target:id,
    action:action==='pause'?'enterprise.employee.paused':'enterprise.employee.resumed',
    detail:{requestId,actorMembershipId:access.actorId,position:member.position,from:member.status,to:status,
      reason,revokedSessions:sessions.length}}});
  return {userId:member.userId,sessions};
}
