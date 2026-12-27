// E05-A2. A pause number identifies a position in one appointment's history.
// These checks never issue a stop request or infer permission from the number.
import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { before, test } from 'node:test';
import { migration } from './employee-postgres-fixture.mjs';
import { api, createSharingFixture } from './employee-sharing-fixture.mjs';

const { PrismaService } = api('./dist/shared/prisma.service.js');
const { SessionService } = api('./dist/tenant/session.service.js');
const { TenantGuard } = api('./dist/tenant/tenant.guard.js');
const { IdempotencyService } = api('./dist/shared/idempotency.service.js');
const { AuthThrottleService } = api('./dist/shared/auth-throttle.service.js');
const { EmployeeNotification, EmployeesController } = api('./dist/tenant/employees.controller.js');
const { prepareDatabase, company, scoped, query, request } = createSharingFixture();
const column = '20261227160000_employee_pause_boundary';
const lookup = '20261227160100_employee_pause_lookup';
const root = '/api/employees';
const unknown = { decision: 'unverified' };
const realtime = { disconnectSessions() {}, disconnectWorkspaceAccess() {} };
let app, hashes, tenantWriter, upgrade;

async function legacyWorkspace() {
  const ws = id();
  const [chen, wang, li] = ['admin', 'member', 'member'].map(role =>
    ({ workspaceId: ws, userId: id(), membershipId: id(), role }));
  await scoped(ws, async () => {
    await query(`INSERT INTO workspace(id,name,onboarding_company_id,onboarding_completed_at,updated_at)
      VALUES ($1,'Legacy',gen_random_uuid(),now(),now())`, [ws]);
    for (const p of [chen, wang, li]) {
      await query('INSERT INTO users(id,email,password_hash,updated_at) VALUES ($1,$2,$3,now())',
        [p.userId, p.userId + '@example.invalid', id()]);
      await query('INSERT INTO membership(id,user_id,workspace_id,role) VALUES ($1,$2,$3,$4)',
        [p.membershipId, p.userId, ws, p.role]);
    }
  });
  return { ws, chen, wang, li };
}

async function workspace(legacy = true) {
  const people = legacy ? await legacyWorkspace() : await company({ hashes });
  const config = {
    NODE_ENV: 'test', SESSION_SECRET: id() + id(), SESSION_TTL_MINUTES: 60,
    DISCOVERY_CONFIRMATION_ENABLED: true, DISCOVERY_DISPATCH_VERIFY_ENABLED: true,
    DISCOVERY_STRICT_WORKSPACES: [people.ws],
  };
  const sessions = new SessionService(config, app, realtime);
  const login = p => sessions.issue(p.userId, people.ws, p.role);
  return { ...people, config, login, leader: await login(people.chen), guard: new TenantGuard(sessions, app) };
}

function controller(f, db) {
  return new EmployeesController(db, new EmployeeNotification(), new IdempotencyService(db),
    new AuthThrottleService(db, f.config), realtime, f.config);
}

async function prepare(f, action = 'pause', requestId = id(), target = f.wang) {
  const { data } = await controller(f, app).list(await request(f, f.leader, root));
  const member = target.membershipId;
  const entry = data.employees.find(row => row.id === member);
  assert.ok(!('pauseOrdinal' in entry) && !('pause_ordinal' in entry));
  const body = { requestId, reason: 'Synthetic suspension boundary', statusVersion: entry.statusVersion };
  const url = root + '/' + member + '/' + action;
  const req = await request(f, f.leader, url, 'POST', body);
  const input = { workspaceId: f.ws, requestId };
  return { input, async submit(db = app, extra = {}) {
    const result = await controller(f, db)[action](req, member, { ...body, ...extra });
    assert.deepEqual(result, { data: { id: member, notification: 'none' } });
    return input;
  } };
}
const change = async (...args) => (await prepare(...args)).submit();
const read = (input, db = app) => api('./dist/tenant/employee-pause-boundary.js').readEmployeePauseBoundary(db, hashes, input);
const records = f => scoped(f.ws, () => query('SELECT request_id FROM employee_operation WHERE workspace_id=$1', [f.ws]));
async function record(f, input) {
  const [row] = await scoped(f.ws, () => query(`SELECT membership_id, action, pause_ordinal, subject_binding
    FROM employee_operation WHERE workspace_id=$1 AND request_id=$2`, [f.ws, input.requestId]));
  assert.ok(row, 'the requested decision must exist');
  return row;
}

