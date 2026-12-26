// Real employee approvals, RLS, commercial terms, file envelope and content
// checks. The fixture owns a private, socket-only PG18 database and cleans it up.
import assert from 'node:assert/strict';
import { createHash, randomUUID as id } from 'node:crypto';
import { before, test } from 'node:test';
import { api, createResourceFixture, makeQuoteFile as makeFile, quoteTarget } from './employee-resource-fixture.mjs';

const { readEmployeeQuote, readEmployeeQuoteAttachment } = api('./dist/tenant/employee-quote-read.js');
const { resourceAccess } = api('./dist/tenant/employee-resource-access.js');
const { MAX_CHAT_ATTACHMENT_BYTES } = api('./dist/channels/chat/chat-attachment-policy.js');
const fx = createResourceFixture();
const hash = input => createHash('sha256').update(input).digest('hex');
const crypto = fx.quoteCrypto;
const purpose = 'purchase_quote_attachment';
const approved = Buffer.from('Approved offer: 12.50 USD per unit.');
let app, tenantWriter;
before(async () => { ({ app, tenantWriter } = await fx.prepare()); });

async function setup() {
  const f = await fx.workplace(), refs = await fx.resources(f, { withBuyer: true });
  const actor = (await fx.request(f, await f.login(f.li), '/api/auth/session')).tenant;
  return { ...refs, f, actor };
}

const addQuote = (s, options) => fx.addQuote(s.f, s, options);

async function authorize(s, quote, attachment) {
  const action = attachment ? 'attachment.read' : 'quote.read';
  const authority = await fx.authority(s.f, s.projectAuthorityId, action, quoteTarget(quote, attachment));
  const grantId = await fx.grant(s.f, authority);
  return { action, grantId };
}

async function rejectSource(s, quote, attachment, patch = {}) {
  const action = attachment ? 'attachment.read' : 'quote.read';
  const source = await fx.authority(s.f, s.projectAuthorityId, action, { ...quoteTarget(quote, attachment), ...patch });
  await fx.assertQuoteDenied(s.f, source);
}

async function resolve(tx, s, ref) {
  const current = await resourceAccess(tx, s.actor, ref.action, ref.grantId);
  return { ...current.grants[0], membershipId: current.membershipId };
}
const snapshot = (s, ref) => app.withWorkspace(s.f.ws, tx => resolve(tx, s, ref));
const summary = (s, ref) => app.withWorkspace(s.f.ws, async tx => readEmployeeQuote(tx, s.f.ws, await resolve(tx, s, ref)));
const download = (s, ref, service = crypto) => app.withWorkspace(s.f.ws,
  async tx => readEmployeeQuoteAttachment(tx, s.f.ws, await resolve(tx, s, ref), service));
const noDecryption = { decryptSecret() { assert.fail('decrypted without file authorization'); } };
const missing = error => error.getStatus?.() === 404 && error.getResponse().error.code === 'NOT_FOUND';

test('one effective quote returns just its approved numeric fields, preserving precision and a missing total', async () => {
  const s = await setup();
  for (const status of ['confirmed', 'approved']) {
    const quote = await addQuote(s, { status, fields: { priceTerms: { unitPrice: '1012345678901234567890.000001' } } });
    const ref = await authorize(s, quote);
    assert.deepEqual(await summary(s, ref), {
      quoteVersionId: quote.quoteVersionId, revision: 1, status, currency: 'USD',
      unitPrice: '1012345678901234567890.000001', totalPrice: null, validUntil: quote.validUntil,
    });
    assert.equal(await download(s, ref, noDecryption), null);
  }
});

