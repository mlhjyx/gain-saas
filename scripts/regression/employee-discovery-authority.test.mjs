// E05-A2. Exercise the real guard, employee/confirmation/task handlers, allocation
// and outcome binding on private PG18. Only the engine boundary is simulated.
import assert from 'node:assert/strict';
import { createHash, randomUUID as id } from 'node:crypto';
import { before, test } from 'node:test';
import { dispatchMigrations, eventCursorMigrations, migration } from './employee-postgres-fixture.mjs';
import { api, createSharingFixture } from './employee-sharing-fixture.mjs';

const { SessionService } = api('./dist/tenant/session.service.js');
const { TenantGuard } = api('./dist/tenant/tenant.guard.js');
const { IdempotencyService } = api('./dist/shared/idempotency.service.js');
const { AuditService } = api('./dist/shared/audit.service.js');
const { AuthThrottleService } = api('./dist/shared/auth-throttle.service.js');
const { EmployeeNotification, EmployeesController } = api('./dist/tenant/employees.controller.js');
const { readEmployeePauseBoundary } = api('./dist/tenant/employee-pause-boundary.js');
const { BffHandler } = api('./dist/bff/bff.module.js');
const { EngineHttp } = api('./dist/bff/engine-http.js');
const { AcquisitionTasksController } = api('./dist/bff/acquisition-tasks.controller.js');
const { DiscoveryDispatchService } = api('./dist/bff/discovery-dispatch.service.js');
const { engineDigest } = api('./dist/bff/discovery-dispatch-state.js');
const { prepareDatabase, request, scoped, query } = createSharingFixture();
const realtime = { disconnectSessions() {}, disconnectWorkspaceAccess() {} };
const response = (data, status = 200) => ({ status, body: { data }, headers: new Headers({ 'cache-control': 'no-store' }) });
const noEvidence = /employeeEvidenceRef|employeeConfirmationEvidence|subjectBinding|pauseCount|pauseOrdinal/;
const confirmationPath = p => '/query-plans/' + p.planId + '/confirmations';
let app, hashes, tenantWriter;

before(async () => {
  const prepared = await prepareDatabase('20261227213001');
  // Keep the historical authority schema, adding only the inbox fields read by current Prisma.
  for (const name of [...eventCursorMigrations, ...dispatchMigrations]) await prepared.owner.query(migration(name));
  ({ app, tenantWriter } = prepared);
  hashes = new IdempotencyService(app);
});

// A successful remote replay preserves the original receipt. In particular,
// a historical confirmation without a reference never acquires one on replay.
function engineDouble(icpId, sellerCompanyId) {
  const summary = { sellerCompanyId, confirmedProducts: ['Example'], markets: ['IE'], sources: ['example'],
    buyerRoleLimit: null, queryCount: 1, ruleCount: 1, exclusionCount: 0, estimatedVolume: null, estimatedCostCents: null };
  const confirmations = new Map(), outcomes = new Map(), sources = new Map();
  const posts = [], reads = [], sent = [], previews = [];
  return {
    posts, reads, sent, previews, confirmations, sources, clientException: EngineHttp.prototype.clientException,
    async call(actor, method, path, { body, sessionDeadline }) {
      if (method === 'GET' && path.startsWith('/discovery-runs/')) {
        const source = sources.get(path.split('/')[2]);
        return source ? response(structuredClone(source)) : response(null, 404);
      }
      const [, , planId, route, attempt] = path.split('/');
      if (route === 'execution-context') return response({ id: planId, icpId, status: 'READY' });
      if (route === 'confirmation-attempts' && method === 'GET') {
        reads.push({ planId, attempt });
        const row = confirmations.get(attempt);
        if (!row || row.userId !== actor.userId) return { status: 404, body: { error: { code: 'NOT_FOUND' } } };
        return response(row.receipt);
      }
      if (route === 'execute' && method === 'POST') return this.executeManagedDiscovery(actor, { planId, body });
      assert.equal(route, 'confirmations');
      assert.equal(method, 'POST');
      posts.push({ ...body, sessionDeadline });
      const { employeeEvidenceRef: reference, ...proof } = body;
      const key = proof.confirmationAttemptId;
      if (!confirmations.has(key)) {
        const receipt = { ...proof, planId, confirmationId: id(), confirmedAt: new Date().toISOString(),
          confirmedVersion: proof.expectedVersion + 1, status: 'READY', summary };
        confirmations.set(key, { receipt, userId: actor.userId, evidence: reference && { reference, ...proof } });
      }
      await this.onConfirm?.();
      return response(confirmations.get(key).receipt);
    },
    async previewManagedDiscovery(actor, frozen) {
      previews.push(frozen);
      const { confirmationId } = frozen.body;
      const row = [...confirmations.values()].find(r => r.receipt.confirmationId === confirmationId);
      await this.onPreview?.();
      const evidence = this.override ? this.override(row?.evidence) : row?.evidence;
      return response({ confirmationId, queryCount: 1, sourceDegradations: [],
        ...(evidence === undefined ? {} : { employeeConfirmationEvidence: evidence }) });
    },
    async executeManagedDiscovery(actor, frozen) {
      sent.push(frozen);
      const { planId, body } = frozen;
      const runId = id(), requestSha256 = engineDigest(actor.workspaceId, actor.userId, planId, body);
      const receipt = { runId, status: this.nextStatus ?? 'DONE', ...(body.confirmationId && { confirmationId: body.confirmationId }) };
      this.nextStatus = undefined;
      if (body.deliveryTarget !== undefined) sources.set(runId, {
        id: runId, planId, taskRef: body.taskRef, status: receipt.status, stats: { deliveryTarget: body.deliveryTarget, estimatedCostCents: 20 },
      });
      outcomes.set(body.attemptId, { ...receipt, planId, icpId, requestSha256, executionContractVersion: 4,
        attemptId: body.attemptId, taskRef: body.taskRef, completedAt: new Date().toISOString() });
      await this.onExecute?.();
      return response(receipt, 202);
    },
    async executionOutcome(ws, planId, attempt) {
      return response({ ...outcomes.get(attempt), outcome: 'ADMITTED', outcomeVersion: 1 });
    },
    async executionAdmission(ws, planId, attempt) { return response(outcomes.get(attempt)); },
  };
}

async function workspace() {
  const ws = id(), seller = id(), icpId = id();
  const [leader, person, peer] = ['admin', 'member', 'member'].map(role => ({ role, membershipId: id(), userId: id() }));
  await scoped(ws, async () => {
    await query(`INSERT INTO workspace(id,name,onboarding_company_id,onboarding_completed_at,updated_at)
      VALUES ($1,'Legacy',$2,now(),now())`, [ws, seller]);
    for (const p of [leader, person, peer]) {
      await query('INSERT INTO users(id,email,password_hash,updated_at) VALUES ($1,$2,$3,now())',
        [p.userId, p.userId + '@example.invalid', id()]);
      await query('INSERT INTO membership(id,user_id,workspace_id,role) VALUES ($1,$2,$3,$4)',
        [p.membershipId, p.userId, ws, p.role]);
    }
  });
  const config = { NODE_ENV: 'test', SESSION_SECRET: id() + id(), SESSION_TTL_MINUTES: 60,
    DISCOVERY_CONFIRMATION_ENABLED: true, DISCOVERY_DISPATCH_VERIFY_ENABLED: true, DISCOVERY_STRICT_WORKSPACES: [ws] };
  const sessions = new SessionService(config, app, realtime);
  const login = (p = person) => sessions.issue(p.userId, ws, p.role);
  const engine = engineDouble(icpId, seller), audit = new AuditService(app);
  const dispatch = new DiscoveryDispatchService(app, engine, config);
  const tasks = new AcquisitionTasksController(app, audit, engine, dispatch, config);
  const f = { ws, config, person, engine, dispatch, tasks, login, guard: new TenantGuard(sessions, app),
    leader: await login(leader), self: await login(), peer: await login(peer),
    bff: new BffHandler(engine, audit, null, config, app),
    employees: new EmployeesController(app, new EmployeeNotification(), hashes, new AuthThrottleService(app, config), realtime, config) };
  const body = { name: 'Synthetic', icpId };
  const { data } = await tasks.create(await request(f, f.self, '/api/tasks', 'POST', body), body);
  return { ...f, task: data.id, icpId };
}

async function change(f, action) {
  const url = '/api/employees', member = f.person.membershipId;
  const { data } = await f.employees.list(await request(f, f.leader, url));
  const body = { requestId: id(), reason: 'Synthetic change', statusVersion: data.employees.find(e => e.id === member).statusVersion };
  const req = await request(f, f.leader, url + '/' + member + '/' + action, 'POST', body);
  assert.deepEqual(await f.employees[action](req, member, body), { data: { id: member, notification: 'none' } });
  return { workspaceId: f.ws, requestId: body.requestId };
}

async function restore(f) {
  const pause = await change(f, 'pause');
  await change(f, 'resume');
  await assert.rejects(request(f, f.self, '/api/auth/session'), e => e.getStatus() === 401);
  f.self = await f.login();
  return pause;
}

const plan = (planId = id()) => ({ planId, proof: {
  action: 'confirm', confirmationAttemptId: id(), expectedVersion: 1, seenScopeDigest: 'a'.repeat(64),
} });
async function confirm(f, p, { who = f.self, patch, status = 200, beforeSend, headers } = {}) {
  const url = '/api' + confirmationPath(p), body = { ...p.proof, ...patch };
  const req = await request(f, who, url, 'POST', body);
  const res = { status(code) { this.code = code; return this; }, json(value) { this.body = value; }, getHeader() {} };
  await beforeSend?.(req.tenant);
  Object.assign(req.headers, headers);
  await f.bff.handle(Object.assign(req, { path: url, get(name) { return this.headers[name.toLowerCase()]; } }), res);
  assert.equal(res.code, status);
  assert.doesNotMatch(JSON.stringify(res.body), noEvidence);
  if (status === 200) {
    const receipt = res.body.data;
    assert.equal(receipt.confirmationAttemptId, p.proof.confirmationAttemptId);
    assert.equal(receipt.planId, p.planId);
    if (p.confirmationId) assert.equal(receipt.confirmationId, p.confirmationId);
    p.confirmationId = receipt.confirmationId;
    return receipt;
  }
}

async function run(f, p, { who = f.self, attemptId = id(), status = 201, patch, headers } = {}) {
  const body = { planId: p.planId, attemptId, ...(p.confirmationId && { confirmationId: p.confirmationId }), ...patch };
  const req = await request(f, who, '/api/tasks/' + f.task + '/runs', 'POST', body);
  Object.assign(req.headers, headers);
  req.get = name => req.headers[name.toLowerCase()];
  const res = { status(code) { this.code = code; } };
  const start = f.tasks.startRun(req, f.task, body, res);
  if (status >= 400) return assert.rejects(start, e => e.getStatus?.() === status);
  const { data } = await start;
  assert.equal(res.code, status);
  assert.doesNotMatch(JSON.stringify(data), noEvidence);
  return data;
}
const runs = f => app.withWorkspace(f.ws, tx => tx.taskRun.findMany({ where: { workspaceId: f.ws }, orderBy: { attempt: 'asc' } }));

test('Step 2B dispatch binds target and mandate to the authorized attempt and its receipt', async () => {
  for (const deliveryTarget of [3, 5, 10, 20, 50]) {
    const f = await workspace(), p = plan(), attemptId = id();
    await confirm(f, p);
    const patch = { deliveryTarget, deliveryMode: 'SMALL_BATCH_PILOT', mandateVersion: 1 };
    await run(f, p, { patch, who: f.peer, status: 403 });
    const receipt = await run(f, p, { attemptId, patch });
    const [saved] = await runs(f);
    assert.equal(saved.id, receipt.taskRunId);
    assert.equal(saved.dispatchState, 'CONFIRMED');
    for (const [key, value] of Object.entries(patch)) assert.equal(saved.dispatchSnapshot.body[key], value);
    assert.equal((await run(f, p, { attemptId, patch, status: 200 })).taskRunId, saved.id);
    await run(f, p, { attemptId, patch: { ...patch, mandateVersion: 2 }, status: 409 });
    await run(f, p, { attemptId, patch: { ...patch, deliveryMode: 'STANDARD' }, status: 409 });
    assert.equal(f.engine.sent.length, 1);
  }
  const f = await workspace(), p = plan();
  await confirm(f, p);
  for (const deliveryTarget of [0, -1, 7, 999, 1000, '3', null]) await run(f, p, { patch: { deliveryTarget }, status: 400 });
  for (const patch of [{ deliveryMode: 'bad' }, { mandateVersion: 0 }, { mandateVersion: 1.1 }]) {
    await run(f, p, { patch, status: 400 });
  }
  assert.deepEqual(await runs(f), []);
});

test('Current personal confirmation permits one allocation and exact execution replay', async () => {
  const f = await workspace(), p = plan(), attemptId = id();
  await confirm(f, p);
  const first = await run(f, p, { attemptId });
  const again = await run(f, p, { attemptId, status: 200 });
  assert.equal(first.dispatchState, 'CONFIRMED');
  assert.equal(again.taskRunId, first.taskRunId);
  assert.equal(again.runId, first.runId);
  assert.equal(again.replayed, true);
  assert.equal(f.engine.sent.length, 1);
  assert.equal((await runs(f)).length, 1);
});

test('Pre-pause confirmation cannot first allocate after restoration, even on a new attempt', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  await restore(f);
  await run(f, p, { status: 403 });
  assert.deepEqual(await runs(f), []);
  assert.equal(f.engine.sent.length, 0);
});

test('Another employee cannot first allocate a peer confirmation in the same workspace', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  await run(f, p, { who: f.peer, status: 403 });
  assert.deepEqual(await runs(f), []);
  assert.equal(f.engine.sent.length, 0);
});

test('Revocation during the execution preview blocks allocation after restoration', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  f.engine.onPreview = () => restore(f);
  await run(f, p, { status: 403 });
  assert.equal((await runs(f)).length, 0, 'even a rejected allocation would move the first local timestamp');
  assert.equal(f.engine.sent.length, 0);
});

const evidence = f => app.withWorkspace(f.ws, async tx => ({
  confirmations: await tx.employeeDiscoveryConfirmation.findMany({ orderBy: { recordedAt: 'asc' } }),
  allocations: await tx.employeeDiscoveryRun.findMany({ orderBy: { recordedAt: 'asc' } }),
}));

test('Concurrent same-key confirmations keep one server reference, original actor, request and deadline', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p, { patch: { employeeEvidenceRef: id() }, status: 400 });
  assert.equal(f.engine.posts.length, 0);
  // Observe both independent transactions waiting before either may win.
  let pending;
  await scoped(f.ws, async () => {
    await query("SELECT pg_advisory_xact_lock(hashtext('qualified-contact-projection'),hashtext($1))", [f.ws]);
    pending = Promise.allSettled([confirm(f, p), confirm(f, p)]);
    const until = Date.now() + 3000;
    for (;;) {
      const [row] = await query(`SELECT count(DISTINCT pid)::int AS waiting FROM pg_locks
        WHERE locktype='advisory' AND NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`);
      if (row.waiting === 2) break;
      assert.ok(Date.now() < until, 'both confirmation writers must reach the lock');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(f.engine.posts.length, 0);
  });
  const [first, second] = (await pending).map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
  assert.deepEqual(first, second);
  const original = await evidence(f);
  assert.equal(original.confirmations.length, 1);
  assert.deepEqual(original.allocations, []);
  const [row] = original.confirmations;
  await run(f, p, { patch: { employeeEvidenceRef: row.reference }, status: 400 });
  assert.equal(f.engine.previews.length, 0);
  assert.match(row.reference, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(row.userId, f.person.userId);
  assert.equal(row.membershipId, f.person.membershipId);
  assert.equal(row.pauseCount, 0);
  assert.ok(!JSON.stringify(first).includes(row.reference));
  assert.deepEqual(Object.keys(first).sort(), ['confirmationAttemptId', 'confirmationId', 'confirmedAt', 'confirmedVersion',
    'expectedVersion', 'planId', 'seenScopeDigest', 'status', 'summary']);
  for (const { employeeEvidenceRef, sessionDeadline, ...fields } of f.engine.posts) {
    assert.deepEqual(fields, p.proof);
    assert.equal(employeeEvidenceRef, row.reference);
    assert.ok(sessionDeadline > Date.now() && sessionDeadline <= f.self.claims.exp * 1000);
  }
  const count = f.engine.posts.length;
  assert.ok(count > 0);
  for (const patch of [{ action: 'reconfirm' }, { expectedVersion: 2 }, { seenScopeDigest: 'b'.repeat(64) }]) {
    await confirm(f, p, { patch, status: 409 });
  }
  await confirm(f, p, { who: f.peer, status: 409 });
  assert.equal(f.engine.posts.length, count);
  assert.deepEqual(await evidence(f), original);
});

