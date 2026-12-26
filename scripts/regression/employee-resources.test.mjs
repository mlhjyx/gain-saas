// The fixture uses the real role, session, authorization functions and private
// PostgreSQL database. The transport seam returns synthetic objects only.
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID as id } from 'node:crypto';
import { api, createResourceFixture } from './employee-resource-fixture.mjs';

const { EmployeeResourceAuthorityController } = api('./dist/tenant/employee-resource-authority.controller.js');
const { EmployeeResourcesController } = api('./dist/tenant/employee-resources.controller.js');
const { EmployeeResourcesService } = api('./dist/tenant/employee-resources.service.js');
const { employeeResourcePath } = api('./dist/tenant/tenant.guard.js');
const { EngineTokenSigner } = api('./dist/service/engine-token.signer.js');
const { engineDigest } = api('./dist/bff/discovery-dispatch-state.js');
const { lockFollowupProjection, projectFollowupDelivery } = api('./dist/followup/delivery-projection.js');
const { EmployeeFollowupsController } = api('./dist/tenant/employee-followups.controller.js');
const { decodeJwt, decodeProtectedHeader } = api('jose');
const digest = data => createHash('sha256').update(data).digest('hex');
const fx = createResourceFixture();
const base = '/api/employees/resources';
const tlsPath = '/api/internal/v1/employee-resource-authority';
const deny = (status, code) => error => error.getStatus?.() === status &&
  (!code || error.getResponse().error.code === code);
const missing = deny(404, 'NOT_FOUND');
const forbidden = deny(403);
const unavailable = deny(503, 'EMPLOYEE_RESOURCE_UNAVAILABLE');
const list = { limit: 25 };
const bytes = Buffer.from('synthetic document');
let app;
before(async () => { ({ app } = await fx.prepare()); });

async function fixture() {
  const f = await fx.workplace();
  const refs = await fx.resources(f);
  const { config } = f;
  config.R4_MTLS_PORT = 4242;
  const actor = async person => (await fx.request(f, await f.login(person), base)).tenant;
  const who = await actor(f.li);
  const signer = new EngineTokenSigner(config);
  await signer.init();
  const make = (db = app, settings = config) => new EmployeeResourcesService(db, settings, signer, {});
  const service = make();
  const controller = new EmployeeResourcesController(service);
  const authority = new EmployeeResourceAuthorityController(config, app);
  const doc = { companyId: refs.sellerCompanyId, documentId: id(), contentHash: digest(bytes), parseRevision: 3 };
  async function approve(action, fields, parent = refs.projectAuthorityId) {
    const source = await fx.authority(f, parent, action, fields);
    return fx.grant(f, source);
  }
  const callback = (check, cn = config.EMPLOYEE_RESOURCE_API_CLIENT_CN) =>
    authority.check({ originalUrl: tlsPath, socket: { localPort: 4242, authorized: true, encrypted: true,
      getPeerCertificate: () => ({ subject: { CN: cn } }) } }, check);
  return { f, config, actor, who, refs, signer, service, controller, make, authority, callback, doc, approve };
}

function transport(t, f, send) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.origin, f.config.ENGINE_ORIGIN);
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    const bearer = options.headers.authorization.slice('Bearer '.length);
    assert.equal(decodeProtectedHeader(bearer).typ, 'employee-resource-read+jwt');
    const { employeeResourceRead: claim, sub, workspace, exp, iat, roles } = decodeJwt(bearer);
    assert.deepEqual(roles, ['saas-resource-reader']);
    assert(exp - iat <= 15 && exp > iat);
    const check = { userId: sub, workspaceId: workspace, exp, claim };
    const response = await f.callback(check);
    assert.equal(response.allowed, true, response.code);
    assert.equal(response.complete, true);
    assert.equal(response.claim.requestId, claim.requestId);
    const { grantId, requestId, requestDigest, authorityRef, scopeVersion } = claim;
    const meta = { grantId, workspaceId: workspace, requestId, requestDigest,
      authorityRef, scopeVersion, validUntil: response.validUntil };
    calls.push({ url, options, check, response, meta });
    return send(calls.at(-1));
  });
  return calls;
}
const reply = (meta, data) => Response.json({ data, meta }, { headers: { 'Cache-Control': 'private, no-store' } });
const document = f => ({ documentId: f.doc.documentId, kind: 'pdf', mimeType: 'application/pdf',
  sizeBytes: bytes.length, parseRevision: f.doc.parseRevision });

