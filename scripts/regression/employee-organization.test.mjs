// E04-B3-A. Use the real tenant guard, controllers, transactions, grants and
// forced RLS on synthetic appointments. No HTTP server or delivery channel.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID as id } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { api, createEmployeeFixture, migration, oldDate } from './employee-postgres-fixture.mjs';

const { loadConfig } = api('./dist/config/configuration.js');
const { IdempotencyService } = api('./dist/shared/idempotency.service.js');
const { AuthThrottleService } = api('./dist/shared/auth-throttle.service.js');
const { employeeOrganizationSchemaReady, employeeTaskSchemaReady,
  employeeCustomerSchemaReady } = api('./dist/shared/prisma.service.js');
const { SessionService, SESSION_COOKIE } = api('./dist/tenant/session.service.js');
const { TenantGuard } = api('./dist/tenant/tenant.guard.js');
const { EmployeeNotification, EmployeesController } = api('./dist/tenant/employees.controller.js');
const { EmployeeOrganizationController } = api('./dist/tenant/employee-organization.controller.js');
const { EmployeeOrganizationService } = api('./dist/tenant/employee-organization.service.js');
const { EmployeeTasksService } = api('./dist/tenant/employee-tasks.service.js');
const { issueCustomerAccess } = api('./dist/tenant/employee-customer-access.js');
const { EmployeeProjectsController } = api('./dist/tenant/employee-projects.controller.js');
const { prepareDatabase, company, connect, query, scoped, addTask } = createEmployeeFixture();
const upgrade = '20261227090500_employee_organization';
const root = '/api/employees/organization';
const key = () => randomBytes(32).toString('hex');
const command = (extra = {}) => ({ requestId: id(), reason: '人员安排', ...extra });
const validVersion = /^[a-f0-9]{64}$/u;
const denied = (status, code) => error => {
  assert.equal(error.getStatus?.(), status, error.message);
  assert.equal(error.getResponse().error.code, code);
  return true;
};
const invalid = denied(400, 'VALIDATION_ERROR');
const closed = denied(403, 'COMPANY_ACCESS_PENDING');
const managementDenied = denied(403, 'EMPLOYEE_MANAGEMENT_DENIED');
const stale = denied(409, 'ORGANIZATION_CHANGED');
const changed = denied(409, 'EMPLOYEE_CHANGED');
const conflict = denied(409, 'REQUEST_CONFLICT');
const unavailable = denied(503, 'EMPLOYEE_ORGANIZATION_UNAVAILABLE');
const noPrivilege = error => error.code === '42501';
let owner, app, admin, tenantWriter, hashes, existing;

function controllers(f, patch = {}) {
  const config = { ...f.config, ...patch };
  const service = new EmployeeOrganizationService(app, config, f.realtime);
  return { ...f, config, organization: new EmployeeOrganizationController(service),
    employees: new EmployeesController(app, new EmployeeNotification(), hashes,
      new AuthThrottleService(app, config), f.realtime, config) };
}

async function workplace() {
  const people = await company({ hashes });
  const { ws, chen, zhou } = people;
  const config = {
    NODE_ENV: 'test', SESSION_TTL_MINUTES: 60, SESSION_SECRET: key(),
    EMPLOYEE_ORGANIZATION_ENABLED: true, EMPLOYEE_ORGANIZATION_WORKSPACES: [ws],
    EMPLOYEE_TASK_READ_ENABLED: true, EMPLOYEE_TASK_WORKSPACES: [ws], EMPLOYEE_TASK_CURSOR_KEY: key(),
    EMPLOYEE_CUSTOMER_READ_ENABLED: true, EMPLOYEE_CUSTOMER_WORKSPACES: [ws],
    FOLLOWUP_ENGAGEMENTS_ENABLED: true,
  };
  // Capture invalidations while leaving session issuance and revocation to PostgreSQL.
  const disconnected = [], closedSessions = [];
  const realtime = {
    disconnectWorkspaceAccess: (...args) => disconnected.push(args),
    disconnectSessions: rows => closedSessions.push(...rows.map(row => row.jti)),
  };
  const sessions = new SessionService(config, app, realtime);
  const login = person => sessions.issue(person.userId, ws, person.role);
  return controllers({ ...people, config, realtime, disconnected, closedSessions, sessions, login,
    guard: new TenantGuard(sessions, app), leader: await login(chen), manager: await login(zhou) });
}

async function request(f, who, originalUrl, method = 'GET', body) {
  const req = { originalUrl, method, body, headers: {}, cookies: { [SESSION_COOKIE]: who.token } };
  const headers = new Map();
  const res = { cookie() {}, clearCookie() {}, setHeader: (name, value) => headers.set(name, value) };
  try {
    await f.guard.canActivate({ switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) });
  } finally {
    if (originalUrl.startsWith(root)) assert.equal(headers.get('Cache-Control'), 'private, no-store');
  }
  return req;
}

async function list(f, who = f.leader) {
  return (await f.organization.list(await request(f, who, root))).data;
}

async function directory(f, who = f.leader) {
  return (await f.employees.list(await request(f, who, '/api/employees'))).data;
}

async function write(f, who, action, target, body) {
  const paths = { createDepartment: '/departments', disableDepartment: '/departments/' + target + '/disable',
    change: '/members/' + target + '/change', grant: '/managers/' + target + '/grant',
    revoke: '/managers/' + target + '/revoke' };
  const req = await request(f, who, root + paths[action], 'POST', body);
  const result = action === 'createDepartment' ? await f.organization.createDepartment(req, body)
    : await f.organization[action](req, target, body);
  assert.deepEqual(Object.keys(result.data).sort(), ['id', 'replayed']);
  assert.equal(typeof result.data.replayed, 'boolean');
  return result.data;
}

const create = async (f, name = '华东') =>
  (await write(f, f.leader, 'createDepartment', null, command({ name }))).id;
