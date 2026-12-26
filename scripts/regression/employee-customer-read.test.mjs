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
