// D1 — schema readiness and migration boundary
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID as id } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const api = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const { Client } = api('pg');
const { AdminDatabase } = api('./dist/admin/admin-database.js');
const { PrismaService, employeeTaskSchemaReady, employeeCustomerSchemaReady } = api('./dist/shared/prisma.service.js');
const migrations = new URL('../../apps/server/prisma/migrations/', import.meta.url);
const taskKey = '20261227090300_employee_task_scope_index';
const taskTables = '20261227090400_employee_task_read';
const migration = name => readFileSync(new URL(name + '/migration.sql', migrations), 'utf8');
const clients = [];
let owner, app, admin, socket, stop;
after(async () => {
  try { await Promise.all(clients.map(close => close())); } finally { stop?.(); }
});

// Run the pinned server in a private directory. The socket is relative to PGDATA,
// so concurrent suites have no shared ports, databases or filesystem names.
function localPostgres() {
  const { initdb, pg_ctl } = createRequire(api.resolve('embedded-postgres'))(
    '@embedded-postgres/' + process.platform + '-' + process.arch);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'task-read-')));
  const run = (bin, ...args) => execFileSync(bin, args, {
    cwd: dir, env: { HOME: dir, LC_ALL: 'C' }, timeout: 20000, stdio: 'pipe',
  });
  const cleanup = () => {
    if (existsSync(join(dir, 'postmaster.pid'))) run(pg_ctl, '-D', dir, '-m', 'fast', '-w', 'stop');
    rmSync(dir, { recursive: true, force: true });
    process.off('exit', cleanup);
  };
  process.once('exit', cleanup);
  process.once('SIGINT', () => process.exit(130));
  process.once('SIGTERM', () => process.exit(143));
  stop = cleanup;
  run(initdb, '-D', dir, '-U', 'bootstrap', '--auth-local=trust', '--auth-host=reject',
    '--no-sync', '--locale=C', '-E', 'UTF8');
  run(pg_ctl, '-D', dir, '-l', join(dir, 'startup.log'), '-w', 'start',
    '-o', '-F -k . -c listen_addresses= -c timezone=UTC -c log_min_error_statement=panic');
  return dir;
}

async function connect(user, database = 'task_fixture') {
  const client = new Client({ host: socket, user, port: 5432, database, ssl: false,
    password: id(), options: '-c timezone=UTC', connectionTimeoutMillis: 5000 });
  await client.connect();
  clients.push(() => client.end());
  return client;
}

async function prepareDatabase() {
  socket = localPostgres();
  const bootstrap = await connect('bootstrap', 'postgres');
  const { rows } = await bootstrap.query(`SELECT current_setting('data_directory') AS dir,
    inet_server_addr() IS NULL AND current_setting('listen_addresses')='' AS isolated`);
  assert.deepEqual(rows, [{ dir: socket, isolated: true }]);
  await bootstrap.query(`CREATE ROLE saas_owner LOGIN; CREATE ROLE gain_saas_app LOGIN;
    CREATE ROLE gain_saas_admin LOGIN`);
  await bootstrap.query('CREATE DATABASE task_fixture OWNER saas_owner');
  owner = await connect('saas_owner');
  // The historical role migration revokes grants on this Prisma bookkeeping table.
  await owner.query('CREATE TABLE _prisma_migrations (id text PRIMARY KEY)');
  for (const name of readdirSync(migrations).sort()) {
    if (/^\d{14}_/.test(name) && name < taskKey) {
      try { await owner.query(migration(name)); }
      catch (error) { throw new Error('Failed to prepare ' + name, { cause: error }); }
    }
  }
}

const query = async (sql, values) => (await owner.query(sql, values)).rows;
async function scoped(workspaceId, work, connection = owner) {
  await connection.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  try {
    await connection.query("SELECT set_config('app.current_workspace_id',$1,true)", [workspaceId]);
    const result = await work();
    await connection.query('COMMIT');
    return result;
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  }
}

const oldDate = '2020-01-01T00:00:00.123Z';
const originalName = 'PrivateCompany RedactedUser';
async function addTask(person, taskId = id(), status = 'active', createdAt = oldDate) {
  await scoped(person.workspaceId, () => query(`INSERT INTO acquisition_task
    (workspace_id,id,name,status,created_by,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6::timestamptz AT TIME ZONE 'UTC',now())`,
  [person.workspaceId, taskId, originalName, status, person.userId, createdAt]));
  return taskId;
}