test('only exact methods and registered resource paths pass the employee guard', () => {
  const key = id();
  for (const name of ['document','quote','attachment','export','run-summary','content','page/1']) {
    const route = base + '/' + key + '/' + name;
    assert(employeeResourcePath('GET', route));
    for (const variant of [route.toUpperCase(), route + '/', route + '/extra', route.replace(key, '%2f')]) {
      assert(!employeeResourcePath('GET', variant));
    }
    for (const method of ['HEAD','POST','DELETE','PATCH']) assert(!employeeResourcePath(method, route));
  }
  assert(employeeResourcePath('POST', base + '/' + key + '/evidence'));
  for (const name of ['evidence','page/01','page/0','page/10001','export-all','download-url','history']) {
    assert(!employeeResourcePath('GET', base + '/' + key + '/' + name));
  }
});

test('the resource directory exposes approval metadata for the current user only', async () => {
  const f = await fixture();
  assert.deepEqual((await f.service.list(f.who, list)).data.items, []);
  const a = await f.approve('document.read', f.doc);
  const b = await f.approve('document.ai', f.doc);
  const page = (await f.service.list(f.who, { limit: 1 })).data;
  const next = (await f.service.list(f.who, { limit: 1, cursor: page.nextCursor })).data;
  assert.equal(page.total, 2);
  assert.equal(next.nextCursor, null);
  assert.deepEqual([page.items[0].grantId, next.items[0].grantId], [a, b].sort());
  assert.deepEqual(Object.keys(page.items[0]).sort(), ['action','expiresAt','grantId','purpose','resourceId']);
  assert.deepEqual((await f.service.list(await f.actor(f.f.wang), list)).data.items, []);
  const req = { tenant: f.who, originalUrl: base, method: 'GET', headers: {} };
  for (const query of ['?cursor=x', '?action=project.export&action=document.read','?workspaceId=' + id(), '?limit=51']) {
    assert.throws(() => f.controller.list({ ...req, originalUrl: base + query }), deny(400));
  }
  await fx.revoke(f.f, a);
  assert.deepEqual((await f.service.list(f.who, list)).data.items.map(x => x.grantId), [b]);
  await assert.rejects(f.make(app, { ...f.config, EMPLOYEE_RESOURCE_ENABLED: false }).list(f.who, list), forbidden);
});

test('one approved export returns a fixed single row and cannot be fetched after revocation', async () => {
  const f = await fixture();
  const key = await f.approve('project.export', {});
  const r = await f.service.read(f.who, 'export', key);
  assert.equal(r.kind, 'buffer');
  assert.equal(r.filename, 'project-summary.csv');
  assert.equal(r.bytes.toString(), 'project_id,state,version\r\n' + f.refs.projectId + ',review,1\r\n');
  await assert.rejects(f.service.read(f.who, 'attachment', key), missing);
  await assert.rejects(f.service.read(await f.actor(f.f.wang), 'export', key), missing);
  await fx.sharing.revoke(f.f, f.refs.projectGrantId);
  await assert.rejects(f.service.read(f.who, 'export', key), missing);
});

