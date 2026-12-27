import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { IdempotencyService } from '../shared/idempotency.service.js';
import { hasOtherAvailableAdmin } from './available-admin.js';
import type { tryRecordNumberedPause } from './employee-pause-boundary.js';

type Tx = Prisma.TransactionClient;
type Authority = {
  actorId:string; ownerId:string|null; positions:string[]; limit:number|null; legacy?:boolean; verified?:boolean;
  organization?:boolean; managed?:string[];
};
type Candidate = {
  id:string; userId:string; role:string; position:string|null; status:string;
  revision:string; accountOk:boolean; resumable:boolean;
  handover:string|null; assigned:string|null; assignmentBinding:string|null; sole:boolean; pausedBinding:string|null; pauseAction:string|null;
  issuer:string|null; opening:string|null; name:string|null; email:string; fingerprint:string|null;
  transfer?:string|null; transferBinding?:string|null; delegation?:string|null;
};

export type StatusCommand = {
  id:string; requestId:string; reason:string; statusVersion:string;
} & ({action:'pause'|'resume'} | {action:'assign';name:string;position:'admin'|'sales'|'supervisor'});

type Subject = Pick<Candidate, 'id'|'userId'|'email'|'role'|'position'|'name'|'handover'>;

export function employeeStatusBinding(hashes:IdempotencyService, workspaceId:string, row:Subject) {
  return hashes.requestHash([workspaceId,row.id,row.userId,row.email,row.role,row.position,row.name,row.handover]);
}

// The original form version and reason belong to the request. Never rebuild
// its fingerprint from a later membership or replace the initiating user.
export function employeeStatusFingerprint(
  hashes:IdempotencyService, workspaceId:string, userId:string, cmd:StatusCommand,
) {
  return hashes.requestHash([workspaceId,userId,cmd.action,cmd.requestId,cmd.id,cmd.statusVersion,cmd.reason,
    ...(cmd.action==='assign'?[cmd.position,cmd.name]:[])]);
}

function permitted(access:Authority, row:Candidate, pending:boolean) {
  if (pending) return access.actorId===access.ownerId && row.role==='member';
  if (access.legacy && row.position===null) {
    return row.role==='member' || (row.role==='admin' && access.actorId===access.ownerId);
  }
  return !!row.position && access.positions.includes(row.position) &&
    row.role===(row.position==='admin'?'admin':'member');
}

const changed = () => new ConflictException({error:{code:'EMPLOYEE_CHANGED'}});
const forbidden = () => new ForbiddenException({error:{code:'COMPANY_ACCESS_PENDING'}});

