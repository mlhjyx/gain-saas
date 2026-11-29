import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CampaignTokenSigner } from '../campaign/campaign-token.signer.js';
import { OutreachAuthorizationIssuer } from '../campaign/outreach-authorization.issuer.js';
import type { AppConfig } from '../config/configuration.js';
import { dockerAvailable, startDisposablePostgres, type DisposablePostgres } from '../ops/attribution-test-pg.js';
import { AuditService } from '../shared/audit.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { OutreachAuthorizationConsumer } from './outreach-authorization.consumer.js';
import { PostgresAdvisoryBatchLock } from './outreach-batch-lock.js';
import { OutreachBatchService } from './outreach-batch.service.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { OutreachExperimentsService } from './outreach-experiments.service.js';
import { OutreachHealthService } from './outreach-health.service.js';
import { OutreachMailboxService } from './outreach-mailbox.service.js';
import { OutreachReconciliationService } from './outreach-reconciliation.service.js';
import { OutreachReplyService } from './outreach-reply.service.js';
import { OutreachSendControls } from './outreach-send-controls.js';
import { OutreachSendGate } from './outreach-send.gate.js';
import { OutreachSendJobsService } from './outreach-send-jobs.service.js';
import { OutreachSendService } from './outreach-send.service.js';
import { OutreachSenderWorker } from './outreach-sender.worker.js';
import { SmtpOutreachTransport } from './outreach-smtp.transport.js';
import { OutreachUnsubscribeService } from './outreach-unsubscribe.service.js';

const available = dockerAvailable();
if (!available && process.env.CI === 'true') {
  throw new Error('GG-08 requires disposable PostgreSQL in CI');
}

