// Exercise the compiled controller and service with synthetic, scoped projections.
// SQL grants and RLS are checked separately by the isolated PostgreSQL integration.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApplicationsController } from '../../apps/server/dist/admin/applications.controller.js';
import { AdminSearchController } from '../../apps/server/dist/admin/search.controller.js';
import { AdminSearchService } from '../../apps/server/dist/admin/search.service.js';
import engine from '../../apps/server/dist/admin/engine-admin.client.js';
import acquisition from '../../apps/server/dist/admin/acquisition.service.js';

const id = n => 'abcd0000-0000-4000-8000-' + String(n).padStart(12, '0');
const grant = (n, finance = false) => ({
  id: id(n), name: 'Space ' + n, actions: [finance ? 'cost.read' : 'diagnose'],
});
const actor = { opsUserId: id(99) };

function fixture(grants, { profiles = [], userPage, evidence = [], cases = [], authorize = () => {} } = {}) {
  let workspace;
  const audit = [], reads = [];
  const tx = {
    async $executeRaw(sql, value) {
      assert.match(sql.join(''), /app.current_workspace_id/);
      assert.ok(grants.some(g => g.id === value));
      workspace = value;
    },
    async $queryRaw(sql, ...args) {
      const statement = sql.join('');
      if (statement.includes('admin_directory_companies')) return profiles;
      if (statement.includes('admin_directory_people')) {
        assert.ok(args[2].every(w => grants.some(g => g.id === w && g.actions.includes('diagnose'))));
        return [userPage?.(...args) ?? { total: 0, rows: [] }];
      }
      assert.match(statement, /FROM public.admin_evidence/);
      assert.equal(workspace, args[0]);
      reads.push({ workspace, kinds: args[1] });
      return evidence.filter(e => e.workspaceId === workspace && args[1].includes(e.kind));
    },
    adminSupportCase: {
      async count({ where }) { assert.equal(where.workspaceId, workspace); return 1; },
      async findMany({ where }) {
        assert.equal(where.workspaceId, workspace);
        return cases.filter(c => c.workspaceId === workspace && (!where.OR || where.OR.some(condition =>
          condition.id === c.id || (condition.requestId && condition.requestId === c.requestId) ||
          (condition.taskRunId && (condition.taskRunId === c.taskRunId || condition.taskRunId.in?.includes(c.taskRunId))))));
      },
    },
    adminDocumentAudit: {
      async create({ data }) { assert.equal(data.workspaceId, workspace); audit.push(data); },
    },
  };
  const db = { $transaction: async operation => operation(tx) };
  const access = { list: async () => { authorize(); return grants; }, session: async () => authorize() };
  const controller = new AdminSearchController(new AdminSearchService(db, access));
  return { audit, reads, search: async body => controller.search({ admin: actor }, body) };
}

test('rejects unrecognized filters, malformed input and unbounded pages', async () => {
  const { search } = fixture([]);
  for (const body of [{ actions: ['diagnose'] }, { pageSize: 51 }, { page: 0 }, { q: 'x\ny' },
    { q: 'a'.repeat(255) }, { kind: 'secrets' }, { batch: 0 }, { workspaceId: 'invalid' }]) {
    await assert.rejects(search(body), error => error.getStatus() === 400);
  }
});

test('unexpected multiple active memberships are flagged and audit omits raw search terms', async () => {
  const email = 'person@example.invalid';
  const member = n => ({ workspaceId: id(n), role: 'member', status: 'active' });
  const { search, audit } = fixture([grant(1), grant(2), grant(3, true)], {
    userPage(q, filter, ids, take, offset) {
      assert.equal(q, email);
      assert.equal(filter, null);
      assert.deepEqual(ids, [id(1), id(2)]);
      assert.equal(take, 1);
      return { total: 1, rows: offset ? [] : [{
        userId: id(8), email: 'p***@e***', accountStatus: 'active', ambiguous: true, memberships: [member(1), member(2)],
      }] };
    },
  });
  const result = await search({ kind: 'all', q: email.toUpperCase(), pageSize: 1 });
  assert.equal(result.total, 1);
  assert.equal(result.items[0].ambiguous, true);
  assert.deepEqual(result.items[0].workspaces.map(w => w.id), [id(1), id(2)]);
  assert.deepEqual(audit.map(a => a.workspaceId), [id(1), id(2)]);
  assert.ok(!JSON.stringify([result, audit]).includes(email));
  const next = await search({ kind: 'user', q: email, pageSize: 1, page: 2 });
  assert.deepEqual([next.total, next.items, next.hasMore], [1, [], false]);
});