const member = (view, person) => {
  const item = view.members.find(row => row.id === person.membershipId);
  assert.ok(item, 'expected employee in authorized directory');
  assert.match(item.version, validVersion);
  return item;
};
async function transfer(f, person, position, departmentId, who = f.leader) {
  const { version } = member(await list(f, who), person);
  return write(f, who, 'change', person.membershipId, command({ version, position, departmentId }));
}
async function scope(f, action, person = f.wang) {
  const view = await list(f);
  const body = command({ membershipId: person.membershipId, version: member(view, person).version,
    managerVersion: member(view, f.zhou).version });
  return write(f, f.leader, action, f.zhou.membershipId, body);
}
async function disable(f, departmentId) {
  const { version } = (await list(f)).departments.find(row => row.id === departmentId);
  assert.match(version, validVersion);
  return write(f, f.leader, 'disableDepartment', departmentId, command({ version }));
}
async function employee(f, person, who = f.leader) {
  const item = (await directory(f, who)).employees.find(row => row.id === person.membershipId);
  assert.ok(item);
  return item;
}
async function status(f, action, person, who = f.leader, body) {
  const { membershipId } = person;
  body ??= command({ statusVersion: (await employee(f, person, who)).statusVersion });
  const req = await request(f, who, '/api/employees/' + membershipId + '/' + action, 'POST', body);
  return f.employees[action](req, membershipId, body);
}

before(async () => {
  ({ owner, app, admin, tenantWriter } = await prepareDatabase(upgrade));
  hashes = new IdempotencyService(app);
  existing = await workplace();
});

test('B3-A the upgrade is optional for unselected companies, required for enabled management', async () => {
  const defaults = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'unused', SESSION_SECRET: key(),
    ENGINE_JWT_PRIVATE_KEY: key(), ENGINE_JWT_KEY_ID: id(), ENGINE_JWT_ISSUER: 'fixture' });
  assert.equal(defaults.EMPLOYEE_ORGANIZATION_ENABLED, false);
  assert.deepEqual(defaults.EMPLOYEE_ORGANIZATION_WORKSPACES, []);
  assert.equal(await employeeOrganizationSchemaReady(app), false);
  assert.equal(await employeeTaskSchemaReady(app), true);
  assert.equal(await employeeCustomerSchemaReady(app), true);
  await admin.verify();
  for (const patch of [defaults, { EMPLOYEE_ORGANIZATION_WORKSPACES: [] },
    { EMPLOYEE_ORGANIZATION_WORKSPACES: [id()] }]) {
    const off = controllers(existing, patch);
    await assert.rejects(list(off), closed);
    assert.equal((await directory(off, off.manager)).employees.length, 4);
  }
  await assert.rejects(directory(controllers(existing, { EMPLOYEE_ORGANIZATION_ENABLED: false }), existing.manager), unavailable);
  await assert.rejects(list(existing), unavailable);
  await assert.rejects(directory(existing, existing.manager), unavailable);
});

test('neither runtime login can install the expansion or leave partial organization data', async () => {
  for (const db of [tenantWriter, await connect('gain_saas_admin')]) {
    try {
      await assert.rejects(db.query(migration(upgrade)), /EMPLOYEE_ORGANIZATION_REQUIRES_HELPER_OWNER/);
    } finally { await db.query('ROLLBACK'); }
    assert.deepEqual(await query("SELECT to_regclass('public.employee_department') AS installed"),
      [{ installed: null }]);
  }
});