test('a compatible engine reply is bound to the exact session, scope and material version', async t => {
  const f = await fixture();
  const key = await f.approve('document.read', f.doc);
  const calls = transport(t, f, ({ meta }) => reply(meta, document(f)));
  const read = await f.service.read(f.who, 'document', key);
  assert.deepEqual(read, { kind: 'json', data: document(f) });
  assert.equal(calls[0].url.pathname, '/api/v1/employee-resources/' + key + '/document');
  const { check, response } = calls[0];
  assert.deepEqual(response.target, { projectId: f.refs.projectId, ...f.doc });
  await assert.rejects(f.service.read(f.who, 'content', key), missing);
  await assert.rejects(f.service.read(f.who, 'evidence', key, { search: 'pump', limit: 1 }), missing);
  assert.equal(calls.length, 1);
  for (const name of ['actorKind','grantId','sessionRef','purpose','scopeVersion','membershipId','authorityRef']) {
    const altered = structuredClone(check);
    altered.claim[name] = id();
    if (name === 'purpose') altered.claim[name] = 'site';
    if (name === 'scopeVersion' || name === 'authorityRef') altered.claim[name] = 'a'.repeat(64);
    assert.equal((await f.callback(altered)).allowed, false, name);
  }
  for (const cn of ['another-api', f.config.EMPLOYEE_LEAD_API_CLIENT_CN]) await assert.rejects(f.callback(check, cn), forbidden);
  await assert.rejects(f.authority.check({ socket: {}, originalUrl: tlsPath }, check), deny(503));
  await fx.revoke(f.f, key);
  assert.equal((await f.callback(check)).allowed, false);
  await assert.rejects(f.service.read(f.who, 'document', key), missing);
  assert.equal(calls.length, 1);
});

test('withdrawal while the engine is returning the body records only the discarded decision', async t => {
  const f = await fixture();
  const key = await f.approve('document.read', f.doc);
  const calls = transport(t, f, async ({ meta }) => {
    await fx.revoke(f.f, key);
    return reply(meta, document(f));
  });
  await assert.rejects(f.service.read(f.who, 'document', key), missing);
  const records = await app.withWorkspace(f.f.ws, tx => tx.auditLog.findMany({
    where: { workspaceId: f.f.ws, action: { startsWith: 'employee.resource.read.' }, target: key },
    select: { action: true, detail: true },
  }));
  assert.equal(records.length, 1);
  assert.equal(records[0].action, 'employee.resource.read.discarded');
  assert.equal(records[0].detail.requestId, calls[0].meta.requestId);
});

test('earlier engines and surplus data never cause a fallback to broad routes', async t => {
  const f = await fixture();
  const key = await f.approve('document.read', f.doc);
  const responses = [
    () => Response.json({ message: 'old engine' }, { status: 404 }),
    meta => reply({ ...meta, grantId: id() }, document(f)),
    meta => reply(meta, { ...document(f), storageKey: 'private' }),
    meta => reply(meta, { ...document(f), parseRevision: 99 }),
    meta => Response.json({ data: document(f), meta }),
  ];
  const calls = transport(t, f, ({ meta }) => responses.shift()(meta));
  for (let i = 1; i <= 5; i++) {
    await assert.rejects(f.service.read(f.who, 'document', key), i === 4 ? deny(409) : unavailable);
    assert.equal(calls.length, i);
  }
  assert(calls.every(call => call.url.pathname.startsWith('/api/v1/employee-resources/')));
});

test('the approved document is independent of AI search, citation and file access', async t => {
  const f = await fixture();
  const ref = { claimId: id(), claimVersion: 3, evidenceId: id() };
  const key = await f.approve('document.ai', f.doc);
  const approved = { ...ref, statement: 'Approved sentence', quote: 'Approved sentence' };
  let item = approved;
  const calls = transport(t, f, ({ meta }) => reply(meta, { items: [item] }));
  const search = { search: 'impeller', limit: 1 };
  assert.deepEqual((await f.service.read(f.who, 'evidence', key, search)).data.items, [approved]);
  assert.equal(calls[0].options.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].options.body), search);
  await f.service.read(f.who, 'evidence', key, ref);
  assert.notEqual(calls[0].check.claim.requestDigest, calls[1].check.claim.requestDigest);
  item = { ...approved, claimVersion: 4 };
  await assert.rejects(f.service.read(f.who, 'evidence', key, ref), unavailable);
  await assert.rejects(f.service.read(f.who, 'content', key), missing);
  const req = { tenant: f.who, originalUrl: base + '/' + key + '/evidence', method: 'POST' };
  for (const bad of [{}, { ...search, limit: 200 }, { ...search, documentIds: [id()] },
    { ...ref, useAll: true }, { ...ref, claimVersion: 0 }]) {
    await assert.rejects(f.controller.evidence(req, key, bad), deny(400));
  }
  assert.equal(calls.length, 3);
});

