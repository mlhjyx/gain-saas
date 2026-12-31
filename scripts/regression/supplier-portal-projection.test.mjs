import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const api = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const { projectionInputError } = api('./dist/service/event-projection-input.js');
const { applyQualifiedContactRefresh } = api('./dist/service/qualified-contact-refresh.js');
const { withQualifiedDelivery } = api('./dist/bff/qualified-delivery.js');
const { applyMemberLeadPackageAccess } = api('./dist/followup/member-lead-access.js');
const { MemberContactsController } = api('./dist/followup/member-contacts.controller.js');
const { validateEmployeeLeadResponse } = api('./dist/bff/employee-lead-read.js');
const { EmployeeCustomersController } = api('./dist/tenant/employee-customers.controller.js');
const { OutreachT0Service } = api('./dist/outreach/outreach-t0.service.js');
const { EmployeeCustomersService } = api('./dist/tenant/employee-customers.service.js');

const ws = randomUUID(), leadId = randomUUID(), buyer = randomUUID(), eventId = randomUUID();
const portal = {
  channel: 'supplier_portal', value: 'https://vendor.example/Buyer/register',
  source_url: 'https://buyer.example/suppliers', status: 'VALID',
};
const live = { ...portal, subject_verified: true, outreach_mode: 'PROFILE_VIEW_ONLY' };
const email = { channel: 'email', value: 'sales@buyer.example', status: 'VALID', source_url: null };
const snapshot = {
  workspace_id: ws, lead_id: leadId, snapshot_version: 2, contact_refs: [],
  company_ref: { canonical_company_id: buyer }, company_channels: [portal],
};
const refresh = {
  lead_id: leadId, canonical_company_id: buyer, qualification_event_id: eventId,
  revision: 1, contact_refs: [],
};
const pkg = {
  lead_id: leadId, status: 'QUALIFIED', sanctions: { status: 'clear' }, company: snapshot.company_ref,
  company_channels: [live], unifiedContactMethods: [{ channel: portal.channel, value: portal.value, sourceUrl: portal.source_url }],
};

test('intake and replay accept legacy, empty, third-party portal-only and mixed deliveries on both versions', () => {
  for (const channels of [{}, { company_channels: [] }, { company_channels: [email] },
    { company_channels: [portal] }, { company_channels: [portal, email] }]) {
    assert.equal(projectionInputError('LeadQualified', 2, { lead_id: leadId, ...channels }, leadId), null);
    assert.equal(projectionInputError('LeadQualifiedContactsRefreshed', 1, { ...refresh, ...channels }, leadId), null);
  }
  for (const patch of [{ source_url: null }, { source_url: 'http://buyer.example' },
    { value: 'http://vendor.example' }, { value: 'https://u:p@vendor.example' },
    { value: 'https://vendor.example/?email=private' }, { value: 'https://127.0.0.1/buyer' },
    { status: 'INVALID' }, { contact_id: randomUUID() }]) {
    const bad = { company_channels: [{ ...portal, ...patch }] };
    assert.equal(projectionInputError('LeadQualified', 2, { ...snapshot, ...bad }, leadId), 'INVALID_QUALIFIED_LEAD');
    assert.equal(projectionInputError('LeadQualifiedContactsRefreshed', 1, { ...refresh, ...bad }, leadId),
      'INVALID_QUALIFIED_CONTACT_REFRESH');
  }
});

test('refresh preserves absence, applies mixed channels, clears explicit [] and ignores stale revisions', async () => {
  const row = { id: randomUUID(), snapshot };
  const tx = {
    qualifiedLead: {
      findFirst: ({ where }) => {
        assert.deepEqual(where, { workspaceId: ws, leadId, eventId });
        return row;
      },
      update: ({ data }) => Object.assign(row, data),
    },
    $queryRaw: (_sql, ...ids) => {
      assert.deepEqual(ids, [ws, leadId, eventId, buyer]);
      return [{ payload }];
    },
  };
  let payload = refresh;
  for (const [revision, channels, expected] of [
    [1, undefined, [portal]], [2, [email, portal], [email, portal]], [3, [], []], [2, [portal], []],
  ]) {
    payload = { ...refresh, revision, ...(channels && { company_channels: channels }) };
    await applyQualifiedContactRefresh(tx, ws, leadId, eventId);
    assert.deepEqual(row.snapshot.company_channels, expected);
    assert.deepEqual(row.snapshot.contact_refs, []);
  }
});

