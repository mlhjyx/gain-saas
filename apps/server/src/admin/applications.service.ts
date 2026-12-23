import {
  BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException,
} from '@nestjs/common';
import type { AdminApplicationReview as Review, Prisma } from '@prisma/client';
import { computeAllPiiBlindIndexes, computePiiBlindIndex, decryptPii, encryptPii } from '../shared/pii-crypto.js';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { ADMIN_CONFIG, type AdminConfig } from './admin-config.js';
import { AdminDatabase } from './admin-database.js';
import type { ReviewCommand, ReviewEvidence, ReviewFilters } from './applications.controller.js';

type Tx = Prisma.TransactionClient;
type Role = 'handler' | 'reviewer';
type Source = { request_id: string; payload: string; supplements: {requestId:string; payload:string; createdAt:string}[] };
type Submission = {companyName: string; email: string; region: string | null; registrationNumber: string | null};
type Proposal = { evidence: ReviewEvidence; targetRevision: string };
const denied = () => new ForbiddenException({code: 'ADMIN_ACCESS_DENIED'});
const stale = () => new ConflictException({code: 'ENTERPRISE_REVIEW_CONFLICT'});
const duplicate = () => new ConflictException({code: 'ENTERPRISE_ALREADY_VERIFIED'});
const invalid = () => new BadRequestException({code: 'INVALID_APPLICATION_INPUT'});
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
  // handler's whole authorization revision and survive logout but not revocation.
  private async handlerValid(tx: Tx, actor: AdminActor, row: Review) {
    if (!row.handlerId) return false;
    try {
      const current = await this.access.current(tx, row.handlerId);
      return current.intakeRole === 'handler' && current.version === row.handlerRevision;
    } catch (error) {
      if (error instanceof ForbiddenException) return false;
      throw error;
    } finally {
      await tx.$executeRaw`SELECT set_config('app.current_admin_user_id', ${actor.opsUserId}, true)`;
    }
  }

  private async target(tx: Tx, kind: string, input: ReviewEvidence) {
    if (kind === 'dispute' || (kind === 'initial') !== !input.workspaceId ||
        (kind === 'transfer') !== Boolean(input.initiatorProof)) throw invalid();
    const region = input.region.normalize('NFKC').trim().toUpperCase();
    const number = input.registrationNumber.normalize('NFKC').trim().toUpperCase();
    const [match] = await tx.$queryRaw<{revision: string | null}[]>`
      SELECT public.admin_intake_target(${input.workspaceId ?? null}::uuid, ${region}, ${number}) AS revision`;
    if (!match?.revision) throw denied();
    if (match.revision === 'duplicate') throw duplicate();
    const identity = JSON.stringify([region,number]);
    return {
      revision: match.revision,
      key: computePiiBlindIndex(this.keys,'intake',identity,'subject'),
      keys: computeAllPiiBlindIndexes(this.keys,'intake',identity,'subject'),
    };
  }

  private proposal(row: Review): Proposal | null {
    return row.evidence ? JSON.parse(decryptPii(this.keys,row.reference,row.evidence,'review-evidence')) : null;
  }

  private async transition(tx: Tx, actor: AdminActor, role: Role, row: Review, cmd: ReviewCommand) {
    const { reference, stage, handlerId } = row;
    const prior = await tx.adminApplicationAudit.findUnique({
      where:{ reference_requestId:{reference,requestId:cmd.requestId} },
    });
    const purpose = 'review-action:' + cmd.requestId;
    if (prior) {
      if (prior.actorId !== actor.opsUserId || !prior.content ||
          decryptPii(this.keys,reference,prior.content,purpose) !== JSON.stringify(cmd)) throw stale();
      return row; // Already committed. Return the current authorized detail, never reapply.
    }
    if (cmd.version !== row.version || stage === 'approved' || stage === 'rejected') throw stale();
    const data: Prisma.AdminApplicationReviewUpdateInput = {
      version:{increment:1}, updatedAt:new Date(),
      reason:'reason' in cmd ? encryptPii(this.keys,reference,cmd.reason,'review-reason') : null,
    };
    const reset = { evidence:null, subjectKey:null, targetRevision:null };
    // A known disputed subject cannot be approved through another receipt.
    if (cmd.action === 'flag' || cmd.action === 'approve') {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('enterprise-review-approval'))`;
    }
    if (cmd.action === 'take') {
      if (role !== 'handler') throw denied();
      if (row.targetWorkspaceId && cmd.kind === 'initial') throw invalid();
      if (stage === 'pending_review' && await this.handlerValid(tx,actor,row)) throw stale();
      Object.assign(data, reset, { stage:'reviewing', kind:cmd.kind,
        handlerId:actor.opsUserId, handlerRevision:actor.authorizationVersion });
    } else if (stage === 'reviewing' && role === 'handler') {
      if (actor.opsUserId !== handlerId || actor.authorizationVersion !== row.handlerRevision) throw denied();
      if (cmd.action === 'request_info') {
        if (/@|https?:|www\./i.test(cmd.reason)) throw invalid();
        data.stage = 'needs_info';
      } else if (cmd.action === 'flag') {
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
        }), 'review-evidence');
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
      reference,action:cmd.action,actorId:actor.opsUserId,version:updated.version,requestId:cmd.requestId,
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
      const item = cmd ? await this.transition(tx,actor,role,row,cmd) : row;
      const submission: Submission = JSON.parse(decryptPii(this.keys,reference,source.payload,'enterprise-intake:'+source.request_id));
      const supplements = source.supplements.map(s => ({
        text:decryptPii(this.keys,reference,s.payload,'enterprise-supplement:'+s.requestId), createdAt:s.createdAt,
      }));
      const evidence = this.proposal(item)?.evidence ?? null;
      if (evidence?.workspaceId) await this.access.require(tx,actor,evidence.workspaceId,'diagnose');
      const history = await tx.adminApplicationAudit.findMany({
        where:{reference,action:{not:'read'}}, orderBy:[{version:'asc'},{at:'asc'}],
      });
      const valid = await this.handlerValid(tx,actor,item);
      await this.authorize(tx,actor);
      await tx.adminApplicationAudit.create({data:{reference,actorId:actor.opsUserId,action:'read',version:item.version}});
      const { stage, kind, version, submittedAt, updatedAt, handlerId } = item;
      return {
        reference, stage, kind, version, submittedAt, updatedAt, handlerId, handlerValid: valid, targetWorkspaceId:item.targetWorkspaceId,
        companyName:submission.companyName, email:submission.email, region:submission.region,
        registrationNumber:submission.registrationNumber, supplements, evidence,
        reason:item.reason ? decryptPii(this.keys,reference,item.reason,'review-reason') : null,
        history:history.map(h => {
          const action: ReviewCommand | null = h.content && h.requestId ?
            JSON.parse(decryptPii(this.keys,reference,h.content,'review-action:'+h.requestId)) : null;
          return {action:h.action,actorId:h.actorId,at:h.at,version:h.version,reason:action && 'reason' in action ? action.reason : null};
        }),
      };
    });
  }
}