async function expectBoundary(f, input, pauseOrdinal, p = f.wang) {
  const row = await record(f, input);
  assert.equal(row.membership_id, p.membershipId);
  assert.equal(row.action, 'pause');
  assert.equal(row.pause_ordinal, pauseOrdinal);
  assert.match(row.subject_binding, /^[0-9a-f]{64}$/);
  assert.deepEqual(await read(input), pauseOrdinal === null ? unknown : {
    decision: 'recorded', ...input, membershipId: p.membershipId, userId: p.userId,
    position: null, handoverRef: null, subjectBinding: row.subject_binding, pauseOrdinal,
  });
}

before(async () => {
  // Apply all preceding migrations, then exercise the same app on all three
  // schemas. The concurrent index must run in its own top-level statement.
  ({ app, tenantWriter } = await prepareDatabase(column));
  hashes = new IdempotencyService(app);
  const f = await workspace();
  const old = await change(f);
  await change(f, 'resume');
  await query(migration(column));
  const partial = await change(f);
  await change(f, 'resume');
  await query(migration(lookup));
  upgrade = { f, old, partial };
});

test('an old database and an incomplete migration both allow pauses without inventing history', async () => {
  const { f, old, partial } = upgrade;
  const current = await change(f);
  assert.equal((await record(f, current)).pause_ordinal, 3);
  await expectBoundary(f, old, null);
  await expectBoundary(f, partial, null);
  await expectBoundary(f, current, 3);
});

test('restoration and an unnumbered pause leave distinct boundaries 1, NULL, 3', async () => {
  const f = await workspace(), employee = await f.login(f.wang);
  const first = await prepare(f);
  const a = await first.submit();
  await assert.rejects(request(f, employee, '/api/auth/session'), e => e.getStatus() === 401);
  const resume = await change(f, 'resume');
  await first.submit();
  assert.deepEqual(await read(resume), unknown);
  assert.equal((await record(f, resume)).pause_ordinal, null);
  f.config.DISCOVERY_CONFIRMATION_ENABLED = false;
  const b = await change(f);
  await change(f, 'resume');
  f.config.DISCOVERY_CONFIRMATION_ENABLED = true;
  const c = await change(f);
  const other = await change(f, 'pause', id(), f.li);
  await expectBoundary(f, c, 3);
  await expectBoundary(f, a, 1);
  await expectBoundary(f, b, null);
  await expectBoundary(f, other, 1, f.li);
  assert.equal((await records(f)).length, 6);
});

test('only managed legacy workspaces use the ordinal, and callers cannot supply it', async () => {
  for (const config of [{ DISCOVERY_DISPATCH_VERIFY_ENABLED: false }, { DISCOVERY_STRICT_WORKSPACES: [id()] }]) {
    const f = await workspace();
    Object.assign(f.config, config);
    await expectBoundary(f, await change(f), null);
  }
  const company = await workspace(false);
  await expectBoundary(company, await change(company), null);
  const f = await workspace();
  const cmd = await prepare(f);
  await assert.rejects(cmd.submit(app, { pauseOrdinal: 1 }), e => e.getStatus() === 400);
  assert.deepEqual(await records(f), []);
});

test('the same request number in two workspaces has separate actors, subjects and history', async () => {
  const f = await workspace(), g = await workspace();
  const a = await change(f);
  assert.deepEqual(await read({ ...a, workspaceId: g.ws }), unknown);
  await change(g, 'pause');
  await change(g, 'resume');
  const b = await change(g, 'pause', a.requestId);
  await expectBoundary(f, a, 1);
  await expectBoundary(g, b, 2);
  for (const patch of [{ userId: f.wang.userId }, { membershipId: f.wang.membershipId },
    { pauseOrdinal: 1 }, { workspaceId: 'invalid' }, { requestId: id() }]) {
    assert.deepEqual(await read({ ...a, ...patch }), unknown);
  }

  const [rights] = await app.$queryRaw`SELECT current_user='gain_saas_app' AND current_user=session_user
    AND NOT r.rolsuper AND NOT r.rolbypassrls AND c.relowner<>r.oid AND c.relforcerowsecurity
    AND NOT has_table_privilege(c.oid,'DELETE') AND NOT has_column_privilege(c.oid,'pause_ordinal','UPDATE')
    AND has_column_privilege(c.oid,'notification','UPDATE') AS ok
    FROM pg_roles r, pg_class c WHERE r.rolname=current_user AND c.oid='employee_operation'::regclass`;
  assert.equal(rights.ok, true);
  const rows = await app.withWorkspace(f.ws, tx => tx.$queryRaw`SELECT workspace_id,pause_ordinal
    FROM employee_operation WHERE request_id=${a.requestId}::uuid`);
  assert.deepEqual(rows, [{ workspace_id: f.ws, pause_ordinal: 1 }]);
  await assert.rejects(scoped(f.ws, () => tenantWriter.query(
    'UPDATE employee_operation SET pause_ordinal=999 WHERE request_id=$1', [a.requestId]), tenantWriter),
  e => e.code === '42501');
});

