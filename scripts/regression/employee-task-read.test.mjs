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