function fixture() {
  const membership = { id: randomUUID(), role: 'member' };
  const state = { assigned: true, active: true, owned: true };
  const db = {
    withWorkspace: (workspaceId, fn) => fn({
      membership: { findFirst: ({ where }) => where.workspaceId === ws && state.active ? membership : null },
      followupEngagement: {
        findMany: () => state.assigned ? [{ id: randomUUID() }] : [],
        findFirst: () => state.owned ? { id: randomUUID() } : null,
      },
      purchaseProject: { findMany: () => [], findFirst: () => null },
      contactLookupRequest: { findMany: () => [], updateMany: () => ({ count: 0 }) },
      qualifiedLead: { findFirst: ({ where }) => {
        assert.equal(where.workspaceId, workspaceId);
        return workspaceId === ws ? { eventId, snapshot, createdAt: new Date() } : null;
      } },
      eventInbox: { findFirst: () => null, findUnique: () => null },
    }),
  };
  const tenant = { workspaceId: ws, userId: randomUUID(), role: 'member' };
  const engine = { call: () => ({ status: 200, body: { data: pkg } }) };
  return { db, tenant, state, controller: new MemberContactsController(db, engine) };
}

test('admin sees current C1 only, stale, held and mismatched evidence cannot revive a snapshot', async () => {
  const { db, tenant } = fixture();
  const current = await withQualifiedDelivery(db, ws, leadId, { data: pkg });
  const { data } = await applyMemberLeadPackageAccess(db, { ...tenant, role: 'admin' }, leadId, current);
  assert.deepEqual(data.qualifiedDelivery.company_channels, [portal]);
  assert.equal(data.qualifiedProjection.contactRefCount, 0);
  assert.equal(data.status, 'QUALIFIED');
  for (const patch of [{ subject_verified: false }, { source_url: 'https://other.example' },
    { review: 'PENDING' }, { suppression: { suppressed: true } }, { outreach_mode: 'BLOCKED' },
    { value: portal.value.toLowerCase() }]) {
    const body = await withQualifiedDelivery(db, ws, leadId, { data: { ...pkg, company_channels: [{ ...live, ...patch }] } });
    assert.deepEqual(body.data.qualifiedDelivery.company_channels, []);
  }
});

test('ordinary member gets assigned C1 only; neither alternate package fields nor member contacts bypass scope', async () => {
  const { db, tenant, controller, state } = fixture();
  const current = await withQualifiedDelivery(db, ws, leadId, { data: pkg });
  const legacy = { kind: 'supplier_page', url: portal.value, status: 'VALID' };
  current.data.contact_points = [legacy, { ...legacy, kind: 'contact_form', url: portal.value + '/' }];
  current.data.suggested_contact_path = legacy;
  current.data.qualifiedDelivery.company_channels.push({ ...portal, channel: 'form' });
  const allowed = await applyMemberLeadPackageAccess(db, tenant, leadId, current);
  assert.deepEqual(allowed.data.qualifiedDelivery.company_channels, [portal]);
  assert.deepEqual(allowed.data.contact_points, []);
  assert.equal(allowed.data.suggested_contact_path, null);
  const read = actor => controller.memberLeadContacts({ tenant: actor }, leadId);
  const { data } = await read(tenant);
  assert.equal(data.companyChannels[0].contactTier, 'C1');
  assert.equal(data.companyChannels[0].value, portal.value);
  assert.deepEqual(data.roles, []);
  state.assigned = state.owned = false;
  assert.deepEqual((await read(tenant)).data.companyChannels, []);
  for (const actor of [tenant, { ...tenant, workspaceId: randomUUID() }]) {
    const response = await applyMemberLeadPackageAccess(db, actor, leadId, current);
    assert.ok(!JSON.stringify(response).includes(portal.value));
  }
  state.owned = true;
  await assert.rejects(read(tenant), error => error.getStatus() === 403);
  state.active = false;
  await assert.rejects(read(tenant), error => error.getStatus() === 403);
  await assert.rejects(read({ ...tenant, workspaceId: randomUUID() }), error => error.getStatus() === 403);
});

