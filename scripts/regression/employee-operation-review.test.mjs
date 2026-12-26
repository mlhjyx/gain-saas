// E05-A1. Status changes use the real controller. Reviews are internal calls
// with a guarded tenant context. Both application clients use the same private
// PG18 socket. Only synthetic prerequisites, fault injection and SQL oracles
// use the fixture owner.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { api, command, createSharingFixture } from './employee-sharing-fixture.mjs';

const { PrismaService } = api('./dist/shared/prisma.service.js');
const { IdempotencyService } = api('./dist/shared/idempotency.service.js');
const { AuthThrottleService } = api('./dist/shared/auth-throttle.service.js');
const { EmployeeNotification, EmployeesController } = api('./dist/tenant/employees.controller.js');
const { EmployeeOrganizationService } = api('./dist/tenant/employee-organization.service.js');
const { OrganizationError } = api('./dist/tenant/employee-organization-access.js');
const { prepare, workplace, request, scoped, query, department, move, memberVersion } = createSharingFixture();
const root = '/api/employees';
const unresolved = { inFlight: 'unverified', handover: 'unverified' };
const paused = { from: 'active', to: 'paused', revokedSessions: 0 };
const resumed = { from: 'paused', to: 'active', revokedSessions: 0 };
const denied = (status, code) => error => {
  assert.ok(error instanceof OrganizationError);
  assert.equal(error.getStatus(), status);
  assert.deepEqual(error.getResponse(), { error: { code } });
  return true;
};
const forbidden = denied(403, 'EMPLOYEE_MANAGEMENT_DENIED');
const expired = denied(401, 'AUTH_REQUIRED');
let app, tenantWriter;

before(async () => {
  ({ app, tenantWriter } = await prepare());
});

function instance(f, db) {
  const events = [];
  const realtime = {
    disconnectWorkspaceAccess() { events.push('workspace'); },
    disconnectSessions(rows) { events.push(rows.length); },
  };
  const employees = new EmployeesController(db, new EmployeeNotification(), new IdempotencyService(db),
    new AuthThrottleService(db, f.config), realtime, f.config);
  return { ...f, employees, events, service: new EmployeeOrganizationService(db, f.config, realtime) };
}

const setup = async () => instance(await workplace(), app);

async function statusCommand(f, action, who = f.leader, person = f.wang, extra = {}) {
  const { data } = await f.employees.list(await request(f, who, root));
  const id = person.membershipId;
  const { statusVersion } = data.employees.find(row => row.id === id);
  return { id, action, ...command({ statusVersion, ...extra }) };
}

async function submit(f, cmd, who = f.leader) {
  const { id, action, ...body } = cmd;
  const req = await request(f, who, root + '/' + id + '/' + action, 'POST', body);
  const receipt = await f.employees[action](req, id, body);
  assert.deepEqual(receipt, { data: { id, notification: 'none' } });
  return cmd;
}

async function change(f, action, who, person, extra) {
  return submit(f, await statusCommand(f, action, who, person, extra), who);
}

async function context(f, who = f.leader) {
  return (await request(f, who, root + '/organization')).tenant;
}

async function scope(f, action, person = f.wang) {
  const managerId = f.zhou.membershipId;
  const body = command({ membershipId: person.membershipId, version: await memberVersion(f, person),
    managerVersion: await memberVersion(f, f.zhou) });
  const req = await request(f, f.leader, root + '/organization/managers/' + managerId + '/' + action, 'POST', body);
  await f.organization[action](req, managerId, body);
}

// Compare the complete allowlist without printing unexpected private fields.
async function review(f, who, cmd, expected) {
  const start = Date.now();
  const result = await f.service.reviewOperation(who, cmd);
  const time = Date.parse(result.checkedAt);
  assert.ok(time >= start && time <= Date.now(), 'the review needs its own current timestamp');
  assert.equal(result.checkedAt, new Date(time).toISOString());
  const wanted = { ...expected, checkedAt: result.checkedAt, ...unresolved };
  assert.deepEqual(Object.keys(result).sort(), Object.keys(wanted).sort());
  for (const key of Object.keys(wanted)) {
    assert.ok(isDeepStrictEqual(result[key], wanted[key]), 'unexpected review field: ' + key);
  }
}

const unverified = (f, who, cmd) => review(f, who, cmd, { decision: 'unverified' });

async function recorded(f, who, cmd, transition, status, pause, latestTransfer = null) {
  // Preserve the pre-review request format independently of the shared helper.
  const fingerprint = new IdempotencyService(app).requestHash([f.ws, who.userId, cmd.action, cmd.requestId,
    cmd.id, cmd.statusVersion, cmd.reason, ...(cmd.action === 'assign' ? [cmd.position, cmd.name] : [])]);
  const [row] = await scoped(f.ws, () => query(`SELECT o.created_at,o.actor_id,m.personal_authority_after,
      o.fingerprint=$5 AS original,m.status AS current_status
    FROM employee_operation o JOIN membership m ON (m.workspace_id,m.id)=(o.workspace_id,o.membership_id)
    JOIN membership actor ON actor.workspace_id=o.workspace_id AND actor.id=o.actor_id
    WHERE o.workspace_id=$1 AND o.request_id=$2 AND m.id=$3 AND o.action=$4 AND actor.user_id=$6`,
  [f.ws, cmd.requestId, cmd.id, cmd.action, fingerprint, who.userId]));
  assert.ok(row);
  assert.equal(row.original, true);
  assert.equal(row.current_status, status);
  await review(f, who, cmd, {
    decision: 'recorded', workspaceId: f.ws, requestId: cmd.requestId, membershipId: cmd.id,
    actorMembershipId: row.actor_id, action: cmd.action, recordedAt: row.created_at.toISOString(), transition,
    current: { status, pause, latestTransfer, authorityChangedAt: row.personal_authority_after?.toISOString() ?? null },
  });
}

