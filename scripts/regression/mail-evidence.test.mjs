import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  parseDsn, parseEmail, replyComplianceKind,
} from '../../apps/server/src/outreach/outreach-email-ingest.ts';

test('a current stop request differs from a product term or quoted history', () => {
  const classify = (text) => replyComplianceKind(parseEmail(
    'From: buyer@example.invalid\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n' + text,
  ));
  assert.equal(classify('Please unsubscribe me.'), 'UNSUBSCRIBE');
  assert.equal(classify('Can you quote an emergency stop button?'), 'REPLY');
  assert.equal(classify('Please quote 10 pumps.\r\n\r\n> Please unsubscribe me.'), 'REPLY');
});

test('single-recipient delivery reports distinguish transient from permanent failures', () => {
  for (const [status, action, hard] of [['4.2.2', 'delayed', false], ['5.1.1', 'failed', true]]) {
    const email = parseEmail([
      'Content-Type: multipart/report; report-type=delivery-status; boundary="demo"',
      '', '--demo', 'Content-Type: message/delivery-status', '',
      'Final-Recipient: rfc822; buyer@example.invalid',
      'Action: ' + action, 'Status: ' + status, '', '--demo--', '',
    ].join('\r\n'));
    const bounce = parseDsn(email);
    assert.equal(bounce?.recipient, 'buyer@example.invalid');
    assert.equal(bounce.status, status);
    assert.equal(bounce.hard, hard);
    assert.deepEqual(bounce.recipients, [{ recipient: bounce.recipient, status, action, hard, diagnostic: null }]);
  }
});

function report(externalId, originalId, blocks) {
  return [
    'From: reporting@example.invalid',
    'To: sender@example.invalid',
    `Message-ID: <${externalId}>`,
    `In-Reply-To: <${originalId}>`,
    'Content-Type: multipart/report; report-type=delivery-status; boundary="demo"',
    '', '--demo', 'Content-Type: text/plain', '', 'Could you quote 10 pumps?',
    '--demo', 'Content-Type: message/delivery-status', '',
    'Reporting-MTA: dns; reporting.example.invalid',
    'Original-Envelope-Id: opaque-id',
    ...blocks.flatMap(block => ['', ...block]),
    '', '--demo--', '',
  ].join('\r\n');
}

function recipientBlock(email, action, status) {
  return [
    `Final-Recipient: rfc822; ${email}`,
    ...(action ? [`Action: ${action}`] : []),
    `Status: ${status}`,
    `Diagnostic-Code: smtp; evidence for ${status}`,
  ];
}

test('delivery reports keep envelope fields and each recipient block separate', async () => {
  const { manualReplyHeadersDetailed } = await import('../../apps/server/dist/outreach/manual-reply-headers.js');
  const a = ['Original-Recipient: rfc822; A@example.invalid', 'Action: DELAYED', 'Status: 4.4.1',
    'Diagnostic-Code: smtp; delayed', ' continued'];
  const b = recipientBlock('<B@example.invalid>', 'failed', '5.1.1');
  for (const blocks of [[a, b], [b, a]]) {
    const email = parseEmail(report('dsn@example.invalid', 'send@example.invalid', blocks));
    const dsn = parseDsn(email);
    assert.equal(dsn.messageId, 'send@example.invalid');
    assert.equal(dsn.originalEnvelopeId, 'opaque-id');
    assert.equal(dsn.reportingMta, 'dns; reporting.example.invalid');
    assert.equal(dsn.recipient, null);
    assert.equal(dsn.status, null);
    assert.deepEqual([...dsn.recipients].sort((left, right) => left.recipient.localeCompare(right.recipient)), [
      { recipient: 'a@example.invalid', action: 'delayed', status: '4.4.1', hard: false, diagnostic: 'smtp; delayed continued' },
      { recipient: 'b@example.invalid', action: 'failed', status: '5.1.1', hard: true, diagnostic: 'smtp; evidence for 5.1.1' },
    ]);
    assert.deepEqual(manualReplyHeadersDetailed(email), { reason: 'BOUNCE' });
  }

  const delivered = parseEmail(report('dsn@example.invalid', 'send@example.invalid', [
    recipientBlock('a@example.invalid', 'delivered', '2.0.0'),
    recipientBlock('b@example.invalid', 'relayed', '2.0.0'),
  ]));
  assert.deepEqual(manualReplyHeadersDetailed(delivered), { reason: 'BOUNCE' });

  const missingSeparator = parseEmail(report('dsn@example.invalid', 'send@example.invalid', [b, a])
    .replace('opaque-id\r\n\r\n', 'opaque-id\r\n'));
  assert.deepEqual(parseDsn(missingSeparator).recipients, []);
  assert.deepEqual(manualReplyHeadersDetailed(missingSeparator), { reason: 'BOUNCE' });
});