describe('B3-A migrated appointments', () => {
  before(async () => { await owner.query(migration(upgrade)); });

  test('existing appointments acquire no implied department, business right or management scope', async () => {
    assert.equal(await employeeOrganizationSchemaReady(app), true);
    assert.equal(await employeeOrganizationSchemaReady(admin), false);
    await app.onModuleInit();
    await admin.verify();
    const f = existing, view = await list(f);
    assert.deepEqual(view.departments, []);
    assert.deepEqual(view.scopes, []);
    assert.deepEqual(view.members.map(v => v.id).sort(),
      [f.wang, f.li, f.zhou].map(p => p.membershipId).sort());
    for (const p of [f.wang, f.li, f.zhou]) {
      const row = member(view, p);
      assert.deepEqual(row, { id: p.membershipId, name: 'Employee', position: p.position,
        status: 'active', departmentId: null, version: row.version });
    }
    await assert.rejects(list(f, f.manager), managementDenied);
    await assert.rejects(directory(f, f.manager), managementDenied);
    const off = controllers(f, { EMPLOYEE_ORGANIZATION_ENABLED: false });
    await assert.rejects(list(off), closed);
    await assert.rejects(directory(off, f.manager), managementDenied);
    const unselected = controllers(off, { EMPLOYEE_ORGANIZATION_WORKSPACES: [] });
    assert.equal((await directory(unselected, f.manager)).employees.length, 4);
  });

  test('only exact management routes and complete, bounded tenant-free commands are accepted', async () => {
    const f = await workplace(), user = await f.login(f.wang);
    await assert.rejects(request(f, user, root), closed);
    for (const [path, method] of [['', 'POST'], ['/', 'GET'], ['/departments', 'GET'],
      ['/members/' + id() + '/change', 'DELETE'], ['/members/bad/change', 'POST'],
      ['/managers/' + id() + '/grant/', 'POST'], ['/members/' + id() + '/change/extra', 'POST']]) {
      await assert.rejects(request(f, f.leader, root + path, method), closed);
    }
    const req = await request(f, f.leader, root);
    for (const patch of [{ originalUrl: root + '?expand=all' }, { body: {} },
      { headers: { 'transfer-encoding': 'chunked' } }, { headers: { 'content-length': '1' } }]) {
      assert.throws(() => f.organization.list({ ...req, ...patch }), invalid);
    }
    for (const patch of [{ name: '  ' }, { name: 'abc\n' }, { name: 'a'.repeat(81) }, { reason: '' },
      { reason: 'x'.repeat(201) }, { requestId: 'wrong' }, { workspaceId: f.ws }, { ownerId: f.chen.membershipId }]) {
      await assert.rejects(write(f, f.leader, 'createDepartment', null, command({ name: '华东', ...patch })), invalid);
    }
    const version = member(await list(f), f.wang).version;
    for (const patch of [{ position: 'owner' }, { version: 'wrong' }, { departmentId: undefined },
      { departmentId: '' }, { role: 'admin' }, { scope: 'enterprise' }]) {
      await assert.rejects(write(f, f.leader, 'change', f.wang.membershipId,
        command({ version, position: 'supervisor', departmentId: null, ...patch })), invalid);
    }
    assert.deepEqual((await list(f)).departments, []);
  });

  test('the same department name is private to each company and cannot identify a foreign transfer', async () => {
    const a = await workplace(), b = await workplace();
    const east = await create(a, 'East'), foreign = await create(b, 'East');
    assert.notEqual(east, foreign);
    await assert.rejects(create(a, ' east '), denied(409, 'DEPARTMENT_EXISTS'));
    const one = await list(a), two = await list(b);
    assert.deepEqual(one.departments.map(d => d.id), [east]);
    assert.deepEqual(two.departments.map(d => d.id), [foreign]);
    await assert.rejects(transfer(a, a.wang, 'sales', foreign), stale);
    await assert.rejects(write(a, a.leader, 'change', b.wang.membershipId,
      command({ version: member(two, b.wang).version, position: 'sales', departmentId: east })), stale);
    await assert.rejects(write(a, a.leader, 'grant', a.zhou.membershipId,
      command({ membershipId: b.wang.membershipId, version: member(two, b.wang).version,
        managerVersion: member(one, a.zhou).version })), stale);
    await assert.rejects(write(a, a.leader, 'disableDepartment', foreign,
      command({ version: two.departments[0].version })), stale);
    assert.deepEqual(await list(a), one);
    assert.deepEqual(await list(b), two);
  });

  test('RLS isolates both companies for every new table, including after the workspace transaction', async () => {
    const a = await workplace(), b = await workplace();
    for (const f of [a, b]) {
      await transfer(f, f.wang, 'sales', await create(f));
      await scope(f, 'grant');
    }
    for (const table of ['employee_department', 'employee_organization_decision',
      'employee_organization_member', 'employee_management_scope']) {
      for (const db of [owner, tenantWriter]) {
        const read = () => db.query('SELECT DISTINCT workspace_id FROM ' + table).then(result => result.rows);
        assert.deepEqual(await read(), []);
        for (const { ws } of [a, b]) {
          assert.deepEqual(await scoped(ws, read, db), [{ workspace_id: ws }]);
          assert.deepEqual(await read(), []);
        }
      }
      for (const sql of ['INSERT INTO ' + table + ' DEFAULT VALUES',
        'UPDATE ' + table + ' SET workspace_id=workspace_id', 'DELETE FROM ' + table]) {
        await assert.rejects(scoped(a.ws, () => tenantWriter.query(sql), tenantWriter), noPrivilege);
      }
    }
    const privateColumns = {
      employee_department: ['created_at'],
      employee_organization_decision: ['action', 'actor_id', 'fingerprint', 'membership_id', 'manager_id',
        'department_id', 'previous_department_id', 'previous_position', 'position', 'subject_binding',
        'handover_ref', 'created_at'],
      employee_organization_member: ['changed_at'],
      employee_management_scope: ['revocation_id'],
    };
    for (const [table, columns] of Object.entries(privateColumns)) {
      for (const column of columns) {
        await assert.rejects(scoped(a.ws, () => tenantWriter.query(
          'SELECT ' + column + ' FROM ' + table), tenantWriter), noPrivilege);
      }
    }
  });

  test('ambiguous employment suspends the appointment and clearing it cannot restore a revoked delegation', async () => {
    const f = await workplace(), other = await workplace(), duplicate = id();
    await scope(f, 'grant');
    const old = member(await list(f), f.wang), login = await f.login(f.wang);
    await scoped(other.ws, () => query(`INSERT INTO membership(id,user_id,workspace_id,role,status)
      VALUES ($1,$2,$3,'member','paused')`, [duplicate, f.wang.userId, other.ws]));
    await assert.rejects(request(f, login, '/api/auth/session'), denied(403, 'EMPLOYMENT_REVIEW_REQUIRED'));
    await assert.rejects(list(f, f.manager), managementDenied);
    await assert.rejects(write(f, f.leader, 'change', f.wang.membershipId, command({
      version: old.version, departmentId: null, position: 'supervisor',
    })), stale);
    assert.equal((await list(f)).members.some(p => p.id === f.wang.membershipId), false);
    await scoped(other.ws, () => query("UPDATE membership SET status='departed' WHERE id=$1", [duplicate]));
    assert.equal(member(await list(f), f.wang).position, 'sales');
    assert.equal(await f.sessions.verify(login.token), null);
    await assert.rejects(list(f, f.manager), managementDenied);
    await scope(f, 'grant');
    assert.equal(member(await list(f, f.manager), f.wang).status, 'active');
  });

  test('schema drift or a privileged runtime role closes only the affected organization paths', async () => {
    const f = await workplace();
    await create(f);
    for (const [damage, repair] of [
      ['ALTER TABLE employee_department NO FORCE ROW LEVEL SECURITY',
        'ALTER TABLE employee_department FORCE ROW LEVEL SECURITY'],
      ['ALTER POLICY management_scope_read ON employee_management_scope USING(false)',
        'ALTER POLICY management_scope_read ON employee_management_scope USING(workspace_id=current_workspace_id())'],
      ['GRANT UPDATE(name) ON employee_department TO gain_saas_app',
        'REVOKE UPDATE(name) ON employee_department FROM gain_saas_app'],
      ['ALTER INDEX employee_management_scope_active RENAME TO missing_scope',
        'ALTER INDEX missing_scope RENAME TO employee_management_scope_active'],
      ['ALTER TABLE membership DISABLE TRIGGER retire_management_appointment',
        'ALTER TABLE membership ENABLE TRIGGER retire_management_appointment'],
      ['ALTER TABLE employee_organization_member RENAME TO missing_organization_member',
        'ALTER TABLE missing_organization_member RENAME TO employee_organization_member'],
      ['ALTER POLICY project_access_owner ON employee_project_access USING(false)',
        'ALTER POLICY project_access_owner ON employee_project_access USING(true)'],
    ]) {
      await query(damage);
      try {
        assert.equal(await employeeOrganizationSchemaReady(app), false, damage);
        await assert.rejects(list(f), unavailable);
        await assert.rejects(create(f, '不应保存'), unavailable);
        await assert.rejects(directory(f, f.manager), unavailable);
        assert.equal(await employeeTaskSchemaReady(app), true);
        assert.equal(await employeeCustomerSchemaReady(app), true);
      } finally { await query(repair); }
      assert.equal(await employeeOrganizationSchemaReady(app), true, repair);
    }
    for (const privilege of ['SELECT(name) ON employee_department',
      'EXECUTE ON FUNCTION app_employee_organization_version(uuid)']) {
      await query('GRANT ' + privilege + ' TO gain_saas_admin');
      try {
        await assert.rejects(admin.verify(), /Invalid admin database permissions/);
        assert.equal(await employeeOrganizationSchemaReady(app), false);
      } finally { await query('REVOKE ' + privilege + ' FROM gain_saas_admin'); }
      await admin.verify();
    }
    assert.deepEqual((await list(f)).departments.map(d => d.name), ['华东']);
  });

  test('a formal sales ↔ supervisor transfer supersedes the opening proof for same-person resume', async () => {
    const f = await workplace(), { ws, wang } = f;
    const original = () => scoped(ws, () => query(`SELECT o.request_id,o.fingerprint,m.user_id,a.activated_at
      FROM employee_operation o JOIN employee_activation a
        ON a.workspace_id=o.workspace_id AND a.request_id=o.request_id
      JOIN membership m ON m.id=o.membership_id AND m.workspace_id=o.workspace_id
      WHERE o.action='create' AND m.id=$1`, [wang.membershipId]));
    const opening = await original();
    assert.equal(opening.length, 1);
    const department = await create(f);
    for (const position of ['supervisor', 'sales']) {
      const prior = await employee(f, wang);
      const old = await f.login(wang);
      await transfer(f, wang, position, department);
      assert.equal(await f.sessions.verify(old.token), null);
      assert.ok(f.closedSessions.includes(old.claims.jti));
      assert.ok(f.disconnected.some(([space, user]) => space === ws && user === wang.userId));
      await assert.rejects(status(f, 'pause', wang, f.leader,
        command({ statusVersion: prior.statusVersion })), changed);
      const fresh = await f.login(wang);
      const { tenant } = await request(f, fresh, '/api/auth/session');
      assert.equal(tenant.role, 'member');
      assert.equal(tenant.position, position);
      assert.equal(tenant.canManageEmployees, false);
      await assert.rejects(list(f, fresh), closed);
      await status(f, 'pause', wang);
      const paused = await employee(f, wang);
      assert.equal(paused.status, 'paused');
      assert.equal(paused.canResume, true);
      await status(f, 'resume', wang);
      const resumed = await employee(f, wang);
      assert.equal(resumed.status, 'active');
      assert.equal(resumed.position, position);
      assert.equal(member(await list(f), wang).departmentId, department);
      assert.equal(await f.sessions.verify(fresh.token), null);
      assert.equal(await f.sessions.verify(old.token), null);
      assert.equal((await f.login(wang)).claims.userId, wang.userId);
      assert.deepEqual(await original(), opening);
    }
  });

  test('an unrecorded change cannot authorize resume, even if it restores the original hiring position', async () => {
    const f = await workplace();
    await transfer(f, f.li, 'supervisor', null);
    for (const [p, position] of [[f.wang, 'supervisor'], [f.li, 'sales']]) {
      const beforeChange = member(await list(f), p);
      await scoped(f.ws, () => query('UPDATE membership SET position=$2 WHERE id=$1', [p.membershipId, position]));
      await status(f, 'pause', p);
      const paused = await employee(f, p);
      assert.equal(paused.status, 'paused');
      assert.equal(paused.canResume, false);
      await assert.rejects(status(f, 'resume', p), changed);
      await assert.rejects(write(f, f.leader, 'change', p.membershipId,
        command({ version: beforeChange.version, position, departmentId: null })), stale);
      assert.equal((await employee(f, p)).status, 'paused');
    }
  });

  test('active and paused occupants block disabling a department until the last person leaves it', async () => {
    const f = await workplace();
    const east = await create(f), west = await create(f, '华西');
    const occupied = denied(409, 'DEPARTMENT_NOT_EMPTY');
    for (const p of [f.wang, f.li]) await transfer(f, p, 'sales', east);
    await assert.rejects(disable(f, east), occupied);
    await transfer(f, f.wang, 'sales', west);
    await status(f, 'pause', f.li);
    await assert.rejects(disable(f, east), occupied);
    await assert.rejects(transfer(f, f.li, 'supervisor', west), stale);
    await status(f, 'resume', f.li);
    await transfer(f, f.li, 'sales', null);
    await disable(f, east);
    assert.deepEqual((await list(f)).departments.map(d => d.id), [west]);
    await assert.rejects(transfer(f, f.wang, 'supervisor', east), stale);
    assert.equal(member(await list(f), f.wang).departmentId, west);
    assert.equal(member(await list(f), f.li).departmentId, null);
  });

  test('a hidden disabled occupant still blocks department retirement until departure', async () => {
    const f = await workplace(), east = await create(f);
    await transfer(f, f.wang, 'sales', east);
    await query("UPDATE users SET status='disabled' WHERE id=$1", [f.wang.userId]);
    assert.equal((await list(f)).members.some(row => row.id === f.wang.membershipId), false);
    await assert.rejects(disable(f, east), denied(409, 'DEPARTMENT_NOT_EMPTY'));
    await scoped(f.ws, () => query("UPDATE membership SET status='departed' WHERE id=$1", [f.wang.membershipId]));
    await disable(f, east);
    assert.deepEqual((await list(f)).departments, []);
  });

  test('a changed mailbox cannot use the prior person’s transfer and pause to resume', async () => {
    const f = await workplace();
    await transfer(f, f.wang, 'supervisor', null);
    await status(f, 'pause', f.wang);
    assert.equal((await employee(f, f.wang)).canResume, true);
    await query('UPDATE users SET email=$2 WHERE id=$1', [f.wang.userId, id() + '@example.invalid']);
    assert.equal((await employee(f, f.wang)).canResume, false);
    await assert.rejects(status(f, 'resume', f.wang), changed);
    assert.equal((await employee(f, f.wang)).status, 'paused');
  });

  test('concurrent duplicate commands commit a single decision, audit and session invalidation', async () => {
    const f = await workplace();
    const east = await create(f), login = await f.login(f.wang);
    const version = member(await list(f), f.wang).version;
    const body = command({ version, position: 'supervisor', departmentId: east });
    const change = input => write(f, f.leader, 'change', f.wang.membershipId, input);
    const results = await Promise.all([change(body), change(body)]);
    assert.deepEqual(results.map(row => row.replayed).sort(), [false, true]);
    assert.equal(results[0].id, results[1].id);
    await assert.rejects(change({ ...body, reason: '不同原因' }), conflict);
    await assert.rejects(change({ ...body, position: 'sales' }), conflict);
    assert.equal(f.closedSessions.filter(jti => jti === login.claims.jti).length, 1);
    assert.equal(f.disconnected.filter(([, user]) => user === f.wang.userId).length, 1);
    const rows = await scoped(f.ws, () => query(`SELECT d.actor_id,d.membership_id,d.previous_position,
      d.position,d.previous_department_id,d.department_id,a.actor_id AS actor_user_id
      FROM employee_organization_decision d JOIN audit_log a
        ON a.workspace_id=d.workspace_id AND a.detail->>'requestId'=d.request_id::text
      WHERE d.request_id=$1 AND a.action='enterprise.organization.transfer'`, [body.requestId]));
    assert.deepEqual(rows, [{ actor_id: f.chen.membershipId, actor_user_id: f.chen.userId,
      membership_id: f.wang.membershipId, previous_position: 'sales', position: 'supervisor',
      previous_department_id: null, department_id: east }]);
    await assert.rejects(scoped(f.ws, () => query('DELETE FROM employee_organization_decision WHERE request_id=$1',
      [body.requestId])), /HISTORY_IMMUTABLE/);
  });

  test('two changes at one version have one winner and returning to A does not revive an old form', async () => {
    const f = await workplace(), a = await create(f), b = await create(f, '华西');
    await transfer(f, f.wang, 'sales', a);
    const first = member(await list(f), f.wang);
    const change = departmentId => write(f, f.leader, 'change', f.wang.membershipId,
      command({ version: first.version, position: 'sales', departmentId }));
    const results = await Promise.allSettled([change(b), change(null)]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    stale(results.find(r => r.status === 'rejected').reason);
    const current = member(await list(f), f.wang);
    assert.equal(current.departmentId, results[0].status === 'fulfilled' ? b : null);
    await transfer(f, f.wang, 'sales', a);
    assert.notEqual(member(await list(f), f.wang).version, first.version);
    await assert.rejects(change(b), stale);
    assert.equal(member(await list(f), f.wang).departmentId, a);
  });

  test('audit failure rolls back the move, receipt and revocations before the same request is retried', async () => {
    const f = await workplace(), login = await f.login(f.wang);
    await scope(f, 'grant');
    const view = await list(f);
    const body = command({ version: member(view, f.wang).version, position: 'supervisor', departmentId: null });
    const change = () => write(f, f.leader, 'change', f.wang.membershipId, body);
    await query(`ALTER TABLE audit_log ADD CONSTRAINT fail_test_audit
      CHECK(action<>'enterprise.organization.transfer') NOT VALID`);
    try { await assert.rejects(change(), unavailable); }
    finally { await query('ALTER TABLE audit_log DROP CONSTRAINT fail_test_audit'); }
    assert.deepEqual(await list(f), view);
    assert.equal((await f.sessions.verify(login.token)).userId, f.wang.userId);
    assert.deepEqual(f.disconnected, []);
    assert.deepEqual(f.closedSessions, []);
    assert.deepEqual(await scoped(f.ws, () => query(
      'SELECT request_id FROM employee_organization_decision WHERE request_id=$1', [body.requestId])), []);
    assert.deepEqual(await change(), { id: f.wang.membershipId, replayed: false });
    assert.equal(await f.sessions.verify(login.token), null);
  });

  test('a named delegation constrains both directories and every old lifecycle command', async () => {
    const f = await workplace(), { manager, wang, li, zhou, chen } = f;
    const east = await create(f);
    await scope(f, 'grant');
    const ownerView = await list(f);
    const expected = [{ managerMembershipId: zhou.membershipId, membershipId: wang.membershipId }];
    assert.deepEqual(ownerView.scopes, expected);
    const delegated = await list(f, manager);
    assert.deepEqual(delegated.scopes, expected);
    assert.deepEqual(delegated.members, [member(ownerView, wang)]);
    const roster = await directory(f, manager);
    assert.deepEqual(roster.positions, []);
    assert.equal(roster.statusOnly, true);
    assert.deepEqual(roster.seats, { limit: null, reserved: 0, used: 1, available: null });
    assert.deepEqual(roster.employees.map(p => p.id), [wang.membershipId]);
    const off = controllers(f, { EMPLOYEE_ORGANIZATION_ENABLED: false, EMPLOYEE_ORGANIZATION_WORKSPACES: [] });
    await assert.rejects(list(off, manager), closed);
    assert.deepEqual(await directory(off, manager), roster);
    const open = async who => f.employees.open(await request(f, who, '/api/employees', 'POST'),
      { requestId: id(), email: id() + '@example.invalid', name: 'Test', position: 'sales' });
    await assert.rejects(open(manager), managementDenied);
    const pending = (await open(f.leader)).data.id;
    for (const action of ['cancel', 'resend']) {
      const req = await request(f, manager, '/api/employees/' + pending + '/' + action, 'POST');
      await assert.rejects(f.employees[action](req, pending, { requestId: id() }), managementDenied);
    }
    await assert.rejects(status(f, 'assign', wang, manager, command({ name: 'Test', position: 'supervisor',
      statusVersion: roster.employees[0].statusVersion })), managementDenied);
    for (const p of [li, zhou, chen]) {
      await assert.rejects(status(f, 'pause', p, manager,
        command({ statusVersion: (await employee(f, li)).statusVersion })), managementDenied);
    }
    await status(f, 'pause', wang, manager);
    assert.equal((await employee(f, wang, manager)).canResume, true);
    await status(f, 'resume', wang, manager);
    assert.equal((await employee(f, wang, manager)).status, 'active');
    const body = command({ version: member(await list(f, manager), wang).version,
      position: 'supervisor', departmentId: east });
    await write(f, manager, 'change', wang.membershipId, body);
    assert.equal(member(await list(f), wang).position, 'supervisor');
    await assert.rejects(write(f, manager, 'change', wang.membershipId, body), managementDenied);
    await assert.rejects(list(f, manager), managementDenied);
    await assert.rejects(directory(off, manager), managementDenied);
    await scope(f, 'grant');
    await transfer(f, wang, 'sales', east, manager);
    assert.equal(member(await list(f), wang).position, 'sales');
    await assert.rejects(list(f, manager), managementDenied);
  });

  test('an administrator cannot affect another company, an unnamed worker, an owner or another administrator', async () => {
    const f = await workplace(), other = await workplace(), { manager, chen, wang, li, zhou } = f;
    const east = await create(f);
    await transfer(f, li, 'admin', null);
    await scope(f, 'grant');
    const before = await list(f), foreign = await list(other);
    const version = member(before, wang).version;
    const body = command({ version, position: 'supervisor', departmentId: east });
    for (const [p, actual] of [[chen, version], [zhou, member(before, zhou).version],
      [li, member(before, li).version], [other.wang, member(foreign, other.wang).version]]) {
      await assert.rejects(write(f, manager, 'change', p.membershipId,
        { ...body, requestId: id(), version: actual }), managementDenied);
    }
    await assert.rejects(write(f, f.leader, 'change', chen.membershipId, body), managementDenied);
    await assert.rejects(write(f, manager, 'change', wang.membershipId, { ...body, position: 'admin' }), managementDenied);
    await assert.rejects(write(f, manager, 'createDepartment', null, command({ name: '华西' })), managementDenied);
    await assert.rejects(write(f, manager, 'disableDepartment', east,
      command({ version: before.departments[0].version })), managementDenied);
    for (const action of ['grant', 'revoke']) {
      await assert.rejects(write(f, manager, action, zhou.membershipId,
        command({ membershipId: wang.membershipId, version, managerVersion: member(before, zhou).version })),
      managementDenied);
    }
    assert.deepEqual(await list(f), before);
    assert.deepEqual(await list(other), foreign);
  });

  test('revocation defeats an already guarded request and leaves an unrelated authorized worker alone', async () => {
    const f = await workplace();
    await scope(f, 'grant');
    await scope(f, 'grant', f.li);
    const view = await list(f, f.manager), wang = f.wang.membershipId;
    const input = command({ version: member(view, f.wang).version, position: 'supervisor', departmentId: null });
    const statusInput = command({ statusVersion: (await employee(f, f.wang, f.manager)).statusVersion });
    const requestBeforeRevoke = await request(f, f.manager, root + '/members/' + wang + '/change', 'POST', input);
    const pauseBeforeRevoke = await request(f, f.manager, '/api/employees/' + wang + '/pause', 'POST', statusInput);
    await scope(f, 'revoke');
    await assert.rejects(f.organization.change(requestBeforeRevoke, wang, input), managementDenied);
    await assert.rejects(f.employees.pause(pauseBeforeRevoke, wang, statusInput), managementDenied);
    assert.deepEqual((await list(f, f.manager)).members.map(row => row.id), [f.li.membershipId]);
    assert.deepEqual((await directory(f, f.manager)).employees.map(row => row.id), [f.li.membershipId]);
    await scope(f, 'grant');
    await assert.rejects(f.organization.change(requestBeforeRevoke, wang, input), stale);
    await assert.rejects(f.employees.pause(pauseBeforeRevoke, wang, statusInput), changed);
    assert.equal(member(await list(f), f.wang).position, 'sales');
    await scope(f, 'revoke');
    await assert.rejects(scoped(f.ws, () => query(`UPDATE employee_management_scope
      SET revoked_at=NULL WHERE membership_id=$1`, [wang])), /HISTORY_IMMUTABLE/);
  });

  test('a revoked session and expired original credential fail inside the write transaction', async () => {
    const f = await workplace(), input = command({ name: '华东' });
    const req = await request(f, f.leader, root + '/departments', 'POST', input);
    const expired = denied(401, 'AUTH_REQUIRED');
    await assert.rejects(f.organization.createDepartment(
      { ...req, tenant: { ...req.tenant, initialExp: 1 } }, input), expired);
    await f.sessions.revoke(f.leader.claims.jti);
    await assert.rejects(f.organization.createDepartment(req, input), expired);
    await assert.rejects(list(f), expired);
    assert.deepEqual((await list(f, await f.login(f.chen))).departments, []);
  });

  test('an original status receipt is read-only after reauthorization, an unused old form stays stale', async () => {
    const f = await workplace(), { manager, wang } = f;
    await scope(f, 'grant');
    const body = command({ statusVersion: (await employee(f, wang, manager)).statusVersion });
    const pause = () => status(f, 'pause', wang, manager, body);
    const receipt = await pause();
    await status(f, 'resume', wang, manager);
    await scope(f, 'revoke');
    await assert.rejects(pause(), managementDenied);
    await scope(f, 'grant');
    assert.deepEqual(await pause(), receipt);
    assert.equal((await employee(f, wang)).status, 'active');
    assert.equal(f.disconnected.filter(([, user]) => user === wang.userId).length, 1);
  });

  test('replaying a grant cannot reopen a revoked scope or acknowledge a departed employee', async () => {
    const f = await workplace(), view = await list(f);
    const body = command({ membershipId: f.wang.membershipId, version: member(view, f.wang).version,
      managerVersion: member(view, f.zhou).version });
    const grant = () => write(f, f.leader, 'grant', f.zhou.membershipId, body);
    assert.deepEqual(await grant(), { id: f.wang.membershipId, replayed: false });
    await status(f, 'pause', f.wang, f.manager);
    await scope(f, 'revoke');
    assert.deepEqual(await grant(), { id: f.wang.membershipId, replayed: true });
    await assert.rejects(directory(f, f.manager), managementDenied);
    await status(f, 'resume', f.wang);
    assert.deepEqual((await list(f)).scopes, []);
    await scoped(f.ws, () => query("UPDATE membership SET status='departed' WHERE id=$1", [f.wang.membershipId]));
    await assert.rejects(grant(), stale);
  });

  test('the old and new employee writers reject a request ID belonging to the other writer', async () => {
    const f = await workplace();
    const body = command({ name: '华东' });
    await write(f, f.leader, 'createDepartment', null, body);
    const statusVersion = (await employee(f, f.wang)).statusVersion;
    await assert.rejects(status(f, 'pause', f.wang, f.leader,
      command({ statusVersion, requestId: body.requestId })), conflict);
    const pause = command({ statusVersion });
    await status(f, 'pause', f.wang, f.leader, pause);
    await assert.rejects(write(f, f.leader, 'createDepartment', null,
      command({ requestId: pause.requestId, name: '华西' })), conflict);
    assert.deepEqual((await list(f)).departments.map(d => d.name), ['华东']);
  });

  test('a missing or unavailable owner blocks delegated work and protects the remaining administrator', async () => {
    for (const cause of ['unowned', 'paused', 'disabled']) {
      const f = await workplace();
      await scope(f, 'grant');
      const old = await list(f);
      const ownerReq = await request(f, f.leader, root + '/members/' + f.zhou.membershipId + '/change', 'POST');
      const managerReq = await request(f, f.manager, root + '/members/' + f.wang.membershipId + '/change', 'POST');
      await scoped(f.ws, () => {
        if (cause === 'unowned') return query(`UPDATE enterprise SET owner_membership_id=NULL,
          verification_status='pending' WHERE workspace_id=$1`, [f.ws]);
        if (cause === 'paused') return query("UPDATE membership SET status='paused' WHERE id=$1", [f.chen.membershipId]);
        return query("UPDATE users SET status='disabled' WHERE id=$1", [f.chen.userId]);
      });
      await assert.rejects(f.organization.change(ownerReq, f.zhou.membershipId,
        command({ version: member(old, f.zhou).version, position: 'sales', departmentId: null })), closed);
      await assert.rejects(f.organization.change(managerReq, f.wang.membershipId,
        command({ version: member(old, f.wang).version, position: 'supervisor', departmentId: null })), closed);
      const remaining = await scoped(f.ws, () => query(`SELECT id FROM membership
        WHERE workspace_id=$1 AND role='admin' AND status='active' AND id<>$2`, [f.ws, f.chen.membershipId]));
      assert.deepEqual(remaining, [{ id: f.zhou.membershipId }]);
    }
  });

  test('the active owner can demote a second administrator and all prior delegations end', async () => {
    const f = await workplace(), { zhou, manager } = f;
    await scope(f, 'grant');
    const prior = await request(f, manager, root);
    await transfer(f, zhou, 'supervisor', null);
    assert.equal(await f.sessions.verify(manager.token), null);
    await assert.rejects(f.organization.list(prior), closed);
    const current = await f.login({ ...zhou, role: 'member' });
    await assert.rejects(list(f, current), closed);
    assert.deepEqual((await list(f)).scopes, []);
    await transfer(f, zhou, 'admin', null);
    await assert.rejects(list(f, await f.login(zhou)), managementDenied);
  });

  test('pausing and resuming an administrator never reactivates the former delegation or session', async () => {
    const f = await workplace();
    await scope(f, 'grant');
    await status(f, 'pause', f.zhou);
    assert.deepEqual((await list(f)).scopes, []);
    await status(f, 'resume', f.zhou);
    assert.equal(await f.sessions.verify(f.manager.token), null);
    await assert.rejects(list(f, await f.login(f.zhou)), managementDenied);
  });

  test('a department disable racing a move never strands an employee in a disabled department', async () => {
    const f = await workplace(), east = await create(f);
    const view = await list(f), p = f.wang;
    const [move, stop] = await Promise.allSettled([
      write(f, f.leader, 'change', p.membershipId,
        command({ version: member(view, p).version, position: 'sales', departmentId: east })),
      write(f, f.leader, 'disableDepartment', east, command({ version: view.departments[0].version })),
    ]);
    const current = await list(f);
    if (move.status === 'fulfilled') {
      assert.equal(stop.status, 'rejected');
      denied(409, 'DEPARTMENT_NOT_EMPTY')(stop.reason);
      assert.equal(member(current, p).departmentId, east);
      assert.deepEqual(current.departments.map(d => d.id), [east]);
    } else {
      stale(move.reason);
      assert.equal(stop.status, 'fulfilled');
      assert.equal(member(current, p).departmentId, null);
      assert.deepEqual(current.departments, []);
    }
  });

  test('same-position department moves retire business grants and sessions, preserving original responsibility', async () => {
    const f = await workplace(), { ws, wang, li } = f;
    const east = await create(f), west = await create(f, '华西');
    await transfer(f, wang, 'sales', east);
    await scope(f, 'grant');
    const task = await addTask(li), project = id();
    const grants = ['employee_task_access', 'employee_project_access', 'employee_customer_access',
      'employee_project_collaboration'];
    // Purchase RLS only accepts the tenant writer. The separate decision
    // issuer can grant business rights but cannot create or read projects.
    await app.withWorkspace(ws, async tx => {
      const { onboardingCompanyId: sellerCompanyId } = await tx.workspace.findUniqueOrThrow({
        where: { id: ws }, select: { onboardingCompanyId: true },
      });
      await tx.purchaseMode.create({ data: { workspaceId: ws, sellerCompanyId, mode: 'active' } });
      await tx.purchaseProject.create({ data: { id: project, workspaceId: ws, sellerCompanyId,
        ownerMembershipId: wang.membershipId, title: 'Fixture' } });
    });
    await scoped(ws, async () => {
      await query(`INSERT INTO employee_task_responsibility
        (workspace_id,task_id,owner_membership_id,version,decision_ref,lookback_from)
        VALUES ($1,$2,$3,1,$4,$5)`, [ws, task, wang.membershipId, id(), oldDate]);
      await query(`INSERT INTO employee_project_collaboration
        (workspace_id,project_id,owner_membership_id,membership_id,expires_at)
        VALUES ($1,$2,$3,$4,clock_timestamp()+interval '1 hour')`, [ws, project, wang.membershipId, li.membershipId]);
      await query(`INSERT INTO employee_project_access(workspace_id,membership_id,position,scope)
        VALUES ($1,$2,'sales','self')`, [ws, wang.membershipId]);
      for (const [table, action] of [['employee_task_access', 'task.read'], ['employee_customer_access', 'customer.read']]) {
        await query('INSERT INTO ' + table + `(workspace_id,membership_id,position,action,scope,decision_ref,expires_at)
          VALUES ($1,$2,'sales',$3,'self',$4,clock_timestamp()+interval '1 hour')`, [ws, wang.membershipId, action, id()]);
      }
    });
    const owners = () => app.withWorkspace(ws, tx => tx.$queryRaw`SELECT t.created_by,r.owner_membership_id,r.version,
      r.accepted_at::text,r.ended_at,p.owner_membership_id AS project_owner
      FROM acquisition_task t JOIN employee_task_responsibility r ON r.workspace_id=t.workspace_id AND r.task_id=t.id
        JOIN purchase_project p ON p.workspace_id=t.workspace_id AND p.id=${project}::uuid WHERE t.id=${task}::uuid`);
    const before = await owners();
    assert.equal(before.length, 1);
    assert.equal(before[0].created_by, li.userId);
    assert.equal(before[0].owner_membership_id, wang.membershipId);
    assert.equal(before[0].project_owner, wang.membershipId);
    assert.equal(before[0].ended_at, null);
    const tasks = new EmployeeTasksService(app, f.config), projects = new EmployeeProjectsController(app);
    const customers = who => issueCustomerAccess(app, f.config, who, { purpose: 'employee.customer', action: 'query' });
    const context = async who => (await request(f, who, '/api/auth/session')).tenant;
    const noBusiness = async who => {
      await assert.rejects(tasks.list(who, { limit: 20 }), denied(403, 'TASK_ACTION_DENIED'));
      await assert.rejects(customers(who), denied(403, 'CUSTOMER_ACTION_DENIED'));
      await assert.rejects(projects.list({ tenant: who }, {}), denied(403, 'PURCHASE_PERMISSION_REQUIRED'));
    };
    const original = await f.login(wang), second = await f.login(wang), other = await f.login(li);
    const allowed = await context(original);
    assert.equal((await tasks.list(allowed, { limit: 20 })).data.totalTasks, 1);
    assert.equal((await customers(allowed)).membershipId, wang.membershipId);
    assert.equal((await projects.list({ tenant: allowed }, {})).data.total, 1);
    await noBusiness(await context(f.manager));
    await noBusiness(await context(f.leader));
    await transfer(f, wang, 'sales', west);
    await assert.rejects(list(f, f.manager), managementDenied);
    for (const login of [original, second]) assert.equal(await f.sessions.verify(login.token), null);
    assert.equal((await f.sessions.verify(other.token)).userId, li.userId);
    await assert.rejects(tasks.list(allowed, { limit: 20 }), denied(401, 'AUTH_REQUIRED'));
    await assert.rejects(customers(allowed), denied(401, 'AUTH_REQUIRED'));
    for (const table of grants) {
      const rows = await scoped(ws, () => query(
        'SELECT revoked_at IS NOT NULL AS ended FROM ' + table + ' WHERE workspace_id=$1', [ws]));
      assert.deepEqual(rows, [{ ended: true }], table);
    }
    await noBusiness(await context(await f.login(wang)));
    await transfer(f, wang, 'sales', east);
    await noBusiness(await context(await f.login(wang)));
    await transfer(f, wang, 'supervisor', east);
    await noBusiness(await context(await f.login(wang)));
    assert.deepEqual(await owners(), before);
    assert.equal(await f.sessions.verify(original.token), null);
  });
});