test('one buyer, two projects and two quotes on one project cannot exchange versions or attachments', async () => {
  const s = await setup();
  const otherProject = await app.withWorkspace(s.f.ws, tx => tx.purchaseProject.create({ data: {
    workspaceId: s.f.ws, sellerCompanyId: s.sellerCompanyId, buyerId: s.buyerId, ownerMembershipId: s.f.wang.membershipId,
    title: 'Synthetic project', state: 'review',
  } }));
  const a = await addQuote(s), b = await addQuote(s), c = await addQuote(s, { projectId: otherProject.id });
  const ref = await authorize(s, a), fileRef = await authorize(s, a, a.attachments[0]);
  assert.equal((await summary(s, ref)).totalPrice, '25.00');
  assert.deepEqual((await download(s, fileRef)).bytes, approved);
  await rejectSource(s, c);
  await rejectSource(s, c, c.attachments[0]);
  const file = await snapshot(s, fileRef);
  const checkFile = patch => app.withWorkspace(s.f.ws,
    tx => readEmployeeQuoteAttachment(tx, s.f.ws, { ...file, ...patch }, noDecryption));
  // All files have exactly the same name, bytes and hash. Only the approved relation counts.
  for (const other of [b, c]) {
    assert.equal(other.attachments[0].sha256, file.contentHash);
    await rejectSource(s, a, other.attachments[0]);
    assert.equal(await checkFile({ attachmentId: other.attachments[0].id }), null);
    assert.equal(await checkFile(quoteTarget(other, other.attachments[0])), null);
  }
  assert.equal(await checkFile({ resourceId: otherProject.id }), null);
  const approval = await snapshot(s, ref);
  for (const patch of [quoteTarget(b), quoteTarget(c), { resourceId: otherProject.id }, { membershipId: s.f.wang.membershipId },
    { ownerMembershipId: s.f.li.membershipId }, { revision: hash('old') }, { expiresAt: new Date(0) }]) {
    assert.equal(await app.withWorkspace(s.f.ws, tx => readEmployeeQuote(tx, s.f.ws, { ...approval, ...patch })), null);
  }
  assert.equal(await app.withWorkspace(id(), tx => readEmployeeQuote(tx, s.f.ws, approval)), null);
  assert.deepEqual((await download(s, fileRef)).bytes, approved);
});

test('only the independently granted file is decrypted, with no original name or sibling metadata', async () => {
  const s = await setup();
  const quote = await addQuote(s, { files: [makeFile('Another offer'), makeFile()] });
  const ref = await authorize(s, quote, quote.attachments[1]);
  const decrypts = [];
  const file = await download(s, ref, { decryptSecret(ws, ciphertext, use) {
    decrypts.push([ws, ciphertext === quote.attachments[1].contentCiphertext, use]);
    return crypto.decryptSecret(ws, ciphertext, use);
  } });
  assert.deepEqual(decrypts, [[s.f.ws, true, purpose]]);
  assert.deepEqual(file, { bytes: approved, mimeType: 'text/plain' });
  assert.equal(await summary(s, ref), null);
  const wrongHash = { contentHash: hash('different') };
  await rejectSource(s, quote, quote.attachments[0], wrongHash);
  const before = await snapshot(s, ref);
  for (const patch of [wrongHash, quoteTarget(quote, quote.attachments[0])]) {
    assert.equal(await app.withWorkspace(s.f.ws,
      tx => readEmployeeQuoteAttachment(tx, s.f.ws, { ...before, ...patch }, noDecryption)), null);
  }
});

test('incomplete, unapproved, expired, revoked, superseded or inconsistent versions stay closed before decryption', async () => {
  const s = await setup();
  for (const options of [
    { status: 'draft' }, { status: 'pending_approval' }, { status: 'superseded' }, { status: 'revoked' },
    { validUntil: new Date(Date.now() - 60000) }, { override: { confirmedAt: null } },
    { status: 'approved', override: { approvedByMembershipId: s.f.li.membershipId } },
    { override: { revokedAt: new Date() } }, { override: { supersededById: id() } },
    { override: { termsDigest: hash('altered') } }, { fields: { pendingFields: ['quantity'] } },
    { fields: { priceTerms: { unitPrice: '0' } } }, { fields: { priceTerms: { unitPrice: '1', floor: 3 } } },
    { fields: { paymentTerms: 'Internal cost only' } }, { fields: { quantityTerms: { min: '4', max: '3', unit: 'kg' } } },
  ]) {
    const quote = await addQuote(s, options);
    assert.equal(await summary(s, await authorize(s, quote)), null);
    assert.equal(await download(s, await authorize(s, quote, quote.attachments[0]), noDecryption), null);
  }
});

