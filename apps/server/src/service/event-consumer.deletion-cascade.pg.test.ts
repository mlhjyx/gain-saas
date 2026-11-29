import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../config/configuration.js';
import {
  dockerAvailable,
  startDisposablePostgres,
  type DisposablePostgres,
} from '../ops/attribution-test-pg.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { RealtimeEventsService } from '../tenant/realtime-events.service.js';
import type { EngineTokenSigner } from './engine-token.signer.js';
import { EventConsumerService } from './event-consumer.service.js';

const available = dockerAvailable();
if (!available && process.env.CI === 'true') {
  throw new Error('CI requires Docker for disposable PostgreSQL tests');
}

describe.skipIf(!available)('EventConsumerService PG16 RLS projections', () => {
  let pg: DisposablePostgres;
  let adminPrisma: PrismaClient;
  let appPrisma: PrismaService;

  const WS_A = randomUUID();
  const WS_B = randomUUID();

  beforeAll(async () => {
    pg = startDisposablePostgres();
    adminPrisma = new PrismaClient({ datasourceUrl: pg.databaseUrl });
    appPrisma = new PrismaService({ datasourceUrl: pg.appDatabaseUrl, enforcePrincipal: true });
    await appPrisma.verifyPrincipal();
  }, 900_000);

  afterAll(async () => {
    await appPrisma?.onModuleDestroy().catch(() => undefined);
    await adminPrisma?.$disconnect().catch(() => undefined);
    pg?.stop();
  }, 120_000);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('records and completes a linked queued run, then ignores replay for projection', async () => {
    const constraints = await adminPrisma.$queryRaw<Array<{ validated: boolean }>>`
      SELECT convalidated AS validated FROM pg_constraint
      WHERE conrelid = 'public.task_run'::regclass AND conname = 'task_run_status_check'
    `;
    expect(constraints).toEqual([{ validated: true }]);

    const { id: workspaceId } = await adminPrisma.workspace.create({
      data: { id: randomUUID(), name: 'Queued discovery projection' },
    });
    const requestedBy = randomUUID();
    const engineRunId = randomUUID();
    const run = await appPrisma.withWorkspace(workspaceId, async (tx) => {
      const task = await tx.acquisitionTask.create({
        data: { workspaceId, name: 'Discovery fixture', createdBy: requestedBy },
      });
      const attempt = await tx.taskRun.create({
        data: { workspaceId, taskId: task.id, requestedBy, status: 'RUNNING' },
      });
      return tx.taskRun.update({
        where: { id: attempt.id },
        data: { engineRunId, status: 'QUEUED' },
      });
    });
    expect(run.status).toBe('QUEUED');
    await expect(appPrisma.withWorkspace(workspaceId, (tx) =>
      tx.taskRun.update({ where: { id: run.id }, data: { status: 'UNKNOWN' } }),
    )).rejects.toThrow('task_run_status_check');

    const eventId = randomUUID();
    const event = {
      event_id: eventId,
      event_type: 'DiscoveryRunCompleted',
      workspace_id: workspaceId,
      occurred_at: new Date().toISOString(),
      payload: { run_id: engineRunId, status: 'DONE' },
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      new URL(url).pathname.endsWith('/events/ack')
        ? Response.json({ data: { acked: 1 } })
        : Response.json({ data: [event], page: { has_more: false } }),
    ));
    const publish = vi.fn();
    const consumer = new EventConsumerService(
      { ENGINE_ORIGIN: 'http://engine.test', EVENT_CONSUMER_ENABLED: true, EVENT_CONSUMER_PAGE_LIMIT: 10 } as AppConfig,
      { mint: vi.fn(async () => 'fixture') } as unknown as EngineTokenSigner,
      appPrisma,
      undefined,
      { publish } as unknown as RealtimeEventsService,
    );

    await adminPrisma.workspaceRegistry.create({ data: { workspaceId, enabled: true } });
    try {
      expect(await consumer.consumeOnce()).toEqual({ workspaces: 1, pulled: 1, acked: 1 });
      const completed = await adminPrisma.taskRun.findUniqueOrThrow({ where: { id: run.id } });
      expect(completed).toMatchObject({ status: 'DONE', engineRunId, finishedAt: expect.any(Date) });
      expect(await adminPrisma.eventInbox.findUniqueOrThrow({ where: { eventId } })).toMatchObject({
        projectionStatus: 'APPLIED', ackedAt: expect.any(Date),
      });
      expect(publish).toHaveBeenCalledWith(
        workspaceId, 'discovery.progress', expect.objectContaining({ runId: engineRunId, status: 'DONE' }),
        { coalesceKey: `run:${engineRunId}` },
      );
      const emissions = publish.mock.calls.length;

      expect(await consumer.consumeOnce()).toEqual({ workspaces: 1, pulled: 0, acked: 1 });
      expect(await adminPrisma.notification.count({ where: { workspaceId } })).toBe(1);
      expect(publish).toHaveBeenCalledTimes(emissions);
    } finally {
      await adminPrisma.workspaceRegistry.delete({ where: { workspaceId } });
    }
  }, 120_000);

  it('erases all gain_saas PII for company + erased_contact_refs in WS_A under gain_saas_app RLS without affecting WS_B', async () => {
    const userId = randomUUID();
    const companyA = randomUUID();
    const contactA = randomUUID();
    const companyB = randomUUID();
    const contactB = randomUUID();
    const leadA = randomUUID();
    const leadB = randomUUID();
    const cpA = randomUUID();
    const cpB = randomUUID();
    const reqId = randomUUID();
    const eventId = randomUUID();
    const leadEventIdA = randomUUID();
    const leadEventIdB = randomUUID();

    await adminPrisma.workspace.createMany({
      data: [
        { id: WS_A, name: 'DSR Tenant A' },
        { id: WS_B, name: 'DSR Tenant B' },
      ],
    });
    await adminPrisma.workspaceRegistry.createMany({
      data: [
        { workspaceId: WS_A, enabled: true },
        { workspaceId: WS_B, enabled: false },
      ],
    });

    const seedTenant = async (
      wsId: string,
      companyRef: string,
      contactRef: string,
      leadRef: string,
      cpId: string,
      email: string,
      leadEvId: string,
    ) => {
      const batch = await adminPrisma.outreachBatch.create({
        data: { workspaceId: wsId, name: 'Batch 1', createdBy: userId },
      });
      const draft = await adminPrisma.outreachDraft.create({
        data: {
          workspaceId: wsId,
          batchId: batch.id,
          contactRef,
          contactPointId: cpId,
          recipientEmail: email,
          companyName: 'Target Co',
          subject: `Hello ${email}`,
          body: `Secret body for ${email}`,
        },
      });
      await adminPrisma.outreachSend.create({
        data: {
          workspaceId: wsId,
          batchId: batch.id,
          draftId: draft.id,
          attempt: 1,
          recipientEmail: email,
          subjectHash: 'a'.repeat(64),
          bodyHash: 'b'.repeat(64),
          mailboxAddress: 'sender@acme.example',
        },
      });
      await adminPrisma.outreachSendJob.create({
        data: {
          workspaceId: wsId,
          batchId: batch.id,
          draftId: draft.id,
          idempotencyKey: `job-${draft.id}`,
        },
      });
      await adminPrisma.outreachBounceWriteback.create({
        data: {
          workspaceId: wsId,
          contactPointId: cpId,
          event: 'hard_bounce',
          messageId: `msg-${draft.id}`,
        },
      });
      await adminPrisma.outreachReply.create({
        data: {
          workspaceId: wsId,
          contactRef,
          recipientEmail: email,
          subject: 'Re: Hello',
          snippet: `Reply from ${email}`,
        },
      });
      await adminPrisma.outreachUnsubscribeToken.create({
        data: {
          workspaceId: wsId,
          contactRef,
          recipientEmail: email,
          tokenHash: randomUUID().replace(/-/g, '').padEnd(64, '0'),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      await adminPrisma.outreachConsent.create({
        data: {
          workspaceId: wsId,
          contactRef,
          status: 'OPT_IN',
          source: 'manual',
          lawfulBasis: 'legitimate_interest',
        },
      });
      const basis = await adminPrisma.outreachCallBasis.create({
        data: {
          workspaceId: wsId,
          contactRef,
          phoneE164: '+4915112345678',
          companyName: 'Target Co',
          triggerType: 'fair_visit',
          triggerEvidence: { booth: 'A1' },
          relevanceStatement: 'Direct buyer of industrial valves in Germany.',
          collectedSourceUrl: 'https://example.com',
          collectedAt: new Date('2026-11-01'),
          scriptTemplateId: randomUUID(),
          legalReviewId: randomUUID(),
          reviewedBy: 'owner',
          reviewedAt: new Date('2026-11-02'),
          validUntil: new Date('2027-01-01'),
          createdBy: userId,
        },
      });
      await adminPrisma.outreachCallAttempt.create({
        data: {
          workspaceId: wsId,
          basisId: basis.id,
          attemptNo: 1,
          startedAt: new Date(),
          outcome: 'NO_ANSWER',
          createdBy: userId,
        },
      });
      const exp = await adminPrisma.outreachExperiment.create({
        data: {
          workspaceId: wsId,
          name: 'Exp 1',
          hypothesis: 'H1',
          primaryMetric: 'reply_rate',
          assignmentSalt: 'c'.repeat(64),
          createdBy: userId,
        },
      });
      await adminPrisma.outreachExperimentAssignment.createMany({
        data: [
          { workspaceId: wsId, experimentId: exp.id, subjectType: 'contact', subjectRef: contactRef, arm: 'holdout', bucket: 10 },
          { workspaceId: wsId, experimentId: exp.id, subjectType: 'account', subjectRef: companyRef, arm: 'holdout', bucket: 11 },
        ],
      });
      await adminPrisma.outreachBatchEvent.createMany({
        data: [
          {
            workspaceId: wsId,
            batchId: batch.id,
            type: 'DRAFT_SKIPPED',
            actor: userId,
            detail: { contactRef, draftId: draft.id, reason: `DNC ${email}` },
          },
          {
            workspaceId: wsId,
            batchId: batch.id,
            type: 'BATCH_APPROVED',
            actor: userId,
            detail: { approvedCount: 1 },
          },
        ],
      });
      await adminPrisma.outreachAuditPackage.create({
        data: {
          workspaceId: wsId,
          batchId: batch.id,
          contentHash: 'd'.repeat(64),
          packageHash: 'e'.repeat(64),
          createdBy: userId,
          package: {
            schemaVersion: 'outreach-audit-package/v1',
            drafts: [
              {
                draftId: draft.id,
                contactRef,
                recipientEmail: email,
                companyName: 'Target Co',
                subject: `Hello ${email}`,
                body: `Secret body for ${email}`,
                sends: [{ attempt: 1, status: 'FAILED', error: `550 <${email}> user unknown` }],
              },
            ],
            events: [
              {
                type: 'DRAFT_SKIPPED',
                detail: { contactRef, draftId: draft.id, reason: `DNC ${email}` },
              },
              {
                type: 'BATCH_APPROVED',
                detail: { approvedCount: 1 },
              },
            ],
          },
        },
      });
      const qgo = await adminPrisma.qgo.create({
        data: {
          workspaceId: wsId,
          leadRef,
          canonicalCompanyRef: companyRef,
          title: 'Target Co Opportunity',
          evidence: [{ kind: 'fit' }],
          nextStep: 'Call buyer',
          createdBy: userId,
        },
      });
      const sao = await adminPrisma.sao.create({
        data: {
          workspaceId: wsId,
          qgoId: qgo.id,
          state: 'ACCEPTED',
          decidedBy: userId,
          decidedAt: new Date(),
        },
      });
      await adminPrisma.opportunityOutcome.create({
        data: {
          workspaceId: wsId,
          saoId: sao.id,
          outcome: 'REPLIED',
          occurredAt: new Date(),
          source: 'MANUAL',
          createdBy: userId,
        },
      });
      await adminPrisma.qualifiedLead.create({
        data: {
          workspaceId: wsId,
          eventId: leadEvId,
          leadId: leadRef,
          snapshot: { company_ref: { canonical_company_id: companyRef, name: 'Target Co' } },
        },
      });
      await adminPrisma.eventInbox.create({
        data: {
          workspaceId: wsId,
          eventId: leadEvId,
          type: 'LeadQualified',
          occurredAt: new Date(),
          projectionStatus: 'APPLIED',
          payload: {
            lead_id: leadRef,
            company_ref: { canonical_company_id: companyRef, name: 'Target Co' },
            contact_email: email,
          },
        },
      });
    };

    await seedTenant(WS_A, companyA, contactA, leadA, cpA, 'alice@target-a.example', leadEventIdA);
    await seedTenant(WS_B, companyB, contactB, leadB, cpB, 'bob@target-b.example', leadEventIdB);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              {
                event_id: eventId,
                event_type: 'DeletionCompleted',
                workspace_id: WS_A,
                occurred_at: new Date().toISOString(),
                aggregate_id: reqId,
                payload: {
                  snapshot_version: 1,
                  deletion_request_id: reqId,
                  subject_type: 'company',
                  subject_ref: companyA,
                  erased_contact_refs: [contactA],
                  contacts_erased: 1,
                  contact_points_erased: 1,
                  field_evidence_erased: 1,
                  signals_revoked: 0,
                  companies_suppressed: 1,
                  leads_rescore_requested: 1,
                  rule_version: 'v1',
                  erased_at: new Date().toISOString(),
                },
              },
            ],
            page: { next_cursor: null, has_more: false },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { acked: 1 } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const consumer = new EventConsumerService(
      {
        EVENT_CONSUMER_ENABLED: true,
        EVENT_CONSUMER_PAGE_LIMIT: 100,
        ENGINE_ORIGIN: 'http://engine.test',
        WORKSPACE_QUOTA_ENFORCE: false,
      } as AppConfig,
      { mint: vi.fn(async () => 'token') } as unknown as EngineTokenSigner,
      appPrisma,
    );

    const res = await consumer.consumeOnce();
    expect(res).toEqual({ workspaces: 1, pulled: 1, acked: 1 });

    // WS_A: all PII tables erased/scrubbed
    expect(await adminPrisma.outreachDraft.count({ where: { workspaceId: WS_A } })).toBe(0);
    expect(await adminPrisma.outreachSend.count({ where: { workspaceId: WS_A } })).toBe(0);
    expect(await adminPrisma.outreachSendJob.count({ where: { workspaceId: WS_A } })).toBe(0);
    expect(await adminPrisma.outreachBounceWriteback.count({ where: { workspaceId: WS_A } })).toBe(0);
    expect(await adminPrisma.outreachReply.count({ where: { workspaceId: WS_A } })).toBe(0);
    expect(await adminPrisma.outreachUnsubscribeToken.count({ where: { workspaceId: WS_A } })).toBe(0);
    expect(await adminPrisma.outreachConsent.count({ where: { workspaceId: WS_A } })).toBe(0);
    expect(await adminPrisma.outreachCallBasis.count({ where: { workspaceId: WS_A } })).toBe(0);
    expect(await adminPrisma.outreachCallAttempt.count({ where: { workspaceId: WS_A } })).toBe(0);
    expect(await adminPrisma.outreachExperimentAssignment.count({ where: { workspaceId: WS_A } })).toBe(0);
    expect(await adminPrisma.qgo.count({ where: { workspaceId: WS_A } })).toBe(0);
    expect(await adminPrisma.sao.count({ where: { workspaceId: WS_A } })).toBe(0);
    expect(await adminPrisma.opportunityOutcome.count({ where: { workspaceId: WS_A } })).toBe(0);
    expect(await adminPrisma.qualifiedLead.count({ where: { workspaceId: WS_A } })).toBe(0);

    const pkgA = await adminPrisma.outreachAuditPackage.findFirst({ where: { workspaceId: WS_A } });
    expect(JSON.stringify(pkgA?.package)).not.toContain('alice@target-a.example');
    expect(JSON.stringify(pkgA?.package)).toContain('[ERASED]');
    expect(JSON.stringify(pkgA?.package)).toContain('GDPR_ART17');

    const batchEventsA = await adminPrisma.outreachBatchEvent.findMany({ where: { workspaceId: WS_A } });
    expect(JSON.stringify(batchEventsA)).not.toContain('alice@target-a.example');
    expect(batchEventsA.find((e) => e.type === 'DRAFT_SKIPPED')?.detail).toEqual({
      redacted: true,
      reason: 'GDPR_ART17',
      deletionRequestId: reqId,
    });
    expect(batchEventsA.find((e) => e.type === 'BATCH_APPROVED')?.detail).toEqual({ approvedCount: 1 });

    const inboxA = await adminPrisma.eventInbox.findUnique({ where: { eventId: leadEventIdA } });
    expect(inboxA?.payload).toEqual({ redacted: true, reason: 'GDPR_ART17', deletionRequestId: reqId });

    const mirror = await adminPrisma.deletionMirror.findUnique({ where: { engineRequestId: reqId } });
    expect(mirror).toMatchObject({ workspaceId: WS_A, status: 'COMPLETED' });
    expect(mirror!.saasDeleted).toBeGreaterThanOrEqual(16);

    // WS_B: completely untouched
    expect(await adminPrisma.outreachDraft.count({ where: { workspaceId: WS_B } })).toBe(1);
    expect(await adminPrisma.outreachSend.count({ where: { workspaceId: WS_B } })).toBe(1);
    expect(await adminPrisma.qgo.count({ where: { workspaceId: WS_B } })).toBe(1);
    expect(await adminPrisma.qualifiedLead.count({ where: { workspaceId: WS_B } })).toBe(1);
    const pkgB = await adminPrisma.outreachAuditPackage.findFirst({ where: { workspaceId: WS_B } });
    expect(JSON.stringify(pkgB?.package)).toContain('bob@target-b.example');
    const batchEventsB = await adminPrisma.outreachBatchEvent.findMany({ where: { workspaceId: WS_B } });
    expect(JSON.stringify(batchEventsB)).toContain('bob@target-b.example');
    const inboxB = await adminPrisma.eventInbox.findUnique({ where: { eventId: leadEventIdB } });
    expect(JSON.stringify(inboxB?.payload)).toContain('bob@target-b.example');

    // Single-contact erasure (subject_type='contact') strips only that contact from qualified_lead.snapshot.contact_refs
    const contactEraseId = randomUUID();
    const contactKeepId = randomUUID();
    const contactReqId = randomUUID();
    const contactEventId = randomUUID();
    const qlContactId = randomUUID();
    await adminPrisma.qualifiedLead.create({
      data: {
        id: qlContactId,
        workspaceId: WS_A,
        eventId: randomUUID(),
        leadId: randomUUID(),
        snapshot: {
          company_ref: { canonical_company_id: randomUUID(), name: 'Multi-Contact GmbH' },
          contact_refs: [
            { contact_id: contactEraseId, full_name: 'Erase Me', email: 'erase@multi.example' },
            { contact_id: contactKeepId, full_name: 'Keep Me', email: 'keep@multi.example' },
          ],
        },
      },
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              data: [
                {
                  event_id: contactEventId,
                  event_type: 'DeletionCompleted',
                  workspace_id: WS_A,
                  occurred_at: new Date().toISOString(),
                  aggregate_id: contactReqId,
                  payload: {
                    snapshot_version: 1,
                    deletion_request_id: contactReqId,
                    subject_type: 'contact',
                    subject_ref: contactEraseId,
                    contacts_erased: 1,
                    contact_points_erased: 1,
                    field_evidence_erased: 0,
                    signals_revoked: 0,
                    companies_suppressed: 0,
                    leads_rescore_requested: 0,
                    rule_version: 'v1',
                    erased_at: new Date().toISOString(),
                  },
                },
              ],
              page: { next_cursor: null, has_more: false },
            }),
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: { acked: 1 } }), { status: 200 })),
    );
    await consumer.consumeOnce();
    const updatedQl = await adminPrisma.qualifiedLead.findUnique({ where: { id: qlContactId } });
    expect(JSON.stringify(updatedQl?.snapshot)).not.toContain('erase@multi.example');
    expect(JSON.stringify(updatedQl?.snapshot)).not.toContain(contactEraseId);
    expect(JSON.stringify(updatedQl?.snapshot)).toContain(contactKeepId);
  }, 120_000);
});
