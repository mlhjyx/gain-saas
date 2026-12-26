import { HttpException, Inject, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  readEmployeeResource, resourceActions, type EvidenceQuery, type ResourceOutput, type ResourceRoute,
} from '../bff/employee-resource-read.js';
import type { AppConfig } from '../config/configuration.js';
import { EngineTokenSigner } from '../service/engine-token.signer.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { freshCustomerRead } from './employee-customer-access.js';
import { readEmployeeQuote, readEmployeeQuoteAttachment } from './employee-quote-read.js';
import {
  employeeResourceEnabled, rejectResource, resourceAccess, ResourceError, type ResourceAction,
} from './employee-resource-access.js';
import { checkResourceTime, resourceDecision, type ResourceDecision } from './employee-resource-decision.js';
import type { TenantRequestContext } from './tenant.guard.js';

type Tx = Prisma.TransactionClient;
type EmployeeResult =
  | { kind: 'json'; data: unknown }
  | { kind: 'buffer'; bytes: Buffer; mime: string; filename: string }
  | { kind: 'file'; handle: FileHandle; size: number; until: number; mime: string; filename: string };

export type RestrictedRoute = ResourceRoute | 'quote' | 'attachment' | 'export';
export const restrictedActions = {
  ...resourceActions, quote: 'quote.read', attachment: 'attachment.read', export: 'project.export',
} as const;

function record(tx: Tx, who: TenantRequestContext, requestId: string, action: string,
  grantId: string | null, outcome: 'granted' | 'discarded') {
  return tx.auditLog.create({
    data: {
      realm: 'tenant', workspaceId: who.workspaceId, actorId: who.userId, target: grantId,
      action: 'employee.resource.read.' + outcome, detail: { requestId, action },
    },
    select: { id: true },
  });
}

function verifyCurrent(first: ResourceDecision, last: ResourceDecision) {
  checkResourceTime(first.deadline, first.sessionDeadline);
  checkResourceTime(last.deadline, last.sessionDeadline);
  if (last.sessionRef !== first.sessionRef) rejectResource('AUTH_REQUIRED');
  if (last.authorityRef !== first.authorityRef || last.scopeVersion !== first.scopeVersion)
    rejectResource('RESOURCE_CHANGED');
}

// The file is regenerated from a single live approval. No free-form title,
// next step, customer identity, quote or contact enters a spreadsheet cell.
function exportProject(current: ResourceDecision): EmployeeResult {
  const p = current.project;
  if (!p || current.grant.action !== 'project.export' || current.grant.fieldScope !== 'project.summary' ||
      p.id !== current.grant.resourceId || !Number.isSafeInteger(p.version) || p.version < 1 ||
      !['pending','review','accepted','quoted','won','lost'].includes(p.state)) rejectResource('NOT_FOUND');
  const text = 'project_id,state,version\r\n' + [p.id, p.state, p.version].join(',') + '\r\n';
  return { kind: 'buffer', bytes: Buffer.from(text), mime: 'text/csv; charset=utf-8', filename: 'project-summary.csv' };
}

@Injectable()
export class EmployeeResourcesService {
  constructor(
    private readonly db: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly signer: EngineTokenSigner,
    private readonly crypto: PiiCryptoService,
  ) {}

  private enabled(who: TenantRequestContext) {
    if (!who.identityOnly || !who.onboardingCompleted || !employeeResourceEnabled(this.config, who.workspaceId))
      rejectResource('COMPANY_ACCESS_PENDING');
  }

  // The catalog is a list of the caller's current approvals. An approval is
  // not a cached resource: every subsequent request must resolve it afresh.
  async list(who: TenantRequestContext, filter: { action?: ResourceAction; cursor?: string; limit: number }) {
    this.enabled(who);
    const requestId = randomUUID();
    const read = async (tx: Tx, last: boolean) => {
      this.enabled(who);
      if (last) await record(tx, who, requestId, 'approvals', null, 'granted');
      const current = await resourceAccess(tx, who, filter.action);
      const revision = current.grants.map(g => [g.grantId, g.revision]);
      const approved = current.grants.filter(g => !filter.cursor || g.grantId > filter.cursor);
      const items = approved.slice(0, filter.limit).map(g => ({
        grantId: g.grantId, action: g.action, resourceId: g.resourceId, purpose: g.purpose,
        expiresAt: g.expiresAt.toISOString(),
      }));
      return { current, revision, data: { items, total: current.grants.length,
        nextCursor: approved.length > filter.limit ? items.at(-1)!.grantId : null } };
    };
    try {
      const first = await this.db.withWorkspace(who.workspaceId, tx => read(tx, false), freshCustomerRead);
      const final = await this.db.withWorkspace(who.workspaceId, async tx => {
        const last = await read(tx, true);
        if (last.current.sessionRef !== first.current.sessionRef) rejectResource('AUTH_REQUIRED');
        if (last.current.continuity !== first.current.continuity ||
            !isDeepStrictEqual(last.revision, first.revision) || !isDeepStrictEqual(last.data, first.data))
          rejectResource('RESOURCE_CHANGED');
        checkResourceTime(first.current.deadline, first.current.sessionDeadline);
        return last;
      }, freshCustomerRead);
      checkResourceTime(Math.min(first.current.deadline, final.current.deadline), final.current.sessionDeadline);
      return { data: final.data };
    } catch (error) {
      return this.discard(who, requestId, 'approvals', null, error);
    }
  }

