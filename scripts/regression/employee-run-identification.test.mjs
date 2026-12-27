// E05-A2-1a. Only the internal reader sees these local candidates. Use the
// real pause controller and the restricted application role on private PG18.
import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { before, test } from 'node:test';
import { api, command, createResourceFixture } from './employee-resource-fixture.mjs';

const { identifyEmployeeRuns } = api('./dist/tenant/employee-run-identification.js');
const { PrismaService } = api('./dist/shared/prisma.service.js');
const { SessionService } = api('./dist/tenant/session.service.js');
const { TenantGuard } = api('./dist/tenant/tenant.guard.js');
const { EmployeeTasksService } = api('./dist/tenant/employee-tasks.service.js');
const { EmployeeOrganizationService } = api('./dist/tenant/employee-organization.service.js');
const { IdempotencyService } = api('./dist/shared/idempotency.service.js');
const { AuthThrottleService } = api('./dist/shared/auth-throttle.service.js');
const { EmployeeNotification, EmployeesController } = api('./dist/tenant/employees.controller.js');
const { engineDigest } = api('./dist/bff/discovery-dispatch-state.js');
const { prepare, workplace, request, addTask, scoped, query, department, move, memberVersion } = createResourceFixture();
const root = '/api/employees';
let app, hashes, tenantWriter;
before(async () => {
  ({ app, tenantWriter } = await prepare());
  hashes = new IdempotencyService(app);
});

function employees(f, db) {
  return new EmployeesController(db, new EmployeeNotification(), new IdempotencyService(db),
    new AuthThrottleService(db, f.config), { disconnectWorkspaceAccess() {}, disconnectSessions() {} }, f.config);
}

async function statusCommand(f, action = 'pause', requestId = id(), who = f.leader) {
  const { data } = await employees(f, app).list(await request(f, who, root));
  const member = f.wang.membershipId;
  const { statusVersion } = data.employees.find(row => row.id === member);
  const body = command({ statusVersion, requestId });
  const req = await request(f, who, root + '/' + member + '/' + action, 'POST', body);
  return { original: { ...body, id: member, action }, async submit(db = app) {
    const receipt = await employees(f, db)[action](req, member, body);
    assert.deepEqual(receipt, { data: { id: member, notification: 'none' } });
    return { workspaceId: f.ws, requestId };
  } };
}
const change = async (...args) => (await statusCommand(...args)).submit();

// Each allocation has independent expected evidence. Preserve the real
// immutable snapshot constraint, including for contradictory legacy records.
async function seed(f, { person = f.wang, icpId = id(), confirmationId = id(), taskIcpId = icpId,
  taskId = null, taskRunId = id(), planId = id(), attemptKey = id(), link = {}, review, receipt,
  dispatchState = 'CONFIRMED', engineRunId = ['CONFIRMED', 'LATE_ACCEPTED'].includes(dispatchState) ? id() : null,
  bodyFields = {}, ...fields } = {}) {
  const workspaceId = f.ws, requestedBy = person.userId;
  taskId ??= await addTask(f.chen);
  const body = { attemptId: attemptKey, taskRef: { taskId, taskRunId }, ...(confirmationId && { confirmationId }), ...bodyFields };
  const dispatchSnapshot = { workspaceId, requestedBy, planId, body, ...(confirmationId && { planIcpId: icpId }) };
  const row = { id: taskRunId, workspaceId, taskId, planId, attemptKey, requestedBy, engineRunId, dispatchState,
    ...(dispatchState && { dispatchVersion: 3, dispatchSnapshot,
      engineRequestSha256: engineDigest(workspaceId, requestedBy, planId, body) }), ...fields };
  await app.withWorkspace(workspaceId, async tx => {
    await tx.acquisitionTask.update({ where: { id: taskId }, data: { icpId: taskIcpId } });
    await tx.taskRun.create({ data: row });
    await tx.auditLog.create({ data: { workspaceId, realm: 'tenant', actorId: requestedBy,
      action: 'acquisition.task_run.start', target: taskRunId } });
    if (engineRunId && link) await tx.discoveryRunLink.create({ data: { workspaceId, runId: engineRunId, planId, icpId, ...link } });
    if (review) await tx.dispatchReview.create({ data: { workspaceId, taskRunId, ...review } });
    if (receipt) await tx.auditLog.create({ data: { workspaceId, realm: 'service', actorId: 'saas-discovery-reconciler',
      action: 'discovery.dispatch.accepted_response', target: taskRunId, detail: receipt } });
  });
  return row;
}