// Observe row versions as well as counts. Overwriting the original row should
// fail even if the number of operations and audits is unchanged.
const snapshot = f => scoped(f.ws, () => query(`SELECT
  (SELECT array_agg(xmin::text ORDER BY request_id) FROM employee_operation WHERE workspace_id=$1) AS operations,
  (SELECT array_agg(xmin::text ORDER BY id) FROM audit_log WHERE workspace_id=$1) AS audits,
  (SELECT array_agg(xmin::text ORDER BY id) FROM membership WHERE workspace_id=$1) AS members,
  (SELECT array_agg(xmin::text ORDER BY id) FROM session WHERE workspace_id=$1) AS sessions`, [f.ws]));

async function secondApp(t) {
  assert.ok(tenantWriter.host.startsWith('/'));
  const other = new PrismaService({ enforcePrincipal: true,
    datasourceUrl: 'postgresql://gain_saas_app@localhost/employee_fixture?connection_limit=2&host='
      + encodeURIComponent(tenantWriter.host) });
  t.after(() => other.$disconnect());
  await other.onModuleInit();
  const clients = await Promise.all([app, other].map(async db => {
    const [row] = await db.$queryRaw`SELECT pg_backend_pid() AS pid,
      (inet_server_addr() IS NULL AND current_user='gain_saas_app' AND session_user=current_user
       AND NOT r.rolsuper AND NOT r.rolbypassrls AND c.relowner<>r.oid AND c.relforcerowsecurity) AS isolated
      FROM pg_roles r,pg_class c WHERE r.rolname=current_user AND c.oid='employee_operation'::regclass`;
    assert.equal(row.isolated, true);
    return row.pid;
  }));
  assert.notEqual(clients[0], clients[1]);
  return other;
}

test('two application instances see one committed pause and no inferred work or handover', async t => {
  const f = await setup();
  const second = instance(f, await secondApp(t));
  const logins = [await f.login(f.wang), await f.login(f.wang)];
  const colleague = await f.login(f.li);
  const cmd = await statusCommand(f, 'pause');
  const who = await context(f);
  await unverified(second, who, cmd);
  await Promise.all([submit(f, cmd), submit(second, cmd)]);
  for (const login of logins) assert.ok((await f.sessions.verify(login.token)) === null);
  assert.ok(await f.sessions.verify(colleague.token));
  const [state] = await snapshot(f);
  assert.equal(state.operations.length, 4); // three synthetic openings and the one pause
  assert.equal(state.audits.length, 1);
  const events = [...f.events, ...second.events];
  assert.deepEqual(events, ['workspace', 2]);
  for (const client of [second, f, second]) {
    await recorded(client, who, cmd, { ...paused, revokedSessions: 2 }, 'paused', 'original');
  }
  assert.deepEqual(await snapshot(f), [state]);
  assert.deepEqual([...f.events, ...second.events], events);
});

test('an interruption after the pause audit insert rolls the whole transaction back', async t => {
  const f = await setup(), writer = await secondApp(t);
  const login = await f.login(f.wang), who = await context(f);
  const cmd = await statusCommand(f, 'pause'), before = await snapshot(f);
  const interrupted = new Error('synthetic interruption before commit');
  const fault = instance(f, new Proxy(writer, {
    get(target, property) {
      if (property !== 'withWorkspace') return target[property];
      return (ws, work, options) => target.withWorkspace(ws, async tx => {
        await work(tx);
        // Observe all four effects in the same live transaction before aborting.
        const [row] = await tx.$queryRaw`SELECT count(*)::int AS effects
          FROM employee_operation o JOIN membership m ON (m.workspace_id,m.id)=(o.workspace_id,o.membership_id)
          JOIN session s ON s.workspace_id=m.workspace_id AND s.subject_id=m.user_id::text
          JOIN audit_log a ON a.workspace_id=m.workspace_id AND a.target=m.id::text
            AND a.detail->>'requestId'=o.request_id::text AND a.action='enterprise.employee.paused'
          WHERE o.workspace_id=${ws}::uuid AND o.request_id=${cmd.requestId}::uuid AND o.action='pause'
            AND m.status='paused' AND m.pause_request_id=o.request_id AND s.revoked_at IS NOT NULL`;
        assert.equal(row.effects, 1);
        throw interrupted;
      }, options);
    },
  }));
  await assert.rejects(submit(fault, cmd), error => error === interrupted);
  await unverified(f, who, cmd);
  assert.ok(await f.sessions.verify(login.token));
  assert.deepEqual(await snapshot(f), before);
  assert.deepEqual(await scoped(f.ws, () => query('SELECT status,pause_request_id FROM membership WHERE id=$1',
    [cmd.id])), [{ status: 'active', pause_request_id: null }]);
  assert.deepEqual(fault.events, []);
  await submit(f, cmd);
  await recorded(f, who, cmd, { ...paused, revokedSessions: 1 }, 'paused', 'original');
  assert.ok((await f.sessions.verify(login.token)) === null);
  assert.deepEqual(f.events, ['workspace', 1]);
});

