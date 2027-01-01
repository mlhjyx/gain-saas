// P2
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const api = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const { Prisma } = api('@prisma/client');
const { loadConfig } = api('./dist/config/configuration.js');
const {
  CustomerReadError, employeeRouteEnabled, issueCustomerAccess,
} = api('./dist/tenant/employee-customer-access.js');
const { EmployeeCustomerAuthorityController } = api('./dist/tenant/employee-customer-authority.controller.js');

const id = randomUUID;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const now = () => Math.floor(Date.now() / 1000);
const employee = 'employee.customer';
const legacy = 'legacy.assigned-draft';
const query = { purpose: employee, action: 'query' };
const denied = (reason, status) => error => error instanceof CustomerReadError &&
  error.getResponse().error.code === reason && error.getStatus() === status;
const changed = denied('CUSTOMER_VIEW_CHANGED', 409);
const unavailable = denied('CUSTOMER_READ_UNAVAILABLE', 503);
const actionDenied = denied('CUSTOMER_ACTION_DENIED', 403);
const authRequired = denied('AUTH_REQUIRED', 401);
const pending = denied('COMPANY_ACCESS_PENDING', 403);
const notFound = denied('NOT_FOUND', 404);

function source(workspaceId, ownerId) {
  const leadId = id(), buyerCompanyId = id(), icpId = id(), contactId = id();
  const validUntil = new Date(Date.now() + 3600000);
  const evidenceDigest = hash(id());
  return {
    leadId, buyerCompanyId, icpId, ownerId, sellerId: id(), engagementId: id(), engagementVersion: 3,
    revision: id(), deliveryId: id(), qualifiedLeadId: id(), qualificationEventId: id(),
    validUntil, deliveredAt: new Date(Date.now() - 60000), snapshotVersion: 2,
    evidenceDigest, icpVersion: 5, contactRevision: 2,
    snapshot: {
      workspace_id: workspaceId, lead_id: leadId, icp_id: icpId, icp_version: 5,
      company_ref: { canonical_company_id: buyerCompanyId, name: 'Buyer', domain: 'buyer.test' },
      snapshot_version: 2, contact_refresh_revision: 2, evidence_digest: evidenceDigest,
      valid_until: validUntil.toISOString(),
      contact_refs: [{ contact_id: contactId, personal_data: true, has_verified_contact_point: true }],
    },
  };
}

function anotherDelivery(row) {
  return { ...structuredClone(row), deliveryId: id(), qualifiedLeadId: id(), qualificationEventId: id() };
}

// Emulate rows returned by PostgreSQL, not the decision. The production projection,
// grants, grouping, binding and expiry checks run over a fresh copy on each read.
// Catalog, RLS and trigger behavior are separate database integration checks.
function fixture(useLegacy = false) {
  const workspaceId = id(), userId = id(), membershipId = id(), client = 'engine-' + id();
  const who = { workspaceId, userId, jti: id(), exp: now() + 600, role: 'member',
    identityOnly: !useLegacy, onboardingCompleted: true };
  const originalJti = who.jti;
  const config = {
    FOLLOWUP_ENGAGEMENTS_ENABLED: true, EMPLOYEE_CUSTOMER_READ_ENABLED: !useLegacy,
    EMPLOYEE_CUSTOMER_WORKSPACES: useLegacy ? [] : [workspaceId],
    EMPLOYEE_ASSIGNED_DRAFT_WORKSPACES: useLegacy ? [workspaceId] : [],
    EMPLOYEE_LEAD_API_CLIENT_CN: client, R4_MTLS_PORT: 4850, ENGINE_ORIGIN: 'https://engine.invalid',
  };
  const identity = {
    membershipId, enterpriseId: useLegacy ? null : id(), sessionRef: id(), role: 'member', position: 'sales',
    verified: !useLegacy, policy: !useLegacy, activated: !useLegacy, continuity: id(),
    deadline: new Date(Date.now() + 600000),
  };
  const first = source(workspaceId, membershipId);
  const state = {
    config, who, identity, first, rows: [first], ready: true, active: true, revoked: false,
    grants: ['customer.read', 'delivery.read', 'contact.read'].map(action =>
      ({ action, scope: 'self', id: id(), expiresAt: new Date(Date.now() + 600000) })),
    transactions: [], audits: [], open: 0,
  };
  const db = {
    async withWorkspace(ws, fn, options) {
      const steps = [];
      state.transactions.push({ ws, options, steps });
      state.open++;
      const tx = {
        async $executeRaw() {},
        async $queryRaw(strings, ...values) {
          const sql = Prisma.sql(strings, ...values);
          if (sql.text.includes('FROM public.membership m') && sql.text.includes('FOR SHARE OF m,u,w')) {
            steps.push('member');
            return state.active && sql.values.includes(userId) && sql.values.includes(workspaceId)
              ? [{ id: membershipId }] : [];
          }
          if (sql.text.includes('FROM public.session s')) {
            steps.push('session');
            return !state.revoked && (sql.values.includes(originalJti) || sql.values.includes(identity.sessionRef))
              ? [structuredClone(identity)] : [];
          }
          if (sql.text.includes('FROM pg_catalog.pg_class')) {
            steps.push('schema');
            return [{ ready: state.ready }];
          }
          if (sql.text.includes('FROM public.app_employee_authority()')) {
            steps.push('grants');
            return structuredClone(state.grants);
          }
          if (sql.text.includes('FROM public.followup_delivery d') && sql.text.includes('JOIN public.qualified_lead q')) {
            state.visibleSourcesSql = sql.text;
            steps.push('sources');
            return structuredClone(state.rows);
          }
          if (sql.text.includes('bounceAddressKey')) return [];
          if (sql.text.includes('AS context_ok')) {
            steps.push('suppression');
            if (state.lookupFailed) throw new Error('lookup unavailable');
            return [{ context_ok: true, blocked: state.blocked, pending: false }];
          }
          assert.fail('unexpected database query');
        },
        outreachConsent: { findFirst: async () => state.optOut ? { status: 'OPT_OUT' } : null },
        outreachRecipientReview: { findMany: async () => [] },
        auditLog: { async create({ data }) {
          steps.push('audit');
          if (state.auditFailed) throw new Error('audit unavailable');
          state.audits.push(data);
          return { id: id() };
        } },
      };
      try { return await fn(tx); } finally { state.open--; }
    },
  };
  const request = { originalUrl: '/api/internal/v1/employee-lead-authority', socket: {
    encrypted: true, authorized: true, localPort: config.R4_MTLS_PORT,
    getPeerCertificate: () => ({ subject: { CN: client } }),
  } };
  const controller = new EmployeeCustomerAuthorityController(config, db);
  return Object.assign(state, {
    db, request, controller,
    issue: intent => issueCustomerAccess(db, config, who, intent),
    check: check => controller.check(request, check),
  });
}

function intentFor(f, action, purpose = employee) {
  const { leadId, qualifiedLeadId } = f.first;
  return { purpose, action, ...(action !== 'query' && { leadId }),
    ...(['delivery', 'candidates', 'company-check', 'verify'].includes(action) && { qualifiedLeadId }) };
}

async function prepare(f, intent = query) {
  const decision = await f.issue(intent);
  const { enterpriseId, membershipId, sessionRef, authorityRef, target } = decision;
  const { userId, workspaceId } = f.who;
  const { action, purpose } = intent;
  const issuedAt = now();
  const check = { userId, workspaceId, exp: issuedAt + 15, claim: {
    v: 1, actorKind: 'employee', enterpriseId, membershipId, sessionRef, authorityRef,
    action, purpose, fieldProfile: action, requestId: id(), issuedAt, requestDigest: hash(id()),
    ...(target && { target }),
  } };
  return { check, decision };
}

function freshTransactions(f) {
  for (const { ws, options } of f.transactions) {
    assert.equal(ws, f.who.workspaceId);
    assert.equal(options?.requireTopLevel, true);
    assert.equal(options?.isolationLevel, 'ReadCommitted');
  }
}

test('P2 both routes default closed and require distinct explicit workspace lists', () => {
  const defaults = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'unused', SESSION_SECRET: id(),
    ENGINE_JWT_PRIVATE_KEY: id(), ENGINE_JWT_KEY_ID: id(), ENGINE_JWT_ISSUER: 'synthetic',
  });
  assert.equal(defaults.EMPLOYEE_CUSTOMER_READ_ENABLED, false);
  assert.deepEqual(defaults.EMPLOYEE_CUSTOMER_WORKSPACES, []);
  assert.deepEqual(defaults.EMPLOYEE_ASSIGNED_DRAFT_WORKSPACES, []);
  for (const useLegacy of [false, true]) {
    const { config, who: { workspaceId: ws } } = fixture(useLegacy);
    assert.equal(employeeRouteEnabled(config, ws, employee), !useLegacy);
    assert.equal(employeeRouteEnabled(config, ws, legacy), useLegacy);
    for (const purpose of [employee, legacy]) {
      assert.equal(employeeRouteEnabled(defaults, ws, purpose), false);
      assert.equal(employeeRouteEnabled(config, id(), purpose), false);
      assert.equal(employeeRouteEnabled({ ...config, FOLLOWUP_ENGAGEMENTS_ENABLED: false }, ws, purpose), false);
      assert.equal(employeeRouteEnabled({ ...config, EMPLOYEE_CUSTOMER_WORKSPACES: [ws],
        EMPLOYEE_ASSIGNED_DRAFT_WORKSPACES: [ws] }, ws, purpose), false);
    }
  }
});

test('P2 unverified employment, missing policy, unavailable schema and service actors fail before sources', async () => {
  for (const [mutate, rejects] of [
    [f => { f.active = false; }, actionDenied],
    [f => { f.ready = false; }, unavailable],
    [f => { f.config.EMPLOYEE_CUSTOMER_READ_ENABLED = false; }, pending],
    [f => { f.identity.enterpriseId = null; }, pending],
    [f => { f.identity.policy = false; }, pending],
    [f => { f.identity.activated = false; }, pending],
    [f => { f.identity.verified = false; }, pending],
    [f => { f.who.senderActor = { kind: 'service' }; }, authRequired],
    [f => { delete f.who.jti; }, authRequired],
    [f => { f.who.jti = id(); }, authRequired],
    [f => { f.who.initialExp = now() - 1; }, authRequired],
    [f => { f.revoked = true; }, authRequired],
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.issue(intentFor(f, 'detail')), rejects);
    assert.ok(!f.transactions.some(t => t.steps.includes('sources')));
  }
  const f = fixture();
  f.who.initialExp = now() + 30;
  assert.equal((await f.issue(query)).deadline, f.who.initialExp * 1000);
});

test('P2 legacy assignment cannot substitute for enterprise policy or an administrator', async () => {
  const f = fixture(true);
  const intent = intentFor(f, 'legacy-handoff', legacy);
  assert.equal((await f.issue(intent)).enterpriseId, null);
  await assert.rejects(f.issue(query), pending);
  for (const flag of ['policy', 'activated']) {
    f.identity[flag] = true;
    await assert.rejects(f.issue(intent), actionDenied);
    f.identity[flag] = false;
  }
  f.identity.role = f.who.role = 'admin';
  await assert.rejects(f.issue(intent), actionDenied);
});

test('P2 each contact permission is required, summary-only grants omit delivery references', async () => {
  for (const action of ['customer.read', 'delivery.read', 'contact.read']) {
    const f = fixture();
    f.grants = f.grants.filter(g => g.action !== action);
    await assert.rejects(f.issue(intentFor(f, 'candidates')), actionDenied);
  }
  const f = fixture();
  f.grants = [f.grants[0]];
  await assert.rejects(f.issue(intentFor(f, 'delivery')), actionDenied);
  assert.equal(Object.hasOwn((await f.issue(intentFor(f, 'detail'))).rows[0], 'deliveries'), false);
  f.grants.push({ ...f.grants[0], id: id() });
  await assert.rejects(f.issue(query), actionDenied);
});

test('P2 T1 skips list enumeration, T2 binds all visible relationships and no session credential', async () => {
  const f = fixture();
  const { check, decision } = await prepare(f);
  assert.deepEqual(decision.rows, []);
  assert.ok(!f.transactions[0].steps.includes('sources'));
  const second = { ...source(f.who.workspaceId, f.identity.membershipId), sellerId: null };
  f.rows.push(anotherDelivery(f.first), second);
  const result = await f.check(check);
  const { requestId, requestDigest, membershipId, sessionRef, authorityRef } = check.claim;
  const relation = ({ leadId, buyerCompanyId, icpId, sellerId }) => ({
    leadId, buyerCompanyId, icpId, expectedSellerId: sellerId, sellerBinding: sellerId ? 'exact' : 'resolveFromIcp',
  });
  assert.match(result.scopeVersion, /^[a-f0-9]{64}$/);
  assert.deepEqual(result, {
    allowed: true, complete: true, requestId, requestDigest, membershipId, sessionRef, authorityRef,
    workspaceId: f.who.workspaceId, action: 'query', purpose: employee, fieldProfile: 'query',
    validUntil: new Date(check.exp * 1000).toISOString(), scopeVersion: result.scopeVersion,
    rows: [relation(f.first), relation(second)],
  });
  assert.notEqual(result.sessionRef, f.who.jti);
  assert.equal(f.transactions.length, 2);
  freshTransactions(f);
  f.rows = [];
  const empty = await f.check(check);
  assert.equal(empty.allowed, true);
  assert.deepEqual(empty.rows, []);
  assert.notEqual(empty.scopeVersion, result.scopeVersion);
});

test('P2 T2 requires the configured API peer and exact internal path before opening a transaction', async () => {
  const f = fixture();
  const { check } = await prepare(f);
  for (const [socket, status] of [
    [{ encrypted: false }, 503], [{ authorized: false }, 403], [{ localPort: 4851 }, 403],
    [{ getPeerCertificate: () => ({ subject: { CN: 'worker' } }) }, 403],
  ]) {
    await assert.rejects(f.controller.check({ ...f.request, socket: { ...f.request.socket, ...socket } }, check),
      error => error.getStatus() === status);
  }
  await assert.rejects(f.controller.check({ ...f.request, originalUrl: f.request.originalUrl + '?expand=all' }, check),
    error => error.getStatus() === 403);
  delete f.config.EMPLOYEE_LEAD_API_CLIENT_CN;
  await assert.rejects(f.check(check), error => error.getStatus() === 403);
  assert.equal(f.transactions.length, 1);
});

test('P2 T2 rejects changed actor, request shape, time, authorization and delivery target individually', async () => {
  const f = fixture();
  const { check } = await prepare(f, intentFor(f, 'candidates'));
  const { claim } = check;
  const [contact] = f.first.snapshot.contact_refs;
  assert.deepEqual((await f.check(check)).rows[0].contactIds, [contact.contact_id]);
  assert.equal(claim.target.contactSetDigest, hash([contact.contact_id]));
  const invalid = 'CUSTOMER_ACTION_DENIED', stale = 'CUSTOMER_VIEW_CHANGED';
  for (const [patch, code] of [
    [{ v: 2 }, invalid], [{ actorKind: 'service' }, invalid], [{ fieldProfile: 'query' }, invalid],
    [{ action: 'query', fieldProfile: 'query' }, invalid], [{ purpose: legacy }, invalid],
    [{ extra: true }, invalid], [{ enterpriseId: null }, invalid], [{ requestDigest: 'x' }, invalid],
    [{ enterpriseId: id() }, stale], [{ membershipId: id() }, stale], [{ sessionRef: id() }, 'AUTH_REQUIRED'],
    [{ authorityRef: hash(id()) }, stale], [{ issuedAt: now() + 60 }, 'AUTH_REQUIRED'],
  ]) {
    assert.deepEqual(await f.check({ ...check, claim: { ...claim, ...patch } }), { allowed: false, code });
  }
  for (const [field, value] of Object.entries({
    buyerCompanyId: id(), icpId: id(), deliveryId: id(), qualificationEventId: id(),
    contactRevision: 8, engagementVersion: 4, contactSetDigest: hash([]),
    leadId: id(), engagementId: id(), qualifiedLeadId: id(),
  })) {
    const target = { ...claim.target, [field]: value };
    const code = ['leadId', 'engagementId', 'qualifiedLeadId'].includes(field) ? 'NOT_FOUND' : stale;
    assert.deepEqual(await f.check({ ...check, claim: { ...claim, target } }), { allowed: false, code }, field);
  }
  for (const exp of [claim.issuedAt + 16, now()]) {
    assert.deepEqual(await f.check({ ...check, exp }), { allowed: false, code: 'AUTH_REQUIRED' });
  }
  for (const patch of [{ workspaceId: id() }, { userId: id() }, { extra: true }]) {
    assert.deepEqual(await f.check({ ...check, ...patch }), { allowed: false, code: invalid });
  }
  f.grants[2].id = id();
  assert.deepEqual(await f.check(check), { allowed: false, code: stale });
  f.grants.pop();
  assert.deepEqual(await f.check(check), { allowed: false, code: invalid });
  f.revoked = true;
  assert.deepEqual(await f.check(check), { allowed: false, code: 'AUTH_REQUIRED' });
});

test('P2 conflicting snapshot, seller or engagement cannot supply a delivery for another relationship', async () => {
  for (const mutate of [
    f => { f.first.snapshot.workspace_id = id(); },
    f => { f.first.snapshot.company_ref.canonical_company_id = id(); },
    f => { f.first.snapshot.icp_id = id(); },
    f => { f.first.snapshot.contact_refresh_revision++; },
    f => { f.first.snapshot.evidence_digest = hash(id()); },
    f => { f.rows.push({ ...anotherDelivery(f.first), sellerId: id() }); },
    f => { f.rows.push({ ...anotherDelivery(f.first), engagementId: id() }); },
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.issue(intentFor(f, 'detail')), notFound);
  }
});
test('P2 seller proof and the last unlink are evaluated before returning a delivery', async () => {
  const f = fixture();
  const first = await f.issue(intentFor(f, 'candidates'));
  assert.equal(first.target.qualifiedLeadId, f.first.qualifiedLeadId);
  // The database suite covers actual row combinations. Here we also catch
  // accidental removal of the history check from the production SQL.
  assert.match(f.visibleSourcesSql, /FROM public\.purchase_source s/);
  assert.match(f.visibleSourcesSql, /LEFT JOIN public\.purchase_link l [^\n]+ AND l\.active/);
  assert.match(f.visibleSourcesSql, /prior\.source_id=s\.id/);
  assert.match(f.visibleSourcesSql, /l\.seller_company_id=p\.seller_company_id/);
  assert.match(f.visibleSourcesSql, /d\.id<>ALL\(p\.detached_deliveries\)/);
  f.rows = [];
  await assert.rejects(f.issue(intentFor(f, 'candidates')), notFound);
});
// P3
import { generateKeyPairSync, randomBytes } from 'node:crypto';