const read = (input, db = app) => identifyEmployeeRuns(db, hashes, input);
const unknown = { decision: 'unverified', coverage: 'unverified', inFlight: 'unverified',
  items: [], excluded: null, next: null };
const snapshot = (items, excluded = 0) => ({ decision: 'identified', coverage: 'snapshot',
  inFlight: 'unverified', items, excluded, next: null });
const accepted = (row, admission = 'accepted') => ({ taskRunId: row.id, admission, reason: 'originalAuthorityUnverified' });
const pending = (row, reason = 'outcomeUnverified') => ({ taskRunId: row.id, admission: 'pending', reason });
const byId = (a, b) => a.taskRunId.localeCompare(b.taskRunId);

test('I01 only the original subject in the requested company, even for identical requests and profiles', async () => {
  const a = await workplace(), b = await workplace(), icpId = id();
  const left = await seed(a, { icpId }), right = await seed(b, { icpId });
  for (const f of [a, b]) {
    await seed(f, { person: f.chen, icpId });
    await seed(f, { person: f.li, icpId });
  }
  const first = await change(a);
  assert.deepEqual(await read({ ...first, workspaceId: b.ws }), unknown);
  const second = await change(b, 'pause', first.requestId);
  assert.deepEqual(await read(first), snapshot([accepted(left)]));
  assert.deepEqual(await read(second), snapshot([accepted(right)]));
});

test('I01 a real pre-policy pause has two explicit null positions, not an absent audit key', async () => {
  const ws = id(), config = { NODE_ENV: 'test', SESSION_SECRET: id() + id(), SESSION_TTL_MINUTES: 60 };
  const [chen, wang] = ['admin', 'member'].map(role => ({ workspaceId: ws, membershipId: id(), userId: id(), role }));
  await scoped(ws, async () => {
    await query(`INSERT INTO workspace(id,name,onboarding_company_id,onboarding_completed_at,updated_at)
      VALUES ($1,'Legacy',gen_random_uuid(),now(),now())`, [ws]);
    for (const p of [chen, wang]) {
      await query('INSERT INTO users(id,email,password_hash,updated_at) VALUES ($1,$2,$3,now())',
        [p.userId, p.userId + '@example.invalid', id()]);
      await query('INSERT INTO membership(id,user_id,workspace_id,role) VALUES ($1,$2,$3,$4)',
        [p.membershipId, p.userId, ws, p.role]);
    }
  });
  const sessions = new SessionService(config, app, { disconnectSessions() {} });
  const f = { ws, chen, wang, config, guard: new TenantGuard(sessions, app),
    leader: await sessions.issue(chen.userId, ws, 'admin') };
  const row = await seed(f, { taskIcpId: null });
  const input = await change(f);
  const [audit] = await scoped(ws, () => query(`SELECT id,detail @> '{"position":null,"previousPosition":null}' AS legacy
    FROM audit_log WHERE workspace_id=$1 AND action='enterprise.employee.paused' AND detail->>'requestId'=$2`,
  [ws, input.requestId]));
  assert.equal(audit.legacy, true);
  assert.deepEqual(await read(input), snapshot([accepted(row)]));
  await scoped(ws, () => query("UPDATE audit_log SET detail=detail-'previousPosition' WHERE id=$1", [audit.id]));
  assert.deepEqual(await read(input), unknown);
});

