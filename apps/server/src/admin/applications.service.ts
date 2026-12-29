import {
  BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import type { AdminApplicationReview as Review, Prisma } from '@prisma/client';
import { computeAllPiiBlindIndexes, computePiiBlindIndex, decryptPii, encryptPii, isEncryptedPii } from '../shared/pii-crypto.js';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { ADMIN_CONFIG, type AdminConfig } from './admin-config.js';
import { AdminDatabase } from './admin-database.js';
import type { ReviewCommand, ReviewEvidence, ReviewFilters } from './applications.controller.js';

type Tx = Prisma.TransactionClient;
type ReviewAction = { action: string; requestId: string | null; content: string | null };
type Role = 'handler' | 'reviewer';
type Source = { request_id: string; payload: string; supplements: {requestId:string; payload:string; createdAt:string}[] };
type Submission = {companyName: string; email: string; region: string | null; registrationNumber: string | null};
type Proposal = {
  evidence: ReviewEvidence;
  targetRevision: string;
  candidate?: string;
  approval?: { actorId: string; revision: string; version: number };
};
type Execution = { state: 'waiting' | 'ready' | 'completed'; workspaceId?: string; executedAt?: string };
const changed = () => new ConflictException({code:'ENTERPRISE_EXECUTION_CONFLICT'});
const denied = () => new ForbiddenException({code: 'ADMIN_ACCESS_DENIED'});
const stale = () => new ConflictException({code: 'ENTERPRISE_REVIEW_CONFLICT'});
const duplicate = () => new ConflictException({code: 'ENTERPRISE_ALREADY_VERIFIED'});
const invalid = () => new BadRequestException({code: 'INVALID_APPLICATION_INPUT'});
// Pre-upgrade revisions are valid only for stored decisions, never for authenticating a session.
function matchesIntakeRevision(
  current: Awaited<ReturnType<AdminAccessService['current']>>, revision: string | null,
) {
  return Boolean(revision && (revision === current.version ||
    revision === current.preOperationsIntakeVersion ||
    revision === current.preGovernanceIntakeVersion || revision === current.preResourceIntakeVersion ||
    revision === current.previousIntakeVersion ||
    revision === current.legacyVersion));
}

const summary = {
  reference:true, stage:true, kind:true, version:true, submittedAt:true, updatedAt:true, handlerId:true,
} as const;

@Injectable()
export class ApplicationsService {
  constructor(
    private readonly db: AdminDatabase,
    private readonly access: AdminAccessService,
    @Inject(ADMIN_CONFIG) private readonly config: AdminConfig,
  ) {}

  private get keys() {
    if (!this.config.intakeKeys) throw denied();
    return this.config.intakeKeys;
  }

  // The shared PII reader can pass through legacy plaintext. Review evidence
  // has no legacy plaintext representation, including reasons and history.
  private readSecret(reference: string, ciphertext: string, purpose: string) {
    if (!isEncryptedPii(ciphertext)) throw new ServiceUnavailableException({code:'INTAKE_DATA_UNAVAILABLE'});
    return decryptPii(this.keys, reference, ciphertext, purpose);
  }

  private async authorize(tx: Tx, actor: AdminActor) {
    const session = await this.access.session(tx, actor);
    if (!this.config.intakeKeys || !session.intakeRole) throw denied();
    return session.intakeRole;
  }

  list(actor: AdminActor, input: ReviewFilters) {
    return this.db.$transaction(async tx => {
      await this.authorize(tx, actor);
      const scopes = (await this.access.list(tx,actor)).filter(g => g.actions.includes('diagnose')).map(g => g.id);
      const where = { reference: input.q, stage: input.stage, kind: input.kind,
        OR:[{targetWorkspaceId:null},{targetWorkspaceId:{in:scopes}}] };
      const items = await tx.adminApplicationReview.findMany({
        where, select:summary, orderBy:[{updatedAt:'desc'},{reference:'asc'}], take:20, skip:(input.page-1)*20,
      });
      const total = await tx.adminApplicationReview.count({where});
      return { items, total, page:input.page, pageSize:20 };
    });
  }

  // A workspace-specific role never confers intake access. Proposals bind the
  // handler's whole authorization revision and survive logout (and unchanged
  // legacy-role policy upgrades) but not revocation or role/grant changes.
  private async handlerValid(tx: Tx, actor: AdminActor, row: Review) {
    if (!row.handlerId) return false;
    try {
      const current = await this.access.current(tx, row.handlerId);
      return current.intakeRole === 'handler' && matchesIntakeRevision(current, row.handlerRevision);
    } catch (error) {
      if (error instanceof ForbiddenException) return false;
      throw error;
    } finally {
      await tx.$executeRaw`SELECT set_config('app.current_admin_user_id', ${actor.opsUserId}, true)`;
    }
  }

  private subject(region: string, number: string) {
    const parts = [region, number].map(s => s.normalize('NFKC').trim().toUpperCase());
    if (parts.some(s => !s)) throw invalid();
    const identity = JSON.stringify(parts);
    return {
      region: parts[0], number: parts[1],
      key: computePiiBlindIndex(this.keys,'intake',identity,'subject'),
      keys: computeAllPiiBlindIndexes(this.keys,'intake',identity,'subject'),
    };
  }

  private async target(tx: Tx, kind: string, input: ReviewEvidence) {
    if (kind === 'dispute' || (kind === 'initial') !== !input.workspaceId ||
        (kind === 'transfer') !== Boolean(input.initiatorProof)) throw invalid();
    const { region, number, key, keys } = this.subject(input.region, input.registrationNumber);
    const [match] = await tx.$queryRaw<{revision: string | null}[]>`
      SELECT public.admin_intake_target(${input.workspaceId ?? null}::uuid, ${region}, ${number}) AS revision`;
    if (!match?.revision) throw denied();
    if (match.revision === 'duplicate') throw duplicate();
    return { revision: match.revision, key, keys };
  }

  // A supplement increments the review version without moving a disputed
  // application out of quarantine. Only the exact current request can be confirmed.
  private async resolutionRequested(tx: Tx, row: Review) {
    if (row.stage !== 'disputed' || !row.handlerId) return false;
    return Boolean(await tx.adminApplicationAudit.findFirst({
      where:{reference:row.reference, version:row.version, actorId:row.handlerId, action:'request_resolution'},
      select:{id:true},
    }));
  }

  private async disputedSubject(tx: Tx, row: Review, submission: Submission) {
    if (row.subjectKey) return row.subjectKey;
    // Supplements invalidate the proposal, including its lookup key. Preserve
    // any corrected registry identity for the freeze only, never for approval.
    // A direct decision is recorded as "approve" for execution compatibility.
    // Only submit and approve_direct carry verified registration information.
    const decisions = await tx.adminApplicationAudit.findMany({
      where:{reference:row.reference, action:{in:['submit','approve']}}, orderBy:{version:'desc'},
      select:{action:true,requestId:true,content:true},
    });
    for (const last of decisions) {
      if (!last.requestId || !last.content) throw stale();
      const cmd: ReviewCommand = JSON.parse(this.readSecret(row.reference,last.content,'review-action:'+last.requestId));
      if (last.action === 'approve' && cmd.action === 'approve') continue;
      if (!(last.action === 'submit' && cmd.action === 'submit') &&
          !(last.action === 'approve' && cmd.action === 'approve_direct')) throw stale();
      return this.subject(cmd.evidence.region,cmd.evidence.registrationNumber).key;
    }
    if (decisions.length) throw stale();
    return submission.region && submission.registrationNumber
      ? this.subject(submission.region,submission.registrationNumber).key : null;
  }

  private proposal(row: Review): Proposal | null {
    return row.evidence ? JSON.parse(this.readSecret(row.reference,row.evidence,'review-evidence')) : null;
  }

  private async candidate(tx: Tx, kind: string, evidence: ReviewEvidence) {
    if (kind === 'initial') return 'new';
    const [result] = await tx.$queryRaw<{binding:string | null}[]>`
      SELECT public.admin_execution_candidate(${evidence.workspaceId}::uuid,${evidence.successor},${kind}) AS binding`;
    if (!result?.binding) throw changed();
    return result.binding;
  }

  private async executionState(tx: Tx, actor: AdminActor, role: Role, row: Review, valid: boolean, executed = false) {
    if (row.stage !== 'approved') return undefined;
    if (!this.config.enterpriseExecution) {
      if (!executed) return undefined;
      const [access] = await tx.$queryRaw<{available:boolean}[]>`
        SELECT has_function_privilege('public.admin_execution_state(uuid)','EXECUTE') AS available`;
      if (!access?.available) return undefined;
    }
    const [result] = await tx.$queryRaw<{receipt:Execution | null}[]>`
      SELECT public.admin_execution_state(${row.reference}::uuid) AS receipt`;
    const receipt = result?.receipt;
    if (!receipt) throw denied();
    if (receipt.state === 'completed') return receipt;
    if (!this.config.enterpriseExecution || executed) return undefined;
    if (role === 'handler') {
      if (row.kind === 'initial' && valid && receipt.state === 'ready' && await this.runExecution(tx, actor, role, row, false)) {
        return { ...receipt, canReopen: true } as const;
      }
      return { state: 'waiting', canReopen: true } as const;
    }
    if (valid && receipt.state === 'ready' && await this.runExecution(tx,actor,role,row,false)) return receipt;
    return {state:'waiting'} as const;
  }

  private readAction(reference: string, entry: ReviewAction): ReviewCommand | null {
    return entry.content && entry.requestId
      ? JSON.parse(this.readSecret(reference, entry.content, 'review-action:' + entry.requestId))
      : null;
  }

  // Older applications may have been reclassified before the database started
  // retaining the review requirement. Their original categories are encrypted.
  private async requiresIndependentReview(tx: Tx, row: Review, history?: ReviewAction[]) {
    if (row.independentReviewRequired || row.kind !== 'initial' || row.targetWorkspaceId ||
        row.stage === 'disputed') return true;
    const events = history ?? await tx.adminApplicationAudit.findMany({
      where: { reference: row.reference, action: { in: ['take', 'flag', 'request_resolution', 'resolve'] } },
      select: { action: true, requestId: true, content: true },
    });
    return events.some(entry => {
      if (entry.action !== 'take') return ['flag', 'request_resolution', 'resolve'].includes(entry.action);
      const cmd = this.readAction(row.reference, entry);
      return cmd?.action !== 'take' || cmd.kind !== 'initial';
    });
  }

  // Preview and execution share the same eligibility rules. Never trust a previous preview.
  private async runExecution(tx: Tx, actor: AdminActor, role: Role, row: Review, apply: boolean) {
    const proposal = this.proposal(row);
    const currentActor = await this.access.current(tx, actor.opsUserId);
    const approvalMatches = proposal?.approval &&
      matchesIntakeRevision(currentActor, proposal.approval.revision);
    const directInitial = row.handlerId === actor.opsUserId && role === 'handler' &&
      !await this.requiresIndependentReview(tx, row);
    const twoPersonReviewer = role === 'reviewer' && row.handlerId !== actor.opsUserId;
    if ((!directInitial && !twoPersonReviewer) || !proposal?.approval || proposal.approval.actorId !== actor.opsUserId ||
        !approvalMatches) {
      if (apply) throw denied();
      return false;
    }
    if (proposal.approval.version !== row.version || !proposal.candidate ||
        !await this.handlerValid(tx,actor,row)) return false;
    const { evidence, candidate, targetRevision } = proposal;
    const { region, number, keys } = this.subject(evidence.region,evidence.registrationNumber);
    if (row.targetWorkspaceId !== (evidence.workspaceId ?? null) || row.targetRevision !== targetRevision ||
        !row.subjectKey || !keys.includes(row.subjectKey)) return false;
    const [result] = await tx.$queryRaw<{done:boolean}[]>`
      SELECT public.admin_execute_enterprise(${row.reference}::uuid,${row.version}::integer,${evidence.legalName},
        ${region},${number},${evidence.successor},${candidate},${keys}::text[],${apply}::boolean) AS done`;
    // Recheck time-limited authorization after waiting on the membership / decision locks.
    return result?.done && await this.handlerValid(tx,actor,row);
  }

  private async transition(tx: Tx, actor: AdminActor, role: Role, row: Review, cmd: ReviewCommand, submission: Submission) {
    const { reference, stage, handlerId } = row;
    const prior = await tx.adminApplicationAudit.findUnique({
      where:{ reference_requestId:{reference,requestId:cmd.requestId} },
    });
    const purpose = 'review-action:' + cmd.requestId;
    if (prior) {
      if (prior.actorId !== actor.opsUserId || !prior.content ||
          this.readSecret(reference,prior.content,purpose) !== JSON.stringify(cmd)) throw stale();
      return row; // Already committed. Return the current authorized detail, never reapply.
    }
    if (cmd.version !== row.version || stage === 'rejected') throw stale();
    const data: Prisma.AdminApplicationReviewUpdateInput = {
      version:{increment:1}, updatedAt:new Date(),
      reason:'reason' in cmd ? encryptPii(this.keys,reference,cmd.reason,'review-reason') : null,
    };
    const reset = { evidence:null, targetRevision:null };
    // A known disputed subject cannot be approved through another receipt.
    if (cmd.action === 'flag' || cmd.action === 'approve' || cmd.action === 'approve_direct' || cmd.action === 'resolve') {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('enterprise-review-approval'))`;
    }
    if (stage === 'approved') {
      if (!this.config.enterpriseExecution) throw stale();
      if (cmd.action === 'execute') {
        if (!await this.runExecution(tx,actor,role,row,true)) throw changed();
      } else if (cmd.action === 'reopen' && role === 'handler') {
        const state = await this.executionState(tx,actor,role,row,false);
        if (state?.state !== 'waiting') throw changed();
        Object.assign(data,reset,{stage:'reviewing',handlerId:actor.opsUserId,handlerRevision:actor.authorizationVersion});
      } else throw stale();
    } else if (stage === 'disputed') {
      if (cmd.action === 'request_resolution') {
        if (role !== 'handler') throw denied();
        if (await this.resolutionRequested(tx,row) && await this.handlerValid(tx,actor,row)) throw stale();
        data.handlerId = actor.opsUserId;
        data.handlerRevision = actor.authorizationVersion;
      } else if (cmd.action === 'resolve') {
        if (role !== 'reviewer' || handlerId === actor.opsUserId) throw denied();
        if (!await this.resolutionRequested(tx,row) || !await this.handlerValid(tx,actor,row)) throw stale();
        // Release the freeze only. Ownership and any previous evidence cannot be reused.
        Object.assign(data,reset,{stage:'reviewing'});
      } else throw stale();
    } else if (cmd.action === 'take') {
      if (role !== 'handler') throw denied();
      if (row.targetWorkspaceId && cmd.kind === 'initial') throw invalid();
      if (stage === 'pending_review' && await this.handlerValid(tx,actor,row)) throw stale();
      Object.assign(data, reset, { stage:'reviewing', kind:cmd.kind,
        handlerId:actor.opsUserId, handlerRevision:actor.authorizationVersion });
    } else if (stage === 'reviewing' && role === 'handler') {
      const currentHandler = await this.access.current(tx, actor.opsUserId);
      const handlerRevisionMatches = matchesIntakeRevision(currentHandler, row.handlerRevision);
      if (actor.opsUserId !== handlerId || !handlerRevisionMatches) throw denied();
      if (cmd.action === 'request_info') {
        if (/@|https?:|www\./i.test(cmd.reason)) throw invalid();
        data.stage = 'needs_info';
      } else if (cmd.action === 'flag') {
        // Prefer the previously verified subject after a return. A partial or
        // name-only application is frozen individually until manually identified.
        data.subjectKey = await this.disputedSubject(tx,row,submission);
        data.stage = 'disputed';
      } else if (cmd.action === 'submit') {
        if (row.targetWorkspaceId && row.targetWorkspaceId !== cmd.evidence.workspaceId) throw denied();
        const target = await this.target(tx,row.kind,cmd.evidence);
        data.targetWorkspaceId = cmd.evidence.workspaceId ?? null;
        data.targetRevision = target.revision;
        data.stage = 'pending_review';
        data.subjectKey = target.key;
        data.evidence = encryptPii(this.keys, reference, JSON.stringify({
          evidence:cmd.evidence, targetRevision:target.revision,
          candidate:this.config.enterpriseExecution ? await this.candidate(tx,row.kind,cmd.evidence) : undefined,
        }), 'review-evidence');
      } else if (cmd.action === 'approve_direct') {
        // Only standard initial onboarding may be approved directly by the authorized handler.
        // High-sensitivity transfer, recovery and dispute cases always remain two-person reviewed.
        if (cmd.evidence.workspaceId || await this.requiresIndependentReview(tx, row)) throw denied();
        const target = await this.target(tx, 'initial', cmd.evidence);
        if (await tx.adminApplicationReview.findFirst({
          where: { stage: 'disputed', subjectKey: { in: target.keys } },
          select: { reference: true },
        })) throw stale();
        if (await tx.adminApplicationReview.findFirst({
          where: { stage: 'approved', kind: 'initial', subjectKey: { in: target.keys } },
          select: { reference: true },
        })) throw duplicate();
        const proposalPayload: Proposal = {
          evidence: cmd.evidence,
          targetRevision: target.revision,
          candidate: this.config.enterpriseExecution ? 'new' : undefined,
          approval: this.config.enterpriseExecution
            ? { actorId: actor.opsUserId, revision: actor.authorizationVersion, version: row.version + 1 }
            : undefined,
        };
        data.targetWorkspaceId = null;
        data.targetRevision = target.revision;
        data.subjectKey = target.key;
        data.stage = 'approved';
        data.evidence = encryptPii(this.keys, reference, JSON.stringify(proposalPayload), 'review-evidence');
      } else throw denied();
    } else {
      if (role !== 'reviewer' || handlerId === actor.opsUserId) throw denied();
      if (stage !== 'pending_review' || !row.evidence) throw stale();
      if (cmd.action === 'approve') {
        const proposed = this.proposal(row)!;
        const target = await this.target(tx,row.kind,proposed.evidence);
        if (proposed.targetRevision !== target.revision || !row.subjectKey || !target.keys.includes(row.subjectKey)) throw stale();
        if (await tx.adminApplicationReview.findFirst({
          where:{stage:'disputed', OR:[{subjectKey:{in:target.keys}},
            ...(row.targetWorkspaceId ? [{targetWorkspaceId:row.targetWorkspaceId}] : [])]}, select:{reference:true},
        })) throw stale();
        const sameSubject = row.kind === 'initial'
          ? {kind:'initial',subjectKey:{in:target.keys}}
          : {targetRevision:target.revision};
        if (await tx.adminApplicationReview.findFirst({
          where:{stage:'approved',...sameSubject}, select:{reference:true},
        })) throw duplicate();
        if (this.config.enterpriseExecution) {
          if (proposed.candidate !== await this.candidate(tx,row.kind,proposed.evidence)) throw changed();
          proposed.approval = {actorId:actor.opsUserId,revision:actor.authorizationVersion,version:row.version+1};
          data.evidence = encryptPii(this.keys,reference,JSON.stringify(proposed),'review-evidence');
        }
        data.stage='approved';
      } else if (cmd.action === 'reject') data.stage='rejected';
      else if (cmd.action === 'return') Object.assign(data,reset,{stage:'reviewing'});
      else if (cmd.action === 'flag') data.stage='disputed';
      else throw denied();
      if (!await this.handlerValid(tx,actor,row)) throw stale();
    }
    // Recheck time-limited rights after waits. No grant, service, account or owner
    // is provisioned by a verification result.
    await this.authorize(tx,actor);
    const updated = await tx.adminApplicationReview.update({where:{reference}, data});
    await tx.adminApplicationAudit.create({data:{
      reference,action:cmd.action === 'approve_direct' ? 'approve' : cmd.action,actorId:actor.opsUserId,version:updated.version,requestId:cmd.requestId,
      content:encryptPii(this.keys,reference,JSON.stringify(cmd),purpose),
    }});
    return updated;
  }

  process(actor: AdminActor, reference: string, cmd?: ReviewCommand) {
    return this.db.$transaction(async tx => {
      const role = await this.authorize(tx,actor);
      const [source] = await tx.$queryRaw<Source[]>`SELECT * FROM public.admin_intake_source(${reference}::uuid)`;
      if (!source) throw denied();
      const row = await tx.adminApplicationReview.findUnique({where:{reference}});
      if (!row) throw new NotFoundException({code:'APPLICATION_NOT_FOUND'});
      if (row.targetWorkspaceId) await this.access.require(tx,actor,row.targetWorkspaceId,'diagnose');
      const submission: Submission = JSON.parse(this.readSecret(reference,source.payload,'enterprise-intake:'+source.request_id));
      const item = cmd ? await this.transition(tx,actor,role,row,cmd,submission) : row;
      const supplements = source.supplements.map(s => ({
        text:this.readSecret(reference,s.payload,'enterprise-supplement:'+s.requestId), createdAt:s.createdAt,
      }));
      const evidence = this.proposal(item)?.evidence ?? null;
      if (evidence?.workspaceId) await this.access.require(tx,actor,evidence.workspaceId,'diagnose');
      const history = await tx.adminApplicationAudit.findMany({
        where:{reference,action:{not:'read'}}, orderBy:[{version:'asc'},{at:'asc'}],
      });
      const valid = await this.handlerValid(tx,actor,item);
      const execution = await this.executionState(tx,actor,role,item,valid,history.some(entry => entry.action === 'execute'));
      await this.authorize(tx,actor);
      await tx.adminApplicationAudit.create({data:{reference,actorId:actor.opsUserId,action:'read',version:item.version}});
      const { stage, kind, version, submittedAt, updatedAt, handlerId } = item;
      return {
        reference, stage, kind, version, submittedAt, updatedAt, handlerId, handlerValid: valid, targetWorkspaceId:item.targetWorkspaceId,
        independentReviewRequired: await this.requiresIndependentReview(tx, item, history),
        execution,
        resolutionRequested: await this.resolutionRequested(tx,item),
        companyName:submission.companyName, email:submission.email, region:submission.region,
        registrationNumber:submission.registrationNumber, supplements, evidence,
        reason:item.reason ? this.readSecret(reference,item.reason,'review-reason') : null,
        history:history.map(h => {
          const action = this.readAction(reference, h);
          return {
            action: action?.action === 'approve_direct' ? 'approve_direct' : h.action,
            actorId:h.actorId,at:h.at,version:h.version,reason:action && 'reason' in action ? action.reason : null,
          };
        }),
      };
    });
  }
}