// Synthetic intake and activated appointments are prerequisites, not tests of
// login or onboarding. Run the real execution, receipt and continuity triggers.
let tenantWriter;
async function company() {
  const ws = id(), ref = id(), request = id(), reviewer = id();
  const people = ['owner', 'sales', 'sales', 'admin'].map(position => ({
    workspaceId: ws, membershipId: id(), userId: id(), position,
    role: ['owner', 'admin'].includes(position) ? 'admin' : 'member',
  }));
  const [chen, wang, li, zhou] = people;
  await scoped(ws, async () => {
    await tenantWriter.query("SELECT set_config('app.intake_request',$1,true)", [request]);
    await tenantWriter.query(`INSERT INTO enterprise_application(reference,request_id,payload)
      VALUES ($1,$2,'fixture')`, [ref, request]);
  }, tenantWriter);
  await scoped(ws, async () => {
    await query(`INSERT INTO workspace(id,name,onboarding_company_id,onboarding_completed_at,updated_at)
      VALUES ($1,'Fixture',gen_random_uuid(),now(),now())`, [ws]);
    for (const p of people) {
      const first = p === chen;
      const status = first ? 'pending_activation' : 'active';
      await query(`INSERT INTO users(id,email,status,password_hash,updated_at)
        VALUES ($1,$2,$3,$4,now())`, [p.userId, p.userId + '@example.invalid', status, first ? null : id()]);
      await query(`INSERT INTO membership(id,user_id,workspace_id,role,status,employee_name,position)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [p.membershipId, p.userId, ws, p.role, status,
        first ? null : 'Employee', first ? null : p.position]);
    }
    await query(`UPDATE admin_application_review SET stage='approved',version=4,handler_id=gen_random_uuid(),
      handler_revision='fixture',evidence='fixture',subject_key=$2 WHERE reference=$1`, [ref, id()]);
    await query(`INSERT INTO enterprise_execution_clearance(reference,review_version,service_reference,expires_at)
      VALUES ($1,4,$2,now()+interval '1 hour')`, [ref, id()]);
    await query(`INSERT INTO enterprise(id,workspace_id,legal_name,registration_region,registration_number,
      verification_status,owner_membership_id,updated_at)
      VALUES (gen_random_uuid(),$1,'Fixture','CN',$2,'verified',$3,now())`, [ws, id(), chen.membershipId]);
    await query(`UPDATE enterprise_execution_clearance SET executed_at=clock_timestamp(),executed_by=$2,
      workspace_id=$3,owner_id=$4 WHERE reference=$1`, [ref, reviewer, ws, chen.membershipId]);
    await query('UPDATE admin_application_review SET version=5 WHERE reference=$1', [ref]);
    await query(`INSERT INTO admin_application_audit(reference,actor_id,action,version,request_id,content)
      VALUES ($1,$2,'execute',5,gen_random_uuid(),'enc:v2:fixture')`, [ref, reviewer]);
    await query('UPDATE workspace_employee_policy SET seat_limit=6 WHERE workspace_id=$1', [ws]);
    await query("UPDATE users SET status='active',password_hash=$2 WHERE id=$1", [chen.userId, id()]);
    await query("UPDATE membership SET status='active' WHERE id=$1", [chen.membershipId]);
    await query('UPDATE enterprise_owner_activation SET activated_at=now() WHERE workspace_id=$1', [ws]);
    for (const p of [wang, li, zhou]) {
      const opening = id();
      await query(`INSERT INTO employee_operation(workspace_id,request_id,actor_id,membership_id,action,
        fingerprint,notification) VALUES ($1,$2,$3,$4,'create','fixture','unavailable')`,
      [ws, opening, chen.membershipId, p.membershipId]);
      await query(`INSERT INTO employee_activation(workspace_id,membership_id,user_id,request_id,activated_at)
        VALUES ($1,$2,$3,$4,now())`, [ws, p.membershipId, p.userId, opening]);
    }
  });
  return { ws, ref, chen, wang, li, zhou };
}

const assignSql = `INSERT INTO employee_task_responsibility
  (workspace_id,task_id,owner_membership_id,version,decision_ref,lookback_from)
  VALUES ($1,$2,$3,$4,$5,$6) RETURNING id,lookback_from=accepted_at AS defaulted`;
const grantSql = `INSERT INTO employee_task_access
  (workspace_id,membership_id,position,action,scope,decision_ref,expires_at)
  VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`;
const future = () => new Date(Date.now() + 3600000);
const assign = (p, taskId, lookback = oldDate, ref = id(), version = 1) => scoped(p.workspaceId,
  () => query(assignSql, [p.workspaceId, taskId, p.membershipId, version, ref, lookback]));
const grant = (p, action, scope = 'self', ref = id(), until = future()) => scoped(p.workspaceId,
  () => query(grantSql, [p.workspaceId, p.membershipId, p.position, action, scope, ref, until]));
const revoke = (p, action) => scoped(p.workspaceId, () => query(`UPDATE employee_task_access
  SET revoked_at=clock_timestamp() WHERE membership_id=$1 AND action=$2 AND revoked_at IS NULL RETURNING id`,
[p.membershipId, action]));
const membershipStatus = (p, status) => scoped(p.workspaceId, () => query(
  'UPDATE membership SET status=$1 WHERE id=$2 RETURNING id', [status, p.membershipId]));
const decisions = ws => scoped(ws, () => query(`SELECT task_id,owner_membership_id,version,
  accepted_at::text,lookback_from::text,ended_at::text FROM employee_task_responsibility ORDER BY task_id,version`));
const currentGrants = ws => scoped(ws, () => query(`SELECT action,membership_id FROM employee_task_access
  WHERE revoked_at IS NULL ORDER BY action,membership_id`));
const sqlState = code => error => error.code === code;

let existing, existingTask;
before(async () => {
  await prepareDatabase();
  // The independently provisioned admin login has the existing support rights
  // from deploy/engine-integration.md. It receives no task table or function.
  await owner.query(`
    GRANT USAGE ON SCHEMA public TO gain_saas_admin;
    GRANT EXECUTE ON FUNCTION admin_locked_grants(uuid),admin_login_account(text),current_workspace_id(),
      admin_directory_people(text,uuid),admin_directory_companies(uuid),admin_acquisition_read(uuid,uuid),
      admin_support_people(text),admin_support_owners() TO gain_saas_admin;
    GRANT SELECT,UPDATE(last_counter) ON admin_identity TO gain_saas_admin;
    GRANT SELECT,INSERT,UPDATE(revoked_at) ON admin_session TO gain_saas_admin;
    GRANT SELECT,INSERT,UPDATE,DELETE ON admin_login_throttle TO gain_saas_admin;
    GRANT SELECT ON admin_document_entitlement,admin_member_storage_snapshot,admin_evidence TO gain_saas_admin;
    GRANT SELECT,INSERT,UPDATE ON admin_document_change,workspace_storage_quota TO gain_saas_admin;
    GRANT SELECT,INSERT ON admin_document_audit,admin_support_audit TO gain_saas_admin;
    GRANT SELECT,INSERT,UPDATE(owner_id,state,next_step,review_at,version,updated_at)
      ON admin_support_case TO gain_saas_admin`);
  tenantWriter = await connect('gain_saas_app');
  const url = user => 'postgresql://' + user + '@localhost/task_fixture?connection_limit=2&host='
    + encodeURIComponent(socket);
  app = new PrismaService({ datasourceUrl: url('gain_saas_app'), enforcePrincipal: true });
  admin = new AdminDatabase({ databaseUrl: url('gain_saas_admin') });
  clients.push(() => app.$disconnect(), () => admin.$disconnect());
  for (const db of [app, admin]) {
    assert.deepEqual(await db.$queryRaw`SELECT inet_server_addr() IS NULL AS local`, [{ local: true }]);
    await db.onModuleInit();
  }
  assert.equal(await employeeTaskSchemaReady(app), false);
  existing = await company();
  existingTask = await addTask(existing.wang);
  await assert.rejects(owner.query(migration(taskTables)), /EMPLOYEE_TASK_SCOPE_INDEX_REQUIRED/);
  await owner.query('ROLLBACK');
  await owner.query(migration(taskKey));
  assert.equal(await employeeTaskSchemaReady(app), false);
  await admin.verify();
  await owner.query(migration(taskTables));
});

test('D1 upgrade preserves legacy tasks without inferring decisions from creators', async () => {
  const rows = await scoped(existing.ws, () => query('SELECT id,created_by FROM acquisition_task'));
  assert.deepEqual(rows, [{ id: existingTask, created_by: existing.wang.userId }]);
  assert.deepEqual(await decisions(existing.ws), []);
  assert.deepEqual(await currentGrants(existing.ws), []);
});

test('D1 forced workspace boundaries apply to both the issuer and the read-only application', async () => {
  const a = await company(), b = await company();
  const t1 = await addTask(a.wang), t2 = await addTask(b.wang);
  await assert.rejects(query(assignSql, [a.ws, t1, a.wang.membershipId, 1, id(), null]), /CONTEXT_REQUIRED/);
  await assert.rejects(scoped(b.ws, () => query(grantSql,
    [a.ws, a.wang.membershipId, 'sales', 'task.read', 'self', id(), future()])), /CONTEXT_REQUIRED/);
  await assert.rejects(assign(a.wang, t2), /TASK_NOT_FOUND/);
  await assert.rejects(assign({ ...a.wang, membershipId: b.wang.membershipId }, t1), /MEMBER_REQUIRED/);
  await assert.rejects(grant({ ...a.wang, membershipId: b.wang.membershipId }, 'task.read'), /MEMBER_REQUIRED/);
  await assert.rejects(grant(a.wang, 'task.read', 'enterprise'), sqlState('23514'));
  await assert.rejects(grant(a.wang, 'run.stop'), sqlState('23514'));
  await assert.rejects(grant({ ...a.wang, position: 'admin' }, 'run.read'), /POSITION_CHANGED/);
  for (const [p, task] of [[a.wang, t1], [b.wang, t2]]) {
    await assign(p, task);
    await grant(p, 'task.read');
  }
  for (const table of ['employee_task_responsibility', 'employee_task_access']) {
    const read = db => db.query('SELECT workspace_id FROM ' + table).then(r => r.rows);
    for (const db of [owner, tenantWriter]) {
      assert.deepEqual(await read(db), []);
      for (const ws of [a.ws, b.ws]) {
        assert.deepEqual(await scoped(ws, () => read(db), db), [{ workspace_id: ws }]);
        assert.deepEqual(await read(db), []);
      }
    }
    for (const column of table === 'employee_task_access' ? ['decision_ref'] :
      ['decision_ref', 'end_decision_ref', 'end_owner_status', 'end_owner_pause_request_id', 'end_owner_authority_after']) {
      await assert.rejects(scoped(a.ws, () => tenantWriter.query('SELECT ' + column + ' FROM ' + table),
        tenantWriter), sqlState('42501'));
    }
    for (const operation of ['INSERT INTO ' + table + ' DEFAULT VALUES', 'DELETE FROM ' + table,
      'UPDATE ' + table + ' SET workspace_id=workspace_id']) {
      await assert.rejects(scoped(a.ws, () => tenantWriter.query(operation), tenantWriter), sqlState('42501'));
    }
  }
});

test('D1 a single decision cannot be changed, repeated as new, or applied outside the history window', async () => {
  const { wang, li, ws } = await company();
  const task = await addTask(li), other = await addTask(li);
  const ref = id(), permission = id(), until = future();
  await assert.rejects(assign(wang, task, '2020-01-01T00:00:00.122Z'), /LOOKBACK_INVALID/);
  await assert.rejects(assign(wang, task, future()), /LOOKBACK_INVALID/);
  await assert.rejects(assign(wang, task, oldDate, id(), 2), /VERSION_CONFLICT/);
  assert.equal((await assign(wang, task, oldDate, ref))[0].defaulted, false);
  assert.equal((await assign(wang, other, null))[0].defaulted, true);
  assert.deepEqual(await assign(wang, task, oldDate, ref), []);
  await assert.rejects(assign(li, task, oldDate, ref), /DECISION_CONFLICT/);
  await assert.rejects(assign(li, task, oldDate, id(), 2), /VERSION_CONFLICT/);
  await grant(wang, 'run.read', 'self', permission, until);
  assert.deepEqual(await grant(wang, 'run.read', 'self', permission, until), []);
  await assert.rejects(grant(wang, 'task.read', 'self', permission, until), /DECISION_CONFLICT/);
  await assert.rejects(grant(wang, 'run.read'), sqlState('23505'));
  assert.equal((await revoke(wang, 'run.read')).length, 1);
  assert.deepEqual(await grant(wang, 'run.read', 'self', permission, until), []);
  assert.deepEqual(await currentGrants(ws), []);
  for (const sql of ['UPDATE employee_task_access SET revoked_at=NULL',
    'UPDATE employee_task_responsibility SET version=42', 'DELETE FROM employee_task_responsibility',
    'DELETE FROM employee_task_access']) {
    await assert.rejects(scoped(ws, () => query(sql)), /HISTORY_IMMUTABLE/);
  }
  assert.equal((await decisions(ws)).length, 2);
});

test('D1 account, position, seat and dispute changes retire grants but only departure ends responsibility', async () => {
  const { ws, ref, wang, li } = await company(), other = await company();
  for (const p of [wang, li, other.wang]) {
    await assign(p, await addTask(p));
    await grant(p, 'task.read');
  }
  const original = await decisions(ws), unaffected = await currentGrants(other.ws);
  const live = await currentGrants(ws);
  await query('UPDATE workspace_employee_policy SET seat_limit=seat_limit WHERE workspace_id=$1', [ws]);
  await query('UPDATE workspace SET updated_at=clock_timestamp() WHERE id=$1', [ws]);
  assert.deepEqual(await currentGrants(ws), live);
  for (const change of [
    async () => { await membershipStatus(wang, 'paused'); await membershipStatus(wang, 'active'); },
    async () => {
      await query("UPDATE users SET status='disabled' WHERE id=$1", [wang.userId]);
      await query("UPDATE users SET status='active' WHERE id=$1", [wang.userId]);
    },
    async () => {
      await scoped(ws, () => query("UPDATE membership SET position='supervisor' WHERE id=$1", [wang.membershipId]));
      await scoped(ws, () => query("UPDATE membership SET position='sales' WHERE id=$1", [wang.membershipId]));
    },
  ]) {
    await change();
    assert.deepEqual(await currentGrants(ws), [{ action: 'task.read', membership_id: li.membershipId }]);
    assert.deepEqual(await decisions(ws), original);
    await grant(wang, 'task.read');
  }
  await query('UPDATE workspace_employee_policy SET seat_limit=5 WHERE workspace_id=$1', [ws]);
  assert.deepEqual(await currentGrants(ws), []);
  assert.deepEqual(await decisions(ws), original);
  for (const p of [wang, li]) await grant(p, 'task.read');
  await query("UPDATE admin_application_review SET stage='disputed' WHERE reference=$1", [ref]);
  assert.deepEqual(await currentGrants(ws), []);
  assert.deepEqual(await currentGrants(other.ws), unaffected);
  assert.deepEqual(await decisions(ws), original);
  assert.deepEqual(await query('SELECT current_workspace_id() AS ws'), [{ ws: null }]);
  await membershipStatus(wang, 'departed');
  const after = await decisions(ws);
  assert.equal(after.length, 2);
  assert.ok(after.find(r => r.owner_membership_id === wang.membershipId).ended_at);
  assert.deepEqual(after.filter(r => !r.ended_at), original.filter(r => r.owner_membership_id === li.membershipId));
  await assert.rejects(membershipStatus(wang, 'active'), /APPOINTMENT_IMMUTABLE/);
});

test('D1 two competing acceptances commit one current owner and keep the original creator', async () => {
  const { ws, chen, wang, li } = await company();
  const task = await addTask(chen);
  const second = await connect('saas_owner');
  const results = await Promise.allSettled([owner, second].map((connection, n) =>
    scoped(ws, () => connection.query(assignSql, [ws, task, [wang, li][n].membershipId, 1, id(), null]), connection)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /VERSION_CONFLICT|duplicate key/);
  const current = await decisions(ws);
  assert.equal(current.length, 1);
  assert.equal(current[0].version, 1);
  assert.equal(current[0].ended_at, null);
  assert.equal(current[0].owner_membership_id, [wang, li][results.findIndex(r => r.status === 'fulfilled')].membershipId);
  assert.deepEqual(await scoped(ws, () => query('SELECT created_by FROM acquisition_task')), [{ created_by: chen.userId }]);
});

test('D1 readiness detects a changed policy, trigger, index and privilege without disabling customer reads', async () => {
  assert.equal(await employeeTaskSchemaReady(app), true);
  assert.equal(await employeeTaskSchemaReady(admin), false);
  await admin.verify();
  for (const [damage, repair] of [
    ['ALTER TABLE employee_task_access NO FORCE ROW LEVEL SECURITY',
      'ALTER TABLE employee_task_access FORCE ROW LEVEL SECURITY'],
    ['ALTER POLICY task_access_read ON employee_task_access USING (false)',
      'ALTER POLICY task_access_read ON employee_task_access USING (workspace_id=current_workspace_id())'],
    ['ALTER TABLE membership DISABLE TRIGGER retire_task_appointment',
      'ALTER TABLE membership ENABLE TRIGGER retire_task_appointment'],
    ['ALTER INDEX employee_task_responsibility_current RENAME TO missing_current',
      'ALTER INDEX missing_current RENAME TO employee_task_responsibility_current'],
    ['GRANT UPDATE (position) ON employee_task_access TO gain_saas_app',
      'REVOKE UPDATE (position) ON employee_task_access FROM gain_saas_app'],
  ]) {
    await query(damage);
    try {
      assert.equal(await employeeTaskSchemaReady(app), false, damage);
      assert.equal(await employeeCustomerSchemaReady(app), true);
      await app.onModuleInit();
      await admin.verify();
    } finally { await query(repair); }
    assert.equal(await employeeTaskSchemaReady(app), true, repair);
  }
  for (const privilege of ['SELECT (task_id) ON employee_task_responsibility',
    'SELECT (position) ON employee_task_access', 'EXECUTE ON FUNCTION guard_employee_task_decision()',
    'EXECUTE ON FUNCTION retire_employee_task_access()']) {
    await query('GRANT ' + privilege + ' TO gain_saas_admin');
    try {
      await assert.rejects(admin.verify(), /Invalid admin database permissions/);
      assert.equal(await employeeTaskSchemaReady(app), false);
    } finally { await query('REVOKE ' + privilege + ' FROM gain_saas_admin'); }
    await admin.verify();
    assert.equal(await employeeTaskSchemaReady(app), true);
  }
});

test('D1 a stale transfer fails after resume, a completed transfer does not revert on resume', async () => {
  const { ws, wang, li } = await company();
  const task = await addTask(wang);
  await assign(wang, task);
  const pause = async () => {
    const [row] = await scoped(ws, () => query(`UPDATE membership SET status='paused',
      pause_request_id=gen_random_uuid() WHERE id=$1 RETURNING pause_request_id,personal_authority_after::text`,
    [wang.membershipId]));
    return row;
  };
  const transfer = evidence => scoped(ws, async () => {
    const closed = await query(`UPDATE employee_task_responsibility
      SET ended_at=clock_timestamp(),end_decision_ref=$1,end_owner_status='paused',
        end_owner_pause_request_id=$2,end_owner_authority_after=$3
      WHERE task_id=$4 AND version=1 AND ended_at IS NULL RETURNING id`,
    [id(), evidence.pause_request_id, evidence.personal_authority_after, task]);
    assert.equal(closed.length, 1);
    await query(assignSql, [ws, task, li.membershipId, 2, id(), oldDate]);
  });
  const stale = await pause();
  await membershipStatus(wang, 'active');
  await assert.rejects(transfer(stale), /PREDECESSOR_CHANGED/);
  const fresh = await pause();
  await assert.rejects(transfer(stale), /PREDECESSOR_CHANGED/);
  await transfer(fresh);
  await membershipStatus(wang, 'active');
  const rows = await decisions(ws);
  assert.deepEqual(rows.map(r => [r.version, r.owner_membership_id, r.ended_at === null]),
    [[1, wang.membershipId, false], [2, li.membershipId, true]]);
});

test('D1 neither grant nor assignment is issued while the current owner cannot operate', async () => {
  const { chen, wang } = await company();
  const task = await addTask(chen);
  const closed = async () => {
    await assert.rejects(grant(wang, 'task.read'), /EMPLOYEE_TASK_DECISION_INVALID/);
    await assert.rejects(assign(wang, task), /EMPLOYEE_TASK_DECISION_INVALID/);
  };
  await membershipStatus(chen, 'paused');
  await closed();
  await membershipStatus(chen, 'active');
  await query("UPDATE users SET status='disabled' WHERE id=$1", [chen.userId]);
  await closed();
  await query("UPDATE users SET status='active' WHERE id=$1", [chen.userId]);
  assert.equal((await assign(wang, task)).length, 1);
  assert.equal((await grant(wang, 'task.read')).length, 1);
});
// D2 — employee task and attempt reads
// Resolve the new controllers lazily so that D1 still runs on a data-only build.
const tasksRoot = '/api/employees/tasks';
const request = (originalUrl, tenant) => ({ originalUrl, method: 'GET', headers: {}, tenant });
const key = () => api('node:crypto').randomBytes(32).toString('hex');
const configFor = (...workspaces) => ({
  NODE_ENV: 'test', SESSION_TTL_MINUTES: 60, SESSION_SECRET: key(), OPS_SESSION_SECRET: key(),
  ENGINE_JWT_PRIVATE_KEY: key(), EMPLOYEE_CUSTOMER_CURSOR_KEY: key(), EMPLOYEE_TASK_CURSOR_KEY: key(),
  EMPLOYEE_TASK_READ_ENABLED: true, EMPLOYEE_TASK_WORKSPACES: workspaces,
});
const service = (config, db = app) => {
  const { EmployeeTasksService } = api('./dist/tenant/employee-tasks.service.js');
  return new EmployeeTasksService(db, config);
};
const controller = handler => {
  const { EmployeeTasksController } = api('./dist/tenant/employee-tasks.controller.js');
  return new EmployeeTasksController(handler);
};
const sessions = config => {
  const { SessionService } = api('./dist/tenant/session.service.js');
  return new SessionService(config, app, { disconnectSessions() {} });
};
const login = (person, config) => sessions(config).issue(person.userId, person.workspaceId, person.role);
async function actor(person, config) {
  const { claims } = await login(person, config);
  return { ...claims, identityOnly: true, onboardingCompleted: true, position: person.position };
}
const denied = (status, code) => error => {
  assert.equal(error.getStatus(), status);
  assert.deepEqual(error.getResponse(), { error: { code } });
  return true;
};
const invalid = denied(400, 'VALIDATION_ERROR');
const expired = denied(401, 'AUTH_REQUIRED');
const closed = denied(403, 'COMPANY_ACCESS_PENDING');
const forbidden = denied(403, 'TASK_ACTION_DENIED');
const missing = denied(404, 'NOT_FOUND');
const changed = denied(409, 'TASK_VIEW_CHANGED');
const unavailable = denied(503, 'TASK_READ_UNAVAILABLE');

test('D2 task reads start closed and separate enrollment, session, engine and cursor keys', async () => {
  const { loadConfig } = api('./dist/config/configuration.js');
  const { wang, ws } = await company();
  const defaults = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'unused', SESSION_SECRET: key(),
    ENGINE_JWT_PRIVATE_KEY: key(), ENGINE_JWT_KEY_ID: id(), ENGINE_JWT_ISSUER: 'fixture',
    EMPLOYEE_CUSTOMER_READ_ENABLED: 'true', EMPLOYEE_CUSTOMER_WORKSPACES: ws });
  assert.equal(defaults.EMPLOYEE_TASK_READ_ENABLED, false);
  assert.deepEqual(defaults.EMPLOYEE_TASK_WORKSPACES, []);
  const config = configFor(ws), who = await actor(wang, config);
  const db = { withWorkspace: () => assert.fail('authorization must fail before opening a transaction') };
  for (const patch of [defaults, { EMPLOYEE_TASK_WORKSPACES: [] }, { EMPLOYEE_TASK_WORKSPACES: [id()] },
    { EMPLOYEE_TASK_READ_ENABLED: false }]) {
    await assert.rejects(service({ ...config, ...patch }, db).list(who, { limit: 1 }), closed);
  }
  for (const patch of [{ identityOnly: false }, { onboardingCompleted: false }]) {
    await assert.rejects(service(config, db).get({ ...who, ...patch }, id()), closed);
  }
  for (const cursorKey of [undefined, 'short', ' '.repeat(40), config.EMPLOYEE_CUSTOMER_CURSOR_KEY,
    config.SESSION_SECRET, config.OPS_SESSION_SECRET, config.ENGINE_JWT_PRIVATE_KEY]) {
    await assert.rejects(service({ ...config, EMPLOYEE_TASK_CURSOR_KEY: cursorKey }, db).get(who, id()), unavailable);
  }
  for (const patch of [{ initialExp: 1 }, { exp: 1 }, { jti: '' }]) {
    await assert.rejects(service(config, db).get({ ...who, ...patch }, id()), expired);
  }
  await assert.rejects(service(config).list(who, { limit: 1 }), forbidden);
});

test('D2 only four exact employee GET paths pass the tenant guard and refresh preserves the initial expiry', async () => {
  const { TenantGuard } = api('./dist/tenant/tenant.guard.js');
  const { SESSION_COOKIE } = api('./dist/tenant/session.service.js');
  const { wang, ws } = await company();
  const config = configFor(ws), session = sessions(config);
  const { token, claims } = await login(wang, { ...config, SESSION_TTL_MINUTES: 1 });
  const guard = new TenantGuard(session, app);
  const headers = new Map();
  const invoke = async (url, method = 'GET', cookie = token) => {
    headers.clear();
    const req = { originalUrl: url, method, cookies: { [SESSION_COOKIE]: cookie } };
    const res = { cookie() {}, clearCookie() {}, setHeader: (name, value) => headers.set(name, value) };
    await guard.canActivate({ switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) });
    return req.tenant;
  };
  const task = 'abcdef01-0001-4001-a001-123456789012', run = id();
  const detail = tasksRoot + '/' + task, runs = detail + '/runs', attempt = runs + '/' + run;
  for (const path of [tasksRoot + '?limit=1', detail, runs + '?admission=pending', attempt]) {
    const who = await invoke(path);
    assert.equal(who.identityOnly, true);
    assert.equal(who.initialExp, claims.exp);
    assert.ok(who.exp > who.initialExp);
    assert.equal(headers.get('Cache-Control'), 'private, no-store');
    for (const method of ['POST', 'HEAD', 'PATCH', 'PUT', 'DELETE']) {
      await assert.rejects(invoke(path, method), closed);
      assert.equal(headers.get('Cache-Control'), 'private, no-store');
    }
  }
  for (const path of [tasksRoot + '/bad', tasksRoot + '/', tasksRoot + '//' + task, detail.toUpperCase(),
    tasksRoot + '/' + task.toUpperCase(), runs + '/bad', runs + '/', attempt + '/result-view',
    detail + '/%72uns', detail + '/results', attempt + '/events']) {
    await assert.rejects(invoke(path), closed);
    assert.equal(headers.get('Cache-Control'), 'private, no-store');
  }
  for (const path of ['/api/tasks', '/api/tasks/summary', '/api/tasks/' + task, '/api/runs',
    '/api/discovery-runs/' + run, '/api/discovery-runs/' + run + '/result-view',
    '/api/discovery-runs/' + run + '/streaming-progress', '/api/notifications', '/api/v1/events']) {
    await assert.rejects(invoke(path), closed);
  }
  const legacy = '/api/tasks/' + task, oldAttempt = legacy + '/runs/' + run;
  await assert.rejects(invoke(legacy, 'PATCH'), closed);
  for (const path of [legacy + '/runs', oldAttempt + '/resume', oldAttempt + '/more', '/api/runs',
    '/api/discovery-runs/' + run + '/cancel', '/api/query-plans/' + id() + '/execute',
    runs, attempt + '/cancel', attempt + '/resume', attempt + '/more']) {
    await assert.rejects(invoke(path, 'POST'), closed);
  }
  for (const path of ['/api/employees/projects', '/api/employees/customers', '/api/auth/session']) {
    assert.equal((await invoke(path)).identityOnly, true);
  }
  await session.revoke(claims.jti);
  for (const cookie of ['', token]) {
    await assert.rejects(invoke(tasksRoot, 'GET', cookie), e => e.getStatus() === 401 &&
      e.getResponse().error.code === 'AUTH_REQUIRED');
    assert.equal(headers.get('Cache-Control'), 'private, no-store');
  }
});

test('D2 controller parses each wire query once and denies fields outside the selected resource', () => {
  const task = 'abcdef01-0001-4001-a001-123456789012', run = id();
  const c = controller({ list: (_, q) => q, runs: (_, parent, q) => ({ parent, q }) });
  const detail = tasksRoot + '/' + task, runs = detail + '/runs', attempt = runs + '/' + run;
  const list = query => c.list(request(tasksRoot + query));
  const attempts = query => c.runs(request(runs + query), task);
  assert.deepEqual(list(''), { limit: 20 });
  assert.deepEqual(list('?q=%20alpha%20&status=archived&limit=100'), { q: 'alpha', status: 'archived', limit: 100 });
  assert.deepEqual(attempts('?admission=lateAccepted&limit=1'), { parent: task, q: { admission: 'lateAccepted', limit: 1 } });
  for (const value of ['limit=1&%6Cimit=1', 'limit=0', 'limit=01', 'limit=101', 'limit=1.5', 'limit=1e1',
    'cursor=', 'cursor=x&cursor=y', 'cursor=%FF', 'cursor=%GG', '?limit=1', 'limit=1&&cursor=x',
    'cursor=x#y', 'workspaceId=' + id(), 'role=admin', 'expand=events', '__proto__=x', 'limit[]=1']) {
    for (const route of [list, attempts]) assert.throws(() => route('?' + value), invalid, value);
  }
  for (const value of ['q=', 'q=++', 'q=%00', 'q=' + 'x'.repeat(101), 'q=x&q=y',
    'status=ACTIVE', 'admission=accepted', 'icpId=' + id()]) assert.throws(() => list('?' + value), invalid);
  for (const value of ['admission=running', 'status=active', 'q=alpha', 'taskId=' + task]) {
    assert.throws(() => attempts('?' + value), invalid);
  }
  for (const patch of [{ body: {} }, { method: 'HEAD' }, { headers: { 'content-length': '10' } },
    { headers: { 'transfer-encoding': 'chunked' } }]) {
    assert.throws(() => c.list({ ...request(tasksRoot), ...patch }), invalid);
    assert.throws(() => c.run({ ...request(attempt), ...patch }, task, run), invalid);
  }
  assert.throws(() => c.detail(request(detail + '?q=x'), task), invalid);
  assert.throws(() => c.run(request(attempt + '?limit=1'), task, run), invalid);
  assert.throws(() => c.run(request(attempt), task, 'bad'), invalid);
  assert.throws(() => c.runs(request(runs), task.toUpperCase()), invalid);
});

const issued = '2020-02-01T10:01:02.123Z';
const ended = '2020-02-01T10:02:03.456Z';
const finish = { finishedAt: new Date(ended) };
const failed = { status: 'FAILED', ...finish };
const confirmed = { dispatchState: 'CONFIRMED' };
const review = { dispatchState: 'REVIEW', dispatchError: 'AUTH_REJECTED' };
const lease = { dispatchState: 'REVIEW', dispatchError: 'SEND_LEASE_EXPIRED' };
const abandoned = { dispatchState: 'ABANDONED_UNVERIFIED', status: 'CANCELLED', ...finish };
const late = { ...abandoned, dispatchState: 'LATE_ACCEPTED' };
const lateReview = { reason: 'ABANDONED', lateAcceptedAt: new Date(ended), lateEngineStatus: 'DONE' };
const scopeError = 'ICP_PRODUCT_SCOPE_INVALIDATED';
const rejected = { ...failed, dispatchState: 'REJECTED', dispatchError: scopeError, confirmation: true,
  dispatchRejectionDetails: { category: scopeError, missingMarkets: [], missingSources: [] } };
const notSent = (reason = 'FORBIDDEN', detail = {}, fields = {}) => ({
  action: 'discovery.dispatch.not_sent', detail: { reason, resumed: false, dispatchVersion: 2, ...detail }, ...fields,
});
const receipt = (kind, detail) => ({
  realm: 'service', actorId: 'saas-discovery-reconciler', action: 'discovery.dispatch.' + kind, detail,
});
const lateRejection = receipt('late_rejected', { code: 'INVALID_PLAN' });
const acceptance = (runId, status = 'RUNNING') => receipt('accepted_response', { runId, status });

// Only this fixture constructs dispatch input. The expected outputs below are
// independent of the task reader and its SQL. All rows pass the real constraints.
async function seedAttempts(person, taskId, examples) {
  const { engineDigest } = api('./dist/bff/discovery-dispatch-state.js');
  const { workspaceId, userId: requestedBy } = person;
  const rows = [], reviews = [], audits = [];
  for (const [index, example] of examples.entries()) {
    const { evidence = [], reviewRow, confirmation, body = {}, omitAttemptId, wrongDigest, ...columns } = example;
    const row = { workspaceId, requestedBy, taskId, id: id(), attempt: index + 1, status: 'RUNNING',
      createdAt: new Date(issued), budgetRef: 'internal-only', ...columns };
    if (row.dispatchState) {
      const planId = id(), attemptKey = id();
      const snapshot = { workspaceId, requestedBy, planId, body: {
        ...(!omitAttemptId && { attemptId: attemptKey }), taskRef: { taskId, taskRunId: row.id }, ...body,
      } };
      if (confirmation) {
        snapshot.planIcpId = id();
        snapshot.body.confirmationId = id();
      }
      Object.assign(row, { planId, attemptKey, dispatchSnapshot: snapshot,
        dispatchVersion: row.dispatchVersion ?? 3,
        engineRequestSha256: wrongDigest ? '0'.repeat(64) : engineDigest(workspaceId, requestedBy, planId, snapshot.body),
      });
      if (['CONFIRMED', 'LATE_ACCEPTED'].includes(row.dispatchState) && row.engineRunId === undefined)
        row.engineRunId = id();
    }
    if (reviewRow) reviews.push({ workspaceId, taskRunId: row.id, ...reviewRow });
    for (const record of evidence) audits.push({ workspaceId, actorId: requestedBy, realm: 'tenant',
      target: row.id, ...record });
    rows.push(row);
  }
  await app.withWorkspace(workspaceId, async tx => {
    await tx.taskRun.createMany({ data: rows });
    if (reviews.length) await tx.dispatchReview.createMany({ data: reviews });
  });
  for (const ws of new Set(audits.map(event => event.workspaceId))) {
    await app.withWorkspace(ws, tx => tx.auditLog.createMany({ data: audits.filter(event => event.workspaceId === ws) }));
  }
  return rows;
}

async function allowed(person, scope = 'self', runScope = scope) {
  await grant(person, 'task.read', scope);
  await grant(person, 'run.read', runScope);
}

function summary(taskId, status = 'active', createdAt = oldDate) {
  return { taskId, label: '获客任务 ' + taskId.slice(-8), status, createdAt };
}
function attemptItem(item) {
  const { asOf, ...result } = item;
  assert.equal(new Date(asOf).toISOString(), asOf);
  assert.ok(Math.abs(Date.now() - Date.parse(asOf)) < 60000);
  return result;
}
const byNewest = (a, b) => b.createdAt.localeCompare(a.createdAt) ||
  (b.taskRunId ?? b.taskId).localeCompare(a.taskRunId ?? a.taskId);
const groups = (items, field) => items.reduce((totals, item) => {
  totals[item[field]] = (totals[item[field]] ?? 0) + 1;
  return totals;
}, {});

test('D2 B2-01/02/04/05 roles, task and run grants intersect, even for an original requester', async () => {
  const { ws, wang, li, chen, zhou } = await company(), other = await company();
  const config = configFor(ws, other.ws), tasks = service(config), c = controller(tasks);
  const t1 = await addTask(li), t2 = await addTask(wang, id(), 'paused');
  const t3 = await addTask(wang), t4 = await addTask(wang), foreign = await addTask(other.wang);
  for (const [p, task] of [[wang, t1], [li, t2], [zhou, t4], [other.wang, foreign]]) await assign(p, task);
  for (const p of [wang, li, other.wang]) await allowed(p);
  await allowed(chen, 'enterprise');
  const [r1, r2] = await seedAttempts(li, t1, [{ ...confirmed, status: 'DONE', ...finish }, review]);
  const [r3] = await seedAttempts(wang, t2, [confirmed]);
  const [r4] = await seedAttempts(other.wang, foreign, [confirmed]);
  const w = await actor(wang, config), l = await actor(li, config), owner = await actor(chen, config);
  // Even a managing administrator with the separate B1 and purchase scopes
  // cannot use those grants to infer a right to read acquisition tasks.
  await scoped(ws, async () => {
    await query(`INSERT INTO employee_project_access(workspace_id,membership_id,position,scope)
      VALUES ($1,$2,'admin','enterprise')`, [ws, zhou.membershipId]);
    await query(`INSERT INTO employee_customer_access
      (workspace_id,membership_id,position,action,scope,expires_at,decision_ref)
      VALUES ($1,$2,'admin','customer.read','enterprise',now()+interval '1 hour',$3)`,
    [ws, zhou.membershipId, id()]);
  });
  const administrator = await actor(zhou, config);
  await assert.rejects(tasks.list(administrator, { limit: 20 }), forbidden);
  await membershipStatus(zhou, 'paused');
  const one = summary(t1), two = summary(t2, 'paused');
  for (const [who, expected, attempts] of [[w, [one], 2], [l, [two], 1], [owner, [one, two], 3]]) {
    const result = await c.list(request(tasksRoot, who));
    assert.deepEqual(result, { data: { items: expected.sort(byNewest), totalTasks: expected.length,
      byTaskStatus: groups(expected, 'status'), nextCursor: null } });
    let count = 0;
    for (const item of expected) {
      const url = tasksRoot + '/' + item.taskId;
      assert.deepEqual(await c.detail(request(url, who), item.taskId), { data: item });
      const { data } = await c.runs(request(url + '/runs', who), item.taskId);
      count += data.totalAttempts;
      assert.deepEqual(data.byAdmission, item === one ? { accepted: 1, pending: 1 } : { accepted: 1 });
      assert.equal(data.totalAttempts, data.items.length);
    }
    assert.equal(count, attempts);
  }
  for (const task of [t2, t3, t4, foreign, id()]) await assert.rejects(tasks.get(w, task), missing);
  for (const run of [r3.id, r4.id, r1.engineRunId, id()]) await assert.rejects(tasks.run(owner, t1, run), missing);
  await assert.rejects(tasks.run(l, t1, r1.id), missing);
  await assert.rejects(tasks.runs(w, t2, { limit: 1 }), missing);
  await revoke(wang, 'run.read');
  assert.deepEqual(await tasks.get(w, t1), { data: one });
  await assert.rejects(tasks.runs(w, t1, { limit: 1 }), forbidden);
  await assert.rejects(tasks.run(w, t1, r2.id), forbidden);
  await revoke(chen, 'run.read');
  await grant(chen, 'run.read', 'self');
  const mixed = await actor(chen, config);
  assert.deepEqual(await tasks.get(mixed, t1), { data: one });
  await assert.rejects(tasks.runs(mixed, t1, { limit: 1 }), missing);
  await assert.rejects(tasks.run(mixed, t1, r1.id), missing);
  await revoke(chen, 'task.read');
  await revoke(chen, 'run.read');
  await allowed(chen, 'self', 'enterprise');
  const reverse = await actor(chen, config);
  await assert.rejects(tasks.runs(reverse, t1, { limit: 1 }), missing);
  assert.deepEqual(await tasks.list(reverse, { limit: 1 }),
    { data: { items: [], totalTasks: 0, byTaskStatus: {}, nextCursor: null } });
  await assign(chen, t3);
  assert.deepEqual(await tasks.runs(reverse, t3, { limit: 1 }),
    { data: { items: [], totalAttempts: 0, byAdmission: {}, nextCursor: null } });
  await revoke(chen, 'task.read');
  await assert.rejects(tasks.runs(reverse, t3, { limit: 1 }), forbidden);
});

test('D2 B2-06 M01–M29 keep admission, execution status and end time separate on every surface', async () => {
  const { wang, li, ws } = await company(), other = await company();
  const taskId = await addTask(li), config = configFor(ws);
  await assign(wang, taskId);
  await allowed(wang);
  const who = await actor(wang, config);
  const c = controller(service(config)), path = tasksRoot + '/' + taskId + '/runs';
  const unsentReview = { ...review, evidence: [notSent()] };
  const candidate = { candidateEventId: id(), candidateRunId: id() };
  const linked = id();
  const fixtures = [
    ['M01', { status: 'DONE', ...finish, engineRunId: id() }, 'legacyLinked'],
    ['M02', {}, 'historicalUnknown'],
    ['M03', { ...failed, dispatchError: 'LEGACY_NOT_SENT' }, 'notSent'],
    ['M04', { ...failed, dispatchError: 'LEGACY_REJECTED' }, 'rejected'],
    ['M05', candidate, 'pending'],
    ['M06', { dispatchState: 'DISPATCHING' }, 'pending'],
    ['M07', { dispatchState: 'VERIFYING', evidence: [notSent('FORBIDDEN', { resumed: true })] }, 'pending'],
    ['M08', { ...lease, reviewRow: { reason: 'SEND_LEASE_EXPIRED' } }, 'pending'],
    ['M09', unsentReview, 'notSent'],
    ['M10', { ...lease, evidence: [notSent('SEND_LEASE_EXPIRED')] }, 'notSent'],
    ['M11', { ...unsentReview, dispatchVersion: 4 }, 'pending'],
    ['M12', { ...review, evidence: [notSent('FORBIDDEN', {}, { workspaceId: other.ws })] }, 'pending'],
    ['M13', { ...unsentReview, ...candidate }, 'pending'],
    ['M14', { ...failed, dispatchState: 'REJECTED', dispatchError: 'MANUFACTURER_NETWORK_NOT_AVAILABLE' }, 'notSent'],
    ['M15', { ...rejected, evidence: [notSent(scopeError)] }, 'notSent'],
    ['M16', rejected, 'rejected'],
    ['M17', { ...confirmed, engineRunId: null }, 'pending'],
    ['M18', { ...confirmed, status: 'QUEUED' }, 'accepted', 'QUEUED'],
    ['M19', confirmed, 'accepted', 'RUNNING'],
    ['M20', { ...confirmed, status: 'PARTIAL', ...finish }, 'accepted', 'PARTIAL', ended],
    ['M21', { ...confirmed, status: 'DONE', ...finish }, 'accepted', 'DONE', ended],
    ['M22', { ...confirmed, ...failed }, 'accepted', 'FAILED', ended],
    ['M23', { ...confirmed, status: 'CANCELLED', ...finish }, 'accepted', 'CANCELLED', ended],
    ['M24', { ...confirmed, status: 'DONE' }, 'accepted', 'DONE'],
    ['M25', { ...confirmed, ...finish }, 'accepted'],
    ['M26', abandoned, 'abandonedUnverified'],
    ['M27', { ...abandoned, confirmation: true, evidence: [lateRejection] }, 'rejected'],
    ['M28', { ...late, reviewRow: lateReview }, 'lateAccepted'],
    ['M29', late, 'pending'],
  ];
  assert.equal(fixtures.length, 29);
  // Additional branches do not change the M01–M29 acceptance denominator.
  fixtures.push(
    ['M01 contradictory legacy rejection', { ...failed, engineRunId: id(), dispatchError: 'LEGACY_REJECTED' }, 'pending'],
    ['M02 failed', failed, 'historicalUnknown'],
    ['M05 acceptance hint only', { evidence: [acceptance(id())] }, 'pending'],
    ['M08 authorization alone', review, 'pending'],
    ['M09 confirmation present', { ...unsentReview, confirmation: true }, 'pending'],
    ['M09 resumed operation', { ...unsentReview, resumeKey: id() }, 'pending'],
    ['M09 active lease', { ...unsentReview, leaseUntil: future() }, 'pending'],
    ['M10 lease and FORBIDDEN disagree', { ...lease, evidence: [notSent()] }, 'pending'],
    ['M13 verifying with candidate', { ...unsentReview, dispatchState: 'VERIFYING', ...candidate }, 'pending'],
    ['M16 resumed rejection', { ...rejected, evidence: [notSent(scopeError, { resumed: true })] }, 'rejected'],
    ['M16 conflicting candidate', { ...rejected, ...candidate }, 'pending'],
    ['M17 binding conflict', { ...confirmed, dispatchError: 'BINDING_CONFLICT' }, 'pending'],
    ['M17 review conflict', { ...confirmed, reviewRow: { reason: 'BINDING_CONFLICT' } }, 'pending'],
    ['M17 different candidate', { ...confirmed, ...candidate }, 'pending'],
    ['M17 different receipt', { ...confirmed, evidence: [acceptance(id())] }, 'pending'],
    ['M17 contradictory receipts', { ...confirmed, engineRunId: linked,
      evidence: [acceptance(linked), acceptance(linked, 'FAILED')] }, 'pending'],
    ['M19 identical evidence', { ...confirmed, engineRunId: candidate.candidateRunId, ...candidate,
      evidence: [acceptance(candidate.candidateRunId), acceptance(candidate.candidateRunId)] }, 'accepted', 'RUNNING'],
    ['M24 invalid end time', { ...confirmed, status: 'DONE', finishedAt: new Date(oldDate) }, 'accepted', 'DONE'],
    ['M25 queue with end time', { ...confirmed, status: 'QUEUED', ...finish }, 'accepted'],
    ['M27 wrong actor', { ...abandoned, evidence: [{ ...lateRejection, actorId: id() }] }, 'abandonedUnverified'],
    ['M27 not a refusal', { ...abandoned, evidence: [receipt('late_rejected', { code: 'TIMEOUT' })] }, 'abandonedUnverified'],
    ['M29 late rejection conflict', { ...late, reviewRow: lateReview, evidence: [lateRejection] }, 'pending'],
  );
  for (const [label, detail, event] of [
    ['wrong person', {}, { actorId: wang.userId }], ['other attempt', {}, { target: id() }],
    ['wrong realm', {}, { realm: 'service' }], ['redacted', { redacted: true }],
    ['redacted body', {}, { detail: { redacted: true } }], ['resumed', { resumed: true }],
    ['string resumed', { resumed: 'false' }], ['string version', { dispatchVersion: '2' }],
    ['different action', {}, { action: 'discovery.dispatch.unrelated' }],
  ]) {
    fixtures.push(['M12 ' + label, { ...review, evidence: [notSent('FORBIDDEN', detail, event)] }, 'pending']);
  }
  const rows = await seedAttempts(li, taskId, fixtures.map(([, input]) => input));
  const expected = fixtures.map(([, , admission, runStatus = null, finishedAt = null], i) =>
    ({ taskId, taskRunId: rows[i].id, createdAt: issued, admission, runStatus, finishedAt }));
  const all = async (items, filter = '') => {
    const { data } = await c.runs(request(path + '?limit=100' + filter, who), taskId);
    const actual = data.items.map(attemptItem);
    assert.deepEqual(actual.map(r => r.taskRunId), [...items].sort(byNewest).map(r => r.taskRunId));
    for (const item of items) {
      const label = fixtures[expected.indexOf(item)][0];
      assert.deepEqual(actual.find(r => r.taskRunId === item.taskRunId), item, label + ' ' + filter);
    }
    assert.deepEqual(data, { items: data.items, totalAttempts: items.length,
      byAdmission: groups(items, 'admission'), nextCursor: null });
  };
  await all(expected);
  for (const admission of Object.keys(groups(expected, 'admission'))) {
    await all(expected.filter(r => r.admission === admission), '&admission=' + admission);
  }
  for (const [i, item] of expected.entries()) {
    const { data } = await c.run(request(path + '/' + item.taskRunId, who), taskId, item.taskRunId);
    assert.deepEqual(attemptItem(data), item, fixtures[i][0] + ' detail');
  }
});

test('D2 historical and extended request digests agree with the original dispatch writer', async () => {
  const { wang, ws } = await company(), task = await addTask(wang), config = configFor(ws);
  await assign(wang, task);
  await allowed(wang);
  const who = await actor(wang, config);
  const variants = [
    { omitAttemptId: true }, {}, { body: { manufacturerNetworkRevision: 'manufacturer-network/v1' } },
    { body: { manufacturerNetworkRevision: 'manufacturer-network/v2' } }, { body: { deliveryTarget: 500 } },
    { body: { resumeRunId: id() } }, { body: { deliveryTarget: 100, resumeRunId: id() } },
    { confirmation: true, body: { deliveryTarget: 'all' } },
  ];
  const rows = await seedAttempts(wang, task, variants.flatMap(v =>
    [{ ...confirmed, ...v }, { ...confirmed, ...v, wrongDigest: true }]));
  const { data } = await service(config).runs(who, task, { limit: 100 });
  assert.deepEqual(data.byAdmission, { accepted: variants.length, pending: variants.length });
  for (const [i, row] of rows.entries()) {
    const actual = data.items.find(item => item.taskRunId === row.id);
    assert.deepEqual([actual.admission, actual.runStatus, actual.finishedAt],
      i % 2 ? ['pending', null, null] : ['accepted', 'RUNNING', null], JSON.stringify(variants[Math.floor(i / 2)]));
  }
});

test('D2 invalid rows rejected by database constraints also fail closed as isolated projection inputs', async () => {
  const { Prisma } = api('@prisma/client');
  const { taskRunProjection } = api('./dist/tenant/employee-task-access.js');
  const { wang, ws } = await company(), task = await addTask(wang);
  const badRejection = { ...rejected.dispatchRejectionDetails, missingMarkets: ['INVALID'] };
  await assert.rejects(seedAttempts(wang, task, [{ ...rejected, dispatchRejectionDetails: badRejection }]),
    error => /task_run_dispatch_shape/.test(error.message));
  const [acceptedRun, rejectedRun, lateRun] = await seedAttempts(wang, task, [confirmed, rejected,
    { ...late, reviewRow: lateReview }]);
  // Override fields in the CTE only. Never relax the table checks or alter the source rows.
  const project = (row, patch) => app.withWorkspace(ws, tx => tx.$queryRaw(Prisma.sql`
    WITH attempts AS (
      SELECT (jsonb_populate_record(NULL::public.task_run, to_jsonb(t)||${JSON.stringify(patch)}::jsonb)).*
      FROM public.task_run t WHERE t.id=${row.id}::uuid
    ) SELECT admission,run_status,finished_at FROM (${taskRunProjection}) projected`));
  for (const [row, patch] of [
    [acceptedRun, { dispatch_state: 'UNKNOWN' }], [acceptedRun, { dispatch_snapshot: null }],
    [acceptedRun, { workspace_id: id() }], [acceptedRun, { requested_by: id() }],
    [acceptedRun, { task_id: id() }], [acceptedRun, { id: id() }], [acceptedRun, { plan_id: id() }],
    [acceptedRun, { attempt_key: id() }], [rejectedRun, { dispatch_rejection_details: badRejection }],
    [rejectedRun, { dispatch_rejection_details: { ...badRejection, missingMarkets: [], missingSources: [1] } }],
    [rejectedRun, { finished_at: null }], [rejectedRun, { engine_run_id: id() }],
    [lateRun, { status: 'DONE' }], [lateRun, { engine_run_id: null }],
  ]) {
    assert.deepEqual(await project(row, patch), [{ admission: 'pending', run_status: null, finished_at: null }],
      JSON.stringify(patch));
  }
  assert.deepEqual(await project(acceptedRun, { status: 'UNRECOGNIZED' }),
    [{ admission: 'accepted', run_status: null, finished_at: null }]);
});

// Change only the PostgreSQL session setting. The caller, transaction options
// and final recheck all go through the real PrismaService.
function atZone(config, zone) {
  return service(config, { withWorkspace: (ws, work, options) => app.withWorkspace(ws, async tx => {
    await tx.$executeRaw`SELECT set_config('TimeZone',${zone},true)`;
    return work(tx);
  }, options) });
}

test('D2 B2-08 self lookback includes the exact millisecond, enterprise history ignores that bound', async () => {
  const { ws, chen, wang, li } = await company();
  const task = await addTask(li), config = configFor(ws);
  await assign(wang, task, issued);
  await allowed(wang);
  await allowed(chen, 'enterprise');
  const self = await actor(wang, config), all = await actor(chen, config);
  const timestamps = ['2020-02-01T10:01:02.122Z', issued, '2020-02-01T10:01:02.124Z'];
  const rows = await seedAttempts(li, task, timestamps.map(time => ({ ...confirmed, createdAt: new Date(time) })));
  for (const zone of ['UTC', 'Asia/Shanghai']) {
    const tasks = atZone(config, zone);
    await assert.rejects(tasks.run(self, task, rows[0].id), missing);
    for (const [who, count] of [[self, 2], [all, 3]]) {
      const { data } = await tasks.runs(who, task, { limit: 100 });
      assert.equal(data.totalAttempts, count);
      assert.deepEqual(data.byAdmission, { accepted: count });
      assert.deepEqual(data.items.map(r => r.createdAt), [...timestamps].reverse().slice(0, count));
      const oldest = await tasks.run(who, task, rows[3 - count].id);
      assert.equal(oldest.data.createdAt, timestamps[3 - count]);
    }
  }
});

async function allPages(expected, limit, read, attempts = false) {
  const totals = attempts ? { totalAttempts: expected.length, byAdmission: groups(expected, 'admission') } :
    { totalTasks: expected.length, byTaskStatus: groups(expected, 'status') };
  let cursor;
  for (let start = 0; start < expected.length; start += limit) {
    const { data } = await read({ limit, ...(cursor && { cursor }) });
    const { items, nextCursor, ...metadata } = data;
    assert.deepEqual(metadata, totals);
    assert.deepEqual(attempts ? items.map(attemptItem) : items, expected.slice(start, start + limit));
    if (start + limit < expected.length) {
      assert.ok(nextCursor && nextCursor !== cursor);
      cursor = nextCursor;
    } else assert.equal(nextCursor, null);
  }
}

test('D2 B2-03 a hidden prefix, equal timestamps, neutral search and filtered totals survive all page sizes', async () => {
  const { ws, wang, li } = await company(), config = configFor(ws);
  const hidden = await scoped(ws, async () => {
    const result = await query(`INSERT INTO acquisition_task(id,workspace_id,name,created_by,created_at,updated_at)
      SELECT gen_random_uuid(),$1,'Hidden',$2,'2021-01-01',now() FROM generate_series(1,1701) RETURNING id`,
    [ws, wang.userId]);
    await query(`INSERT INTO employee_task_responsibility(workspace_id,task_id,owner_membership_id,version,decision_ref)
      SELECT workspace_id,id,$2,1,id::text FROM acquisition_task WHERE workspace_id=$1`, [ws, li.membershipId]);
    return result[0].id;
  });
  const expected = [];
  for (let n = 0; n < 101; n++) {
    const taskId = id().slice(0, -8) + (n < 2 ? 'deadbeef' : String(n).padStart(8, '0'));
    const status = ['active', 'paused', 'archived'][n % 3];
    await addTask(li, taskId, status);
    await assign(wang, taskId);
    expected.push(summary(taskId, status));
  }
  await allowed(wang);
  const who = await actor(wang, config), tasks = service(config);
  const parent = expected[0].taskId;
  const rows = await seedAttempts(wang, parent, Array.from({ length: 101 }, (_, n) => n % 2 ? review : confirmed));
  const attempts = rows.map((r, n) => ({ taskId: parent, taskRunId: r.id, createdAt: issued,
    admission: n % 2 ? 'pending' : 'accepted', runStatus: n % 2 ? null : 'RUNNING', finishedAt: null })).sort(byNewest);
  expected.sort(byNewest);
  for (const limit of [1, 20, 100]) {
    await allPages(expected, limit, filters => tasks.list(who, filters));
    await allPages(attempts, limit, filters => tasks.runs(who, parent, filters), true);
  }
  await allPages(expected.filter(r => r.status === 'paused'), 20, filters =>
    tasks.list(who, { ...filters, status: 'paused' }));
  await allPages(attempts.filter(r => r.admission === 'accepted'), 20, filters =>
    tasks.runs(who, parent, { ...filters, admission: 'accepted' }), true);
  for (const [q, matches] of [[originalName, []], ['Hidden', []], [hidden, []], [parent, [summary(parent)]],
    [summary(parent).label, expected.filter(r => r.taskId.endsWith('deadbeef'))]]) {
    assert.deepEqual(await tasks.list(who, { q, limit: 20 }), { data: { items: matches, nextCursor: null,
      totalTasks: matches.length, byTaskStatus: groups(matches, 'status') } });
  }
});

async function cursorFixture() {
  const people = await company(), { wang, li, chen, ws } = people;
  const config = configFor(ws), tasks = service(config);
  const first = await addTask(wang, id(), 'active', issued);
  const second = await addTask(li), hidden = await addTask(wang);
  await assign(wang, first, issued);
  await assign(wang, second);
  await assign(li, hidden);
  await allowed(wang);
  await allowed(chen, 'enterprise');
  const who = await actor(wang, config);
  return { ...people, config, tasks, first, second, hidden, who };
}
const pauseTask = (ws, task) => scoped(ws, () =>
  query("UPDATE acquisition_task SET status='paused' WHERE id=$1 RETURNING id", [task]));

test('D2 cursor binds the original session and filters before classifying expiration or a changed view', async () => {
  const { jwtVerify, SignJWT } = api('jose');
  const { config, tasks, who, wang, chen, ws, first, second, hidden } = await cursorFixture();
  const filters = { q: '获客任务', status: 'active', limit: 1 };
  const page = await tasks.list(who, filters);
  const cursor = page.data.nextCursor, next = { ...filters, cursor };
  const type = 'gain-employee-task-page+jwt';
  const secret = new TextEncoder().encode(config.EMPLOYEE_TASK_CURSOR_KEY);
  const { payload } = await jwtVerify(cursor, secret, { algorithms: ['HS256'], typ: type });
  assert.equal(payload.afterId, first);
  assert.equal(payload.afterAt, issued);
  assert.equal(payload.exp - payload.iat, 300);
  for (const privateField of [filters.q, who.jti, who.userId, second, hidden, originalName]) {
    assert.equal(JSON.stringify(payload).includes(privateField), false);
  }
  const short = { ...who, initialExp: Math.floor(Date.now() / 1000) + 40 };
  const shortPage = await tasks.list(short, filters);
  assert.equal((await jwtVerify(shortPage.data.nextCursor, secret)).payload.exp, short.initialExp);
  const sign = (patch, typ = type) => new SignJWT({ ...payload, ...patch })
    .setProtectedHeader({ alg: 'HS256', typ }).sign(secret);
  const past = { iat: payload.iat - 120, exp: payload.iat - 1 };
  const expiredCursor = await sign(past);
  await assert.rejects(tasks.list(who, { ...filters, cursor: expiredCursor }), changed);
  for (const bad of ['not-a-cursor', cursor + 'x', await sign({ v: 2 }), await sign({ unexpected: true }),
    await sign({ exp: payload.iat + 301 }), await sign({ afterAt: 'bad' }), await sign({}, 'gain-customer-page+jwt'),
    await sign({ ...past, afterId: 'bad' })]) {
    await assert.rejects(tasks.list(who, { ...filters, cursor: bad }), invalid);
  }
  for (const token of [cursor, expiredCursor]) {
    for (const patch of [{ limit: 2 }, { status: 'paused' }, { q: 'different' }]) {
      await assert.rejects(tasks.list(who, { ...filters, ...patch, cursor: token }), invalid);
    }
    for (const other of [await actor(wang, config), await actor(chen, config)]) {
      await assert.rejects(tasks.list(other, { ...filters, cursor: token }), invalid);
    }
  }
  await pauseTask(ws, hidden);
  await scoped(ws, () => query("UPDATE acquisition_task SET name='Unpublished change' WHERE id=$1", [first]));
  assert.deepEqual(await tasks.list(who, next), { data: {
    items: [summary(second)], totalTasks: 2, byTaskStatus: { active: 2 }, nextCursor: null,
  } });
  await pauseTask(ws, second);
  await assert.rejects(tasks.list(who, next), changed);
  await revoke(wang, 'task.read');
  for (const token of [cursor, expiredCursor, 'malformed']) {
    await assert.rejects(tasks.list(who, { ...filters, cursor: token }), forbidden);
  }
  await grant(wang, 'task.read');
  await assert.rejects(tasks.list(who, next), forbidden);
  assert.equal((await tasks.list(await actor(wang, config), filters)).data.totalTasks, 1);
});

test('D2 attempt cursors bind the parent, scope, filter and grant expiry and do not reveal hidden parents', async () => {
  const { jwtVerify } = api('jose');
  const { config, tasks, wang, first, second, hidden } = await cursorFixture();
  await revoke(wang, 'run.read');
  const until = new Date(Date.now() + 90000);
  await grant(wang, 'run.read', 'self', id(), until);
  const who = await actor(wang, config);
  await seedAttempts(wang, first, [confirmed, confirmed, review]);
  const filters = { admission: 'accepted', limit: 1 };
  const { data } = await tasks.runs(who, first, filters);
  const cursor = data.nextCursor;
  const { payload } = await jwtVerify(cursor, new TextEncoder().encode(config.EMPLOYEE_TASK_CURSOR_KEY));
  assert.equal(payload.exp, Math.floor(until.getTime() / 1000));
  assert.equal((await tasks.runs(who, first, { ...filters, cursor })).data.nextCursor, null);
  await assert.rejects(tasks.runs(who, second, { ...filters, cursor }), invalid);
  await assert.rejects(tasks.runs(who, hidden, { ...filters, cursor }), missing);
  await assert.rejects(tasks.runs(who, first, { ...filters, admission: 'pending', cursor }), invalid);
  await assert.rejects(tasks.list(who, { limit: 1, cursor }), invalid);
  await revoke(wang, 'run.read');
  await assert.rejects(tasks.runs(who, first, { ...filters, cursor }), forbidden);
});

const audits = (ws, user) => scoped(ws, () => query(`SELECT actor_id,realm,action,target,detail FROM audit_log
  WHERE workspace_id=$1 AND actor_id=$2 AND action LIKE 'employee.task.read.%' ORDER BY at`, [ws, user]));

test('D2 a second client changes authority between reads: discard the whole page and audit the result', async () => {
  for (const [change, failure, reason] of [
    [f => pauseTask(f.ws, f.hidden), null, 'granted'],
    [f => pauseTask(f.ws, f.second), changed, 'TASK_VIEW_CHANGED'],
    [f => revoke(f.wang, 'task.read'), forbidden, 'TASK_ACTION_DENIED'],
    [f => membershipStatus(f.wang, 'paused'), forbidden, 'TASK_ACTION_DENIED'],
    [f => sessions(f.config).revoke(f.who.jti), expired, 'AUTH_REQUIRED'],
    [f => { f.config.EMPLOYEE_TASK_READ_ENABLED = false; }, closed, 'COMPANY_ACCESS_PENDING'],
  ]) {
    const f = await cursorFixture(), calls = [];
    const tasks = service(f.config, { async withWorkspace(ws, read, options) {
      calls.push({ ws, options });
      const result = await app.withWorkspace(ws, read, options);
      if (calls.length === 1) await change(f);
      return result;
    } });
    const reading = tasks.list(f.who, { limit: 1, q: '获客任务' });
    if (failure) await assert.rejects(reading, failure);
    else assert.equal((await reading).data.totalTasks, 2);
    assert.equal(calls.length, failure ? 3 : 2);
    for (const { ws, options } of calls) {
      assert.equal(ws, f.ws);
      assert.equal(options.requireTopLevel, true);
      assert.equal(options.isolationLevel, 'ReadCommitted');
    }
    const log = await audits(f.ws, f.wang.userId);
    assert.equal(log.length, 1);
    const { detail } = log[0];
    assert.equal(log[0].action, failure ? 'employee.task.read.discarded' : 'employee.task.read.granted');
    assert.equal(log[0].realm, 'tenant');
    assert.equal(log[0].target, null);
    assert.equal(detail.result, reason);
    assert.equal(detail.action, 'task.list');
    assert.equal(detail.membershipId, f.wang.membershipId);
    assert.match(detail.decisionVersion, /^[a-f0-9]{64}$/);
    assert.deepEqual(Object.keys(detail).sort(), ['action', 'decisionVersion', 'enterpriseId', 'membershipId',
      'requestId', 'result', ...(failure ? [] : ['count'])].sort());
    for (const value of [f.first, f.second, f.hidden, f.who.jti, '获客任务', originalName]) {
      assert.equal(JSON.stringify(log).includes(value), false);
    }
  }
});

test('D2 unavailable schema, audit failure and nested snapshots never become an empty success', async () => {
  const { ws, who, wang, tasks, first } = await cursorFixture();
  await query('ALTER TABLE employee_task_access NO FORCE ROW LEVEL SECURITY');
  try {
    await assert.rejects(tasks.list(who, { limit: 1 }), unavailable);
    await admin.verify();
  } finally { await query('ALTER TABLE employee_task_access FORCE ROW LEVEL SECURITY'); }
  await query('REVOKE INSERT ON audit_log FROM gain_saas_app');
  try {
    await assert.rejects(tasks.get(who, first), unavailable);
    assert.deepEqual(await audits(ws, wang.userId), []);
  } finally { await query('GRANT INSERT ON audit_log TO gain_saas_app'); }
  await app.withWorkspace(ws, () => assert.rejects(tasks.get(who, first), unavailable));
  assert.deepEqual(await tasks.get(who, first), { data: summary(first, 'active', issued) });
  assert.equal((await audits(ws, wang.userId)).length, 1);
});

test('D2 B2-09/10 original controls require their own authority even for the new reader and the company owner', async () => {
  const { canStopTaskRun, discoveryExecutionCurrent } = api('./dist/bff/discovery-execution-authority.js');
  const { ws, wang, li, chen } = await company(), config = configFor(ws);
  const task = await addTask(wang, id(), 'paused');
  await assign(li, task);
  await allowed(li);
  await allowed(chen, 'enterprise');
  const [run] = await seedAttempts(wang, task, [{ ...confirmed, confirmation: true, createdAt: new Date() }]);
  const canStop = (p, runId = run.engineRunId) => app.withWorkspace(ws,
    tx => canStopTaskRun(tx, ws, p.userId, runId, true));
  const canReuse = p => app.withWorkspace(ws, tx => discoveryExecutionCurrent(tx, {
    workspaceId: ws, planId: run.planId, requestedBy: p.userId, createdAt: run.createdAt,
    confirmationId: run.dispatchSnapshot.body.confirmationId,
  }));
  assert.equal(await canStop(wang), true);
  assert.equal(await canReuse(wang), true);
  for (const p of [chen, li]) {
    const who = await actor(p, config);
    const { data } = await service(config).run(who, task, run.id);
    assert.deepEqual(attemptItem(data), { taskId: task, taskRunId: run.id, admission: 'accepted',
      createdAt: run.createdAt.toISOString(), runStatus: 'RUNNING', finishedAt: null });
    assert.equal(await canStop(p), false);
    assert.equal(await canReuse(p), false);
  }
  assert.equal(await canStop(wang, id()), false);
  await membershipStatus(wang, 'paused');
  await membershipStatus(wang, 'active');
  assert.equal(await canStop(wang), false);
  assert.equal(await canReuse(wang), false);
  const persisted = await app.withWorkspace(ws, tx => tx.taskRun.findMany({
    where: { taskId: task }, select: { id: true, requestedBy: true, engineRunId: true, dispatchSnapshot: true,
      attemptKey: true, status: true, dispatchVersion: true },
  }));
  assert.deepEqual(persisted, [{ id: run.id, requestedBy: wang.userId, engineRunId: run.engineRunId,
    dispatchSnapshot: run.dispatchSnapshot, attemptKey: run.attemptKey, status: 'RUNNING', dispatchVersion: 3 }]);
});

test('D2 identity-only reads do not enroll the legacy workspace or remove its existing task routes', async () => {
  const { TenantGuard } = api('./dist/tenant/tenant.guard.js');
  const { SESSION_COOKIE } = api('./dist/tenant/session.service.js');
  const workspaceId = id(), userId = id(), config = configFor(workspaceId);
  await scoped(workspaceId, async () => {
    await query(`INSERT INTO workspace(id,name,onboarding_company_id,onboarding_completed_at,updated_at)
      VALUES ($1,'Legacy',gen_random_uuid(),now(),now())`, [workspaceId]);
    await query('INSERT INTO users(id,email,password_hash,updated_at) VALUES ($1,$2,$3,now())',
      [userId, userId + '@example.invalid', id()]);
    await query(`INSERT INTO membership(id,user_id,workspace_id,role)
      VALUES (gen_random_uuid(),$1,$2,'member')`, [userId, workspaceId]);
  });
  const session = sessions(config), guard = new TenantGuard(session, app);
  const { token } = await session.issue(userId, workspaceId, 'member');
  for (const [method, path] of [['GET', '/api/tasks'], ['POST', '/api/tasks/' + id() + '/runs'],
    ['PATCH', '/api/tasks/' + id()], ['POST', '/api/discovery-runs/' + id() + '/cancel']]) {
    const req = { method, path, cookies: { [SESSION_COOKIE]: token } };
    assert.ok(await guard.canActivate({ switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }) }));
    assert.equal(req.tenant.identityOnly, undefined);
    await assert.rejects(service(config).list(req.tenant, { limit: 20 }), closed);
  }
});

test('D2 the final statement catches a change after the grant audit and rolls that audit back', async () => {
  const { ws, who, config, second } = await cursorFixture();
  let grants = 0;
  const db = {
    withWorkspace: (scope, read, options) => app.withWorkspace(scope, tx => {
      const auditLog = { async create(input) {
        const row = await tx.auditLog.create(input);
        if (input.data.action === 'employee.task.read.granted') {
          grants++;
          // Commit on the independent issuer connection while T4 is open.
          await pauseTask(ws, second);
        }
        return row;
      } };
      return read(new Proxy(tx, {
        get: (target, property) => property === 'auditLog' ? auditLog : target[property],
      }));
    }, options),
  };
  await assert.rejects(service(config, db).list(who, { limit: 1 }), changed);
  assert.equal(grants, 1);
  const log = await audits(ws, who.userId);
  assert.deepEqual(log.map(r => [r.action, r.detail.result]), [['employee.task.read.discarded', 'TASK_VIEW_CHANGED']]);
  assert.deepEqual((await service(config).list(who, { limit: 1 })).data.byTaskStatus, { active: 1, paused: 1 });
});

async function deadlineFixture(sessionFirst) {
  const { ws, wang } = await company(), config = configFor(ws);
  await assign(wang, await addTask(wang));
  await assign(wang, await addTask(wang));
  // Keep PostgreSQL's real clock well before expiry. Only the application clock moves.
  const deadline = (Math.floor(Date.now() / 1000) + 120) * 1000 + 750;
  await grant(wang, 'task.read', 'self', id(), sessionFirst ? future() : new Date(deadline));
  const who = await actor(wang, config);
  if (sessionFirst) {
    await app.withWorkspace(ws, tx => tx.session.update({
      where: { jti: who.jti }, data: { expiresAt: new Date(deadline) },
    }));
  }
  return { ws, wang, config, who, deadline };
}

for (const [cause, failure, reason] of [
  ['grant', forbidden, 'TASK_ACTION_DENIED'],
  ['session', expired, 'AUTH_REQUIRED'],
]) {
  test(`D2 N-01 a cursor cannot outlive the last fractional second of the ${cause}`, async t => {
    const { ws, config, who, deadline } = await deadlineFixture(cause === 'session');
    t.mock.method(Date, 'now', () => deadline - 500);
    const tasks = service(config);
    await assert.rejects(tasks.list(who, { limit: 1 }), failure);
    const log = await audits(ws, who.userId);
    assert.deepEqual(log.map(r => [r.action, r.detail.result]), [['employee.task.read.discarded', reason]]);
    // The same two tasks are still readable when no cursor needs to be signed.
    const { data } = await tasks.list(who, { limit: 2 });
    assert.equal(data.items.length, 2);
    assert.equal(data.nextCursor, null);
  });

  test(`D2 N-02 ${cause} expiry after T4 commit discards the response and links both audits`, async t => {
    const { ws, wang, config, who, deadline } = await deadlineFixture(cause === 'session');
    let now = deadline - 10000, commits = 0, committed;
    t.mock.method(Date, 'now', () => now);
    const tasks = service(config, { async withWorkspace(scope, read, options) {
      const result = await app.withWorkspace(scope, read, options);
      if (++commits === 2) {
        committed = await audits(ws, who.userId);
        now = deadline;
      }
      return result;
    } });
    await assert.rejects(tasks.list(who, { limit: 1, q: '获客任务' }), failure);
    assert.equal(committed.length, 1);
    const { requestId, decisionVersion, enterpriseId } = committed[0].detail;
    assert.match(requestId, /^[a-f0-9-]{36}$/);
    assert.match(decisionVersion, /^[a-f0-9]{64}$/);
    const decision = { requestId, decisionVersion, enterpriseId, membershipId: wang.membershipId, action: 'task.list' };
    const event = { actor_id: who.userId, realm: 'tenant', target: null };
    assert.deepEqual(committed, [{ ...event, action: 'employee.task.read.granted',
      detail: { ...decision, result: 'granted', count: 1 } }]);
    assert.deepEqual(await audits(ws, who.userId), [...committed, { ...event, action: 'employee.task.read.discarded',
      detail: { ...decision, result: `POST_COMMIT_${reason}` } }]);
  });
}