test('I01 no lookup by supplied user, malformed range, transfer, resume or shared decision number', async () => {
  const f = await workplace();
  await move(f, f.wang, 'supervisor', null);
  const [transfer] = await scoped(f.ws, () => query(`SELECT request_id FROM employee_organization_member
    WHERE workspace_id=$1 AND membership_id=$2`, [f.ws, f.wang.membershipId]));
  const input = await change(f);
  assert.deepEqual(await read(input), snapshot([]));
  for (const patch of [
    { userId: f.wang.userId }, { membershipId: f.li.membershipId }, { actorId: f.chen.membershipId },
    { workspaceId: 'bad' }, { requestId: 'bad' }, { after: 'bad' }, { limit: '2' }, { limit: 0 },
    { limit: 2.5 }, { limit: 101 }, { requestId: transfer.request_id },
  ]) assert.deepEqual(await read({ ...input, ...patch }), unknown);
  const resumed = await change(f, 'resume');
  assert.deepEqual(await read(resumed), unknown);
  assert.deepEqual(await read(input), snapshot([]));
  const unit = await department(f);
  await scoped(f.ws, () => query(`INSERT INTO employee_organization_decision
    (workspace_id,request_id,action,actor_id,fingerprint,department_id)
    VALUES ($1,$2,'disableDepartment',$3,repeat('0',64),$4)`, [f.ws, input.requestId, f.chen.membershipId, unit]));
  assert.deepEqual(await read(input), unknown);
});

test('I01 mismatched actor, target or subject and multiple decisions cannot open a search', async () => {
  const f = await workplace(), row = await seed(f);
  const input = await change(f);
  const [audit] = await scoped(f.ws, () => query(`SELECT id,actor_id,target,detail FROM audit_log
    WHERE workspace_id=$1 AND action='enterprise.employee.paused' AND detail->>'requestId'=$2`, [f.ws, input.requestId]));
  for (const [actor, target, detail] of [
    [f.zhou.userId, audit.target, audit.detail],
    [audit.actor_id, f.li.membershipId, audit.detail],
    [audit.actor_id, audit.target, { ...audit.detail, actorMembershipId: f.zhou.membershipId }],
    [audit.actor_id, audit.target, { ...audit.detail, to: 'active' }],
  ]) {
    await scoped(f.ws, () => query('UPDATE audit_log SET actor_id=$2,target=$3,detail=$4 WHERE id=$1',
      [audit.id, actor, target, detail]));
    assert.deepEqual(await read(input), unknown);
  }
  await scoped(f.ws, () => query('UPDATE audit_log SET detail=$2 WHERE id=$1', [audit.id, audit.detail]));
  assert.deepEqual(await read(input), snapshot([accepted(row)]));
  const [copy] = await scoped(f.ws, () => query(`INSERT INTO audit_log(id,realm,actor_id,workspace_id,action,target,detail)
    SELECT gen_random_uuid(),realm,actor_id,workspace_id,action,target,detail FROM audit_log WHERE id=$1 RETURNING id`,
  [audit.id]));
  assert.deepEqual(await read(input), unknown);
  await scoped(f.ws, () => query("UPDATE audit_log SET action='enterprise.organization.grantScope' WHERE id=$1", [copy.id]));
  assert.deepEqual(await read(input), unknown);
  await scoped(f.ws, () => query("UPDATE audit_log SET action='enterprise.employee.notification' WHERE id=$1", [copy.id]));
  assert.deepEqual(await read(input), snapshot([accepted(row)]));
  await scoped(f.ws, () => query(`UPDATE employee_operation SET subject_binding=repeat('0',64)
    WHERE workspace_id=$1 AND request_id=$2`, [f.ws, input.requestId]));
  assert.deepEqual(await read(input), unknown);
});

test('I01 a departed appointment cannot supply a current subject even if the old binding remains', async () => {
  const f = await workplace(), row = await seed(f);
  const input = await change(f);
  assert.deepEqual(await read(input), snapshot([accepted(row)]));
  await scoped(f.ws, () => query("UPDATE membership SET status='departed' WHERE id=$1", [f.wang.membershipId]));
  assert.deepEqual(await read(input), unknown);
});

const finishedAt = new Date('2020-02-15T00:00:00.000Z');
const ended = { createdAt: new Date('2020-02-14T00:00:00.000Z'), startedAt: new Date('2020-02-14T00:00:00.000Z'), finishedAt };
const abandoned = { ...ended, dispatchState: 'ABANDONED_UNVERIFIED', status: 'CANCELLED',
  review: { reason: 'ABANDONED', abandonedAt: finishedAt, closedAt: finishedAt } };
