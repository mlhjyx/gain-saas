import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import mail from '../../apps/server/dist/outreach/outreach-email-ingest.js';
import { EngineOutreachDncChecker } from '../../apps/server/dist/outreach/outreach-dnc.checker.js';
import { OutreachT0Service } from '../../apps/server/dist/outreach/outreach-t0.service.js';
import shared from '../../packages/shared/dist/index.js';

const multipart = (parts, type = 'mixed', boundary = 'partZ') => [
  'From: buyer@example.invalid',
  'List-Unsubscribe: <mailto:leave@example.invalid>',
  `Content-Type: multipart/${type}; boundary="${boundary}"`, '',
  ...parts.flatMap(part => ['--' + boundary, part]),
  '--' + boundary + '--', 'Please unsubscribe me (epilogue).',
].join('\r\n');
const text = (body, cte = '8bit') => [
  'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: ' + cte, '', body,
].join('\r\n');

describe('BUG-01 — MIME boundaries and reply evidence', () => {
  for (const body of [
    'Reference A. Please unsubscribe me.',
    'Reference --partZ. Please unsubscribe me.',
    'Please unsubscribe me. Reference --partZ.',
    '--partZ-extra\r\nPlease unsubscribe me.',
  ]) {
    it(body, async () => {
      const raw = multipart([text(body)]);
      const sync = mail.parseEmail(raw);
      assert.equal(mail.replyComplianceKind(sync), 'UNSUBSCRIBE');
      assert.equal(sync.textBody.trim(), body.replaceAll('\r\n', '\n'));
      const parsed = await mail.parseInboundEmail(Buffer.from(raw));
      assert.equal(parsed.textBody.trim(), sync.textBody.trim());
      assert.equal(mail.replyComplianceKind(parsed), 'UNSUBSCRIBE');
      assert.deepEqual(mail.headerValues(parsed.headers, 'list-unsubscribe'), ['<mailto:leave@example.invalid>']);
    });
  }

  it('decodes nested base64 and quoted-printable without losing inline tokens or multi-byte text', async () => {
    const body = '您好 --partZ. Please unsubscribe me.';
    for (const part of [text(Buffer.from(body).toString('base64'), 'base64'),
      text('=E6=82=A8=E5=A5=BD --partZ. Please unsub=\r\nscribe me.', 'quoted-printable')]) {
      const raw = multipart([multipart([part], 'alternative', 'partZ-child')]);
      const email = await mail.parseInboundEmail(raw);
      assert.equal(email.textBody.trim(), body);
      assert.equal(mail.replyComplianceKind(email), 'UNSUBSCRIBE');
      const limited = await mail.parseInboundEmail(raw, { maxMimeDepth: 1 });
      assert.deepEqual(limited.truncationReasons, ['mime_depth']);
      assert.equal(limited.textBody, '');
      assert.equal(limited.truncated, true);
    }
  });

  it('keeps visible siblings on depth overflow and marks a byte cut for review', async () => {
    const raw = multipart([text('Please unsubscribe me.'), multipart([text('hidden')], 'mixed', 'inner')]);
    const email = await mail.parseInboundEmail(raw, { maxMimeDepth: 1 });
    assert.equal(mail.replyComplianceKind(email), 'UNSUBSCRIBE');
    assert.deepEqual(email.truncationReasons, ['mime_depth']);
    assert.deepEqual((await mail.parseInboundEmail(raw, { maxBytes: 120 })).truncationReasons, ['bytes']);
  });

  it('excludes attachment, quoted history, forwarded mail and epilogue from a normal reply', async () => {
    const raw = multipart([
      'Content-Disposition: attachment\r\n' + text('Please unsubscribe me.'),
      'Content-Type: message/rfc822\r\n\r\n' + text('Please unsubscribe me.'),
      text('Please send a quote.\r\n> Please unsubscribe me.'),
    ]);
    assert.equal(mail.replyComplianceKind(await mail.parseInboundEmail(raw)), 'REPLY');
  });

  it('persists an inline-boundary unsubscribe exactly once through IMAP', async t => {
    const { api, createEmployeeFixture } = await import('./employee-postgres-fixture.mjs');
    const { OutreachIngestService } = api('./dist/outreach/outreach-ingest.service.js');
    const { OutreachReplyService } = api('./dist/outreach/outreach-reply.service.js');
    const { OUTREACH_PII_PURPOSE } = api('./dist/outreach/outreach-pii.constants.js');
    const { FollowupMailLinksService } = api('./dist/followup/mail-links.service.js');
    const { FollowupServicePrincipals } = api('./dist/followup/service-principals.service.js');
    const { PiiCryptoService } = api('./dist/shared/pii-crypto.service.js');
    const { AuditService } = api('./dist/shared/audit.service.js');
    const fixture = createEmployeeFixture({ autoCleanup: false });
    t.after(fixture.close);
    const { app } = await fixture.prepareDatabase();
    const workspaceId = randomUUID(), contactRef = randomUUID();
    const recipient = 'buyer@example.invalid';
    const crypto = new PiiCryptoService({ PII_ENCRYPTION_KEY: randomBytes(32).toString('hex') });
    await fixture.scoped(workspaceId, () => fixture.query(
      "INSERT INTO workspace(id, name, updated_at) VALUES ($1, 'Unsubscribe fixture', now())", [workspaceId],
    ));
    const { mailbox, send } = await app.withWorkspace(workspaceId, async tx => {
      const domain = await tx.outreachDomain.create({ data: { workspaceId, domain: 'example.invalid' } });
      const mailbox = await tx.outreachMailbox.create({ data: {
        workspaceId, domainId: domain.id, address: 'sender@example.invalid', displayName: 'Test',
      } });
      const batch = await tx.outreachBatch.create({ data: {
        workspaceId, createdBy: randomUUID(), name: 'Origin', status: 'COMPLETED',
      } });
      const draft = await tx.outreachDraft.create({ data: {
        workspaceId, batchId: batch.id, contactRef, recipientEmail: recipient,
        subject: 'Proposal', body: 'Details', status: 'SENT',
      } });
      const send = await tx.outreachSend.create({ data: {
        workspaceId, batchId: batch.id, draftId: draft.id, mailboxAddress: mailbox.address,
        messageId: draft.id + '@example.invalid', status: 'SENT', deliveryState: 'ACCEPTED',
        recipientEmail: crypto.encryptField(workspaceId, recipient, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL),
        subjectHash: 'a'.repeat(64), bodyHash: 'b'.repeat(64),
      } });
      return { mailbox, send };
    });
    const audit = new AuditService(app);
    const actor = await new FollowupServicePrincipals(app).resolve(workspaceId, 'imap_ingest');
    const ingest = new OutreachIngestService(app, new OutreachReplyService(app, audit, crypto), audit,
      undefined, crypto, new FollowupMailLinksService(crypto));
    const raw = Buffer.from([
      'Message-ID: <stop@example.invalid>', 'In-Reply-To: <' + send.messageId + '>',
      multipart([text('Reference --partZ. Please unsubscribe me.')]),
    ].join('\r\n'));
    const source = { mailboxId: mailbox.id, accountAddress: mailbox.address, folder: 'INBOX', uidValidity: 1n, uid: 1 };
    const result = await ingest.ingestMailbox(actor, raw, source);
    assert.equal(result.outcome, 'UNSUBSCRIBE');
    assert.equal((await ingest.ingestMailbox(actor, raw, source)).outcome, 'DUPLICATE');
    await app.withWorkspace(workspaceId, async tx => {
      assert.deepEqual(await tx.outreachConsent.findMany({
        where: { workspaceId, contactRef, channel: 'email' }, select: { status: true },
      }), [{ status: 'OPT_OUT' }]);
      assert.equal(await tx.outreachLocalSuppressionFact.count({
        where: { workspaceId, sourceEventId: result.replyId, signalType: 'unsubscribe' },
      }), 1);
    });
  });

  it('preserves DSN and ARF recipient and original-message attribution', async () => {
    for (const [type, fields] of [
      ['delivery-status', 'Reporting-MTA: dns; example.invalid\r\n\r\nFinal-Recipient: rfc822; buyer@example.invalid\r\nAction: failed\r\nStatus: 5.1.1'],
      ['feedback-report', 'Feedback-Type: abuse\r\nOriginal-Rcpt-To: buyer@example.invalid'],
    ]) {
      const raw = multipart([
        `Content-Type: message/${type}\r\n\r\n${fields}`,
        'Content-Type: message/rfc822\r\n\r\nMessage-Id: <original@example.invalid>\r\n\r\nBody',
      ], 'report; report-type=' + type);
      const parse = type === 'delivery-status' ? mail.parseDsn : mail.parseArf;
      const report = parse(await mail.parseInboundEmail(raw));
      assert.deepEqual(report, parse(mail.parseEmail(raw)));
      assert.equal(report.recipient, 'buyer@example.invalid');
      assert.equal(report.messageId, 'original@example.invalid');
    }
  });
});