test('a newer effective revision, an unlinked source or a corrected buyer invalidates a prior grant', async () => {
  for (const event of ['revision', 'unlink', 'buyer']) {
    const s = await setup(), q = await addQuote(s), ref = await authorize(s, q);
    assert.equal((await summary(s, ref)).quoteVersionId, q.quoteVersionId);
    const before = await snapshot(s, ref);
    if (event === 'revision') {
      await addQuote(s, { quoteId: q.quoteId, revision: 2 });
    } else {
      await app.withWorkspace(s.f.ws, async tx => {
        if (event === 'unlink') {
          await tx.purchaseLink.updateMany({ where: { projectId: s.projectId, sourceId: q.sourceId }, data: { active: false } });
        } else {
          const buyer = await tx.purchaseBuyer.create({ data: {
            workspaceId: s.f.ws, sellerCompanyId: s.sellerCompanyId, name: 'Synthetic buyer',
          } });
          await tx.purchaseProject.update({ where: { id: s.projectId }, data: { buyerId: buyer.id } });
        }
      });
    }
    assert.equal(await app.withWorkspace(s.f.ws, tx => readEmployeeQuote(tx, s.f.ws, before)), null);
    if (event === 'buyer') await assert.rejects(snapshot(s, ref), missing);
    else assert.equal(await summary(s, ref), null);
  }
});

test('bad manifest, restricted name or aggregate oversize is rejected without touching the ciphertext', async () => {
  const s = await setup();
  for (const options of [
    { override: { attachmentManifestDigest: hash('invalid') } },
    { files: [makeFile(approved, { filename: 'Internal-Cost.txt' })] },
    { files: [makeFile(approved, { mime: 'application/zip' })] },
    { files: Array.from({ length: 3 }, () => makeFile(approved, { size: 8 * 1024 * 1024 })) },
  ]) {
    const q = await addQuote(s, options);
    assert.equal(await download(s, await authorize(s, q, q.attachments[0]), noDecryption), null);
  }
});

test('decrypted file must match the hash, byte count, canonical encoding, MIME and internal-content restrictions', async () => {
  const s = await setup();
  for (const file of [
    makeFile('内部成本 100'), makeFile('Internal cost sheet'), makeFile(approved, { hash: hash('other bytes') }),
    makeFile(approved, { size: approved.length + 1 }), makeFile(approved, { base64: '####' }),
    makeFile(approved, { mime: 'application/pdf', filename: 'synthetic.pdf' }),
  ]) {
    const q = await addQuote(s, { files: [file] });
    assert.equal(await download(s, await authorize(s, q, q.attachments[0])), null);
  }
  const q = await addQuote(s, { files: [makeFile(approved, { encryptedFor: id() })] });
  await assert.rejects(download(s, await authorize(s, q, q.attachments[0])), error => {
    assert.equal(error.getStatus(), 503);
    assert.deepEqual(error.getResponse(), { error: { code: 'EMPLOYEE_RESOURCE_UNAVAILABLE' } });
    return true;
  });
});