test('a file is released only after matching its proof and actual bytes and rechecking the approval', async t => {
  const f = await fixture();
  const key = await f.approve('document.download', f.doc);
  let corrupt = false;
  const calls = transport(t, f, ({ meta }) => {
    const hash = digest(bytes), mime = 'application/pdf', size = bytes.length;
    const proof = digest(JSON.stringify([meta.requestId, meta.authorityRef, meta.scopeVersion, meta.requestDigest,
      meta.grantId, meta.workspaceId, meta.validUntil, hash, mime, size]));
    return new Response(corrupt ? Buffer.alloc(size) : bytes, { headers: {
      'content-type': 'application/octet-stream', 'cache-control': 'private, no-store',
      'content-length': String(size), 'x-employee-mime': mime, 'x-employee-proof': proof,
      'x-employee-sha256': hash, 'x-employee-until': meta.validUntil,
    } });
  });
  const file = await f.service.read(f.who, 'content', key);
  assert.equal(file.kind, 'file');
  assert.equal(file.size, bytes.length);
  try {
    const read = Buffer.alloc(file.size);
    assert.equal((await file.handle.read(read, 0, read.length, 0)).bytesRead, read.length);
    assert.deepEqual(read, bytes);
  } finally {
    await file.handle.close();
  }
  corrupt = true;
  await assert.rejects(f.service.read(f.who, 'content', key), unavailable);
  await fx.revoke(f.f, key);
  await assert.rejects(f.service.read(f.who, 'content', key), missing);
  assert.equal(calls.length, 2);
});

test('a run with no confirmed plan cannot be upgraded to a verified result by an approval', async t => {
  const f = await fixture();
  const run = await fx.run(f.f, f.refs);
  const key = await f.approve('run.result', { taskRunId: run.taskRunId }, run.runAuthorityId);
  const calls = transport(t, f, () => { throw new Error('unexpected engine request'); });
  await assert.rejects(f.service.read(f.who, 'run-summary', key), missing);
  assert.equal(calls.length, 0);
});

test('a run with no current customer grants cannot disclose counts or a previous result', async t => {
  const f = await fixture();
  const { taskId, icpId } = f.refs;
  const { runAuthorityId, taskGrantId } = await fx.run(f.f, f.refs);
  // A dispatch snapshot is immutable, including in the fixture. Insert a
  // second attempt with its own original confirmation and digest.
  const run = { taskRunId: id(), engineRunId: id(), planId: id(), attemptKey: id() };
  const confirmed = { attemptId: run.attemptKey, taskRef: { taskId, taskRunId: run.taskRunId }, confirmationId: id() };
  const snapshot = { workspaceId: f.f.ws, requestedBy: f.f.wang.userId, planId: run.planId, planIcpId: icpId, body: confirmed };
  const createdAt = new Date();
  await app.withWorkspace(f.f.ws, tx => tx.taskRun.create({ data: {
    id: run.taskRunId, workspaceId: f.f.ws, taskId, requestedBy: f.f.wang.userId, attempt: 2, status: 'DONE',
    engineRunId: run.engineRunId, planId: run.planId, attemptKey: run.attemptKey,
    createdAt, startedAt: createdAt, finishedAt: createdAt, dispatchState: 'CONFIRMED', dispatchVersion: 3,
    dispatchSnapshot: snapshot, engineRequestSha256: engineDigest(f.f.ws, f.f.wang.userId, run.planId, confirmed),
  } }));
  const key = await f.approve('run.result', { taskRunId: run.taskRunId }, runAuthorityId);
  let result = { state: 'hidden', visibleCount: null };
  const calls = transport(t, f, ({ meta }) => reply(meta, result));
  assert.deepEqual((await f.service.read(f.who, 'run-summary', key)).data, result);
  assert.deepEqual(calls[0].response.rows, []);
  assert.equal(calls[0].response.target.taskRunId, run.taskRunId);
  assert.equal(calls[0].response.target.confirmationId, confirmed.confirmationId);
  for (const state of [{ state: 'has_result', visibleCount: 1 }, { state: 'empty_result', visibleCount: 0 },
    { state: 'hidden', visibleCount: 0 }, { state: 'not_checked', visibleCount: null }]) {
    result = state;
    await assert.rejects(f.service.read(f.who, 'run-summary', key), unavailable);
  }
  await fx.sharing.revoke(f.f, taskGrantId);
  await assert.rejects(f.service.read(f.who, 'run-summary', key), missing);
  assert.equal(calls.length, 5);
});