test('A late confirmation and its post-restoration replay return the same receipt without a second POST', async () => {
  const f = await workspace(), p = plan();
  let replay, original;
  f.engine.onConfirm = async () => {
    f.engine.onConfirm = undefined;
    original = await evidence(f);
    assert.equal(original.confirmations.length, 1, 'local proof must commit before transport');
    await restore(f);
    replay = await confirm(f, p);
  };
  const late = await confirm(f, p);
  assert.deepEqual(late, replay);
  assert.equal(f.engine.posts.length, 1);
  assert.deepEqual(f.engine.reads, [{ planId: p.planId, attempt: p.proof.confirmationAttemptId }]);
  assert.deepEqual(await evidence(f), original);
  await run(f, p, { status: 403 });
  assert.equal(f.engine.sent.length, 0);
});

test('A failed first confirmation cannot be issued after restoration when original lookup reports no receipt', async t => {
  const f = await workspace(), p = plan();
  t.mock.method(f.engine, 'call', async () => { throw new Error('Simulated lost transport'); }, { times: 1 });
  await confirm(f, p, { status: 502 });
  const original = await evidence(f);
  assert.equal(original.confirmations.length, 1);
  await restore(f);
  await confirm(f, p, { status: 404 });
  assert.deepEqual(f.engine.reads, [{ planId: p.planId, attempt: p.proof.confirmationAttemptId }]);
  assert.equal(f.engine.posts.length, 0);
  assert.deepEqual(await evidence(f), original);
});

test('A historical engine attempt cannot be upgraded by a fresh local POST or an evidence-free preview', async () => {
  const f = await workspace(), p = plan();
  // Emulate a receipt committed by an older engine before the local intent existed.
  const old = await f.engine.call(f.self.claims, 'POST', confirmationPath(p), { body: p.proof });
  const receipt = await confirm(f, p);
  assert.equal(receipt.confirmationId, old.body.data.confirmationId);
  assert.equal(f.engine.confirmations.get(p.proof.confirmationAttemptId).evidence, undefined);
  await run(f, p, { status: 403 });
  assert.deepEqual(await runs(f), []);
  assert.equal(f.engine.sent.length, 0);
});

test('Missing or mismatched original proof cannot authorize even a positive preview', async () => {
  const f = await workspace(), p = plan(), other = plan();
  await confirm(f, p);
  await confirm(f, other);
  const foreign = f.engine.confirmations.get(other.proof.confirmationAttemptId).evidence;
  for (const patch of [undefined, { reference: id() }, { action: 'reconfirm' }, { expectedVersion: 2 },
    { seenScopeDigest: 'f'.repeat(64) }, { confirmationAttemptId: id() }, foreign]) {
    f.engine.override = proof => patch && { ...proof, ...patch };
    await run(f, p, { status: 403 });
  }
  assert.equal(f.engine.sent.length, 0);
  assert.deepEqual(await runs(f), []);
  f.engine.override = undefined;
  await run(f, p);
  assert.equal(f.engine.sent.length, 1);
});

test('A new confirmation between numbered pauses keeps its own period even with reverse-order reads', async () => {
  const f = await workspace(), p = plan();
  const first = await restore(f);
  await confirm(f, p);
  const attemptId = id(), admitted = await run(f, p, { attemptId });
  const another = await run(f, p);
  assert.notEqual(another.taskRunId, admitted.taskRunId);
  const original = await evidence(f);
  assert.equal(original.confirmations.length, 1);
  assert.equal(original.allocations.length, 2);
  const [cleared] = await app.$queryRaw`SELECT nullif(current_setting('app.employee_discovery_allocation',true),'') IS NULL AS ok`;
  assert.equal(cleared.ok, true);
  const [confirmation] = original.confirmations;
  assert.equal(confirmation.pauseCount, 1);
  const local = await runs(f);
  for (const binding of original.allocations) {
    const row = local.find(r => r.id === binding.taskRunId);
    for (const field of ['workspaceId', 'membershipId', 'userId', 'role', 'subjectBinding', 'pauseCount', 'reference', 'planId']) {
      assert.equal(binding[field], confirmation[field], field);
    }
    assert.equal(binding.confirmationId, p.confirmationId);
    assert.equal(binding.planIcpId, f.icpId);
    assert.equal(binding.attemptKey, row.attemptKey);
    assert.equal(binding.taskId, f.task);
    assert.equal(binding.engineRequestSha256, row.engineRequestSha256);
    assert.deepEqual(row.dispatchSnapshot, { workspaceId: f.ws, planId: p.planId, requestedBy: f.person.userId,
      planIcpId: f.icpId, body: { attemptId: row.attemptKey, confirmationId: p.confirmationId,
        taskRef: { taskId: f.task, taskRunId: row.id } } });
  }
  const second = await restore(f);
  for (const [op, n] of [[second, 2], [first, 1], [second, 2]]) {
    const boundary = await readEmployeePauseBoundary(app, hashes, op);
    assert.equal(boundary.pauseOrdinal, n);
    assert.equal(boundary.membershipId, confirmation.membershipId);
  }
  assert.equal((await run(f, p, { attemptId, status: 200 })).runId, admitted.runId);
  await run(f, p, { status: 403 });
  assert.deepEqual(await evidence(f), original);
  assert.equal(f.engine.sent.length, 2);
  const fresh = plan(p.planId);
  fresh.proof.action = 'reconfirm';
  fresh.proof.expectedVersion = 2;
  await confirm(f, fresh);
  await run(f, fresh);
  assert.deepEqual((await evidence(f)).allocations.map(x => x.pauseCount), [1, 1, 2]);
});

test('An unnumbered pause still separates the original proof from a subsequent new confirmation', async () => {
  const f = await workspace(), old = plan(), next = plan();
  await confirm(f, old);
  f.config.DISCOVERY_CONFIRMATION_ENABLED = false;
  const unnumbered = await restore(f);
  assert.deepEqual(await readEmployeePauseBoundary(app, hashes, unnumbered), { decision: 'unverified' });
  f.config.DISCOVERY_CONFIRMATION_ENABLED = true;
  await run(f, old, { status: 403 });
  await confirm(f, next);
  await run(f, next);
  const data = await evidence(f);
  assert.deepEqual(data.confirmations.map(r => r.pauseCount), [0, 1]);
  assert.deepEqual(data.allocations.map(r => r.pauseCount), [1]);
});

test('The original session deadline is enforced at confirmation and again after waiting for preview', async () => {
  const f = await workspace(), p = plan();
  // Model the original expiry passing after the guard refreshed the session.
  await confirm(f, p, { status: 403, beforeSend(actor) { actor.initialExp = Math.floor(Date.now() / 1000) - 1; } });
  assert.equal(f.engine.posts.length, 0);
  assert.deepEqual((await evidence(f)).confirmations, []);
  await confirm(f, p);
  f.engine.onPreview = () => scoped(f.ws, () => query(
    "UPDATE session SET expires_at=clock_timestamp()-interval '1 second' WHERE jti=$1", [f.self.claims.jti]));
  await run(f, p, { status: 403 });
  assert.deepEqual(await runs(f), []);
  assert.equal(f.engine.sent.length, 0);
});

test('The evidence row must still be visible between allocation commit and send', async t => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const send = f.dispatch.sendOnce;
  t.mock.method(f.dispatch, 'sendOnce', async function (...args) {
    assert.equal((await evidence(f)).allocations.length, 1);
    // Restrict only reads. Membership, session, task, original confirmation and version remain valid.
    await query('CREATE POLICY hide_one_boundary ON employee_discovery_run AS RESTRICTIVE FOR SELECT TO gain_saas_app USING (false)');
    try { return await send.apply(this, args); }
    finally { await query('DROP POLICY hide_one_boundary ON employee_discovery_run'); }
  });
  await run(f, p, { status: 403 });
  assert.equal(f.engine.sent.length, 0);
  const [denied] = await runs(f);
  assert.equal(denied.dispatchState, 'REJECTED');
  assert.equal(denied.dispatchError, 'FORBIDDEN');
  assert.equal(denied.engineRunId, null);
  const [audit] = await scoped(f.ws, () => query(
    "SELECT count(*)::int AS n FROM audit_log WHERE target=$1 AND action='discovery.dispatch.not_sent'", [denied.id]));
  assert.equal(audit.n, 1);
});

test('An already sent receipt settles through suspension and replays without another execution', async () => {
  const f = await workspace(), p = plan(), attemptId = id();
  await confirm(f, p);
  let pending;
  f.engine.onExecute = async () => {
    f.engine.onExecute = undefined;
    pending = await run(f, p, { attemptId, status: 202 });
    await change(f, 'pause');
  };
  const done = await run(f, p, { attemptId });
  assert.equal(pending.taskRunId, done.taskRunId);
  assert.equal(done.dispatchState, 'CONFIRMED');
  await change(f, 'resume');
  f.self = await f.login();
  assert.equal((await run(f, p, { attemptId, status: 200 })).runId, done.runId);
  await run(f, p, { status: 403 });
  assert.equal(f.engine.sent.length, 1);
  assert.equal((await evidence(f)).allocations.length, 1);
});

test('Unmanaged workspaces retain the legacy path without employee evidence', async () => {
  const f = await workspace(), p = plan();
  f.config.DISCOVERY_STRICT_WORKSPACES = [];
  f.config.ENGINE_RETRY_ATTEMPT_ID_ENABLED = true;
  await confirm(f, p, { status: 404 });
  assert.equal(f.engine.posts.length, 0);
  const result = await run(f, p);
  assert.equal(result.dispatchState, 'CONFIRMED');
  assert.equal(f.engine.sent.length, 1);
  assert.deepEqual(await evidence(f), { confirmations: [], allocations: [] });
});

test('A previously bound confirmation and its reference cannot be paired with another on the same plan', async () => {
  const f = await workspace(), first = plan(), later = plan(first.planId);
  await confirm(f, first);
  await run(f, first);
  later.proof.action = 'reconfirm';
  later.proof.expectedVersion = 2;
  await confirm(f, later);
  for (const [target, source] of [[first, later], [later, first]]) {
    f.engine.override = () => f.engine.confirmations.get(source.proof.confirmationAttemptId).evidence;
    await run(f, target, { status: 403 });
  }
  assert.equal((await runs(f)).length, 1);
  assert.equal((await evidence(f)).allocations.length, 1);
  assert.equal(f.engine.sent.length, 1);
});

test('Local proof checks distinguish an absent resume preview from an ordinary pre-send read', async () => {
  const { employeeDiscoveryRunCurrent } = api('./dist/tenant/employee-discovery-authority.js');
  const f = await workspace(), p = plan();
  await confirm(f, p);
  await run(f, p);
  const [row] = await runs(f);
  const proof = f.engine.confirmations.get(p.proof.confirmationAttemptId).evidence;
  const current = (r, ...preview) => app.withWorkspace(f.ws, tx => employeeDiscoveryRunCurrent(tx, r, hashes, ...preview));
  assert.equal(await current(row), true);
  assert.equal(await current(row, proof), true);
  for (const missing of [undefined, null, {}, { ...proof, reference: id() }]) assert.equal(await current(row, missing), false);
  // Neither of these two fields is part of the historical request digest.
  const snapshot = row.dispatchSnapshot;
  for (const changed of [{ ...snapshot, planIcpId: id() }, { ...snapshot, body: { ...snapshot.body, confirmationId: id() } }]) {
    assert.equal(await current({ ...row, dispatchSnapshot: changed }), false);
  }
  await restore(f);
  assert.equal(await current(row, proof), false);
});

test('Only the original tenant sees proof and only the archived purge may remove it through parent rows', async () => {
  const f = await workspace(), g = await workspace(), p = plan();
  await confirm(f, p);
  await run(f, p);
  const q = plan(p.planId);
  q.proof = { ...p.proof };
  await confirm(g, q);
  await run(g, q);
  const original = await evidence(f), other = await evidence(g);
  for (const { confirmations, allocations } of [original, other]) {
    assert.equal(confirmations.length, 1);
    assert.equal(allocations.length, 1);
    assert.equal(confirmations[0].reference, allocations[0].reference);
  }
  assert.notEqual(original.confirmations[0].reference, other.confirmations[0].reference);
  const rights = await app.$queryRaw`SELECT c.relname, current_user='gain_saas_app' AND session_user=current_user
    AND NOT r.rolsuper AND NOT r.rolbypassrls AND c.relowner<>r.oid AND row_security_active(c.oid)
    AND c.relforcerowsecurity AND NOT has_table_privilege(c.oid,'DELETE,TRUNCATE')
    AND NOT has_any_column_privilege(c.oid,'UPDATE') AS restricted
    FROM pg_roles r, pg_class c WHERE r.rolname=current_user AND c.oid IN
    ('public.employee_discovery_confirmation'::regclass,'public.employee_discovery_run'::regclass)`;
  assert.equal(rights.length, 2);
  assert.ok(rights.every(r => r.restricted));
  const write = sql => scoped(f.ws, () => tenantWriter.query(sql, [f.ws]), tenantWriter);
  for (const table of ['employee_discovery_confirmation', 'employee_discovery_run']) {
    await assert.rejects(write('DELETE FROM ' + table + ' WHERE workspace_id=$1'), e => e.code === '42501');
  }
  await assert.rejects(write('DELETE FROM task_run WHERE workspace_id=$1'),
    e => e.message === 'EMPLOYEE_DISCOVERY_EVIDENCE_IMMUTABLE');
  assert.deepEqual(await evidence(f), original);
  // Same minimal parent order as the existing purge. No operator approval is simulated.
  await app.withWorkspace(f.ws, async tx => {
    await tx.workspace.update({ where: { id: f.ws },
      data: { name: 'PURGED', status: 'ARCHIVED', statusNote: 'PURGED', onboardingCompanyId: null } });
    const where = { workspaceId: f.ws };
    await tx.session.deleteMany({ where });
    await tx.taskRun.deleteMany({ where });
    await tx.acquisitionTask.deleteMany({ where });
    await tx.discoveryRunLink.deleteMany({ where });
    await tx.membership.deleteMany({ where });
  });
  assert.deepEqual(await evidence(f), { confirmations: [], allocations: [] });
  assert.deepEqual(await evidence(g), other);
});

test('Restoring an account, workspace or role does not revive its previous confirmation without a numbered pause', async () => {
  for (const [statement, target, states] of [
    ['UPDATE users SET status=$2 WHERE id=$1 RETURNING id', f => f.person.userId, ['disabled', 'active']],
    ['UPDATE workspace SET status=$2 WHERE id=$1 RETURNING id', f => f.ws, ['DISABLED', 'ACTIVE']],
    ['UPDATE membership SET role=$2 WHERE id=$1 RETURNING id', f => f.person.membershipId, ['admin', 'member']],
  ]) {
    const f = await workspace(), p = plan();
    const first = await confirm(f, p);
    for (const status of states) {
      const changed = await scoped(f.ws, () => query(statement, [target(f), status]));
      assert.equal(changed.length, 1);
    }
    f.self = await f.login();
    assert.deepEqual(await confirm(f, p), first);
    assert.equal(f.engine.reads.length, 1);
    assert.equal(f.engine.posts.length, 1);
    await run(f, p, { status: 403 });
    assert.equal(f.engine.sent.length, 0);
    assert.equal((await evidence(f)).confirmations[0].pauseCount, 0);
  }
});

test('An unbound historical allocation can be read but neither a direct INSERT nor an UPDATE can backfill it', async () => {
  const f = await workspace(), p = plan(), attemptId = id(), taskRunId = id();
  await confirm(f, p);
  // Simulate the previous writer in a mixed deployment. No new transaction-local
  // binding is present and no masked privilege is needed to create the legacy row.
  const body = { attemptId, deliveryTarget: 1000, confirmationId: p.confirmationId, taskRef: { taskId: f.task, taskRunId } };
  const snapshot = { workspaceId: f.ws, requestedBy: f.person.userId, planId: p.planId, planIcpId: f.icpId, body };
  const digest = engineDigest(f.ws, f.person.userId, p.planId, body);
  await app.withWorkspace(f.ws, tx => tx.taskRun.create({ data: {
    id: taskRunId, workspaceId: f.ws, taskId: f.task, planId: p.planId, requestedBy: f.person.userId, trigger: 'manual',
    attemptKey: attemptId, dispatchState: 'DISPATCHING', dispatchSnapshot: snapshot, engineRequestSha256: digest,
  } }));
  assert.deepEqual((await evidence(f)).allocations, []);
  const replay = await run(f, p, { attemptId, patch: { deliveryTarget: 1000 }, status: 202 });
  assert.equal(replay.taskRunId, taskRunId);
  assert.equal(replay.replayed, true);
  assert.equal(f.engine.sent.length, 0);
  for (const touch of [false, true]) {
    await assert.rejects(scoped(f.ws, async () => {
      if (touch) {
        const updated = await tenantWriter.query('UPDATE task_run SET status=status WHERE id=$1', [taskRunId]);
        assert.equal(updated.rowCount, 1);
      }
      await tenantWriter.query(`INSERT INTO employee_discovery_run
        (workspace_id,task_run_id,reference,plan_id,confirmation_id,plan_icp_id,task_id,attempt_key,
          engine_request_sha256,membership_id,user_id,role,subject_binding,pause_count)
        SELECT workspace_id,$1,reference,plan_id,$2,$3,$4,$5,$6,membership_id,user_id,role,subject_binding,pause_count
        FROM employee_discovery_confirmation WHERE workspace_id=$7 AND confirmation_attempt_id=$8`,
      [taskRunId, p.confirmationId, f.icpId, f.task, attemptId, digest, f.ws, p.proof.confirmationAttemptId]);
    }, tenantWriter), e => e.code === '42501');
  }
  // Even a valid short-lived binding cannot turn an UPDATE into a fresh allocation.
  const { requireEmployeeConfirmation, lockEmployeeDiscoveryWorkspace } = api('./dist/tenant/employee-discovery-authority.js');
  const { lockCleanupFence } = api('./dist/bff/discovery-dispatch.service.js');
  const proof = f.engine.confirmations.get(p.proof.confirmationAttemptId).evidence;
  await app.withWorkspace(f.ws, async tx => {
    await lockCleanupFence(tx, f.ws);
    await lockEmployeeDiscoveryWorkspace(tx, f.ws);
    await requireEmployeeConfirmation(tx, f.self.claims, p.planId, proof, new Date(), hashes, taskRunId);
    const [setting] = await tx.$queryRaw`SELECT current_setting('app.employee_discovery_allocation',true)::jsonb->>'taskRunId' AS target`;
    assert.equal(setting.target, taskRunId);
    await tx.taskRun.update({ where: { id: taskRunId }, data: { status: 'RUNNING' } });
  });
  assert.deepEqual((await evidence(f)).allocations, []);
  const [row] = await runs(f);
  const { canSendDiscoveryRun } = api('./dist/bff/discovery-execution-authority.js');
  assert.equal(await app.withWorkspace(f.ws, tx => canSendDiscoveryRun(tx, row, p.confirmationId, hashes)), false);
});