test('a valid ordinal cannot substitute for a unique matching audit or an unchanged original subject', async () => {
  const f = await workspace(), input = await change(f);
  const [audit] = await scoped(f.ws, () => query(`SELECT id,detail,actor_id,target FROM audit_log
    WHERE action='enterprise.employee.paused' AND workspace_id=$1 AND detail->>'requestId'=$2`,
  [f.ws, input.requestId]));
  const { previousPosition, ...missingPosition } = audit.detail;
  assert.equal(previousPosition, null);
  for (const [actor, target, detail] of [
    [f.wang.userId, audit.target, audit.detail],
    [audit.actor_id, f.li.membershipId, audit.detail],
    [audit.actor_id, audit.target, { ...audit.detail, actorMembershipId: f.li.membershipId }],
    [audit.actor_id, audit.target, missingPosition],
    [audit.actor_id, audit.target, { ...audit.detail, to: 'active' }],
    [audit.actor_id, audit.target, { ...audit.detail, redacted: true }],
  ]) {
    await scoped(f.ws, () => query('UPDATE audit_log SET actor_id=$2,target=$3,detail=$4 WHERE id=$1',
      [audit.id, actor, target, detail]));
    assert.deepEqual(await read(input), unknown);
  }
  await scoped(f.ws, () => query('UPDATE audit_log SET detail=$2 WHERE id=$1', [audit.id, audit.detail]));
  await expectBoundary(f, input, 1);
  const [copy] = await scoped(f.ws, () => query(`INSERT INTO audit_log(id,realm,actor_id,workspace_id,action,target,detail)
    SELECT gen_random_uuid(),realm,actor_id,workspace_id,'enterprise.employee.resumed',target,detail
    FROM audit_log WHERE id=$1 RETURNING id`, [audit.id]));
  assert.deepEqual(await read(input), unknown);
  await scoped(f.ws, () => query("UPDATE audit_log SET action='enterprise.employee.notification' WHERE id=$1", [copy.id]));
  await expectBoundary(f, input, 1);
  await scoped(f.ws, () => query(`UPDATE employee_operation SET handover_ref=gen_random_uuid()
    WHERE workspace_id=$1 AND request_id=$2`, [f.ws, input.requestId]));
  assert.deepEqual(await read(input), unknown);
  await scoped(f.ws, () => query(`UPDATE employee_operation SET handover_ref=NULL,subject_binding=repeat('0',64)
    WHERE workspace_id=$1 AND request_id=$2`, [f.ws, input.requestId]));
  assert.deepEqual(await read(input), unknown);
});

test('a new appointment for the same user does not inherit an earlier company pause', async () => {
  const old = await workspace(), current = await workspace();
  const original = await change(old);
  await expectBoundary(old, original, 1);
  await scoped(old.ws, () => query("UPDATE membership SET status='departed' WHERE id=$1", [old.wang.membershipId]));
  const replacement = { ...old.wang, workspaceId: current.ws, membershipId: id() };
  await scoped(current.ws, () => query(`INSERT INTO membership(id,user_id,workspace_id,role)
    VALUES ($1,$2,$3,'member')`, [replacement.membershipId, replacement.userId, current.ws]));
  const next = await change(current, 'pause', original.requestId, replacement);
  await expectBoundary(current, next, 1, replacement);
  assert.deepEqual(await read(original), unknown);
});

