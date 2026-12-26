// E04-B4: controller, tenant guard and effective approvals on the private
// PostgreSQL 18 fixture. Original file/quote content is checked at consumption.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID as id } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { migration, oldDate } from './employee-postgres-fixture.mjs';
import {
  api, command, createResourceFixture, makeQuoteFile, quoteTarget, resourceMigration, resourceRoot,
} from './employee-resource-fixture.mjs';

const { loadConfig } = api('./dist/config/configuration.js');
const { employeeResourceSchemaReady } = api('./dist/shared/employee-resource-schema.js');
const { employeeSharingSchemaReady } = api('./dist/shared/employee-sharing-schema.js');
const { resourceAccess } = api('./dist/tenant/employee-resource-access.js');
const fx = createResourceFixture();
const { sharing, workplace, request, resources, run, attempt, authority, retire, catalog, approval,
  approve, grant, revoke, visible, query, scoped, department, move, withConfig } = fx;
const tables = ['employee_resource_authority', 'employee_resource_grant', 'employee_resource_decision'];
const profiles = { 'quote.read': 'quote.summary', 'attachment.read': 'attachment.file',
  'document.read': 'document.summary', 'document.download': 'document.file', 'document.ai': 'document.ai',
  'project.export': 'project.summary', 'run.result': 'run.summary' };
const empty = { authorities: [], grants: [] };
const versionPattern = /^[a-f0-9]{64}$/u;
const deny = (status, code) => error => {
  assert.equal(error.getStatus?.(), status, error.message);
  assert.equal(error.getResponse().error.code, code);
  return true;
};
const invalid = deny(400, 'VALIDATION_ERROR');
const expired = deny(401, 'AUTH_REQUIRED');
const closed = deny(403, 'COMPANY_ACCESS_PENDING');
const forbidden = deny(403, 'EMPLOYEE_RESOURCE_DENIED');
const missing = deny(404, 'NOT_FOUND');
const changed = deny(409, 'RESOURCE_CHANGED');
const conflict = deny(409, 'REQUEST_CONFLICT');
const unavailable = deny(503, 'EMPLOYEE_RESOURCE_UNAVAILABLE');
const noPrivilege = error => error.code === '42501';
const badAuthority = /EMPLOYEE_RESOURCE_AUTHORITY_INVALID/;
const immutable = /EMPLOYEE_RESOURCE_HISTORY_IMMUTABLE/;
const hash = () => randomBytes(32).toString('hex');
const document = r => ({ documentId: id(), companyId: r.sellerCompanyId, contentHash: hash(), parseRevision: 1 });
const quoteProject = (f, options) => resources(f, { ...options, withBuyer: true });
async function attachment(f, r) {
  const quote = await fx.addQuote(f, r);
  return quoteTarget(quote, quote.attachments[0]);
}
const ids = async (f, person = f.li) => (await visible(f, person)).map(row => row.grant_id).sort();
const counts = f => scoped(f.ws, async () => {
  const totals = [];
  for (const name of tables) totals.push((await query('SELECT count(*)::int AS n FROM ' + name))[0].n);
  return totals;
});
let app, owner, admin, tenantWriter, existing, prior;

async function scenario() {
  const f = await workplace(), r = await resources(f);
  const source = await authority(f, r.projectAuthorityId, 'project.export');
  return { f, r, source, input: await approval(f, source) };
}

async function actor(f, person = f.li) {
  return (await request(f, await f.login(person), '/api/auth/session')).tenant;
}
const access = (who, action, grantId) => app.withWorkspace(who.workspaceId,
  tx => resourceAccess(tx, who, action, grantId), { requireTopLevel: true });

before(async () => {
  ({ app, owner, admin, tenantWriter } = await fx.prepare({ migrate: false }));
  existing = await workplace();
  prior = await resources(existing);
});

test('R2 defaults closed and an older deployment can still read the existing B3 decision', async () => {
  const defaults = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'unused', SESSION_SECRET: id(),
    ENGINE_JWT_PRIVATE_KEY: id(), ENGINE_JWT_KEY_ID: id(), ENGINE_JWT_ISSUER: 'fixture' });
  assert.equal(defaults.EMPLOYEE_RESOURCE_ENABLED, false);
  assert.deepEqual(defaults.EMPLOYEE_RESOURCE_WORKSPACES, []);
  assert.equal(await employeeResourceSchemaReady(app), false);
  assert.equal(await employeeSharingSchemaReady(app), true);
  await admin.verify();
  await assert.rejects(catalog(existing), unavailable);
  await assert.rejects(catalog(withConfig(existing, defaults)), closed);
  assert.deepEqual((await sharing.visible(existing)).map(row => row.grant_id), [prior.projectGrantId]);
});

test('neither runtime login can install the restricted resource ledger', async () => {
  for (const db of [tenantWriter, await fx.connect('gain_saas_admin')]) {
    try { await assert.rejects(db.query(migration(resourceMigration)), /EMPLOYEE_RESOURCE_REQUIRES_HELPER_OWNER/); }
    finally { await db.query('ROLLBACK'); }
    assert.deepEqual(await query("SELECT to_regclass('public.employee_resource_authority') AS installed"),
      [{ installed: null }]);
  }
});