test('overview includes only authorized scope counts and pages spaces independently', async () => {
  const { search } = fixture([grant(1), grant(2), grant(3, true)], {
    profiles: [{ workspaceId: id(1), companyId: id(20) }],
    userPage: () => ({ total: 4, rows: [] }),
  });
  const result = await search({ pageSize: 2 });
  assert.deepEqual(result.overview, {
    workspaces: 3, diagnoseWorkspaces: 2, costWorkspaces: 1, companies: 1, users: 4, openCases: 2,
  });
  assert.deepEqual([result.total, result.hasMore], [3, true]);
  assert.deepEqual(result.items.map(i => i.id), [id(1), id(2)]);
  const second = await search({ kind: 'workspace', pageSize: 2, page: 2 });
  assert.deepEqual(second.items.map(i => i.id), [id(3)]);
});

test('finance only searches cost evidence, unknown and unauthorized objects have the same empty result', async () => {
  const { search, reads } = fixture([grant(1), grant(2, true)], {
    evidence: [{
      kind: 'cost', workspaceId: id(2), resourceId: 'execution', label: '费用', reference: 'event',
      validUntil: new Date(0), isolated: false,
      payload: { executionId: 'execution', attempts: [{ provider: 'sample', accountId: 'private',
        attemptId: 'one', requestId: 'private' }], receipts: [], deliveryIds: [] },
    }],
  });
  const result = await search({ kind: 'cost', q: 'EVENT' });
  assert.deepEqual(reads, [{ workspace: id(2), kinds: ['cost'] }]);
  assert.deepEqual(result.items.map(item => item.id), ['execution']);
  assert.ok(!JSON.stringify(result).includes('private'));
  for (const kind of ['user', 'company', 'request', 'task', 'case', 'database']) {
    const denied = await search({ kind, workspaceId: id(2) });
    const missing = await search({ kind, workspaceId: id(45) });
    assert.deepEqual(denied.items, []);
    assert.deepEqual({ ...denied, observedAt: null }, { ...missing, observedAt: null });
  }
});

test('company names require an exact onboarding reference and scoped response, with bounded pages', async t => {
  const grants = Array.from({ length: 10 }, (_, n) => grant(n + 1));
  const profiles = grants.map(g => ({ workspaceId: g.id, companyId: id(50) }));
  const calls = [];
  t.mock.method(engine, 'readLimits', async (_, workspaceId) => {
    calls.push(workspaceId);
    if (workspaceId === id(2)) throw new Error('unavailable');
    return { workspaceId: workspaceId === id(3) ? id(1) : workspaceId, companies: [
      { companyId: id(49), name: 'Unrelated' }, { companyId: id(50), name: 'Profile' },
    ] };
  });
  const { search } = fixture(grants, { profiles });
  const first = await search({ kind: 'company' });
  assert.deepEqual([calls.length, first.items.length, first.hasMore, first.truncated], [8, 8, true, true]);
  assert.equal(first.items[0].label, 'Profile');
  assert.equal(first.items[1].status, 'unknown');
  assert.equal(first.items[2].status, 'unknown');
  assert.ok(!JSON.stringify(first).includes('Unrelated'));
  const tail = await search({ kind: 'company', page: 2 });
  assert.deepEqual([calls.length, tail.items.length, tail.hasMore], [10, 2, false]);
});

test('request origins are separate, use exact IDs and never query finance spaces', async t => {
  const calls = [];
  t.mock.method(engine, 'readLimits', async (_, workspaceId, q) => {
    calls.push(workspaceId);
    return { workspaceId, decision: { requestId: workspaceId === id(1) ? q : id(31) } };
  });
  t.mock.method(acquisition, 'readAcquisition', async (_, workspaceId, q) => ({
    items: [{ requestId: workspaceId === id(2) ? q : id(31), evidence: [] }], truncated: false,
  }));
  const { search } = fixture([grant(1), grant(2), grant(3, true)]);
  const result = await search({ kind: 'request', q: id(30).toUpperCase() });
  assert.deepEqual(calls, [id(1), id(2)]);
  assert.deepEqual(result.items.map(i => [i.id, i.origin, i.workspaces[0].id]),
    [[id(30), 'document', id(1)], [id(30), 'acquisition', id(2)]]);
});

test('no search results survive authorization loss during engine lookup', async t => {
  let revoked = false;
  t.mock.method(engine, 'readLimits', async (_, workspaceId, q) => {
    revoked = true;
    return { workspaceId, decision: { requestId: q } };
  });
  const { search } = fixture([grant(1)], { authorize() { if (revoked) throw new Error('revoked'); } });
  await assert.rejects(search({ kind: 'request', q: id(30) }), /revoked/);
});

