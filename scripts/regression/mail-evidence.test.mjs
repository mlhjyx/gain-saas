import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  parseDsn, parseEmail, replyComplianceKind,
} from '../../apps/server/dist/outreach/outreach-email-ingest.js';
import { manualReplyHeadersDetailed } from '../../apps/server/dist/outreach/manual-reply-headers.js';

import { canStartMailReply, mailItems } from '../../apps/web/src/views/channels/inbox-mail.ts';
import { draftAction, matchesSavedReply } from '../../apps/web/src/views/outreach/manual-reply-actions.ts';

test('only the selected customer reply can open a new reply in the shared inbox', () => {
  const row = { id: 'r1', kind: 'REPLY', classification: 'NEUTRAL', receivedAt: '2026-09-20' };
  const [mail] = mailItems([row], []);
  assert.equal(canStartMailReply(mail), true);
  for (const patch of [
    { kind: 'BOUNCE' }, { kind: 'COMPLAINT' }, { kind: 'UNSUBSCRIBE' },
    { classification: 'NEGATIVE' }, { classification: 'DELETION_REQUEST' },
    { classification: 'OUT_OF_OFFICE' }, { externallyAnswered: true },
  ]) assert.equal(canStartMailReply(mailItems([{ ...row, ...patch }], [])[0]), false);
  const [inquiry] = mailItems([], [{ id: row.id, latestKind: 'REPLY', attribution: {} }]);
  assert.equal(canStartMailReply(inquiry), false);
  assert.equal(inquiry.id === mail.id, false);
});

test('a direct reply keeps the approval policy and requires the exact saved version', () => {
  const view = {
    mode: 'formal', status: 'DRAFT', eligibility: true, approvalRequired: false,
    from: 'sales@example.invalid', to: 'buyer@example.invalid', approvalId: null, sendId: null,
    reasonCode: null, draft: null,
  };
  const text = { subject: 'Re: Enquiry', body: 'Please confirm.\r\nThank you. ' };
  const saved = { ...view, draft: { version: 1, subject: text.subject, body: 'Please confirm.\nThank you.' } };
  assert.equal(draftAction(view), 'send');
  assert.equal(draftAction({ ...view, approvalRequired: true }), 'submit');
  assert.equal(matchesSavedReply(view, text, saved), true);
  assert.equal(matchesSavedReply(saved, text, { ...saved, draft: { ...saved.draft, version: 2 } }), true);
  for (const change of [
    { mode: 'stub' }, { status: 'NOT_SENT' }, { status: 'QUEUED' }, { status: 'ACCEPTED' },
    { status: 'PENDING_APPROVAL' }, { status: 'APPROVED' }, { status: 'UNCONFIRMED' },
    { approvalId: 'earlier' }, { sendId: 'earlier' }, { eligibility: false }, { to: null },
    { reasonCode: 'EXTERNAL_REPLY_SENT' }, { reasonCode: 'APPROVAL_DECLINED' },
    { reasonCode: 'APPROVAL_EXPIRED' }, { approvalRequired: undefined },
  ]) {
    assert.equal(draftAction({ ...view, ...change }), null, JSON.stringify(change));
    assert.equal(matchesSavedReply(view, text, { ...saved, ...change }), false);
  }
  for (const change of [
    { from: 'someone@example.invalid' }, { to: 'someone@example.invalid' }, { approvalRequired: true },
    { draft: null }, { draft: { ...saved.draft, version: 3 } },
    { draft: { ...saved.draft, subject: 'New subject' } }, { draft: { ...saved.draft, body: 'New body' } },
  ]) assert.equal(matchesSavedReply(view, text, { ...saved, ...change }), false);
});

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
    assert.deepEqual(bounce.recipients, [
      { recipient: bounce.recipient, originalRecipient: null, status, action, hard, diagnostic: null },
    ]);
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

function internationalReport(externalId, originalId, address, originalType = 'message/global-headers') {
  return report(externalId, originalId, [
    [`Final-Recipient: UtF-8; ${address}`, 'Action: failed', 'Status: 4.4.7'],
  ])
    .replace(`In-Reply-To: <${originalId}>\r\n`, '')
    .replace('report-type=delivery-status', 'report-type="Delivery-Status"')
    .replace('Content-Type: message/delivery-status', 'Content-Type: message/global-delivery-status')
    .replace('--demo--', `--demo\r\nContent-Type: ${originalType}\r\n\r\nMessage-ID: <${originalId}>\r\n\r\n--demo--`);
}

function recipientBlock(email, action, status) {
  return [
    `Final-Recipient: rfc822; ${email}`,
    ...(action ? [`Action: ${action}`] : []),
    `Status: ${status}`,
    `Diagnostic-Code: smtp; evidence for ${status}`,
  ];
}