const rejected = { ...ended, status: 'FAILED', dispatchState: 'REJECTED', dispatchError: 'ICP_PRODUCT_SCOPE_INVALIDATED',
  dispatchRejectionDetails: { category: 'ICP_PRODUCT_SCOPE_INVALIDATED', missingMarkets: [], missingSources: [] } };
const unsent = { ...ended, status: 'FAILED', dispatchState: 'REJECTED', dispatchError: 'MANUFACTURER_NETWORK_NOT_AVAILABLE' };

test('I02/I05 manual history includes settled parents, expired reviews and work beyond the first eight', async () => {
  const f = await workplace();
  const ids = Array.from({ length: 13 }, () => id()).sort();
  const rows = [];
  for (const fields of [
    {}, { ...ended, status: 'DONE' }, { ...ended, status: 'PARTIAL' }, rejected,
    { dispatchState: 'DISPATCHING' }, { dispatchState: 'VERIFYING', candidateRunId: id() },
    { dispatchState: 'REVIEW', dispatchError: 'SEND_LEASE_EXPIRED' }, unsent, abandoned,
    { dispatchState: null }, { dispatchState: null, engineRunId: id() }, { confirmationId: null }, {},
  ]) rows.push(await seed(f, { taskRunId: ids[rows.length], ...fields }));
  await seed(f, { trigger: 'schedule' });
  await seed(f, { person: f.li, ...ended, status: 'DONE' });
  const input = await change(f);
  const expected = [
    accepted(rows[0]), accepted(rows[1]), accepted(rows[2]), null,
    pending(rows[4]), pending(rows[5]), pending(rows[6]), null, pending(rows[8]),
    pending(rows[9], 'legacyUnverified'), pending(rows[10], 'legacyUnverified'),
    pending(rows[11], 'legacyUnverified'), accepted(rows[12]),
  ];
  for (const limit of [undefined, 100]) {
    assert.deepEqual(await read({ ...input, limit }), snapshot(expected.filter(Boolean), 2));
  }
  // The last inspected row may itself be excluded. A final cursor page
  // must not silently imply one snapshot across independent transactions.
  for (const offset of [0, 4, 8, 12]) {
    const page = expected.slice(offset, offset + 4);
    const range = { ...input, limit: 4, ...(offset && { after: ids[offset - 1] }) };
    const wanted = { ...snapshot(page.filter(Boolean), page.filter(x => !x).length),
      coverage: 'partial', next: ids[offset + 3] ?? null };
    assert.deepEqual(await read(range), wanted);
    assert.deepEqual(await read(range), wanted);
  }
  assert.deepEqual(await read({ ...input, after: ids.at(-1) }), { ...snapshot([]), coverage: 'partial' });
});

test('I03 a valid digest alone cannot prove the profile, result link, candidate or unique outcome', async () => {
  const f = await workplace();
  const expected = [];
  for (const fields of [
    { link: null }, { link: { icpId: id() } }, { link: { planId: id() } }, { taskIcpId: id() },
    { candidateRunId: id() }, { candidateEventId: id() }, { dispatchError: 'BINDING_CONFLICT' },
    { dispatchState: 'VERIFYING', dispatchError: 'BINDING_CONFLICT' },
    { dispatchState: 'REVIEW', review: { reason: 'BINDING_CONFLICT' } },
    { receipt: { runId: id(), status: 'DONE' } }, { engineRequestSha256: '0'.repeat(64) },
  ]) expected.push(pending(await seed(f, fields), 'bindingUnverified'));
  for (const fields of [rejected, unsent]) expected.push(pending(await seed(f, { ...fields, candidateRunId: id() })));
  const input = await change(f);
  assert.deepEqual(await read(input), snapshot(expected.sort(byId)));
});