describe('R2 approval and revocation', () => {
  before(async () => { await owner.query(migration(resourceMigration)); });

  test('an existing project grant confers none of the seven restricted actions on upgrade', async () => {
    assert.equal(await employeeResourceSchemaReady(app), true);
    assert.equal(await employeeResourceSchemaReady(admin), false);
    await app.onModuleInit();
    await admin.verify();
    assert.deepEqual(await catalog(existing), empty);
    const who = await actor(existing);
    for (const action of Object.keys(profiles)) assert.deepEqual((await access(who, action)).grants, []);
    for (const p of [existing.chen, existing.zhou, existing.wang, existing.li]) {
      assert.deepEqual(await visible(existing, p), []);
    }
    assert.deepEqual((await sharing.visible(existing)).map(row => row.grant_id), [prior.projectGrantId]);
    assert.deepEqual(await counts(existing), [0, 0, 0]);
  });

  test('approval requires all three workspace selections and only the current owner can issue it', async () => {
    const { f, input } = await scenario();
    for (const key of ['EMPLOYEE_ORGANIZATION', 'EMPLOYEE_SHARING', 'EMPLOYEE_RESOURCE']) {
      for (const patch of [{ [key + '_ENABLED']: false }, { [key + '_WORKSPACES']: [] },
        { [key + '_WORKSPACES']: [id()] }, { [key + '_WORKSPACES']: f.ws }]) {
        const off = withConfig(f, patch);
        await assert.rejects(catalog(off), closed);
        await assert.rejects(approve(off, input), closed);
      }
    }
    await assert.rejects(catalog(f, f.manager), forbidden);
    await assert.rejects(approve(f, input, f.manager), forbidden);
    const issued = await approve(f, input);
    const target = await f.login(f.li);
    await assert.rejects(catalog(f, target), closed);
    await assert.rejects(approve(f, { ...input, requestId: id() }, target), closed);
    const body = command({ version: (await catalog(f)).grants[0].version });
    await assert.rejects(revoke(f, issued.id, body, f.manager), forbidden);
    await assert.rejects(revoke(f, issued.id, body, target), closed);
    assert.deepEqual(await ids(f), [issued.id]);
    assert.deepEqual(await counts(f), [1, 1, 1]);
  });

  test('a stale login or expired original credential cannot complete an already guarded approval', async () => {
    const { f, input } = await scenario();
    const req = await request(f, f.leader, resourceRoot + '/grants', 'POST', input);
    await assert.rejects(f.resourceApproval.approve({ ...req, tenant: { ...req.tenant, initialExp: 1 } }, input), expired);
    await f.sessions.revoke(f.leader.claims.jti);
    await assert.rejects(f.resourceApproval.approve(req, input), expired);
    await assert.rejects(catalog(f), expired);
    assert.deepEqual(await counts(f), [1, 0, 0]);
  });

  test('the wire contract rejects extra scopes, material substitutions, caller-selected versions and history', async () => {
    const { f, input } = await scenario();
    for (const patch of [{ action: 'quote.read' }, { fieldScope: 'all' }, { resourceId: id() }, { purpose: 'site' },
      { companyId: id() }, { workspaceId: f.ws }, { scope: 'enterprise' }, { attachmentId: id() }, { taskRunId: id() },
      { contentHash: hash() }, { parseRevision: 2 }, { quoteVersionId: id() }, { historyFrom: oldDate },
      { documentId: id() }, { version: 'bad' }, { memberVersion: undefined }, { reason: ' ' }, { reason: 'bad\n' },
      { reason: 'x'.repeat(201) }, { requestId: 'bad' }, { expiresAt: null }, { expiresAt: '2030-01-01T00:00:00Z' }]) {
      await assert.rejects(approve(f, { ...input, ...patch }), invalid);
    }
    const req = await request(f, f.leader, resourceRoot);
    for (const patch of [{ originalUrl: resourceRoot + '?expand=all' }, { body: {} },
      { headers: { 'transfer-encoding': 'chunked' } }, { headers: { 'content-length': '1' } }]) {
      assert.throws(() => f.resourceApproval.list({ ...req, ...patch }), invalid);
    }
    for (const [suffix, method] of [['', 'POST'], ['/', 'GET'], ['/grants', 'GET'], ['/grants', 'PUT'],
      ['/grants/' + id() + '/revoke/', 'POST'], ['/grants/bad/revoke', 'POST']]) {
      await assert.rejects(request(f, f.leader, resourceRoot + suffix, method), closed);
    }
    assert.deepEqual(await counts(f), [1, 0, 0]);
  });

  test('all seven actions require independent proof and expose only the approved references', async () => {
    const f = await workplace(), r = await quoteProject(f), attempt = await run(f, r);
    const file = await attachment(f, r), material = document(r);
    const cases = {
      'quote.read': { quoteVersionId: file.quoteVersionId }, 'attachment.read': file,
      'document.read': material, 'document.download': material, 'document.ai': material,
      'project.export': {}, 'run.result': { taskRunId: attempt.taskRunId },
    };
    const who = await actor(f), approvals = new Map();
    for (const [action, facts] of Object.entries(cases)) {
      const isRun = action === 'run.result', isDocument = action.startsWith('document.');
      const parent = isRun ? attempt.runAuthorityId : r.projectAuthorityId;
      const source = await authority(f, parent, action, facts);
      assert.deepEqual((await access(who, action)).grants, []);
      const handle = await grant(f, source);
      approvals.set(action, handle);
      const item = await access(who, action, handle);
      assert.equal(item.membershipId, f.li.membershipId);
      assert.equal(item.grants.length, 1);
      const [row] = item.grants;
      assert.deepEqual(row, { grantId: handle, resourceId: isRun ? r.taskId : r.projectId, action,
        ownerMembershipId: f.wang.membershipId, scope: 'object', fieldScope: profiles[action],
        purpose: isRun ? 'run' : isDocument ? 'email' : 'project',
        quoteVersionId: null, attachmentId: null, documentId: null, companyId: null, contentHash: null,
        parseRevision: null, taskRunId: null, ...facts,
        validFrom: row.validFrom, expiresAt: row.expiresAt, revision: row.revision });
      assert.match(row.revision, versionPattern);
      assert.ok(row.validFrom < row.expiresAt);
      assert.equal(item.deadline, Math.min(item.sessionDeadline, row.expiresAt.getTime()));
      const view = await catalog(f);
      const basis = view.authorities.find(a => a.id === source);
      const issued = view.grants.find(g => g.id === handle);
      assert.deepEqual(basis, { id: source, action, resourceId: row.resourceId, ownerMembershipId: row.ownerMembershipId,
        purpose: row.purpose, fieldScope: row.fieldScope, scope: row.scope, attachmentId: row.attachmentId,
        quoteVersionId: row.quoteVersionId, documentId: row.documentId, parseRevision: row.parseRevision,
        taskRunId: row.taskRunId, validFrom: basis.validFrom, expiresAt: basis.expiresAt, version: basis.version });
      assert.match(basis.version, versionPattern);
      assert.match(issued.version, versionPattern);
      assert.deepEqual(issued, { id: handle, authorityId: source, membershipId: f.li.membershipId,
        validFrom: row.validFrom.toISOString(), expiresAt: row.expiresAt.toISOString(), version: issued.version });
      assert.ok(Date.parse(basis.validFrom) <= row.validFrom.getTime());
      assert.ok(Date.parse(basis.expiresAt) >= row.expiresAt.getTime());
      const json = JSON.stringify(view);
      for (const value of [r.sellerCompanyId, file.contentHash, material.contentHash, attempt.engineRunId,
        f.li.userId, f.chen.userId, f.leader.claims.jti]) assert.equal(json.includes(value), false);
    }
    assert.equal(approvals.size, 7);
    assert.deepEqual(await ids(f), [...approvals.values()].sort());
    for (const p of [f.wang, f.chen, f.zhou]) assert.deepEqual(await visible(f, p), []);
    await assert.rejects(access(who, 'document.ai', approvals.get('document.read')), missing);
    await assert.rejects(access(who, 'quote.read', approvals.get('attachment.read')), missing);
    await assert.rejects(access(who, 'document.edit'), invalid);
    await revoke(f, approvals.get('document.download'));
    assert.deepEqual((await access(who, 'document.download')).grants, []);
    assert.equal((await access(who, 'document.read')).grants.length, 1);
    assert.equal((await access(who, 'document.ai')).grants.length, 1);
    assert.equal((await sharing.visible(f)).length, 3);
  });

  test('the control plane cannot broaden the action, field profile, purpose or parent type', async () => {
    const f = await workplace(), r = await quoteProject(f), a = await run(f, r);
    const file = await attachment(f, r), doc = document(r), parent = r.projectAuthorityId;
    for (const [action, facts] of [
      ['quote.write', {}], ['project.export', { fieldScope: 'project.full' }],
      ['project.export', { purpose: 'email' }], ['quote.read', {}], ['quote.read', file],
      ['attachment.read', { ...file, quoteVersionId: null }], ['attachment.read', { ...file, contentHash: null }],
      ['attachment.read', { ...file, contentHash: 'bad' }], ['attachment.read', { ...file, fieldScope: 'quote.summary' }],
      ['document.read', { ...doc, purpose: 'project' }], ['document.read', { ...doc, purpose: 'outreach' }],
      ['document.ai', { ...doc, companyId: id() }], ['document.ai', { ...doc, parseRevision: 0 }],
      ['document.download', { ...doc, documentId: null }], ['document.download', { ...doc, parseRevision: null }],
      ['document.read', { ...doc, contentHash: null }], ['run.result', { taskRunId: a.taskRunId }],
      ['project.export', { expiresAt: new Date(0) }], ['project.export', { expiresAt: new Date(Date.now() + 10800000) }],
    ]) await assert.rejects(authority(f, parent, action, facts), badAuthority);
    await assert.rejects(authority(f, a.runAuthorityId, 'project.export'), badAuthority);
    await assert.rejects(authority(f, a.taskAuthorityId, 'run.result', { taskRunId: a.taskRunId }), badAuthority);
    await assert.rejects(authority(f, a.runAuthorityId, 'run.result', { taskRunId: a.taskRunId, purpose: 'site' }), badAuthority);
    assert.deepEqual(await counts(f), [0, 0, 0]);
  });

  test('changing the document purpose, content or parse revision needs a new decision for that exact version', async () => {
    const f = await workplace(), r = await resources(f);
    const original = document(r), source = (patch = {}) =>
      authority(f, r.projectAuthorityId, 'document.ai', { ...original, ...patch });
    const previous = await source(), input = await approval(f, previous);
    const first = await approve(f, input);
    const variants = [];
    for (const patch of [{ purpose: 'whatsapp' }, { purpose: 'social' }, { purpose: 'site' },
      { parseRevision: 2 }, { contentHash: hash() }]) variants.push(await source(patch));
    assert.deepEqual(await ids(f), [first.id]);
    const [visibleFirst] = await visible(f);
    assert.equal(visibleFirst.content_hash, original.contentHash);
    assert.equal(visibleFirst.parse_revision, 1);
    assert.equal(visibleFirst.purpose, 'email');
    await assert.rejects(approve(f, { ...input, requestId: id(), authorityId: variants[0] }), changed);
    await retire(f, previous);
    assert.deepEqual(await visible(f), []);
    await assert.rejects(approve(f, input), forbidden);
    const replacement = await grant(f, variants[3]);
    const [second] = await visible(f);
    assert.equal(second.grant_id, replacement);
    assert.equal(second.parse_revision, 2);
    assert.equal(second.document_id, original.documentId);
    assert.notEqual(second.revision, visibleFirst.revision);
    await assert.rejects(access(await actor(f), 'document.ai', first.id), missing);
  });

  test('a quote summary does not confer the PDF, sibling attachment or a new quote version', async () => {
    const f = await workplace(), r = await quoteProject(f);
    const quote = await fx.addQuote(f, r, { files: [
      makeQuoteFile('%PDF-1.7\n%%EOF\n', { filename: 'approved.pdf', mime: 'application/pdf' }), makeQuoteFile(),
    ] });
    const file = quoteTarget(quote, quote.attachments[0]);
    const summary = await authority(f, r.projectAuthorityId, 'quote.read', quoteTarget(quote));
    const old = await grant(f, summary);
    const next = await fx.addQuote(f, r, { quoteId: quote.quoteId, revision: 2 });
    const other = await authority(f, r.projectAuthorityId, 'quote.read', quoteTarget(next));
    const first = await authority(f, r.projectAuthorityId, 'attachment.read', file);
    await authority(f, r.projectAuthorityId, 'attachment.read', quoteTarget(quote, quote.attachments[1]));
    assert.deepEqual(await ids(f), [old]);
    const approved = await grant(f, first);
    await revoke(f, old);
    assert.deepEqual(await ids(f), [approved]);
    const [selected] = await visible(f);
    assert.equal(selected.quote_version_id, file.quoteVersionId);
    assert.equal(selected.attachment_id, file.attachmentId);
    assert.equal(selected.content_hash, file.contentHash);
    await grant(f, other);
    assert.equal((await visible(f)).filter(row => row.action === 'attachment.read').length, 1);
  });

  test('an offline reference to a missing or foreign quote never becomes a tenant approval', async () => {
    const f = await workplace(), r = await quoteProject(f);
    const other = await workplace(), foreign = await quoteProject(other);
    const local = await attachment(f, r), remote = await attachment(other, foreign);
    assert.equal(local.contentHash, remote.contentHash);
    const [registrar] = await scoped(f.ws, () => query(`SELECT session_user='saas_owner'
      AND row_security_active('purchase_quote_version') AND row_security_active('purchase_quote_attachment') AS isolated,
      (SELECT count(*)::int FROM purchase_quote_version WHERE id=$1) AS quotes,
      (SELECT count(*)::int FROM purchase_quote_attachment WHERE id=$2) AS files`,
    [local.quoteVersionId, local.attachmentId]));
    assert.deepEqual(registrar, { isolated: true, quotes: 0, files: 0 });
    const mismatches = [
      ['quote.read', { quoteVersionId: id() }],
      ['quote.read', { quoteVersionId: remote.quoteVersionId }],
      ['attachment.read', { ...local, attachmentId: id() }],
      ['attachment.read', { ...local, attachmentId: remote.attachmentId }],
      ['attachment.read', remote],
    ];
    for (const [action, facts] of mismatches) {
      const source = await authority(f, r.projectAuthorityId, action, facts);
      await fx.assertQuoteDenied(f, source);
    }
    assert.deepEqual(await catalog(f), empty);
    assert.deepEqual(await counts(f), [mismatches.length, 0, 0]);
    assert.deepEqual(await visible(f), []);
    const source = await authority(f, r.projectAuthorityId, 'attachment.read', local);
    const accepted = await grant(f, source);
    assert.deepEqual(await ids(f), [accepted]);
  });

  test('a buyer correction blocks pending and replayed approvals but keeps the withdrawal handle', async () => {
    const f = await workplace(), r = await quoteProject(f);
    const q = await fx.addQuote(f, r);
    const file = await authority(f, r.projectAuthorityId, 'attachment.read', quoteTarget(q, q.attachments[0]));
    const input = await approval(f, file), saved = await approve(f, input);
    const summary = await authority(f, r.projectAuthorityId, 'quote.read', quoteTarget(q));
    const pending = await approval(f, summary), who = await actor(f);
    assert.equal((await access(who, 'attachment.read', saved.id)).grants.length, 1);
    await app.withWorkspace(f.ws, async tx => {
      const buyer = await tx.purchaseBuyer.create({ data: {
        workspaceId: f.ws, sellerCompanyId: r.sellerCompanyId, name: 'Corrected buyer',
      } });
      await tx.purchaseProject.update({ where: { id: r.projectId }, data: { buyerId: buyer.id } });
    });
    // Employment and the exact underlying share still exist. Only the
    // commercial binding is stale, so test the material check on both paths.
    assert.deepEqual((await sharing.visible(f)).map(row => row.grant_id), [r.projectGrantId]);
    assert.deepEqual(await ids(f), [saved.id]);
    await fx.assertQuoteDenied(f, summary, pending);
    await assert.rejects(approve(f, input), changed);
    assert.deepEqual(await counts(f), [2, 1, 1]);
    assert.deepEqual((await access(who)).grants, []);
    await assert.rejects(access(who, 'attachment.read', saved.id), missing);
    assert.deepEqual((await catalog(f)).authorities, []);
    assert.deepEqual(await revoke(f, saved.id), { id: saved.id, replayed: false });
    assert.deepEqual(await ids(f), []);
  });

  test('a resource handle, appointment and approval version cannot be exchanged across companies', async () => {
    const a = await scenario(), b = await scenario();
    await assert.rejects(authority(a.f, b.r.projectAuthorityId, 'project.export'), badAuthority);
    await assert.rejects(approve(a.f, b.input), changed);
    await assert.rejects(approve(a.f, { ...a.input, membershipId: b.f.li.membershipId,
      memberVersion: b.input.memberVersion }), changed);
    await assert.rejects(approve(a.f, { ...a.input, memberVersion: b.input.memberVersion }), changed);
    const first = await approve(a.f, a.input), second = await approve(b.f, b.input);
    const row = (await catalog(b.f)).grants[0];
    await assert.rejects(revoke(a.f, second.id, command({ version: row.version })), changed);
    await assert.rejects(access(await actor(a.f), 'project.export', second.id), missing);
    await assert.rejects(access(await actor(b.f), 'project.export', first.id), missing);
    assert.deepEqual(await visible(a.f, b.f.li), []);
    assert.deepEqual(await ids(a.f), [first.id]);
    assert.deepEqual(await ids(b.f), [second.id]);
  });

  test('callback verification uses the same user and exact live session, never a replacement login', async () => {
    const { f, input } = await scenario();
    const approved = await approve(f, input);
    const user = await actor(f), proof = await access(user, 'project.export', approved.id);
    const callback = { workspaceId: f.ws, userId: f.li.userId, sessionRef: proof.sessionRef, exp: user.exp };
    const checked = await access(callback, 'project.export', approved.id);
    assert.deepEqual(checked.grants, proof.grants);
    await assert.rejects(access({ ...callback, userId: f.wang.userId }, 'project.export', approved.id), expired);
    await assert.rejects(access({ ...callback, exp: 1 }, 'project.export', approved.id), expired);
    await f.sessions.revoke(user.jti);
    const next = await access(await actor(f), 'project.export', approved.id);
    assert.notEqual(next.sessionRef, proof.sessionRef);
    await assert.rejects(access(callback, 'project.export', approved.id), expired);
  });


  test('RLS limits the issuer to one workspace and both runtime logins lack direct table privileges', async () => {
    const a = await scenario(), b = await scenario();
    for (const c of [a, b]) await approve(c.f, c.input);
    const adminConnection = await fx.connect('gain_saas_admin');
    for (const table of tables) {
      const read = () => query('SELECT DISTINCT workspace_id FROM ' + table);
      assert.deepEqual(await read(), []);
      for (const { f } of [a, b]) {
        assert.deepEqual(await scoped(f.ws, read), [{ workspace_id: f.ws }]);
        assert.deepEqual(await read(), []);
      }
      for (const db of [tenantWriter, adminConnection]) {
        for (const sql of ['SELECT workspace_id FROM ' + table, 'DELETE FROM ' + table,
          'UPDATE ' + table + ' SET workspace_id=workspace_id', 'INSERT INTO ' + table + ' DEFAULT VALUES']) {
          await assert.rejects(scoped(a.f.ws, () => db.query(sql), db), noPrivilege);
        }
      }
    }
    const exposed = ['app_employee_resources(uuid)', 'app_employee_resource_catalog(uuid,text)',
      'app_employee_resource_decide(uuid,text,uuid,text,uuid,uuid,uuid,timestamptz,text,text,text)'];
    const internal = ['employee_live_resources(uuid)', 'employee_resource_reads(uuid,uuid)',
      'employee_resource_sources(uuid,uuid)', 'guard_employee_resource()', 'retire_employee_resources()',
      'retire_employee_resource_recipient()'];
    for (const signature of [...exposed, ...internal]) {
      const [result] = await query(`SELECT has_function_privilege('gain_saas_app',$1,'EXECUTE') AS app,
        has_function_privilege('gain_saas_admin',$1,'EXECUTE') AS admin`, ['public.' + signature]);
      assert.deepEqual(result, { app: exposed.includes(signature), admin: false }, signature);
    }
    assert.deepEqual((await tenantWriter.query('SELECT * FROM app_employee_resources($1)',
      [a.f.li.membershipId])).rows, []);
    await assert.rejects(scoped(a.f.ws, () => tenantWriter.query('SELECT * FROM employee_live_resources($1)',
      [a.f.li.membershipId]), tenantWriter), noPrivilege);
    await assert.rejects(scoped(a.f.ws, () => adminConnection.query('SELECT * FROM app_employee_resources($1)',
      [a.f.li.membershipId]), adminConnection), noPrivilege);
  });

  test('the database decision function rechecks its session and never honors an administrator as issuer', async () => {
    const { f, input } = await scenario();
    const invoke = (userId, jti) => scoped(f.ws, async () => (await tenantWriter.query(`SELECT
      app_employee_resource_decide($1,$2,$3,'approve',$4,$5,NULL,$6,$7,$8,$9) AS result`,
    [userId, jti, input.requestId, input.authorityId, input.membershipId, input.expiresAt,
      input.reason, input.version, input.memberVersion])).rows[0].result, tenantWriter);
    const pending = { code: 'COMPANY_ACCESS_PENDING' };
    assert.deepEqual(await invoke(f.zhou.userId, f.manager.claims.jti), pending);
    assert.deepEqual(await invoke(f.chen.userId, f.manager.claims.jti), pending);
    await f.sessions.revoke(f.leader.claims.jti);
    assert.deepEqual(await invoke(f.chen.userId, f.leader.claims.jti), pending);
    assert.deepEqual(await counts(f), [1, 0, 0]);
    const fresh = await f.login(f.chen);
    const issued = await invoke(f.chen.userId, fresh.claims.jti);
    assert.deepEqual(issued, { id: issued.id, replayed: false });
    assert.deepEqual(await ids(f), [issued.id]);
  });

  test('missing objects, direct grants or broken retirement fail closed without disabling the B3 read path', async () => {
    const { f, input } = await scenario();
    for (const [damage, repair] of [
      ['ALTER TABLE employee_resource_grant NO FORCE ROW LEVEL SECURITY',
        'ALTER TABLE employee_resource_grant FORCE ROW LEVEL SECURITY'],
      ['ALTER POLICY resource_authority_owner ON employee_resource_authority USING(false)',
        'ALTER POLICY resource_authority_owner ON employee_resource_authority USING(workspace_id=current_workspace_id())'],
      ['ALTER TABLE employee_resource_decision RENAME TO missing_resource_decision',
        'ALTER TABLE missing_resource_decision RENAME TO employee_resource_decision'],
      ['ALTER TABLE task_run DISABLE TRIGGER retire_resource_run',
        'ALTER TABLE task_run ENABLE TRIGGER retire_resource_run'],
      ['ALTER TABLE employee_share_grant DISABLE TRIGGER retire_resource_share',
        'ALTER TABLE employee_share_grant ENABLE TRIGGER retire_resource_share'],
      ['ALTER INDEX employee_resource_grant_active RENAME TO missing_resource_index',
        'ALTER INDEX missing_resource_index RENAME TO employee_resource_grant_active'],
      ['GRANT SELECT(content_hash) ON employee_resource_authority TO gain_saas_app',
        'REVOKE SELECT(content_hash) ON employee_resource_authority FROM gain_saas_app'],
      ['GRANT EXECUTE ON FUNCTION employee_resource_reads(uuid,uuid) TO gain_saas_app',
        'REVOKE EXECUTE ON FUNCTION employee_resource_reads(uuid,uuid) FROM gain_saas_app'],
    ]) {
      await query(damage);
      try {
        assert.equal(await employeeResourceSchemaReady(app), false, damage);
        await assert.rejects(catalog(f), unavailable);
        await assert.rejects(approve(f, input), unavailable);
        assert.equal(await employeeSharingSchemaReady(app), true);
      } finally { await query(repair); }
      assert.equal(await employeeResourceSchemaReady(app), true, repair);
    }
    for (const privilege of ['SELECT(membership_id) ON employee_resource_grant',
      'EXECUTE ON FUNCTION app_employee_resources(uuid)', 'EXECUTE ON FUNCTION app_employee_resource_catalog(uuid,text)']) {
      await query('GRANT ' + privilege + ' TO gain_saas_admin');
      try {
        assert.equal(await employeeResourceSchemaReady(app), false);
        await assert.rejects(admin.verify(), /Invalid admin database permissions/);
      } finally { await query('REVOKE ' + privilege + ' FROM gain_saas_admin'); }
      await admin.verify();
      assert.equal(await employeeResourceSchemaReady(app), true);
    }
    assert.deepEqual(await counts(f), [1, 0, 0]);
  });

  test('an offline source alone cannot issue approvals, rewrite history or reuse its decision reference', async () => {
    const f = await workplace(), r = await resources(f);
    const options = { ...document(r), decisionRef: id(), expiresAt: new Date(Date.now() + 2700000) };
    const add = patch => authority(f, r.projectAuthorityId, 'document.read', { ...options, ...patch });
    const source = await add();
    assert.equal(await add(), undefined);
    await assert.rejects(add({ contentHash: hash() }), /EMPLOYEE_RESOURCE_DECISION_CONFLICT/);
    await assert.rejects(scoped(f.ws, () => query(`INSERT INTO employee_resource_grant
      (workspace_id,authority_id,membership_id,request_id,member_binding,read_binding,expires_at)
      VALUES($1,$2,$3,$4,repeat('0',64),repeat('0',64),$5)`,
    [f.ws, source, f.li.membershipId, id(), options.expiresAt])), /EMPLOYEE_RESOURCE_APPROVAL_REQUIRED/);
    assert.deepEqual(await counts(f), [1, 0, 0]);
    const handle = await grant(f, source);
    for (const table of tables) {
      await assert.rejects(scoped(f.ws, () => query('DELETE FROM ' + table)), immutable);
    }
    for (const sql of ['UPDATE employee_resource_authority SET parse_revision=2',
      "UPDATE employee_resource_authority SET purpose='site'",
      "UPDATE employee_resource_grant SET expires_at=expires_at+interval '1 day'",
      "UPDATE employee_resource_decision SET fingerprint=repeat('a',64)"]) {
      await assert.rejects(scoped(f.ws, () => query(sql)), immutable);
    }
    await revoke(f, handle);
    await retire(f, source);
    for (const table of tables.slice(0, 2)) {
      await assert.rejects(scoped(f.ws, () => query('UPDATE ' + table + ' SET revoked_at=NULL')), immutable);
    }
    assert.equal(await add(), undefined);
    assert.deepEqual(await visible(f), []);
    assert.deepEqual(await catalog(f), empty);
  });

  test('an approval needs the exact parent grant even when a different authority lets this person read the same project', async () => {
    const f = await workplace(), r = await resources(f);
    const other = await sharing.authority(f, 'project.read', r.projectId);
    const wrong = await authority(f, other, 'project.export');
    await assert.rejects(grant(f, wrong), forbidden);
    const fresh = await authority(f, r.projectAuthorityId, 'project.export');
    for (const p of [f.wang, f.zhou]) await assert.rejects(grant(f, fresh, p), forbidden);
    const input = await approval(f, fresh);
    await assert.rejects(approve(f, { ...input, membershipId: f.chen.membershipId }), forbidden);
    const first = await approve(f, input);
    assert.deepEqual(await ids(f), [first.id]);
    await sharing.revoke(f, r.projectGrantId);
    assert.deepEqual(await visible(f), []);
    await assert.rejects(approve(f, input), forbidden);
    const replacement = await sharing.grant(f, r.projectAuthorityId);
    assert.notEqual(replacement, r.projectGrantId);
    await assert.rejects(approve(f, input), forbidden);
    assert.deepEqual(await visible(f), []);
    const second = await grant(f, fresh);
    assert.notEqual(first.id, second);
    await sharing.retire(f, r.projectAuthorityId);
    assert.deepEqual(await visible(f), []);
    assert.deepEqual((await catalog(f)).authorities.map(row => row.id), [wrong]);
    await sharing.grant(f, other);
    assert.deepEqual(await visible(f), []);
    await grant(f, wrong);
  });

  test('department approval follows the exact appointment and cannot survive a return to that department', async () => {
    const f = await workplace(), east = await department(f), west = await department(f, '华西');
    await move(f, f.wang, 'sales', east);
    await move(f, f.li, 'supervisor', east);
    const r = await quoteProject(f, { departmentId: east });
    const source = await authority(f, r.projectAuthorityId, 'attachment.read', await attachment(f, r));
    const first = await grant(f, source);
    assert.equal((await visible(f))[0].scope, 'department');
    await assert.rejects(grant(f, source, f.wang), forbidden);
    await move(f, f.li, 'supervisor', west);
    assert.deepEqual(await visible(f), []);
    await move(f, f.li, 'supervisor', east);
    await assert.rejects(grant(f, source), forbidden);
    await sharing.grant(f, r.projectAuthorityId);
    assert.deepEqual(await visible(f), []);
    const fresh = await grant(f, source);
    assert.notEqual(fresh, first);
    await move(f, f.wang, 'sales', west);
    await move(f, f.wang, 'sales', east);
    assert.deepEqual(await ids(f), []);
    assert.deepEqual(await catalog(f), empty);
  });


  const projectRead = (f, p, scope = 'self') => scoped(f.ws, () => query(`
    INSERT INTO employee_project_access(workspace_id,membership_id,position,scope) VALUES($1,$2,$3,$4)`,
  [f.ws, p.membershipId, p.position, scope]));
  const taskRead = (f, p, action, scope = 'self') => scoped(f.ws, () => query(`
    INSERT INTO employee_task_access(workspace_id,membership_id,position,action,scope,decision_ref,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '1 hour')`,
  [f.ws, p.membershipId, p.position, action, scope, id()]));

  test('batched material proofs never move between recipients or sibling authorities', async () => {
    const f = await workplace(), a = await resources(f), b = await resources(f);
    await projectRead(f, f.wang);
    await projectRead(f, f.zhou, 'enterprise');
    const first = await authority(f, a.projectAuthorityId, 'project.export');
    const second = await authority(f, b.projectAuthorityId, 'project.export');
    const doc = await authority(f, a.projectAuthorityId, 'document.read', document(a));
    const issued = [
      [await grant(f, first), first, f.li],
      [await grant(f, first, f.wang), first, f.wang],
      [await grant(f, first, f.zhou), first, f.zhou],
      [await grant(f, second), second, f.li],
      [await grant(f, doc), doc, f.li],
      [await grant(f, doc, f.zhou), doc, f.zhou],
    ];
    async function compare(expected) {
      const listing = await catalog(f);
      assert.deepEqual(listing.grants.map(g => [g.id, g.authorityId, g.membershipId]).sort(),
        expected.map(([grantId, source, person]) => [grantId, source, person.membershipId]).sort());
      for (const reader of [f.li, f.wang, f.zhou, f.chen]) {
        assert.deepEqual(await ids(f, reader),
          expected.filter(([, , person]) => person === reader).map(([grantId]) => grantId).sort());
      }
    }
    await compare(issued);
    await assert.rejects(access(await actor(f, f.zhou), 'project.export', issued[0][0]), missing);
    await assert.rejects(access(await actor(f, f.wang), 'document.read', issued[4][0]), missing);
    await sharing.revoke(f, a.projectGrantId);
    const retained = issued.filter(([, source, person]) => person !== f.li || source === second);
    await compare(retained);
    await sharing.grant(f, a.projectAuthorityId);
    await compare(retained);
    await revoke(f, issued[2][0]);
    await compare(retained.filter(([grantId]) => grantId !== issued[2][0]));
  });

  test('only an explicitly assigned direct project reader can use a matching authority, and cannot pass it on', async () => {
    const f = await workplace(), r = await resources(f, { share: false });
    const source = await authority(f, r.projectAuthorityId, 'project.export');
    for (const p of [f.wang, f.li, f.zhou]) await assert.rejects(grant(f, source, p), forbidden);
    await projectRead(f, f.wang);
    await projectRead(f, f.li);
    await projectRead(f, f.zhou, 'enterprise');
    await scoped(f.ws, () => query(`INSERT INTO employee_project_collaboration
      (workspace_id,project_id,owner_membership_id,membership_id,expires_at)
      VALUES($1,$2,$3,$4,clock_timestamp()+interval '1 hour')`,
    [f.ws, r.projectId, f.wang.membershipId, f.li.membershipId]));
    await assert.rejects(grant(f, source, f.li), forbidden);
    const own = await grant(f, source, f.wang);
    const enterprise = await grant(f, source, f.zhou);
    assert.deepEqual(await ids(f, f.wang), [own]);
    assert.deepEqual(await ids(f, f.zhou), [enterprise]);
    await assert.rejects(approve(f, await approval(f, source, f.li), f.manager), forbidden);
    const set = value => scoped(f.ws, () => query(`UPDATE employee_project_access
      SET revoked_at=$1 WHERE membership_id=$2`, [value, f.wang.membershipId]));
    await set(new Date());
    assert.deepEqual(await visible(f, f.wang), []);
    await set(null);
    assert.deepEqual(await visible(f, f.wang), []);
    assert.deepEqual(await ids(f, f.zhou), [enterprise]);
    assert.notEqual(await grant(f, source, f.wang), own);
    await revoke(f, enterprise);
    assert.deepEqual(await visible(f, f.zhou), []);
  });

  test('withdrawing one project read proof invalidates only its dependent approval', async () => {
    const f = await workplace(), r = await quoteProject(f);
    const source = await authority(f, r.projectAuthorityId, 'quote.read', quoteTarget(await fx.addQuote(f, r)));
    const handle = await grant(f, source);
    const before = await scoped(f.ws, () => query(
      'SELECT share_grant_id FROM employee_resource_grant WHERE id=$1', [handle]));
    assert.deepEqual(before, [{ share_grant_id: r.projectGrantId }]);
    const other = await resources(f);
    const independent = await authority(f, other.projectAuthorityId, 'project.export');
    const otherHandle = await grant(f, independent);
    await sharing.revoke(f, r.projectGrantId);
    assert.deepEqual(await ids(f), [otherHandle]);
    await sharing.grant(f, r.projectAuthorityId);
    assert.deepEqual(await ids(f), [otherHandle]);
    await assert.rejects(access(await actor(f), 'quote.read', handle), missing);
  });

  test('a direct enterprise reader loses the restricted approval after a conflicting appointment is resolved', async () => {
    const f = await workplace(), other = await workplace(), r = await quoteProject(f, { share: false });
    const source = await authority(f, r.projectAuthorityId, 'attachment.read', await attachment(f, r));
    await projectRead(f, f.zhou, 'enterprise');
    const first = await grant(f, source, f.zhou);
    const duplicate = id();
    await scoped(other.ws, () => query(`INSERT INTO membership(id,user_id,workspace_id,role,status)
      VALUES($1,$2,$3,'member','paused')`, [duplicate, f.zhou.userId, other.ws]));
    assert.deepEqual(await visible(f, f.zhou), []);
    await scoped(other.ws, () => query("UPDATE membership SET status='departed' WHERE id=$1", [duplicate]));
    assert.deepEqual(await visible(f, f.zhou), []);
    const restored = await grant(f, source, f.zhou);
    assert.notEqual(restored, first);
    assert.deepEqual(await ids(f, f.zhou), [restored]);
  });

  test('a result needs the exact confirmed local attempt and does not cover a sibling attempt or task', async () => {
    const f = await workplace(), r = await resources(f), second = await resources(f);
    const a = await run(f, r), sibling = await attempt(f, r.taskId, { attempt: 2 });
    const other = await attempt(f, second.taskId);
    const unconfirmed = await attempt(f, r.taskId, { attempt: 3, confirmed: false });
    const future = await attempt(f, r.taskId, { attempt: 4, createdAt: new Date(Date.now() + 3600000) });
    for (const taskRunId of [null, id(), other.taskRunId, a.engineRunId, unconfirmed.taskRunId, future.taskRunId]) {
      await assert.rejects(authority(f, a.runAuthorityId, 'run.result', { taskRunId }), badAuthority);
    }
    const first = await authority(f, a.runAuthorityId, 'run.result', { taskRunId: a.taskRunId });
    const next = await authority(f, a.runAuthorityId, 'run.result', { taskRunId: sibling.taskRunId });
    const current = await grant(f, first);
    const who = await actor(f);
    assert.deepEqual((await access(who, 'run.result')).grants.map(g => g.taskRunId), [a.taskRunId]);
    await assert.rejects(access(who, 'run.result', next), missing);
    const secondGrant = await grant(f, next);
    assert.deepEqual(await ids(f), [current, secondGrant].sort());
    await scoped(f.ws, () => query('UPDATE task_run SET finished_at=finished_at WHERE id=$1', [a.taskRunId]));
    assert.deepEqual(await ids(f), [current, secondGrant].sort());
    for (const delta of [1, -1]) {
      await scoped(f.ws, () => query(`UPDATE task_run SET created_at=created_at+$1*interval '1 millisecond'
        WHERE id=$2`, [delta, a.taskRunId]));
      assert.deepEqual(await ids(f), [secondGrant]);
    }
    await sharing.revoke(f, a.taskGrantId);
    assert.deepEqual(await visible(f), []);
    assert.deepEqual(await sharing.visible(f).then(rows => rows.filter(g => g.action === 'run.read')), []);
    await sharing.grant(f, a.taskAuthorityId);
    await sharing.grant(f, a.runAuthorityId);
    assert.deepEqual(await visible(f), []);
  });

  test('historical attempts require an explicitly approved run floor, including at its exact millisecond', async () => {
    const f = await workplace(), r = await resources(f);
    const floor = new Date(Date.now() - 30000);
    const a = await run(f, r, { createdAt: floor });
    const historical = await authority(f, a.runAuthorityId, 'run.result', { taskRunId: a.taskRunId });
    await assert.rejects(grant(f, historical), forbidden);
    await sharing.revoke(f, a.runGrantId);
    const explicit = await sharing.authority(f, 'run.read', r.taskId, { historyFrom: floor });
    await sharing.grant(f, explicit, f.li, { historyFrom: floor.toISOString() });
    const before = await attempt(f, r.taskId, { attempt: 2, createdAt: new Date(floor.getTime() - 1) });
    const tooEarly = await authority(f, explicit, 'run.result', { taskRunId: before.taskRunId });
    await assert.rejects(grant(f, tooEarly), forbidden);
    const included = await authority(f, explicit, 'run.result', { taskRunId: a.taskRunId });
    const handle = await grant(f, included);
    assert.deepEqual(await ids(f), [handle]);
    await assert.rejects(grant(f, historical), forbidden);
  });

  test('direct task and run rights must coexist and replacing one never revives the prior result', async () => {
    const f = await workplace(), r = await resources(f, { share: false });
    const a = await run(f, r, { share: false });
    const source = await authority(f, a.runAuthorityId, 'run.result', { taskRunId: a.taskRunId });
    const p = f.wang;
    await assert.rejects(grant(f, source, p), forbidden);
    await taskRead(f, p, 'task.read');
    await assert.rejects(grant(f, source, p), forbidden);
    await taskRead(f, p, 'run.read');
    const own = await grant(f, source, p);
    await taskRead(f, f.li, 'task.read');
    await taskRead(f, f.li, 'run.read');
    await assert.rejects(grant(f, source, f.li), forbidden);
    for (const action of ['task.read', 'run.read']) await taskRead(f, f.zhou, action, 'enterprise');
    const adminGrant = await grant(f, source, f.zhou);
    await scoped(f.ws, () => query(`UPDATE employee_task_access SET revoked_at=clock_timestamp()
      WHERE membership_id=$1 AND action='run.read' AND revoked_at IS NULL`, [p.membershipId]));
    assert.deepEqual(await visible(f, p), []);
    await taskRead(f, p, 'run.read');
    assert.deepEqual(await visible(f, p), []);
    assert.deepEqual(await ids(f, f.zhou), [adminGrant]);
    assert.notEqual(await grant(f, source, p), own);
  });


  test('the effective deadline cannot exceed either the original reader or the restricted source', async () => {
    const f = await workplace(), r = await quoteProject(f, { share: false });
    const until = new Date(Date.now() + 1800000);
    await sharing.grant(f, r.projectAuthorityId, f.li, { expiresAt: until.toISOString() });
    const normal = await authority(f, r.projectAuthorityId, 'project.export');
    const limit = new Date(Date.now() + 600000);
    const quote = await fx.addQuote(f, r);
    const shorter = await authority(f, r.projectAuthorityId, 'quote.read', { ...quoteTarget(quote), expiresAt: limit });
    for (const [source, ceiling] of [[normal, until], [shorter, limit]]) {
      const input = await approval(f, source, f.li, { expiresAt: ceiling.toISOString() });
      await assert.rejects(approve(f, { ...input, expiresAt: oldDate }), changed);
      await assert.rejects(approve(f, { ...input, expiresAt: new Date(ceiling.getTime() + 1).toISOString() }), forbidden);
      const saved = await approve(f, input);
      const before = (await visible(f)).find(row => row.grant_id === saved.id);
      assert.equal(before.expires_at.toISOString(), ceiling.toISOString());
    }
    const who = await actor(f);
    assert.equal((await access(who)).deadline, limit.getTime());
    const initialExp = Math.floor(Date.now() / 1000) + 10;
    assert.equal((await access({ ...who, initialExp })).deadline, initialExp * 1000);
  });

  test('the database clock expires the handle, the callback and a replay before a fresh approval is issued', async () => {
    const { f, source, input } = await scenario(), who = await actor(f);
    const [{ at }] = await query('SELECT clock_timestamp() AS at');
    const until = new Date(at.getTime() + 2200);
    input.expiresAt = until.toISOString();
    const first = await approve(f, input);
    const proof = await access(who, 'project.export', first.id);
    assert.equal(proof.deadline, until.getTime());
    const callback = { workspaceId: f.ws, userId: who.userId, sessionRef: proof.sessionRef, exp: who.exp };
    await query('SELECT pg_sleep(greatest(0, extract(epoch FROM $1::timestamptz-clock_timestamp())))', [until]);
    assert.deepEqual(await visible(f), []);
    assert.deepEqual((await catalog(f)).grants, []);
    await assert.rejects(access(callback, 'project.export', first.id), missing);
    await assert.rejects(approve(f, input), forbidden);
    assert.notEqual(await grant(f, source), first.id);
  });

  test('simultaneous approval and withdrawal retries are idempotent and audit exactly once each', async () => {
    const { f, source, input } = await scenario();
    const [a, b] = await Promise.all([approve(f, input), approve(f, input)]);
    assert.deepEqual([a.replayed, b.replayed].sort(), [false, true]);
    assert.equal(a.id, b.id);
    await assert.rejects(approve(f, { ...input, reason: '不同的原因' }), conflict);
    await assert.rejects(grant(f, source), changed);
    const body = command({ version: (await catalog(f)).grants[0].version });
    await assert.rejects(revoke(f, a.id, { ...body, requestId: input.requestId }), conflict);
    await assert.rejects(revoke(f, a.id, { ...body, version: '0'.repeat(64) }), changed);
    const remove = () => revoke(f, a.id, body);
    const results = await Promise.all([remove(), remove()]);
    assert.deepEqual(results.map(row => row.replayed).sort(), [false, true]);
    for (const row of results) assert.equal(row.id, a.id);
    await assert.rejects(approve(f, input), forbidden);
    await assert.rejects(revoke(f, a.id, { ...body, reason: '改动原因' }), conflict);
    assert.deepEqual(await counts(f), [1, 1, 2]);
    const audits = await scoped(f.ws, () => query(`SELECT action,actor_id,target,detail FROM audit_log
      WHERE workspace_id=$1 AND action LIKE 'enterprise.resource.%' ORDER BY action`, [f.ws]));
    assert.deepEqual(audits.map(row => [row.action, row.actor_id, row.target, row.detail.requestId]), [
      ['enterprise.resource.approve', f.chen.userId, a.id, input.requestId],
      ['enterprise.resource.revoke', f.chen.userId, a.id, body.requestId],
    ]);
    for (const { detail } of audits) {
      assert.equal(detail.authorityId, source);
      assert.equal(detail.action, 'project.export');
      assert.equal(detail.fieldScope, 'project.summary');
      assert.equal(detail.purpose, 'project');
      assert.equal(detail.membershipId, f.li.membershipId);
      assert.equal(detail.actorMembershipId, f.chen.membershipId);
      assert.doesNotMatch(JSON.stringify(detail), /subjectBinding|contentHash|privateKey|token|jti|credential|sessionRef/iu);
    }
    assert.deepEqual(await visible(f), []);
    await retire(f, source);
    await assert.rejects(remove(), forbidden);
  });

  test('competing approvals cannot create a second live decision for the same restricted material', async () => {
    const f = await workplace(), r = await quoteProject(f);
    const file = await attachment(f, r);
    const first = await authority(f, r.projectAuthorityId, 'attachment.read', file);
    const second = await authority(f, r.projectAuthorityId, 'attachment.read', file);
    const commands = [await approval(f, first), await approval(f, second)];
    const outcomes = await Promise.allSettled(commands.map(input => approve(f, input)));
    const success = outcomes.filter(x => x.status === 'fulfilled');
    assert.equal(success.length, 1);
    changed(outcomes.find(x => x.status === 'rejected').reason);
    assert.deepEqual(await ids(f), [success[0].value.id]);
    assert.deepEqual(await counts(f), [2, 1, 1]);
  });

  test('approval cannot outrun a concurrent transfer or the withdrawal of the underlying read', async () => {
    for (const transition of ['transfer', 'revoke']) {
      const { f, r, input } = await scenario();
      const update = () => app.withWorkspace(f.ws, tx => tx.purchaseProject.update({
        where: { id: r.projectId }, data: { ownerMembershipId: f.zhou.membershipId, version: { increment: 1 } },
      }));
      const [issued, removed] = await Promise.allSettled([approve(f, input),
        transition === 'revoke' ? sharing.revoke(f, r.projectGrantId) : update()]);
      if (removed.status === 'rejected') throw removed.reason;
      if (issued.status === 'rejected') changed(issued.reason);
      assert.deepEqual(await visible(f), []);
      if (transition === 'transfer') {
        await app.withWorkspace(f.ws, tx => tx.purchaseProject.update({ where: { id: r.projectId },
          data: { ownerMembershipId: f.wang.membershipId, version: { increment: 1 } } }));
        assert.deepEqual(await catalog(f), empty);
      } else {
        await sharing.grant(f, r.projectAuthorityId);
      }
      assert.deepEqual(await ids(f), []);
    }
  });

  test('a failed audit rolls back the entire decision and identical retries can safely commit', async () => {
    const { f, input } = await scenario();
    async function fail(operation, work) {
      await query(`ALTER TABLE audit_log ADD CONSTRAINT fail_resource_audit
        CHECK(action<>'enterprise.resource.${operation}') NOT VALID`);
      try { await assert.rejects(work(), unavailable); }
      finally { await query('ALTER TABLE audit_log DROP CONSTRAINT fail_resource_audit'); }
    }
    await fail('approve', () => approve(f, input));
    assert.deepEqual(await counts(f), [1, 0, 0]);
    assert.deepEqual(await ids(f), []);
    const saved = await approve(f, input);
    assert.equal(saved.replayed, false);
    const body = command({ version: (await catalog(f)).grants[0].version });
    const remove = () => revoke(f, saved.id, body);
    await fail('revoke', remove);
    assert.deepEqual(await counts(f), [1, 1, 1]);
    assert.deepEqual(await ids(f), [saved.id]);
    assert.equal((await remove()).replayed, false);
    assert.deepEqual(await ids(f), []);
  });

  test('pausing and restoring any key appointment never restores a restricted decision', async () => {
    for (const key of ['chen', 'wang', 'li']) {
      const { f, input } = await scenario();
      const active = await approve(f, input);
      assert.deepEqual(await ids(f), [active.id]);
      const set = status => scoped(f.ws, () => query(
        'UPDATE membership SET status=$1 WHERE id=$2', [status, f[key].membershipId]));
      await set('paused');
      assert.deepEqual(await visible(f), []);
      await set('active');
      assert.deepEqual(await visible(f), []);
      const currentOwner = await f.login(f.chen);
      await assert.rejects(approve(f, input, currentOwner), forbidden);
    }
  });

  test('a job change and return reject an unused previous form and a formerly successful receipt', async () => {
    const { f, input, r } = await scenario();
    const saved = await approve(f, input);
    const other = await authority(f, r.projectAuthorityId, 'document.read', document(r));
    const earlier = await approval(f, other);
    await move(f, f.li, 'supervisor', null);
    await move(f, f.li, 'sales', null);
    assert.deepEqual(await ids(f), []);
    await sharing.grant(f, r.projectAuthorityId);
    await assert.rejects(approve(f, earlier), changed);
    await assert.rejects(approve(f, input), forbidden);
    await assert.rejects(access(await actor(f), 'project.export', saved.id), missing);
    await grant(f, other);
  });

});