// Preserve the actual final EngineHttp signing and transport code. The temporary
// issuer completes a real employee suspension before returning a test value.
// A POST handed to fetch would already have crossed the revocation boundary.
async function pauseWhileSigning(t, f, kind, work) {
  const confirming = kind === 'confirmation', calls = [], signed = [];
  const sign = async (user, lease) => {
    assert.equal(user, f.person.userId);
    const pause = await change(f, 'pause');
    const original = await readEmployeePauseBoundary(app, hashes, pause);
    assert.equal(original.pauseOrdinal, 1);
    assert.ok(f.self.claims.exp * 1000 > Date.now() + 1000);
    if (!confirming) assert.ok(lease.getTime() > Date.now() + 1000);
    signed.push(original.pauseOrdinal);
    return 'synthetic';
  };
  const http = new EngineHttp({ ...f.config, ENGINE_ORIGIN: 'https://engine.invalid' }, {
    mint: actor => sign(actor.subjectId),
    mintDiscoveryExecution: (user, role, scope, admission) => sign(user, admission.leaseUntil),
  });
  const method = confirming ? 'call' : 'executeManagedDiscovery';
  const transport = t.mock.method(f.engine, method, http[method].bind(http));
  const originalFetch = globalThis.fetch;
  const intercepted = t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([options.method, new URL(url).pathname.split('/').at(-1)]);
    return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 });
  });
  let result;
  try { [result] = await Promise.allSettled([work()]); }
  finally { intercepted.mock.restore(); transport.mock.restore(); }
  assert.equal(globalThis.fetch, originalFetch);
  assert.deepEqual(signed, [1], 'suspension committed during signing, before expiry');
  assert.deepEqual(calls, [], 'the protected POST must not reach fetch');
  if (result.status === 'rejected') throw result.reason;
}

test('Pause while signing a new confirmation prevents transport and leaves only the original intent', async t => {
  const f = await workspace(), p = plan();
  await pauseWhileSigning(t, f, 'confirmation', () => confirm(f, p, { status: 403 }));
  const original = await evidence(f);
  assert.equal(original.confirmations.length, 1);
  assert.deepEqual(original.allocations, []);
  await change(f, 'resume');
  f.self = await f.login();
  await confirm(f, p, { status: 404 });
  assert.equal(f.engine.posts.length, 0);
  assert.equal(f.engine.reads.length, 1);
  assert.deepEqual(await evidence(f), original);
  const audits = await scoped(f.ws, () => query(`SELECT action FROM audit_log WHERE workspace_id=$1
    AND action='bff.request' AND target='query-plans/:planId/confirmations'`, [f.ws]));
  assert.deepEqual(audits, []);
});

test('Pause while signing an execution prevents transport and writes one not-sent receipt across replay', async t => {
  const f = await workspace(), p = plan(), attemptId = id();
  await confirm(f, p);
  const refused = () => run(f, p, { attemptId, status: 403 });
  await pauseWhileSigning(t, f, 'execution', refused);
  await change(f, 'resume');
  f.self = await f.login();
  await refused();
  const rows = await runs(f);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.dispatchState, 'REJECTED');
  assert.equal(row.dispatchError, 'FORBIDDEN');
  assert.equal(row.engineRunId, null);
  assert.equal(f.engine.sent.length, 0);
  const audits = await scoped(f.ws, () => query(`SELECT action FROM audit_log
    WHERE workspace_id=$1 AND target=$2 ORDER BY action`, [f.ws, row.id]));
  assert.deepEqual(audits.map(a => a.action), ['acquisition.task_run.start', 'discovery.dispatch.not_sent']);
});

// This role and pool exist only in the fixture's socket-only PG18 cluster.
// A different backend must actually inherit the default before the test begins.
async function repeatableReadDefault(t) {
  const connection = async () => (await app.$queryRaw`SELECT pg_backend_pid() AS pid,
    current_user AS principal, current_setting('transaction_isolation') AS level`)[0];
  const before = await connection();
  assert.equal(before.principal, 'gain_saas_app');
  assert.equal(before.level, 'read committed');
  await tenantWriter.query("ALTER ROLE gain_saas_app SET default_transaction_isolation='repeatable read'");
  t.after(async () => {
    await tenantWriter.query('ALTER ROLE gain_saas_app RESET default_transaction_isolation');
    await app.$disconnect();
    await app.onModuleInit();
    assert.equal((await connection()).level, before.level);
  });
  await app.$disconnect();
  await app.onModuleInit();
  const after = await connection();
  assert.notEqual(after.pid, before.pid);
  assert.equal(after.principal, before.principal);
  assert.equal(after.level, 'repeatable read');
}

for (const [login, role] of [['self', 'member'], ['leader', 'admin']]) {
  test('Repeatable Read default permits one original allocation and exact replay for ' + role, async t => {
    await repeatableReadDefault(t);
    const f = await workspace(), who = f[login], p = plan(), attemptId = id();
    await confirm(f, p, { who });
    const first = await run(f, p, { who, attemptId });
    assert.equal(first.dispatchState, 'CONFIRMED');
    const before = await evidence(f);
    assert.equal(before.confirmations.length, 1);
    assert.equal(before.allocations.length, 1);
    const [binding] = before.allocations;
    assert.equal(binding.userId, who.claims.userId);
    assert.equal(binding.role, role);
    assert.equal(binding.reference, before.confirmations[0].reference);
    assert.equal(binding.attemptKey, attemptId);
    const replay = await run(f, p, { who, attemptId, status: 200 });
    assert.equal(replay.replayed, true);
    assert.equal(replay.taskRunId, first.taskRunId);
    assert.equal(replay.runId, first.runId);
    assert.equal(f.engine.sent.length, 1);
    assert.equal((await runs(f)).length, 1);
    assert.deepEqual(await evidence(f), before);
    const audits = await scoped(f.ws, () => query('SELECT action FROM audit_log WHERE workspace_id=$1 AND target=$2 ORDER BY action',
      [f.ws, first.taskRunId]));
    assert.deepEqual(audits.map(a => a.action), ['acquisition.task_run.start', 'discovery.dispatch.accepted_response']);
  });
}

const evidenceVersion = 'x-employee-evidence-version', evidenceRef = 'x-employee-evidence-ref';

// Capture the production EngineHttp POSTs after signing and the final authority check.
// Only the issuer and fetch are simulated on these three routes. Responses come from
// the same receipt double as the rest of this suite.
function managedPosts(t, f) {
  const posts = [], signed = [];
  const http = new EngineHttp({ ...f.config, ENGINE_ORIGIN: 'https://engine.invalid' }, {
    async mint() { return 'synthetic'; },
    async mintDiscoveryExecution(user, role, claim, admission) {
      signed.push({ user, role, claim, mode: admission.mode });
      return 'synthetic';
    },
  });
  const call = f.engine.call.bind(f.engine), preview = f.engine.previewManagedDiscovery.bind(f.engine);
  const execute = f.engine.executeManagedDiscovery.bind(f.engine);
  t.mock.method(f.engine, 'call', (actor, verb, route, options) => verb === 'POST'
    ? http.call(actor, verb, route, options) : call(actor, verb, route, options));
  t.mock.method(f.engine, 'previewManagedDiscovery', http.previewManagedDiscovery.bind(http));
  t.mock.method(f.engine, 'executeManagedDiscovery', http.executeManagedDiscovery.bind(http));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const route = url.pathname.slice('/api/v1'.length), [, , planId, action] = route.split('/');
    const body = JSON.parse(options.body), headers = new Headers(options.headers);
    posts.push({ method: options.method, action, body, version: headers.get(evidenceVersion), reference: headers.get(evidenceRef) });
    assert.equal(url.origin, 'https://engine.invalid');
    assert.equal(url.pathname, '/api/v1/query-plans/' + planId + '/' + action);
    const actor = f.self.claims;
    const frozen = { workspaceId: f.ws, requestedBy: actor.userId, planId, planIcpId: f.icpId, body };
    const result = action === 'confirmations' ? await call(actor, 'POST', route, { body })
      : action === 'execution-preview' ? await preview(actor, frozen) : await execute(actor, frozen);
    return Response.json(result.body, { status: result.status, headers: result.headers });
  });
  return { posts, signed };
}

test('Managed transport declares preview support and sends only the original reference outside the v4 request', async t => {
  const f = await workspace(), p = plan(), attemptId = id();
  const { posts, signed } = managedPosts(t, f);
  const headers = { [evidenceVersion]: '2, 1', [evidenceRef]: id() };
  const receipt = await confirm(f, p, { headers });
  const first = await run(f, p, { attemptId, headers });
  const replay = await run(f, p, { attemptId, headers, status: 200 });
  assert.equal(first.dispatchState, 'CONFIRMED');
  assert.equal(replay.runId, first.runId);
  const { confirmations: [confirmation], allocations: [binding] } = await evidence(f);
  const [row] = await runs(f);
  const { reference } = confirmation;
  assert.notEqual(reference, headers[evidenceRef]);
  assert.equal(binding.reference, reference);
  assert.equal(binding.taskRunId, first.taskRunId);
  assert.ok(!JSON.stringify([receipt, first, replay]).includes(reference));
  const body = { attemptId, confirmationId: p.confirmationId, taskRef: { taskId: f.task, taskRunId: first.taskRunId } };
  assert.deepEqual(posts, [
    { method: 'POST', action: 'confirmations', body: { ...p.proof, employeeEvidenceRef: reference }, version: null, reference: null },
    { method: 'POST', action: 'execution-preview', body, version: '1', reference: null },
    { method: 'POST', action: 'execute', body, version: null, reference },
  ]);
  const user = f.person.userId;
  assert.deepEqual(row.dispatchSnapshot, { workspaceId: f.ws, requestedBy: user, planId: p.planId, planIcpId: f.icpId, body });
  const digest = createHash('sha256').update(JSON.stringify([f.ws, user, p.planId, attemptId, f.task, row.id, null])).digest('hex');
  assert.equal(row.engineRequestSha256, digest);
  assert.equal(binding.engineRequestSha256, digest);
  const claim = { workspaceId: f.ws, planId: p.planId, expectedIcpId: f.icpId, attemptId, confirmationId: p.confirmationId,
    taskId: f.task, taskRunId: row.id, requestSha256: digest };
  assert.deepEqual(signed, ['read-only', 'dispatch'].map(mode => ({ user, role: 'saas-member', claim, mode })));
});

test('Managed transport cannot use a peer, a missing proof or a changed confirmation with the same attempt', async t => {
  const f = await workspace(), p = plan(), attemptId = id();
  const { posts } = managedPosts(t, f);
  await confirm(f, p);
  const { reference } = (await evidence(f)).confirmations[0];
  const headers = { [evidenceVersion]: '1', [evidenceRef]: reference };
  await run(f, p, { headers, who: f.peer, status: 403 });
  f.engine.override = () => undefined;
  await run(f, p, { headers, status: 403 });
  f.engine.override = undefined;
  assert.deepEqual(await runs(f), []);
  assert.equal(posts.filter(x => x.action === 'execute').length, 0);
  await run(f, p, { attemptId });
  const second = plan(p.planId);
  second.proof.action = 'reconfirm';
  second.proof.expectedVersion = 2;
  await confirm(f, second);
  const count = posts.length;
  await run(f, second, { headers, attemptId, status: 409 });
  await run(f, p, { headers, attemptId, who: f.peer, status: 409 });
  assert.equal(posts.length, count);
  assert.equal(posts.filter(x => x.action === 'execute').length, 1);
  assert.equal((await evidence(f)).allocations.length, 1);
});

test('No managed execution reaches fetch without a canonical post-signing reference', async t => {
  const actor = { workspaceId: id(), userId: id(), role: 'member' };
  const frozen = { workspaceId: actor.workspaceId, requestedBy: actor.userId, planId: id(), planIcpId: id(),
    body: { attemptId: id(), confirmationId: id(), taskRef: { taskId: id(), taskRunId: id() } } };
  const http = new EngineHttp({ ENGINE_ORIGIN: 'https://engine.invalid' }, {
    async mintDiscoveryExecution() { return 'synthetic'; },
  });
  const transport = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: {} }, { status: 202 }));
  const sessionDeadline = Date.now() + 10000, lease = new Date(Date.now() + 45000);
  const invalid = [undefined, null, sessionDeadline, { sessionDeadline },
    ...['', 'aaaaaaaa-aaaa-1aaa-aaaa-aaaaaaaaaaaa', 'AAAAAAAA-AAAA-4AAA-AAAA-AAAAAAAAAAAA', id() + ', ' + id()]
      .map(reference => ({ sessionDeadline, reference }))];
  for (const result of invalid) {
    await assert.rejects(http.executeManagedDiscovery(actor, frozen, lease, sessionDeadline, async () => result));
  }
  await assert.rejects(http.executeManagedDiscovery(actor, frozen, lease, sessionDeadline));
  assert.equal(transport.mock.callCount(), 0);
});

test('Repeatable Read default permits get and resume of a separately authorized unseen managed attempt', async t => {
  const f = await workspace(), p = plan(), attemptId = id();
  await confirm(f, p);
  // Record a real allocation with no engine receipt. Stage only the review prerequisites,
  // leaving the original snapshot, authorization and request binding untouched.
  t.mock.method(f.engine, 'executeManagedDiscovery', async () => ({ status: 503 }), { times: 1 });
  t.mock.method(f.engine, 'executionOutcome', async () => ({
    status: 404, headers: new Headers({ 'cache-control': 'no-store' }), body: { error: { code: 'NOT_FOUND' } },
  }), { times: 2 });
  const pending = await run(f, p, { attemptId, status: 202 });
  assert.equal(pending.dispatchState, 'VERIFYING');
  assert.equal(f.engine.sent.length, 0);
  const before = await evidence(f), taskRunId = pending.taskRunId;
  const review = await app.withWorkspace(f.ws, async tx => {
    const key = { workspaceId: f.ws, taskRunId };
    const row = await tx.taskRun.update({ where: { workspaceId: f.ws, id: taskRunId }, data: {
      dispatchState: 'REVIEW', dispatchError: 'NOT_SEEN', misses: 2, leaseUntil: null, nextCheckAt: null,
      dispatchVersion: { increment: 1 },
    } });
    const data = { reason: 'NOT_SEEN', reviewSince: new Date(), authorizedAt: new Date(), closedAt: null };
    await tx.dispatchReview.upsert({ where: { workspaceId_taskRunId: key }, create: { ...key, ...data }, update: data });
    return row;
  });
  await repeatableReadDefault(t);
  const { posts } = managedPosts(t, f);
  const url = '/api/tasks/' + f.task + '/runs/' + taskRunId;
  const { data: view } = await f.tasks.readRun(await request(f, f.self, url), f.task, taskRunId);
  assert.equal(view.canResume, true);
  const input = { operationKey: id(), expectedVersion: review.dispatchVersion };
  const res = { status(code) { this.code = code; } };
  const resume = async () => f.tasks.resume(await request(f, f.self, url + '/resume', 'POST', input), f.task, taskRunId, input, res);
  const { data } = await resume();
  assert.equal(res.code, 200);
  assert.equal(data.dispatchState, 'CONFIRMED');
  assert.equal(data.taskRunId, taskRunId);
  assert.equal((await resume()).data.runId, data.runId);
  assert.deepEqual(posts.map(x => [x.action, x.version, x.reference]), [
    ['execution-preview', '1', null], ['execute', null, before.allocations[0].reference],
  ]);
  assert.ok(posts.every(x => x.method === 'POST'));
  for (const post of posts) assert.deepEqual(post.body, review.dispatchSnapshot.body);
  assert.equal(f.engine.sent.length, 1);
  assert.deepEqual(await evidence(f), before);
});