test('each batch covers only its authorized workspaces and preserves case pagination', async () => {
  const grants = Array.from({ length: 9 }, (_, n) => grant(n + 1));
  const cases = grants.map((g, n) => ({
    workspaceId: g.id, id: id(100 + n), state: 'waiting', isolated: false,
  }));
  const { search } = fixture([grant(10, true), ...grants], { cases });
  const first = await search({ kind: 'case', pageSize: 4 });
  assert.deepEqual([first.total, first.hasMore, first.nextBatch, first.truncated], [8, true, 2, true]);
  const second = await search({ kind: 'case', pageSize: 4, page: 2 });
  const final = await search({ kind: 'case', batch: first.nextBatch });
  assert.deepEqual([second.hasMore, final.hasMore, final.nextBatch], [false, false, null]);
  assert.deepEqual([...first.items, ...second.items, ...final.items].map(i => i.id), cases.map(c => c.id));
});

test('exact task runs exclude unrelated identifiers and never use the document engine', async t => {
  t.mock.method(engine, 'readLimits', () => assert.fail('a task is not a document'));
  t.mock.method(acquisition, 'readAcquisition', async (_, workspaceId) => ({
    items: [{ taskId: id(80), taskRunId: id(81), engineRunId: id(82), planId: id(83), evidence: [] }],
    truncated: workspaceId === id(2),
  }));
  const { search } = fixture([grant(1), grant(2), grant(3, true)]);
  const result = await search({ kind: 'task', workspaceId: id(1).toUpperCase(), q: id(81) });
  assert.deepEqual(result.items.map(i => [i.id, i.workspaces[0].id]), [[id(81), id(1)]]);
  assert.equal(result.truncated, false);
  const unknown = await search({ kind: 'task', q: id(90) });
  assert.deepEqual(unknown.items, []);
  assert.equal(unknown.truncated, true);
});

test('zero-result email lookups keep one authorized audit entry without persisting the address', async () => {
  const grants = [grant(1, true), ...Array.from({ length: 64 }, (_, i) => grant(i + 2))];
  const { search, audit } = fixture(grants);
  for (const kind of ['all', 'user']) {
    const q = 'unknown@example.invalid';
    const result = await search({ kind, q });
    assert.deepEqual(result.items, []);
    assert.equal(audit.length, 1);
    const entry = audit.pop();
    assert.ok(grants.some(g => g.id === entry.workspaceId && g.actions.includes('diagnose')));
    assert.equal(entry.actor, actor.opsUserId);
    assert.equal(entry.action, 'directory.read');
    assert.deepEqual(entry.detail, { kind, filtered: true, returned: 0 });
    assert.ok(!JSON.stringify(entry).includes(q));
  }
});

test('empty pages retain an audit entry in the requested space, never in an unrelated one', async () => {
  const { search, audit } = fixture([grant(1), grant(2)], { userPage: () => ({ total: 1, rows: [] }) });
  for (const kind of ['user', 'workspace', 'company']) {
    const result = await search({ kind, workspaceId: id(2).toUpperCase(), page: 2 });
    assert.deepEqual(result.items, []);
    assert.deepEqual(audit.map(entry => entry.workspaceId), [id(2)]);
    assert.equal(audit.pop().detail.returned, 0);
  }
});

test('finance scope can audit an empty workspace search but cannot audit unauthorized user searches', async () => {
  const { search, audit } = fixture([grant(1, true), grant(2, true)]);
  await search({ kind: 'workspace', workspaceId: id(2), q: 'missing' });
  assert.deepEqual(audit.map(entry => entry.workspaceId), [id(2)]);
  assert.equal(audit.pop().detail.returned, 0);
  const denied = await search({ kind: 'user', workspaceId: id(2) });
  const missing = await search({ kind: 'user', workspaceId: id(44) });
  assert.deepEqual({ ...denied, observedAt: null }, { ...missing, observedAt: null });
  assert.deepEqual(audit, []);
});

test('overview audit volume follows the returned page, not all grants counted', async () => {
  const { search, audit } = fixture(Array.from({ length: 30 }, (_, i) => grant(i + 1)));
  const result = await search({ page: 3, pageSize: 1 });
  assert.equal(result.overview.openCases, 30);
  assert.deepEqual(audit.map(entry => entry.workspaceId), [id(3)]);
});

test('case and global search follow a request linked to a run after the case was opened', async t => {
  const request = id(60);
  const cases = [1, 2, 3].map(n => ({
    id: id(10 + n), workspaceId: id(1), state: 'waiting', isolated: false, taskRunId: id(20 + n), requestId: null,
  }));
  const { search } = fixture([grant(1), grant(2, true)], { cases });
  const calls = [];
  t.mock.method(engine, 'readLimits', async (_, workspaceId) => ({ workspaceId, decision: null }));
  t.mock.method(acquisition, 'readAcquisition', async (_, workspaceId, q) => {
    calls.push([workspaceId, q]);
    return { truncated: false, items: [
      { requestId: request, taskRunId: id(21), evidence: [] },
      { requestId: id(61), taskRunId: id(22), evidence: [] },
      { requestId: request, taskRunId: null, evidence: [] },
    ] };
  });
  for (const kind of ['case', 'all']) {
    const result = await search({ kind, q: request.toUpperCase() });
    assert.deepEqual(result.items.filter(item => item.kind === 'case').map(i => i.id), [id(11)]);
    assert.deepEqual(calls.splice(0), [[id(1), request]]);
  }
  const run = await search({ kind: 'case', q: id(23) });
  assert.deepEqual(run.items.map(i => i.id), [id(13)]);
});