test('previously fetched approvals do not survive revoke, project reassignment, mode pause or loss of the parent share', async () => {
  for (const event of ['revoke', 'reassign', 'pause', 'share']) {
    const s = await setup(), q = await addQuote(s), ref = await authorize(s, q, q.attachments[0]);
    const before = await snapshot(s, ref);
    assert.ok(await download(s, ref));
    if (event === 'revoke') await fx.revoke(s.f, ref.grantId);
    if (event === 'share') await fx.sharing.revoke(s.f, s.projectGrantId);
    if (event === 'pause') await app.withWorkspace(s.f.ws, tx =>
      tx.purchaseMode.update({ where: { workspaceId: s.f.ws }, data: { mode: 'paused' } }));
    if (event === 'reassign') await app.withWorkspace(s.f.ws, tx =>
      tx.purchaseProject.update({ where: { id: s.projectId }, data: { ownerMembershipId: s.f.zhou.membershipId } }));
    assert.equal(await app.withWorkspace(s.f.ws,
      tx => readEmployeeQuoteAttachment(tx, s.f.ws, before, noDecryption)), null);
    await assert.rejects(snapshot(s, ref), missing);
  }
});

test('a concurrent revocation committed between manifest and file reads prevents ciphertext delivery', async () => {
  const s = await setup(), q = await addQuote(s), ref = await authorize(s, q, q.attachments[0]);
  let revoked = false;
  const result = await app.withWorkspace(s.f.ws, async tx => {
    const before = await resolve(tx, s, ref);
    const observed = {
      $queryRaw: async (...args) => {
        const rows = await tx.$queryRaw(...args);
        if (revoked) assert.equal(rows.length, 0);
        return rows;
      },
      purchaseQuoteAttachment: {
        findMany: async query => {
          const rows = await tx.purchaseQuoteAttachment.findMany(query);
          assert.equal(rows.length, 1);
          assert.equal(Object.hasOwn(rows[0], 'contentCiphertext'), false);
          await fx.scoped(s.f.ws, async () => {
            const update = await tenantWriter.query(
              "UPDATE purchase_quote_version SET status='revoked',revoked_at=clock_timestamp(),revoked_by_membership_id=$1 WHERE workspace_id=$2 AND id=$3",
              [s.f.chen.membershipId, s.f.ws, q.quoteVersionId]);
            assert.equal(update.rowCount, 1);
          }, tenantWriter);
          revoked = true;
          return rows;
        },
      },
    };
    return readEmployeeQuoteAttachment(observed, s.f.ws, before, noDecryption);
  });
  assert.equal(revoked, true);
  assert.equal(result, null);
});

test('the inclusive 10 MiB limit round-trips a specifically approved original with its exact hash', async () => {
  const bytes = Buffer.alloc(MAX_CHAT_ATTACHMENT_BYTES, 0x20);
  bytes.write('%PDF-1.7\n');
  bytes.write('\n%%EOF\n', bytes.length - 7);
  const s = await setup();
  const q = await addQuote(s, { files: [makeFile(bytes, { mime: 'application/pdf', filename: 'approved.pdf' })] });
  const file = await download(s, await authorize(s, q, q.attachments[0]));
  assert.equal(file.mimeType, 'application/pdf');
  assert.equal(file.bytes.length, MAX_CHAT_ATTACHMENT_BYTES);
  assert.equal(hash(file.bytes), hash(bytes));
});

test('the existing file envelope accepts canonical Base64 with each padding length and rejects noncanonical forms', () => {
  const workspaceId = id();
  for (const size of [1, 4, 7]) {
    const payload = Buffer.alloc(size, 65).toString('base64');
    const { ciphertext } = crypto.encryptSecret(workspaceId, payload, purpose);
    assert.equal(crypto.decryptSecret(workspaceId, ciphertext, purpose), payload);
    const parts = ciphertext.split(':');
    assert.equal(parts.length, 6);
    for (const position of [3, 4, 5]) {
      const original = parts[position];
      const malformed = [' ' + original, original + '\n', original + '=', '#' + original];
      if (original.endsWith('=')) malformed.push(original.slice(0, -1));
      for (const replacement of malformed) {
        const variant = [...parts];
        variant[position] = replacement;
        assert.throws(() => crypto.decryptSecret(workspaceId, variant.join(':'), purpose),
          error => error.code === 'PII_DECRYPT_FAILED');
      }
    }
  }
});