test('a same-name index excluding unnumbered history cannot certify reads or issue a number', async () => {
  const f = await workspace(), first = await change(f);
  await change(f, 'resume');
  // Keep the real index in place under a different name during the fault.
  await query(`ALTER INDEX employee_operation_pause_lookup RENAME TO fixture_original_index;
    CREATE UNIQUE INDEX employee_operation_pause_lookup
      ON employee_operation(workspace_id,membership_id,pause_ordinal)
      WHERE action='pause' AND pause_ordinal IS NOT NULL`);
  try {
    assert.deepEqual(await read(first), unknown);
    await expectBoundary(f, await change(f), null);
  } finally {
    await query(`DROP INDEX employee_operation_pause_lookup;
      ALTER INDEX fixture_original_index RENAME TO employee_operation_pause_lookup`);
  }
  await expectBoundary(f, first, 1);
});

test('the database rejects conflicting ordinals and an ordinal on any non-pause action', async () => {
  const f = await workspace(), a = await change(f);
  const resumed = await change(f, 'resume');
  const b = await change(f);
  const stamp = (input, ordinal) => scoped(f.ws, () => query(`UPDATE employee_operation
    SET pause_ordinal=$3 WHERE workspace_id=$1 AND request_id=$2`, [f.ws, input.requestId, ordinal]));
  for (const [input, value] of [[resumed, 3], [a, 0], [b, -1]]) {
    await assert.rejects(stamp(input, value), e =>
      e.code === '23514' && e.constraint === 'employee_operation_pause_ordinal_check');
  }
  await assert.rejects(stamp(b, 1), e => e.code === '23505' && e.constraint === 'employee_operation_pause_lookup');
  // Privileged fixture fault: if the total is lower than any stored ordinal,
  // even the first, otherwise plausible, occurrence is unsafe to return.
  await stamp(b, 3);
  assert.deepEqual(await read(a), unknown);
  assert.deepEqual(await read(b), unknown);
  await change(f, 'resume');
  await expectBoundary(f, await change(f), null);
});

test('the last bounded pause gets 1000, overflow still suspends and never certifies a partial count', async () => {
  const f = await workspace();
  await scoped(f.ws, () => query(`INSERT INTO employee_operation
    (workspace_id,request_id,actor_id,membership_id,action,fingerprint,notification)
    SELECT $1, gen_random_uuid(), $2, $3, 'pause', repeat('a',64), 'none' FROM generate_series(1,999)`,
  [f.ws, f.chen.membershipId, f.wang.membershipId]));
  const last = await change(f);
  await expectBoundary(f, last, 1000);
  await change(f, 'resume');
  const active = await f.login(f.wang);
  await expectBoundary(f, await change(f), null);
  await assert.rejects(request(f, active, '/api/auth/session'), e => e.getStatus() === 401);
  assert.deepEqual(await read(last), unknown);
});

async function secondApp(t) {
  assert.ok(tenantWriter.host.startsWith('/'));
  const other = new PrismaService({ enforcePrincipal: true,
    datasourceUrl: 'postgresql://gain_saas_app@localhost/employee_fixture?connection_limit=2&host='
      + encodeURIComponent(tenantWriter.host) });
  t.after(() => other.$disconnect());
  await other.onModuleInit();
  return other;
}

test('two app instances replay a committed decision with one audit and reject stale or conflicting intents', async t => {
  const f = await workspace(), other = await secondApp(t);
  const cmd = await prepare(f);
  const stale = await prepare(f);
  const results = await Promise.all([cmd.submit(), cmd.submit(other)]);
  assert.deepEqual(results, [cmd.input, cmd.input]);
  await assert.rejects(stale.submit(), e => e.getResponse().error.code === 'EMPLOYEE_CHANGED');
  await assert.rejects(cmd.submit(other, { reason: 'different' }), e =>
    e.getResponse().error.code === 'REQUEST_CONFLICT');
  await assert.rejects(change(f, 'pause', cmd.input.requestId, f.li), e =>
    e.getResponse().error.code === 'REQUEST_CONFLICT');
  const [audit] = await scoped(f.ws, () => query(`SELECT count(*)::int AS n
    FROM audit_log WHERE workspace_id=$1 AND action='enterprise.employee.paused' AND detail->>'requestId'=$2`,
  [f.ws, cmd.input.requestId]));
  assert.equal(audit.n, 1);
  assert.equal((await records(f)).length, 1);
  await expectBoundary(f, cmd.input, 1);
});