const { jwtVerify } = api('jose');
const { EngineTokenSigner, OPS_ENGINE_WORKSPACE } = api('./dist/service/engine-token.signer.js');
const { recheckCustomer, freshCustomerRead } = api('./dist/tenant/employee-customer-access.js');
const { PiiCryptoService } = api('./dist/shared/pii-crypto.service.js');
const { validateEmployeeLeadResponse, readWithBinding } = api('./dist/bff/employee-lead-read.js');
const mismatch = denied('CUSTOMER_CONTRACT_MISMATCH', 502);
const deliveryV2 = 'application/vnd.gainos.employee-delivery.v2+json';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const signer = new EngineTokenSigner({
  ENGINE_JWT_KEY_ID: 'synthetic', ENGINE_JWT_ISSUER: 'saas-test', ENGINE_JWT_AUDIENCE: 'engine-test',
  ENGINE_JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }),
});
await signer.init();
const pii = new PiiCryptoService({ PII_ENCRYPTION_KEY: randomBytes(32).toString('hex') });
const verifyRead = token => jwtVerify(token, publicKey, {
  algorithms: ['RS256'], typ: 'employee-lead-read+jwt', issuer: 'saas-test', audience: 'engine-test',
});
const orderVersion = hash(id());
const company = { companyName: 'Buyer', domain: 'buyer.test', country: 'CA' };
function summary({ leadId, icpId, buyerCompanyId }) {
  return { leadId, icpId, buyerCompanyId, ...company, queue: 'recommended', status: 'QUALIFIED' };
}
function listing(rows, totalLeads = rows.length, nextAfterLeadId = null) {
  return { items: rows.map(summary), totalLeads, totalBuyers: totalLeads, nextAfterLeadId,
    byQueue: { recommended: totalLeads, needs_review: 0, rejected: 0, suppressed: 0, sanctions_hold: 0 } };
}
const deliveryRef = d => ({
  qualifiedLeadId: d.qualifiedLeadId, deliveredAt: d.deliveredAt.toISOString(), validUntil: d.validUntil.toISOString(),
});
const point = f => ({
  contactId: f.first.snapshot.contact_refs[0].contact_id, contactPointId: id(),
  name: null, nameDerivedPendingReview: true, email: 'reader@buyer.test',
});
function reply(check, authority, data) {
  const { requestId, requestDigest, workspaceId, membershipId, authorityRef, action, purpose, fieldProfile,
    scopeVersion, validUntil } = authority;
  const extra = action === 'query' ? { orderVersion }
    : { resolvedSellerId: authority.rows[0].expectedSellerId ?? id(), target: check.claim.target };
  return { data, meta: { requestId, requestDigest, workspaceId, membershipId, authorityRef, action,
    purpose, fieldProfile, scopeVersion, validUntil, ...extra } };
}

// Only the transport is substituted. Pass the verified claim back to the real
// callback, then let each test change current facts between T2 and T4.
function transport(t, f, respond) {
  const calls = [];
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { payload } = await verifyRead(options.headers.authorization.slice(7));
    const check = { userId: payload.sub, workspaceId: payload.workspace, exp: payload.exp, claim: payload.employeeLeadRead };
    const call = { url, options, check, openAtFetch: f.open };
    calls.push(call);
    const authority = await f.check(check);
    call.authority = authority;
    assert.equal(authority.allowed, true);
    const result = respond(call);
    return result instanceof Response ? result : Response.json(reply(check, authority, result));
  });
  return { calls, restore: () => mock.mock.restore() };
}
function read(f, intent = query, page = intent.action === 'query' ? { limit: 20 } : undefined) {
  return readWithBinding(f.db, f.config, signer, f.who, intent, pii, page);
}

test('P3 real signature binds the original actor, single role, expiry and unique attempt', async () => {
  const f = fixture();
  const { check } = await prepare(f, intentFor(f, 'candidates'));
  const { payload, protectedHeader } = await verifyRead(await signer.mintEmployeeLeadRead(check));
  assert.deepEqual(protectedHeader, { alg: 'RS256', typ: 'employee-lead-read+jwt', kid: 'synthetic' });
  assert.deepEqual(payload, {
    iss: 'saas-test', aud: 'engine-test', sub: f.who.userId, workspace: f.who.workspaceId,
    jti: payload.jti, roles: ['saas-customer-reader'], iat: check.claim.issuedAt, exp: check.exp,
    employeeLeadRead: check.claim,
  });
  assert.ok(payload.jti && payload.jti !== f.who.jti);
  assert.notEqual((await verifyRead(await signer.mintEmployeeLeadRead(check))).payload.jti, payload.jti);
  await assert.rejects(signer.mint({ subjectId: f.who.userId, workspaceId: f.who.workspaceId,
    roles: ['saas-member', 'saas-customer-reader'] }), /CUSTOMER_CLAIM_REQUIRED/);
  for (const patch of [{ workspaceId: OPS_ENGINE_WORKSPACE }, { exp: now() },
    { exp: check.claim.issuedAt + 16 }, { claim: { ...check.claim, issuedAt: now() + 10 } }]) {
    await assert.rejects(signer.mintEmployeeLeadRead({ ...check, ...patch }), /CUSTOMER_READ_UNAVAILABLE/);
  }
});

test('P3 query digest covers normalized wire values, T4 opens a new top-level read and audits once', async t => {
  const f = fixture();
  const page = { q: 'Buyer + %', icpId: f.first.icpId, status: 'QUALIFIED', queue: 'recommended', limit: 1 };
  const data = listing(f.rows);
  const { calls } = transport(t, f, () => data);
  const result = await read(f, query, page);
  assert.deepEqual(result.data, data);
  assert.equal(calls.length, 1);
  const [{ url, options, check, openAtFetch }] = calls;
  assert.equal(openAtFetch, 0);
  assert.equal(url.pathname, '/api/v1/employee-leads');
  assert.deepEqual(Object.fromEntries(url.searchParams), { ...page, limit: '1' });
  assert.equal(options.method, 'GET');
  assert.equal(options.body, undefined);
  assert.equal(options.redirect, 'error');
  assert.equal(options.cache, 'no-store');
  assert.equal(check.claim.requestDigest, hash([1, 'query', 'GET', url.pathname, page.q, page.icpId,
    page.status, page.queue, 1, null, null]));
  assert.ok(!JSON.stringify(check.claim).includes(page.q));
  assert.equal(f.transactions.length, 3);
  freshTransactions(f);
  assert.deepEqual(f.transactions.map(t => t.steps.includes('sources')), [false, true, true]);
  assert.deepEqual(f.audits, [{
    realm: 'tenant', workspaceId: f.who.workspaceId, actorId: f.who.userId,
    action: 'employee.customer.read.granted', target: null,
    detail: { requestId: check.claim.requestId, action: 'query', purpose: employee,
      membershipId: f.identity.membershipId, count: 1 },
  }]);
});

test('P3 T4 discards the entire page after revocation, regrant, session replacement or off-page change', async t => {
  for (const [mutate, rejects] of [
    [f => { f.revoked = true; }, authRequired],
    [f => { f.identity.sessionRef = id(); }, authRequired],
    [f => { f.grants = []; }, actionDenied],
    [f => { f.grants[0].id = id(); }, changed],
    [f => { f.rows[1].revision = id(); }, changed],
    [f => { f.rows[1].engagementVersion += 2; }, changed],
    [f => { f.rows[1].ownerId = id(); }, changed],
    [f => { f.rows.pop(); }, changed],
    [f => { f.auditFailed = true; }, unavailable],
  ]) {
    const f = fixture();
    f.rows.push(source(f.who.workspaceId, f.identity.membershipId));
    const data = listing([f.first], 2, f.first.leadId);
    const { calls, restore } = transport(t, f, () => { mutate(f); return data; });
    await assert.rejects(read(f, query, { limit: 1 }), rejects);
    restore();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].authority.rows.length, 2);
    assert.equal(f.transactions.length, 4);
    freshTransactions(f);
    assert.ok(f.transactions[2].steps.includes('session'));
    assert.deepEqual(f.audits.map(a => a.action), f.auditFailed ? [] : ['employee.customer.read.discarded']);
  }
});

test('P3 only delivery actions negotiate C1 and permit a legacy JSON response without portals', async t => {
  const portal = { kind: 'supplier_portal', value: 'https://vendor.example/Buyer' };
  const form = { kind: 'contact_form', value: 'https://buyer.test/contact' };
  for (const action of ['delivery', 'company-check']) {
    for (const [contentType, companyChannels, rejects] of [
      [deliveryV2, [portal]],
      [deliveryV2 + '; charset=utf-8', [form, portal]],
      ['application/json', [form]],
      ['application/json; charset=UTF-8', [form, portal], mismatch],
      [deliveryV2 + '; charset=utf-16', [portal], mismatch],
      [deliveryV2 + '; charset=utf-8; extra=1', [portal], mismatch],
      ['application/vnd.gainos.employee-delivery.v3+json', [portal], mismatch],
    ]) {
      const f = fixture(action === 'company-check');
      const intent = intentFor(f, action, action === 'company-check' ? legacy : employee);
      const { leadId, qualifiedLeadId, validUntil } = f.first;
      const data = action === 'company-check' ? { companyChannels } : {
        leadId, qualifiedLeadId, ...company, validUntil: validUntil.toISOString(), companyChannels, publicRoles: [],
      };
      const { calls, restore } = transport(t, f, ({ check, authority }) =>
        Response.json(reply(check, authority, data), { headers: { 'content-type': contentType } }));
      const result = read(f, intent);
      if (rejects) await assert.rejects(result, rejects);
      else assert.deepEqual((await result).data, data);
      restore();
      assert.deepEqual(calls.map(call => call.options.headers.accept), [deliveryV2]);
      assert.deepEqual(f.audits.map(row => row.action),
        [rejects ? 'employee.customer.read.discarded' : 'employee.customer.read.granted']);
    }
  }
});

test('P3 vendor responses cannot authorize a different route or change JSON error semantics', async t => {
  for (const [action, status, contentType, rejects] of [
    ['candidates', 200, deliveryV2, mismatch],
    ['delivery', 404, deliveryV2, unavailable],
    ['delivery', 404, 'application/json', notFound],
    ['delivery', 201, deliveryV2, mismatch],
  ]) {
    const f = fixture();
    const { calls, restore } = transport(t, f, ({ check, authority }) =>
      Response.json(status === 404 ? { error: { code: 'EMPLOYEE_LEAD_NOT_FOUND' } }
        : reply(check, authority, { contacts: [] }), { status, headers: { 'content-type': contentType } }));
    await assert.rejects(read(f, intentFor(f, action)), rejects);
    restore();
    assert.deepEqual(calls.map(call => call.options.headers.accept), [action === 'delivery' ? deliveryV2 : 'application/json']);
    assert.deepEqual(f.audits.map(row => row.action), ['employee.customer.read.discarded']);
  }
});

test('P3 only a scoped missing resource maps to 404, missing routes and failed API authentication stay unavailable', async t => {
  for (const [status, code, rejects] of [
    [404, 'NOT_FOUND', unavailable], [404, undefined, unavailable],
    [404, 'EMPLOYEE_LEAD_NOT_FOUND', notFound], [401, 'TOKEN_INVALID', unavailable],
    [401, 'AUTH_REQUIRED', authRequired], [403, 'CUSTOMER_ACTION_DENIED', actionDenied],
    [409, 'CUSTOMER_VIEW_CHANGED', changed], [502, 'CUSTOMER_CONTRACT_MISMATCH', mismatch],
    [503, 'CUSTOMER_READ_UNAVAILABLE', unavailable],
  ]) {
    const f = fixture();
    const { calls, restore } = transport(t, f, () =>
      Response.json(code ? { error: { code, details: 'internal' } } : { message: 'route missing' }, { status }));
    await assert.rejects(read(f, intentFor(f, 'detail')), rejects);
    restore();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].authority.allowed, true);
    assert.deepEqual(f.audits.map(a => a.action), ['employee.customer.read.discarded']);
  }
});

async function responseCase(f, action, data, page) {
  const { check } = await prepare(f, intentFor(f, action));
  const authority = await f.check(check);
  const raw = reply(check, authority, data);
  const current = await f.db.withWorkspace(f.who.workspaceId, tx => recheckCustomer(tx, f.config, check), freshCustomerRead);
  const validate = input => validateEmployeeLeadResponse(input, check, current, page);
  assert.deepEqual(validate(raw).data, data);
  return { raw, validate };
}

test('P3 list validation rejects mismatched metadata, impossible counts, bad anchors and unbound rows', async () => {
  const f = fixture();
  f.rows.push(source(f.who.workspaceId, f.identity.membershipId));
  const data = listing([f.first], 2, f.first.leadId);
  const { raw, validate } = await responseCase(f, 'query', data, { limit: 1 });
  for (const [field, value] of Object.entries({
    requestId: id(), requestDigest: hash(id()), membershipId: id(), workspaceId: id(), authorityRef: hash(id()),
    action: 'detail', purpose: legacy, fieldProfile: 'detail', target: {}, resolvedSellerId: id(),
    orderVersion: null, validUntil: new Date(Date.now() + 120000).toISOString(),
    staleQualifiedLeadIds: [f.first.qualifiedLeadId], ownerId: id(),
  })) {
    assert.throws(() => validate({ ...raw, meta: { ...raw.meta, [field]: value } }), mismatch, field);
  }
  assert.throws(() => validate({ ...raw, meta: { ...raw.meta, scopeVersion: hash(id()) } }), changed);
  assert.throws(() => validate({ ...raw, meta: { ...raw.meta, validUntil: new Date(0).toISOString() } }), unavailable);
  for (const patch of [
    { totalLeads: 3 }, { totalBuyers: 0 }, { nextAfterLeadId: id() }, { nextAfterLeadId: null },
    { byQueue: { ...data.byQueue, recommended: 0, rejected: 2 } },
    { byQueue: { ...data.byQueue, hidden: 0 } }, { items: [] }, { items: f.rows.map(summary) },
    ...[{ leadId: id() }, { icpId: f.rows[1].icpId }, { buyerCompanyId: f.rows[1].buyerCompanyId },
      { recentDrafts: [] }].map(fields => ({ items: [{ ...data.items[0], ...fields }] })),
  ]) {
    assert.throws(() => validate({ ...raw, data: { ...data, ...patch } }), mismatch);
  }
});

test('P3 detail omissions require an exact, disjoint set of authorized stale delivery IDs', async () => {
  const f = fixture();
  f.rows.push(anotherDelivery(f.first));
  const data = { ...summary(f.first), deliveries: f.rows.map(deliveryRef) };
  const { raw, validate } = await responseCase(f, 'detail', data);
  const [first, second] = data.deliveries;
  const filtered = (deliveries, staleQualifiedLeadIds) => ({
    data: { ...data, deliveries }, meta: { ...raw.meta, staleQualifiedLeadIds },
  });
  assert.deepEqual(validate(filtered([first], [second.qualifiedLeadId])).data.deliveries, [first]);
  assert.deepEqual(validate(filtered([], [first.qualifiedLeadId, second.qualifiedLeadId])).data.deliveries, []);
  for (const bad of [
    { ...raw, data: { ...data, deliveries: [first] } },
    filtered([first], []), filtered([first], [id()]), filtered([first], [first.qualifiedLeadId]),
    filtered([first], [second.qualifiedLeadId, second.qualifiedLeadId]),
    filtered([], [second.qualifiedLeadId]), filtered([first, second], [second.qualifiedLeadId]),
    filtered([{ ...first, contactPoints: [] }], [second.qualifiedLeadId]),
    filtered([{ ...first, deliveredAt: new Date(0).toISOString() }], [second.qualifiedLeadId]),
    { ...raw, meta: { ...raw.meta, resolvedSellerId: id() } },
    { ...raw, meta: { ...raw.meta, target: { ...raw.meta.target, engagementVersion: 9 } } },
  ]) assert.throws(() => validate(bad), mismatch);
  f.grants = [f.grants[0]];
  const summaryOnly = await responseCase(f, 'detail', summary(f.first));
  assert.throws(() => summaryOnly.validate({ ...summaryOnly.raw, data }), mismatch);
  assert.throws(() => summaryOnly.validate({ ...summaryOnly.raw, meta: {
    ...summaryOnly.raw.meta, staleQualifiedLeadIds: [first.qualifiedLeadId],
  } }), mismatch);
});

test('P3 delivery and contact validation rejects nested additions and cross-object substitutions', async () => {
  const f = fixture();
  const data = {
    leadId: f.first.leadId, qualifiedLeadId: f.first.qualifiedLeadId, ...company,
    validUntil: f.first.validUntil.toISOString(), companyChannels: [{ kind: 'email', value: 'sales@buyer.test' }],
    publicRoles: [{ title: 'Buyer', department: null }],
  };
  const delivery = await responseCase(f, 'delivery', data);
  for (const patch of [
    { qualifiedLeadId: id() }, { leadId: id() }, { validUntil: null },
    { companyChannels: [{ ...data.companyChannels[0], sourceUrl: 'hidden' }] },
    { publicRoles: [{ ...data.publicRoles[0], name: 'hidden' }] },
    { companyChannels: [{ kind: 'contact_form', value: 'file:///hidden' }] },
    { companyChannels: [{ kind: 'email', value: 'malformed' }] },
  ]) assert.throws(() => delivery.validate({ ...delivery.raw, data: { ...data, ...patch } }), mismatch);
  const original = point(f);
  const candidates = await responseCase(f, 'candidates', { contacts: [original] });
  for (const contacts of [
    [original, original], [{ ...original, contactId: id() }], [{ ...original, name: 'unreviewed' }],
    [{ ...original, contactPoints: [] }], [{ ...original, email: '' }],
  ]) assert.throws(() => candidates.validate({ ...candidates.raw, data: { contacts } }), mismatch);
});