describe('BUG-08 — main number, extension and historical workspace keys', () => {
  const raw = '+44 (0)20 7946 0000;ext=12';
  const main = '+442079460000';
  const tenant = { workspaceId: 'workspace-a', role: 'admin' };
  const input = { leadId: '0bf7c584-ad5e-479c-913d-8e143c06ed66', countryCode: 'BR' };

  it('keeps extensions separate from dialing, DNC and wa.me', () => {
    for (const number of [raw, 'tel:' + raw, '+44 (0)20 7946 0000 ext. 12', '0044 20 7946 0000 x12', main]) {
      assert.equal(shared.normalizePhoneDigits(number), main.slice(1));
      assert.equal(shared.canonicalizeSuppressionChannel('phone', number), main);
      assert.equal(shared.canonicalizeSuppressionChannel('whatsapp', number), main);
      assert.equal(shared.whatsappRestrictionKey(number), main);
      assert.equal(shared.parsePhoneWithExtension(number).extension, number === main ? null : '12');
      assert.equal(new URL(shared.buildWhatsappHref(number, 'Hello')).pathname, '/' + main.slice(1));
    }
    assert.equal(shared.normalizePhoneDigits('https://wa.me/442079460000?text=123'), main.slice(1));
    assert.equal(shared.normalizePhoneDigits('+39 (0)6 6982'), '39066982');
    assert.equal(shared.normalizePhoneDigits('https://api.whatsapp.com/send?phone=%2B442079460000&text=123'), main.slice(1));
    assert.equal(shared.whatsappContactKey('+44 (0)20 7946 0000'), null);
    for (const ambiguous of ['https://wa.me/message/123456789', 'https://wa.me/442079460000/777',
      'https://api.whatsapp.com/send?phone=442079460000&phone=442079460001']) {
      assert.equal(shared.normalizePhoneDigits(ambiguous), null);
      assert.equal(shared.buildWhatsappHref(ambiguous, 'Hello'), null);
    }
  });

  it('returns exact old digit keys only for compatibility lookups', () => {
    const keys = shared.phoneSuppressionLookupCandidates(raw);
    assert.equal(keys[0], main);
    for (const old of ['+440207946000012', '+44207946000012']) assert.ok(keys.includes(old));
  });

  // Exercise the real checker, including its canonicalization and hashed response validation.
  function fixture(rows, listStatus = 200, currentRows = rows) {
    const checked = new Set();
    const engine = {
      async call(context, method, path, options) {
        assert.equal(context.workspaceId, tenant.workspaceId);
        if (method === 'GET') {
          assert.equal(path, '/outreach/dnc/workspace/suppressions');
          return { status: listStatus, body: { data: {
            suppressions: rows.filter(row => row.type === options.query.type),
          } } };
        }
        assert.equal(path, '/outreach/dnc/workspace/check-channels');
        return { status: 200, body: { data: { results: options.body.channels.map(({ type, value }) => {
          checked.add(type + ':' + value);
          const suppressed = currentRows.some(row => row.active && row.type === type && row.value === value);
          return { type, valueHash: createHash('sha256').update(value).digest('hex'), suppressed,
            reasons: suppressed ? ['tenant:manual'] : [], scope: suppressed ? 'workspace' : null };
        }) } } };
      },
    };
    const prisma = { withWorkspace: async (_id, read) => read({ outreachConsent: { findFirst: async () => null } }) };
    const service = new OutreachT0Service(prisma, new EngineOutreachDncChecker(engine), engine);
    return { checked, check: phone => service.check(tenant, { ...input, phone }) };
  }

  const row = (value, type = 'phone') => ({ type, value, active: true, revokedAt: null, reason: 'manual' });
  it('uses verified historical decisions without listing suppressions as a member', async () => {
    for (const outcome of ['clear', 'legacy', 'incomplete', 'unavailable', 'invalid-marker']) {
      const calls = [];
      const engine = {
        async call(actor, method, path, { body }) {
          assert.equal(actor.role, 'member');
          calls.push([method, path]);
          if (method !== 'POST') return { status: 403 };
          if (outcome === 'unavailable') return { status: 503 };
          const results = body.channels.map(({ type, value }) => {
            const suppressed = outcome === 'legacy' && type === 'phone' && value === main;
            return { type, valueHash: createHash('sha256').update(value).digest('hex'), suppressed,
              reasons: suppressed ? ['tenant:manual'] : [], scope: suppressed ? 'workspace' : null };
          });
          assert.ok(body.channels.some(c => c.type === 'phone' && c.value === '+440207946000012'));
          assert.ok(body.channels.some(c => c.type === 'whatsapp' && c.value === main));
          if (outcome === 'incomplete') results.pop();
          return { status: 200, body: { data: {
            legacyPhoneKeysChecked: outcome === 'invalid-marker' ? 'true' : true, results,
          } } };
        },
      };
      const prisma = { withWorkspace: async (_id, read) => read({ outreachConsent: { findFirst: async () => null } }) };
      const service = new OutreachT0Service(prisma, new EngineOutreachDncChecker(engine), engine);
      const result = await service.check({ ...tenant, role: 'member' }, { ...input, phone: raw });
      assert.equal(result.channels.whatsapp.allowed, outcome === 'clear', outcome);
      if (outcome === 'legacy') assert.equal(result.channels.whatsapp.reasonCode, 'WHATSAPP_SUPPRESSED');
      if (outcome === 'incomplete' || outcome === 'unavailable') assert.equal(result.blockCode, 'DNC_UNAVAILABLE');
      if (outcome === 'invalid-marker') assert.equal(result.channels.whatsapp.reasonCode, 'DNC_UNAVAILABLE');
      else assert.deepEqual(calls, [['POST', '/outreach/dnc/workspace/check-channels']]);
    }
  });

  it('blocks the main line and other extensions for old phone or WhatsApp suppressions', async () => {
    for (const old of ['+440207946000012', '+44207946000012', '+440207946000073']) {
      for (const number of [main, raw, main + ' x42']) {
        const { checked, check } = fixture([row(old)]);
        const result = await check(number);
        assert.equal(result.channels.whatsapp.reasonCode, 'WHATSAPP_SUPPRESSED');
        assert.equal(result.channelSuppressions.phone.suppressed, true);
        assert.equal(result.channelSuppressions.whatsapp.suppressed, true);
        assert.ok(checked.has('phone:' + main));
        assert.ok(checked.has('phone:' + old));
      }
    }
    assert.equal((await fixture([row('+440207946000012', 'whatsapp')]).check(main)).channels.whatsapp.allowed, false);
  });

  it('canonicalizes new suppression values and leaves unrelated numbers available', async () => {
    const stored = row(shared.canonicalizeSuppressionChannel('phone', raw));
    assert.equal(stored.value, main);
    const { check } = fixture([stored]);
    for (const number of [main, main + ' x73']) assert.equal((await check(number)).channels.whatsapp.allowed, false);
    assert.equal((await check('+442079460001')).channels.whatsapp.allowed, true);
  });

  it('does not release a phone on unavailable or incomplete historical evidence', async () => {
    for (const { check } of [fixture([], 403), fixture(Array(500).fill(row('+442079460001'))),
      fixture([row('+440207946000012')], 200, []), fixture([row('invalid')])]) {
      const result = await check(main);
      assert.equal(result.channels.whatsapp.allowed, false);
      assert.equal(result.channels.whatsapp.reasonCode, 'DNC_UNAVAILABLE');
      assert.equal(result.blockedAll, false);
      assert.ok(!result.recommendedSequence.includes('whatsapp'));
    }
  });
});