test('a lost application response after commit allows authorized replay without a second pause', async t => {
  const f = await setup(), writer = instance(f, await secondApp(t));
  await scope(f, 'grant');
  const login = await f.login(f.wang), who = await context(f, f.manager);
  const cmd = await statusCommand(f, 'pause', f.manager), [before] = await snapshot(f);
  // Drop only the application response, after the real controller completed.
  // No HTTP transport or network failure is simulated here.
  const lost = new Error('synthetic response loss after commit');
  await assert.rejects(submit(writer, cmd, f.manager).then(() => { throw lost; }), error => error === lost);
  const [committed] = await snapshot(f);
  assert.equal(committed.operations.length, before.operations.length + 1);
  assert.equal(committed.audits.length, before.audits.length + 1);
  assert.ok((await f.sessions.verify(login.token)) === null);
  await recorded(f, who, cmd, { ...paused, revokedSessions: 1 }, 'paused', 'original');
  await submit(f, cmd, f.manager);
  await assert.rejects(submit(f, { ...cmd, reason: 'changed' }, f.manager), error =>
    error.getStatus() === 409 && error.getResponse().error.code === 'REQUEST_CONFLICT');
  assert.deepEqual(await snapshot(f), [committed]);
  await scope(f, 'revoke');
  const afterRevoke = await snapshot(f);
  await assert.rejects(submit(writer, cmd, f.manager), forbidden);
  await assert.rejects(f.service.reviewOperation(who, cmd), forbidden);
  assert.deepEqual(await snapshot(f), afterRevoke);
  assert.deepEqual(writer.events, ['workspace', 1]);
  assert.deepEqual(f.events, []);
});

test('an old pause and resume report their own transition beside the current appointment', async () => {
  const f = await setup(), who = await context(f);
  const first = await change(f, 'pause');
  const resume = await change(f, 'resume');
  await recorded(f, who, first, paused, 'active', 'none');
  await recorded(f, who, resume, resumed, 'active', 'none');
  const login = await f.login(f.wang);
  await submit(f, first);
  assert.ok(await f.sessions.verify(login.token));
  const next = await change(f, 'pause');
  await recorded(f, who, first, paused, 'paused', 'other');
  await recorded(f, who, resume, resumed, 'paused', 'other');
  await recorded(f, who, next, { ...paused, revokedSessions: 1 }, 'paused', 'original');
});

test('a review only describes the latest matching transfer, including department-only moves', async () => {
  const f = await setup(), who = await context(f);
  const first = await change(f, 'pause');
  await change(f, 'resume');
  const east = await department(f), west = await department(f, 'West');
  for (const [position, unit, kind] of [
    ['sales', east, 'department'], ['sales', west, 'department'],
    ['supervisor', west, 'position'], ['sales', null, 'both'],
  ]) {
    const login = await f.login(f.wang);
    await move(f, f.wang, position, unit);
    await recorded(f, who, first, paused, 'active', 'none', kind);
    assert.ok((await f.sessions.verify(login.token)) === null);
  }
  const latest = await change(f, 'pause');
  await recorded(f, who, latest, paused, 'paused', 'original', 'both');
  const removed = await scoped(f.ws, () => query(`DELETE FROM audit_log a
    USING employee_organization_member om
    WHERE a.workspace_id=om.workspace_id AND a.detail->>'requestId'=om.request_id::text
      AND a.action='enterprise.organization.transfer' AND om.membership_id=$1 RETURNING a.id`, [latest.id]));
  assert.equal(removed.length, 1);
  await recorded(f, who, latest, paused, 'paused', 'original', 'unverified');
});

test('unknown and conflicting receipts give the same minimal answer even for another authorized actor', async () => {
  const f = await setup();
  await scope(f, 'grant');
  const who = await context(f);
  const cmd = await change(f, 'pause');
  const [opening] = await scoped(f.ws, () => query(`SELECT request_id FROM employee_operation
    WHERE workspace_id=$1 AND membership_id=$2 AND action='create'`, [f.ws, cmd.id]));
  const before = await snapshot(f);
  await assert.rejects(submit(f, { ...cmd, reason: 'different' }), error =>
    error.getStatus() === 409 && error.getResponse().error.code === 'REQUEST_CONFLICT');
  for (const patch of [
    { requestId: randomUUID() }, { requestId: opening.request_id }, { id: f.li.membershipId },
    { action: 'resume' }, { reason: 'different' }, { statusVersion: '0'.repeat(64) },
  ]) await unverified(f, who, { ...cmd, ...patch });
  await unverified(f, await context(f, f.manager), cmd);
  await recorded(f, who, cmd, paused, 'paused', 'original');
  assert.deepEqual(await snapshot(f), before);
});