test('P3 T4 rechecks local restrictions and audit before releasing a personal point', async t => {
  for (const flag of ['allowed', 'optOut', 'blocked', 'lookupFailed', 'auditFailed']) {
    const f = fixture();
    const contact = point(f);
    const { calls, restore } = transport(t, f, () => {
      f[flag] = true;
      return { contacts: [contact] };
    });
    const result = read(f, intentFor(f, 'candidates'));
    if (flag.endsWith('Failed')) {
      await assert.rejects(result, unavailable);
      assert.ok(!f.audits.some(a => a.action === 'employee.customer.read.granted'));
    } else {
      assert.deepEqual((await result).data.contacts, flag === 'allowed' ? [contact] : []);
      assert.equal(f.audits[0].detail.count, flag === 'allowed' ? 1 : 0);
    }
    restore();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.pathname, '/api/v1/employee-leads/' + f.first.leadId + '/contacts');
    assert.equal(calls[0].url.search, '');
    assert.ok(!JSON.stringify(f.audits).includes(contact.email));
    assert.ok(!JSON.stringify(calls[0].check).includes(contact.email));
    assert.equal(f.transactions[2].steps.includes('suppression'), flag !== 'optOut');
  }
});
// P4
const { EngineHttp } = api('./dist/bff/engine-http.js');
const { verifyLeadHandoff } = api('./dist/followup/lead-handoff-verify.js');
const { readDraftHandoff } = api('./dist/followup/draft-source.js');
const { FollowupEngagementsController } = api('./dist/followup/engagements.controller.js');

test('P4 a closed legacy route yields no target hint, query or fallback for an ordinary member', async () => {
  const f = fixture(true);
  const never = () => assert.fail('a closed route must not use the database or engine');
  const db = { withWorkspace: never };
  const engine = { call: never, employeeLeadRead: never, legacyDeliveryOptions: never };
  const req = { tenant: f.who };
  const endpoints = [f.first.leadId, id()];
  for (const [settings, issue] of [
    [{ EMPLOYEE_ASSIGNED_DRAFT_WORKSPACES: [] }, 'unreceived'],
    [{ EMPLOYEE_CUSTOMER_WORKSPACES: [f.who.workspaceId] }, 'unreceived'],
    [{ FOLLOWUP_MESSAGE_LINKS_ENABLED: false }, 'disabled'],
  ]) {
    const handler = new FollowupEngagementsController(db,
      { ...f.config, FOLLOWUP_MESSAGE_LINKS_ENABLED: true, ...settings }, engine, pii);
    for (const lead of endpoints) {
      const { data } = await handler.verifyHandoff(req, lead);
      assert.deepEqual(data, { confirmed: false, suppressed: false, sanctionsHold: false,
        reason: issue === 'disabled' ? 'disabled' : 'not_found', lead: null });
      for (const selected of [undefined, f.first.qualifiedLeadId]) {
        const { data: handoff } = await handler.byLead(req, lead, selected);
        assert.equal(handoff.issue, issue);
        assert.deepEqual(handoff.options, []);
        assert.deepEqual(handoff.candidates, []);
        assert.equal(handoff.selected, null);
      }
      const expired = { tenant: { ...f.who, initialExp: now() - 1 } };
      await assert.rejects(handler.byLead(expired, lead), authRequired);
      await assert.rejects(handler.verifyHandoff(expired, lead), authRequired);
      const restricted = { tenant: { ...f.who, identityOnly: true } };
      await assert.rejects(handler.verifyHandoff(restricted, lead), pending);
      await assert.rejects(handler.byLead(restricted, lead), pending);
    }
  }
  const off = new FollowupEngagementsController(db,
    { ...f.config, FOLLOWUP_ENGAGEMENTS_ENABLED: false }, engine, pii);
  await assert.rejects(off.verifyHandoff(req, f.first.leadId), actionDenied);
  await assert.rejects(off.byLead(req, f.first.leadId), actionDenied);
  const active = new FollowupEngagementsController(db,
    { ...f.config, FOLLOWUP_MESSAGE_LINKS_ENABLED: true }, engine, pii);
  const missing = { tenant: { ...f.who, jti: undefined } };
  await assert.rejects(active.verifyHandoff(missing, f.first.leadId), authRequired);
  await assert.rejects(active.byLead(missing, f.first.leadId), authRequired);
});

test('P4 lead handoff keeps the real queue, never chooses a delivery and never signals a route fallback', async t => {
  const f = fixture(true);
  f.rows.push(anotherDelivery(f.first));
  const engine = new EngineHttp(f.config, signer);
  const db = {
    withWorkspace: (ws, fn, options) => options ? f.db.withWorkspace(ws, fn, options) : fn({
      qualifiedLead: { findFirst: async () => ({ icpId: f.first.icpId, snapshot: f.first.snapshot }) },
      followupDelivery: { findMany: async () => [] }, followupEngagement: { findMany: async () => [] },
      outreachConsent: { findFirst: async () => null }, outreachRecipientReview: { findMany: async () => [] },
    }),
  };
  const verify = () => verifyLeadHandoff(db, engine, f.who, f.first.leadId, pii);
  let response = { lead: summary(f.first), suppressed: false, sanctionsHold: false, hasChannel: true };
  const { calls } = transport(t, f, () => response);
  assert.deepEqual(await verify(), {
    confirmed: true, reason: 'verified_recommended', suppressed: false, sanctionsHold: false,
    lead: { id: f.first.leadId, icpId: f.first.icpId, queue: 'recommended', status: 'QUALIFIED',
      company: { name: company.companyName, domain: company.domain, country: company.country } },
  });
  response.lead.queue = 'needs_review';
  assert.deepEqual(await verify(), { confirmed: false, reason: 'queue_not_recommended',
    suppressed: false, sanctionsHold: false, lead: null });
  response = Response.json({ error: { code: 'EMPLOYEE_LEAD_NOT_FOUND' } }, { status: 404 });
  assert.deepEqual(await verify(), { confirmed: false, reason: 'not_found',
    suppressed: false, sanctionsHold: false, lead: null });
  response = Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
  await assert.rejects(verify(), unavailable);
  assert.equal(calls.length, 4);
  for (const { check: { claim }, url } of calls) {
    assert.equal(claim.purpose, legacy);
    assert.equal(claim.action, 'legacy-handoff');
    assert.equal(url.pathname, '/api/v1/employee-leads');
    assert.equal(Object.hasOwn(claim.target, 'deliveryId'), false);
  }
});

test('P4 two assigned deliveries require an explicit choice before reading any contact', async t => {
  const f = fixture(true);
  f.rows.push(anotherDelivery(f.first));
  const engine = new EngineHttp(f.config, signer);
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected engine request'));
  const handoff = (selected, enabled = true) =>
    readDraftHandoff(f.db, engine, f.who, f.first.leadId, selected, enabled, pii);
  const result = await handoff(null);
  assert.equal(result.issue, 'choose');
  assert.deepEqual(result.options.map(d => d.id), f.rows.map(d => d.qualifiedLeadId));
  assert.equal(result.selected, null);
  assert.deepEqual(result.candidates, []);
  assert.equal((await handoff(id())).issue, 'conflict');
  assert.equal((await handoff(f.first.qualifiedLeadId, false)).issue, 'disabled');
  delete f.who.jti;
  await assert.rejects(handoff(null), authRequired);
  assert.equal(fetch.mock.callCount(), 0);
});

test('P4 selected personal point is bound to the original delivery, person, point and address', async t => {
  const f = fixture(true);
  const engine = new EngineHttp(f.config, signer);
  const original = point(f);
  const intent = { ...intentFor(f, 'verify', legacy), engagementId: f.first.engagementId,
    contactId: original.contactId, contactPointId: original.contactPointId, expectedEmail: original.email };
  const verify = () => engine.employeeLeadRead(f.db, f.who, intent, pii);
  let contacts = [original];
  const { calls } = transport(t, f, () => ({ contacts }));
  assert.deepEqual(await verify(), { contacts: [original] });
  const { claim } = calls[0].check;
  assert.equal(claim.target.contactSetDigest, hash([original.contactId]));
  assert.equal(claim.target.qualifiedLeadId, f.first.qualifiedLeadId);
  assert.equal(claim.target.contactPointId, original.contactPointId);
  assert.ok(!JSON.stringify(claim).includes(original.email));
  for (const patch of [{ contactId: id() }, { contactPointId: id() }]) {
    contacts = [{ ...original, ...patch }];
    await assert.rejects(verify(), mismatch);
  }
  contacts = [{ ...original, email: 'replacement@buyer.test' }];
  await assert.rejects(verify(), changed);
  contacts = [];
  await assert.rejects(verify(), changed);
  assert.equal(calls.length, 5);
  assert.ok(calls.every(c => c.check.claim.action === 'verify'));
  assert.ok(calls.every(c => c.url.pathname === `/api/v1/employee-leads/${f.first.leadId}/contacts`));
});

test('P4 company verification reads no personal candidates and rejects a replacement address', async t => {
  const f = fixture(true);
  const engine = new EngineHttp(f.config, signer);
  const intent = { ...intentFor(f, 'company-check', legacy), expectedEmail: 'office@buyer.test' };
  const verify = () => engine.employeeLeadRead(f.db, f.who, intent, pii);
  const value = { companyChannels: [{ kind: 'email', value: intent.expectedEmail }] };
  const { calls } = transport(t, f, () => value);
  assert.deepEqual(await verify(), value);
  value.companyChannels[0].value = 'other@buyer.test';
  await assert.rejects(verify(), changed);
  for (const { check, url, authority } of calls) {
    assert.equal(check.claim.target.contactSetDigest, hash([]));
    assert.equal(Object.hasOwn(authority.rows[0], 'contactIds'), false);
    assert.equal(url.pathname, '/api/v1/employee-leads/' + f.first.leadId + '/delivery');
  }
});

test('P4 worker package evidence stays service-only, employee and admin do not borrow the consumer', async t => {
  const f = fixture(true);
  const engine = new EngineHttp(f.config, signer);
  assert.equal(engine.readAssignedLeadContacts, undefined);
  const worker = { ...f.who, senderActor: { kind: 'service', jobCode: 'outreach_send',
    principalId: f.who.userId, workspaceId: f.who.workspaceId } };
  const admin = { ...f.who, role: 'admin' };
  const scoped = actor => engine.employeeLeadRead(f.db, actor, intentFor(f, 'candidates', legacy), pii);
  const tokens = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { payload } = await jwtVerify(options.headers.authorization.slice(7), publicKey);
    tokens.push([payload.sub, payload.roles]);
    return Response.json({ data: {} });
  });
  await assert.rejects(scoped(worker), authRequired);
  await assert.rejects(scoped({ ...f.who, jti: undefined }), authRequired);
  await assert.rejects(scoped(admin), authRequired);
  await assert.rejects(engine.call(worker, 'GET', '/leads'), /OUTREACH_WORKER_ROUTE_FORBIDDEN/);
  assert.deepEqual(tokens, []);
  for (const actor of [f.who, admin, worker]) {
    await engine.call(actor, 'GET', '/leads/' + f.first.leadId + '/package');
  }
  assert.deepEqual(tokens, [
    [f.who.userId, ['saas-member']], [admin.userId, ['saas-admin']],
    ['saas-event-consumer', ['saas-event-consumer']],
  ]);
});
// P5
const { SignJWT } = api('jose');
const { EmployeeCustomersController } = api('./dist/tenant/employee-customers.controller.js');
const { EmployeeCustomersService, readCustomerPage } = api('./dist/tenant/employee-customers.service.js');
const { TenantGuard } = api('./dist/tenant/tenant.guard.js');
const { SESSION_COOKIE } = api('./dist/tenant/session.service.js');
const root = '/api/employees/customers';
const request = (originalUrl, tenant) => ({ originalUrl, tenant, method: 'GET', headers: {} });
const service = f => new EmployeeCustomersService(f.db, new EngineHttp(f.config, signer), pii, f.config);

test('P5 tenant guard admits four exact GET routes, keeps the original expiry and forbids cached failures', async () => {
  const f = fixture();
  const claims = { ...f.who, exp: now() + 20 };
  const workspace = { status: 'ACTIVE', enterprise: { verificationStatus: 'verified' },
    employeePolicy: {}, ownerActivation: {}, onboardingCompletedAt: new Date(), onboardingCompanyId: id() };
  const guard = new TenantGuard({
    verify: async () => claims, needsRefresh: () => true, cookieOptions: () => ({}),
    refresh: async () => ({ token: id(), claims: { ...claims, exp: claims.exp + 3600 } }),
  }, {
    withWorkspace: async (_ws, fn) => fn({ membership: { findFirst: async () => ({
      id: f.identity.membershipId, role: 'member', position: 'sales', workspace,
    }) } }),
    $queryRaw: async () => [{ allowed: true }],
  });
  const headers = new Map();
  const invoke = async (originalUrl, method = 'GET', signedIn = true) => {
    headers.clear();
    const req = { originalUrl, method, cookies: signedIn ? { [SESSION_COOKIE]: id() } : {} };
    const res = { cookie() {}, setHeader: (key, value) => headers.set(key, value) };
    await guard.canActivate({ switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) });
    return req.tenant;
  };
  const detail = root + '/' + f.first.leadId, delivery = detail + '/deliveries/' + f.first.qualifiedLeadId;
  for (const url of [root + '?limit=1', detail, delivery, delivery + '/contacts']) {
    const tenant = await invoke(url);
    assert.equal(tenant.identityOnly, true);
    assert.equal(tenant.initialExp, claims.exp);
    assert.ok(tenant.exp > tenant.initialExp);
    assert.equal(headers.get('Cache-Control'), 'private, no-store');
    for (const method of ['HEAD', 'POST']) await assert.rejects(invoke(url, method), e => e.getStatus() === 403);
  }
  for (const url of [root + '/', root + '//x', detail + '/contacts', delivery + '/contacts/more',
    '/api/leads', '/api/lead-queues', '/api/canonical-companies/' + id(), '/api/followup/engagements']) {
    await assert.rejects(invoke(url), e => e.getResponse().error.code === 'COMPANY_ACCESS_PENDING');
  }
  await assert.rejects(invoke(root, 'GET', false), e => e.getStatus() === 401);
  assert.equal(headers.get('Cache-Control'), 'private, no-store');
  assert.equal((await invoke('/api/employees/projects')).identityOnly, true);
});

test('P5 controller rejects duplicate or malformed query, body, unrecognized fields and invalid object IDs', () => {
  const controller = new EmployeeCustomersController({ list: (_, filters) => filters });
  const list = queryString => controller.list(request(root + queryString));
  const invalid = denied('VALIDATION_ERROR', 400);
  assert.deepEqual(list(''), { limit: 20 });
  assert.deepEqual(list('?q=%20alpha%20&limit=100'), { q: 'alpha', limit: 100 });
  assert.deepEqual(list('?limit=1&queue=recommended&status=QUALIFIED'), {
    limit: 1, queue: 'recommended', status: 'QUALIFIED',
  });
  for (const params of [
    'q=a&q=b', 'limit=1&%6Cimit=2', 'cursor=x&cursor=y', 'q=%GG', 'q=%FF', 'q=a&&limit=1',
    '?q=a', 'q=one#two', 'q=', 'q=sample%40buyer.test', 'q=https%3A%2F%2Fbuyer.test',
    'q=123456789', 'q=' + 'a'.repeat(101), 'limit=0', 'limit=101', 'limit=01', 'limit=1.5', 'limit=1e1',
    'icpId=x', 'queue=all', 'status=OPEN', 'cursor=', 'cursor=' + 'x'.repeat(2049),
    'workspaceId=' + id(), 'expand=contacts', 'role=admin', 'fields=email', 'q[0]=a', 'afterLeadId=' + id(),
  ]) assert.throws(() => list('?' + params), invalid, params);
  for (const patch of [{ body: {} }, { method: 'HEAD' }, { headers: { 'content-length': '20' } },
    { headers: { 'transfer-encoding': 'chunked' } }]) {
    assert.throws(() => controller.list({ ...request(root), ...patch }), invalid);
  }
  assert.throws(() => controller.detail(request(root + '/' + id() + '?q=a'), id()), invalid);
  assert.throws(() => controller.detail(request(root), 'bad'), invalid);
  assert.throws(() => controller.contacts(request(root), id(), 'bad'), invalid);
});

test('P5 missing enrollment, incomplete onboarding or shared cursor secret cannot reach the engine', async () => {
  const f = fixture();
  const customers = new EmployeeCustomersService(f.db, {
    readEmployeeCustomers: () => assert.fail('unexpected engine request'),
  }, pii, f.config);
  for (const patch of [{ identityOnly: false }, { onboardingCompleted: false }]) {
    await assert.rejects(customers.get({ ...f.who, ...patch }, f.first.leadId), pending);
  }
  f.config.SESSION_SECRET = id();
  f.config.ENGINE_JWT_PRIVATE_KEY = id();
  for (const key of [undefined, 'short', f.config.SESSION_SECRET, f.config.ENGINE_JWT_PRIVATE_KEY]) {
    f.config.EMPLOYEE_CUSTOMER_CURSOR_KEY = key;
    await assert.rejects(customers.list(f.who, { limit: 1 }), unavailable);
  }
  f.config.EMPLOYEE_CUSTOMER_READ_ENABLED = false;
  await assert.rejects(customers.get(f.who, f.first.leadId), pending);
  assert.equal(f.transactions.length, 0);
});