// The directory and mutations share the same eligibility rules. Version is
// an opaque stale-form check only. The write still locks and authorizes both
// parties independently, including after an intervening pause and resume.
export async function statusOptions(tx:Tx, workspaceId:string, access:Authority,
  hashes:IdempotencyService, occupied:number, target?:string, purpose?:'managedPause') {
  if (access.managed && target && !access.managed.includes(target)) throw forbidden();
  if (access.managed?.length === 0) return new Map<string,never>();
  // The original hiring receipt is only used to validate a non-legacy
  // restoration. Do not scan openings under a legacy pause's target lock.
  // Keep the directory, replay, assignment and restore queries intact.
  const readOpening = !(purpose === 'managedPause' && target && access.legacy);
  const rows = await tx.$queryRaw<Candidate[]>`
    SELECT m.id, m.user_id AS "userId", m.role, m.position, m.status, m.employee_name AS name, u.email,
           concat_ws('/',m.xmin,u.xmin,m.pause_request_id) AS revision,
           (u.status='active' AND btrim(u.password_hash)<>'') AS "accountOk",
           CASE WHEN m.status='paused' THEN public.app_employee_can_resume(m.id) ELSE false END AS resumable,
           h.reference AS handover, h.sole, assignment.request_id AS assigned, assignment.subject_binding AS "assignmentBinding",
           pause.subject_binding AS "pausedBinding",pause.action AS "pauseAction",
           ${access.organization ? Prisma.sql`
             om.request_id AS transfer,
             CASE WHEN om.request_id IS NOT NULL AND public.app_employee_organization_version(m.id) IS NOT NULL
               THEN om.subject_binding END AS "transferBinding",` : Prisma.empty}
           ${access.managed ? Prisma.sql`delegation.request_id AS delegation,` : Prisma.empty}
           ${readOpening ? Prisma.sql`o.request_id AS opening, o.fingerprint, g.user_id AS issuer`
             : Prisma.sql`NULL::uuid AS opening, NULL::text AS fingerprint, NULL::uuid AS issuer`}
    FROM public.membership m JOIN public.users u ON u.id=m.user_id
    CROSS JOIN LATERAL public.app_employee_handover(m.id) h
    LEFT JOIN public.employee_operation assignment ON assignment.workspace_id=m.workspace_id
      AND assignment.membership_id=m.id AND assignment.action='assign' AND assignment.handover_ref=h.reference
    LEFT JOIN public.employee_operation pause ON pause.workspace_id=m.workspace_id
      AND pause.membership_id=m.id AND pause.request_id=m.pause_request_id
    ${readOpening ? Prisma.sql`LEFT JOIN public.employee_operation o ON o.workspace_id=m.workspace_id AND o.membership_id=m.id AND o.action='create'
    LEFT JOIN public.membership g ON g.workspace_id=o.workspace_id AND g.id=o.actor_id` : Prisma.empty}
    ${access.organization ? Prisma.sql`
      LEFT JOIN public.employee_organization_member om ON om.workspace_id=m.workspace_id AND om.membership_id=m.id
        AND om.handover_ref IS NOT DISTINCT FROM h.reference` : Prisma.empty}
    ${access.managed ? Prisma.sql`
      JOIN public.employee_management_scope delegation ON delegation.workspace_id=m.workspace_id
        AND delegation.membership_id=m.id AND delegation.manager_id=${access.actorId}::uuid
        AND delegation.owner_id=${access.ownerId}::uuid AND delegation.revoked_at IS NULL` : Prisma.empty}
    WHERE m.workspace_id=${workspaceId}::uuid AND m.status IN ('active','paused')
      AND m.id<>${access.actorId}::uuid AND m.id IS DISTINCT FROM ${access.ownerId}::uuid
      ${access.managed ? Prisma.sql`AND m.id IN (${Prisma.join(access.managed.map(id=>Prisma.sql`${id}::uuid`))})` : Prisma.empty}
      ${target ? Prisma.sql`AND m.id=${target}::uuid FOR UPDATE OF m,u` : Prisma.empty}`;
  const options = new Map<string,{canPause:boolean;canResume:boolean;statusVersion:string;member:Candidate;
    needsAssignment:boolean;canAssign:boolean}>();
  for (const row of rows) {
    const needsAssignment=!!row.handover && !row.assigned;
    if (!permitted(access,row,needsAssignment)) {
      if (target) throw forbidden();
      // The roster may show a pending appointment without granting any action.
      if (needsAssignment) options.set(row.id,{member:row,needsAssignment:true,statusVersion:'',
        canPause:false,canResume:false,canAssign:false});
      continue;
    }
    const statusVersion = hashes.requestHash([workspaceId,row.id,row.userId,row.revision,row.status,row.role,
      row.position,row.handover,row.assigned,access.ownerId,
      ...(access.organization ? [row.transfer,row.delegation] : [])]);
    // Only restore the same occupied seat. Pre-contract companies can undo
    // a pause they issued, never enroll or revive historical suspensions.
    const eligible=row.accountOk && row.sole && access.verified!==false;
    const original=row.resumable && !!row.issuer && !!row.opening &&
      row.fingerprint===hashes.requestHash([workspaceId,row.issuer,'create',row.opening,row.name,row.email,row.position]);
    const subject=employeeStatusBinding(hashes,workspaceId,row);
    const matches=row.pausedBinding===subject;
    const confirmed=!!row.assigned && row.assignmentBinding===subject && matches &&
      (row.pauseAction==='assign' || row.pauseAction==='pause');
    const verifiedPause=access.legacy
      ? matches && row.pauseAction==='pause'
      : original && (!row.pausedBinding || matches);
    // The original opening remains immutable. An approved move replaces its
    // position binding only for the current tenure and only with a matching
    // pause of that same employee. A missing decision cannot revive it.
    const restore=row.transfer
      ? row.transferBinding===subject && matches && row.pauseAction==='pause' && (row.handover || row.resumable)
      : row.handover ? confirmed : verifiedPause;
    const canResume=!!(row.status==='paused' && !needsAssignment && eligible &&
      (access.legacy || (access.limit!==null && occupied<=access.limit)) &&
      restore);
    options.set(row.id,{member:row,statusVersion,canPause:row.status==='active',canResume,
      needsAssignment,canAssign:needsAssignment && !!eligible});
  }
  return options;
}