test('I03 contradictory attempts and confirmations affect both sides without exposing the other initiator', async () => {
  const f = await workplace(), expected = [];
  for (const common of [
    { attemptKey: id() }, { confirmationId: id(), icpId: id() }, { confirmationId: id(), planId: id() },
  ]) {
    for (const bodyFields of [{ deliveryTarget: 100 }, { deliveryTarget: 200 }]) {
      expected.push(pending(await seed(f, { ...common, bodyFields }), 'bindingUnverified'));
    }
  }
  const confirmation = { icpId: id(), planId: id(), confirmationId: id() };
  for (const common of [confirmation, { attemptKey: id() }]) {
    expected.push(pending(await seed(f, common), 'bindingUnverified'));
    await seed(f, { ...common, person: f.li });
  }
  const bound = await seed(f);
  const competing = await seed(f, { dispatchState: 'VERIFYING', candidateRunId: bound.engineRunId });
  expected.push(pending(bound, 'bindingUnverified'), pending(competing, 'bindingUnverified'));
  const input = await change(f);
  assert.deepEqual(await read(input), snapshot(expected.sort(byId)));
  // A conflicting row can sit outside the current page or belong to a colleague.
  assert.deepEqual(await read({ ...input, limit: 1 }), { ...snapshot(expected.slice(0, 1)),
    coverage: 'partial', next: expected[0].taskRunId });
});

test('I03 two distinct attempts continuing the same plan and confirmation can both be locally accepted', async () => {
  const f = await workplace(), shared = { planId: id(), icpId: id(), confirmationId: id() };
  const prior = await seed(f, { ...shared, ...ended, status: 'PARTIAL' });
  const continuation = await seed(f, { ...shared, taskId: prior.taskId, attempt: 2, rerunOf: prior.id,
    bodyFields: { resumeRunId: prior.engineRunId, deliveryTarget: 200 } });
  const input = await change(f);
  assert.deepEqual(await read(input), snapshot([accepted(prior), accepted(continuation)].sort(byId)));
});

test('I03 a frozen continuation cannot cite a colleague’s run or a missing run', async () => {
  const f = await workplace(), icpId = id(), expected = [];
  const other = await seed(f, { person: f.li, icpId, ...ended, status: 'PARTIAL' });
  for (const resumeRunId of [other.engineRunId, id()]) {
    // Each attempt has its own confirmation and a digest over the actual
    // frozen reference. Even a correct local rerunOf cannot repair it.
    const prior = await seed(f, { icpId, ...ended, status: 'PARTIAL' });
    const row = await seed(f, { icpId, planId: prior.planId, taskId: prior.taskId, attempt: 2, rerunOf: prior.id,
      bodyFields: { resumeRunId, deliveryTarget: 200 } });
    expected.push(accepted(prior), pending(row, 'bindingUnverified'));
  }
  assert.deepEqual(await read(await change(f)), snapshot(expected.sort(byId)));
});

test('I03 a second service receipt or a standalone 202 claiming the same final run contradicts its binding', async () => {
  const f = await workplace(), workspaceId = f.ws;
  const a = await seed(f), b = await seed(f), input = await change(f);
  assert.deepEqual(await read(input), snapshot([accepted(a), accepted(b)].sort(byId)));
  await seed(f, { person: f.li, dispatchState: 'VERIFYING', receipt: { runId: a.engineRunId, status: 'RUNNING' } });
  const planId = id(), key = id(), userId = f.li.userId;
  await app.withWorkspace(workspaceId, tx => tx.idempotencyRecord.create({ data: {
    workspaceId, scope: 'discovery.generic:' + planId, key, requestHash: hashes.requestHash({ workspaceId, planId, userId, key }),
    responseStatus: 202, responseBody: { requestedBy: userId, data: { runId: b.engineRunId, status: 'RUNNING' } },
    expiresAt: new Date('9999-12-31T00:00:00Z'),
  } }));
  assert.deepEqual(await read(input), snapshot([a, b].map(row => pending(row, 'bindingUnverified')).sort(byId)));
});

test('I03 a timeout or an uncorroborated legacy marker must not clear the original work', async () => {
  const f = await workplace();
  const timeout = await seed(f, { ...rejected, dispatchError: 'TIMEOUT',
    dispatchRejectionDetails: { ...rejected.dispatchRejectionDetails, category: 'TIMEOUT' } });
  const expected = [pending(timeout)];
  for (const dispatchError of ['LEGACY_NOT_SENT', 'LEGACY_REJECTED']) {
    const old = await seed(f, { ...ended, status: 'FAILED', dispatchState: null, dispatchError });
    expected.push(pending(old, 'legacyUnverified'));
  }
  assert.deepEqual(await read(await change(f)), snapshot(expected.sort(byId)));
});