async function claimRequest(f, cmd, unit) {
  // The real writers reject a collision. Seed contradictory legacy evidence
  // separately to prove that an otherwise exact match cannot override it.
  await scoped(f.ws, () => query(`INSERT INTO employee_organization_decision
    (workspace_id,request_id,action,actor_id,fingerprint,department_id)
    VALUES ($1,$2,'disableDepartment',$3,repeat('0',64),$4)`, [f.ws, cmd.requestId, f.chen.membershipId, unit]));
}

test('a request claimed by both employee and organization decisions stays unverified', async () => {
  const f = await setup(), who = await context(f);
  const cmd = await change(f, 'pause');
  const unit = await department(f);
  await recorded(f, who, cmd, paused, 'paused', 'original');
  await claimRequest(f, cmd, unit);
  await unverified(f, who, cmd);
});

test('disabling the target account permits pause replay but closes the organization review', async () => {
  const f = await setup(), who = await context(f), cmd = await change(f, 'pause');
  await scoped(f.ws, () => query("UPDATE users SET status='disabled' WHERE id=$1", [f.wang.userId]));
  const before = await snapshot(f);
  await submit(f, cmd);
  await assert.rejects(f.service.reviewOperation(who, cmd), forbidden);
  assert.deepEqual(await snapshot(f), before);
});

for (const limit of [1, null]) {
  test(`seat limit ${limit} allows emergency pause and replay but blocks review and resume`, async () => {
    const f = await setup(), who = await context(f);
    const setLimit = value => scoped(f.ws, () => query(
      'UPDATE workspace_employee_policy SET seat_limit=$2 WHERE workspace_id=$1', [f.ws, value]));
    await setLimit(limit);
    const cmd = await change(f, 'pause'), state = await snapshot(f);
    await submit(f, cmd);
    await assert.rejects(f.service.reviewOperation(who, cmd), denied(403, 'COMPANY_ACCESS_PENDING'));
    await assert.rejects(change(f, 'resume'), error => error.getStatus() === 409 &&
      error.getResponse().error.code === (limit === null ? 'SEATS_UNCONFIRMED' : 'SEAT_LIMIT_REACHED'));
    assert.deepEqual(await snapshot(f), state);
    await setLimit(6);
    await recorded(f, who, cmd, paused, 'paused', 'original');
  });
}

test('removing the entire policy also denies the original pause replay', async () => {
  const f = await setup(), who = await context(f), cmd = await change(f, 'pause');
  await scoped(f.ws, () => query('DELETE FROM workspace_employee_policy WHERE workspace_id=$1', [f.ws]));
  await assert.rejects(submit(f, cmd), error =>
    error.getStatus() === 403 && error.getResponse().error.code === 'COMPANY_ACCESS_PENDING');
  await assert.rejects(f.service.reviewOperation(who, cmd), denied(403, 'COMPANY_ACCESS_PENDING'));
});

test('the original manager needs current authority over this specific employee', async () => {
  const f = await setup();
  await scope(f, 'grant');
  await scope(f, 'grant', f.li);
  const who = await context(f, f.manager);
  const cmd = await change(f, 'pause', f.manager);
  await recorded(f, who, cmd, paused, 'paused', 'original');
  await unverified(f, await context(f), cmd);
  await scope(f, 'revoke');
  await assert.rejects(f.service.reviewOperation(who, cmd), forbidden);
  await assert.rejects(f.service.reviewOperation(who, { ...cmd, requestId: randomUUID() }), forbidden);
  await change(f, 'resume');
  await scope(f, 'grant');
  await recorded(f, who, cmd, paused, 'active', 'none');
  await change(f, 'pause', f.leader, f.zhou);
  await assert.rejects(f.service.reviewOperation(who, cmd), denied(403, 'COMPANY_ACCESS_PENDING'));
});

// Observe a real audit query without changing its arguments or results.
// The callback runs after the transaction has committed and released locks.
function observeAudit(reader, afterCommit) {
  return {
    async withWorkspace(ws, read, options) {
      const locks = [];
      const result = await reader.withWorkspace(ws, tx => read(new Proxy(tx, {
        get(target, property) {
          if (property !== '$queryRaw') return target[property];
          return async (...args) => {
            const rows = await target.$queryRaw(...args);
            const sql = args[0].strings ?? args[0];
            if (/\bFROM\s+(?:public\.)?audit_log\b/iu.test(sql.join(' '))) {
              const [lock] = await target.$queryRaw`SELECT EXISTS (SELECT FROM pg_locks
                WHERE pid=pg_backend_pid() AND locktype='advisory' AND granted AND objsubid=2
                  AND classid=hashtext('workspace-membership')::oid AND objid=hashtext(${ws}::text)::oid) AS held`;
              locks.push(lock.held);
            }
            return rows;
          };
        },
      })), options);
      if (locks.length) await afterCommit(locks);
      return result;
    },
  };
}