// E05-A2-1d. Assert the entire internal response. The run id is the only
// identifier in each result, even when both historical proofs are available.
const { inspectEmployeeRunPeriod, identifyEmployeeRuns } = api('./dist/tenant/employee-run-identification.js');
const inspectPeriod = (input, db = app) => inspectEmployeeRunPeriod(db, hashes, input);
const unknownPeriod = { decision: 'unverified', coverage: 'unverified', inFlight: 'unverified', items: [], next: null };
const item = (taskRunId, period, admission = 'accepted') => ({ taskRunId, period, admission });
const page = (items, coverage = 'snapshot', next = null) => ({
  decision: 'identified', coverage, inFlight: 'unverified', next,
  items: [...items].sort((a, b) => a.taskRunId.localeCompare(b.taskRunId)),
});

test('period: two pauses isolate repeated attempts, later permissions and a colleague on the same task', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const a = await run(f, p), b = await run(f, p);
  const first = await restore(f);
  await run(f, p, { status: 403 });
  const reconfirm = async version => {
    const fresh = plan(p.planId);
    fresh.proof.action = 'reconfirm';
    fresh.proof.expectedVersion = version;
    await confirm(f, fresh);
    return run(f, fresh);
  };
  const c = await reconfirm(2);
  const second = await restore(f);
  const d = await reconfirm(3), peer = plan();
  await confirm(f, peer, { who: f.peer });
  await run(f, peer, { who: f.peer });
  await app.withWorkspace(f.ws, tx => tx.taskRun.create({ data: {
    workspaceId: f.ws, taskId: f.task, requestedBy: f.person.userId, trigger: 'schedule', attempt: 6,
  } }));
  const before = await runs(f);
  assert.equal(before.length, 6);
  const ids = [a, b, c, d].map(r => r.taskRunId);
  const atFirst = page([item(ids[0], 'same'), item(ids[1], 'same'), item(ids[2], 'other'), item(ids[3], 'other')]);
  const atSecond = page([item(ids[0], 'other'), item(ids[1], 'other'), item(ids[2], 'same'), item(ids[3], 'other')]);
  for (const [op, expected] of [[second, atSecond], [first, atFirst], [second, atSecond]]) {
    assert.deepEqual(await inspectPeriod(op), expected);
  }
  const cursor = atSecond.items[1].taskRunId;
  assert.deepEqual(await inspectPeriod({ ...second, limit: 2 }), page(atSecond.items.slice(0, 2), 'partial', cursor));
  assert.deepEqual(await inspectPeriod({ ...second, limit: 2, after: cursor }), page(atSecond.items.slice(2), 'partial'));
  assert.deepEqual(await inspectPeriod({ ...second, after: atSecond.items.at(-1).taskRunId }), page([], 'partial'));
  assert.deepEqual(await identifyEmployeeRuns(app, hashes, first), {
    decision: 'identified', coverage: 'snapshot', inFlight: 'unverified', excluded: 0, next: null,
    items: ids.sort().map(taskRunId => ({ taskRunId, admission: 'accepted', reason: 'originalAuthorityUnverified' })),
  });
  assert.deepEqual(await runs(f), before);
  assert.equal(f.engine.sent.length, 5);
});

test('period: an unnumbered pause consumes a position without acquiring a number later', async () => {
  const f = await workspace(), p = plan(), q = plan();
  await confirm(f, p);
  const old = await run(f, p);
  f.config.DISCOVERY_CONFIRMATION_ENABLED = false;
  const unnumbered = await restore(f);
  f.config.DISCOVERY_CONFIRMATION_ENABLED = true;
  await confirm(f, q);
  const fresh = await run(f, q);
  const numbered = await restore(f);
  assert.equal((await readEmployeePauseBoundary(app, hashes, numbered)).pauseOrdinal, 2);
  assert.deepEqual(await inspectPeriod(unnumbered), unknownPeriod);
  assert.deepEqual(await inspectPeriod(numbered), page([item(old.taskRunId, 'other'), item(fresh.taskRunId, 'same')]));
});

test('period: invalid scope, another workspace, resume and a changed pause subject reveal no runs', async () => {
  const f = await workspace(), other = await workspace(), p = plan();
  await confirm(f, p);
  const { taskRunId } = await run(f, p);
  const op = await change(f, 'pause');
  const resume = await change(f, 'resume');
  assert.deepEqual(await inspectPeriod(op), page([item(taskRunId, 'same')]));
  for (const patch of [
    { workspaceId: other.ws }, { requestId: id() }, resume, { requestId: 'bad' }, { after: 'bad' },
    { limit: '2' }, { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { membershipId: f.person.membershipId },
    { userId: f.person.userId }, { pauseOrdinal: 1 },
  ]) assert.deepEqual(await inspectPeriod({ ...op, ...patch }), unknownPeriod);
  await scoped(f.ws, () => query('UPDATE users SET email=$2 WHERE id=$1', [f.person.userId, id() + '@example.invalid']));
  assert.deepEqual(await inspectPeriod(op), unknownPeriod);
});

test('period: a changed subject before the pause preserves the receipt without proving the original permission', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const { taskRunId } = await run(f, p);
  await scoped(f.ws, () => query('UPDATE users SET email=$2 WHERE id=$1', [f.person.userId, id() + '@example.invalid']));
  const op = await change(f, 'pause');
  const pause = await readEmployeePauseBoundary(app, hashes, op);
  const [allocation] = (await evidence(f)).allocations;
  assert.equal(pause.membershipId, allocation.membershipId);
  assert.notEqual(pause.subjectBinding, allocation.subjectBinding);
  assert.deepEqual(await inspectPeriod(op), page([item(taskRunId, 'unverified')]));
});

test('period: one read-only snapshot sees the original decision until the next read observes a second audit', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const { taskRunId } = await run(f, p), op = await change(f, 'pause');
  const transactions = [];
  const observer = {
    withWorkspace: (ws, work, options) => app.withWorkspace(ws, async tx => {
      // Pin the snapshot before an independent connection commits a conflicting decision.
      const [baseline] = await tx.$queryRaw`SELECT pg_current_snapshot()::text,
        sum(n_tup_ins+n_tup_upd+n_tup_del)::int AS writes FROM pg_stat_xact_user_tables`;
      const inserted = await scoped(ws, () => query(`INSERT INTO audit_log(id,realm,actor_id,workspace_id,action,target,detail)
        SELECT gen_random_uuid(),realm,actor_id,workspace_id,'enterprise.employee.resumed',target,detail
        FROM audit_log WHERE workspace_id=$1 AND action='enterprise.employee.paused' AND detail->>'requestId'=$2 RETURNING id`,
      [ws, op.requestId]));
      const result = await work(tx);
      const [facts] = await tx.$queryRaw`SELECT current_user AS principal, current_setting('transaction_read_only') AS ro,
        current_setting('transaction_isolation') AS isolation, row_security_active('employee_discovery_confirmation')
          AND row_security_active('employee_discovery_run') AND row_security_active('task_run') AS restricted,
        pg_current_xact_id_if_assigned() IS NULL AS unassigned,
        (SELECT sum(n_tup_ins+n_tup_upd+n_tup_del)::int FROM pg_stat_xact_user_tables) AS writes`;
      // PG18 can retain activity counters from a pooled connection before this read.
      transactions.push({ ...facts, writes: facts.writes - baseline.writes, ws, top: options.requireTopLevel, competing: inserted.length });
      return result;
    }, options),
  };
  assert.deepEqual(await inspectPeriod(op, observer), page([item(taskRunId, 'same')]));
  assert.deepEqual(transactions, [{ principal: 'gain_saas_app', ro: 'on', isolation: 'repeatable read',
    restricted: true, unassigned: true, writes: 0, ws: f.ws, top: true, competing: 1 }]);
  assert.deepEqual(await inspectPeriod(op), unknownPeriod);
});

test('period: a normal response across suspension settles the same in-flight allocation', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  let op, early;
  f.engine.onExecute = async () => {
    op = await change(f, 'pause');
    early = await inspectPeriod(op);
  };
  const { taskRunId } = await run(f, p);
  assert.deepEqual(early, page([item(taskRunId, 'same', 'pending')]));
  assert.deepEqual(await inspectPeriod(op), page([item(taskRunId, 'same')]));
  assert.equal(f.engine.sent.length, 1);
});

test('period: a lost response and one missed lookup keep the original pending until a proven late admission', async t => {
  const { observeAdmission, applyAdmissionObservation } = api('./dist/bff/discovery-dispatch-worker.js');
  const f = await workspace(), p = plan(), attemptId = id();
  await confirm(f, p);
  // Preserve the engine double's original receipt, but lose the response and the first lookup.
  const execute = f.engine.executeManagedDiscovery.bind(f.engine);
  t.mock.method(f.engine, 'executeManagedDiscovery', async (...args) => {
    await execute(...args);
    return { status: 503 };
  });
  const lookup = t.mock.method(f.engine, 'executionOutcome', async () => ({
    status: 404, headers: new Headers({ 'cache-control': 'no-store' }), body: { error: { code: 'NOT_FOUND' } },
  }), { times: 1 });
  const { taskRunId } = await run(f, p, { attemptId, status: 202 });
  const op = await restore(f);
  assert.equal((await run(f, p, { attemptId, status: 202 })).taskRunId, taskRunId);
  const pending = page([item(taskRunId, 'same', 'pending')]);
  assert.deepEqual(await inspectPeriod(op), pending);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal((await runs(f))[0].dispatchState, 'VERIFYING');
  // Stage only local abandonment. The real observation path checks and binds the late receipt.
  const abandoned = await app.withWorkspace(f.ws, async tx => {
    const at = new Date();
    await tx.dispatchReview.create({ data: { workspaceId: f.ws, taskRunId, reason: 'ABANDONED', abandonedAt: at, closedAt: at } });
    return tx.taskRun.update({ where: { workspaceId: f.ws, id: taskRunId }, data: {
      dispatchState: 'ABANDONED_UNVERIFIED', status: 'CANCELLED', finishedAt: at, dispatchVersion: { increment: 1 },
    } });
  });
  assert.deepEqual(await inspectPeriod(op), pending);
  const observation = await observeAdmission(f.engine, abandoned);
  assert.ok(observation.receipt);
  const settled = await applyAdmissionObservation(app, abandoned, observation);
  assert.equal(settled.dispatchState, 'LATE_ACCEPTED');
  assert.deepEqual(await inspectPeriod(op), page([item(taskRunId, 'same', 'lateAccepted')]));
  assert.equal(f.engine.sent.length, 1);
  assert.equal((await runs(f)).length, 1);
});

for (const conflict of [false, true]) {
  test('period: an engine refusal requires the original confirmation, conflicting=' + conflict, async t => {
    const f = await workspace(), p = plan(), attemptId = id(), code = 'CONFIRMATION_STALE';
    await confirm(f, p);
    let answer;
    const sent = t.mock.method(f.engine, 'executeManagedDiscovery', async (actor, frozen) => {
      answer = { outcomeVersion: 1, outcome: 'REJECTED', executionContractVersion: 4, planId: p.planId,
        confirmationId: conflict ? id() : p.confirmationId, attemptId, taskRef: frozen.body.taskRef,
        requestSha256: engineDigest(actor.workspaceId, actor.userId, frozen.planId, frozen.body),
        code, decidedAt: new Date().toISOString(), details: { category: code, missingMarkets: [], missingSources: [] } };
      return { status: 409 };
    });
    const reads = t.mock.method(f.engine, 'executionOutcome', async () => response(answer));
    await run(f, p, { attemptId, status: conflict ? 202 : 409 });
    const op = await change(f, 'pause');
    const [row] = await runs(f);
    assert.equal(row.dispatchError, conflict ? 'BINDING_CONFLICT' : code);
    const expected = conflict ? item(row.id, 'unverified', 'conflict') : item(row.id, 'same', 'rejected');
    assert.deepEqual(await inspectPeriod(op), page([expected]));
    assert.equal((await identifyEmployeeRuns(app, hashes, op)).excluded, conflict ? 0 : 1);
    assert.equal(sent.mock.callCount(), 1);
    assert.equal(reads.mock.callCount(), 1);
  });
}

test('period: an explicit local rejection without an allocation remains visible as not sent', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  f.config.ENGINE_MANUFACTURER_NETWORK_ENABLED = false;
  await run(f, p, { status: 400, patch: { manufacturerNetworkRevision: 'manufacturer-network/v1' } });
  const op = await restore(f);
  const [row] = await runs(f);
  assert.equal(row.dispatchError, 'MANUFACTURER_NETWORK_NOT_AVAILABLE');
  assert.deepEqual((await evidence(f)).allocations, []);
  assert.deepEqual(await inspectPeriod(op), page([item(row.id, 'unverified', 'notSent')]));
  assert.deepEqual(await identifyEmployeeRuns(app, hashes, op), {
    decision: 'identified', coverage: 'snapshot', inFlight: 'unverified', items: [], excluded: 1, next: null,
  });
  assert.equal(f.engine.previews.length, 0);
  assert.equal(f.engine.sent.length, 0);
});

// The old writer did not record an employee allocation. Keep all admission
// checks intact, including a real lookup and binding of the synthetic receipt.
async function historicalRun(f, p, more) {
  const workspaceId = f.ws, requestedBy = f.person.userId;
  const taskRunId = id(), attemptId = more?.actionId ?? id(), taskId = f.task;
  const body = { attemptId, confirmationId: p.confirmationId ?? id(), taskRef: { taskId, taskRunId },
    ...(p.confirmationId && { deliveryTarget: more?.deliveryTarget ?? 100 }),
    ...(more && { resumeRunId: more.resumeRunId }) };
  const snapshot = { workspaceId, requestedBy, planId: p.planId, planIcpId: f.icpId, body };
  const legacy = await app.withWorkspace(f.ws, tx => tx.taskRun.create({ data: {
    id: taskRunId, workspaceId, taskId, requestedBy, planId: p.planId, attemptKey: attemptId,
    ...(more && { attempt: 2, rerunOf: more.sourceId }),
    dispatchState: 'DISPATCHING', dispatchSnapshot: snapshot, engineRequestSha256: engineDigest(workspaceId, requestedBy, p.planId, body),
  } }));
  const { observeAdmission, applyAdmissionObservation } = api('./dist/bff/discovery-dispatch-worker.js');
  await f.engine.executeManagedDiscovery(f.self.claims, snapshot);
  const observation = await observeAdmission(f.engine, legacy);
  assert.ok(observation.receipt);
  const result = await applyAdmissionObservation(app, legacy, observation);
  assert.equal(result.dispatchState, 'CONFIRMED');
  assert.equal(result.status, 'DONE');
  return { taskRunId, runId: result.engineRunId };
}

test('period: a legacy receipt without employee evidence does not inherit the next confirmation', async () => {
  const f = await workspace(), p = plan();
  const { taskRunId } = await historicalRun(f, p);
  assert.deepEqual(await evidence(f), { confirmations: [], allocations: [] });
  await confirm(f, p);
  const fresh = await run(f, p);
  const op = await change(f, 'pause');
  assert.deepEqual(await inspectPeriod(op), page([item(taskRunId, 'unverified'), item(fresh.taskRunId, 'same')]));
});

async function estimateMore(f, source, deliveryTarget = 200) {
  const req = await request(f, f.self, '/api/tasks/' + f.task + '/runs/' + source.taskRunId + '/estimate?deliveryTarget=' + deliveryTarget);
  const { data } = await f.tasks.estimateMore(req, f.task, source.taskRunId, String(deliveryTarget));
  assert.equal(data.sourceRunId, source.runId);
  return { actionId: id(), resultVersion: data.resultVersion, deliveryTarget, resumeRunId: source.runId };
}

async function more(f, source, input, who = f.self) {
  const req = await request(f, who, '/api/tasks/' + f.task + '/runs/' + source.taskRunId + '/more', 'POST', input);
  const res = { status(code) { this.code = code; } };
  const result = await f.tasks.more(req, f.task, source.taskRunId, input, res);
  assert.deepEqual(result.more, { sourceRunId: source.runId, resultVersion: input.resultVersion });
  assert.doesNotMatch(JSON.stringify(result), noEvidence);
  return { ...result.data, http: res.code };
}

test('more: a genuine confirmation cannot replace the missing allocation of a historical source', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const source = await historicalRun(f, p);
  const input = await estimateMore(f, source), before = await evidence(f), sent = f.engine.sent.length;
  assert.equal(before.confirmations.length, 1);
  assert.equal(before.allocations.length, 0);
  await assert.rejects(more(f, source, input), e => e.getStatus?.() === 403);
  assert.deepEqual(await evidence(f), before);
  assert.equal(f.engine.sent.length, sent);
  assert.equal((await runs(f)).length, 1);
});