async function transfer(f, taskId) {
  await scoped(f.ws, async () => {
    const closed = await query(`UPDATE employee_task_responsibility r SET ended_at=clock_timestamp(),
      end_decision_ref=$3,end_owner_status=m.status,end_owner_pause_request_id=m.pause_request_id,
      end_owner_authority_after=m.personal_authority_after FROM membership m
      WHERE r.workspace_id=$1 AND r.task_id=$2 AND r.version=1 AND r.ended_at IS NULL
        AND m.workspace_id=r.workspace_id AND m.id=r.owner_membership_id AND m.status='paused' RETURNING r.id`,
    [f.ws, taskId, id()]);
    assert.equal(closed.length, 1);
    await query(`INSERT INTO employee_task_responsibility(workspace_id,task_id,owner_membership_id,version,decision_ref)
      VALUES ($1,$2,$3,2,$4)`, [f.ws, taskId, f.li.membershipId, id()]);
  });
}

test('I04/I06 changing the owner or resuming the same appointment neither settles work nor grants task access', async () => {
  const f = await workplace(), taskId = await addTask(f.chen);
  await scoped(f.ws, () => query(`INSERT INTO employee_task_responsibility
    (workspace_id,task_id,owner_membership_id,version,decision_ref) VALUES ($1,$2,$3,1,$4)`,
  [f.ws, taskId, f.wang.membershipId, id()]));
  const prior = await seed(f, { taskId }), old = await f.login(f.wang);
  const managerId = f.zhou.membershipId;
  const grant = command({ membershipId: f.wang.membershipId, version: await memberVersion(f, f.wang),
    managerVersion: await memberVersion(f, f.zhou) });
  const managerPath = root + '/organization/managers/' + managerId + '/grant';
  await f.organization.grant(await request(f, f.leader, managerPath, 'POST', grant), managerId, grant);
  const cmd = await statusCommand(f, 'pause', id(), f.manager), input = await cmd.submit();
  const expected = snapshot([accepted(prior)]);
  assert.deepEqual(await read(input), expected);
  await transfer(f, taskId);
  assert.deepEqual(await read(input), expected);
  const tasks = new EmployeeTasksService(app, f.config);
  const manager = (await request(f, f.manager, root + '/organization')).tenant;
  const review = await new EmployeeOrganizationService(app, f.config, {}).reviewOperation(manager, cmd.original);
  assert.equal(review.decision, 'recorded');
  assert.equal(review.inFlight, 'unverified');
  assert.equal(review.handover, 'unverified');
  assert.ok(!JSON.stringify(review).includes(prior.id));
  await change(f, 'resume');
  const newer = await seed(f);
  assert.deepEqual(await read(input), snapshot([accepted(prior), accepted(newer)].sort(byId)));
  await assert.rejects(request(f, old, root + '/tasks'), e => e.getStatus() === 401);
  for (const who of [f.leader, f.manager, await f.login(f.li), await f.login(f.wang)]) {
    const req = await request(f, who, root + '/tasks/' + taskId + '/runs/' + prior.id);
    await assert.rejects(tasks.run(req.tenant, taskId, prior.id), e =>
      e.getStatus() === 403 && e.getResponse().error.code === 'TASK_ACTION_DENIED');
    for (const path of [root + '/run-identification', '/api/discovery-runs/' + prior.engineRunId + '/cancel']) {
      await assert.rejects(request(f, who, path, 'POST', input), e =>
        e.getStatus() === 403 && e.getResponse().error.code === 'COMPANY_ACCESS_PENDING');
    }
  }
});