test('an event-projected follow-up cannot be approved until its seller is known', async () => {
  const fixtureData = await fixture();
  const { f, refs } = fixtureData;
  const workspaceId = f.ws, icpId = id(), buyer = id(), leadId = id();
  const { engagementId, deliveryId } = await app.withWorkspace(workspaceId, async tx => {
    await lockFollowupProjection(tx, workspaceId);
    const event = await tx.qualifiedLead.create({ data: { workspaceId, leadId, icpId, eventId: id(),
      snapshot: { workspace_id: workspaceId, lead_id: leadId, icp_id: icpId, icp_version: 1, snapshot_version: 2,
        valid_until: new Date(Date.now() + 7200000).toISOString(), evidence_digest: digest(leadId),
        company_ref: { canonical_company_id: buyer, name: 'Projected company', domain: 'buyer.example.invalid' },
        suppression_state: 'none', contact_refresh_revision: 1, contact_refs: [] },
    } });
    assert.equal(await projectFollowupDelivery(tx, event), 'created');
    const delivery = await tx.followupDelivery.findUniqueOrThrow({
      where: { workspaceId_qualifiedLeadId: { workspaceId, qualifiedLeadId: event.id } },
    });
    const engagement = await tx.followupEngagement.update({ where: { id: delivery.engagementId },
      data: { ownerMembershipId: f.wang.membershipId, version: { increment: 1 } },
      select: { id: true, sellerCompanyId: true } });
    assert.equal(engagement.sellerCompanyId, null);
    return { engagementId: engagement.id, deliveryId: delivery.id };
  });
  const authorityId = await fx.sharing.authority(f, 'followup.read', engagementId);
  // The same employee owns another, fully resolved engagement. Its evidence
  // must never be usable on the unbound one, even within one catalog page.
  const sibling = await fx.sharing.authority(f, 'followup.read', refs.engagementId);
  assert.notEqual(engagementId, refs.engagementId);
  // Even a caller who held the exact source ID and version may not convert
  // an unresolved seller into a usable approval.
  const [entry] = await app.withWorkspace(workspaceId, tx => tx.$queryRaw`
    SELECT version FROM public.app_employee_share_catalog(${f.chen.userId}::uuid,${f.leader.claims.jti}::text)
    WHERE authority_id=${authorityId}::uuid`);
  assert(entry);
  const eligible = (await fx.sharing.catalog(f)).authorities;
  assert(eligible.some(item => item.id === sibling));
  assert(!eligible.some(item => item.id === authorityId));
  const siblingGrant = await fx.sharing.grant(f, sibling);
  await assert.rejects(fx.sharing.approve(f, { requestId: id(), reason: 'Unresolved seller',
    memberVersion: await fx.memberVersion(f, f.li), membershipId: f.li.membershipId,
    authorityId, version: entry.version, expiresAt: f.grantExpiry }), deny(409, 'SHARING_CHANGED'));
  assert(!(await fx.sharing.visible(f)).some(g => g.resource_id === engagementId));
  assert((await fx.sharing.visible(f)).some(g => g.grant_id === siblingGrant && g.resource_id === refs.engagementId));
  await app.withWorkspace(workspaceId, tx => tx.purchaseSource.create({ data: {
    workspaceId, sellerCompanyId: refs.sellerCompanyId, kind: 'delivery', origin: 'delivery', account: 'fixture',
    externalId: deliveryId, digest: digest(deliveryId), summary: 'Linked delivery', deliveryId, occurredAt: new Date(),
  } }));
  await fx.sharing.grant(f, authorityId);
  const session = await f.login(f.li);
  const req = await fx.request(f, session, '/api/employees/followups/' + engagementId);
  const followups = new EmployeeFollowupsController(app, f.config);
  assert.equal((await followups.detail(req, engagementId)).data.id, engagementId);
});