test('more: a different valid confirmation on the same plan cannot authorize a child of this source', async () => {
  const f = await workspace(), p = plan(), later = plan(p.planId);
  await confirm(f, p);
  const source = await run(f, p, { patch: { deliveryTarget: 100 } }), input = await estimateMore(f, source);
  later.proof.action = 'reconfirm';
  later.proof.expectedVersion = 2;
  await confirm(f, later);
  f.engine.override = () => f.engine.confirmations.get(later.proof.confirmationAttemptId).evidence;
  await assert.rejects(more(f, source, input), e => e.getStatus?.() === 403);
  assert.equal((await evidence(f)).allocations.length, 1);
  assert.equal(f.engine.sent.length, 1);
});

test('more: a pre-version child remains readable by intent but cannot acquire a version on replay', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const source = await run(f, p, { patch: { deliveryTarget: 100 } }), input = await estimateMore(f, source);
  const child = await historicalRun(f, p, { ...input, sourceId: source.taskRunId });
  const before = await runs(f), sent = f.engine.sent.length;
  await assert.rejects(more(f, source, input), e => e.getStatus?.() === 409);
  const req = await request(f, f.self, '/api/tasks/' + f.task + '/dispatch-intents/' + input.actionId);
  const { data } = await f.tasks.readIntent(req, f.task, input.actionId);
  assert.equal(data.runId, child.runId);
  assert.deepEqual(await runs(f), before);
  assert.equal(f.engine.sent.length, sent);
});

test('more: the original version survives a source change and a pause, with no new authority', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const source = await run(f, p, { patch: { deliveryTarget: 100 } }), input = await estimateMore(f, source);
  const first = await more(f, source, input);
  assert.equal(first.http, 201);
  assert.equal(first.rerunOf, source.taskRunId);
  assert.deepEqual(f.engine.sent[1].body, { attemptId: input.actionId, confirmationId: p.confirmationId,
    deliveryTarget: 200, resumeRunId: source.runId, taskRef: { taskId: f.task, taskRunId: first.taskRunId } });
  const other = await estimateMore(f, first, 500);
  await assert.rejects(more(f, first, { ...other, actionId: input.actionId }), e => e.getStatus?.() === 409);
  await assert.rejects(more(f, source, { ...input, deliveryTarget: 500 }), e => e.getStatus?.() === 409);
  await assert.rejects(more(f, source, { ...input, resumeRunId: first.runId }), e => e.getStatus?.() === 409);
  await assert.rejects(more(f, source, input, f.peer), e => e.getStatus?.() === 404);
  f.engine.sources.get(source.runId).stats.estimatedCostCents++;
  const fresh = await estimateMore(f, source);
  assert.notEqual(fresh.resultVersion, input.resultVersion);
  await assert.rejects(more(f, source, { ...fresh, actionId: input.actionId }), e => e.getStatus?.() === 409);
  await assert.rejects(more(f, source, { ...input, actionId: id() }), e => e.getStatus?.() === 409);
  f.engine.sources.delete(source.runId);
  const implicit = { ...input };
  delete implicit.resumeRunId;
  for (const replay of [input, implicit]) {
    const saved = await more(f, source, replay);
    assert.equal(saved.http, 200);
    assert.equal(saved.replayed, true);
    assert.equal(saved.runId, first.runId);
  }
  await restore(f);
  assert.equal((await more(f, source, input)).runId, first.runId);
  await assert.rejects(more(f, first, other), e => e.getStatus?.() === 403);
  assert.equal(f.engine.sent.length, 2);
  assert.equal((await runs(f)).length, 2);
});

test('more: a partial source can finish its own target once across overlapping same-key requests', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  f.engine.nextStatus = 'PARTIAL';
  const source = await run(f, p, { patch: { deliveryTarget: 100 } }), input = await estimateMore(f, source, 100);
  assert.equal(source.status, 'PARTIAL');
  let concurrent;
  f.engine.onExecute = async () => {
    f.engine.onExecute = undefined;
    concurrent = await more(f, source, input);
  };
  const first = await more(f, source, input);
  assert.equal(first.http, 201);
  assert.equal(first.status, 'DONE');
  assert.equal(concurrent.http, 202);
  assert.equal(concurrent.taskRunId, first.taskRunId);
  assert.equal(concurrent.replayed, true);
  assert.equal((await more(f, source, input)).runId, first.runId);
  assert.equal(f.engine.sent.length, 2);
  assert.equal((await evidence(f)).allocations.length, 2);
});

test('more: a competing preview cannot change the winning action version or create a second child', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const source = await run(f, p, { patch: { deliveryTarget: 100 } }), input = await estimateMore(f, source);
  let winner;
  f.engine.onPreview = async () => {
    f.engine.onPreview = undefined;
    f.engine.sources.get(source.runId).stats.estimatedCostCents++;
    const changed = await estimateMore(f, source);
    assert.notEqual(changed.resultVersion, input.resultVersion);
    winner = await more(f, source, { ...changed, actionId: input.actionId });
  };
  await assert.rejects(more(f, source, input), e => e.getStatus?.() === 409);
  assert.equal(winner.http, 201);
  assert.equal(f.engine.sent.length, 2);
  assert.equal((await runs(f)).length, 2);
});

test('period: a colleague claiming the same engine run defeats an otherwise matching receipt', async () => {
  const f = await workspace(), p = plan(), peer = plan();
  await confirm(f, p);
  const mine = await run(f, p);
  await confirm(f, peer, { who: f.peer });
  const other = await run(f, peer, { who: f.peer });
  const op = await change(f, 'pause');
  assert.deepEqual(await inspectPeriod(op), page([item(mine.taskRunId, 'same')]));
  await app.withWorkspace(f.ws, tx => tx.auditLog.create({ data: {
    workspaceId: f.ws, realm: 'service', actorId: 'saas-discovery-reconciler', action: 'discovery.dispatch.accepted_response',
    target: other.taskRunId, detail: { runId: mine.runId, status: 'DONE' },
  } }));
  assert.deepEqual(await inspectPeriod(op), page([item(mine.taskRunId, 'unverified', 'conflict')]));
});

test('period: a single allocation with contradictory service receipts cannot prove admission or period', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const { taskRunId, runId } = await run(f, p);
  const op = await change(f, 'pause');
  const key = { workspaceId: f.ws, realm: 'service', actorId: 'saas-discovery-reconciler',
    action: 'discovery.dispatch.accepted_response', target: taskRunId };
  const receipts = await app.withWorkspace(f.ws, tx => tx.auditLog.findMany({ where: key, select: { detail: true } }));
  assert.deepEqual(receipts, [{ detail: { runId, status: 'DONE' } }]);
  const repeat = value => app.withWorkspace(f.ws, tx => tx.auditLog.create({ data: {
    ...key, detail: { runId: value, status: 'DONE' },
  } }));
  await repeat(runId);
  assert.deepEqual(await inspectPeriod(op), page([item(taskRunId, 'same')]));
  await repeat(id());
  assert.deepEqual(await inspectPeriod(op), page([item(taskRunId, 'unverified', 'conflict')]));
});

test('period: extra evidence policies invalidate the whole page until original visibility is restored', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const { taskRunId } = await run(f, p);
  const op = await change(f, 'pause');
  const expected = page([item(taskRunId, 'same')]);
  assert.deepEqual(await inspectPeriod(op), expected);
  for (const table of ['employee_discovery_confirmation', 'employee_discovery_run']) {
    await query('CREATE POLICY hide_period_evidence ON ' + table + ' AS RESTRICTIVE FOR SELECT TO gain_saas_app USING (false)');
    try { assert.deepEqual(await inspectPeriod(op), unknownPeriod); }
    finally { await query('DROP POLICY hide_period_evidence ON ' + table); }
    assert.deepEqual(await inspectPeriod(op), expected);
  }
});

// A 202 is committed before the sender asks for the original outcome. Keep
// both the real POST handler and its receipt transaction in these fixtures.
const acceptedAudit = (f, target) => ({ workspaceId: f.ws, realm: 'service', actorId: 'saas-discovery-reconciler',
  action: 'discovery.dispatch.accepted_response', target });
const legacyPending = taskRunId => ({ ...page([{ taskRunId, admission: 'pending', reason: 'outcomeUnverified' }]), excluded: 0 });
async function unboundReceipt(f, row) {
  assert.equal(row.engineRunId, null);
  assert.equal(row.candidateRunId, null);
  const receipts = await app.withWorkspace(f.ws, tx => tx.auditLog.findMany({ where: acceptedAudit(f, row.id) }));
  assert.equal(receipts.length, 1);
  const [receipt] = receipts;
  assert.deepEqual(receipt.detail, { runId: receipt.detail.runId, status: 'DONE' });
  assert.ok(receipt.detail.runId);
  return receipt;
}

async function missedLookup(t, status = 503) {
  const f = await workspace(), p = plan(), attemptId = id(), reads = [];
  await confirm(f, p);
  const lookup = f.engine.executionOutcome.bind(f.engine);
  t.mock.method(f.engine, 'executionOutcome', async (...args) => {
    reads.push(args);
    if (reads.length > 1) return lookup(...args);
    return { status, headers: new Headers({ 'cache-control': 'no-store' }),
      body: { error: { code: status === 404 ? 'NOT_FOUND' : 'UNAVAILABLE' } } };
  });
  const { taskRunId } = await run(f, p, { attemptId, status: 202 });
  const [row] = await runs(f);
  assert.equal(row.id, taskRunId);
  assert.equal(row.dispatchState, 'VERIFYING');
  assert.equal(row.dispatchError, 'LOOKUP_UNAVAILABLE');
  const receipt = await unboundReceipt(f, row);
  const original = [f.ws, p.planId, attemptId, row.engineRequestSha256];
  assert.deepEqual(reads, [original]);
  return { f, p, attemptId, taskRunId, row, receipt, reads, original };
}

for (const status of [404, 503]) {
  test('period: saved 202 and first lookup ' + status + ' keep the original pending across two pauses', async t => {
    const { observeAdmission, applyAdmissionObservation } = api('./dist/bff/discovery-dispatch-worker.js');
    const { f, p, attemptId, taskRunId, row, receipt, reads, original } = await missedLookup(t, status);
    const first = await restore(f);
    assert.equal((await run(f, p, { attemptId, status: 202 })).taskRunId, taskRunId);
    const second = await change(f, 'pause');
    const check = async admission => {
      assert.deepEqual(await inspectPeriod(first), page([item(taskRunId, 'same', admission)]));
      assert.deepEqual(await inspectPeriod(second), page([item(taskRunId, 'other', admission)]));
    };
    await check('pending');
    assert.deepEqual(await identifyEmployeeRuns(app, hashes, first), legacyPending(taskRunId));
    assert.deepEqual(reads, [original]);
    let current = row;
    if (status === 503) {
      const at = new Date();
      current = await app.withWorkspace(f.ws, async tx => {
        await tx.dispatchReview.create({ data: { workspaceId: f.ws, taskRunId, reason: 'ABANDONED', abandonedAt: at, closedAt: at } });
        return tx.taskRun.update({ where: { workspaceId: f.ws, id: taskRunId }, data: {
          dispatchState: 'ABANDONED_UNVERIFIED', status: 'CANCELLED', finishedAt: at, dispatchVersion: { increment: 1 },
        } });
      });
      await check('pending');
    }
    const observation = await observeAdmission(f.engine, current);
    assert.equal(observation.receipt?.runId, receipt.detail.runId);
    const settled = await applyAdmissionObservation(app, current, observation);
    assert.equal(settled.engineRunId, receipt.detail.runId);
    await check(status === 404 ? 'accepted' : 'lateAccepted');
    assert.deepEqual(reads, [original, original]);
    assert.equal(f.engine.sent.length, 1);
    assert.equal((await runs(f)).length, 1);
  });
}

test('period: a pause inside the first GET sees the committed 202 before binding', async t => {
  const f = await workspace(), p = plan(), attemptId = id();
  await confirm(f, p);
  const lookup = f.engine.executionOutcome.bind(f.engine);
  let op, row, receipt, early;
  const get = t.mock.method(f.engine, 'executionOutcome', async (...args) => {
    [row] = await runs(f);
    receipt = await unboundReceipt(f, row);
    op = await change(f, 'pause');
    early = await inspectPeriod(op);
    return lookup(...args);
  });
  const { taskRunId, runId } = await run(f, p, { attemptId });
  assert.equal(row.dispatchState, 'DISPATCHING');
  assert.equal(row.id, taskRunId);
  assert.equal(receipt.detail.runId, runId);
  assert.deepEqual(early, page([item(taskRunId, 'same', 'pending')]));
  assert.deepEqual(await inspectPeriod(op), page([item(taskRunId, 'same')]));
  assert.deepEqual(get.mock.calls.map(call => call.arguments), [[f.ws, p.planId, attemptId, row.engineRequestSha256]]);
  assert.equal(f.engine.sent.length, 1);
});

test('period: validate a lone unbound receipt independently of duplicate and contradictory variants', async t => {
  const { f, taskRunId, receipt } = await missedLookup(t);
  const op = await change(f, 'pause'), { runId } = receipt.detail;
  const pending = page([item(taskRunId, 'same', 'pending')]), conflict = page([item(taskRunId, 'unverified', 'conflict')]);
  // Mutate the sole synthetic audit so duplicate detection cannot mask invalid fields.
  const replace = detail => scoped(f.ws, () => query('UPDATE audit_log SET detail=$2 WHERE id=$1', [receipt.id, detail]));
  for (const detail of [{}, { runId: null, status: 'DONE' }, { runId: 'bad', status: 'DONE' },
    { runId }, { runId, status: 'bad' }, { ...receipt.detail, redacted: true }]) {
    await replace(detail);
    assert.deepEqual(await inspectPeriod(op), conflict, JSON.stringify(detail));
  }
  await replace(receipt.detail);
  const add = detail => app.withWorkspace(f.ws, tx => tx.auditLog.create({ data: { ...acceptedAudit(f, taskRunId), detail } }));
  await add(receipt.detail);
  assert.deepEqual(await inspectPeriod(op), pending);
  await add({ runId, status: 'RUNNING' });
  assert.deepEqual(await inspectPeriod(op), conflict);
  assert.deepEqual(await identifyEmployeeRuns(app, hashes, op), legacyPending(taskRunId));
});

test('period: candidate, rejection, first unsent and late acceptance must agree with the unbound 202', async t => {
  const { f, taskRunId, receipt, row } = await missedLookup(t);
  const op = await change(f, 'pause'), { runId } = receipt.detail;
  const pending = page([item(taskRunId, 'same', 'pending')]), conflict = page([item(taskRunId, 'unverified', 'conflict')]);
  const update = data => app.withWorkspace(f.ws, tx => tx.taskRun.update({ where: { workspaceId: f.ws, id: taskRunId }, data }));
  await update({ candidateRunId: runId });
  assert.deepEqual(await inspectPeriod(op), pending);
  await update({ candidateRunId: id() });
  assert.deepEqual(await inspectPeriod(op), conflict);
  await update({ candidateRunId: null, dispatchState: 'REVIEW', dispatchError: 'AUTH_REJECTED',
    leaseUntil: null, nextCheckAt: null, dispatchVersion: { increment: 1 } });
  assert.deepEqual(await inspectPeriod(op), pending);
  await app.withWorkspace(f.ws, tx => tx.auditLog.create({ data: {
    workspaceId: f.ws, realm: 'tenant', actorId: row.requestedBy, action: 'discovery.dispatch.not_sent', target: taskRunId,
    detail: { resumed: false, reason: 'FORBIDDEN', dispatchVersion: row.dispatchVersion },
  } }));
  assert.deepEqual(await inspectPeriod(op), conflict);
  await update({ dispatchState: 'VERIFYING', dispatchError: 'LOOKUP_UNAVAILABLE',
    leaseUntil: null, nextCheckAt: new Date(), dispatchVersion: { increment: 1 } });
  assert.deepEqual(await inspectPeriod(op), pending);
  await app.withWorkspace(f.ws, tx => tx.auditLog.create({ data: {
    ...acceptedAudit(f, taskRunId), action: 'discovery.dispatch.late_accepted', detail: { runId, source: 'GET' },
  } }));
  assert.deepEqual(await inspectPeriod(op), conflict);

  // A settled rejection is immutable. Isolate it from the competing late audit.
  const refused = await missedLookup(t), code = 'CONFIRMATION_STALE';
  const pause = await change(refused.f, 'pause');
  assert.deepEqual(await inspectPeriod(pause), page([item(refused.taskRunId, 'same', 'pending')]));
  await app.withWorkspace(refused.f.ws, tx => tx.taskRun.update({
    where: { workspaceId: refused.f.ws, id: refused.taskRunId },
    data: { dispatchState: 'REJECTED', status: 'FAILED', finishedAt: new Date(), dispatchError: code,
      dispatchRejectionDetails: { category: code, missingMarkets: [], missingSources: [] },
      leaseUntil: null, nextCheckAt: null, dispatchVersion: { increment: 1 }, checkCount: { increment: 1 } },
  }));
  assert.deepEqual(await inspectPeriod(pause), page([item(refused.taskRunId, 'unverified', 'conflict')]));
});

