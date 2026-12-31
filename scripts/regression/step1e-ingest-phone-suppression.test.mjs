import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import mail from '../../apps/server/dist/outreach/outreach-email-ingest.js';
import { EngineOutreachDncChecker } from '../../apps/server/dist/outreach/outreach-dnc.checker.js';
import { OutreachT0Service } from '../../apps/server/dist/outreach/outreach-t0.service.js';
import shared from '../../packages/shared/dist/index.js';

const sharedRequire = createRequire(new URL('../../packages/shared/package.json', import.meta.url));
const { getExampleNumber, parsePhoneNumberFromString, validatePhoneNumberLength } = sharedRequire('libphonenumber-js/max');
const examples = sharedRequire('libphonenumber-js/examples.mobile.json');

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

  const manyParts = first => 'From: buyer@example.invalid\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\n' +
    first + '\r\n' + '--b\r\n\r\n'.repeat(10_005) + '--b--\r\n';
  const overLimit = [
    ['mime_parts', body => manyParts(text(body))],
    ['mime_headers', body => 'From: buyer@example.invalid\r\n' + 'X:1\r\n'.repeat(32_770) + '\r\n' + body],
  ];
  for (const [reason, message] of overLimit) {
    for (const [body, kind] of [['Please unsubscribe me.', 'UNSUBSCRIBE'], ['Hello there', 'REPLY']]) {
      it(`preserves ${kind} with bounded fallback after ${reason} overflow`, async () => {
        const raw = Buffer.from(message(body));
        for (const parsed of [await mail.parseInboundEmail(raw), mail.parseEmail(raw)]) {
          assert.equal(parsed.truncated, true);
          assert.deepEqual(parsed.truncationReasons, [reason]);
          assert.equal(parsed.textBody.trim(), body);
          assert.equal(mail.replyComplianceKind(parsed), kind);
          assert.ok(parsed.parts.length <= 1000);
          assert.ok(mail.headerValues(parsed.headers, 'x').length <= 1000);
        }
      });
    }
  }

  it('preserves a headerless first part when the multipart budget is exhausted', async () => {
    const raw = manyParts('\r\nPlease unsubscribe me.');
    const parsed = await mail.parseInboundEmail(raw);
    assert.deepEqual(parsed.truncationReasons, ['mime_parts']);
    assert.equal(mail.replyComplianceKind(parsed), 'UNSUBSCRIBE');
  });

  it('handles forwarded address limits but propagates unexpected parser errors', async t => {
    const serverRequire = createRequire(new URL('../../apps/server/package.json', import.meta.url));
    const parser = serverRequire('postal-mime');
    const parse = t.mock.method(parser.prototype, 'parse');
    const failure = code => Object.assign(new Error(code), { code });
    parse.mock.mockImplementationOnce(async () => { throw failure('EMAXFORWARDEDADDRESSES'); });
    const raw = text('Please unsubscribe me.');
    const parsed = await mail.parseInboundEmail(raw, { maxBytes: Buffer.byteLength(raw) - 1 });
    assert.deepEqual(parsed.truncationReasons, ['bytes', 'mime_forwarded_addresses']);
    assert.equal(mail.replyComplianceKind(parsed), 'UNSUBSCRIBE');
    parse.mock.mockImplementationOnce(async () => { throw failure('EINVALIDINPUT'); });
    await assert.rejects(mail.parseInboundEmail(raw), { code: 'EINVALIDINPUT' });
  });

  it('excludes attachment, quoted history, forwarded mail and epilogue from a normal reply', async () => {
    const raw = multipart([
      'Content-Disposition: attachment\r\n' + text('Please unsubscribe me.'),
      'Content-Type: message/rfc822\r\n\r\n' + text('Please unsubscribe me.'),
      text('Please send a quote.\r\n> Please unsubscribe me.'),
    ]);
    assert.equal(mail.replyComplianceKind(await mail.parseInboundEmail(raw)), 'REPLY');
  });

  it('persists truncated review for benign overflows and an inline-boundary unsubscribe exactly once through IMAP', async t => {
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
    for (const [index, [reason, message]] of overLimit.entries()) {
      const benign = Buffer.from([
        'Message-ID: <' + reason + '@example.invalid>', 'In-Reply-To: <' + send.messageId + '>', message('Hello there'),
      ].join('\r\n'));
      const pending = await ingest.ingestMailbox(actor, benign, { ...source, uid: index + 2 });
      assert.equal(pending.outcome, 'REPLY');
      assert.equal(pending.truncated, true);
      assert.deepEqual(pending.truncationReasons, [reason]);
      assert.ok(pending.recipientReviewId);
      const review = await app.withWorkspace(workspaceId, tx => tx.outreachRecipientReview.findUniqueOrThrow({
        where: { id: pending.recipientReviewId }, select: { status: true, signals: true },
      }));
      assert.equal(review.status, 'PENDING');
      assert.deepEqual(review.signals.map(signal => signal.id), ['refusal.truncated_review']);
    }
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
  // Model the engine's international digits-only lookup, independently of the SaaS key builder.
  function canonical(value) {
    const parsed = parsePhoneNumberFromString(value);
    if (parsed?.isPossible()) return parsed.number;
    if (/^\+521[1-9][0-9]{9}$/u.test(value)) return '+52' + value.slice(4);
    return value;
  }

  function upgradedResults(channels, stored = []) {
    const restricted = new Set(stored.map(canonical));
    for (const key of stored) {
      if (validatePhoneNumberLength(key) !== 'TOO_LONG') continue;
      for (let end = key.length - 1; end >= 8; end--) {
        const prefix = parsePhoneNumberFromString(key.slice(0, end));
        if (prefix?.isValid()) restricted.add(prefix.number);
      }
    }
    const results = new Map();
    for (const channel of channels) {
      const { type } = channel;
      const value = canonical(channel.value);
      const suppressed = restricted.has(value);
      results.set(type + ':' + value, { type, valueHash: createHash('sha256').update(value).digest('hex'), suppressed,
        reasons: suppressed ? ['tenant:manual'] : [], scope: suppressed ? 'workspace' : null });
    }
    return [...results.values()];
  }

  async function upgradedCheck(phone, countryCode, stored = []) {
    const requests = [];
    const engine = { async call(_actor, method, path, { body }) {
      requests.push({ method, path, channels: body?.channels });
      return { status: 200, body: { data: {
        legacyPhoneKeysChecked: true, results: upgradedResults(body.channels, stored),
      } } };
    } };
    const prisma = { withWorkspace: async (_id, read) => read({ outreachConsent: { findFirst: async () => null } }) };
    const service = new OutreachT0Service(prisma, new EngineOutreachDncChecker(engine), engine);
    const result = await service.check({ ...tenant, role: 'member' }, { ...input, countryCode, phone, whatsappUrl: phone });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].path, '/outreach/dnc/workspace/check-channels');
    return { result, channels: requests[0].channels };
  }

  it('checks clean numbers in 21 markets against canonicalizing, deduplicating channel responses', async () => {
    for (const country of 'GB DE FR NL BE AU JP IN ID MY TH VN PH ZA US CA CN BR MX ES IT'.split(' ')) {
      const phone = getExampleNumber(country, examples).number;
      const { result, channels } = await upgradedCheck(phone, country);
      assert.equal(result.blockedAll, false, country);
      assert.notEqual(result.channels.whatsapp.reasonCode, 'DNC_UNAVAILABLE', country);
      assert.deepEqual(channels, [{ type: 'phone', value: phone }, { type: 'whatsapp', value: phone }], country);
    }
  });

  it('excludes a flattened extension that would change under engine normalization', async () => {
    const { channels, result } = await upgradedCheck('+440207946;ext=0000', 'GB');
    assert.equal(result.blockedAll, false);
    assert.deepEqual(channels.map(channel => channel.value), ['+440207946', '+440207946']);
    const legacyMobile = await upgradedCheck('+5215512345678', 'MX');
    assert.equal(legacyMobile.result.blockedAll, false);
    assert.deepEqual(legacyMobile.channels.map(channel => channel.value), ['+525512345678', '+525512345678']);
  });

  it('checks only the main and stable extension keys while honoring historical stored rows', async () => {
    for (const [phone, country, line, keys] of [
      [raw, 'GB', main, ['+440207946000012', '+44207946000012', '+4402079460000']],
      ['+49 (0)30 123456;ext=12', 'DE', '+4930123456', ['+4903012345612', '+493012345612']],
    ]) {
      for (const stored of [null, ...keys]) {
        const { result, channels } = await upgradedCheck(phone, country, stored ? [stored] : []);
        assert.equal(result.blockedAll, false, stored);
        assert.deepEqual(channels, [line, line + '12'].flatMap(value =>
          [{ type: 'phone', value }, { type: 'whatsapp', value }]));
        if (stored) assert.equal(result.channels.whatsapp.reasonCode, 'WHATSAPP_SUPPRESSED', stored);
        assert.equal(result.channelSuppressions.phone.suppressed, Boolean(stored), stored);
        assert.equal(result.channelSuppressions.whatsapp.suppressed, Boolean(stored), stored);
      }
    }
  });

  it('uses verified historical decisions without listing suppressions as a member', async () => {
    for (const outcome of ['clear', 'legacy', 'incomplete', 'unavailable', 'invalid-marker']) {
      const calls = [];
      const engine = {
        async call(actor, method, path, { body }) {
          assert.equal(actor.role, 'member');
          calls.push([method, path]);
          if (method !== 'POST') return { status: 403 };
          if (outcome === 'unavailable') return { status: 503 };
          const results = upgradedResults(body.channels, outcome === 'legacy' ? ['+440207946000012'] : []);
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