export async function applyStatus(tx:Tx, workspaceId:string, userId:string, access:Authority,
  cmd:StatusCommand, hashes:IdempotencyService, occupied:number, consume:()=>Promise<void>,
  writePause?: typeof tryRecordNumberedPause) {
  const {id,action,requestId,statusVersion,reason}=cmd;
  if (id===access.ownerId || id===access.actorId) throw forbidden();
  if (action==='assign' && access.actorId!==access.ownerId) throw forbidden();
  const fingerprint=employeeStatusFingerprint(hashes,workspaceId,userId,cmd);
  const prior=await tx.employeeOperation.findUnique({where:{workspaceId_requestId:{workspaceId,requestId}}});
  if (prior) {
    if (prior.actorId!==access.actorId || prior.fingerprint!==fingerprint || prior.action!==action ||
        prior.membershipId!==id) throw new ConflictException({error:{code:'REQUEST_CONFLICT'}});
    // A receipt replay has no side effects, but still requires current authority.
    if (!(await statusOptions(tx,workspaceId,access,hashes,occupied,id)).has(id)) throw forbidden();
    return null;
  }
  const entry=(await statusOptions(tx,workspaceId,access,hashes,occupied,id,
    action === 'pause' && writePause ? 'managedPause' : undefined)).get(id);
  if (!entry || entry.statusVersion!==statusVersion) throw changed();
  const {member}=entry;
  if (action==='resume') {
    if (!access.legacy && access.limit===null) throw new ConflictException({error:{code:'SEATS_UNCONFIRMED'}});
    if (access.limit!==null && occupied>access.limit) throw new ConflictException({error:{code:'SEAT_LIMIT_REACHED'}});
    if (!entry.canResume) throw changed();
  } else if (action==='pause') {
    if (!entry.canPause) throw changed();
    if (member.role==='admin' && !await hasOtherAvailableAdmin(tx,workspaceId,id)) {
      throw new ConflictException({error:{code:'LAST_ADMIN'}});
    }
  } else if (!entry.canAssign) throw changed();
  await consume();
  const status=action==='assign'?member.status:action==='pause'?'paused':'active';
  const target=cmd.action==='assign'
    ? {...member,name:cmd.name,position:cmd.position,role:cmd.position==='admin'?'admin':'member'}
    : member;
  const assignment=cmd.action==='assign'
    ? {employeeName:cmd.name,position:cmd.position,role:target.role} : {};
  const authorityAfter = action==='pause' && writePause && access.legacy && access.verified
    ? await writePause.beforePause(tx,workspaceId,id) : undefined;
  await tx.membership.update({where:{workspaceId_id:{workspaceId,id}},
    data:{...assignment,status,pauseRequestId:status==='paused'?requestId:null}});
  if (action!=='pause' && status==='active') {
    const [decision]=await tx.$queryRaw<{ok:boolean}[]>`
      SELECT public.app_can_login_workspace(${member.userId}::uuid,${workspaceId}::uuid) AS ok`;
    if (!decision?.ok) throw changed();
  }
  const sessions=await tx.session.updateManyAndReturn({
    where:{realm:'tenant',subjectType:'user',subjectId:{equals:member.userId,mode:'insensitive'},revokedAt:null,OR:[{workspaceId},{workspaceId:null}]},
    data:{revokedAt:new Date()},select:{jti:true},
  });
  const operation = {workspaceId,requestId,actorId:access.actorId,membershipId:id,
    action,fingerprint,notification:'none',handoverRef:member.handover,
    subjectBinding:(status==='paused'||action==='assign')?employeeStatusBinding(hashes,workspaceId,target):null};
  if (action !== 'pause' || !writePause || !await writePause(tx, operation, authorityAfter)) {
    await tx.employeeOperation.create({data:operation});
  }
  await tx.auditLog.create({data:{realm:'tenant',workspaceId,actorId:userId,target:id,
    action:'enterprise.employee.'+({pause:'paused',resume:'resumed',assign:'assigned'}[action]),
    detail:{requestId,actorMembershipId:access.actorId,position:target.position,previousPosition:member.position,from:member.status,to:status,
      reason,revokedSessions:sessions.length}}});
  return {userId:member.userId,sessions};
}