for (const claim of ['engineRunId', 'candidateRunId', 'service audit', 'standalone 202']) {
  test('period: an unbound 202 conflicts with another ' + claim + ' only in its own workspace', async t => {
    const { f, taskRunId, receipt } = await missedLookup(t);
    const op = await change(f, 'pause'), { runId } = receipt.detail;
    const claimRun = (owner, field) => app.withWorkspace(owner.ws, async tx => {
      const workspaceId = owner.ws, userId = owner.peer.claims.userId;
      if (field === 'standalone 202') {
        const planId = id(), key = id();
        await tx.idempotencyRecord.create({ data: {
          workspaceId, scope: 'discovery.generic:' + planId, key, requestHash: hashes.requestHash({ workspaceId, planId, userId, key }),
          responseStatus: 202, responseBody: { requestedBy: userId, data: { runId, status: 'DONE' } },
          expiresAt: new Date('9999-12-31T00:00:00Z'),
        } });
        return;
      }
      const other = await tx.taskRun.create({ data: {
        workspaceId, taskId: owner.task, attempt: 2, requestedBy: field === 'engineRunId' ? owner.person.userId : userId,
        ...(field === 'service audit' ? {} : { [field]: runId }),
      } });
      if (field === 'service audit') await tx.auditLog.create({ data: { ...acceptedAudit(owner, other.id), detail: receipt.detail } });
      return other.id;
    });
    // Bound engine IDs are globally unique. Use a foreign candidate for that control.
    await claimRun(await workspace(), claim === 'engineRunId' ? 'candidateRunId' : claim);
    assert.deepEqual(await inspectPeriod(op), page([item(taskRunId, 'same', 'pending')]));
    const other = await claimRun(f, claim);
    // A colleague is never returned. For the same employee, page the rival out in either UUID order.
    const own = claim === 'engineRunId', next = own && taskRunId < other ? taskRunId : null;
    const scope = own ? { ...op, limit: 1, ...(!next && { after: other }) } : op;
    const coverage = own ? 'partial' : 'snapshot';
    assert.deepEqual(await inspectPeriod(scope), page([item(taskRunId, 'unverified', 'conflict')], coverage, next));
    assert.deepEqual(await identifyEmployeeRuns(app, hashes, scope), { ...legacyPending(taskRunId), coverage, next });
    assert.equal(f.engine.sent.length, 1);
  });
}

// A pause identifies the affected person. Only the two original, matching
// evidence rows can identify the protected investigation within that period.
const { protectEmployeeDiscovery } = api('./dist/tenant/employee-discovery-protection.js');
const protection = state => ({ state, inFlight: 'UNVERIFIED' });
const registered = protection('REGISTERED'), absent = protection('NOT_REGISTERED'), unverified = protection('UNVERIFIED');

function protectionProbe(reply = () => response(registered)) {
  const calls = [];
  const engine = {
    async employeeDiscoveryProtection(workspaceId, claim) {
      calls.push({ workspaceId, claim: structuredClone(claim) });
      return reply(claim.action);
    },
  };
  const invoke = (op, taskRunId, action = 'register', db = app) =>
    protectEmployeeDiscovery(db, hashes, engine, { ...op, taskRunId, action });
  const denied = async (op, taskRunId, action) => {
    const before = calls.length;
    assert.deepEqual(await invoke(op, taskRunId, action), unverified);
    assert.equal(calls.length, before);
  };
  return { calls, invoke, denied };
}

async function protectionTimes(f, op, runId) {
  // Compare in PostgreSQL to preserve the precision of the authority boundary.
  const rows = await scoped(f.ws, () => query(`
    SELECT op.pause_ordinal AS ordinal, c.pause_count AS confirmed, r.pause_count AS allocated,
      c.recorded_at > op.discovery_authority_after AS confirmation_valid,
      r.recorded_at > op.discovery_authority_after AS allocation_valid,
      c.recorded_at <= r.recorded_at AND r.recorded_at <= op.created_at AS ordered
    FROM employee_operation op
    JOIN employee_discovery_run r USING (workspace_id,membership_id)
    JOIN employee_discovery_confirmation c USING (workspace_id,reference)
    WHERE op.workspace_id=$1 AND op.request_id=$2 AND r.task_run_id=$3`,
  [f.ws, op.requestId, runId]));
  assert.equal(rows.length, 1);
  return rows[0];
}

test('protection: one committed pause binds its exact run, even on replay after a later suspension', async () => {
  const f = await workspace(), p = plan(), attemptId = id();
  await confirm(f, p);
  const old = await run(f, p, { attemptId });
  const first = await change(f, 'pause'), original = (await evidence(f)).allocations[0];
  assert.deepEqual(await protectionTimes(f, first, old.taskRunId), {
    ordinal: 1, confirmed: 0, allocated: 0, confirmation_valid: true, allocation_valid: true, ordered: true,
  });
  const { calls, invoke, denied } = protectionProbe();
  const claim = {
    v: 1, action: 'register', pauseRequestId: first.requestId, pauseOrdinal: 1,
    membershipId: f.person.membershipId, requestedBy: f.person.userId,
    confirmationAttemptId: p.proof.confirmationAttemptId, employeeEvidenceRef: original.reference,
    confirmationId: p.confirmationId, planId: p.planId, icpId: f.icpId, taskId: f.task,
    taskRunId: old.taskRunId, attemptId, requestSha256: original.engineRequestSha256, runId: old.runId,
  };
  assert.deepEqual(await invoke(first, old.taskRunId), registered);
  assert.deepEqual(calls, [{ workspaceId: f.ws, claim }]);
  const resume = await change(f, 'resume');
  f.self = await f.login();
  const q = plan(p.planId);
  q.proof.action = 'reconfirm';
  q.proof.expectedVersion = 2;
  await confirm(f, q);
  const fresh = await run(f, q);
  const second = await change(f, 'pause');
  const before = await runs(f);
  await denied(resume, old.taskRunId);
  await denied(first, fresh.taskRunId);
  await denied(second, old.taskRunId, 'status');
  assert.deepEqual(await invoke(first, old.taskRunId), registered);
  assert.deepEqual(calls[1], calls[0]);
  assert.deepEqual(await invoke(second, fresh.taskRunId, 'status'), registered);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].claim.pauseOrdinal, 2);
  assert.equal(calls[2].claim.runId, fresh.runId);
  assert.equal(calls[2].claim.confirmationId, q.confirmationId);
  assert.deepEqual(await runs(f), before);
  assert.equal(f.engine.sent.length, 2);
});

test('protection: no caller-supplied identity, cross-workspace, peer, or ambiguous receipt can select the run', async () => {
  const f = await workspace(), other = await workspace(), p = plan(), peer = plan();
  await confirm(f, p);
  const mine = await run(f, p);
  await confirm(f, peer, { who: f.peer });
  const theirs = await run(f, peer, { who: f.peer });
  const op = await change(f, 'pause'), foreign = await change(other, 'pause');
  const { calls, denied, invoke } = protectionProbe();
  await denied(foreign, mine.taskRunId);
  await denied({ ...op, workspaceId: other.ws }, mine.taskRunId, 'status');
  await denied(op, theirs.taskRunId);
  await denied(op, 'invalid');
  await denied(op, mine.taskRunId, 'cancel');
  for (const patch of [{ requestId: id() }, { pauseOrdinal: 1 }, { runId: mine.runId }, { requestedBy: f.person.userId },
    { membershipId: f.person.membershipId }, { claim: {} }]) await denied({ ...op, ...patch }, mine.taskRunId);
  assert.deepEqual(await invoke(op, mine.taskRunId), registered);
  assert.equal(calls.length, 1);
  await app.withWorkspace(f.ws, tx => tx.auditLog.create({ data: {
    ...acceptedAudit(f, theirs.taskRunId), detail: { runId: mine.runId, status: 'DONE' },
  } }));
  assert.deepEqual(await inspectPeriod(op), page([item(mine.taskRunId, 'unverified', 'conflict')]));
  await denied(op, mine.taskRunId);
  await denied(op, mine.taskRunId, 'status');
});

for (const [kind, sql, target, states] of [
  ['account', 'UPDATE users SET status=$2 WHERE id=$1 RETURNING id', f => f.person.userId, ['disabled', 'active']],
  ['workspace', 'UPDATE workspace SET status=$2 WHERE id=$1 RETURNING id', f => f.ws, ['DISABLED', 'ACTIVE']],
  ['role', 'UPDATE membership SET role=$2 WHERE id=$1 RETURNING id', f => f.person.membershipId, ['admin', 'member']],
]) {
  test('protection: a restored ' + kind + ' had broken continuity before the first numbered pause', async () => {
    const f = await workspace(), p = plan();
    await confirm(f, p);
    const old = await run(f, p);
    for (const state of states) {
      const rows = await scoped(f.ws, () => query(sql, [target(f), state]));
      assert.equal(rows.length, 1);
    }
    f.self = await f.login();
    f.leader = await f.login(f.leader.claims);
    const q = plan();
    await confirm(f, q);
    const fresh = await run(f, q);
    const pause = await change(f, 'pause');
    assert.deepEqual(await inspectPeriod(pause), page([item(old.taskRunId, 'same'), item(fresh.taskRunId, 'same')]));
    for (const [row, valid] of [[old, false], [fresh, true]]) {
      assert.deepEqual(await protectionTimes(f, pause, row.taskRunId), {
        ordinal: 1, confirmed: 0, allocated: 0, confirmation_valid: valid, allocation_valid: valid, ordered: true,
      });
    }
    const { denied, invoke, calls } = protectionProbe();
    await denied(pause, old.taskRunId);
    await denied(pause, old.taskRunId, 'status');
    assert.deepEqual(await invoke(pause, fresh.taskRunId), registered);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].claim.runId, fresh.runId);
  });
}

test('protection: missing employee evidence or an unnumbered decision cannot be upgraded by a later pause', async () => {
  const f = await workspace(), p = plan();
  f.config.DISCOVERY_STRICT_WORKSPACES = [];
  f.config.ENGINE_RETRY_ATTEMPT_ID_ENABLED = true;
  const legacy = await run(f, p);
  assert.deepEqual(await evidence(f), { confirmations: [], allocations: [] });
  f.config.DISCOVERY_STRICT_WORKSPACES = [f.ws];
  await confirm(f, p);
  const current = await run(f, p);
  f.config.DISCOVERY_CONFIRMATION_ENABLED = false;
  const first = await restore(f);
  f.config.DISCOVERY_CONFIRMATION_ENABLED = true;
  const next = plan();
  await confirm(f, next);
  const fresh = await run(f, next);
  const pause = await change(f, 'pause');
  const { denied, invoke, calls } = protectionProbe();
  await denied(first, current.taskRunId);
  await denied(pause, current.taskRunId);
  await denied(pause, legacy.taskRunId);
  assert.deepEqual(await invoke(pause, fresh.taskRunId), registered);
  assert.equal(calls[0].claim.pauseOrdinal, 2);
});

test('protection: neither a local refusal nor a verified engine rejection has a run to protect', async t => {
  const f = await workspace(), blocked = plan(), refused = plan();
  f.config.ENGINE_MANUFACTURER_NETWORK_ENABLED = false;
  await confirm(f, blocked);
  await run(f, blocked, { status: 400, patch: { manufacturerNetworkRevision: 'manufacturer-network/v1' } });
  await confirm(f, refused);
  const code = 'CONFIRMATION_STALE';
  let rejection;
  const send = t.mock.method(f.engine, 'executeManagedDiscovery', async (actor, frozen) => {
    rejection = { outcomeVersion: 1, outcome: 'REJECTED', executionContractVersion: 4, planId: frozen.planId,
      confirmationId: frozen.body.confirmationId, attemptId: frozen.body.attemptId, taskRef: frozen.body.taskRef,
      requestSha256: engineDigest(actor.workspaceId, actor.userId, frozen.planId, frozen.body),
      code, decidedAt: new Date().toISOString(), details: { category: code, missingMarkets: [], missingSources: [] } };
    return { status: 409 };
  });
  t.mock.method(f.engine, 'executionOutcome', async () => response(rejection));
  await run(f, refused, { status: 409 });
  const op = await change(f, 'pause'), [local, remote] = await runs(f);
  assert.deepEqual(await inspectPeriod(op), page([item(local.id, 'unverified', 'notSent'), item(remote.id, 'same', 'rejected')]));
  const { denied } = protectionProbe();
  for (const row of [local, remote]) {
    await denied(op, row.id);
    await denied(op, row.id, 'status');
  }
  assert.equal(send.mock.callCount(), 1);
  assert.equal(f.engine.sent.length, 0);
});

test('protection: an unbound 202 stays unresolved until the original late admission is verified', async t => {
  const { observeAdmission, applyAdmissionObservation } = api('./dist/bff/discovery-dispatch-worker.js');
  const { f, taskRunId, receipt, reads, original } = await missedLookup(t);
  const pause = await restore(f);
  const { calls, denied, invoke } = protectionProbe();
  await denied(pause, taskRunId);
  await denied(pause, taskRunId, 'status');
  const abandoned = await app.withWorkspace(f.ws, async tx => {
    const at = new Date();
    await tx.dispatchReview.create({ data: { workspaceId: f.ws, taskRunId, reason: 'ABANDONED', abandonedAt: at, closedAt: at } });
    return tx.taskRun.update({ where: { workspaceId: f.ws, id: taskRunId }, data: {
      dispatchState: 'ABANDONED_UNVERIFIED', status: 'CANCELLED', finishedAt: at, dispatchVersion: { increment: 1 },
    } });
  });
  await denied(pause, taskRunId);
  const observation = await observeAdmission(f.engine, abandoned);
  assert.equal(observation.receipt?.runId, receipt.detail.runId);
  const settled = await applyAdmissionObservation(app, abandoned, observation);
  assert.equal(settled.dispatchState, 'LATE_ACCEPTED');
  assert.deepEqual(await invoke(pause, taskRunId), registered);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].claim.runId, receipt.detail.runId);
  assert.deepEqual(reads, [original, original]);
  assert.equal(f.engine.sent.length, 1);
});

test('protection: a missing acknowledgement is reconciled by status, never another investigation', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const { taskRunId } = await run(f, p), op = await change(f, 'pause');
  let saved = false;
  const { calls, invoke } = protectionProbe(action => {
    if (action === 'status') return response(saved ? registered : absent);
    saved = true;
    throw new Error('synthetic lost acknowledgement');
  });
  assert.deepEqual(await invoke(op, taskRunId, 'status'), absent);
  assert.deepEqual(await invoke(op, taskRunId), unverified);
  assert.deepEqual(await invoke(op, taskRunId, 'status'), registered);
  assert.deepEqual(calls.map(c => c.claim.action), ['status', 'register', 'status']);
  assert.deepEqual(calls[0], calls[2]);
  assert.deepEqual({ ...calls[0].claim, action: 'register' }, calls[1].claim);
  assert.equal(f.engine.sent.length, 1);
});

test('protection: uncertain or inconsistent results never certify registration or completion', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const { taskRunId } = await run(f, p), op = await change(f, 'pause');
  for (const bad of [
    response(absent), response(registered, 202), response(registered, 404), response(registered, 409),
    response(registered, 503), { ...response(registered), headers: new Headers() },
    response({ ...registered, inFlight: 'STOPPED' }), response({ ...registered, runId: id() }),
    { ...response(registered), body: { data: registered, error: { code: 'CONFLICT' } } },
  ]) {
    const { calls, invoke } = protectionProbe(() => bad);
    assert.deepEqual(await invoke(op, taskRunId), unverified);
    assert.equal(calls.length, 1);
  }
  assert.equal(f.engine.sent.length, 1);
});

test('protection: the external call follows a top-level read-only snapshot and rejects a nested transaction', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const { taskRunId } = await run(f, p), op = await change(f, 'pause');
  const trace = [];
  const observer = {
    withWorkspace: async (workspaceId, work, options) => {
      const result = await app.withWorkspace(workspaceId, async tx => {
        const value = await work(tx);
        const [facts] = await tx.$queryRaw`SELECT current_setting('transaction_read_only') AS ro,
          current_setting('transaction_isolation') AS isolation, current_user AS principal,
          pg_current_xact_id_if_assigned() IS NULL AS unassigned`;
        trace.push({ ...facts, workspaceId, top: options.requireTopLevel });
        return value;
      }, options);
      trace.push('committed');
      return result;
    },
  };
  const { calls, invoke } = protectionProbe(() => {
    trace.push('sent');
    return response(registered);
  });
  assert.deepEqual(await invoke(op, taskRunId, 'register', observer), registered);
  assert.deepEqual(trace, [{ ro: 'on', isolation: 'repeatable read', principal: 'gain_saas_app',
    unassigned: true, workspaceId: f.ws, top: true }, 'committed', 'sent']);
  assert.deepEqual(await app.withWorkspace(f.ws, () => invoke(op, taskRunId)), unverified);
  assert.equal(calls.length, 1);
});