test('audit reads skip unknown requests and leave the workspace available for employee changes', async () => {
  const f = await setup(), who = await context(f);
  await move(f, f.wang, 'supervisor', null);
  const cmd = await change(f, 'pause');
  const locks = [];
  const db = observeAudit(app, observed => locks.push(...observed));
  const subject = instance(f, db);
  await unverified(subject, who, { ...cmd, requestId: randomUUID() });
  assert.equal(locks.length, 0);
  await recorded(subject, who, cmd, paused, 'paused', 'original', 'position');
  assert.ok(locks.length > 0);
  assert.ok(locks.every(held => !held), 'an optional audit read held the membership lock');
});

test('revocation after the audit read on a different client prevents release of the review', async t => {
  const f = await setup(), reader = await secondApp(t);
  await scope(f, 'grant');
  const who = await context(f, f.manager);
  const cmd = await change(f, 'pause', f.manager);
  await recorded(f, who, cmd, paused, 'paused', 'original');
  let revoked = false;
  const db = observeAudit(reader, async () => {
    if (revoked) return;
    await scope(f, 'revoke');
    revoked = true;
  });
  const service = new EmployeeOrganizationService(db, f.config, {});
  const outcome = await service.reviewOperation(who, cmd).then(() => null, error => error);
  assert.equal(revoked, true);
  assert.ok(outcome, 'the review was returned after the current grant was revoked');
  forbidden(outcome);
  await assert.rejects(f.service.reviewOperation(who, cmd), forbidden);
});

for (const event of ['receipt rewrite', 'organization claim', 'session expiry']) {
  test(`${event} after the audit read prevents release of the previous decision`, async () => {
    const f = await setup(), who = await context(f), cmd = await change(f, 'pause');
    const unit = event === 'organization claim' ? await department(f) : null;
    let changed = false;
    const db = observeAudit(app, async () => {
      if (event === 'organization claim') await claimRequest(f, cmd, unit);
      if (event === 'receipt rewrite') {
        const [before] = await snapshot(f);
        await scoped(f.ws, () => query(`UPDATE employee_operation SET notification=notification
          WHERE workspace_id=$1 AND request_id=$2`, [f.ws, cmd.requestId]));
        assert.notDeepEqual((await snapshot(f))[0].operations, before.operations);
      }
      if (event === 'session expiry') await scoped(f.ws, () => query(`UPDATE session
        SET expires_at=now()-interval '1 second' WHERE workspace_id=$1 AND jti=$2`, [f.ws, who.jti]));
      changed = true;
    });
    const subject = instance(f, db);
    if (event === 'session expiry') await assert.rejects(subject.service.reviewOperation(who, cmd), expired);
    else await unverified(subject, who, cmd);
    assert.equal(changed, true);
  });
}

test('a new owner reauthorizing the original manager cannot bridge a review in progress', async () => {
  const f = await setup();
  await move(f, f.li, 'admin', null);
  await scope(f, 'grant');
  const who = await context(f, f.manager), cmd = await change(f, 'pause', f.manager);
  await change(f, 'resume', f.manager);
  const db = observeAudit(app, async () => {
    const leader = await recover({ ...f, zhou: { ...f.li, role: 'admin' } });
    await scope({ ...f, leader }, 'grant');
  });
  await unverified(instance(f, db), who, cmd);
  await recorded(f, who, cmd, paused, 'active', 'none');
});

test('a concurrent resume changes the final state without changing the original pause transition', async t => {
  const f = await setup(), reader = await secondApp(t);
  const who = await context(f), cmd = await change(f, 'pause');
  let restored = false;
  const db = observeAudit(reader, async () => {
    if (restored) return;
    await change(f, 'resume');
    restored = true;
  });
  const result = await new EmployeeOrganizationService(db, f.config, {}).reviewOperation(who, cmd);
  assert.equal(restored, true);
  const [current] = await scoped(f.ws, () => query(`SELECT status,pause_request_id,personal_authority_after
    FROM membership WHERE workspace_id=$1 AND id=$2`, [f.ws, cmd.id]));
  assert.equal(current.status, 'active');
  assert.equal(current.pause_request_id, null);
  assert.ok(isDeepStrictEqual(result.transition, paused));
  assert.ok(isDeepStrictEqual(result.current, { status: 'active', pause: 'none', latestTransfer: null,
    authorityChangedAt: current.personal_authority_after.toISOString() }), 'review returned the pre-resume state');
});

test('a new transfer between reads cannot inherit the previous transfer audit', async t => {
  const f = await setup(), reader = await secondApp(t);
  const who = await context(f), cmd = await change(f, 'pause');
  await change(f, 'resume');
  const unit = await department(f);
  await move(f, f.wang, 'supervisor', null);
  await recorded(f, who, cmd, paused, 'active', 'none', 'position');
  let moved = false;
  const db = observeAudit(reader, async () => {
    if (moved) return;
    await move(f, f.wang, 'supervisor', unit);
    moved = true;
  });
  const result = await new EmployeeOrganizationService(db, f.config, {}).reviewOperation(who, cmd);
  assert.equal(moved, true);
  assert.equal(result.decision, 'recorded');
  assert.equal(result.current.latestTransfer, 'unverified');
  await recorded(f, who, cmd, paused, 'active', 'none', 'department');
});