  private async discard(
    who: TenantRequestContext, requestId: string, action: string, grantId: string | null, error: unknown,
  ): Promise<never> {
    try {
      await this.db.withWorkspace(who.workspaceId,
        tx => record(tx, who, requestId, action, grantId, 'discarded'), freshCustomerRead);
    } catch {
      rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
    }
    if (error instanceof ResourceError) throw error;
    if (error instanceof HttpException && error.getStatus() === 404) rejectResource('NOT_FOUND');
    rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
  }

  private async local(tx: Tx, who: TenantRequestContext, current: ResourceDecision) {
    const grant = { ...current.grant, membershipId: current.membershipId };
    if (grant.action === 'project.export') return { result: exportProject(current), until: current.deadline };
    if (grant.action === 'quote.read') {
      const data = await readEmployeeQuote(tx, who.workspaceId, grant);
      if (!data) rejectResource('NOT_FOUND');
      return { result: { kind: 'json', data } as const, until: Date.parse(data.validUntil) };
    }
    if (grant.action !== 'attachment.read') rejectResource('NOT_FOUND');
    const file = await readEmployeeQuoteAttachment(tx, who.workspaceId, grant, this.crypto);
    if (!file) rejectResource('NOT_FOUND');
    const quote = await tx.purchaseQuoteVersion.findFirst({
      where: { id: grant.quoteVersionId, workspaceId: who.workspaceId, projectId: grant.resourceId,
        status: { in: ['approved','confirmed'] }, supersededById: null, revokedAt: null },
      select: { validUntil: true },
    });
    if (!quote?.validUntil) rejectResource('NOT_FOUND');
    return {
      result: { kind: 'buffer', bytes: file.bytes, mime: file.mimeType, filename: 'quote-attachment' } as const,
      until: quote.validUntil.getTime(),
    };
  }

  async read(
    who: TenantRequestContext, route: RestrictedRoute, grantId: string, query?: EvidenceQuery, pageNumber?: number,
  ): Promise<EmployeeResult> {
    this.enabled(who);
    const requestId = randomUUID();
    const action = restrictedActions[route];
    const decide = (tx: Tx) => resourceDecision(tx, this.config, who, action, grantId);
    let remote: ResourceOutput | undefined;
    let release = true;
    try {
      const first = await this.db.withWorkspace(who.workspaceId, decide, freshCustomerRead);
      // Network and object storage never hold a SaaS transaction open.
      if (route !== 'export' && route !== 'quote' && route !== 'attachment') {
        remote = await readEmployeeResource(this.config, this.signer, who, first, route, requestId, query, pageNumber);
      }
      const final = await this.db.withWorkspace(who.workspaceId, async tx => {
        await record(tx, who, requestId, action, grantId, 'granted');
        const current = await decide(tx);
        verifyCurrent(first, current);
        if (remote) return { until: Math.min(remote.until, current.deadline) };
        const local = await this.local(tx, who, current);
        const last = await decide(tx);
        verifyCurrent(first, last);
        checkResourceTime(local.until, last.sessionDeadline);
        return { result: local.result, until: Math.min(current.deadline, last.deadline, local.until) };
      }, freshCustomerRead);
      const until = Math.min(final.until, first.deadline);
      checkResourceTime(until, first.sessionDeadline);
      if (remote && 'file' in remote) {
        release = false;
        return { kind: 'file', ...remote.file, until, filename: route === 'page' ? 'page.jpg' : 'document' };
      }
      if (remote && 'data' in remote) return { kind: 'json', data: remote.data };
      if (final.result) return final.result;
      return rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
    } catch (error) {
      return this.discard(who, requestId, action, grantId, error);
    } finally {
      if (release && remote && 'file' in remote) await remote.file.handle.close();
    }
  }
}