test('enterprise intake requires explicit numbered evidence and a versioned command', () => {
  const api = new ApplicationsController({ list: (_, q) => q, process: (_, ref, command) => ({ ref, command }) });
  const req = { admin: actor };
  const invalid = e => e.getStatus?.() === 400 && e.getResponse().code === 'INVALID_APPLICATION_INPUT';
  const reference = id(2).toUpperCase();
  assert.deepEqual(api.list(req, { q: reference }), { q: id(2), page: 1 });
  assert.throws(() => api.list(req, { email: 'user@example.invalid' }), invalid);
  assert.throws(() => api.list(req, { q: 'partial' }), invalid);
  const otherVersion = reference.replace('-4000-', '-1000-');
  assert.throws(() => api.list(req, { q: otherVersion }), invalid);
  assert.throws(() => api.detail(req, otherVersion), invalid);
  for (const action of ['request_resolution', 'resolve', 'reopen', 'execute']) {
    const base = { action, requestId: id(7), version: 4 };
    assert.throws(() => api.act(req, reference, base), invalid);
    assert.throws(() => api.act(req, reference, { ...base, reason: 'Approved', serviceReference: 'client' }), invalid);
    assert.throws(() => api.act(req, reference, { ...base, reason: 'Approved', successor: 'actor@example.invalid' }), invalid);
    assert.throws(() => api.act(req, reference, { ...base, reason: '  ' }), invalid);
    assert.equal(api.act(req, reference, { ...base, reason: 'Reviewed' }).command.action, action);
  }
  const evidence = { legalName: 'Example', region: 'CN', registrationNumber: '012',
    subjectProof: 'subject-1', authorityProof: 'authority-1', acceptanceProof: 'acceptance-1',
    successor: 'New@example.invalid' };
  const command = { action: 'submit', requestId: id(3), version: 2, evidence };
  const result = api.act(req, reference, command);
  assert.equal(result.ref, id(2));
  assert.equal(result.command.evidence.successor, 'new@example.invalid');
  for (const override of [{ version: 0 }, { requestId: undefined }, { handlerId: id(4) },
    { evidence: { ...evidence, acceptanceProof: 'SUBJECT-1' } },
    { evidence: { ...evidence, authorityProof: undefined } }]) {
    assert.throws(() => api.act(req, reference, { ...command, ...override }), invalid);
  }
});

test('intake data uses independent material when the review queue is enabled', async () => {
  const { randomBytes } = await import('node:crypto');
  const { PiiCryptoService } = await import('../../apps/server/dist/shared/pii-crypto.service.js');
  const { RegistrationService } = await import('../../apps/server/dist/tenant/registration.service.js');
  const { readAdminConfig } = await import('../../apps/server/dist/admin/admin-config.js');
  const key = () => randomBytes(32).toString('base64url');
  const business = key();
  const pii = new PiiCryptoService({ PII_ENCRYPTION_KEY: business });
  const registration = value => new RegistrationService({}, {}, pii, {}, { ENTERPRISE_INTAKE_KEY: value });
  assert.throws(() => registration(business), /independent keyring/);
  assert.doesNotThrow(() => registration(key()));
  const config = { ADMIN_ENABLED: 'true', ADMIN_ORIGIN: 'https://admin.example.invalid',
    ADMIN_DATABASE_URL: 'postgresql://gain_saas_admin@localhost/test', ADMIN_SIGNING_KEY: key(), ADMIN_FACTOR_KEY: key(),
    PII_ENCRYPTION_KEY: business };
  assert.equal(readAdminConfig(config).auth.intakeKeys, null);
  assert.equal(readAdminConfig({ ...config, ADMIN_INTAKE_KEY: key() }).auth.enterpriseExecution, false);
  const enabled = { ...config, ADMIN_ENTERPRISE_EXECUTION_ENABLED: 'true' };
  assert.throws(() => readAdminConfig(enabled), /explicit configuration/);
  assert.throws(() => readAdminConfig({ ...config, ADMIN_ENTERPRISE_EXECUTION_ENABLED: 'yes' }), /explicit configuration/);
  assert.equal(readAdminConfig({ ...enabled, ADMIN_INTAKE_KEY: key() }).auth.enterpriseExecution, true);
  assert.throws(() => readAdminConfig({ ...config, ADMIN_INTAKE_KEY: config.ADMIN_FACTOR_KEY }), /independent/);
});