async function secondApp(t) {
  assert.ok(tenantWriter.host.startsWith('/'));
  const other = new PrismaService({ enforcePrincipal: true,
    datasourceUrl: 'postgresql://gain_saas_app@localhost/employee_fixture?connection_limit=2&host='
      + encodeURIComponent(tenantWriter.host) });
  t.after(() => other.$disconnect());
  await other.onModuleInit();
  const pids = await Promise.all([app, other].map(async db => {
    const [row] = await db.$queryRaw`SELECT pg_backend_pid() AS pid,
      inet_server_addr() IS NULL AND current_user='gain_saas_app' AND session_user=current_user
      AND NOT r.rolsuper AND NOT r.rolbypassrls AND bool_and(c.relowner<>r.oid AND c.relforcerowsecurity)
      AND count(*)=2 AS isolated
      FROM pg_roles r,pg_class c WHERE r.rolname=current_user
      AND c.oid IN ('task_run'::regclass,'employee_operation'::regclass) GROUP BY r.rolsuper,r.rolbypassrls`;
    assert.equal(row.isolated, true);
    return row.pid;
  }));
  assert.notEqual(pids[0], pids[1]);
  return other;
}

// Keep the oracle separate from the application transaction. xmin detects
// rewrites even when the count, lease, version and visible values are unchanged.
const versions = f => scoped(f.ws, () => query(`SELECT
  (SELECT array_agg(xmin::text ORDER BY id) FROM membership WHERE workspace_id=$1) AS members,
  (SELECT array_agg(xmin::text ORDER BY id) FROM session WHERE workspace_id=$1) AS sessions,
  (SELECT array_agg(xmin::text ORDER BY request_id) FROM employee_operation WHERE workspace_id=$1) AS operations,
  (SELECT array_agg(xmin::text ORDER BY id) FROM audit_log WHERE workspace_id=$1) AS audits,
  (SELECT array_agg(xmin::text ORDER BY id) FROM employee_task_responsibility WHERE workspace_id=$1) AS assignments,
  (SELECT array_agg(xmin::text ORDER BY id) FROM acquisition_task WHERE workspace_id=$1) AS tasks,
  (SELECT array_agg(xmin::text ORDER BY run_id) FROM discovery_run_link WHERE workspace_id=$1) AS links,
  (SELECT array_agg(xmin::text ORDER BY task_run_id) FROM dispatch_review WHERE workspace_id=$1) AS reviews,
  (SELECT array_agg(ROW(id,xmin::text,dispatch_version,dispatch_lease_until)::text ORDER BY id)
    FROM task_run WHERE workspace_id=$1) AS runs`, [f.ws]));

// Start the competing operation outside Prisma's async workspace context.
// An actual independent commit must finish before the held transaction exits.
function beforeCommit(db, inspect) {
  return new Proxy(db, { get(target, property) {
    if (property !== 'withWorkspace') return target[property];
    return (ws, work, options) => target.withWorkspace(ws, async tx => {
      const result = await work(tx);
      if (options?.requireTopLevel) await inspect(tx);
      return result;
    }, options);
  } });
}

test('I01/I07 an uncommitted pause is invisible and a rollback cannot expose candidates', async t => {
  const f = await workplace(), observer = await secondApp(t), row = await seed(f);
  const input = { workspaceId: f.ws, requestId: id() }, original = await versions(f);
  const cmd = await statusCommand(f, 'pause', input.requestId);
  const ready = Promise.withResolvers(), abort = new Error('synthetic abort before commit');
  const concurrent = ready.promise.then(() => read(input, observer));
  const writer = beforeCommit(app, async tx => {
    const [inside] = await tx.$queryRaw`SELECT count(*)::int AS n FROM employee_operation o
      JOIN membership m ON m.workspace_id=o.workspace_id AND m.id=o.membership_id AND m.pause_request_id=o.request_id
      JOIN audit_log a ON a.workspace_id=o.workspace_id AND a.detail->>'requestId'=o.request_id::text
      WHERE o.workspace_id=${f.ws}::uuid AND o.request_id=${input.requestId}::uuid AND o.action='pause'
        AND m.status='paused' AND a.action='enterprise.employee.paused'`;
    assert.equal(inside.n, 1);
    ready.resolve();
    assert.deepEqual(await concurrent, unknown);
    throw abort;
  });
  await assert.rejects(cmd.submit(writer), error => error === abort);
  assert.deepEqual(await read(input, observer), unknown);
  assert.deepEqual(await versions(f), original);
  const retry = await statusCommand(f, 'pause', input.requestId);
  const started = performance.now();
  await retry.submit();
  const committed = performance.now();
  assert.deepEqual(await read(input, observer), snapshot([accepted(row)]));
  t.diagnostic('pause commit ' + Math.round(committed - started) + ' ms, subsequent lookup ' +
    Math.round(performance.now() - committed) + ' ms');
});