function textReport(externalId, originalId, body) {
  return [
    'From: Mailer-Daemon <mailer-daemon@example.invalid>',
    'To: sender@example.invalid',
    `Message-ID: <${externalId}>`,
    `In-Reply-To: <${originalId}>`,
    'Subject: Delivery failed', '', body,
  ].join('\r\n');
}

test('text-only bounces retain a single target and withhold multiple candidate addresses', () => {
  const parse = body => parseDsn(parseEmail(textReport('dsn@example.invalid', 'send@example.invalid', body)));
  assert.equal(parse('Recipient: a@example.invalid\r\n550 5.1.1 User unknown').recipient, 'a@example.invalid');
  assert.deepEqual(parse(
    'Recipient: a@example.invalid\r\n550 5.1.1 User unknown\r\nAnother address: b@example.invalid',
  ).recipients, []);
});

test('IMAP ingestion persists effects only for a matched recipient with consistent failure evidence', async t => {
  const { api, createEmployeeFixture } = await import('./employee-postgres-fixture.mjs');
  const { OutreachIngestService } = api('./dist/outreach/outreach-ingest.service.js');
  const { OutreachReplyService } = api('./dist/outreach/outreach-reply.service.js');
  const { OutreachBounceWritebackService } = api('./dist/outreach/outreach-bounce-writeback.service.js');
  const { OUTREACH_PII_PURPOSE } = api('./dist/outreach/outreach-pii.constants.js');
  const { FollowupMailLinksService } = api('./dist/followup/mail-links.service.js');
  const { FollowupServicePrincipals } = api('./dist/followup/service-principals.service.js');
  const { PiiCryptoService } = api('./dist/shared/pii-crypto.service.js');
  const { AuditService } = api('./dist/shared/audit.service.js');
  const fixture = createEmployeeFixture({ autoCleanup: false });
  t.after(fixture.close);
  const { app } = await fixture.prepareDatabase();
  const workspaceId = randomUUID();
  const createdBy = randomUUID();
  await fixture.scoped(workspaceId, async () => {
    await fixture.query("INSERT INTO workspace(id, name, updated_at) VALUES ($1, 'Mail fixture', now())", [workspaceId]);
    // Live classification inside this disposable cluster enables the real enqueue path.
    await fixture.query(`INSERT INTO followup_workspace_class(workspace_id, class, version, basis_code)
      VALUES ($1, 'live', 1, 'commercial_registration')`, [workspaceId]);
  });
  const scoped = work => app.withWorkspace(workspaceId, work);
  const mailbox = await scoped(async tx => {
    const domain = await tx.outreachDomain.create({ data: { workspaceId, domain: 'example.invalid' } });
    return tx.outreachMailbox.create({
      data: { workspaceId, domainId: domain.id, address: 'sender@example.invalid', displayName: 'Fixture' },
    });
  });
  const crypto = new PiiCryptoService({ PII_ENCRYPTION_KEY: randomBytes(32).toString('hex') });
  const audit = new AuditService(app);
  const principals = new FollowupServicePrincipals(app);
  const actor = await principals.resolve(workspaceId, 'imap_ingest');
  assert.ok(actor);
  const followup = new FollowupMailLinksService(crypto);
  const ingest = new OutreachIngestService(app, new OutreachReplyService(app, audit, crypto), audit,
    new OutreachBounceWritebackService(app, principals, {}), crypto, followup);
  let uid = 0;
  const hash = 'a'.repeat(64);

  async function seed(tx, recipientEmail) {
    const contactRef = randomUUID(), contactPointId = randomUUID();
    const origin = await tx.outreachBatch.create({ data: { workspaceId, createdBy, name: 'Origin', status: 'COMPLETED' } });
    const original = await tx.outreachDraft.create({ data: {
      workspaceId, batchId: origin.id, contactRef, contactPointId, recipientEmail,
      subject: 'Original subject', body: 'Original body', status: 'SENT',
    } });
    const send = await tx.outreachSend.create({ data: {
      workspaceId, batchId: origin.id, draftId: original.id, mailboxAddress: mailbox.address,
      messageId: `${original.id}@example.invalid`, status: 'SENT', deliveryState: 'ACCEPTED',
      recipientEmail: crypto.encryptField(workspaceId, recipientEmail, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL),
      subjectHash: hash, bodyHash: hash,
    } });
    const purpose = 'MANUAL_REPLY';
    const pending = await tx.outreachBatch.create({ data: {
      workspaceId, createdBy, name: 'Pending reply', purpose, status: 'QUEUED', mailboxId: mailbox.id,
      contentHash: hash, manualVersion: 1, manualReplyId: randomUUID(), manualRequestId: randomUUID(),
      manualSendId: randomUUID(), manualApprovalId: randomUUID(), manualDraftId: randomUUID(), authorizationId: randomUUID(),
    } });
    const draft = await tx.outreachDraft.create({ data: {
      id: pending.manualDraftId, workspaceId, purpose, batchId: pending.id, contactRef, contactPointId,
      recipientEmail: crypto.encryptField(workspaceId, recipientEmail, OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL),
      contentHash: hash, subject: `manual-reply/v1/${hash}`, body: `manual-reply/v1/${hash}`,
      visibility: 'private', status: 'APPROVED',
    } });
    const job = await tx.outreachSendJob.create({ data: {
      workspaceId, purpose, batchId: pending.id, manualBatchId: pending.id,
      draftId: draft.id, approvalId: pending.manualApprovalId, idempotencyKey: randomUUID(),
    } });
    return { recipientEmail, contactRef, contactPointId, send, draft, job };
  }

  const cases = [
    { name: 'delayed A before failed B', entries: [[0, 'delayed', '4.4.1'], [1, 'failed', '5.1.1']], results: [null, '5.1.1'] },
    { name: 'delivered A before failed B', entries: [[0, 'delivered', '2.0.0'], [1, 'failed', '5.1.1']], results: [null, '5.1.1'] },
    { name: 'relayed and expanded with failure-looking status', entries: [
      [0, 'relayed', '5.1.1'], [1, 'expanded', '4.4.1'],
    ], results: [null, null] },
    { name: 'failed A before delayed B', entries: [[0, 'failed', '5.1.1'], [1, 'delayed', '4.4.1']], results: ['5.1.1', null] },
    { name: 'failed A and B, only B referenced', entries: [[0, 'failed', '5.7.1'], [1, 'failed', '5.1.1']], results: [undefined, '5.1.1'] },
    { name: 'failed B without a report for A', entries: [[1, 'failed', '5.1.1']], results: [null, '5.1.1'] },
    { name: 'conflicting status or action for the same recipient', entries: [
      [0, 'failed', '5.1.1'], [0, 'failed', '4.4.1'], [1, 'failed', '5.1.1'], [1, 'expanded', '5.1.1'],
    ], results: [null, null] },
    { name: 'failure status without action', entries: [[0, null, '4.4.1'], [1, null, '5.1.1']], results: ['4.4.1', '5.1.1'] },
    { name: 'repeated but consistent evidence applies once', entries: [
      [0, 'failed', '5.1.1'], [0, null, '5.1.1'], [1, 'delayed', '4.4.1'],
    ], results: ['5.1.1', null] },
    { name: 'ambiguous text-only report', results: [null, null] },
    { name: 'truncated report may be missing conflicting recipient blocks',
      entries: [[0, 'failed', '5.1.1'], [1, 'failed', '5.1.1']], results: [null, null], truncated: true },
  ];
  for (const { name, entries, results, truncated } of cases) await t.test(name, async () => {
    const targets = await scoped(async tx => [
      await seed(tx, `a-${randomUUID()}@example.invalid`),
      await seed(tx, `b-${randomUUID()}@example.invalid`),
    ]);
    for (const [index, status] of results.entries()) {
      if (status === undefined) continue;
      const target = targets[index];
      const externalId = `${randomUUID()}@example.invalid`;
      const raw = entries
        ? report(externalId, target.send.messageId, entries.map(([i, action, code]) =>
          recipientBlock(targets[i].recipientEmail.toUpperCase(), action, code)))
        : textReport(externalId, target.send.messageId,
          `Recipient: ${targets[0].recipientEmail}\r\n550 5.1.1 User unknown\r\nAnother address: ${targets[1].recipientEmail}`);
      const source = { mailboxId: mailbox.id, accountAddress: mailbox.address, folder: 'INBOX', uidValidity: 1n, uid: ++uid, truncated };
      const result = await ingest.ingestMailbox(actor, Buffer.from(raw), source);
      const hard = status?.startsWith('5.') ?? false;
      if (status) {
        assert.deepEqual(result, { outcome: 'BOUNCE', replyId: result.replyId, contactRef: target.contactRef, hardBounce: hard });
      } else {
        assert.equal(result.outcome, 'UNMATCHED');
        assert.equal(result.reason, 'DSN_RECIPIENT_UNVERIFIED');
        assert.ok(result.messageId && result.threadId);
      }
      assert.equal((await ingest.ingestMailbox(actor, Buffer.from(raw), source)).outcome, 'DUPLICATE');

      await scoped(async tx => {
        assert.deepEqual(await tx.outreachBounceWriteback.findMany({
          where: { workspaceId, messageId: externalId }, select: { contactPointId: true, event: true, smtpCode: true },
        }), status ? [{ contactPointId: target.contactPointId, event: hard ? 'hard_bounce' : 'soft_bounce', smtpCode: status }] : []);
        const reply = await tx.outreachReply.findFirst({ where: { workspaceId, externalId } });
        assert.equal(reply?.contactRef ?? null, status ? target.contactRef : null);
        if (status) {
          assert.equal(crypto.decryptField(workspaceId, reply.recipientEmail, OUTREACH_PII_PURPOSE.REPLY_RECIPIENT_EMAIL),
            target.recipientEmail);
          assert.equal(await tx.outreachLocalSuppressionFact.count({
            where: { workspaceId, sourceEventId: reply.id, signalType: 'hard_bounce' },
          }), hard ? 1 : 0);
        } else {
          const { originKind } = await tx.followupThreadAttribution.findFirstOrThrow({ where: { workspaceId, threadId: result.threadId } });
          assert.equal(originKind, 'unmatched_bounce');
        }
      });
    }

    await scoped(async tx => {
      for (const [i, target] of targets.entries()) {
        const hard = results[i]?.startsWith('5.') ?? false;
        assert.equal(await tx.outreachConsent.count({ where: { workspaceId, contactRef: target.contactRef, channel: 'email_bounce' } }),
          hard ? 1 : 0);
        assert.equal((await tx.outreachSendJob.findUniqueOrThrow({ where: { id: target.job.id } })).state, hard ? 'CANCELLED' : 'PENDING');
        assert.equal((await tx.outreachDraft.findUniqueOrThrow({ where: { id: target.draft.id } })).status, hard ? 'FAILED' : 'APPROVED');
      }
    });
  });
});
