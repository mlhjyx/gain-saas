import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID as id } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

export const api = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const { Client } = api('pg');
const { AdminDatabase } = api('./dist/admin/admin-database.js');
const { PrismaService } = api('./dist/shared/prisma.service.js');
const migrations = new URL('../../apps/server/prisma/migrations/', import.meta.url);
export const migration = name => readFileSync(new URL(name + '/migration.sql', migrations), 'utf8');
export const dispatchMigrations = [
  '20270101153000_dispatch_shape_v4',
  '20270101153100_validate_dispatch_shape_v4',
];
export const eventCursorMigrations = [
  '20270101090000_event_inbox_projection_applied_col',
  '20270101090100_event_inbox_created_cursor_idx',
  '20270101090200_event_inbox_applied_cursor_idx',
];
export const oldDate = '2020-01-01T00:00:00.123Z';
export const originalName = 'PrivateCompany RedactedUser';

// Each suite owns its cluster, database connections and shutdown hook.
export function createEmployeeFixture({ autoCleanup = true } = {}) {
  const clients = [];
  let owner, tenantWriter, socket, stop;
  async function close() {
    try { await Promise.all(clients.map(disconnect => disconnect())); } finally { stop?.(); }
  }
  // A caller hosting a browser and HTTP service owns the shutdown order.
  if (autoCleanup) after(close);

  // Run the pinned server in a private directory. The socket is relative to PGDATA,
  // so concurrent suites have no shared ports, databases or filesystem names.
  function localPostgres() {
    const { initdb, pg_ctl } = createRequire(api.resolve('embedded-postgres'))(
      '@embedded-postgres/' + process.platform + '-' + process.arch);
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'employee-pg-')));
    const run = (bin, ...args) => execFileSync(bin, args, {
      cwd: dir, env: { HOME: dir, LC_ALL: 'C' }, timeout: 20000, killSignal: 'SIGKILL', stdio: 'pipe',
    });
    const cleanup = () => {
      if (existsSync(join(dir, 'postmaster.pid'))) run(pg_ctl, '-D', dir, '-m', 'fast', '-w', 'stop');
      rmSync(dir, { recursive: true, force: true });
      process.off('exit', cleanup);
    };
    process.once('exit', cleanup);
    if (autoCleanup) {
      process.once('SIGINT', () => process.exit(130));
      process.once('SIGTERM', () => process.exit(143));
    }
    stop = cleanup;
    run(initdb, '-D', dir, '-U', 'bootstrap', '--auth-local=trust', '--auth-host=reject',
      '--no-sync', '--locale=C', '-E', 'UTF8');
    run(pg_ctl, '-D', dir, '-l', join(dir, 'startup.log'), '-w', 'start',
      '-o', '-F -k . -c listen_addresses= -c timezone=UTC -c log_min_error_statement=panic');
    return dir;
  }

  async function connect(user, database = 'employee_fixture') {
    const client = new Client({ host: socket, user, port: 5432, database, ssl: false,
      password: id(), options: '-c timezone=UTC', connectionTimeoutMillis: 5000 });
    await client.connect();
    clients.push(() => client.end());
    return client;
  }

  async function prepareDatabase(beforeMigration) {
    socket = localPostgres();
    const bootstrap = await connect('bootstrap', 'postgres');
    const { rows } = await bootstrap.query(`SELECT current_setting('data_directory') AS dir, current_setting('server_version_num')::int / 10000 AS major,
      inet_server_addr() IS NULL AND current_setting('listen_addresses')='' AS isolated`);
    assert.deepEqual(rows, [{ dir: socket, major: 18, isolated: true }]);
    await bootstrap.query(`CREATE ROLE saas_owner LOGIN; CREATE ROLE gain_saas_app LOGIN;
      CREATE ROLE gain_saas_admin LOGIN`);
    await bootstrap.query('CREATE DATABASE employee_fixture OWNER saas_owner');
    owner = await connect('saas_owner');
    // The historical role migration revokes grants on this Prisma bookkeeping table.
    await owner.query('CREATE TABLE _prisma_migrations (id text PRIMARY KEY)');
    for (const name of readdirSync(migrations).sort()) {
      if (/^\d{14}_/.test(name) && (beforeMigration === undefined || name < beforeMigration)) {
        try { await owner.query(migration(name)); }
        catch (error) { throw new Error('Failed to prepare ' + name, { cause: error }); }
      }
    }
    // The independently provisioned admin login has the existing support rights
    // from deploy/engine-integration.md. It receives no task or organization privileges.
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
    const url = user => 'postgresql://' + user + '@localhost/employee_fixture?connection_limit=2&host='
      + encodeURIComponent(socket);
    const app = new PrismaService({ datasourceUrl: url('gain_saas_app'), enforcePrincipal: true });
    const admin = new AdminDatabase({ databaseUrl: url('gain_saas_admin') });
    clients.push(() => app.$disconnect(), () => admin.$disconnect());
    for (const db of [app, admin]) {
      assert.deepEqual(await db.$queryRaw`SELECT inet_server_addr() IS NULL AS local`, [{ local: true }]);
      await db.onModuleInit();
    }
    return { owner, app, admin, tenantWriter, appUrl: url('gain_saas_app') };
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

  async function addTask(person, taskId = id(), status = 'active', createdAt = oldDate) {
    await scoped(person.workspaceId, () => query(`INSERT INTO acquisition_task
      (workspace_id,id,name,status,created_by,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6::timestamptz AT TIME ZONE 'UTC',now())`,
    [person.workspaceId, taskId, originalName, status, person.userId, createdAt]));
    return taskId;
  }

  // Synthetic intake and activated appointments are prerequisites, not tests of
  // login or onboarding. Run the real execution, receipt and continuity triggers.
  async function company({ hashes, pendingOwner = false } = {}) {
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
      if (!pendingOwner) {
        await query("UPDATE users SET status='active',password_hash=$2 WHERE id=$1", [chen.userId, id()]);
        await query("UPDATE membership SET status='active' WHERE id=$1", [chen.membershipId]);
        await query('UPDATE enterprise_owner_activation SET activated_at=now() WHERE workspace_id=$1', [ws]);
      }
      for (const p of [wang, li, zhou]) {
        const opening = id();
        const fingerprint = hashes ? hashes.requestHash([ws, chen.userId, 'create', opening,
          'Employee', p.userId + '@example.invalid', p.position]) : 'fixture';
        await query(`INSERT INTO employee_operation(workspace_id,request_id,actor_id,membership_id,action,
          fingerprint,notification) VALUES ($1,$2,$3,$4,'create',$5,'unavailable')`,
        [ws, opening, chen.membershipId, p.membershipId, fingerprint]);
        await query(`INSERT INTO employee_activation(workspace_id,membership_id,user_id,request_id,activated_at)
          VALUES ($1,$2,$3,$4,now())`, [ws, p.membershipId, p.userId, opening]);
      }
    });
    return { ws, ref, chen, wang, li, zhou };
  }

  return { prepareDatabase, connect, query, scoped, addTask, company, close };
}