test('I07 repeated application reads use one top-level read-only snapshot without business writes or leases', async t => {
  const f = await workplace(), db = await secondApp(t);
  const a = await seed(f), b = await seed(f, abandoned);
  const input = await change(f), original = await versions(f);
  const wanted = snapshot([accepted(a), pending(b)].sort(byId));
  let observed = 0;
  const observer = beforeCommit(db, async tx => {
    const [row] = await tx.$queryRaw`SELECT current_setting('transaction_isolation') AS isolation,
      current_setting('transaction_read_only') AS readonly,
      (SELECT sum(n_tup_ins+n_tup_upd+n_tup_del)::int FROM pg_stat_xact_user_tables) AS writes,
      NOT EXISTS (SELECT FROM pg_locks WHERE pid=pg_backend_pid() AND granted AND locktype='advisory') AS unlocked`;
    assert.deepEqual(row, { isolation: 'repeatable read', readonly: 'on', writes: 0, unlocked: true });
    observed++;
  });
  assert.deepEqual(await Promise.all([read(input), read(input, observer), read(input, observer)]), [wanted, wanted, wanted]);
  assert.equal(observed, 2);
  await assert.rejects(app.withWorkspace(f.ws, () => read(input, db)), e =>
    e.getStatus() === 503 && e.getResponse().error.code === 'EMPLOYEE_ORGANIZATION_UNAVAILABLE');
  assert.deepEqual(await versions(f), original);
});

async function lateReceipt(f, row) {
  const workspaceId = f.ws, runId = id(), taskRunId = row.id, at = new Date();
  await app.withWorkspace(workspaceId, async tx => {
    await tx.discoveryRunLink.create({ data: { workspaceId, runId, planId: row.planId, icpId: row.dispatchSnapshot.planIcpId } });
    await tx.dispatchReview.update({ where: { workspaceId_taskRunId: { workspaceId, taskRunId } },
      data: { lateAcceptedAt: at, lateEngineStatus: 'DONE' } });
    await tx.auditLog.create({ data: { realm: 'service', actorId: 'saas-discovery-reconciler', workspaceId,
      action: 'discovery.dispatch.late_accepted', target: taskRunId, at, detail: { runId, source: 'GET' } } });
    await tx.taskRun.update({ where: { id: taskRunId, workspaceId, dispatchState: 'ABANDONED_UNVERIFIED' },
      data: { dispatchState: 'LATE_ACCEPTED', engineRunId: runId, dispatchVersion: { increment: 1 } } });
  });
}

test('I04/I05/I07 a new pause and late result commit while the previous read holds its snapshot', async t => {
  const f = await workplace(), observer = await secondApp(t);
  const row = await seed(f, abandoned), first = await change(f);
  await change(f, 'resume');
  const next = await statusCommand(f), ready = Promise.withResolvers();
  const concurrent = ready.promise.then(async () => {
    const started = performance.now();
    const input = await next.submit();
    t.diagnostic('concurrent pause commit ' + Math.round(performance.now() - started) + ' ms');
    await lateReceipt(f, row);
    return input;
  });
  let committed;
  const reader = beforeCommit(observer, async tx => {
    ready.resolve();
    committed = await concurrent;
    const [still] = await tx.$queryRaw`SELECT dispatch_state FROM task_run WHERE workspace_id=${f.ws}::uuid
      AND id=${row.id}::uuid`;
    assert.equal(still.dispatch_state, 'ABANDONED_UNVERIFIED');
  });
  assert.deepEqual(await read(first, reader), snapshot([pending(row)]));
  assert.ok(committed);
  const after = await versions(f), wanted = snapshot([accepted(row, 'lateAccepted')]);
  for (const input of [first, committed]) {
    assert.deepEqual(await read(input, observer), wanted);
    assert.deepEqual(await read(input), wanted);
  }
  assert.deepEqual(await versions(f), after);
});