test('cross-company, self, disabled rollout, expired and revoked sessions cannot review a receipt', async () => {
  const f = await setup(), b = await setup();
  const cmd = await change(f, 'pause');
  const who = await context(f), other = await context(b);
  await assert.rejects(b.service.reviewOperation(other, cmd), forbidden);
  await assert.rejects(f.service.reviewOperation(who, { ...cmd, id: f.chen.membershipId }), forbidden);
  const duplicate = await change(b, 'pause', b.leader, b.wang, { requestId: cmd.requestId });
  await recorded(b, other, duplicate, paused, 'paused', 'original');
  await recorded(f, who, cmd, paused, 'paused', 'original');
  await unverified(b, other, { ...cmd, id: b.wang.membershipId });
  const closed = new EmployeeOrganizationService(app, { ...f.config, EMPLOYEE_ORGANIZATION_WORKSPACES: [] }, {});
  await assert.rejects(closed.reviewOperation(who, cmd), denied(403, 'COMPANY_ACCESS_PENDING'));
  await assert.rejects(f.service.reviewOperation({ ...who, initialExp: 1 }, cmd), expired);
  await f.sessions.revoke(who.jti);
  await assert.rejects(f.service.reviewOperation(who, cmd), expired);
  await recorded(f, await context(f, await f.login(f.chen)), cmd, paused, 'paused', 'original');
});

test('invalid commands are rejected before any lookup can become a receipt', async () => {
  const f = await setup(), who = await context(f);
  const cmd = await change(f, 'pause');
  for (const patch of [
    { id: 'bad' }, { requestId: 'bad' }, { action: 'transfer' }, { statusVersion: '123' },
    { reason: ' ' }, { reason: 'a\u0000b' }, { reason: 'x'.repeat(201) }, { action: 'assign' },
    { action: 'assign', name: 'Test', position: 'owner' }, { actorMembershipId: f.chen.membershipId },
  ]) await assert.rejects(f.service.reviewOperation(who, { ...cmd, ...patch }), denied(400, 'VALIDATION_ERROR'));
});

for (const position of [null, 'owner']) {
  test(`equal but invalid pause audit positions (${position}) are not corroboration`, async () => {
    const f = await setup(), who = await context(f), cmd = await change(f, 'pause');
    const changed = await scoped(f.ws, () => query(`UPDATE audit_log SET detail=detail || $3::jsonb
      WHERE workspace_id=$1 AND detail->>'requestId'=$2 RETURNING id`,
    [f.ws, cmd.requestId, { position, previousPosition: position }]));
    assert.equal(changed.length, 1);
    await recorded(f, who, cmd, null, 'paused', 'original');
  });
}

for (const collision of ['pause', 'transfer']) {
  test(`a successful grant audit conflicts with a ${collision} sharing its request ID`, async () => {
    const f = await setup(), who = await context(f);
    await scope(f, 'grant', f.li);
    await move(f, f.wang, 'supervisor', null);
    const cmd = await change(f, 'pause');
    const [{ request_id: transfer }] = await scoped(f.ws, () => query(`SELECT request_id
      FROM employee_organization_member WHERE workspace_id=$1 AND membership_id=$2`, [f.ws, cmd.id]));
    const requestId = collision === 'pause' ? cmd.requestId : transfer;
    // Failed attempts and delivery notifications do not claim a successful decision.
    await scoped(f.ws, () => query(`INSERT INTO audit_log(id,realm,actor_id,workspace_id,action,target,detail)
      VALUES (gen_random_uuid(),'tenant',$2,$1,'enterprise.employee.conflict',NULL,$3),
             (gen_random_uuid(),'tenant',$2,$1,'enterprise.employee.notification',$4,$5)`,
    [f.ws, f.chen.userId, { requestId, actorMembershipId: f.chen.membershipId },
      cmd.id, { requestId, notification: 'failed' }]));
    await recorded(f, who, cmd, paused, 'paused', 'original', 'position');
    const changed = await scoped(f.ws, () => query(`UPDATE audit_log
      SET detail=jsonb_set(detail,'{requestId}',to_jsonb($2::text))
      WHERE workspace_id=$1 AND action='enterprise.organization.grantScope' RETURNING id`, [f.ws, requestId]));
    assert.equal(changed.length, 1);
    await recorded(f, who, cmd, collision === 'pause' ? null : paused, 'paused', 'original',
      collision === 'transfer' ? 'unverified' : 'position');
  });
}