test('revoking the manager session after the guard passed blocks both replay and a different request', async () => {
  const f = await workspace(), first = await prepare(f);
  await first.submit();
  const peer = await prepare(f, 'pause', id(), f.li);
  const revoked = await scoped(f.ws, () => query(`UPDATE session SET revoked_at=now()
    WHERE workspace_id=$1 AND jti=$2 RETURNING id`, [f.ws, f.leader.claims.jti]));
  assert.equal(revoked.length, 1);
  for (const cmd of [first, peer]) {
    await assert.rejects(cmd.submit(), e => e.getStatus() === 403);
  }
  assert.equal((await records(f)).length, 1);
  await expectBoundary(f, first.input, 1);
});

// Hold the same target lock the staff controller takes. An earlier unnumbered
// decision commits after the request started, before the waiting writer proceeds.
test('after waiting on an appointment the writer sees the intervening history and records a fresh instant', async t => {
  const f = await workspace(), cmd = await prepare(f), writer = await secondApp(t);
  let pending, floor;
  await scoped(f.ws, async () => {
    await query('SELECT id FROM membership WHERE id=$1 FOR UPDATE', [f.wang.membershipId]);
    pending = Promise.allSettled([cmd.submit(writer)]);
    // Check an actual wait edge. A delay alone cannot guarantee the order.
    const until = Date.now() + 3000;
    for (;;) {
      const [edge] = await query(`SELECT EXISTS (SELECT FROM pg_locks
        WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`);
      if (edge.waiting) break;
      assert.ok(Date.now() < until, 'pause writer never waited for the target');
    }
    await query(`INSERT INTO employee_operation(workspace_id,request_id,actor_id,membership_id,action,fingerprint,notification)
      VALUES ($1,gen_random_uuid(),$2,$3,'pause',repeat('e',64),'none')`, [f.ws, f.chen.membershipId, f.wang.membershipId]);
    [{ floor }] = await query('SELECT clock_timestamp()::text AS floor');
  });
  const [result] = await pending;
  if (result.status === 'rejected') throw result.reason;
  await expectBoundary(f, cmd.input, 2);
  const [observed] = await scoped(f.ws, () => query(`SELECT created_at >= $2::timestamptz AS fresh
    FROM employee_operation WHERE request_id=$1`, [cmd.input.requestId, floor]));
  assert.ok(observed.fresh);
});

// The synthetic observer never replaces a data operation. Rollback and
// recovery exercise the real interactive transaction and its connection.
function observeTransaction(inspect, inspectRow) {
  return new Proxy(app, { get(db, key) {
    if (key !== 'withWorkspace') return db[key];
    return (ws, work, options) => db.withWorkspace(ws, async tx => {
      if (!options?.requireTopLevel) return work(tx);
      await tx.$executeRaw`SET LOCAL statement_timeout='2500ms'`;
      await tx.$executeRaw`SET LOCAL lock_timeout='2300ms'`;
      const result = await work(inspectRow ? new Proxy(tx, { get(target, key) {
        if (key !== '$queryRaw') return target[key];
        return async (...args) => {
          const rows = await target.$queryRaw(...args);
          for (const row of rows) await inspectRow(row);
          return rows;
        };
      } }) : tx);
      const [limits] = await tx.$queryRaw`SELECT current_setting('statement_timeout') AS statement,
        current_setting('lock_timeout') AS lock, current_setting('transaction_isolation') AS isolation`;
      assert.deepEqual(limits, { statement: '2500ms', lock: '2300ms', isolation: 'read committed' });
      await inspect(tx);
      return result;
    }, options);
  } });
}