for (const loss of ['opt-out', 'source unlinked']) {
  test('replaying a follow-up approval rechecks current evidence after ' + loss, async () => {
    const { f, refs } = await fixture();
    const { engagementId, buyerCompanyId, projectId, deliveryId, sellerCompanyId } = refs;
    const workspaceId = f.ws;
    const sourceId = id();
    if (loss === 'source unlinked') {
      await app.withWorkspace(workspaceId, async tx => {
        await tx.purchaseSource.create({ data: {
          id: sourceId, workspaceId, sellerCompanyId, kind: 'delivery', origin: 'delivery', account: 'fixture',
          externalId: deliveryId, digest: digest(deliveryId), summary: 'Synthetic delivery', deliveryId,
          occurredAt: new Date(),
        } });
        await tx.purchaseLink.create({ data: { workspaceId, projectId, sourceId } });
      });
    }
    const authorityId = await fx.sharing.authority(f, 'followup.read', engagementId);
    const input = await fx.sharing.approval(f, authorityId);
    const { id: grantId } = await fx.sharing.approve(f, input);
    const replay = () => fx.sharing.approve(f, input);
    const approvals = () => app.withWorkspace(workspaceId, tx => tx.auditLog.count({
      where: { workspaceId, action: 'enterprise.sharing.approve', target: grantId },
    }));
    const current = new EmployeeFollowupsController(app, f.config);
    const reader = await f.login(f.li);
    const detail = async () => current.detail(
      await fx.request(f, reader, '/api/employees/followups/' + engagementId), engagementId,
    );
    assert.equal((await detail()).data.id, engagementId);
    assert.deepEqual(await replay(), { id: grantId, replayed: true });
    assert.equal(await approvals(), 1);
    await app.withWorkspace(workspaceId, async tx => {
      if (loss === 'opt-out') {
        await tx.outreachConsent.create({ data: {
          workspaceId, contactRef: buyerCompanyId, channel: 'email', status: 'OPT_OUT',
          source: 'synthetic', lawfulBasis: 'withdrawn',
        } });
      } else {
        const changed = await tx.purchaseLink.updateMany({
          where: { workspaceId, projectId, sourceId, active: true }, data: { active: false },
        });
        assert.equal(changed.count, 1);
      }
    });
    const view = await fx.sharing.catalog(f);
    assert(!view.authorities.some(row => row.id === authorityId));
    assert(view.grants.some(row => row.id === grantId));
    await assert.rejects(detail(), missing);
    await assert.rejects(replay(), deny(409, 'SHARING_CHANGED'));
    assert.equal(await approvals(), 1);
    assert.equal((await fx.sharing.revoke(f, grantId)).id, grantId);
    assert(!(await fx.sharing.visible(f)).some(row => row.grant_id === grantId));
  });
}

test('the dedicated role is never issued by the generic signer or extended by clock tolerance', async () => {
  const f = await fixture();
  await assert.rejects(f.signer.mint({
    workspaceId: f.f.ws, subjectId: f.who.userId, roles: ['saas-resource-reader'],
  }), /RESOURCE_CLAIM_REQUIRED/u);
  const now = Math.floor(Date.now() / 1000);
  const claim = {
    v: 1, actorKind: 'employee', enterpriseId: id(), membershipId: f.f.li.membershipId, sessionRef: id(),
    grantId: id(), authorityRef: 'a'.repeat(64), scopeVersion: 'b'.repeat(64), action: 'document.read',
    purpose: 'email', requestId: id(), requestDigest: 'c'.repeat(64), issuedAt: now,
  };
  const check = { userId: f.who.userId, workspaceId: f.f.ws, claim, exp: now + 15 };
  for (const altered of [{ ...check, exp: now + 16 }, { ...check, exp: now },
    { ...check, claim: { ...claim, purpose: 'run' } }, { ...check, claim: { ...claim, issuedAt: now + 2 } }]) {
    await assert.rejects(f.signer.mintEmployeeResource(altered));
  }
});