test('missing, contradictory and duplicate audit rows cannot prove a zero-session transition', async () => {
  const f = await setup(), who = await context(f);
  await f.login(f.wang);
  const cmd = await change(f, 'pause');
  const [original] = await scoped(f.ws, () => query(`SELECT id,actor_id=$3 AS actor,
    detail->>'actorMembershipId'=$4 AS member,detail->>'reason'=$5 AS reason,
    detail->'revokedSessions' AS revoked,detail->>'from' AS prior,detail->>'to' AS next
    FROM audit_log WHERE realm='tenant' AND workspace_id=$1 AND target=$2
      AND action='enterprise.employee.paused' AND detail->>'requestId'=$6`,
  [f.ws, cmd.id, f.chen.userId, f.chen.membershipId, cmd.reason, cmd.requestId]));
  assert.deepEqual(original, { id: original.id, actor: true, member: true, reason: true,
    revoked: 1, prior: 'active', next: 'paused' });
  const missing = () => recorded(f, who, cmd, null, 'paused', 'original');
  const present = () => recorded(f, who, cmd, { ...paused, revokedSessions: 1 }, 'paused', 'original');
  await present();
  const [copy] = await scoped(f.ws, () => query(`INSERT INTO audit_log(id,realm,actor_id,workspace_id,action,target,detail,at)
    SELECT gen_random_uuid(),realm,actor_id,workspace_id,action,target,detail,at FROM audit_log WHERE id=$1 RETURNING id`,
  [original.id]));
  await missing();
  await scoped(f.ws, () => query('DELETE FROM audit_log WHERE id=$1', [copy.id]));
  await present();
  for (const patch of [
    { reason: 'different' }, { actorMembershipId: f.zhou.membershipId }, { from: 'paused' }, { to: 'active' },
    { revokedSessions: -1 }, { revokedSessions: '0' }, { revokedSessions: null }, { revokedSessions: 0.5 },
  ]) {
    await scoped(f.ws, () => query(`UPDATE audit_log SET detail=detail || $2::jsonb WHERE id=$1`,
      [original.id, { reason: cmd.reason, actorMembershipId: f.chen.membershipId,
        from: 'active', to: 'paused', revokedSessions: 1, ...patch }]));
    await missing();
  }
  await scoped(f.ws, () => query('DELETE FROM audit_log WHERE id=$1', [original.id]));
  await missing();
});

for (const conflict of ['actor', 'target']) {
  test(`a second employee audit for the same company and request with another ${conflict} is ambiguous`, async () => {
    const f = await setup(), who = await context(f);
    const cmd = await change(f, 'pause');
    await recorded(f, who, cmd, paused, 'paused', 'original');
    const actor = conflict === 'actor' ? f.zhou : f.chen;
    const target = conflict === 'target' ? f.li : f.wang;
    const inserted = await scoped(f.ws, () => query(`INSERT INTO audit_log(id,realm,actor_id,workspace_id,action,target,detail,at)
      SELECT gen_random_uuid(),realm,$3,workspace_id,action,$4,
        jsonb_set(detail,'{actorMembershipId}',to_jsonb($5::text)),at
      FROM audit_log WHERE workspace_id=$1 AND detail->>'requestId'=$2
        AND action='enterprise.employee.paused' RETURNING id`,
    [f.ws, cmd.requestId, actor.userId, target.membershipId, actor.membershipId]));
    assert.equal(inserted.length, 1);
    assert.equal((await snapshot(f))[0].audits.length, 2);
    await recorded(f, who, cmd, null, 'paused', 'original');
  });
}

test('an absent pause pointer or mismatched subject binding cannot establish the current pause', async () => {
  const f = await setup(), who = await context(f);
  const cmd = await change(f, 'pause');
  await scoped(f.ws, () => query('UPDATE membership SET pause_request_id=NULL WHERE id=$1', [cmd.id]));
  await recorded(f, who, cmd, paused, 'paused', 'unverified');
  await scoped(f.ws, async () => {
    await query('UPDATE membership SET pause_request_id=$2 WHERE id=$1', [cmd.id, cmd.requestId]);
    await query(`UPDATE employee_operation SET subject_binding=repeat('0',64)
      WHERE workspace_id=$1 AND request_id=$2`, [f.ws, cmd.requestId]);
  });
  await recorded(f, who, cmd, paused, 'paused', 'unverified');
});

for (const problem of ['missing record', 'another employee', 'resume', 'wrong binding']) {
  test(`a different pause pointer cannot prove another pause with ${problem}`, async () => {
    const f = await setup(), who = await context(f);
    const cmd = await change(f, 'pause');
    const resume = await change(f, 'resume');
    const next = await change(f, 'pause');
    const other = await change(f, 'pause', f.leader, f.li);
    await recorded(f, who, cmd, paused, 'paused', 'other');
    if (problem === 'wrong binding') {
      await scoped(f.ws, () => query(`UPDATE employee_operation SET subject_binding=NULL
        WHERE workspace_id=$1 AND request_id=$2`, [f.ws, next.requestId]));
    } else {
      const pointer = problem === 'resume' ? resume.requestId
        : problem === 'another employee' ? other.requestId : randomUUID();
      await scoped(f.ws, () => query('UPDATE membership SET pause_request_id=$2 WHERE id=$1', [cmd.id, pointer]));
    }
    await recorded(f, who, cmd, paused, 'paused', 'unverified');
  });
}

test('a second transfer audit for another employee conflicts with the current transfer', async () => {
  const f = await setup(), who = await context(f);
  await move(f, f.wang, 'supervisor', null);
  const cmd = await change(f, 'pause');
  await recorded(f, who, cmd, paused, 'paused', 'original', 'position');
  const added = await scoped(f.ws, () => query(`INSERT INTO audit_log(id,realm,actor_id,workspace_id,action,target,detail,at)
    SELECT gen_random_uuid(),realm,actor_id,workspace_id,action,$3,
      jsonb_set(detail,'{membershipId}',to_jsonb($3::text)),at
    FROM audit_log WHERE workspace_id=$1 AND target=$2 AND action='enterprise.organization.transfer' RETURNING id`,
  [f.ws, cmd.id, f.li.membershipId]));
  assert.equal(added.length, 1);
  await recorded(f, who, cmd, paused, 'paused', 'original', 'unverified');
});