test('delivery reports keep envelope fields and each recipient block separate', () => {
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
      { recipient: 'a@example.invalid', originalRecipient: 'a@example.invalid', action: 'delayed',
        status: '4.4.1', hard: false, diagnostic: 'smtp; delayed continued' },
      { recipient: 'b@example.invalid', originalRecipient: null, action: 'failed',
        status: '5.1.1', hard: true, diagnostic: 'smtp; evidence for 5.1.1' },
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

test('international delivery reports recognize UTF-8 addresses and the original message parts', () => {
  const externalId = 'dsn@example.invalid';
  const originalId = 'send@example.invalid';
  const address = '用户@例子.invalid';
  for (const originalType of ['message/global-headers', 'message/global', 'text/rfc822-headers', 'message/rfc822']) {
    const raw = internationalReport(externalId, originalId, address, originalType);
    const email = parseEmail(raw);
    assert.equal(email.reportType, 'delivery-status');
    const dsn = parseDsn(email);
    assert.equal(dsn.recipient, address);
    assert.equal(dsn.messageId, originalId);
    assert.deepEqual(manualReplyHeadersDetailed(email), { reason: 'BOUNCE' });

    // The international status part identifies the DSN independently of the report-type parameter.
    const withoutParameter = parseEmail(raw.replace('; report-type="Delivery-Status"', ''));
    assert.equal(parseDsn(withoutParameter).recipient, address);
    assert.deepEqual(manualReplyHeadersDetailed(withoutParameter), { reason: 'BOUNCE' });
  }
  const missingPart = parseEmail(report(externalId, originalId, [])
    .replace('report-type=delivery-status', 'report-type=DELIVERY-STATUS')
    .replace('message/delivery-status', 'text/plain'));
  assert.deepEqual(parseDsn(missingPart).recipients, []);
  assert.deepEqual(manualReplyHeadersDetailed(missingPart), { reason: 'BOUNCE' });
});

function foldedRecipient(address) {
  return ['Final-Recipient:', ` RFC822; ${address}`, 'Action:', '\tfailed', 'Status:', ' 5.1.1'];
}

function withLeadingBlankLines(raw) {
  return raw.replace('\r\nReporting-MTA:', '\r\n\r\n \t\r\n\r\nReporting-MTA:');
}

test('folded recipient headers and leading blank lines preserve the report structure', () => {
  const raw = withLeadingBlankLines(report('dsn@example.invalid', 'send@example.invalid', [
    foldedRecipient('buyer@example.invalid'),
  ]));
  const dsn = parseDsn(parseEmail(raw));
  assert.equal(dsn.reportingMta, 'dns; reporting.example.invalid');
  assert.equal(dsn.originalEnvelopeId, 'opaque-id');
  assert.deepEqual(dsn.recipients, [
    { recipient: 'buyer@example.invalid', originalRecipient: null, action: 'failed',
      status: '5.1.1', hard: true, diagnostic: null },
  ]);
});

function forwardedRecipient(originalAddress, finalRecipient, action, status) {
  return [
    `Original-Recipient: rfc822; ${originalAddress}`,
    `Final-Recipient: ${finalRecipient}`,
    `Action: ${action}`, `Status: ${status}`,
  ];
}

test('a present but unparseable final recipient never inherits the original address', () => {
  for (const finalRecipient of ['', 'rfc822; broken', 'x400; buyer@example.invalid']) {
    const dsn = parseDsn(parseEmail(report('dsn@example.invalid', 'send@example.invalid', [
      forwardedRecipient('buyer@example.invalid', finalRecipient, 'failed', '5.1.1'),
    ])));
    const [entry] = dsn.recipients;
    assert.equal(entry.originalRecipient, 'buyer@example.invalid');
    assert.equal(entry.recipient, null);
    assert.equal(dsn.recipient, null);
    assert.equal(dsn.hard, false);
  }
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
  const { messageId, originalEnvelopeId, reportingMta, ...unattributed } = parse(
    'Recipient: a@example.invalid\r\n550 5.1.1 User unknown\r\nAnother address: b@example.invalid',
  );
  assert.equal(messageId, 'send@example.invalid');
  assert.equal(originalEnvelopeId, null);
  assert.equal(reportingMta, null);
  assert.deepEqual(unattributed, { recipient: null, status: null, action: null, hard: false, diagnostic: null, recipients: [] });

  const raw = textReport('Dsn@example.invalid', 'Send@example.invalid', [
    '550 5.1.1 User unknown: A@example.invalid',
    'Delivery notice <dsn@example.invalid> for <SEND@example.invalid> from <ref@example.invalid>',
    'Message-ID: <other-report-id@example.invalid>',
    '> In-Reply-To: <other-parent-id@example.invalid>',
    '> References: <other-ref-id@example.invalid>',
  ].join('\r\n')).replace('Subject:', 'References: <REF@example.invalid>\r\nSubject:');
  assert.equal(parseDsn(parseEmail(raw)).recipient, 'a@example.invalid');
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
    return { recipientEmail, contactRef, contactPointId, send, draft, job, pending };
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
    { name: 'international status and embedded message ID resolve the correct send',
      makeRaw: (id, sendId, [a]) => internationalReport(id, sendId, a.recipientEmail),
      results: ['4.4.7'] },
    { name: 'folded fields and leading blanks preserve the matched hard bounce',
      makeRaw: (id, sendId, [a]) => withLeadingBlankLines(report(id, sendId, [foldedRecipient(a.recipientEmail)])),
      results: ['5.1.1'] },
    { name: 'a legacy Original-Recipient-only block still matches',
      makeRaw: (id, sendId, [a]) => report(id, sendId, [
        [`Original-Recipient: rfc822; ${a.recipientEmail}`, 'Action: failed', 'Status: 5.1.1'],
      ]), results: ['5.1.1'] },
    { name: 'an unparseable final recipient cannot fall back to the original address',
      makeRaw: (id, sendId, [a]) => report(id, sendId, [
        forwardedRecipient(a.recipientEmail, 'rfc822; unknown', 'failed', '5.1.1'),
      ]), results: [null] },
    { name: 'an unresolved block invalidates another matching failure',
      makeRaw: (id, sendId, [a, b]) => report(id, sendId, [
        recipientBlock(a.recipientEmail, 'failed', '5.1.1'),
        forwardedRecipient(b.recipientEmail, `x400; ${b.recipientEmail}`, 'failed', '5.1.1'),
      ]), results: [null, null] },
    { name: 'a failed local copy conflicts with a successful forwarding of the same original recipient',
      makeRaw: (id, sendId, [a, b]) => report(id, sendId, [
        recipientBlock(a.recipientEmail, 'failed', '5.1.1'),
        forwardedRecipient(a.recipientEmail, `rfc822; ${b.recipientEmail}`, 'delivered', '2.0.0'),
      ]), results: [null, null] },
    { name: 'a recipient action and status in the message block invalidate attribution',
      makeRaw: (id, sendId, [a]) => withLeadingBlankLines(report(id, sendId, [
        recipientBlock(a.recipientEmail, 'failed', '5.1.1'),
      ]).replace('Original-Envelope-Id: opaque-id', 'Original-Envelope-Id: opaque-id\r\nAction: failed\r\nStatus: 5.1.1')),
      results: [null] },
    { name: 'an annotated enhanced status is canonical for writeback and followup',
      entries: [[0, 'failed', '5.1.1 (User unknown)'], [0, null, '5.1.1']], results: ['5.1.1'] },
    { name: 'standard hard and soft SMTP replies match without Action',
      entries: [[0, null, '550'], [1, null, '451']], results: ['550', '451'] },
    { name: 'a positive status cannot accompany failed Action',
      entries: [[0, 'failed', '250'], [1, 'failed', '2.0.0']], results: [null, null] },
    { name: 'permanent SMTP and enhanced status codes never emit a temporary outcome',
      entries: [[0, 'failed', '552'], [1, 'failed', '5.2.2']], results: ['552', '5.2.2'] },
    { name: 'policy-specific failures retain their followup outcome',
      entries: [[0, 'failed', '554'], [1, 'failed', '5.7.1']], results: ['554', '5.7.1'] },
  ];
  for (const { name, entries, makeRaw, results, truncated } of cases) await t.test(name, async () => {
    const targets = await scoped(async tx => [
      await seed(tx, `a-${randomUUID()}@example.invalid`),
      await seed(tx, `b-${randomUUID()}@example.invalid`),
    ]);
    for (const [index, status] of results.entries()) {
      if (status === undefined) continue;
      const target = targets[index];
      const externalId = `${randomUUID()}@example.invalid`;
      const raw = makeRaw ? makeRaw(externalId, target.send.messageId, targets) : entries
        ? report(externalId, target.send.messageId, entries.map(([i, action, code]) =>
          recipientBlock(targets[i].recipientEmail.toUpperCase(), action, code)))
        : textReport(externalId, target.send.messageId,
          `Recipient: ${targets[0].recipientEmail}\r\n550 5.1.1 User unknown\r\nAnother address: ${targets[1].recipientEmail}`);
      const source = { mailboxId: mailbox.id, accountAddress: mailbox.address, folder: 'INBOX', uidValidity: 1n, uid: ++uid, truncated };
      const result = await ingest.ingestMailbox(actor, Buffer.from(raw), source);
      const hard = status?.startsWith('5') ?? false;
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
        const inbound = await tx.followupMessage.findUniqueOrThrow({
          where: reply ? { workspaceId_replyId: { workspaceId, replyId: reply.id } }
            : { workspaceId_id: { workspaceId, id: result.messageId } },
          select: { id: true },
        });
        const bounceClass = status === '554' || status?.startsWith('5.7.') ? 'policy'
          : hard ? 'invalid_address' : 'temporary';
        assert.deepEqual(await tx.followupOutcomeEvent.findMany({
          where: { workspaceId, originKind: 'inbound_message', originId: inbound.id },
          select: { eventType: true, details: true },
        }), status ? [{ eventType: `bounce_${bounceClass}`, details: { bounceClass } }] : []);
        if (status) {
          assert.equal(reply.kind, 'BOUNCE');
          assert.equal(reply.bounceType, hard ? 'HARD' : 'SOFT');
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
        const hard = results[i]?.startsWith('5') ?? false;
        assert.deepEqual(await tx.outreachConsent.findMany({
          where: { workspaceId, contactRef: target.contactRef, channel: 'email_bounce' },
          select: { status: true },
        }), hard ? [{ status: 'OPT_OUT' }] : []);
        assert.equal((await tx.outreachSendJob.findUniqueOrThrow({ where: { id: target.job.id } })).state, hard ? 'CANCELLED' : 'PENDING');
        assert.equal((await tx.outreachDraft.findUniqueOrThrow({ where: { id: target.draft.id } })).status, hard ? 'FAILED' : 'APPROVED');
      }
    });
  });

  await t.test('an international DSN cannot corroborate an UNCONFIRMED manual reply', async () => {
    const recipientEmail = 'buyer@example.invalid';
    const send = await scoped(async tx => {
      const { pending, draft } = await seed(tx, recipientEmail);
      const send = await tx.outreachSend.create({ data: {
        id: pending.manualSendId, workspaceId, batchId: pending.id, draftId: draft.id,
        mailboxAddress: mailbox.address, messageId: `${draft.id}@example.invalid`,
        status: 'FAILED', deliveryState: 'UNCONFIRMED',
        recipientEmail: crypto.encryptField(workspaceId, recipientEmail, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL),
        subjectHash: hash, bodyHash: hash,
      } });
      const mailboxScope = `mailbox:${mailbox.id}`;
      const thread = await tx.followupThread.create({
        data: { workspaceId, mailboxScope, mailboxId: mailbox.id, claimState: 'legacy_matched' },
      });
      await tx.followupMessage.create({ data: {
        workspaceId, mailboxScope, mailboxId: mailbox.id, threadId: thread.id, direction: 'outbound',
        sendId: send.id, messageKey: randomBytes(32).toString('hex'),
      } });
      return send;
    });
    const source = () => ({ mailboxId: mailbox.id, accountAddress: mailbox.address, folder: 'INBOX', uidValidity: 1n, uid: ++uid });
    const headers = externalId => [
      `From: ${recipientEmail}`, `To: ${mailbox.address}`,
      `Message-ID: <${externalId}>`, `In-Reply-To: <${send.messageId}>`,
    ].join('\r\n');
    const international = internationalReport(`${randomUUID()}@example.invalid`, send.messageId, recipientEmail);
    const dsn = headers(`${randomUUID()}@example.invalid`) + '\r\n' + international.slice(international.indexOf('Content-Type:'));
    const result = await ingest.ingestMailbox(actor, Buffer.from(dsn), source());
    assert.equal(result.outcome, 'BOUNCE');
    assert.equal(result.hardBounce, false);
    const read = () => scoped(async tx => ({
      delivery: await tx.outreachSend.findUniqueOrThrow({
        where: { id: send.id }, select: { status: true, deliveryState: true, smtpStatusCode: true },
      }),
      corroborations: await tx.outreachBatchEvent.count({
        where: { workspaceId, batchId: send.batchId, type: 'MANUAL_REPLY_CORROBORATED_BY_INBOUND' },
      }),
    }));
    assert.deepEqual(await read(), {
      delivery: { status: 'FAILED', deliveryState: 'UNCONFIRMED', smtpStatusCode: null },
      corroborations: 0,
    });

    const humanReply = headers(`${randomUUID()}@example.invalid`) +
      '\r\nSubject: Pump quote\r\n\r\nCould you quote 10 pumps?';
    assert.equal((await ingest.ingestMailbox(actor, Buffer.from(humanReply), source())).outcome, 'REPLY');
    assert.deepEqual(await read(), {
      delivery: { status: 'SENT', deliveryState: 'ACCEPTED', smtpStatusCode: null },
      corroborations: 1,
    });
  });
});