test('P5 signed cursor binds user, filters, authority, session, ranking and all visible relations', async t => {
  const f = fixture();
  const second = source(f.who.workspaceId, f.identity.membershipId);
  f.rows.push(second);
  f.config.EMPLOYEE_CUSTOMER_CURSOR_KEY = randomBytes(32).toString('hex');
  const key = new TextEncoder().encode(f.config.EMPLOYEE_CUSTOMER_CURSOR_KEY);
  const filters = { q: 'Buyer', limit: 1 };
  const { calls } = transport(t, f, ({ url }) => url.searchParams.has('afterLeadId')
    ? listing([second], 2) : listing([f.first], 2, f.first.leadId));
  const firstPage = await service(f).list(f.who, filters);
  const cursor = firstPage.data.nextCursor;
  const { payload } = await jwtVerify(cursor, key, { algorithms: ['HS256'], typ: 'gain-customer-page+jwt' });
  assert.equal(payload.afterLeadId, f.first.leadId);
  assert.equal(payload.orderVersion, orderVersion);
  assert.equal(payload.scopeVersion, calls[0].authority.scopeVersion);
  assert.equal(payload.authorityRef, calls[0].authority.authorityRef);
  assert.equal(payload.sessionRef, f.identity.sessionRef);
  assert.ok(payload.exp <= f.who.exp && payload.exp - payload.iat === 300);
  assert.ok(!JSON.stringify(payload).includes(filters.q));
  assert.ok(!JSON.stringify(payload).includes(second.leadId));
  const visible = listing([f.first], 2);
  delete visible.nextAfterLeadId;
  assert.deepEqual(firstPage, { data: { ...visible, nextCursor: cursor } });
  const next = { ...filters, cursor };
  const last = await service(f).list(f.who, next);
  assert.deepEqual(last, { data: { ...visible, items: [summary(second)], nextCursor: null } });
  assert.deepEqual(Object.fromEntries(calls[1].url.searchParams), {
    q: filters.q, limit: '1', afterLeadId: f.first.leadId, orderVersion,
  });
  const decode = (who, filters) => readCustomerPage(who, filters, f.config);
  for (const patch of [{ userId: id() }, { workspaceId: id() }]) {
    await assert.rejects(decode({ ...f.who, ...patch }, next), changed);
  }
  for (const patch of [{ limit: 2 }, { q: 'Changed' }, { status: 'CONTACTED' }, { queue: 'suppressed' }, { icpId: id() }]) {
    await assert.rejects(decode(f.who, { ...next, ...patch }), changed);
  }
  const parts = cursor.split('.');
  parts[2] = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
  await assert.rejects(decode(f.who, { ...next, cursor: parts.join('.') }), changed);
  for (const [patch, type = 'gain-customer-page+jwt'] of [
    [{ exp: now() - 1 }], [{ exp: payload.iat + 301 }], [{ iat: now() + 60 }], [{ v: 2 }],
    [{ extra: 'unknown' }], [{}, 'employee-lead-read+jwt'],
  ]) {
    const invalid = await new SignJWT({ ...payload, ...patch }).setProtectedHeader({ alg: 'HS256', typ: type }).sign(key);
    await assert.rejects(decode(f.who, { ...next, cursor: invalid }), changed);
  }
  second.revision = id();
  await assert.rejects(service(f).list(f.who, next), changed);
  assert.equal(calls.length, 3);
  f.identity.sessionRef = id();
  await assert.rejects(service(f).list(f.who, next), changed);
  f.identity.sessionRef = payload.sessionRef;
  f.grants[0].id = id();
  await assert.rejects(service(f).list(f.who, next), changed);
  assert.equal(calls.length, 3);
});

test('P5 detail, delivery and contacts release only the public shape and discard internal metadata', async t => {
  const f = fixture();
  const controller = new EmployeeCustomersController(service(f));
  const { leadId, qualifiedLeadId } = f.first;
  const detailPath = root + '/' + leadId;
  const deliveryPath = detailPath + '/deliveries/' + qualifiedLeadId;
  const detail = { ...summary(f.first), deliveries: [deliveryRef(f.first)] };
  const delivery = { leadId, qualifiedLeadId, ...company, validUntil: f.first.validUntil.toISOString(),
    companyChannels: [{ kind: 'email', value: 'office@buyer.test' }], publicRoles: [] };
  const contact = point(f);
  const { calls } = transport(t, f, ({ check }) => ({
    detail, delivery, candidates: { contacts: [contact] },
  })[check.claim.action]);
  assert.deepEqual(await controller.detail(request(detailPath, f.who), leadId), { data: detail });
  assert.deepEqual(await controller.delivery(request(deliveryPath, f.who), leadId, qualifiedLeadId), { data: delivery });
  const contacts = await controller.contacts(request(deliveryPath + '/contacts', f.who), leadId, qualifiedLeadId);
  assert.deepEqual(contacts, { data: { contacts: [{
    contactId: contact.contactId, contactPointId: contact.contactPointId, name: null, email: contact.email,
  }] } });
  assert.deepEqual(calls.map(c => c.check.claim.action), ['detail', 'delivery', 'candidates']);
});

test('P5 C1 delivery survives T4 only for the current authorized employee', async t => {
  for (const revoke of [false, true]) {
    const f = fixture();
    const controller = new EmployeeCustomersController(service(f));
    const { leadId, qualifiedLeadId, validUntil } = f.first;
    const path = root + '/' + leadId + '/deliveries/' + qualifiedLeadId;
    const data = { leadId, qualifiedLeadId, ...company, validUntil: validUntil.toISOString(),
      companyChannels: [{ kind: 'supplier_portal', value: 'https://vendor.example/Buyer' }], publicRoles: [] };
    const { calls, restore } = transport(t, f, ({ check, authority }) => {
      if (revoke) f.grants = [];
      return Response.json(reply(check, authority, data), { headers: { 'content-type': deliveryV2 } });
    });
    const result = controller.delivery(request(path, f.who), leadId, qualifiedLeadId);
    if (revoke) await assert.rejects(result, actionDenied);
    else assert.deepEqual(await result, { data });
    restore();
    assert.deepEqual(calls.map(call => call.check.claim.action), ['delivery']);
    assert.deepEqual(f.audits.map(row => row.action),
      [revoke ? 'employee.customer.read.discarded' : 'employee.customer.read.granted']);
    assert.ok(!JSON.stringify(f.audits).includes(data.companyChannels[0].value));
  }
});

// P6: Employee & Legacy Assigned Member Contact Avatars (T1/T2/T4, Disambiguation, Reassignment, Suspension, Cross-Tenant, Same-Origin & WebP)
const { BadGatewayException, ForbiddenException } = api('@nestjs/common');
const { employeeAvatarRouteEnabled, locateEmployeeAvatarDeliveries } = api('./dist/tenant/employee-customer-access.js');
const legacyAvatar = 'legacy.assigned-avatar';
const originForbidden = error => error instanceof ForbiddenException &&
  error.getResponse()?.error?.code === 'CONTACT_AVATAR_ORIGIN_FORBIDDEN' && error.getStatus() === 403;
const upstreamInvalid = error => error instanceof BadGatewayException &&
  error.getResponse()?.error?.code === 'CONTACT_AVATAR_UPSTREAM_INVALID' && error.getStatus() === 502;

// Minimal valid 1x1 lossless VP8L WebP binary (RIFF....WEBPVP8L...)
function sampleWebpBytes() {
  const vp8l = Buffer.from([0x2f, 0x00, 0x00, 0x00, 0x00, 0x88, 0x88, 0x08, 0x00, 0x00]);
  const header = Buffer.alloc(20);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(12 + vp8l.length, 4);
  header.write('WEBP', 8, 'ascii');
  header.write('VP8L', 12, 'ascii');
  header.writeUInt32LE(vp8l.length, 16);
  return Buffer.concat([header, vp8l]);
}
const validWebp = sampleWebpBytes();
const validWebpBase64 = validWebp.toString('base64');

function avatarFixture(useLegacy = false) {
  const f = fixture(useLegacy);
  f.config.CONTACT_AVATAR_ENABLED = true;
  f.config.CONTACT_AVATAR_WORKSPACES = [f.who.workspaceId];
  f.config.CONTACT_AVATAR_EMPLOYEE_WORKSPACES = [f.who.workspaceId];
  // Support multi-delivery SQL filtering by d.qualified_lead_id and d.lead_id in synthetic DB
  const origWithWorkspace = f.db.withWorkspace.bind(f.db);
  f.db.withWorkspace = (ws, fn, options) => origWithWorkspace(ws, async (tx) => {
    const origQueryRaw = tx.$queryRaw.bind(tx);
    tx.$queryRaw = async (strings, ...values) => {
      const sql = Prisma.sql(strings, ...values);
      if (sql.text.includes('FROM public.followup_delivery d') && sql.text.includes('JOIN public.qualified_lead q')) {
        const rows = await origQueryRaw(strings, ...values);
        return rows.filter(row => {
          if (f.enforceOwnerFilter && row.ownerId !== f.identity.membershipId) return false;
          if (sql.text.includes('AND d.lead_id=') && !sql.values.includes(row.leadId)) return false;
          if (sql.text.includes('AND d.qualified_lead_id=') && !sql.values.includes(row.qualifiedLeadId)) return false;
          return true;
        });
      }
      return origQueryRaw(strings, ...values);
    };
    return fn(tx);
  }, options);
  f.enforceOwnerFilter = true;
  return f;
}

function avatarContact(f, overrides = {}) {
  return {
    contactId: f.first.snapshot.contact_refs[0].contact_id,
    contactPointId: id(),
    name: 'Elena Rostova',
    nameDerivedPendingReview: false,
    email: 'elena.rostova@buyer.test',
    avatarVersion: id(),
    ...overrides,
  };
}

function mockImageResponse() {
  const headers = new Map();
  let statusCode = 0;
  let body = null;
  return {
    headers,
    get statusCode() { return statusCode; },
    get body() { return body; },
    setHeader(k, v) { headers.set(k, v); },
    status(code) { statusCode = code; return this; },
    end(buf) { body = buf; },
  };
}

test('P6 config defaults CONTACT_AVATAR_WORKSPACES and CONTACT_AVATAR_EMPLOYEE_WORKSPACES empty and gates both legacy member and enrolled employee modes', () => {
  const rawWs = id().toUpperCase();
  const rawEnterpriseWs = id().toUpperCase();
  const defaults = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'unused', SESSION_SECRET: id(),
    ENGINE_JWT_PRIVATE_KEY: id(), ENGINE_JWT_KEY_ID: id(), ENGINE_JWT_ISSUER: 'synthetic',
  });
  assert.equal(defaults.CONTACT_AVATAR_ENABLED, false);
  assert.deepEqual(defaults.CONTACT_AVATAR_WORKSPACES, []);
  assert.deepEqual(defaults.CONTACT_AVATAR_EMPLOYEE_WORKSPACES, []);
  const configured = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'unused', SESSION_SECRET: id(),
    ENGINE_JWT_PRIVATE_KEY: id(), ENGINE_JWT_KEY_ID: id(), ENGINE_JWT_ISSUER: 'synthetic',
    CONTACT_AVATAR_ENABLED: 'true',
    CONTACT_AVATAR_WORKSPACES: ` ${rawEnterpriseWs} , ${rawWs} , `,
    CONTACT_AVATAR_EMPLOYEE_WORKSPACES: ` ${rawWs} , `,
  });
  assert.equal(configured.CONTACT_AVATAR_ENABLED, true);
  assert.deepEqual(configured.CONTACT_AVATAR_WORKSPACES, [rawEnterpriseWs.toLowerCase(), rawWs.toLowerCase()]);
  assert.deepEqual(configured.CONTACT_AVATAR_EMPLOYEE_WORKSPACES, [rawWs.toLowerCase()]);
  for (const badValue of ['not-a-uuid', '*']) {
    assert.throws(() => loadConfig({
      NODE_ENV: 'test', DATABASE_URL: 'unused', SESSION_SECRET: id(),
      ENGINE_JWT_PRIVATE_KEY: id(), ENGINE_JWT_KEY_ID: id(), ENGINE_JWT_ISSUER: 'synthetic',
      CONTACT_AVATAR_WORKSPACES: badValue,
    }), /CONTACT_AVATAR_WORKSPACES/);
  }
  assert.throws(() => loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'unused', SESSION_SECRET: id(),
    ENGINE_JWT_PRIVATE_KEY: id(), ENGINE_JWT_KEY_ID: id(), ENGINE_JWT_ISSUER: 'synthetic',
    CONTACT_AVATAR_EMPLOYEE_WORKSPACES: 'not-a-uuid',
  }), /CONTACT_AVATAR_EMPLOYEE_WORKSPACES/);

  for (const useLegacy of [false, true]) {
    const f = avatarFixture(useLegacy);
    const ws = f.who.workspaceId;
    const purpose = useLegacy ? legacyAvatar : employee;
    assert.equal(employeeAvatarRouteEnabled(f.config, ws, purpose), true);
    assert.equal(employeeAvatarRouteEnabled(f.config, ws, legacy), false);
    assert.equal(employeeAvatarRouteEnabled({ ...f.config, CONTACT_AVATAR_ENABLED: false }, ws, purpose), false);
    assert.equal(employeeAvatarRouteEnabled({ ...f.config, CONTACT_AVATAR_WORKSPACES: [] }, ws, purpose), false);
    assert.equal(employeeAvatarRouteEnabled({ ...f.config, CONTACT_AVATAR_WORKSPACES: [id()] }, ws, purpose), false);
    assert.equal(employeeAvatarRouteEnabled({ ...f.config, CONTACT_AVATAR_WORKSPACES: undefined }, ws, purpose), false);
    assert.equal(employeeAvatarRouteEnabled({ ...f.config, CONTACT_AVATAR_EMPLOYEE_WORKSPACES: [] }, ws, purpose), false);
    assert.equal(employeeAvatarRouteEnabled({ ...f.config, CONTACT_AVATAR_EMPLOYEE_WORKSPACES: [id()] }, ws, purpose), false);
    assert.equal(employeeRouteEnabled({ ...f.config, CONTACT_AVATAR_WORKSPACES: [] }, ws, useLegacy ? legacy : employee), true);
    assert.equal(employeeAvatarRouteEnabled({
      ...f.config, EMPLOYEE_CUSTOMER_WORKSPACES: [ws], EMPLOYEE_ASSIGNED_DRAFT_WORKSPACES: [ws],
    }, ws, purpose), false);
  }
});

test('P6 TenantGuard admits only exact lowercase UUID avatar GET paths for identityOnly and sets private no-store', async () => {
  const f = avatarFixture(false);
  const claims = { ...f.who, exp: now() + 60 };
  const workspace = {
    status: 'ACTIVE', enterprise: { verificationStatus: 'verified' },
    employeePolicy: {}, ownerActivation: {}, onboardingCompletedAt: new Date(), onboardingCompanyId: id(),
  };
  const guard = new TenantGuard({
    verify: async () => claims, needsRefresh: () => false, cookieOptions: () => ({}),
  }, {
    withWorkspace: async (_ws, fn) => fn({
      membership: { findFirst: async () => ({ id: f.identity.membershipId, role: 'member', position: 'sales', workspace }) },
    }),
    $queryRaw: async () => [{ allowed: true }],
  });
  const headers = new Map();
  const invoke = async (originalUrl, method = 'GET') => {
    headers.clear();
    const req = { originalUrl, method, cookies: { [SESSION_COOKIE]: id() } };
    const res = { cookie() {}, setHeader: (k, v) => headers.set(k, v) };
    await guard.canActivate({ switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) });
    return req.tenant;
  };
  const listUrl = `${root}/${f.first.leadId}/contact-avatars`;
  const imgUrl = `${root}/${f.first.leadId}/deliveries/${f.first.qualifiedLeadId}/contact-avatars/${id()}/${id()}/${id()}`;
  for (const url of [listUrl, imgUrl]) {
    const tenant = await invoke(url);
    assert.equal(tenant.identityOnly, true);
    assert.equal(headers.get('Cache-Control'), 'private, no-store');
    for (const method of ['POST', 'HEAD', 'DELETE']) {
      await assert.rejects(invoke(url, method), e => e.getStatus() === 403);
    }
  }
  for (const badUrl of [
    `${listUrl}/extra`,
    `${root}/${f.first.leadId.toUpperCase()}/contact-avatars`,
    `${root}/${f.first.leadId}/deliveries/${f.first.qualifiedLeadId}/contact-avatars/${id()}/${id()}`,
    `${imgUrl}/reject`,
    `${root}/${f.first.leadId}/deliveries/${f.first.qualifiedLeadId}/contact-avatars/not-a-uuid/${id()}/${id()}`,
  ]) {
    await assert.rejects(invoke(badUrl), e => e.getResponse().error.code === 'COMPANY_ACCESS_PENDING');
    assert.equal(headers.get('Cache-Control'), 'private, no-store');
  }
});

test('P6 purpose isolation: legacy.assigned-draft can never invoke avatars/avatar, and legacy.assigned-avatar cannot invoke draft/customer actions', async () => {
  const fLegacy = avatarFixture(true);
  const engineLegacy = new EngineHttp(fLegacy.config, signer);
  const c = avatarContact(fLegacy);
  for (const action of ['avatars', 'avatar']) {
    const badDraftIntent = {
      purpose: legacy, action, leadId: fLegacy.first.leadId, qualifiedLeadId: fLegacy.first.qualifiedLeadId,
      ...(action === 'avatar' && { contactId: c.contactId, contactPointId: c.contactPointId, avatarVersion: c.avatarVersion }),
    };
    await assert.rejects(fLegacy.issue(badDraftIntent), actionDenied);
    await assert.rejects(engineLegacy.employeeLeadRead(fLegacy.db, fLegacy.who, badDraftIntent, pii), actionDenied);
  }
  for (const action of ['query', 'detail', 'delivery', 'candidates', 'verify', 'company-check', 'legacy-handoff']) {
    const badAvatarIntent = {
      purpose: legacyAvatar, action, leadId: fLegacy.first.leadId, qualifiedLeadId: fLegacy.first.qualifiedLeadId,
      contactId: c.contactId, contactPointId: c.contactPointId, expectedEmail: c.email,
    };
    await assert.rejects(fLegacy.issue(badAvatarIntent), actionDenied);
    await assert.rejects(engineLegacy.employeeLeadRead(fLegacy.db, fLegacy.who, badAvatarIntent, pii), actionDenied);
  }

  // T2 callback also rejects forged claims swapping legacy.assigned-draft into avatars/avatar
  const { check: validAvatarCheck } = await prepare(fLegacy, {
    purpose: legacyAvatar, action: 'avatar', leadId: fLegacy.first.leadId,
    qualifiedLeadId: fLegacy.first.qualifiedLeadId, contactId: c.contactId,
    contactPointId: c.contactPointId, avatarVersion: c.avatarVersion,
  });
  // Authority row matches verify (NO avatarVersion in authority.rows), while signed target includes avatarVersion
  const t2Result = await fLegacy.check(validAvatarCheck);
  assert.equal(t2Result.allowed, true);
  assert.equal(t2Result.rows[0].contactId, c.contactId);
  assert.equal(t2Result.rows[0].contactPointId, c.contactPointId);
  assert.equal(Object.hasOwn(t2Result.rows[0], 'avatarVersion'), false);
  assert.equal(validAvatarCheck.claim.target.avatarVersion, c.avatarVersion);
  assert.deepEqual(
    await fLegacy.check({ ...validAvatarCheck, claim: { ...validAvatarCheck.claim, purpose: legacy } }),
    { allowed: false, code: 'CUSTOMER_ACTION_DENIED' },
  );
  assert.deepEqual(
    await fLegacy.check({
      ...validAvatarCheck,
      claim: { ...validAvatarCheck.claim, target: { ...validAvatarCheck.claim.target, avatarVersion: id() } },
    }),
    { allowed: false, code: 'CUSTOMER_VIEW_CHANGED' },
  );
  const targetWithoutVersion = { ...validAvatarCheck.claim.target };
  delete targetWithoutVersion.avatarVersion;
  assert.deepEqual(
    await fLegacy.check({ ...validAvatarCheck, claim: { ...validAvatarCheck.claim, target: targetWithoutVersion } }),
    { allowed: false, code: 'CUSTOMER_ACTION_DENIED' },
  );
});