test('a terminal appointment cannot be queried through a new employment of the same person', async () => {
  const f = await setup(), b = await setup();
  const who = await context(f);
  const cmd = await change(f, 'pause');
  await scoped(f.ws, () => query("UPDATE membership SET status='departed' WHERE id=$1", [cmd.id]));
  await assert.rejects(f.service.reviewOperation(who, cmd), forbidden);
  const member = randomUUID(), opening = randomUUID();
  const fingerprint = new IdempotencyService(app).requestHash([b.ws, b.chen.userId, 'create', opening,
    'Employee', f.wang.userId + '@example.invalid', 'sales']);
  await scoped(b.ws, async () => {
    await query(`INSERT INTO membership(id,user_id,workspace_id,role,status,employee_name,position)
      VALUES ($1,$2,$3,'member','active','Employee','sales')`, [member, f.wang.userId, b.ws]);
    await query(`INSERT INTO employee_operation(workspace_id,request_id,actor_id,membership_id,action,
      fingerprint,notification) VALUES ($1,$2,$3,$4,'create',$5,'unavailable')`,
    [b.ws, opening, b.chen.membershipId, member, fingerprint]);
    await query(`INSERT INTO employee_activation(workspace_id,membership_id,user_id,request_id,activated_at)
      VALUES ($1,$2,$3,$4,now())`, [b.ws, member, f.wang.userId, opening]);
  });
  const other = await context(b);
  await unverified(b, other, { ...cmd, id: member });
  await assert.rejects(f.service.reviewOperation(who, cmd), forbidden);
  const next = await change(b, 'pause', b.leader, { membershipId: member });
  await recorded(b, other, next, paused, 'paused', 'original');
});

// Synthetic prerequisite for assign. Retain the original activation and add
// a separate completed recovery, respecting the deferred receipt constraint.
async function recover(f) {
  const ref = randomUUID(), intake = randomUUID(), reviewer = randomUUID();
  await scoped(f.ws, async () => {
    await tenantWriter.query("SELECT set_config('app.intake_request',$1,true)", [intake]);
    await tenantWriter.query(`INSERT INTO enterprise_application(reference,request_id,payload)
      VALUES ($1,$2,'fixture')`, [ref, intake]);
  }, tenantWriter);
  await scoped(f.ws, async () => {
    await query(`UPDATE admin_application_review SET stage='approved',kind='recovery',version=4,
      handler_id=gen_random_uuid(),handler_revision='fixture',evidence='fixture',subject_key=$2,
      target_workspace_id=$3,target_revision=$4 WHERE reference=$1`, [ref, randomUUID(), f.ws, randomUUID()]);
    await query(`INSERT INTO enterprise_execution_clearance(reference,review_version,service_reference,expires_at)
      VALUES ($1,4,$2,now()+interval '1 hour')`, [ref, randomUUID()]);
    await query("UPDATE membership SET role='member',status='paused' WHERE id=$1", [f.chen.membershipId]);
    await query('UPDATE enterprise SET owner_membership_id=$2 WHERE workspace_id=$1', [f.ws, f.zhou.membershipId]);
    await query(`UPDATE session SET revoked_at=now() WHERE workspace_id=$1 AND realm='tenant'
      AND subject_id IN ($2,$3)`, [f.ws, f.chen.userId, f.zhou.userId]);
    await query(`UPDATE enterprise_execution_clearance SET executed_at=clock_timestamp(),executed_by=$2,
      workspace_id=$3,previous_owner_id=$4,owner_id=$5 WHERE reference=$1`,
    [ref, reviewer, f.ws, f.chen.membershipId, f.zhou.membershipId]);
    await query('UPDATE admin_application_review SET version=5 WHERE reference=$1', [ref]);
    await query(`INSERT INTO admin_application_audit(reference,actor_id,action,version,request_id,content)
      VALUES ($1,$2,'execute',5,gen_random_uuid(),'enc:v2:fixture')`, [ref, reviewer]);
  });
  return f.login(f.zhou);
}

test('an assignment binds the exact appointment, name and position and does not itself resume access', async () => {
  const f = await setup(), owner = await recover(f);
  const who = await context(f, owner);
  const cmd = await change(f, 'assign', owner, f.chen, { name: 'Synthetic', position: 'sales' });
  const assigned = { from: 'paused', to: 'paused', revokedSessions: 0 };
  await recorded(f, who, cmd, assigned, 'paused', 'unverified');
  await unverified(f, who, { ...cmd, name: 'Different' });
  await unverified(f, who, { ...cmd, position: 'admin' });
  await change(f, 'resume', owner, f.chen);
  await recorded(f, who, cmd, assigned, 'active', 'none');
  assert.ok((await f.sessions.verify(f.leader.token)) === null);
});