// Simulate an older schema on this suite's socket-only database. The new
// application must still complete the numbered suspension and revoke sessions.
test('protection: missing continuity column preserves emergency suspension and never backfills a grant', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const { taskRunId } = await run(f, p), { denied } = protectionProbe();
  let op;
  await query('ALTER TABLE employee_operation RENAME COLUMN discovery_authority_after TO unavailable_authority_after');
  try {
    op = await change(f, 'pause');
    await assert.rejects(request(f, f.self, '/api/auth/session'), e => e.getStatus() === 401);
    assert.equal((await readEmployeePauseBoundary(app, hashes, op)).pauseOrdinal, 1);
    await denied(op, taskRunId);
  } finally {
    await query('ALTER TABLE employee_operation RENAME COLUMN unavailable_authority_after TO discovery_authority_after');
  }
  assert.deepEqual(await inspectPeriod(op), page([item(taskRunId, 'same')]));
  assert.deepEqual(await protectionTimes(f, op, taskRunId), {
    ordinal: 1, confirmed: 0, allocated: 0, confirmation_valid: null, allocation_valid: null, ordered: true,
  });
  await denied(op, taskRunId);
  assert.equal(f.engine.sent.length, 1);
});

// Automatic protection consumes committed allocations. Only the existing
// dispatch worker may resolve an outstanding admission through /outcome.
const { EmployeeDiscoveryReconciliation } = api('./dist/tenant/employee-discovery-reconciliation.js');
const { DiscoveryDispatchWorker } = api('./dist/bff/discovery-dispatch-worker.js');
const enabledProtection = f => ({ EMPLOYEE_DISCOVERY_PROTECTION_ENABLED: true,
  EMPLOYEE_DISCOVERY_PROTECTION_WORKSPACES: [f.ws], DISCOVERY_STRICT_WORKSPACES: [f.ws] });
const intent = 'discovery.protection.requested', saved = 'discovery.protection.registered';
async function protectionRecords(f, target) {
  const rows = await app.withWorkspace(f.ws, tx => tx.auditLog.findMany({
    where: { workspaceId: f.ws, realm: 'service', actorId: 'saas-discovery-protector', target },
    select: { action: true }, orderBy: { action: 'asc' },
  }), { requireTopLevel: true });
  return rows.map(row => row.action);
}

function automatic(f, reply = action => response(action === 'status' ? absent : registered)) {
  const calls = [];
  const engine = { ...f.engine, async employeeDiscoveryProtection(workspaceId, claim) {
    calls.push({ workspaceId, claim: structuredClone(claim) });
    return reply(claim.action);
  } };
  const worker = (config = enabledProtection(f)) => new EmployeeDiscoveryReconciliation(app, hashes, engine, config);
  return { calls, worker };
}

// Verify each original binding independently of the order of the page.
async function checkClaims(f, calls, pause, { taskRunId, runId }, actions) {
  const { allocations, confirmations } = await evidence(f);
  const row = allocations.find(r => r.taskRunId === taskRunId);
  const confirmation = confirmations.find(c => c.reference === row.reference);
  assert.deepEqual(calls.filter(c => c.claim.taskRunId === taskRunId), actions.map(action => ({
    workspaceId: f.ws, claim: {
      v: 1, action, pauseRequestId: pause.requestId, pauseOrdinal: row.pauseCount + 1,
      membershipId: f.person.membershipId, requestedBy: f.person.userId,
      confirmationAttemptId: confirmation.confirmationAttemptId, employeeEvidenceRef: row.reference,
      confirmationId: row.confirmationId, planId: row.planId, icpId: f.icpId, taskId: f.task,
      taskRunId, attemptId: row.attemptKey, requestSha256: row.engineRequestSha256, runId,
    },
  })));
}

// Other tests in this file have their own outstanding runs and engine doubles.
const dispatchOnly = (f, engine = f.engine) => new DiscoveryDispatchWorker({
  $queryRaw: async () => [{ id: f.ws }], withWorkspace: app.withWorkspace.bind(app),
}, engine).drain();
const setLookup = (f, taskRunId, nextCheckAt) => app.withWorkspace(f.ws, tx => tx.taskRun.update({
  where: { workspaceId: f.ws, id: taskRunId }, data: { nextCheckAt },
}));

test('automatic: disabled, absent, empty or disjoint lists make no database or engine calls', async () => {
  const enabled = enabledProtection({ ws: id() }), accesses = [];
  const unused = new Proxy({}, { get(_, key) { accesses.push(key); throw new Error('unexpected access'); } });
  for (const config of [{}, { ...enabled, EMPLOYEE_DISCOVERY_PROTECTION_ENABLED: false },
    { ...enabled, EMPLOYEE_DISCOVERY_PROTECTION_ENABLED: undefined },
    { ...enabled, EMPLOYEE_DISCOVERY_PROTECTION_WORKSPACES: undefined },
    { ...enabled, EMPLOYEE_DISCOVERY_PROTECTION_WORKSPACES: [] },
    { ...enabled, DISCOVERY_STRICT_WORKSPACES: undefined }, { ...enabled, DISCOVERY_STRICT_WORKSPACES: [] },
    { ...enabled, DISCOVERY_STRICT_WORKSPACES: [id()] }]) {
    await new EmployeeDiscoveryReconciliation(unused, hashes, unused, config).drain();
    assert.deepEqual(accesses, []);
  }
});

test('automatic: a pending allocation cannot block a settled one or bypass the due outcome lookup', async t => {
  const { f, taskRunId, receipt, reads, original } = await missedLookup(t);
  const p = plan();
  await confirm(f, p);
  const accepted = await run(f, p), pause = await change(f, 'pause');
  const { worker, calls } = automatic(f), protectionWorker = worker();
  await setLookup(f, taskRunId, new Date(Date.now() + 60_000));
  const before = await runs(f), lookups = [...reads];
  assert.equal(before.find(r => r.id === accepted.taskRunId).nextCheckAt, null);
  await dispatchOnly(f);
  await protectionWorker.drain();
  assert.deepEqual(await runs(f), before);
  assert.deepEqual(reads, lookups);
  assert.equal(calls.length, 2);
  await checkClaims(f, calls, pause, accepted, ['status', 'register']);
  assert.deepEqual(await protectionRecords(f, accepted.taskRunId), [saved, intent]);
  assert.deepEqual(await protectionRecords(f, taskRunId), []);

  await setLookup(f, taskRunId, new Date());
  await dispatchOnly(f);
  assert.deepEqual(reads, [...lookups, original]);
  const bound = await runs(f), settled = bound.find(r => r.id === taskRunId);
  assert.equal(settled.dispatchState, 'CONFIRMED');
  assert.equal(settled.engineRunId, receipt.detail.runId);
  const followup = calls.length;
  await protectionWorker.drain();
  await checkClaims(f, calls, pause, { taskRunId, runId: receipt.detail.runId }, ['status', 'register']);
  assert.deepEqual(calls.slice(followup).filter(c => c.claim.action === 'register').map(c => c.claim.taskRunId), [taskRunId]);
  assert.deepEqual(await protectionRecords(f, taskRunId), [saved, intent]);
  assert.deepEqual(await runs(f), bound);
  assert.deepEqual(reads, [...lookups, original]);
  assert.equal(f.engine.sent.length, 2);
});

for (const conflict of [false, true]) {
  test('automatic: abandoned allocation requires its own late receipt, conflicting run=' + conflict, async t => {
    const { f, taskRunId, receipt, reads, original } = await missedLookup(t);
    const pause = await restore(f), { calls, worker } = automatic(f);
    await app.withWorkspace(f.ws, async tx => {
      const at = new Date();
      await tx.dispatchReview.create({ data: { workspaceId: f.ws, taskRunId, reason: 'ABANDONED', abandonedAt: at, closedAt: at } });
      await tx.taskRun.update({ where: { workspaceId: f.ws, id: taskRunId }, data: {
        dispatchState: 'ABANDONED_UNVERIFIED', status: 'CANCELLED', finishedAt: at,
        nextCheckAt: at, dispatchVersion: { increment: 1 },
      } });
    });
    await worker().drain();
    assert.deepEqual(calls, []);
    assert.deepEqual(reads, [original]);
    assert.deepEqual(await protectionRecords(f), []);
    await dispatchOnly(f, { ...f.engine, async executionOutcome(...args) {
      const result = await f.engine.executionOutcome(...args);
      if (conflict) result.body.data.runId = id();
      return result;
    } });
    const [row] = await runs(f);
    assert.equal(row.status, 'CANCELLED');
    assert.equal(row.dispatchState, conflict ? 'ABANDONED_UNVERIFIED' : 'LATE_ACCEPTED');
    assert.equal(row.dispatchError, conflict ? 'BINDING_CONFLICT' : null);
    assert.equal(row.engineRunId, conflict ? null : receipt.detail.runId);
    await worker().drain();
    assert.equal(calls.length, conflict ? 0 : 2);
    if (!conflict) await checkClaims(f, calls, pause, { taskRunId, runId: receipt.detail.runId }, ['status', 'register']);
    assert.deepEqual(await protectionRecords(f), conflict ? [] : [saved, intent]);
    assert.deepEqual(await runs(f), [row]);
    assert.deepEqual(reads, [original, original]);
    assert.equal(f.engine.sent.length, 1);
  });
}

test('automatic: each pause selects its own period, never a peer, later work or an unlisted workspace', async () => {
  const f = await workspace(), p = plan(), q = plan(), peer = plan(), later = plan();
  await confirm(f, p);
  const first = await run(f, p), firstPause = await restore(f);
  await confirm(f, q);
  const second = await run(f, q), secondPause = await restore(f);
  await confirm(f, later);
  await run(f, later);
  await confirm(f, peer, { who: f.peer });
  await run(f, peer, { who: f.peer });
  const other = await workspace(), foreign = plan();
  await confirm(other, foreign);
  await run(other, foreign);
  await change(other, 'pause');
  const before = await runs(f), outside = await runs(other);
  const { worker, calls } = automatic(f, () => response(registered));
  await worker({ ...enabledProtection(f), DISCOVERY_STRICT_WORKSPACES: [other.ws, f.ws] }).drain();
  assert.equal(calls.length, 2);
  await checkClaims(f, calls, firstPause, first, ['status']);
  await checkClaims(f, calls, secondPause, second, ['status']);
  for (const row of [first, second]) assert.deepEqual(await protectionRecords(f, row.taskRunId), [saved]);
  assert.deepEqual(await protectionRecords(other), []);
  assert.deepEqual(await runs(f), before);
  assert.deepEqual(await runs(other), outside);
  assert.equal(f.engine.sent.length, 4);
  assert.equal(other.engine.sent.length, 1);
});

test('automatic: unknown status and a lost register reply survive restart without another POST', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const order = await run(f, p), pause = await restore(f), before = await runs(f);
  let status = response(absent, 503), atSend;
  const { worker, calls } = automatic(f, async action => {
    if (action === 'status') return status;
    atSend = await protectionRecords(f, order.taskRunId);
    throw new Error('synthetic lost acknowledgement');
  });
  await worker().drain();
  assert.deepEqual(calls.map(c => c.claim.action), ['status']);
  assert.deepEqual(await protectionRecords(f), []);
  status = response(absent);
  await worker().drain();
  assert.deepEqual(atSend, [intent], 'the intent must be visible before transport');
  assert.deepEqual(await protectionRecords(f), [intent]);
  // An inconclusive POST followed by NOT_REGISTERED still cannot authorize
  // another registration. A later positive status supplies the missing proof.
  await worker().drain();
  assert.deepEqual(await protectionRecords(f), [intent]);
  status = response(registered);
  await worker().drain();
  assert.equal(calls.length, 5);
  await checkClaims(f, calls, pause, order, ['status', 'status', 'register', 'status', 'status']);
  assert.deepEqual(await protectionRecords(f), [saved, intent]);
  await worker().drain();
  for (const call of calls.slice(5)) assert.deepEqual(call, calls[0]);
  assert.deepEqual(await protectionRecords(f), [saved, intent]);
  assert.deepEqual(await runs(f), before);
  assert.equal(f.engine.sent.length, 1);
});

test('automatic: two workers seeing the same absence commit only one registration', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const order = await run(f, p), pause = await change(f, 'pause');
  let release, waiting = 0, timedOut = false;
  const both = new Promise(resolve => { release = resolve; });
  const { worker, calls } = automatic(f, async action => {
    if (action === 'register') return response(registered);
    if (++waiting === 2) release();
    await both;
    return response(absent);
  });
  const timer = setTimeout(() => { timedOut = true; release(); }, 5000);
  try {
    await Promise.all([worker().drain(), worker().drain()]);
  } finally {
    clearTimeout(timer);
    release();
  }
  assert.equal(timedOut, false, 'both independent status reads must reach the engine');
  assert.equal(calls.length, 3);
  await checkClaims(f, calls, pause, order, ['status', 'status', 'register']);
  assert.deepEqual(await protectionRecords(f), [saved, intent]);
  assert.equal(f.engine.sent.length, 1);
  assert.equal((await runs(f)).length, 1);
});

test('automatic: scheduled work, a legacy admission and a definitive refusal never request protection', async t => {
  const f = await workspace(), refused = plan();
  f.config.DISCOVERY_STRICT_WORKSPACES = [];
  f.config.ENGINE_RETRY_ATTEMPT_ID_ENABLED = true;
  const legacy = await run(f, plan());
  assert.equal(legacy.dispatchState, 'CONFIRMED');
  assert.deepEqual((await evidence(f)).allocations, []);
  f.config.DISCOVERY_STRICT_WORKSPACES = [f.ws];
  await confirm(f, refused);
  let rejection;
  const send = t.mock.method(f.engine, 'executeManagedDiscovery', async (actor, frozen) => {
    const { planId, body } = frozen, code = 'CONFIRMATION_STALE';
    rejection = { outcomeVersion: 1, outcome: 'REJECTED', executionContractVersion: 4, planId,
      confirmationId: body.confirmationId, attemptId: body.attemptId, taskRef: body.taskRef,
      requestSha256: engineDigest(actor.workspaceId, actor.userId, planId, body),
      code, decidedAt: new Date().toISOString(), details: { category: code, missingMarkets: [], missingSources: [] } };
    return { status: 409 };
  });
  const read = t.mock.method(f.engine, 'executionOutcome', async () => response(rejection));
  await run(f, refused, { status: 409 });
  await app.withWorkspace(f.ws, tx => tx.taskRun.create({ data: {
    workspaceId: f.ws, taskId: f.task, requestedBy: f.person.userId, trigger: 'schedule', attempt: 3, engineRunId: id(),
  } }));
  await change(f, 'pause');
  const before = await runs(f), { worker, calls } = automatic(f);
  assert.equal(before[1].dispatchState, 'REJECTED');
  assert.equal(before[1].dispatchError, 'CONFIRMATION_STALE');
  assert.equal((await evidence(f)).allocations[0].taskRunId, before[1].id);
  await worker().drain();
  assert.deepEqual(calls, []);
  assert.deepEqual(await protectionRecords(f), []);
  assert.deepEqual(await runs(f), before);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(read.mock.callCount(), 1);
  assert.equal(f.engine.sent.length, 1);
});

test('automatic: enterprise enrollment during status prevents registration under the old personal pause', async () => {
  const f = await workspace(), p = plan();
  await confirm(f, p);
  const order = await run(f, p), pause = await change(f, 'pause'), before = await runs(f);
  let enrolled = false;
  const { worker, calls } = automatic(f, async action => {
    if (action === 'status' && !enrolled) {
      await scoped(f.ws, () => query('INSERT INTO workspace_employee_policy(workspace_id,seat_limit) VALUES ($1,6)', [f.ws]));
      enrolled = true;
    }
    return response(action === 'status' ? absent : registered);
  });
  await worker().drain();
  assert.equal(enrolled, true);
  await worker().drain();
  assert.equal(calls.length, 1);
  await checkClaims(f, calls, pause, order, ['status']);
  assert.ok(!(await protectionRecords(f)).includes(saved));
  assert.deepEqual(await runs(f), before);
  assert.equal(f.engine.sent.length, 1);
});

// A10. Lose the POST response, then use the original worker to verify the same
// attempt. Only the engine boundary is simulated, including the pull and ACK.
const { EventConsumerService } = api('./dist/service/event-consumer.service.js');
const { NotificationsController } = api('./dist/tenant/notifications.controller.js');
const { DispatchReviewController } = api('./dist/ops/dispatch-review.controller.js');
const { OpsGuard } = api('./dist/ops/ops.guard.js');
const { OpsSessionService, OPS_SESSION_COOKIE } = api('./dist/ops/ops-session.service.js');