async function startSmtpSink() {
  const messages: string[] = [];
  const sink = { messages, reply: '250 accepted' as string | null };
  const server = createServer((socket) => {
    socket.write('220 local fixture\r\n');
    let buffer = '';
    let message: string[] | undefined;
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      while (buffer.includes('\r\n')) {
        const end = buffer.indexOf('\r\n');
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (message) {
          if (line !== '.') {
            message.push(line);
            continue;
          }
          messages.push(message.join('\r\n'));
          message = undefined;
          if (!sink.reply) return socket.end();
          socket.write(sink.reply + '\r\n');
        } else if (line === 'DATA') {
          message = [];
          socket.write('354 continue\r\n');
        } else if (line === 'QUIT') {
          socket.end('221 bye\r\n');
        } else {
          socket.write('250 ok\r\n');
        }
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    sink,
    port: (server.address() as { port: number }).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function pauseBeforeDispatch(unsubscribe: OutreachUnsubscribeService) {
  const entered = Promise.withResolvers<string>();
  const resume = Promise.withResolvers<void>();
  const issue = unsubscribe.issue.bind(unsubscribe);
  vi.spyOn(unsubscribe, 'issue').mockImplementationOnce(async (...args) => {
    entered.resolve(args[1]);
    await resume.promise;
    return issue(...args);
  });
  return { entered: entered.promise, resume: resume.resolve };
}

describe.skipIf(!available)('GG-08 sends with PostgreSQL RLS and a loopback SMTP sink', () => {
  let pg: DisposablePostgres;
  let db: PrismaClient;
  let app: PrismaService;
  let smtp: Awaited<ReturnType<typeof startSmtpSink>>;

  beforeAll(async () => {
    pg = startDisposablePostgres();
    db = new PrismaClient({ datasourceUrl: pg.databaseUrl });
    app = new PrismaService({ datasourceUrl: pg.appDatabaseUrl, enforcePrincipal: true });
    await app.verifyPrincipal();
    smtp = await startSmtpSink();
  }, 180_000);

  afterAll(async () => {
    await smtp?.close();
    await app?.onModuleDestroy();
    await db?.$disconnect();
    pg?.stop();
  }, 60_000);

  async function setup(recipients = 1, draftTimeZone?: string) {
    smtp.sink.reply = '250 accepted';
    smtp.sink.messages.length = 0;
    const workspaceId = randomUUID();
    await db.workspace.create({ data: { id: workspaceId, name: 'GG-08 fixture' } });
    const tenant: OutreachTenant = { workspaceId, userId: randomUUID(), role: 'admin' };
    const config = {
      SESSION_SECRET: 'synthetic-session-fixture'.repeat(3),
      OUTREACH_SEND_ENABLED: true,
      CAMPAIGN_EXECUTION_SHADOW: false,
      OUTREACH_SENDER_ENABLED: true,
      OUTREACH_SENDER_CLAIM_LIMIT: 1,
      OUTREACH_SEND_JOB_MAX_ATTEMPTS: 3,
      OUTREACH_SEND_JOB_RETRY_BACKOFF_SECONDS: '30,120',
      OUTREACH_SEND_JOB_DEFER_SECONDS: 60,
      OUTREACH_APPROVAL_TTL_HOURS: 72,
      OUTREACH_AUTHZ_TTL_MINUTES: 120,
      OUTREACH_AUTHZ_SCHEDULE_DAYS: 5,
      OUTREACH_SEND_BATCH_LIMIT: 50,
      OUTREACH_BATCH_MAX_RECIPIENTS: 50,
      OUTREACH_SEND_WINDOW_START: '00:00',
      OUTREACH_SEND_WINDOW_END: '23:59',
      OUTREACH_SEND_WEEKDAYS: '1,2,3,4,5,6,7',
      OUTREACH_MAILBOX_DAILY_CAP: 30,
      OUTREACH_MAILBOX_WEEKLY_CAP: 120,
      OUTREACH_DOMAIN_HOURLY_CAP: 5,
      OUTREACH_BOUNCE_WINDOW_DAYS: 7,
      OUTREACH_BOUNCE_MIN_SAMPLE: 20,
      OUTREACH_COMPLAINT_MIN_SAMPLE: 100,
      OUTREACH_COST_PER_EMAIL_MICROS: 1,
      OUTREACH_US_POSTAL_ADDRESS: 'Synthetic address for local test',
      OUTREACH_UNSUBSCRIBE_BASE_URL: 'http://127.0.0.1',
      OUTREACH_SMTP_HOST: '127.0.0.1',
      OUTREACH_SMTP_PORT: smtp.port,
      OUTREACH_SMTP_SECURE: false,
      OUTREACH_SMTP_STARTTLS: false,
      OUTREACH_SMTP_FROM_ADDRESS: 'sender@local.test',
      OUTREACH_SMTP_FROM_NAME: 'Fixture',
      OUTREACH_SMTP_ALLOWED_HOSTS: '127.0.0.1',
      OUTREACH_SMTP_TIMEOUT_MS: 2_000,
    } as AppConfig;
    const audit = new AuditService(app);
    const issuer = new OutreachAuthorizationIssuer(app, new CampaignTokenSigner(config), audit, config);
    const batches = new OutreachBatchService(app, audit, config, issuer);
    const replies = new OutreachReplyService(app, audit);
    const unsubscribe = new OutreachUnsubscribeService(app, audit);
    const jobs = new OutreachSendJobsService(app);
    const newSender = () => new OutreachSendService(
      app, audit, new OutreachSendGate(config), new SmtpOutreachTransport(config),
      { check: async () => new Map() }, { check: async () => new Map() },
      { enqueue: async () => undefined } as never, unsubscribe, config,
      new OutreachSendControls(app, config), new OutreachAuthorizationConsumer(app, config),
      new OutreachMailboxService(app, audit, config), new OutreachHealthService(app, audit, config),
      new OutreachExperimentsService(app, audit),
    );
    const sender = newSender();
    const worker = new OutreachSenderWorker(app, jobs, sender, new PostgresAdvisoryBatchLock(app), config);
    const batch = await batches.createBatch(tenant, { name: 'fixture batch' });
    const drafts = [];
    for (let i = 0; i < recipients; i += 1) {
      const input = {
        contactRef: randomUUID(),
        recipientEmail: `recipient@company-${i}.test`,
        countryCode: 'US',
        companyName: `Synthetic Company ${i}`,
        subject: 'Fixture',
        body: 'Loopback only',
      };
      drafts.push(draftTimeZone
        ? await app.withWorkspace(workspaceId, async (tx) => {
            await tx.$executeRaw`SELECT set_config('TimeZone', ${draftTimeZone}, true)`;
            return batches.addDraft(tenant, batch.id, input);
          })
        : await batches.addDraft(tenant, batch.id, input));
    }
    const approval = await batches.submitBatch(tenant, batch.id);
    await batches.decideApproval(tenant, batch.id, approval.id, { decision: 'approve' });
    const { authorization } = await issuer.issue(tenant, batch.id);
    return {
      tenant, batch, drafts, authorization, approval, batches, replies, unsubscribe, jobs, sender, newSender, worker,
      reconciliation: new OutreachReconciliationService(app, audit),
      sends: () => db.outreachSend.findMany({ where: { batchId: batch.id }, orderBy: { attempt: 'asc' } }),
      uses: async () => (await db.campaignExecutionAuthorization.findUniqueOrThrow({ where: { id: authorization.id } })).uses,
    };
  }

  it('an elapsed worker deadline prevents a new SMTP handoff for the claimed draft', async () => {
    const f = await setup();
    const claims = await f.jobs.claim(1, new Date());
    expect(claims).toHaveLength(1);

    const pause = pauseBeforeDispatch(f.unsubscribe);
    const controller = new AbortController();
    const timeout = new Error('Synthetic worker deadline elapsed');
    const run = f.sender.sendBatch(f.tenant, f.batch.id, claims, controller.signal);
    await pause.entered;
    controller.abort(timeout);
    pause.resume();

    await expect(run).rejects.toBe(timeout);
    expect(smtp.sink.messages).toHaveLength(0);
    expect(await f.sends()).toHaveLength(0);
    expect(await f.uses()).toBe(0);

    expect(await f.jobs.reschedule(f.tenant.workspaceId, claims, new Date(), 'OUTREACH_MAILBOX_TIMEOUT')).toBe(1);
    expect(await f.worker.runOnce()).toMatchObject({ claimed: 1, done: 1 });
    expect(smtp.sink.messages).toHaveLength(1);
    expect(await f.uses()).toBe(1);
  });

  it.each([
    { origin: 'UTC', zone: 'UTC', clockLag: 0 },
    { origin: 'Asia/Shanghai', zone: 'Asia/Shanghai', clockLag: 0 },
    { origin: 'application clock lag', zone: 'UTC', clockLag: 3_600_000 },
  ])('blocks the claimed contact after their reply with $origin', async ({ zone, clockLag }) => {
    const f = await setup(2, zone);
    const pause = pauseBeforeDispatch(f.unsubscribe);
    const run = f.worker.runOnce();
    const contact = await Promise.race([
      pause.entered,
      run.then(() => { throw new Error('worker finished before reaching the dispatch barrier'); }),
    ]);
    try {
      if (clockLag) {
        const lagged = Date.now() - clockLag;
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(lagged);
      }
      await f.replies.record(f.tenant, { contactRef: contact, classification: 'POSITIVE' });
    } finally {
      if (clockLag) vi.useRealTimers();
      pause.resume();
    }
    expect(await run).toMatchObject({ claimed: 1, done: 1 });
    expect(smtp.sink.messages).toHaveLength(0);
    expect(await f.uses()).toBe(0);
    expect(await f.sends()).toEqual([expect.objectContaining({ status: 'SKIPPED', error: 'AUTO_STOPPED_CONTACT_REPLIED' })]);

    expect(await f.worker.runOnce()).toMatchObject({ claimed: 1, done: 1 });
    expect(smtp.sink.messages).toHaveLength(1);
    expect(smtp.sink.messages[0]).toContain(f.drafts.find((draft) => draft.contactRef !== contact)!.recipientEmail);
    expect(await f.uses()).toBe(1);
  }, 30_000);

  it('checks the current authorization after manual send preflight', async () => {
    const f = await setup();
    const pause = pauseBeforeDispatch(f.unsubscribe);
    const sending = f.sender.sendBatch(f.tenant, f.batch.id);
    const outcome = sending.catch((error: unknown) => error);
    await Promise.race([
      pause.entered,
      outcome.then(() => { throw new Error('manual send finished before reaching the dispatch barrier'); }),
    ]);
    try {
      await app.withWorkspace(f.tenant.workspaceId, (tx) => tx.campaignExecutionAuthorization.update({
        where: { id: f.authorization.id },
        data: { state: 'REVOKED', revokedAt: new Date() },
      }));
    } finally {
      pause.resume();
    }
    expect(await outcome).toMatchObject({ response: { error: { code: 'CAMPAIGN_AUTHORIZATION_REVOKED' } } });
    expect(await f.uses()).toBe(0);
    expect(await f.sends()).toHaveLength(0);
    expect(smtp.sink.messages).toHaveLength(0);
    await db.outreachSendJob.updateMany({ where: { batchId: f.batch.id }, data: { state: 'CANCELLED' } });
  }, 30_000);

  it('manual send persists a contact stop when the prior reply already cancelled its queued job', async () => {
    const f = await setup();
    await f.replies.record(f.tenant, { contactRef: f.drafts[0].contactRef, classification: 'POSITIVE' });

    expect(await f.sender.sendBatch(f.tenant, f.batch.id)).toMatchObject({ skipped: 1, sent: 0, status: 'COMPLETED' });
    expect(await f.sends()).toEqual([expect.objectContaining({ status: 'SKIPPED', error: 'AUTO_STOPPED_CONTACT_REPLIED' })]);
    expect(smtp.sink.messages).toHaveLength(0);
    expect(await f.uses()).toBe(0);
  }, 30_000);

  it('an out-of-office auto-reply keeps the existing send eligibility', async () => {
    const f = await setup();
    await f.replies.record(f.tenant, { contactRef: f.drafts[0].contactRef, classification: 'OUT_OF_OFFICE' });

    expect(await f.sender.sendBatch(f.tenant, f.batch.id)).toMatchObject({ skipped: 0, sent: 1, status: 'SENT' });
    expect(await f.sends()).toEqual([expect.objectContaining({ deliveryState: 'ACCEPTED', authorizationUse: 1 })]);
    expect(smtp.sink.messages).toHaveLength(1);
    expect(await f.uses()).toBe(1);
  }, 30_000);

  it.each([
    { match: 'company', claim: false },
    { match: 'domain', claim: true },
  ])('stops an approved retry after a sibling reply matched by $match', async ({ match, claim }) => {
    const f = await setup();
    smtp.sink.reply = '451 rejected';
    expect(await f.sender.sendBatch(f.tenant, f.batch.id)).toMatchObject({ sent: 0, failed: 1 });
    const [first] = await f.sends();
    expect(first?.deliveryState).toBe('NOT_SENT');
    const retry = await f.batches.submitRetryApproval(f.tenant, f.batch.id, first!.id);
    await f.batches.decideApproval(f.tenant, f.batch.id, retry.id, { decision: 'approve' });
    const claims = claim ? await f.jobs.claim(1, new Date()) : undefined;
    if (claim) expect(claims?.[0]?.draftId).toBe(f.drafts[0].id);

    await f.replies.record(f.tenant, {
      contactRef: randomUUID(),
      classification: 'POSITIVE',
      ...(match === 'company'
        ? { companyName: f.drafts[0].companyName ?? undefined }
        : { recipientEmail: 'other@company-0.test', companyName: 'Different Company' }),
    });
    smtp.sink.reply = '250 accepted';

    expect(await f.sender.sendBatch(f.tenant, f.batch.id, claims)).toMatchObject({ sent: 0 });
    expect((await f.sends()).filter((send) => send.deliveryState === 'ACCEPTED')).toHaveLength(0);
    expect(smtp.sink.messages).toHaveLength(1);
    expect(await f.uses()).toBe(1);
  }, 30_000);

  it('old claim cannot send or change a job held by the next claim', async () => {
    const f = await setup();
    const [oldClaim] = await f.jobs.claim(1, new Date());
    expect(oldClaim.batchId).toBe(f.batch.id);
    await f.jobs.reschedule(f.tenant.workspaceId, [oldClaim], new Date(), 'DEFERRED');
    const [claim] = await f.jobs.claim(1, new Date());
    expect(claim.id).toBe(oldClaim.id);
    expect(claim.claimToken).not.toBe(oldClaim.claimToken);

    expect(await f.sender.sendBatch(f.tenant, f.batch.id, [oldClaim])).toMatchObject({ sent: 0, deferred: 1 });
    expect(await f.sender.sendBatch(f.tenant, f.batch.id)).toMatchObject({ sent: 0, deferred: 1 });
    expect(await f.jobs.markDone(f.tenant.workspaceId, [oldClaim])).toBe(0);
    expect(await f.sender.sendBatch(f.tenant, f.batch.id, [claim])).toMatchObject({ sent: 1 });
    expect(smtp.sink.messages).toHaveLength(1);
    expect(await f.uses()).toBe(1);
  }, 30_000);

  it('allows a manual send when the approved job failed before any handoff', async () => {
    const f = await setup();
    const claimed = await f.jobs.claim(1, new Date());
    expect(claimed[0]?.draftId).toBe(f.drafts[0].id);
    expect(await f.jobs.markFailed(f.tenant.workspaceId, claimed, 'CAMPAIGN_AUTHORIZATION_INVALID')).toBe(1);
    expect(await f.sends()).toHaveLength(0);

    expect(await f.sender.sendBatch(f.tenant, f.batch.id)).toMatchObject({ sent: 1 });
    expect(await f.sends()).toEqual([expect.objectContaining({ deliveryState: 'ACCEPTED', authorizationUse: 1 })]);
    expect(smtp.sink.messages).toHaveLength(1);
  }, 30_000);

  it('holds an unacknowledged DATA handoff across sender instances and exposes the reserved Message-ID', async () => {
    const f = await setup();
    smtp.sink.reply = null;
    expect(await f.sender.sendBatch(f.tenant, f.batch.id)).toMatchObject({ sent: 0, failed: 1 });
    const [send] = await f.sends();
    expect(send).toMatchObject({ deliveryState: 'UNCONFIRMED', authorizationUse: 1 });
    expect(smtp.sink.messages[0]).toContain(`Message-ID: <${send.messageId}>`);
    const report = await f.reconciliation.reconcile(f.tenant, send.createdAt);
    expect(report.discrepancies).toContainEqual(expect.objectContaining({
      code: 'HANDOFF_UNCONFIRMED', sendId: send.id, messageId: send.messageId,
    }));

    smtp.sink.reply = '250 accepted';
    expect(await f.worker.runOnce()).toMatchObject({ claimed: 0 });
    expect(await f.newSender().sendBatch(f.tenant, f.batch.id)).toMatchObject({ sent: 0, failed: 1 });
    await expect(f.batches.submitRetryApproval(f.tenant, f.batch.id, send.id)).rejects.toMatchObject({
      response: { error: { code: 'OUTREACH_SEND_RETRY_NOT_CONFIRMED' } },
    });
    expect(await f.sends()).toHaveLength(1);
    expect(smtp.sink.messages).toHaveLength(1);
    expect(await f.uses()).toBe(1);
  }, 30_000);

  it('leaves the permit parked if SMTP accepts but writing the receipt fails', async () => {
    const f = await setup();
    await db.$executeRaw`
      CREATE FUNCTION public.fixture_fail_outreach_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic receipt write failure'; END $$`;
    try {
      await db.$executeRaw`
        CREATE TRIGGER fixture_fail_outreach_receipt BEFORE UPDATE ON public.outreach_send
        FOR EACH ROW WHEN (NEW.delivery_state = 'ACCEPTED')
        EXECUTE FUNCTION public.fixture_fail_outreach_receipt()`;
      await expect(f.sender.sendBatch(f.tenant, f.batch.id)).rejects.toThrow(/synthetic receipt write failure/);
    } finally {
      await db.$executeRaw`DROP TRIGGER IF EXISTS fixture_fail_outreach_receipt ON public.outreach_send`;
      await db.$executeRaw`DROP FUNCTION public.fixture_fail_outreach_receipt()`;
    }

    expect(await f.worker.runOnce()).toMatchObject({ claimed: 0 });
    expect(await f.newSender().sendBatch(f.tenant, f.batch.id)).toMatchObject({ sent: 0, failed: 1 });
    expect(await f.sends()).toEqual([expect.objectContaining({ deliveryState: 'UNCONFIRMED', authorizationUse: 1 })]);
    expect(smtp.sink.messages).toHaveLength(1);
    expect(await f.uses()).toBe(1);
  }, 30_000);

  it('an explicit SMTP refusal needs a fresh same-workspace admin approval for just one new attempt', async () => {
    const f = await setup();
    smtp.sink.reply = '451 not accepted';
    expect(await f.worker.runOnce()).toMatchObject({ claimed: 1, failed: 1, retried: 0 });
    const [first] = await f.sends();
    expect(first).toMatchObject({ attempt: 1, deliveryState: 'NOT_SENT', smtpStatusCode: 451 });
    expect(await f.worker.runOnce()).toMatchObject({ claimed: 0 });
    expect(await f.sender.sendBatch(f.tenant, f.batch.id)).toMatchObject({ sent: 0, failed: 1 });
    expect(smtp.sink.messages).toHaveLength(1);

    const [pending, duplicate] = await Promise.all([
      f.batches.submitRetryApproval(f.tenant, f.batch.id, first.id),
      f.batches.submitRetryApproval(f.tenant, f.batch.id, first.id),
    ]);
    expect(pending.id).toBe(duplicate.id);
    await expect(f.batches.decideApproval({ ...f.tenant, role: 'member' }, f.batch.id, pending.id, {
      decision: 'approve',
    })).rejects.toMatchObject({ status: 403 });
    await expect(f.batches.decideApproval({ ...f.tenant, workspaceId: randomUUID() }, f.batch.id, pending.id, {
      decision: 'approve',
    })).rejects.toMatchObject({ status: 404 });

    const decisions = await Promise.allSettled([
      f.batches.decideApproval(f.tenant, f.batch.id, pending.id, { decision: 'approve' }),
      f.batches.decideApproval(f.tenant, f.batch.id, pending.id, { decision: 'approve' }),
    ]);
    expect(decisions.map((item) => item.status).sort()).toEqual(['fulfilled', 'rejected']);
    smtp.sink.reply = '250 accepted';
    expect(await f.worker.runOnce()).toMatchObject({ claimed: 1, done: 1 });
    const [original, retry] = await f.sends();
    expect(original).toMatchObject({ deliveryState: 'NOT_SENT', approvalId: f.approval.id });
    expect(retry).toMatchObject({ attempt: 2, deliveryState: 'ACCEPTED', authorizationUse: 1, approvalId: pending.id });
    expect(retry.messageId).not.toBe(original.messageId);
    expect(await f.uses()).toBe(1);
    expect(smtp.sink.messages).toHaveLength(2);
    expect(await f.worker.runOnce()).toMatchObject({ claimed: 0 });
    await expect(f.batches.submitRetryApproval(f.tenant, f.batch.id, retry.id)).rejects.toMatchObject({
      response: { error: { code: 'OUTREACH_SEND_RETRY_NOT_CONFIRMED' } },
    });
  }, 30_000);
  it('an expired retry approval can be renewed before handoff and fences its prior claim', async () => {
    const f = await setup();
    smtp.sink.reply = '451 not accepted';
    await f.sender.sendBatch(f.tenant, f.batch.id);
    const [attempt] = await f.sends();
    const first = await f.batches.submitRetryApproval(f.tenant, f.batch.id, attempt.id);
    await f.batches.decideApproval(f.tenant, f.batch.id, first.id, { decision: 'approve' });
    const [oldClaim] = await f.jobs.claim(1, new Date());
    await db.outreachBatchApproval.update({
      where: { id: first.id }, data: { expiresAt: new Date(Date.now() - 1_000) },
    });
    const renewed = await f.batches.submitRetryApproval(f.tenant, f.batch.id, attempt.id);
    await f.batches.decideApproval(f.tenant, f.batch.id, renewed.id, { decision: 'approve' });

    expect(await f.sender.sendBatch(f.tenant, f.batch.id, [oldClaim])).toMatchObject({ sent: 0, deferred: 1 });
    smtp.sink.reply = '250 accepted';
    expect(await f.worker.runOnce()).toMatchObject({ claimed: 1, done: 1 });
    expect(await f.sends()).toEqual([
      expect.objectContaining({ attempt: 1, deliveryState: 'NOT_SENT' }),
      expect.objectContaining({ attempt: 2, deliveryState: 'ACCEPTED', approvalId: renewed.id }),
    ]);
    expect(await f.uses()).toBe(1);
    expect(smtp.sink.messages).toHaveLength(2);
  }, 30_000);

  it('holds old grants without receipts and retires only pending retries before a legacy rollback', async () => {
    const owner = 'gg08_' + randomUUID().replaceAll('-', '');
    const password = randomUUID();
    const upgradeUrl = new URL(pg.databaseUrl);
    upgradeUrl.username = owner;
    upgradeUrl.password = password;
    upgradeUrl.pathname = '/' + owner;
    await db.$executeRawUnsafe(`CREATE ROLE "${owner}" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    await db.$executeRawUnsafe(`CREATE DATABASE "${owner}" OWNER "${owner}"`);
    const legacy = new PrismaClient({ datasourceUrl: upgradeUrl.toString() });
    const dir = mkdtempSync(join(tmpdir(), 'gg08-upgrade-fixture-'));
    const currentMigration = '20261129070000_outreach_send_dispatch';
    const source = join(process.cwd(), 'prisma');
    const schema = join(dir, 'schema.prisma');
    const migrations = join(dir, 'migrations');
    const migrate = () => execFileSync(join(process.cwd(), 'node_modules/.bin/prisma'), [
      'migrate', 'deploy', '--schema', schema,
    ], {
      env: { ...process.env, DATABASE_URL: upgradeUrl.toString() },
      stdio: 'pipe',
      timeout: 90_000,
    });
    try {
      cpSync(join(source, 'schema.prisma'), schema);
      cpSync(join(source, 'migrations'), migrations, {
        recursive: true, filter: (path) => !path.endsWith(currentMigration),
      });
      migrate();
      const workspaceId = randomUUID();
      const batchId = randomUUID();
      const oldGrant = randomUUID();
      const newGrant = randomUUID();
      const stoppedDraftId = randomUUID();
      const vacationDraftId = randomUUID();
      const repliedContact = randomUUID();
      const vacationContact = randomUUID();
      const storedReplyId = randomUUID();
      const v2Scope = JSON.stringify({
        schemaVersion: 'campaign-authz/v2',
        actions: [{ type: 'outreach.email.send', batchId }],
      });
      await legacy.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspaceId}, true)`;
        await tx.$executeRaw`
          INSERT INTO public.workspace (id, name, updated_at)
          VALUES (${workspaceId}::uuid, 'Legacy GG-08', now())`;
        await tx.$executeRaw`
          INSERT INTO public.outreach_batch (id, workspace_id, name, status, created_by, authorization_id, updated_at)
          VALUES (${batchId}::uuid, ${workspaceId}::uuid, 'Old batch', 'QUEUED', 'fixture', ${newGrant}::uuid, now())`;
        await tx.$executeRaw`
          INSERT INTO public.campaign_execution_authorization
          (id, workspace_id, campaign_id, revision_id, plan_hash, scope, token, max_uses, uses, expires_at)
          VALUES
            (${oldGrant}::uuid, ${workspaceId}::uuid, ${batchId}::uuid, ${batchId}::uuid,
            'fixture', ${v2Scope}::jsonb, 'fixture', 2, 1, now() + interval '1 day'),
            (${newGrant}::uuid, ${workspaceId}::uuid, ${batchId}::uuid, ${batchId}::uuid,
            'fixture', ${v2Scope}::jsonb, 'fixture', 2, 0, now() + interval '1 day')`;
        await tx.$executeRaw`
          INSERT INTO public.outreach_draft (
              id, workspace_id, batch_id, contact_ref, recipient_email, subject, body, status, created_at, updated_at
          ) VALUES
              (${stoppedDraftId}::uuid, ${workspaceId}::uuid, ${batchId}::uuid, ${repliedContact}::uuid,
              'buyer1@legacy.test', 'Fixture', 'Fixture', 'APPROVED', now() - interval '1 hour', now()),
              (${vacationDraftId}::uuid, ${workspaceId}::uuid, ${batchId}::uuid, ${vacationContact}::uuid,
              'buyer2@legacy.test', 'Fixture', 'Fixture', 'APPROVED', now() - interval '1 hour', now())`;
        await tx.$executeRaw`
          INSERT INTO public.outreach_reply (id, workspace_id, contact_ref, kind, classification) VALUES
              (${storedReplyId}::uuid, ${workspaceId}::uuid, ${repliedContact}::uuid, 'REPLY', 'POSITIVE'),
              (gen_random_uuid(), ${workspaceId}::uuid, ${vacationContact}::uuid, 'REPLY', 'OUT_OF_OFFICE')`;
      });

      cpSync(join(source, 'migrations', currentMigration), join(migrations, currentMigration), { recursive: true });
      migrate();
      const held = await legacy.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspaceId}, true)`;
        expect(await tx.outreachDraft.findUniqueOrThrow({ where: { id: stoppedDraftId } })).toMatchObject({ contactReplyStopId: storedReplyId });
        expect(await tx.outreachDraft.findUniqueOrThrow({ where: { id: vacationDraftId } })).toMatchObject({ contactReplyStopId: null });
        return tx.outreachBatch.findUniqueOrThrow({ where: { id: batchId } });
      });
      expect(held).toMatchObject({ legacyHandoffUnconfirmed: true, authorizationId: newGrant, status: 'QUEUED' });

      const now = new Date();
      const input = { workspaceId, contentHash: '0'.repeat(64), requestedBy: 'fixture' };
      const pendingRetryIds = [randomUUID(), randomUUID()];
      const originalApprovalId = randomUUID();
      const ordinaryApprovalId = randomUUID();
      const queued = randomUUID();
      const ordinary = randomUUID();
      await legacy.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspaceId}, true)`;
        await tx.outreachBatch.createMany({
          data: [
            { id: queued, workspaceId, name: 'Return path', status: 'QUEUED', createdBy: 'fixture' },
            { id: ordinary, workspaceId, name: 'Ordinary approval', status: 'PENDING_APPROVAL', createdBy: 'fixture' },
          ],
        });
        await tx.outreachBatchApproval.createMany({
          data: [
            ...pendingRetryIds.map((id, index) => ({
              ...input, id, batchId: queued, retryOfSendId: randomUUID(),
              expiresAt: new Date(now.getTime() + (index ? 60_000 : -60_000)),
            })),
            { ...input, id: originalApprovalId, batchId: queued, state: 'APPROVED', expiresAt: now },
            { ...input, id: ordinaryApprovalId, batchId: ordinary, expiresAt: now },
          ],
        });
      });
      const legacyExpiryWhere = { workspaceId, batchId: queued, state: 'PENDING' as const, expiresAt: { lte: now } };
      // Reproduce the legacy read-time expiry and roll back the fixture write.
      await expect(legacy.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspaceId}, true)`;
        const expired = await tx.outreachBatchApproval.findFirstOrThrow({ where: legacyExpiryWhere });
        expect(expired.id).toBe(pendingRetryIds[0]);
        await tx.outreachBatchApproval.update({ where: { id: expired.id }, data: { state: 'EXPIRED' } });
        const changed = await tx.outreachBatch.update({ where: { id: queued }, data: { status: 'EXPIRED' } });
        expect(changed.status).toBe('EXPIRED');
        throw new Error('discard legacy expiry rehearsal');
      })).rejects.toThrow('discard legacy expiry rehearsal');

      const rollback = readFileSync(join(source, 'retire-outreach-retry-approvals.sql'), 'utf8');
      await legacy.$executeRawUnsafe(rollback);
      await legacy.$executeRawUnsafe(rollback);
      await legacy.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspaceId}, true)`;
        expect(await tx.outreachBatchApproval.findFirst({ where: legacyExpiryWhere })).toBeNull();
        expect(await tx.outreachBatchApproval.count({
          where: { workspaceId, id: { in: pendingRetryIds }, state: 'EXPIRED', decisionReason: 'retired_for_outreach_rollback' },
        })).toBe(2);
        expect(await tx.outreachBatchApproval.findUniqueOrThrow({ where: { id: originalApprovalId } })).toMatchObject({ state: 'APPROVED' });
        expect(await tx.outreachBatchApproval.findUniqueOrThrow({ where: { id: ordinaryApprovalId } })).toMatchObject({ state: 'PENDING' });
        expect(await tx.outreachBatch.findUniqueOrThrow({ where: { id: queued } })).toMatchObject({ status: 'QUEUED' });
        expect(await tx.outreachBatchEvent.count({
          where: { workspaceId, batchId: queued, type: 'SEND_RETRY_RETIRED_FOR_ROLLBACK' },
        })).toBe(2);
      });
    } finally {
      await legacy.$disconnect();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);

  it('preserves the 404 response for an invalid batch ID when adding or editing a draft', async () => {
    const f = await setup();
    const draft = f.drafts[0]!;
    const input = {
      contactRef: draft.contactRef,
      recipientEmail: draft.recipientEmail,
      subject: draft.subject,
      body: draft.body,
    };
    const notFound = {
      status: 404,
      response: { error: { code: 'OUTREACH_BATCH_NOT_FOUND' } },
    };

    await Promise.all([
      expect(f.batches.addDraft(f.tenant, 'not-a-uuid', input)).rejects.toMatchObject(notFound),
      expect(f.batches.updateDraft(f.tenant, 'not-a-uuid', draft.id, input)).rejects.toMatchObject(notFound),
    ]);
  }, 30_000);

});