test('restricted employee delivery validates scope and exact shape without upgrading a portal into a personal contact', async () => {
  const qualifiedLeadId = randomUUID(), seller = randomUUID();
  const claim = {
    action: 'delivery', purpose: 'employee.customer', requestId: randomUUID(), membershipId: randomUUID(),
    requestDigest: 'a'.repeat(64), authorityRef: 'b'.repeat(64), target: { leadId, qualifiedLeadId },
  };
  const scopeVersion = 'c'.repeat(64), deadline = Date.now() + 30_000;
  const request = { claim, workspaceId: ws, exp: Math.ceil(deadline / 1000) };
  const current = { scopeVersion, deadline, rows: [{ leadId, qualifiedLeadId, validUntil: null, expectedSellerId: seller }] };
  const meta = { ...claim, scopeVersion, workspaceId: ws, resolvedSellerId: seller,
    fieldProfile: 'delivery', validUntil: new Date(deadline).toISOString() };
  const data = { leadId, qualifiedLeadId, companyName: 'Buyer', country: null, domain: 'buyer.example',
    validUntil: null, companyChannels: [{ kind: 'supplier_portal', value: portal.value }], publicRoles: [] };
  const raw = { data, meta };
  const check = () => validateEmployeeLeadResponse(raw, request, current);
  const service = new EmployeeCustomersService({}, { readEmployeeCustomers: check }, {}, {
    EMPLOYEE_CUSTOMER_WORKSPACES: [ws], EMPLOYEE_CUSTOMER_READ_ENABLED: true, FOLLOWUP_ENGAGEMENTS_ENABLED: true,
  });
  const controller = new EmployeeCustomersController(service);
  const req = { tenant: { workspaceId: ws, onboardingCompleted: true, identityOnly: true },
    method: 'GET', headers: {}, originalUrl: '/api/employees/customers/' + leadId + '/deliveries/' + qualifiedLeadId };
  const read = () => controller.delivery(req, leadId, qualifiedLeadId);
  assert.deepEqual(await read(), { data });
  for (const value of ['http://vendor.example', 'https://bad@vendor.example', 'javascript:alert(1)']) {
    raw.data = { ...data, companyChannels: [{ kind: 'supplier_portal', value }] };
    await assert.rejects(read);
  }
  raw.data = data;
  raw.meta = { ...meta, workspaceId: randomUUID() };
  await assert.rejects(read);
  raw.meta = meta;
  current.rows = [];
  await assert.rejects(read);
});

test('server rejects a portal disguised as a touch, while a distinct live contact form still works', async () => {
  const { tenant } = fixture();
  const writes = [];
  const form = 'https://buyer.example/contact';
  const engine = { call: async () => ({ status: 200, body: { data: {
    ...pkg, contact_points: [form, portal.value + '/'].map(url => ({ url, kind: 'contact_form', status: 'VALID' })),
  } } }) };
  const db = { auditLog: { create: ({ data }) => { writes.push(data); return { ...data, id: randomUUID(), at: new Date() }; } } };
  const service = new OutreachT0Service(db, {}, engine);
  const touch = target => service.recordTouch(tenant, { leadId, channel: 'form', outcome: 'SENT', target });
  await assert.rejects(touch(portal.value), error => error.getStatus() === 403);
  assert.equal(writes.length, 0);
  await touch(form);
  assert.equal(writes.length, 1);
});

test('web-next shows C1 for an official portal, never offers a touch or personal target', () => {
  process.env.TSX_TSCONFIG_PATH = fileURLToPath(new URL('../../apps/web-next/tsconfig.json', import.meta.url));
  const { require: load } = api('tsx/cjs/api');
  const { outreachTargets } = load('../../apps/web-next/src/views/customers/outreach-targets.ts', import.meta.url);
  const { displayCompanyChannels } = load('../../apps/web-next/src/views/customers/customer-presentation.ts', import.meta.url);
  assert.deepEqual(displayCompanyChannels([live], []), []);
  assert.deepEqual(displayCompanyChannels([], [live]), [live]);
  assert.deepEqual(outreachTargets([{ ...live, outreach_mode: 'MANUAL_DIRECT' }], []), []);
  assert.deepEqual(outreachTargets([live, { channel: 'form_url', value: live.value + '/', status: 'VALID' }], []), []);
  assert.deepEqual(outreachTargets([live, email], []), [{ channel: 'mailto', value: email.value }]);
});