test('only a first managed pause skips the opening receipt, with the same form and target locks', async () => {
  const f = await workspace(), opening = id();
  await scoped(f.ws, () => query(`INSERT INTO employee_operation
    (workspace_id,request_id,actor_id,membership_id,action,fingerprint,notification)
    VALUES ($1,$2,$3,$4,'create',repeat('b',64),'unavailable')`,
  [f.ws, opening, f.chen.membershipId, f.wang.membershipId]));
  const cmd = await prepare(f), seen = [];
  const inspect = async row => {
    if (!('opening' in row)) return;
    assert.equal(row.id, f.wang.membershipId);
    assert.equal(row.userId, f.wang.userId);
    seen.push([row.opening, row.issuer, row.status]);
    for (const [table, key] of [['membership', row.id], ['users', row.userId]]) {
      await assert.rejects(scoped(f.ws, () => tenantWriter.query(
        `SELECT id FROM ${table} WHERE id=$1 FOR UPDATE NOWAIT`, [key]), tenantWriter), e => e.code === '55P03');
    }
  };
  // Roll back the unmanaged control so all three calls use one statusVersion.
  const rollback = new Error('control only');
  f.config.DISCOVERY_DISPATCH_VERIFY_ENABLED = false;
  await assert.rejects(cmd.submit(observeTransaction(async tx => {
    const [op] = await tx.$queryRaw`SELECT pause_ordinal FROM employee_operation
      WHERE request_id=${cmd.input.requestId}::uuid`;
    assert.equal(op.pause_ordinal, null);
    throw rollback;
  }, inspect)), e => e === rollback);
  f.config.DISCOVERY_DISPATCH_VERIFY_ENABLED = true;
  const observer = observeTransaction(() => {}, inspect);
  await cmd.submit(observer);
  await cmd.submit(observer);
  assert.deepEqual(seen, [[opening, f.chen.userId, 'active'], [null, null, 'active'], [opening, f.chen.userId, 'paused']]);
  await expectBoundary(f, cmd.input, 1);
});

test('rollback after numbering restores the session and original operation, audit and membership state', async () => {
  const f = await workspace(), active = await f.login(f.wang), cmd = await prepare(f);
  const abort = new Error('fixture abort before commit');
  await assert.rejects(cmd.submit(observeTransaction(async tx => {
    const [row] = await tx.$queryRaw`SELECT pause_ordinal FROM employee_operation
      WHERE request_id=${cmd.input.requestId}::uuid`;
    assert.equal(row.pause_ordinal, 1);
    assert.deepEqual(await records(f), []);
    throw abort;
  })), e => e === abort);
  assert.deepEqual(await records(f), []);
  assert.deepEqual(await read(cmd.input), unknown);
  await request(f, active, '/api/auth/session');
  let committed = false;
  await cmd.submit(observeTransaction(async tx => {
    const data = await tx.employeeOperation.findUniqueOrThrow({
      where: { workspaceId_requestId: cmd.input },
    });
    assert.ok(!('pauseOrdinal' in data), 'internal ordinal must not become an ORM default selection');
    committed = true;
  }));
  assert.ok(committed);
  await expectBoundary(f, cmd.input, 1);
});

async function duringNumberedInsert(effect, execute) {
  // Each suite owns a disposable cluster. Restrict fault injection to the
  // auxiliary INSERT so a forbidden retry through the legacy path is visible.
  await query(`CREATE FUNCTION fixture_pause_fault() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN ${effect}; RETURN NEW; END $$;
    CREATE TRIGGER fixture_pause_fault BEFORE INSERT ON employee_operation
    FOR EACH ROW WHEN (NEW.pause_ordinal IS NOT NULL) EXECUTE FUNCTION fixture_pause_fault()`);
  try { await execute(); }
  finally {
    await query(`DROP TRIGGER fixture_pause_fault ON employee_operation;
      DROP FUNCTION fixture_pause_fault()`);
  }
}

test('an actual auxiliary statement timeout preserves the suspension, audit and session revocation', async () => {
  const f = await workspace(), active = await f.login(f.wang), cmd = await prepare(f);
  let inspected = false;
  await duringNumberedInsert('PERFORM pg_sleep(1)', () => cmd.submit(observeTransaction(async tx => {
    const [summary] = await tx.$queryRaw`SELECT o.pause_ordinal,m.status,a.detail->'revokedSessions' AS revoked
      FROM employee_operation o JOIN membership m ON o.membership_id=m.id
      JOIN audit_log a ON a.workspace_id=o.workspace_id AND a.detail->>'requestId'=o.request_id::text
      WHERE o.request_id=${cmd.input.requestId}::uuid AND a.action='enterprise.employee.paused'`;
    assert.deepEqual(summary, { pause_ordinal: null, status: 'paused', revoked: 1 });
    inspected = true;
  })));
  assert.ok(inspected);
  await assert.rejects(request(f, active, '/api/auth/session'), e => e.getStatus() === 401);
  await expectBoundary(f, cmd.input, null);
  await change(f, 'resume');
  await expectBoundary(f, await change(f), 2);
});