async function completionAttempt(t, firstLookup = 503) {
  const f = await workspace(), p = plan(), attemptId = id(), reads = [], signals = [];
  await confirm(f, p);
  f.engine.nextStatus = 'RUNNING';
  const execute = f.engine.executeManagedDiscovery.bind(f.engine), lookup = f.engine.executionOutcome.bind(f.engine);
  let admitted, answer;
  t.mock.method(f.engine, 'executeManagedDiscovery', async (...args) => {
    await execute(...args);
    return { status: 503 };
  });
  t.mock.method(f.engine, 'executionOutcome', async (...args) => {
    reads.push(args);
    admitted ??= (await lookup(...args)).body.data;
    return answer ?? response(null, firstLookup);
  });
  const { taskRunId } = await run(f, p, { attemptId, status: 202 });
  const { runId, taskRef, requestSha256 } = admitted;
  const original = [f.ws, p.planId, attemptId, requestSha256];
  assert.deepEqual(reads, [original]);
  assert.deepEqual(taskRef, { taskId: f.task, taskRunId });
  const event = { event_id: id(), workspace_id: f.ws, event_type: 'DiscoveryRunCompleted', schema_version: 1,
    aggregate_type: 'DiscoveryRun', aggregate_id: runId, producer: 'global-backend', occurred_at: new Date().toISOString(),
    privacy_classification: 'CONFIDENTIAL', correlation_id: null, causation_id: null,
    payload: { planId: p.planId, status: 'DONE', stats: {}, taskRef } };
  const wrong = { ...event, event_id: id(), payload: { ...event.payload, taskRef: { ...taskRef, taskId: id() } } };
  const settle = async (outcome = 'ADMITTED') => {
    const code = 'CONFIRMATION_STALE';
    answer = response(outcome === 'REJECTED' ? { executionContractVersion: 4, outcomeVersion: 1, outcome,
      confirmationId: p.confirmationId, planId: p.planId, attemptId, taskRef, requestSha256, code,
      decidedAt: new Date().toISOString(), details: { category: code, missingMarkets: [], missingSources: [] } }
      : { ...admitted, completedAt: null });
    await dispatchOnly(f);
    assert.deepEqual(reads, [original, original]);
    return (await runs(f))[0];
  };

  await scoped(f.ws, () => query('INSERT INTO workspace_registry(workspace_id,enabled,updated_at) VALUES ($1,true,now())', [f.ws]));
  t.after(() => scoped(f.ws, () => query('UPDATE workspace_registry SET enabled=false WHERE workspace_id=$1', [f.ws])));
  const config = { ...f.config, ENGINE_ORIGIN: 'https://engine.invalid', EVENT_CONSUMER_ENABLED: true,
    EVENT_CONSUMER_PAGE_LIMIT: 50, OPS_SESSION_SECRET: id(), OPS_SESSION_TTL_MINUTES: 60, DISCOVERY_DISPATCH_ABANDON_HOURS: 24 };
  const consumer = new EventConsumerService(config, { async mint({ workspaceId }) { return workspaceId; } }, app,
    { publish(ws, type, data) { signals.push({ ws, type, data }); },
      publishDiscoveryNotification(ws, notice) { signals.push({ ws, ...notice }); } });
  let page, acks;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, config.ENGINE_ORIGIN);
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + f.ws);
    if (url.pathname === '/api/v1/events') return Response.json({ data: page, page: { next_cursor: null, has_more: false } });
    assert.equal(url.pathname, '/api/v1/events/ack');
    assert.equal(init.method, 'POST');
    const ids = JSON.parse(init.body).event_ids;
    acks.push(ids);
    return Response.json({ data: { acked: ids.length } });
  });
  const consume = async (...events) => {
    page = events;
    acks = [];
    const result = await consumer.consumeOnce();
    const ids = [...new Set(events.map(e => e.event_id))];
    assert.equal(result.acked, ids.length);
    assert.deepEqual(acks, ids.length ? [ids] : []);
    assert.equal(f.engine.sent.length, 1);
  };

  const operator = id(), sessions = new OpsSessionService(config, app), guard = new OpsGuard(sessions, app);
  await query("INSERT INTO ops_user(id,email,password_hash,status) VALUES ($1,$2,$3,'active')",
    [operator, operator + '@example.invalid', id()]);
  const session = await sessions.issue(operator), ops = new DispatchReviewController(app, config);
  const opsRequest = async () => {
    const req = { cookies: { [OPS_SESSION_COOKIE]: session.token },
      get: name => name === 'origin' ? 'https://ops.example.invalid' : 'ops.example.invalid' };
    await guard.canActivate({ switchToHttp: () => ({ getRequest: () => req }) });
    return req;
  };
  const receipts = async () => {
    await opsRequest();
    const { data } = await ops.list(f.ws, undefined, 'receipts');
    assert.doesNotMatch(JSON.stringify(data), /fingerprint|requestSha256|payload|dispatchSnapshot|requestedBy/);
    return data;
  };
  const abandon = async () => {
    const [row] = await runs(f);
    assert.equal(row.dispatchState, 'REVIEW');
    await change(f, 'pause');
    await ops.act(await opsRequest(), f.ws, taskRunId, {
      action: 'abandon', expectedVersion: row.dispatchVersion, reason: 'Synthetic abandonment',
    });
    const [cancelled] = await runs(f);
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal(cancelled.dispatchState, 'ABANDONED_UNVERIFIED');
    return cancelled;
  };
  const snapshot = async () => app.withWorkspace(f.ws, async tx => {
    const where = { workspaceId: f.ws };
    const rows = await tx.taskRun.findMany({ where });
    assert.deepEqual(rows.map(row => [row.id, row.attemptKey, row.engineRequestSha256]), [[taskRunId, attemptId, requestSha256]]);
    return { row: rows[0], inbox: await tx.eventInbox.findMany({ where }),
      notices: await tx.notification.findMany({ where }),
      published: await tx.idempotencyRecord.findMany({ where: { ...where, scope: 'discovery.terminal/v1' },
        select: { key: true, responseBody: true } }) };
  });
  const silent = async () => {
    const state = await snapshot();
    assert.deepEqual(state.notices, []);
    assert.deepEqual(state.published, []);
    assert.deepEqual(signals, []);
    return state;
  };
  return { f, event, wrong, runId, settle, consume, abandon, receipts, snapshot, silent, signals, admitted };
}

for (const first of ['DONE', 'FAILED']) {
  for (const sameId of [true, false]) {
    test('completion: opposite results in one page, first=' + first + ', sameId=' + sameId, async t => {
      const c = await completionAttempt(t), { event } = c;
      if (!sameId) await c.settle();
      const a = { ...event, payload: { ...event.payload, status: first } };
      const b = { ...event, event_id: sameId ? a.event_id : id(),
        payload: { ...event.payload, status: first === 'DONE' ? 'FAILED' : 'DONE' } };
      await c.consume(a, b);
      const { inbox } = await c.silent();
      assert.equal(inbox.length, sameId ? 1 : 2);
      assert.deepEqual(inbox.find(e => e.eventId === a.event_id).payload, a.payload);
      if (sameId) await c.settle();
      await c.consume();
      const { row } = await c.silent();
      assert.equal(row.status, 'RUNNING');
      assert.equal(row.engineRunId, c.runId);
      const reason = sameId ? 'EVENT_CHANGED' : 'RESULT_CONFLICT';
      assert.ok((await c.receipts()).some(r => r.reason === reason && r.runId === c.runId));
    });
  }
}

test('completion: a changed task under the same event ID is disputed even when the status is unchanged', async t => {
  const c = await completionAttempt(t);
  await c.settle();
  await c.consume(c.event, { ...c.wrong, event_id: c.event.event_id });
  const { row, inbox } = await c.silent();
  assert.equal(row.status, 'RUNNING');
  assert.deepEqual(inbox.map(e => e.payload), [c.event.payload]);
  assert.ok((await c.receipts()).some(r => r.reason === 'EVENT_CHANGED' && r.eventId === c.event.event_id));
});

test('completion: a wrong task cannot claim a pending attempt, a valid candidate wakes on admission', async t => {
  const c = await completionAttempt(t), { event, wrong } = c;
  await c.consume(wrong);
  const { row } = await c.silent();
  assert.equal(row.candidateEventId, null);
  assert.equal(row.engineRunId, null);
  assert.ok((await c.receipts()).some(r => r.reason === 'BINDING_CONFLICT' && r.eventId === wrong.event_id));
  await c.consume(event);
  const pending = await c.silent();
  assert.equal(pending.row.candidateEventId, event.event_id);
  assert.equal(pending.row.engineRunId, null);
  const saved = pending.inbox.find(e => e.eventId === event.event_id);
  assert.ok(saved.ackedAt);
  assert.equal(saved.projectionStatus, 'PENDING');
  assert.equal(saved.projectionAttempts, 0);
  const bound = await c.settle();
  assert.equal(bound.engineRunId, c.runId);
  assert.equal(bound.status, 'RUNNING');
  await c.consume();
  const final = await c.snapshot();
  assert.equal(final.row.status, 'DONE');
  assert.deepEqual(final.notices.map(n => [n.type, n.refId]), [['DiscoveryRunCompleted', c.runId]]);
  assert.deepEqual(c.signals, [{ ws: c.f.ws, id: final.notices[0].id, type: 'DiscoveryRunCompleted', refId: c.runId }]);
  assert.equal(final.published.length, 1);
});

test('completion: rejection stays final when a completion arrives', async t => {
  const c = await completionAttempt(t), before = await c.settle('REJECTED');
  assert.equal(before.dispatchState, 'REJECTED');
  assert.equal(before.dispatchError, 'CONFIRMATION_STALE');
  await c.consume(c.event);
  const { row } = await c.silent();
  assert.equal(row.dispatchState, 'REJECTED');
  assert.equal(row.engineRunId, null);
  assert.deepEqual(row.finishedAt, before.finishedAt);
  assert.deepEqual(row.dispatchRejectionDetails, before.dispatchRejectionDetails);
  assert.ok((await c.receipts()).some(r => r.eventId === c.event.event_id && r.reason === 'BINDING_CONFLICT'));
});

for (const outcome of ['REJECTED', 'ADMITTED']) {
  test('completion: an abandoned attempt retains cancellation and separate late evidence for ' + outcome, async t => {
    const c = await completionAttempt(t, 403), before = await c.abandon();
    await c.settle(outcome);
    if (outcome === 'ADMITTED') await c.consume(c.event);
    await dispatchOnly(c.f);
    const { row } = await c.silent();
    assert.equal(row.status, 'CANCELLED');
    assert.deepEqual(row.finishedAt, before.finishedAt);
    const reviews = await c.receipts();
    assert.deepEqual(await c.receipts(), reviews);
    const expected = outcome === 'REJECTED' ? ['LATE_REJECTION'] : ['LATE_ADMISSION', 'LATE_COMPLETION'];
    assert.deepEqual(reviews.filter(r => r.taskRunId === row.id).map(r => r.reason).sort(), expected);
    const action = outcome === 'REJECTED' ? 'discovery.dispatch.late_rejected' : 'discovery.dispatch.late_accepted';
    assert.equal(await app.withWorkspace(c.f.ws, tx => tx.auditLog.count({ where: {
      workspaceId: c.f.ws, target: row.id, action,
    } })), 1);
  });
}

test('completion: wrong tasks cannot complete a bound run, duplicates never resurrect a deleted notification', async t => {
  const c = await completionAttempt(t), { f, event } = c;
  await c.settle();
  await c.consume(c.wrong);
  assert.equal((await c.silent()).row.status, 'RUNNING');
  await c.consume(event, event, { ...event, event_id: id() });
  const ns = new NotificationsController(app), root = '/api/notifications';
  const list = async () => (await ns.list(await request(f, f.self, root))).data.items;
  const notices = await list();
  assert.deepEqual(notices.map(n => [n.type, n.refId]), [['DiscoveryRunCompleted', c.runId]]);
  const { published, row } = await c.snapshot(), noticeId = notices[0].id;
  assert.equal(row.status, 'DONE');
  assert.deepEqual(published, [{ key: c.runId, responseBody: { eventId: event.event_id, notificationId: noticeId, status: 'DONE' } }]);
  const path = root + '/' + noticeId;
  await ns.read(await request(f, f.self, path + '/read', 'POST'), noticeId);
  assert.ok((await list())[0].readAt);
  await ns.remove(await request(f, f.self, path, 'DELETE'), noticeId);
  assert.deepEqual(await list(), []);
  assert.deepEqual(c.signals, [{ ws: f.ws, id: noticeId, type: 'DiscoveryRunCompleted', refId: c.runId }]);
  await c.consume(event);
  await c.consume({ ...event, event_id: id() });
  assert.deepEqual(await list(), []);
  const final = await c.snapshot();
  assert.deepEqual(final.published, published);
  assert.deepEqual(final.row.finishedAt, row.finishedAt);
  assert.equal(c.signals.length, 1);
});

test('completion: conflicting wrong task receipts cannot block the correct original', async t => {
  const c = await completionAttempt(t);
  await c.settle();
  const opposite = { ...c.wrong, event_id: id(), payload: { ...c.wrong.payload, status: 'FAILED' } };
  await c.consume(c.wrong, opposite);
  const before = await c.silent();
  assert.equal(before.row.status, 'RUNNING');
  assert.equal(before.inbox.filter(row => row.projectionStatus === 'QUARANTINED').length, 2);
  await c.consume(c.event);
  await c.consume(c.event, { ...c.event, event_id: id() });
  const result = await c.snapshot();
  assert.equal(result.row.status, 'DONE');
  assert.equal(result.notices.length, 1);
  assert.equal(result.published.length, 1);
  assert.equal(c.signals.length, 1);
});

test('completion: one ID with two meanings leaves just the two distinct observations', async t => {
  const c = await completionAttempt(t);
  const changed = { ...c.event, payload: { ...c.event.payload, status: 'FAILED' } };
  await c.consume(c.event, changed);
  await c.settle();
  await c.consume(changed, c.event);
  await c.consume();
  const rows = (await c.receipts()).filter(r => r.reason === 'EVENT_CHANGED');
  assert.deepEqual(rows.map(r => r.status + '/' + r.priorStatus).sort(), ['DONE/FAILED', 'FAILED/DONE']);
  assert.equal((await c.silent()).row.status, 'RUNNING');
});

test('completion: different early results on separate reads stay disputed when the original binds', async t => {
  const c = await completionAttempt(t);
  await c.consume(c.event);
  const later = { ...c.event, event_id: id(), payload: { ...c.event.payload, status: 'FAILED' } };
  await c.consume(later);
  await c.settle();
  await c.consume();
  const final = await c.silent();
  assert.equal(final.row.status, 'RUNNING');
  assert.ok((await c.receipts()).some(r => r.reason === 'RESULT_CONFLICT'));
});

test('completion: conflicting run aliases, versioned references and missing plan stay outside the valid attempt', async t => {
  const c = await completionAttempt(t);
  await c.settle();
  const p = c.event.payload;
  for (const payload of [
    { ...p, run_id: c.runId, runId: id() },
    { ...p, executionContractVersion: 3, executionOrigin: 'DIRECT' },
    { ...p, taskRef: { ...p.taskRef, attemptId: id() } },
    { ...p, planId: undefined },
    { ...p, workspaceId: id() },
  ]) {
    await c.consume({ ...c.event, event_id: id(), payload });
    assert.equal((await c.silent()).row.status, 'RUNNING');
  }
  await c.consume(c.event);
  assert.equal((await c.snapshot()).notices.length, 1);
});

test('completion: a retry that meets admission at the run lock must not lose the wakeup or consume a failure', async t => {
  const c = await completionAttempt(t);
  await c.consume(c.event);
  const { row, inbox: [event] } = await c.silent();
  assert.equal(event.projectionError, 'DISCOVERY_AWAITING_ADMISSION');
  const { lockTask, lockRun, bindAdmission } = api('./dist/bff/discovery-dispatch-state.js');
  const original = c.admitted;
  assert.equal(original.runId, c.runId);
  const receipt = { ...original, completedAt: null, outcome: 'ADMITTED', outcomeVersion: 1 };
  // Observe the actual retry's SELECT FOR UPDATE. Only the worker already owns
  // the run. Both transactions must be able to commit without aborting either one.
  const reached = Promise.withResolvers();
  const transactionErrors = [];
  const observe = {
    withWorkspace: (ws, fn) => app.withWorkspace(ws, tx => fn(new Proxy(tx, {
      get(base, field) {
        if (field !== '$queryRaw') return base[field];
        return (sql, ...params) => {
          if (sql.join(' ').includes('FROM task_run') && sql.join(' ').includes('FOR UPDATE')) reached.resolve(true);
          return base.$queryRaw(sql, ...params);
        };
      },
    })), { requireTopLevel: true }).catch(e => {
      transactionErrors.push({ code: e.code, database: e.meta?.code, deadlock: /deadlock detected/i.test(e.message) });
      throw e;
    }),
  };
  const retry = new EventConsumerService({}, {}, observe, {
    publishDiscoveryNotification(ws, notice) { c.signals.push({ ws, ...notice }); },
  });
  const proceed = Promise.withResolvers();
  const attempt = proceed.promise.then(start => start && retry.projectEvent(event));
  try {
    await app.withWorkspace(c.f.ws, async tx => {
      await lockTask(tx, c.f.ws, row.taskId);
      await lockRun(tx, c.f.ws, row.id);
      proceed.resolve(true);
      assert.equal(await Promise.race([reached.promise, attempt.then(() => false)]), true);
      await bindAdmission(tx, row, receipt, true);
    });
  } finally {
    proceed.resolve(false);
    await attempt;
  }
  const result = await c.snapshot();
  assert.deepEqual(transactionErrors, []);
  assert.equal(result.inbox[0].projectionError, null);
  assert.equal(result.inbox[0].projectionAttempts, 0);
  assert.equal(result.inbox[0].projectionStatus, 'APPLIED');
  assert.equal(result.row.status, 'DONE');
  assert.equal(result.published.length, 1);
  assert.equal(result.notices.length, 1);
  assert.equal(c.signals.length, 1);
});