test('P6 both ordinary legacy member and enrolled identityOnly sales member read list & WebP image without leaking email', async t => {
  for (const useLegacy of [true, false]) {
    const f = avatarFixture(useLegacy);
    if (useLegacy) f.config.FOLLOWUP_MESSAGE_LINKS_ENABLED = false; // draft links disabled must NOT block legacy avatar
    const controller = new EmployeeCustomersController(service(f));
    const c = avatarContact(f);
    const { leadId, qualifiedLeadId } = f.first;
    const listPath = `${root}/${leadId}/contact-avatars`;
    const enginePath = `/api/v1/employee-leads/${leadId}/avatars`;
    const expectedAvatarUrl = `${root}/${leadId}/deliveries/${qualifiedLeadId}/contact-avatars/${c.contactId}/${c.contactPointId}/${c.avatarVersion}`;

    const { calls, restore } = transport(t, f, ({ check }) => {
      if (check.claim.action === 'avatars') {
        return { contacts: [c] };
      }
      assert.equal(check.claim.action, 'avatar');
      assert.equal(check.claim.target.avatarVersion, c.avatarVersion);
      return { contacts: [{ ...c, contentBase64: validWebpBase64 }] };
    });

    const listRes = await controller.contactAvatars(request(listPath, f.who), leadId);
    assert.deepEqual(listRes, {
      data: {
        leadId,
        contacts: [{
          qualifiedLeadId,
          contactId: c.contactId,
          contactPointId: c.contactPointId,
          fullName: 'Elena Rostova',
          avatarUrl: expectedAvatarUrl,
        }],
      },
    });
    assert.equal(JSON.stringify(listRes).includes(c.email), false);
    assert.equal(calls[0].check.claim.purpose, useLegacy ? legacyAvatar : employee);
    assert.equal(calls[0].check.claim.action, 'avatars');
    assert.equal(calls[0].check.claim.fieldProfile, 'avatars');
    assert.equal(calls[0].url.pathname, enginePath);
    assert.equal(calls[0].check.claim.requestDigest, hash([1, 'avatars', 'GET', enginePath, null, null, null, null, null, null, null]));

    const imgRes = mockImageResponse();
    await controller.contactAvatarImage(
      request(expectedAvatarUrl, f.who), imgRes, leadId, qualifiedLeadId, c.contactId, c.contactPointId, c.avatarVersion,
    );
    assert.equal(imgRes.statusCode, 200);
    assert.equal(imgRes.headers.get('Content-Type'), 'image/webp');
    assert.equal(imgRes.headers.get('Content-Length'), String(validWebp.length));
    assert.equal(imgRes.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(imgRes.headers.get('Pragma'), 'no-cache');
    assert.equal(imgRes.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(imgRes.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
    assert.equal(imgRes.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox");
    assert.ok(Buffer.isBuffer(imgRes.body) && imgRes.body.equals(validWebp));
    assert.equal(calls[1].check.claim.purpose, useLegacy ? legacyAvatar : employee);
    assert.equal(calls[1].check.claim.action, 'avatar');
    assert.equal(calls[1].check.claim.fieldProfile, 'avatar');
    assert.equal(calls[1].url.pathname, enginePath);
    assert.equal(calls[1].check.claim.requestDigest, hash([1, 'avatar', 'GET', enginePath, null, null, null, null, null, null, null]));
    assert.equal(JSON.stringify(f.audits).includes(c.email), false);
    assert.deepEqual(f.audits.map(a => [a.action, a.detail.action, a.detail.purpose, a.detail.count]), [
      ['employee.customer.read.granted', 'avatars', useLegacy ? legacyAvatar : employee, 1],
      ['employee.customer.read.granted', 'avatar', useLegacy ? legacyAvatar : employee, 1],
    ]);
    restore();
  }
});

test('P6 admin, service sender, enterprise grants and shared customer grants are denied avatar access', async () => {
  for (const useLegacy of [true, false]) {
    const f = avatarFixture(useLegacy);
    const controller = new EmployeeCustomersController(service(f));
    const { leadId, qualifiedLeadId } = f.first;
    const c = avatarContact(f);
    const listPath = `${root}/${leadId}/contact-avatars`;
    const imgPath = `${root}/${leadId}/deliveries/${qualifiedLeadId}/contact-avatars/${c.contactId}/${c.contactPointId}/${c.avatarVersion}`;

    // Admin role is strictly denied on both list and image endpoints
    f.who.role = 'admin';
    f.identity.role = 'admin';
    f.identity.position = 'owner';
    await assert.rejects(controller.contactAvatars(request(listPath, f.who), leadId), actionDenied);
    await assert.rejects(
      controller.contactAvatarImage(request(imgPath, f.who), mockImageResponse(), leadId, qualifiedLeadId, c.contactId, c.contactPointId, c.avatarVersion),
      actionDenied,
    );

    // Service / outreach worker senderActor is rejected with 401 AUTH_REQUIRED
    const worker = { ...f.who, role: 'member', senderActor: { kind: 'service', jobCode: 'outreach_send' } };
    await assert.rejects(controller.contactAvatars(request(listPath, worker), leadId), authRequired);
    await assert.rejects(
      controller.contactAvatarImage(request(imgPath, worker), mockImageResponse(), leadId, qualifiedLeadId, c.contactId, c.contactPointId, c.avatarVersion),
      authRequired,
    );
    assert.equal(f.transactions.length, 0);
  }

  // Enrolled identityOnly member must hold customer.read + delivery.read + contact.read all with scope='self'
  for (const missing of ['customer.read', 'delivery.read', 'contact.read']) {
    const f = avatarFixture(false);
    f.grants = f.grants.filter(g => g.action !== missing);
    await assert.rejects(locateEmployeeAvatarDeliveries(f.db, f.config, f.who, employee, f.first.leadId), actionDenied);
    await assert.rejects(f.issue({
      purpose: employee, action: 'avatars', leadId: f.first.leadId, qualifiedLeadId: f.first.qualifiedLeadId,
    }), actionDenied);
  }
  for (const widened of ['customer.read', 'delivery.read', 'contact.read']) {
    const f = avatarFixture(false);
    f.grants = f.grants.map(g => g.action === widened ? { ...g, scope: 'enterprise' } : g);
    await assert.rejects(locateEmployeeAvatarDeliveries(f.db, f.config, f.who, employee, f.first.leadId), actionDenied);
  }
  // Enabling EMPLOYEE_SHARING_ENABLED without self grants never unlocks avatars (no sharedRead query issued)
  const fShared = avatarFixture(false);
  fShared.config.EMPLOYEE_SHARING_ENABLED = true;
  fShared.config.EMPLOYEE_SHARING_WORKSPACES = [fShared.who.workspaceId];
  fShared.grants = [];
  await assert.rejects(locateEmployeeAvatarDeliveries(fShared.db, fShared.config, fShared.who, employee, fShared.first.leadId), actionDenied);
});

test('P6 reassignment, suspension, session revocation and cross-tenant boundaries cut off avatars before and between T2 and T4', async t => {
  for (const useLegacy of [true, false]) {
    // 1. Pre-flight reassignment (lead owned by another member) -> 404 NOT_FOUND
    const fOtherOwner = avatarFixture(useLegacy);
    fOtherOwner.first.ownerId = id();
    const ctrlOther = new EmployeeCustomersController(service(fOtherOwner));
    await assert.rejects(
      ctrlOther.contactAvatars(request(`${root}/${fOtherOwner.first.leadId}/contact-avatars`, fOtherOwner.who), fOtherOwner.first.leadId),
      notFound,
    );

    // 2. Pre-flight cross-tenant lead (row belongs to another workspace) -> 404 NOT_FOUND
    const fCrossTenant = avatarFixture(useLegacy);
    fCrossTenant.first.snapshot.workspace_id = id();
    const ctrlCross = new EmployeeCustomersController(service(fCrossTenant));
    await assert.rejects(
      ctrlCross.contactAvatars(request(`${root}/${fCrossTenant.first.leadId}/contact-avatars`, fCrossTenant.who), fCrossTenant.first.leadId),
      notFound,
    );

    // 3. Mid-flight mutations between T2 and T4 discard both list and image reads
    for (const [mutate, expectedErr] of [
      [f => { f.first.ownerId = id(); }, notFound], // handed over / reassigned mid-request
      [f => { f.first.engagementVersion += 1; }, changed], // engagement mutated mid-request
      [f => { f.active = false; }, actionDenied], // employee suspended/paused mid-request
      [f => { f.revoked = true; }, authRequired], // session revoked mid-request
      [f => { f.config.CONTACT_AVATAR_ENABLED = false; }, actionDenied], // feature disabled mid-request
      [f => { f.config.CONTACT_AVATAR_WORKSPACES = []; }, actionDenied], // enterprise allowlist removed mid-request
      [f => { f.config.CONTACT_AVATAR_EMPLOYEE_WORKSPACES = []; }, actionDenied], // employee workspace removed mid-request
    ]) {
      const fList = avatarFixture(useLegacy);
      const cList = avatarContact(fList);
      const { restore: restoreList } = transport(t, fList, () => {
        mutate(fList);
        return { contacts: [cList] };
      });
      const ctrlList = new EmployeeCustomersController(service(fList));
      await assert.rejects(
        ctrlList.contactAvatars(request(`${root}/${fList.first.leadId}/contact-avatars`, fList.who), fList.first.leadId),
        expectedErr,
      );
      restoreList();
      assert.deepEqual(fList.audits.map(a => a.action), ['employee.customer.read.discarded']);

      const fImg = avatarFixture(useLegacy);
      const cImg = avatarContact(fImg);
      const imgUrl = `${root}/${fImg.first.leadId}/deliveries/${fImg.first.qualifiedLeadId}/contact-avatars/${cImg.contactId}/${cImg.contactPointId}/${cImg.avatarVersion}`;
      const { restore: restoreImg } = transport(t, fImg, () => {
        mutate(fImg);
        return { contacts: [{ ...cImg, contentBase64: validWebpBase64 }] };
      });
      const ctrlImg = new EmployeeCustomersController(service(fImg));
      const resImg = mockImageResponse();
      await assert.rejects(
        ctrlImg.contactAvatarImage(request(imgUrl, fImg.who), resImg, fImg.first.leadId, fImg.first.qualifiedLeadId, cImg.contactId, cImg.contactPointId, cImg.avatarVersion),
        expectedErr,
      );
      restoreImg();
      assert.equal(resImg.body, null);
      assert.deepEqual(fImg.audits.map(a => a.action), ['employee.customer.read.discarded']);
    }
  }
});

test('P6 disambiguation, deduplication and local suppression prevent misattribution and hide restricted points', async t => {
  const f = avatarFixture(true);
  const c1Id = f.first.snapshot.contact_refs[0].contact_id;
  const c2Id = id(), c3Id = id(), c4Id = id(), c5Id = id(), c6Id = id();
  for (const cid of [c2Id, c3Id, c4Id, c5Id, c6Id]) {
    f.first.snapshot.contact_refs.push({ contact_id: cid, personal_data: true, has_verified_contact_point: true });
  }
  const v1 = id(), p1a = id(), p1b = id();
  // c1 has two personal email points -> deduplicated to 1 row (p1a)
  const row1a = { contactId: c1Id, contactPointId: p1a, name: '  Alice Vance ', nameDerivedPendingReview: false, email: 'alice@buyer.test', avatarVersion: v1 };
  const row1b = { contactId: c1Id, contactPointId: p1b, name: 'Alice   Vance', nameDerivedPendingReview: false, email: 'a.vance@buyer.test', avatarVersion: v1 };
  // c2 and c3 share the SAME email, and c3 is opted-out -> c2 MUST STILL be excluded so shared email is never attributed to c2!
  const row2 = { contactId: c2Id, contactPointId: id(), name: 'Bob Shared', nameDerivedPendingReview: false, email: 'teamlead@buyer.test', avatarVersion: id() };
  const row3OptOut = { contactId: c3Id, contactPointId: id(), name: 'Carol Shared', nameDerivedPendingReview: false, email: 'TEAMLEAD@buyer.test', avatarVersion: id() };
  // c4 uses a role/shared address ('sales@buyer.test') -> excluded
  const row4Role = { contactId: c4Id, contactPointId: id(), name: 'Dan Role', nameDerivedPendingReview: false, email: 'sales@buyer.test', avatarVersion: id() };
  // c5 has conflicting avatarVersion across two points -> excluded
  const row5a = { contactId: c5Id, contactPointId: id(), name: 'Eve Conflict', nameDerivedPendingReview: false, email: 'eve1@buyer.test', avatarVersion: id() };
  const row5b = { contactId: c5Id, contactPointId: id(), name: 'Eve Conflict', nameDerivedPendingReview: false, email: 'eve2@buyer.test', avatarVersion: id() };
  // c6 has blank trimmed name -> excluded
  const row6Blank = { contactId: c6Id, contactPointId: id(), name: '   ', nameDerivedPendingReview: false, email: 'frank@buyer.test', avatarVersion: id() };

  // Override consent mock so only c3Id is OPT_OUT
  const origWithWs = f.db.withWorkspace.bind(f.db);
  f.db.withWorkspace = (ws, fn, opts) => origWithWs(ws, tx => {
    tx.outreachConsent = {
      findFirst: async ({ where }) => where?.contactRef === c3Id ? { id: id(), status: 'OPT_OUT' } : null,
    };
    return fn(tx);
  }, opts);

  const controller = new EmployeeCustomersController(service(f));
  const { restore } = transport(t, f, () => ({
    contacts: [row1a, row1b, row2, row3OptOut, row4Role, row5a, row5b, row6Blank],
  }));
  const listRes = await controller.contactAvatars(request(`${root}/${f.first.leadId}/contact-avatars`, f.who), f.first.leadId);
  restore();
  assert.deepEqual(listRes, {
    data: {
      leadId: f.first.leadId,
      contacts: [{
        qualifiedLeadId: f.first.qualifiedLeadId,
        contactId: c1Id,
        contactPointId: p1a,
        fullName: 'Alice Vance',
        avatarUrl: `${root}/${f.first.leadId}/deliveries/${f.first.qualifiedLeadId}/contact-avatars/${c1Id}/${p1a}/${v1}`,
      }],
    },
  });

  // Image endpoint also denies locally suppressed / opted-out / role-email points with 404 NOT_FOUND + discarded audit
  for (const [badPoint, mutateState] of [
    [row4Role, () => {}],
    [row6Blank, () => {}],
    [row1a, state => { state.optOut = true; }],
    [row1a, state => { state.blocked = true; }],
  ]) {
    const fImg = avatarFixture(false);
    for (const cid of [c2Id, c3Id, c4Id, c5Id, c6Id]) {
      fImg.first.snapshot.contact_refs.push({ contact_id: cid, personal_data: true, has_verified_contact_point: true });
    }
    const targetRow = badPoint.contactId === c1Id
      ? { ...badPoint, contactId: fImg.first.snapshot.contact_refs[0].contact_id }
      : badPoint;
    mutateState(fImg);
    const { restore: restoreSingle } = transport(t, fImg, () => ({
      contacts: [{ ...targetRow, contentBase64: validWebpBase64 }],
    }));
    const ctrlImg = new EmployeeCustomersController(service(fImg));
    const url = `${root}/${fImg.first.leadId}/deliveries/${fImg.first.qualifiedLeadId}/contact-avatars/${targetRow.contactId}/${targetRow.contactPointId}/${targetRow.avatarVersion}`;
    await assert.rejects(
      ctrlImg.contactAvatarImage(request(url, fImg.who), mockImageResponse(), fImg.first.leadId, fImg.first.qualifiedLeadId, targetRow.contactId, targetRow.contactPointId, targetRow.avatarVersion),
      notFound,
    );
    restoreSingle();
    assert.deepEqual(fImg.audits.map(a => a.action), ['employee.customer.read.discarded']);
  }
});

test('P6 multi-delivery lead deduplicates preferring latest delivery and rejects mid-loop delivery set change', async t => {
  const f = avatarFixture(false);
  const older = f.first;
  const newer = {
    ...anotherDelivery(older),
    deliveredAt: new Date(Date.now() - 5000),
  };
  f.rows = [older, newer];
  const sharedVersion = id();
  const olderPointId = id(), newerPointId = id();
  const contactId = older.snapshot.contact_refs[0].contact_id;
  const controller = new EmployeeCustomersController(service(f));

  const { calls, restore } = transport(t, f, ({ check }) => ({
    contacts: [{
      contactId,
      contactPointId: check.claim.target.qualifiedLeadId === newer.qualifiedLeadId ? newerPointId : olderPointId,
      name: 'Elena Rostova',
      nameDerivedPendingReview: false,
      email: 'elena@buyer.test',
      avatarVersion: sharedVersion,
    }],
  }));
  const res = await controller.contactAvatars(request(`${root}/${older.leadId}/contact-avatars`, f.who), older.leadId);
  restore();
  assert.equal(calls.length, 2);
  assert.equal(res.data.contacts.length, 1);
  assert.equal(res.data.contacts[0].qualifiedLeadId, newer.qualifiedLeadId);
  assert.equal(res.data.contacts[0].contactPointId, newerPointId);

  // If a delivery changes during the multi-delivery loop, reject with 409 CUSTOMER_VIEW_CHANGED
  let seenCalls = 0;
  const { restore: restoreChanged } = transport(t, f, () => {
    if (++seenCalls === 2) older.revision = id();
    return {
      contacts: [{
        contactId, contactPointId: id(), name: 'Elena Rostova',
        nameDerivedPendingReview: false, email: 'elena@buyer.test', avatarVersion: sharedVersion,
      }],
    };
  });
  await assert.rejects(
    controller.contactAvatars(request(`${root}/${older.leadId}/contact-avatars`, f.who), older.leadId),
    changed,
  );
  restoreChanged();
});

test('P6 same-origin guard, URL/UUID validation, contract mismatch and invalid WebP errors fail closed', async t => {
  const f = avatarFixture(true);
  const controller = new EmployeeCustomersController(service(f));
  const c = avatarContact(f);
  const { leadId, qualifiedLeadId } = f.first;
  const listPath = `${root}/${leadId}/contact-avatars`;
  const imgPath = `${root}/${leadId}/deliveries/${qualifiedLeadId}/contact-avatars/${c.contactId}/${c.contactPointId}/${c.avatarVersion}`;

  // Cross-origin headers are blocked before any DB or engine call
  for (const headers of [
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' },
    { origin: 'null' },
    { origin: 'https://evil.example', host: 'app.gainos.test' },
    { referer: 'https://evil.example/page', host: 'app.gainos.test' },
  ]) {
    assert.throws(() => controller.contactAvatars({ ...request(listPath, f.who), protocol: 'https', headers }, leadId), originForbidden);
    const res = mockImageResponse();
    await assert.rejects(
      controller.contactAvatarImage({ ...request(imgPath, f.who), protocol: 'https', headers }, res, leadId, qualifiedLeadId, c.contactId, c.contactPointId, c.avatarVersion),
      originForbidden,
    );
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
  }
  assert.equal(f.transactions.length, 0);

  // Query parameters, bodies and non-lowercase UUIDs are rejected with 400 VALIDATION_ERROR
  const invalid = denied('VALIDATION_ERROR', 400);
  assert.throws(() => controller.contactAvatars(request(`${listPath}?limit=1`, f.who), leadId), invalid);
  assert.throws(() => controller.contactAvatars(request(listPath, f.who), leadId.toUpperCase()), invalid);
  await assert.rejects(
    controller.contactAvatarImage(request(`${imgPath}?raw=1`, f.who), mockImageResponse(), leadId, qualifiedLeadId, c.contactId, c.contactPointId, c.avatarVersion),
    invalid,
  );
  await assert.rejects(
    controller.contactAvatarImage(request(imgPath, f.who), mockImageResponse(), leadId, qualifiedLeadId, c.contactId, c.contactPointId, 'not-a-uuid'),
    invalid,
  );

  // Contract mismatches (nameDerivedPendingReview=true, wrong avatarVersion, >1 image rows, >86000 base64) -> 502 CUSTOMER_CONTRACT_MISMATCH
  for (const badPayload of [
    { contacts: [{ ...c, nameDerivedPendingReview: true, contentBase64: validWebpBase64 }] },
    { contacts: [{ ...c, avatarVersion: id(), contentBase64: validWebpBase64 }] },
    { contacts: [{ ...c, contentBase64: validWebpBase64 }, { ...c, contactPointId: id(), contentBase64: validWebpBase64 }] },
    { contacts: [{ ...c, contentBase64: 'A'.repeat(86004) }] },
    { contacts: [{ ...c, contentBase64: validWebpBase64, extraField: true }] },
  ]) {
    const fBad = avatarFixture(true);
    const cBad = { ...c, contactId: fBad.first.snapshot.contact_refs[0].contact_id };
    const fixedPayload = {
      contacts: badPayload.contacts.map((row, idx) => ({
        ...row,
        contactId: cBad.contactId,
        contactPointId: idx === 0 ? cBad.contactPointId : row.contactPointId,
        avatarVersion: row.avatarVersion === c.avatarVersion ? cBad.avatarVersion : row.avatarVersion,
      })),
    };
    const { restore } = transport(t, fBad, () => fixedPayload);
    const ctrlBad = new EmployeeCustomersController(service(fBad));
    const url = `${root}/${fBad.first.leadId}/deliveries/${fBad.first.qualifiedLeadId}/contact-avatars/${cBad.contactId}/${cBad.contactPointId}/${cBad.avatarVersion}`;
    await assert.rejects(
      ctrlBad.contactAvatarImage(request(url, fBad.who), mockImageResponse(), fBad.first.leadId, fBad.first.qualifiedLeadId, cBad.contactId, cBad.contactPointId, cBad.avatarVersion),
      mismatch,
    );
    restore();
    assert.deepEqual(fBad.audits.map(a => a.action), ['employee.customer.read.discarded']);
  }

  // Non-WebP or malformed RIFF/WebP binary in contentBase64 -> 502 CONTACT_AVATAR_UPSTREAM_INVALID + discarded audit
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array(24).fill(0)]);
  const badRiff = Buffer.from(validWebp);
  badRiff.write('WAVE', 8, 'ascii');
  for (const badBase64 of [
    pngBytes.toString('base64'),
    badRiff.toString('base64'),
    'not-valid-base64!!!',
  ]) {
    const fWebp = avatarFixture(false);
    const cWebp = avatarContact(fWebp);
    const { restore } = transport(t, fWebp, () => ({
      contacts: [{ ...cWebp, contentBase64: badBase64 }],
    }));
    const ctrlWebp = new EmployeeCustomersController(service(fWebp));
    const url = `${root}/${fWebp.first.leadId}/deliveries/${fWebp.first.qualifiedLeadId}/contact-avatars/${cWebp.contactId}/${cWebp.contactPointId}/${cWebp.avatarVersion}`;
    const res = mockImageResponse();
    await assert.rejects(
      ctrlWebp.contactAvatarImage(request(url, fWebp.who), res, fWebp.first.leadId, fWebp.first.qualifiedLeadId, cWebp.contactId, cWebp.contactPointId, cWebp.avatarVersion),
      upstreamInvalid,
    );
    restore();
    assert.equal(res.body, null);
    assert.deepEqual(fWebp.audits.map(a => a.action), ['employee.customer.read.discarded']);
  }
});

const { reviewAddressKey } = api('./dist/outreach/outreach-recipient-review.store.js');

test('P6 post-audit final short transaction rechecks all deliveries, ownership, grants, opt-out, suppression and holds without a second remote fetch in both modes', async t => {
  function withRecipientHold(f, isCompanyHeld, isPointHeld) {
    const orig = f.db.withWorkspace.bind(f.db);
    f.db.withWorkspace = (ws, fn, opts) => orig(ws, tx => {
      tx.outreachRecipientReview = {
        findMany: async ({ where }) => {
          if (where?.addressKey) {
            const heldEmail = isPointHeld();
            if (!heldEmail) return [];
            const key = reviewAddressKey(pii, ws, heldEmail.trim().toLowerCase());
            return where.addressKey.in?.includes(key) ? [{ addressKey: key }] : [];
          }
          if (isCompanyHeld()) {
            const domainKey = reviewAddressKey(pii, ws, 'domain\0' + f.first.snapshot.company_ref.domain.toLowerCase());
            return [{ companyKey: null, domainKey }];
          }
          return [];
        },
      };
      return fn(tx);
    }, opts);
  }

  function onGrantedAudit(f, hook) {
    const orig = f.db.withWorkspace.bind(f.db);
    f.db.withWorkspace = (ws, fn, opts) => orig(ws, tx => {
      const origCreate = tx.auditLog.create.bind(tx.auditLog);
      tx.auditLog.create = async args => {
        const res = await origCreate(args);
        if (args.data?.action === 'employee.customer.read.granted') {
          await hook(args.data);
        }
        return res;
      };
      return fn(tx);
    }, opts);
  }

  for (const useLegacy of [false, true]) {
    // 1. Multi-delivery list: same person visible in two deliveries; after first delivery commits,
    // second transport (or second auditLog.create) flips optOut / blocked / point-hold -> FIRST response is 0 rows, no 2nd remote pass!
    for (const trigger of ['second_transport', 'second_audit']) {
      for (const restriction of ['optOut', 'blocked', 'pointHold']) {
        const f = avatarFixture(useLegacy);
        const older = f.first;
        const newer = { ...anotherDelivery(older), deliveredAt: new Date(Date.now() - 5000) };
        f.rows = [older, newer];
        let heldEmail = null;
        withRecipientHold(f, () => false, () => heldEmail);
        const sharedVersion = id();
        const contactId = older.snapshot.contact_refs[0].contact_id;
        const email = 'elena.multi@buyer.test';
        const applyChange = () => {
          if (restriction === 'optOut') f.optOut = true;
          else if (restriction === 'blocked') f.blocked = true;
          else heldEmail = email;
        };
        let grantedCount = 0;
        if (trigger === 'second_audit') {
          onGrantedAudit(f, () => {
            if (++grantedCount === 2) applyChange();
          });
        }
        let remoteCalls = 0;
        const { calls, restore } = transport(t, f, () => {
          if (++remoteCalls === 2 && trigger === 'second_transport') applyChange();
          return {
            contacts: [{
              contactId, contactPointId: id(), name: 'Elena Rostova',
              nameDerivedPendingReview: false, email, avatarVersion: sharedVersion,
            }],
          };
        });
        const controller = new EmployeeCustomersController(service(f));
        const res = await controller.contactAvatars(request(`${root}/${older.leadId}/contact-avatars`, f.who), older.leadId);
        restore();
        assert.equal(calls.length, 2, `expected 1 fetch per delivery without extra refetch (${useLegacy}/${trigger}/${restriction})`);
        assert.deepEqual(res, { data: { leadId: older.leadId, contacts: [] } });
      }
    }

    // 2. Multi-delivery list: reassignment, expiry, company hold or suspension during second audit aborts release & discards both deliveries
    for (const [mutate, expectedErr] of [
      [f => { f.rows = []; }, notFound],
      [f => { f.rows[0].ownerId = id(); f.rows[1].ownerId = id(); }, notFound],
      [f => { f.rows[0].validUntil = new Date(Date.now() - 1000); }, changed],
      [f => { f.active = false; }, actionDenied],
      [f => { f.revoked = true; }, authRequired],
      [(_f, holdCompany) => { holdCompany(); }, notFound],
      ...(!useLegacy ? [[f => { f.grants = f.grants.filter(g => g.action !== 'contact.read'); }, actionDenied]] : []),
    ]) {
      const f = avatarFixture(useLegacy);
      const older = f.first;
      const newer = { ...anotherDelivery(older), deliveredAt: new Date(Date.now() - 5000) };
      f.rows = [older, newer];
      let companyHeld = false;
      withRecipientHold(f, () => companyHeld, () => null);
      let grantedCount = 0;
      onGrantedAudit(f, () => {
        if (++grantedCount === 2) mutate(f, () => { companyHeld = true; });
      });
      const sharedVersion = id();
      const contactId = older.snapshot.contact_refs[0].contact_id;
      const { calls, restore } = transport(t, f, () => ({
        contacts: [{
          contactId, contactPointId: id(), name: 'Elena Rostova',
          nameDerivedPendingReview: false, email: 'elena@buyer.test', avatarVersion: sharedVersion,
        }],
      }));
      const controller = new EmployeeCustomersController(service(f));
      await assert.rejects(
        controller.contactAvatars(request(`${root}/${older.leadId}/contact-avatars`, f.who), older.leadId),
        expectedErr,
      );
      restore();
      assert.equal(calls.length, 2);
      assert.equal(f.audits.filter(a => a.action === 'employee.customer.read.discarded').length, 2);
    }

    // 3. Single-image path: state changes AFTER auditLog.create waits (reassignment f.rows=[], optOut, blocked, pointHold, companyHold, pause, revoke, grant drop)
    // must NEVER release the 30-byte WebP on the first request and must NOT issue a second remote fetch!
    for (const [mutate, expectedErr] of [
      [f => { f.rows = []; }, notFound],
      [f => { f.first.ownerId = id(); }, notFound],
      [f => { f.optOut = true; }, notFound],
      [f => { f.blocked = true; }, notFound],
      [(_f, hooks) => { hooks.holdPoint(); }, notFound],
      [(_f, hooks) => { hooks.holdCompany(); }, notFound],
      [f => { f.first.validUntil = new Date(Date.now() - 1000); }, notFound],
      [f => { f.active = false; }, actionDenied],
      [f => { f.revoked = true; }, authRequired],
      [f => { f.first.engagementVersion += 1; }, changed],
      ...(!useLegacy ? [[f => { f.grants = f.grants.filter(g => g.action !== 'contact.read'); }, actionDenied]] : []),
    ]) {
      const f = avatarFixture(useLegacy);
      const c = avatarContact(f);
      let companyHeld = false, pointHeld = null;
      withRecipientHold(f, () => companyHeld, () => pointHeld);
      onGrantedAudit(f, () => {
        mutate(f, {
          holdPoint: () => { pointHeld = c.email; },
          holdCompany: () => { companyHeld = true; },
        });
      });
      const { calls, restore } = transport(t, f, () => ({
        contacts: [{ ...c, contentBase64: validWebpBase64 }],
      }));
      const controller = new EmployeeCustomersController(service(f));
      const imgUrl = `${root}/${f.first.leadId}/deliveries/${f.first.qualifiedLeadId}/contact-avatars/${c.contactId}/${c.contactPointId}/${c.avatarVersion}`;
      const res = mockImageResponse();
      await assert.rejects(
        controller.contactAvatarImage(request(imgUrl, f.who), res, f.first.leadId, f.first.qualifiedLeadId, c.contactId, c.contactPointId, c.avatarVersion),
        expectedErr,
      );
      restore();
      assert.equal(calls.length, 1, 'must not issue a second remote request');
      assert.equal(res.body, null, 'must never release WebP bytes when post-audit recheck fails');
      assert.equal(res.statusCode, 0);
      assert.equal(f.audits.at(-1)?.action, 'employee.customer.read.discarded');
    }

    // 4. Valid control: with post-audit recheck active and no concurrent revocation, both list and 30-byte WebP succeed with 1 remote call each
    const fOk = avatarFixture(useLegacy);
    const cOk = avatarContact(fOk);
    withRecipientHold(fOk, () => false, () => null);
    let auditWaited = 0;
    onGrantedAudit(fOk, async () => {
      await new Promise(resolve => setImmediate(resolve));
      auditWaited++;
    });
    const { calls: okCalls, restore: restoreOk } = transport(t, fOk, ({ check }) =>
      check.claim.action === 'avatars'
        ? { contacts: [cOk] }
        : { contacts: [{ ...cOk, contentBase64: validWebpBase64 }] },
    );
    const ctrlOk = new EmployeeCustomersController(service(fOk));
    const okList = await ctrlOk.contactAvatars(request(`${root}/${fOk.first.leadId}/contact-avatars`, fOk.who), fOk.first.leadId);
    assert.equal(okList.data.contacts.length, 1);
    const okImg = mockImageResponse();
    await ctrlOk.contactAvatarImage(
      request(okList.data.contacts[0].avatarUrl, fOk.who), okImg,
      fOk.first.leadId, fOk.first.qualifiedLeadId, cOk.contactId, cOk.contactPointId, cOk.avatarVersion,
    );
    restoreOk();
    assert.equal(auditWaited, 2);
    assert.equal(okCalls.length, 2);
    assert.equal(okImg.statusCode, 200);
    assert.equal(okImg.body?.length, validWebp.length);

    // 5. Expiry boundary across multiple deliveries & post-audit wait:
    // Delivery 1 returns a valid avatar with meta.validUntil = +200ms, Delivery 2 returns empty after +300ms ->
    // Delivery 1's meta.validUntil has expired before release, so NOTHING is released (503 unavailable + both discarded)!
    {
      const fExp = avatarFixture(useLegacy);
      const older = fExp.first;
      const newer = { ...anotherDelivery(older), deliveredAt: new Date(Date.now() - 5000) };
      fExp.rows = [older, newer];
      const cExp = avatarContact(fExp);
      let callIndex = 0;
      const mock = t.mock.method(globalThis, 'fetch', async (_url, options) => {
        const { payload } = await verifyRead(options.headers.authorization.slice(7));
        const check = { userId: payload.sub, workspaceId: payload.workspace, exp: payload.exp, claim: payload.employeeLeadRead };
        const authority = await fExp.check(check);
        assert.equal(authority.allowed, true);
        if (++callIndex === 1) {
          const raw = reply(check, authority, { contacts: [cExp] });
          raw.meta.validUntil = new Date(Date.now() + 200).toISOString();
          return Response.json(raw);
        }
        await new Promise(resolve => setTimeout(resolve, 300));
        return Response.json(reply(check, authority, { contacts: [] }));
      });
      const ctrlExp = new EmployeeCustomersController(service(fExp));
      await assert.rejects(
        ctrlExp.contactAvatars(request(`${root}/${older.leadId}/contact-avatars`, fExp.who), older.leadId),
        unavailable,
      );
      mock.mock.restore();
      assert.equal(callIndex, 2);
      assert.equal(fExp.audits.filter(a => a.action === 'employee.customer.read.discarded').length, 2);
    }

    // 5b. Delivery 1 passes its own final-tx recheck, then expires while Delivery 2's final-tx recheck is awaiting ->
    // post-await synchronous check catches Delivery 1's expired metaValidUntil and discards both!
    {
      const fLate = avatarFixture(useLegacy);
      const older = fLate.first;
      const newer = { ...anotherDelivery(older), deliveredAt: new Date(Date.now() - 5000) };
      fLate.rows = [older, newer];
      const cLate = avatarContact(fLate);
      let grantedSeen = 0;
      onGrantedAudit(fLate, () => { grantedSeen++; });
      let finalConsentChecks = 0;
      const origWs = fLate.db.withWorkspace.bind(fLate.db);
      fLate.db.withWorkspace = (ws, fn, opts) => origWs(ws, tx => {
        const origFind = tx.outreachConsent.findFirst.bind(tx.outreachConsent);
        tx.outreachConsent.findFirst = async args => {
          // After both deliveries have logged granted audits, delay the 2nd delivery's final-tx check past Delivery 1's +120ms deadline
          if (grantedSeen === 2 && ++finalConsentChecks === 2) {
            await new Promise(resolve => setTimeout(resolve, 160));
          }
          return origFind(args);
        };
        return fn(tx);
      }, opts);
      let callIdx = 0;
      const mock = t.mock.method(globalThis, 'fetch', async (_url, options) => {
        const { payload } = await verifyRead(options.headers.authorization.slice(7));
        const check = { userId: payload.sub, workspaceId: payload.workspace, exp: payload.exp, claim: payload.employeeLeadRead };
        const authority = await fLate.check(check);
        assert.equal(authority.allowed, true);
        const raw = reply(check, authority, { contacts: [cLate] });
        if (++callIdx === 1) {
          raw.meta.validUntil = new Date(Date.now() + 120).toISOString();
        }
        return Response.json(raw);
      });
      const ctrlLate = new EmployeeCustomersController(service(fLate));
      await assert.rejects(
        ctrlLate.contactAvatars(request(`${root}/${older.leadId}/contact-avatars`, fLate.who), older.leadId),
        unavailable,
      );
      mock.mock.restore();
      assert.equal(callIdx, 2);
      assert.equal(fLate.audits.filter(a => a.action === 'employee.customer.read.discarded').length, 2);
    }

    // 6. Image & single-delivery list also reject if meta.validUntil or browser initialExp expires during auditLog.create wait
    for (const [kind, expected] of [
      ['metaValidUntil', unavailable],
      ['initialExp', authRequired],
    ]) {
      const fSingleExp = avatarFixture(useLegacy);
      if (kind === 'initialExp') {
        fSingleExp.who.initialExp = Math.floor(Date.now() / 1000) + 1;
      }
      const cSingle = avatarContact(fSingleExp);
      onGrantedAudit(fSingleExp, async () => {
        if (kind === 'metaValidUntil') {
          await new Promise(resolve => setTimeout(resolve, 160));
        } else {
          fSingleExp.who.initialExp = Math.floor(Date.now() / 1000) - 1;
        }
      });
      const mock = t.mock.method(globalThis, 'fetch', async (_url, options) => {
        const { payload } = await verifyRead(options.headers.authorization.slice(7));
        const check = { userId: payload.sub, workspaceId: payload.workspace, exp: payload.exp, claim: payload.employeeLeadRead };
        const authority = await fSingleExp.check(check);
        assert.equal(authority.allowed, true);
        const raw = reply(check, authority, { contacts: [{ ...cSingle, contentBase64: validWebpBase64 }] });
        if (kind === 'metaValidUntil') {
          raw.meta.validUntil = new Date(Date.now() + 100).toISOString();
        }
        return Response.json(raw);
      });
      const ctrlSingle = new EmployeeCustomersController(service(fSingleExp));
      const imgUrl = `${root}/${fSingleExp.first.leadId}/deliveries/${fSingleExp.first.qualifiedLeadId}/contact-avatars/${cSingle.contactId}/${cSingle.contactPointId}/${cSingle.avatarVersion}`;
      const resSingle = mockImageResponse();
      await assert.rejects(
        ctrlSingle.contactAvatarImage(
          request(imgUrl, fSingleExp.who), resSingle,
          fSingleExp.first.leadId, fSingleExp.first.qualifiedLeadId, cSingle.contactId, cSingle.contactPointId, cSingle.avatarVersion,
        ),
        expected,
      );
      mock.mock.restore();
      assert.equal(resSingle.body, null);
      assert.equal(fSingleExp.audits.at(-1)?.action, 'employee.customer.read.discarded');
    }
  }
});

test('P6 CONTACT_AVATAR_WORKSPACES gates admin read/reject, Idempotency-Key replay, all 6 cross-page surfaces and sales avatars without altering ordinary data permissions', async t => {
  const { NotFoundException, UnauthorizedException } = api('@nestjs/common');
  const { Reflector } = api('@nestjs/core');
  const { firstValueFrom, from } = api('rxjs');
  const { ContactAvatarsController } = api('./dist/tenant/contact-avatars.controller.js');
  const { ContactAvatarsService } = api('./dist/tenant/contact-avatars.service.js');
  const { IdempotencyInterceptor } = api('./dist/shared/idempotency.interceptor.js');
  const { ChatQueryService } = api('./dist/channels/chat/chat-query.service.js');
  const {
    canonicalPeerKeyFor,
    computePeerRecipientBindingHash,
  } = api('./dist/channels/chat/chat-peer-identity.js');
  const { OutreachReplyService } = api('./dist/outreach/outreach-reply.service.js');
  const { OutreachInboundThreadsService } = api('./dist/outreach/outreach-inbound-threads.service.js');
  const { OutreachRecipientReviewService } = api('./dist/outreach/outreach-recipient-review.service.js');
  const { readPurchases } = api('./dist/purchases/purchase-read.js');
  const { PurchaseQuoteService } = api('./dist/purchases/purchase-quote.service.js');

  const avatarDisabled = error =>
    error instanceof NotFoundException &&
    error.getResponse()?.error?.code === 'CONTACT_AVATAR_DISABLED' &&
    error.getStatus() === 404;

  const pilotWs = id();
  const nonPilotWs = id();
  const pilotAdmin = { workspaceId: pilotWs, userId: id(), role: 'admin', jti: id(), exp: now() + 600 };
  const nonPilotAdmin = { workspaceId: nonPilotWs, userId: id(), role: 'admin', jti: id(), exp: now() + 600 };
  const contactId = id();
  const avatarVersion = id();

  // 1. Admin photo read & reject: default empty allowlist and non-pilot workspace are rejected before DB/engine/audit,
  // while pilot workspace succeeds and mid-flight allowlist removal aborts before releasing bytes.
  const runtimeConfig = {
    CONTACT_AVATAR_ENABLED: true,
    CONTACT_AVATAR_WORKSPACES: [],
  };
  let adminDbTxCalls = 0;
  let adminEngineCalls = 0;
  let dropPilotMidFlight = false;
  const adminAudits = [];

  const adminPrisma = {
    withWorkspace: async (ws, fn) => {
      adminDbTxCalls += 1;
      return fn({
        $executeRaw: async () => 1,
        $queryRaw: async () => [{ allowed: true }],
        workspace: { findUnique: async () => ({ status: 'ACTIVE' }) },
        membership: {
          findFirst: async ({ where }) => ({
            id: id(),
            workspaceId: ws,
            userId: where.userId,
            role: 'admin',
            status: 'active',
            workspace: { status: 'ACTIVE', employeePolicy: null, ownerActivation: null },
          }),
        },
        session: {
          findUnique: async ({ where }) => ({
            jti: where.jti,
            realm: 'tenant',
            subjectType: 'user',
            subjectId: ws === pilotWs ? pilotAdmin.userId : nonPilotAdmin.userId,
            workspaceId: ws,
            revokedAt: null,
            expiresAt: new Date(Date.now() + 600_000),
          }),
        },
      });
    },
  };
  const adminEngine = {
    call: async (_actor, method, path) => {
      adminEngineCalls += 1;
      if (method === 'GET') {
        assert.equal(path, `/contact-avatars/${contactId}/${avatarVersion}`);
        if (dropPilotMidFlight) runtimeConfig.CONTACT_AVATAR_WORKSPACES = [];
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          headers: new Headers(),
          body: { data: { contentBase64: validWebpBase64, contactId, version: avatarVersion, workspaceId: pilotWs } },
        };
      }
      assert.equal(method, 'POST');
      assert.equal(path, `/contact-avatars/${contactId}/${avatarVersion}/reject`);
      return {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        headers: new Headers(),
        body: { data: { changed: true } },
      };
    },
    clientException: (status, body) => new Error(`upstream ${status}: ${JSON.stringify(body)}`),
  };
  const adminAvatarService = new ContactAvatarsService(
    adminPrisma,
    adminEngine,
    { record: async entry => { adminAudits.push(entry); } },
    { configured: false },
    undefined,
    runtimeConfig,
  );
  const adminAvatarController = new ContactAvatarsController(adminAvatarService);

  const makeAdminReq = (url, tenant, method = 'GET', extraHeaders = {}) => {
    const normalizedHeaders = Object.fromEntries(
      Object.entries({
        host: 'app.gainos.test',
        'sec-fetch-site': 'same-origin',
        ...(method === 'POST' ? { origin: 'https://app.gainos.test', 'content-type': 'application/json' } : {}),
        ...extraHeaders,
      }).map(([k, v]) => [k.toLowerCase(), v]),
    );
    return {
      method,
      protocol: 'https',
      path: url.split('?')[0],
      originalUrl: url,
      headers: normalizedHeaders,
      tenant,
      get(name) {
        return normalizedHeaders[name.toLowerCase()];
      },
    };
  };

  const readPath = `/api/contact-avatars/${contactId}/${avatarVersion}`;
  const rejectPath = `${readPath}/reject`;

  // 1a. Default empty CONTACT_AVATAR_WORKSPACES = [] rejects even when CONTACT_AVATAR_ENABLED = true
  assert.equal(adminAvatarService.isEnabled(), false);
  assert.equal(adminAvatarService.isWorkspaceEnabled(pilotWs), false);
  assert.equal(adminAvatarService.canReadPersonalAvatars(pilotAdmin), false);
  const blockedDefaultRes = mockImageResponse();
  await assert.rejects(
    adminAvatarController.read(makeAdminReq(readPath, pilotAdmin), blockedDefaultRes, contactId, avatarVersion),
    avatarDisabled,
  );
  assert.equal(blockedDefaultRes.body, null);
  await assert.rejects(
    adminAvatarController.reject(makeAdminReq(rejectPath, pilotAdmin, 'POST'), contactId, avatarVersion, {}),
    avatarDisabled,
  );
  assert.equal(adminDbTxCalls, 0);
  assert.equal(adminEngineCalls, 0);
  assert.equal(adminAudits.length, 0);

  // Auth / role precedence is preserved when unauthenticated, identityOnly or ordinary member calls directly
  await assert.rejects(
    adminAvatarService.assertAdminContactProfileAccess(null),
    err => err instanceof UnauthorizedException && err.getResponse()?.error?.code === 'AUTH_REQUIRED',
  );
  await assert.rejects(
    adminAvatarService.assertAdminContactProfileAccess({ ...pilotAdmin, identityOnly: true }),
    err => err instanceof ForbiddenException && err.getResponse()?.error?.code === 'COMPANY_ACCESS_PENDING',
  );
  await assert.rejects(
    adminAvatarService.assertAdminContactProfileAccess({ ...pilotAdmin, role: 'member' }),
    err => err instanceof ForbiddenException && err.getResponse()?.error?.code === 'ADMIN_REQUIRED',
  );

  // 1b. Enable pilotWs only: pilotWs succeeds while nonPilotWs is rejected with 0 DB/engine/audit calls
  runtimeConfig.CONTACT_AVATAR_WORKSPACES = [`  ${pilotWs.toUpperCase()} `];
  assert.equal(adminAvatarService.isEnabled(), true);
  assert.equal(adminAvatarService.isWorkspaceEnabled(pilotWs), true);
  assert.equal(adminAvatarService.isWorkspaceEnabled(nonPilotWs), false);
  assert.equal(adminAvatarService.canReadPersonalAvatars(pilotAdmin), true);
  assert.equal(adminAvatarService.canReadPersonalAvatars(nonPilotAdmin), false);

  const nonPilotReadRes = mockImageResponse();
  await assert.rejects(
    adminAvatarController.read(makeAdminReq(readPath, nonPilotAdmin), nonPilotReadRes, contactId, avatarVersion),
    avatarDisabled,
  );
  assert.equal(nonPilotReadRes.body, null);
  await assert.rejects(
    adminAvatarController.reject(makeAdminReq(rejectPath, nonPilotAdmin, 'POST'), contactId, avatarVersion, {}),
    avatarDisabled,
  );
  assert.equal(adminDbTxCalls, 0);
  assert.equal(adminEngineCalls, 0);
  assert.equal(adminAudits.length, 0);

  const pilotReadRes = mockImageResponse();
  await adminAvatarController.read(makeAdminReq(readPath, pilotAdmin), pilotReadRes, contactId, avatarVersion);
  assert.equal(pilotReadRes.statusCode, 200);
  assert.ok(Buffer.isBuffer(pilotReadRes.body) && pilotReadRes.body.equals(validWebp));
  assert.equal(adminEngineCalls, 1);

  const replayIdempotencyId = id();
  const pilotRejectRes = await adminAvatarController.reject(
    makeAdminReq(rejectPath, pilotAdmin, 'POST', { ['idempotency' + '-key']: replayIdempotencyId }),
    contactId,
    avatarVersion,
    {},
  );
  assert.deepEqual(pilotRejectRes, { data: { changed: true } });
  assert.equal(adminEngineCalls, 2);
  assert.equal(adminAudits.length, 1);

  // 1c. IdempotencyInterceptor cannot cache or replay reject across allowlist removal (@OwnsRequestIdempotency)
  let idempotencyLedgerClaims = 0;
  const interceptor = new IdempotencyInterceptor(
    {
      requestHash: () => 'fixed-hash',
      claim: async () => {
        idempotencyLedgerClaims += 1;
        return { kind: 'existing', record: { requestHash: 'fixed-hash', responseStatus: 200, responseBody: { data: { changed: true } } } };
      },
      complete: async () => true,
      release: async () => {},
    },
    new Reflector(),
    adminPrisma,
  );
  runtimeConfig.CONTACT_AVATAR_WORKSPACES = [];
  const idemReq = makeAdminReq(rejectPath, pilotAdmin, 'POST', { ['idempotency' + '-key']: replayIdempotencyId });
  idemReq.body = {};
  idemReq.params = { contactId, version: avatarVersion };
  // Invoke IdempotencyInterceptor forwarding directly to ContactAvatarsController.reject to prove claim() is bypassed (@OwnsRequestIdempotency) and non-allowlisted replay is rejected:
  await assert.rejects(
    firstValueFrom(
      interceptor.intercept(
        {
          getClass: () => ContactAvatarsController,
          getHandler: () => ContactAvatarsController.prototype.reject,
          switchToHttp: () => ({ getRequest: () => idemReq, getResponse: () => ({ statusCode: 200, headersSent: false }) }),
        },
        {
          handle: () => from(adminAvatarController.reject(idemReq, contactId, avatarVersion, {})),
        },
      ),
    ),
    avatarDisabled,
  );
  assert.equal(idempotencyLedgerClaims, 0, 'ContactAvatarsController.reject must bypass BFF idempotency cache replay');

  // 1d. Mid-flight removal of pilotWs from CONTACT_AVATAR_WORKSPACES aborts readAvatarImage before releasing bytes
  runtimeConfig.CONTACT_AVATAR_WORKSPACES = [pilotWs];
  dropPilotMidFlight = true;
  const midFlightRes = mockImageResponse();
  await assert.rejects(
    adminAvatarController.read(makeAdminReq(readPath, pilotAdmin), midFlightRes, contactId, avatarVersion),
    avatarDisabled,
  );
  assert.equal(midFlightRes.body, null);
  assert.equal(midFlightRes.statusCode, 0);

  // 2. All 6 cross-page surfaces: nonPilotWs issues ZERO extra avatar DB/decrypt/channelDb/engine queries
  // and keeps normal business payloads intact, while pilotWs resolves avatars on the SAME service instance.
  const companyId = id();
  const sellerCompanyId = id();
  const leadId = id();
  const qualifiedLeadId = id();
  const alicePointId = id();
  const convId = id();
  const buyerId = id();
  const projectId = id();
  const srcChatId = id();
  const replyId = id();
  const threadId = id();
  const reviewId = id();
  const draftId = id();
  const quoteId = id();

  let crossEngineCalls = 0;
  let crossChannelDbCalls = 0;
  let extraAvatarSqlCalls = 0;
  const observedInboundTakes = [];

  const { FollowupMailLinksService } = api('./dist/followup/mail-links.service.js');
  const links = new FollowupMailLinksService(pii);
  const senderKeys = email => links.addressKeys(pilotWs, email).map(subjectId => ({ subjectId }));
  const sender = { phone: '491709998877@s.whatsapp.net', email: 'alice@pilot.example',
    kind: 'REPLY', subjects: senderKeys('alice@pilot.example') };
  const crossAvatars = new ContactAvatarsService(
    {},
    {
      call: async (actor, _method, path) => {
        crossEngineCalls += 1;
        assert.equal(actor.workspaceId, pilotWs, 'non-pilot workspace must never trigger engine canonical-company lookup');
        const cid = path.split('/').pop();
        return {
          status: 200,
          contentType: 'application/json',
          headers: {},
          body: {
            data: {
              company: {
                id: cid,
                status: 'ENRICHED',
                contacts: [
                  {
                    id: contactId,
                    fullName: 'Alice Pilot',
                    affiliationStatus: 'CURRENT',
                    nameDerivedPendingReview: false,
                    avatarUrl: `/api/contact-avatars/${contactId}/${avatarVersion}`,
                    contactPoints: [
                      { id: alicePointId, type: 'email', value: 'alice@pilot.example', status: 'VALID', verificationState: 'VALID' },
                      { id: id(), type: 'whatsapp', value: '+49 170 9998877', status: 'VALID', verificationState: 'VALID' },
                    ],
                  },
                ],
              },
            },
          },
        };
      },
    },
    undefined,
    {
      configured: true,
      query: async (_sql, params) => {
        crossChannelDbCalls += 1;
        assert.equal(params?.[0], pilotWs, 'non-pilot workspace must never trigger channelDb avatar context lookup');
        if (String(_sql).includes('FROM channels.chat_context_links')) {
          return { rows: [], rowCount: 0 };
        }
        return {
          rows: [{
            id: convId,
            personal_sender_identifier: sender.phone,
            primary_pn_jid: '491709998877@s.whatsapp.net',
            primary_lid_jid: null,
          }],
          rowCount: 1,
        };
      },
    },
    { requireKeyring: () => pii.requireKeyring(), decryptNullableField: (_ws, value) => value },
    { CONTACT_AVATAR_ENABLED: true, CONTACT_AVATAR_WORKSPACES: [pilotWs] },
  );

  const buildCrossSurfaces = (wsId, actorUserId) => {
    const peerKey = canonicalPeerKeyFor({
      peerPhoneJid: '491709998877@s.whatsapp.net',
      peerLid: null,
      sender: '491709998877@s.whatsapp.net',
      conversationId: convId,
    });
    const bindingHash = computePeerRecipientBindingHash({
      workspaceId: wsId,
      conversationId: convId,
      peerCanonicalKey: peerKey,
    });
    // This compatibility fixture predates classified mailboxes and bound batches.
    const wrap = factory => ({
      withWorkspace: async (_ws, fn) => fn({
        outreachMailbox: { findFirst: async () => null },
        outreachBatch: { findFirst: async () => null },
        ...factory(),
      }),
    });

    const chat = new ChatQueryService(
      {
        listConversations: async () => [{
          id: convId, channel_account_id: id(), origin_channel_account_id: null,
          chatwoot_conversation_id: '1', inbox_id: '1', status: 'open', resource_version: '1',
          created_at: new Date(), updated_at: new Date(), last_message_at: new Date(),
          primary_participant_id: null, peer_push_name: 'Alice', peer_masked_identifier: '+49***77',
          peer_stable_short_code: 'p1', last_message_direction: 'incoming', last_message_origin: 'inbound_peer',
          last_message_preview_cipher: null, last_message_media_kind: null, last_inbound_at: new Date(),
          last_outbound_at: null, has_delivery_issue: false,
          personal_sender_identifier: sender.phone,
          primary_pn_jid: '491709998877@s.whatsapp.net', primary_lid_jid: null,
        }],
        listContextLinksForConversations: async () => [
          { conversation_id: convId, kind: 'lead', reference_id: leadId, manual_buyer_name: null, manual_company_name: null },
        ],
      },
      {}, {},
      wrap(() => ({
        membership: { findFirst: async () => ({ id: id(), role: 'admin' }) },
        purchaseSource: { findMany: async () => [] },
        $queryRaw: async () => [{ id: leadId, qualified_id: qualifiedLeadId, company_name: 'Pilot Co', buyer_company_id: companyId }],
      })),
      { listVerifiedAccountChain: async (_ws, acc) => [acc] },
      {}, {}, null, null, { chatwoot: {} }, crossAvatars,
    );

    const replies = new OutreachReplyService(
      wrap(() => ({
        outreachReply: {
          findMany: async () => [{
            id: replyId, contactRef: contactId, workspaceId: wsId, recipientEmail: sender.email,
            kind: sender.kind, classification: 'POSITIVE', subject: 'Hi', snippet: 'Ok',
            receivedAt: new Date(), createdAt: new Date(), externalId: '1', sourceMailbox: 's@test',
            bounceType: null, commandId: null, commandDigest: null, sentRecords: [], followupMessage: null,
          }],
        },
        $queryRaw: async () => [{ replyId, qualifiedLeadId, leadId, buyerCompanyId: companyId }],
        membership: { findFirst: async () => ({ id: id(), role: 'admin' }) },
        followupMessage: {
          findMany: async () => {
            extraAvatarSqlCalls += 1;
            return [{
              replyId, subjects: sender.subjects,
              thread: {
                claimState: 'linked',
                touch: {
                  contactId, contactPointId: alicePointId,
                  draft: { contactRef: contactId, recipientEmail: 'alice@pilot.example' },
                  delivery: { leadId, engagement: { buyerCompanyId: companyId }, qualifiedLead: { leadId, snapshot: {} } },
                },
              },
            }];
          },
        },
      })),
      {}, undefined, undefined, undefined, crossAvatars,
    );

    const threadRow = {
      id: threadId, createdAt: new Date(), mailbox: { address: 'sales@seller.test' }, sentRecords: [],
      attribution: {
        originKind: 'offsite_first_inquiry', targetKind: 'qualified_lead', qualifiedLeadId, leadId,
        buyerCompanyId: companyId, purchaseBuyerId: null, customerLabel: 'Pilot Co',
        isSharedSender: false, encryptedMeta: 'm', assignedVia: 'sales_manual',
        inheritedFromThreadId: null, version: 1, assignedByUserId: null, assignedAt: new Date(), lastReason: 'ok',
      },
      messages: [{ id: id(), arrivedAt: new Date(), encryptedPendingContent: 'c' }],
    };

    const inbound = new OutreachInboundThreadsService(
      wrap(() => ({
        workspace: { findUnique: async () => ({ status: 'ACTIVE' }) },
        membership: {
          findFirst: async () => ({ id: id(), role: 'admin', user: { email: 'a@seller.test' } }),
          findMany: async () => [],
        },
        $queryRaw: async () => [{ id: threadId, latest_at: new Date(), first_at: new Date(), msg_count: 1, total_count: 1 }],
        followupThread: {
          findMany: async (args) => {
            observedInboundTakes.push(args?.include?.messages?.take);
            return [threadRow];
          },
          findFirst: async () => threadRow,
        },
        auditLog: { findMany: async () => [] },
        purchaseProject: { findMany: async () => [] },
      })),
      {
        decryptPendingContent: () => ({ from: ['alice@pilot.example'], fromName: 'Alice', subject: 'S', excerpt: 'E' }),
        decryptThreadMeta: () => ({ senderEmail: 'alice@pilot.example' }),
      },
      crossAvatars,
    );

    const reviewRow = {
      id: reviewId, workspaceId: wsId, status: 'PENDING', kind: 'REFUSAL',
      companyKey: null, domainKey: null, companyReleasedAt: null,
      recipientEmail: 'alice@pilot.example', senderVerified: true, signals: [],
      longReply: false, subjectOnly: false, automatic: false, legacyAction: 'NONE',
      reply: { subject: 'Stop' }, inboundMessage: null, originalErasedAt: null, inboundMessageId: null,
      receivedAt: new Date(), createdAt: new Date(), decidedAt: null, decidedBy: null, decisionNote: null,
      replyId: id(), sendId: id(), batchId: id(), draftId, contactRef: contactId,
      contactPointId: alicePointId, source: 'imap',
    };

    const reviews = new OutreachRecipientReviewService(
      wrap(() => ({
        $executeRaw: async () => 1,
        membership: { findFirst: async () => ({ id: id() }) },
        outreachRecipientReview: {
          findMany: async () => [reviewRow],
          findFirst: async () => reviewRow,
          count: async () => 1,
        },
        outreachDraft: { findMany: async () => [{ id: draftId, companyName: 'Pilot Co' }] },
        followupTouch: {
          findMany: async () => {
            extraAvatarSqlCalls += 1;
            return [{
              draftId, contactId, contactPointId: alicePointId,
              draft: { contactRef: contactId, recipientEmail: 'alice@pilot.example' },
              delivery: { leadId, engagement: { buyerCompanyId: companyId }, qualifiedLead: { leadId, snapshot: {} } },
            }];
          },
        },
      })),
      {}, undefined, undefined, undefined, crossAvatars,
    );

    const purchaseDb = wrap(() => ({
      membership: { findMany: async () => [{ id: id(), userId: actorUserId, role: 'admin', user: { email: 'a@seller.test' } }] },
      workspace: { findUniqueOrThrow: async () => ({ status: 'ACTIVE', onboardingCompanyId: sellerCompanyId, purchaseMode: { mode: 'active', sellerCompanyId } }) },
      qgo: { findMany: async () => [] },
      followupDelivery: { findMany: async () => [] },
      purchaseProject: {
        findMany: async () => [{
          id: projectId, sellerCompanyId, title: 'Order', version: 1, state: 'accepted',
          buyerId, ownerMembershipId: null, owner: null, products: ['P'], participants: [],
          nextStep: '', createdAt: new Date(),
          buyer: { name: 'Pilot Co', canonicalId: companyId },
          links: [{ sourceId: srcChatId, source: { deliveryId: null } }],
          events: [],
        }],
      },
      purchaseSource: {
        findMany: async ({ select }) =>
          select?.createdAt && !select?.kind
            ? []
            : [{
                id: srcChatId, sellerCompanyId, kind: 'whatsapp', origin: 'chat', threadId: convId,
                account: id(), externalId: id(), revision: 1, occurredAt: new Date(),
                summary: 'WHATSAPP_INBOUND', links: [{ projectId }], delivery: null,
              }],
      },
    }));

    const quotes = new PurchaseQuoteService(
      wrap(() => ({
        membership: { findFirst: async () => ({ id: id(), role: 'admin' }) },
        purchaseQuoteVersion: {
          findMany: async () => [{
            id: quoteId, quoteId: id(), revision: 1, projectId, sellerCompanyId, buyerId,
            conversationId: convId, channelAccountId: id(), recipientBindingHash: bindingHash,
            modelOrOfferingRefs: ['M1'], quantityTerms: { min: '1', unit: 'pcs' }, currency: 'USD',
            priceTerms: { unitPrice: '10' }, incoterm: 'FOB', namedPlace: 'Port',
            leadTimeTerms: { value: 7, unit: 'days', startEvent: 'order' }, paymentTerms: 'T/T',
            validUntil: new Date(Date.now() + 86400_000), specialDiscount: false, specialDiscountReason: null,
            pendingFields: [], renderedSummary: 'S', status: 'confirmed', supersededById: null,
            createdByMembershipId: id(), confirmedAt: new Date(), approvedAt: null, revokedAt: null,
            revokeReason: null, createdAt: new Date(),
            project: { id: projectId, title: 'Order', state: 'accepted', buyerId, ownerMembershipId: null, owner: null },
            buyer: { id: buyerId, name: 'Pilot Co', canonicalId: companyId },
            attachments: [], dispatches: [],
          }],
        },
        purchaseLink: {
          findMany: async () => {
            extraAvatarSqlCalls += 1;
            return [{ projectId, source: { origin: 'chat', kind: 'whatsapp', threadId: convId, delivery: null } }];
          },
        },
      })),
      {}, crossAvatars,
    );

    return { chat, replies, inbound, reviews, purchaseDb, quotes };
  };

  // Non-pilot workspace admin: main business items returned intact, contactAvatar === null, ZERO extra avatar queries!
  const nonPilotSurfaces = buildCrossSurfaces(nonPilotWs, nonPilotAdmin.userId);
  const nonPilotChat = await nonPilotSurfaces.chat.listConversations(nonPilotAdmin, {});
  assert.equal(nonPilotChat.items.length, 1);
  assert.equal(nonPilotChat.items[0].peer.contactAvatar ?? null, null);
  const nonPilotReplies = await nonPilotSurfaces.replies.list(nonPilotAdmin);
  assert.equal(nonPilotReplies.length, 1);
  assert.equal(nonPilotReplies[0].contactAvatar, null);
  const nonPilotInboundList = await nonPilotSurfaces.inbound.listPage(nonPilotAdmin, {});
  assert.equal(nonPilotInboundList.items.length, 1);
  assert.equal(nonPilotInboundList.items[0].contactAvatar, null);
  assert.deepEqual(observedInboundTakes, [1], 'non-pilot workspace inbound thread list must stay on take: 1');
  const nonPilotInboundDetail = await nonPilotSurfaces.inbound.detail(nonPilotAdmin, threadId);
  assert.equal(nonPilotInboundDetail.id, threadId);
  assert.equal(nonPilotInboundDetail.contactAvatar, null);
  const nonPilotReviewList = await nonPilotSurfaces.reviews.list(nonPilotAdmin, {});
  assert.equal(nonPilotReviewList.items.length, 1);
  assert.equal(nonPilotReviewList.items[0].origin.contactAvatar, null);
  const nonPilotReviewDetail = await nonPilotSurfaces.reviews.detail(nonPilotAdmin, reviewId);
  assert.equal(nonPilotReviewDetail.id, reviewId);
  assert.equal(nonPilotReviewDetail.origin.contactAvatar, null);
  const nonPilotPurchases = await readPurchases(nonPilotSurfaces.purchaseDb, nonPilotAdmin, {}, crossAvatars);
  assert.equal(nonPilotPurchases.projects.length, 1);
  assert.equal(nonPilotPurchases.projects[0].contactAvatar, null);
  const nonPilotQuotes = await nonPilotSurfaces.quotes.listQuotes(nonPilotAdmin, { includeFileDrafts: true });
  assert.equal(nonPilotQuotes.quotes.length, 1);
  assert.equal(nonPilotQuotes.quotes[0].contactAvatar, null);
  assert.equal(extraAvatarSqlCalls, 0);
  assert.equal(crossChannelDbCalls, 0);
  assert.equal(crossEngineCalls, 0);

  // Pilot workspace admin on the SAME ContactAvatarsService: all 8 operations resolve Alice Pilot's avatar!
  const pilotSurfaces = buildCrossSurfaces(pilotWs, pilotAdmin.userId);
  assert.equal((await pilotSurfaces.chat.listConversations(pilotAdmin, {})).items[0].peer.contactAvatar?.contactId, contactId);
  assert.equal((await pilotSurfaces.replies.list(pilotAdmin))[0].contactAvatar?.contactId, contactId);
  assert.equal((await pilotSurfaces.inbound.listPage(pilotAdmin, {})).items[0].contactAvatar?.contactId, contactId);
  assert.equal(observedInboundTakes.at(-1), 51);
  assert.equal((await pilotSurfaces.inbound.detail(pilotAdmin, threadId)).contactAvatar?.contactId, contactId);
  assert.equal((await pilotSurfaces.reviews.list(pilotAdmin, {})).items[0].origin.contactAvatar?.contactId, contactId);
  assert.equal((await pilotSurfaces.reviews.detail(pilotAdmin, reviewId)).origin.contactAvatar?.contactId, contactId);
  assert.equal((await readPurchases(pilotSurfaces.purchaseDb, pilotAdmin, {}, crossAvatars)).projects[0].contactAvatar?.contactId, contactId);
  assert.equal((await pilotSurfaces.quotes.listQuotes(pilotAdmin, { includeFileDrafts: true })).quotes[0].contactAvatar?.contactId, contactId);
  assert.ok(crossEngineCalls > 0);
  assert.ok(crossChannelDbCalls > 0);


  // A thread or outbound target is not proof of the inbound sender.
  const originalSender = { ...sender };
  for (const change of [
    { kind: 'BOUNCE' }, { kind: 'COMPLAINT' }, { kind: 'UNSUBSCRIBE' }, { email: null },
    { subjects: [] }, { subjects: senderKeys('bob@pilot.example') },
    { subjects: [...originalSender.subjects, ...senderKeys('bob@pilot.example')] },
  ]) {
    Object.assign(sender, originalSender, change);
    assert.equal((await pilotSurfaces.replies.list(pilotAdmin))[0].contactAvatar, null);
  }
  Object.assign(sender, originalSender, { phone: '491709998878@s.whatsapp.net' });
  assert.equal((await pilotSurfaces.chat.listConversations(pilotAdmin, {})).items[0].peer.contactAvatar ?? null, null);
  assert.equal((await readPurchases(pilotSurfaces.purchaseDb, pilotAdmin, {}, crossAvatars)).projects[0].contactAvatar, null);
  assert.equal((await pilotSurfaces.quotes.listQuotes(pilotAdmin, { includeFileDrafts: true })).quotes[0].contactAvatar, null);
  Object.assign(sender, originalSender, { phone: '491709998877:3@s.whatsapp.net' });
  assert.equal((await pilotSurfaces.chat.listConversations(pilotAdmin, {})).items[0].peer.contactAvatar?.contactId, contactId);

  // 3. Sales employee & legacy member in non-allowlisted enterprise workspace (even if listed in CONTACT_AVATAR_EMPLOYEE_WORKSPACES):
  // avatar endpoints & T2 callback reject with CUSTOMER_ACTION_DENIED, while ordinary customer/draft reads remain unaffected!
  for (const useLegacy of [false, true]) {
    const fNonPilot = avatarFixture(useLegacy);
    const cNonPilot = avatarContact(fNonPilot);
    // Obtain a valid signed T1 avatar check while allowlisted, then remove enterprise allowlist before T2/controller calls
    const { check: signedCheck } = await prepare(fNonPilot, {
      purpose: useLegacy ? legacyAvatar : employee,
      action: 'avatar',
      leadId: fNonPilot.first.leadId,
      qualifiedLeadId: fNonPilot.first.qualifiedLeadId,
      contactId: cNonPilot.contactId,
      contactPointId: cNonPilot.contactPointId,
      avatarVersion: cNonPilot.avatarVersion,
    });

    fNonPilot.config.CONTACT_AVATAR_WORKSPACES = [pilotWs]; // fNonPilot.who.workspaceId is NOT in CONTACT_AVATAR_WORKSPACES
    fNonPilot.transactions.length = 0;
    const ctrlNonPilot = new EmployeeCustomersController(service(fNonPilot));
    const listUrl = `${root}/${fNonPilot.first.leadId}/contact-avatars`;
    const imgUrl = `${root}/${fNonPilot.first.leadId}/deliveries/${fNonPilot.first.qualifiedLeadId}/contact-avatars/${cNonPilot.contactId}/${cNonPilot.contactPointId}/${cNonPilot.avatarVersion}`;

    await assert.rejects(ctrlNonPilot.contactAvatars(request(listUrl, fNonPilot.who), fNonPilot.first.leadId), actionDenied);
    const blockedImg = mockImageResponse();
    await assert.rejects(
      ctrlNonPilot.contactAvatarImage(
        request(imgUrl, fNonPilot.who), blockedImg,
        fNonPilot.first.leadId, fNonPilot.first.qualifiedLeadId, cNonPilot.contactId, cNonPilot.contactPointId, cNonPilot.avatarVersion,
      ),
      actionDenied,
    );
    assert.equal(blockedImg.body, null);
    assert.equal(fNonPilot.transactions.length, 0);
    assert.deepEqual(await fNonPilot.check(signedCheck), { allowed: false, code: 'CUSTOMER_ACTION_DENIED' });

    // Ordinary customer data permissions are completely preserved for non-pilot workspaces!
    if (!useLegacy) {
      const detail = {
        leadId: fNonPilot.first.leadId, buyerCompanyId: fNonPilot.first.buyerCompanyId, icpId: fNonPilot.first.icpId,
        companyName: 'Buyer', domain: 'buyer.test', country: 'DE', status: 'QUALIFIED', queue: 'recommended',
        deliveries: [{
          qualifiedLeadId: fNonPilot.first.qualifiedLeadId,
          deliveredAt: fNonPilot.first.deliveredAt.toISOString(),
          validUntil: fNonPilot.first.validUntil.toISOString(),
        }],
      };
      const contact = point(fNonPilot);
      const { restore } = transport(t, fNonPilot, ({ check }) => ({
        detail,
        candidates: { contacts: [contact] },
      })[check.claim.action]);
      assert.deepEqual(
        await ctrlNonPilot.detail(request(`${root}/${fNonPilot.first.leadId}`, fNonPilot.who), fNonPilot.first.leadId),
        { data: detail },
      );
      const contactsRes = await ctrlNonPilot.contacts(
        request(`${root}/${fNonPilot.first.leadId}/deliveries/${fNonPilot.first.qualifiedLeadId}/contacts`, fNonPilot.who),
        fNonPilot.first.leadId,
        fNonPilot.first.qualifiedLeadId,
      );
      assert.equal(contactsRes.data.contacts[0].email, contact.email);
      restore();
    } else {
      const handoffAccess = await fNonPilot.issue({
        purpose: legacy,
        action: 'legacy-handoff',
        leadId: fNonPilot.first.leadId,
      });
      assert.equal(handoffAccess.rows[0].leadId, fNonPilot.first.leadId);
    }
  }
});