test('database message locale gates the optional history lookup, never the suspension', async () => {
  // The private cluster uses C. Simulate only the reported message locale on
  // the same real connection, preserving the database queries and writes.
  for (const [locale, expected] of [
    ['zh_CN.UTF-8', null], ['enough', null], ['', null], ['C.UTF-8', 1], ['POSIX', 1], ['en_US.UTF-8', 1],
  ]) {
    const f = await workspace(), active = await f.login(f.wang), cmd = await prepare(f);
    let seen = false, counted = false;
    await cmd.submit(observeTransaction(() => {}, row => {
      if ('locale' in row) {
        seen = true;
        row.locale = locale;
      } else if (seen && 'total' in row) counted = true;
    }));
    await expectBoundary(f, cmd.input, expected);
    assert.equal(seen, true);
    assert.equal(counted, expected !== null);
    await assert.rejects(request(f, active, '/api/auth/session'), e => e.getStatus() === 401);
  }
});

test('bounded pause reads distinguish an unavailable database from unverified evidence', async () => {
  const f = await workspace(), input = await change(f);
  const unavailable = e => {
    assert.equal(e.getStatus?.(), 503);
    assert.deepEqual(e.getResponse(), { error: { code: 'EMPLOYEE_ORGANIZATION_UNAVAILABLE' } });
    return true;
  };
  const observed = [];
  let failedQuery;
  const reader = initial => ({
    withWorkspace: (ws, work, options) => app.withWorkspace(ws, async tx => {
      assert.equal(options.requireTopLevel, true);
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${initial}, true)`;
      let result;
      try { result = await work(tx); }
      catch (error) { failedQuery = error.meta?.code; throw error; }
      const [limits] = await tx.$queryRaw`SELECT current_setting('transaction_read_only') AS readonly,
        current_setting('transaction_isolation') AS isolation,
        (extract(epoch FROM current_setting('statement_timeout')::interval) * 1000)::int AS ms`;
      observed.push(limits);
      return result;
    }, options),
  });
  assert.deepEqual(await read({ ...input, requestId: id() }), unknown);
  assert.equal((await read(input, reader('0'))).decision, 'recorded');
  assert.equal((await read(input, reader('150ms'))).decision, 'recorded');
  assert.equal(observed.length, 2);
  for (const [i, limit] of observed.entries()) {
    assert.equal(limit.readonly, 'on');
    assert.equal(limit.isolation, 'repeatable read');
    assert.ok(limit.ms > 0 && limit.ms <= (i ? 150 : 1000));
  }
  await scoped(f.ws, async () => {
    await query('LOCK TABLE audit_log IN ACCESS EXCLUSIVE MODE');
    await assert.rejects(read(input, reader('150ms')), unavailable);
  });
  assert.equal(failedQuery, '57014');
  await assert.rejects(read(input, { async withWorkspace() { throw new Error('fixture connection unavailable'); } }), unavailable);
  await expectBoundary(f, input, 1);
});

test('cancellation and NOWAIT errors with timeout SQLSTATEs must not downgrade a pause', async () => {
  const f = await workspace(), active = await f.login(f.wang), cmd = await prepare(f);
  for (const [code, text] of [['57014', 'canceling statement due to user request'], ['55P03', 'could not obtain lock on row']]) {
    await duringNumberedInsert(`RAISE EXCEPTION '${text}' USING ERRCODE='${code}'`,
      () => assert.rejects(cmd.submit(), e => e.meta?.code === code));
    assert.deepEqual(await records(f), []);
    await request(f, active, '/api/auth/session');
  }
  await expectBoundary(f, await cmd.submit(), 1);
});

test('constraint and permission failures roll back the entire suspension', async () => {
  const f = await workspace(), active = await f.login(f.wang), cmd = await prepare(f);
  for (const code of ['23514', '42501']) {
    await duringNumberedInsert(`RAISE EXCEPTION 'fixture mandatory rejection' USING ERRCODE='${code}'`,
      () => assert.rejects(cmd.submit(), e => e.meta?.code === code));
    assert.deepEqual(await records(f), []);
    await request(f, active, '/api/auth/session');
  }
  await expectBoundary(f, await cmd.submit(), 1);
});
