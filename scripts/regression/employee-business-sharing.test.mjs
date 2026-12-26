// E04-B3-B. Verify the boundary between private authority, the owner's
// approval and the effective database projection with synthetic data only.
import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { migration, oldDate } from './employee-postgres-fixture.mjs';
import { api, command, createSharingFixture, sharingMigration, sharingRoot } from './employee-sharing-fixture.mjs';

const { loadConfig } = api('./dist/config/configuration.js');
const { employeeSharingSchemaReady } = api('./dist/shared/employee-sharing-schema.js');
const { employeeOrganizationSchemaReady, employeeCustomerSchemaReady,
  employeeTaskSchemaReady } = api('./dist/shared/prisma.service.js');
const { EmployeeSharingController } = api('./dist/tenant/employee-sharing.controller.js');
const { EmployeeSharingService } = api('./dist/tenant/employee-sharing.service.js');
const fx = createSharingFixture();
const { query, scoped, request, workplace, resources, authority, catalog, approval, approve, grant,
  revoke, retire, visible, department, move } = fx;
const actions = { 'task.read': 'taskId', 'run.read': 'taskId', 'project.read': 'projectId',
  'customer.read': 'deliveryId', 'followup.read': 'engagementId' };
const tables = ['employee_sharing_authority', 'employee_sharing_binding', 'employee_share_grant',
  'employee_sharing_decision'];
const denied = (status, code) => error => {
  assert.equal(error.getStatus?.(), status, error.message);
  assert.equal(error.getResponse().error.code, code);
  return true;
};
const invalid = denied(400, 'VALIDATION_ERROR');
const expired = denied(401, 'AUTH_REQUIRED');
const closed = denied(403, 'COMPANY_ACCESS_PENDING');
const forbidden = denied(403, 'EMPLOYEE_SHARING_DENIED');
const conflict = denied(409, 'REQUEST_CONFLICT');
const changed = denied(409, 'SHARING_CHANGED');
const unavailable = denied(503, 'EMPLOYEE_SHARING_UNAVAILABLE');
const noPrivilege = error => error.code === '42501';
const badAuthority = /EMPLOYEE_SHARING_AUTHORITY_INVALID/;
const immutable = /EMPLOYEE_SHARING_HISTORY_IMMUTABLE/;
const versionPattern = /^[a-f0-9]{64}$/u;
const inactive = { authorities: [], grants: [] };
let app, admin, owner, tenantWriter, existing;

const withConfig = (f, patch) => ({ ...f, sharing: new EmployeeSharingController(
  new EmployeeSharingService(app, { ...f.config, ...patch })) });
const now = async () => (await query('SELECT clock_timestamp() AS at'))[0].at;
const activeIds = async (f, person = f.li) => (await visible(f, person)).map(row => row.grant_id).sort();
const issuerTarget = async f => {
  const [row] = await app.withWorkspace(f.ws, tx => tx.$queryRaw`
    SELECT public.app_employee_organization_version(${f.chen.membershipId}::uuid) AS version`);
  assert.match(row.version, versionPattern);
  return { membershipId: f.chen.membershipId, memberVersion: row.version };
};
const counts = f => scoped(f.ws, async () => {
  const result = [];
  for (const table of tables) result.push((await query('SELECT count(*)::int AS n FROM ' + table))[0].n);
  return result;
});
async function scenario(action = 'task.read', options = {}) {
  const f = await workplace(), r = await resources(f);
  const authorityId = await authority(f, action, r[actions[action]], options);
  return { f, r, authorityId, input: await approval(f, authorityId) };
}
async function allActions(f, refs, options = {}) {
  const result = {};
  for (const [action, field] of Object.entries(actions)) {
    const authorityId = await authority(f, action, refs[field], options);
    result[action] = { authorityId, grantId: await grant(f, authorityId) };
  }
  return result;
}

before(async () => {
  ({ app, admin, owner, tenantWriter } = await fx.prepare({ migrate: false }));
  existing = await workplace();
});

test('sharing defaults off and a missing optional expansion preserves the independent readers', async () => {
  const defaults = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'unused', SESSION_SECRET: id(),
    ENGINE_JWT_PRIVATE_KEY: id(), ENGINE_JWT_KEY_ID: id(), ENGINE_JWT_ISSUER: 'fixture' });
  assert.equal(defaults.EMPLOYEE_SHARING_ENABLED, false);
  assert.deepEqual(defaults.EMPLOYEE_SHARING_WORKSPACES, []);
  assert.equal(await employeeSharingSchemaReady(app), false);
  assert.equal(await employeeOrganizationSchemaReady(app), true);
  assert.equal(await employeeCustomerSchemaReady(app), true);
  assert.equal(await employeeTaskSchemaReady(app), true);
  await admin.verify();
  for (const patch of [defaults, { EMPLOYEE_ORGANIZATION_ENABLED: false },
    { EMPLOYEE_ORGANIZATION_WORKSPACES: [id()] }, { EMPLOYEE_SHARING_ENABLED: false },
    { EMPLOYEE_SHARING_WORKSPACES: [] }, { EMPLOYEE_SHARING_WORKSPACES: [id()] }]) {
    await assert.rejects(catalog(withConfig(existing, patch)), closed);
  }
  await assert.rejects(catalog(existing), unavailable);
});

test('neither runtime login can migrate the private issuer ledger', async () => {
  for (const db of [tenantWriter, await fx.connect('gain_saas_admin')]) {
    try { await assert.rejects(db.query(migration(sharingMigration)), /EMPLOYEE_SHARING_REQUIRES_HELPER_OWNER/); }
    finally { await db.query('ROLLBACK'); }
    assert.deepEqual(await query("SELECT to_regclass('public.employee_sharing_authority') AS installed"),
      [{ installed: null }]);
  }
});

describe('B3-B explicit, time-bound approvals', () => {
  before(async () => { await owner.query(migration(sharingMigration)); });

  test('management, business responsibility and explicit read-only decisions have no grant capability', async () => {
    const f = existing, r = await resources(f, f.chen);
    assert.equal(await employeeSharingSchemaReady(app), true);
    assert.equal(await employeeSharingSchemaReady(admin), false);
    await app.onModuleInit();
    await admin.verify();
    await scoped(f.ws, async () => {
      await query(`INSERT INTO employee_project_access(workspace_id,membership_id,position,scope)
        VALUES($1,$2,'owner','enterprise')`, [f.ws, f.chen.membershipId]);
      for (const [table, action] of [['employee_task_access', 'task.read'], ['employee_customer_access', 'customer.read']]) {
        await query('INSERT INTO ' + table + `(workspace_id,membership_id,position,action,scope,expires_at,decision_ref)
          VALUES($1,$2,'owner',$3,'enterprise',clock_timestamp()+interval '1 hour',$4)`,
        [f.ws, f.chen.membershipId, action, id()]);
      }
    });
    assert.deepEqual(await catalog(f), inactive);
    assert.deepEqual(await visible(f), []);
    const missing = command({ authorityId: r.projectId, version: '0'.repeat(64), membershipId: f.li.membershipId,
      memberVersion: await fx.memberVersion(f, f.li), expiresAt: f.grantExpiry });
    await assert.rejects(approve(f, missing), changed);
    await assert.rejects(catalog(f, f.manager), forbidden);
    await assert.rejects(approve(f, missing, f.manager), forbidden);
    await assert.rejects(catalog(f, await f.login(f.li)), closed);
    await assert.rejects(authority(f, 'project.read', r.projectId, { issuer: f.zhou }), badAuthority);
    assert.deepEqual(await counts(f), [0, 0, 0, 0]);
  });

  test('the client cannot select a resource, action, field scope, history mode or actor in the approval', async () => {
    const { f, input } = await scenario();
    for (const patch of [{ action: 'contact.read' }, { scope: 'enterprise' }, { resources: [id()] },
      { resourceId: id() }, { workspaceId: f.ws }, { ownerMembershipId: f.wang.membershipId },
      { departmentId: id() }, { actor: f.chen.userId }, { fields: ['email'] }, { includeHistory: true },
      { historyFrom: null }, { validFrom: oldDate }, { version: 'wrong' }, { memberVersion: undefined },
      { expiresAt: null }, { expiresAt: '2030-01-01T00:00:00Z' }, { expiresAt: 'not a timestamp' },
      { reason: ' ' }, { reason: 'unsafe\n' }, { reason: 'x'.repeat(201) }, { requestId: 'wrong' }]) {
      await assert.rejects(approve(f, { ...input, ...patch }), invalid);
    }
    const req = await request(f, f.leader, sharingRoot);
    for (const patch of [{ originalUrl: sharingRoot + '?expand=all' }, { body: {} },
      { headers: { 'transfer-encoding': 'chunked' } }, { headers: { 'content-length': '1' } }]) {
      assert.throws(() => f.sharing.list({ ...req, ...patch }), invalid);
    }
    for (const [suffix, method] of [['', 'POST'], ['/', 'GET'], ['/grants', 'GET'], ['/grants', 'PUT'],
      ['/grants/' + id() + '/revoke/', 'POST'], ['/grants/bad/revoke', 'POST'], ['/grants/' + id(), 'DELETE']]) {
      await assert.rejects(request(f, f.leader, sharingRoot + suffix, method), closed);
    }
    assert.deepEqual(await counts(f), [1, 1, 0, 0]);
  });

  test('the issuing catalog and write both recheck the owner and session after the guard', async () => {
    const { f, input } = await scenario();
    const req = await request(f, f.leader, sharingRoot + '/grants', 'POST', input);
    await assert.rejects(f.sharing.approve({ ...req, tenant: { ...req.tenant, initialExp: 1 } }, input), expired);
    await f.sessions.revoke(f.leader.claims.jti);
    await assert.rejects(f.sharing.approve(req, input), expired);
    await assert.rejects(catalog(f), expired);
    const other = await f.login(f.chen);
    const stale = await request(f, other, sharingRoot + '/grants', 'POST', input);
    await scoped(f.ws, () => query("UPDATE membership SET status='paused' WHERE id=$1", [f.chen.membershipId]));
    await assert.rejects(f.sharing.approve(stale, input), closed);
    assert.deepEqual(await visible(f), []);
  });

  test('each approved action projects exactly one object and exposes no issuer evidence to the recipient', async () => {
    const f = await workplace(), own = await resources(f), sibling = await resources(f);
    const started = await now();
    const approvals = await allActions(f, own);
    const finished = await now();
    const view = await catalog(f), rows = await visible(f);
    assert.deepEqual(Object.keys(view).sort(), ['authorities', 'grants']);
    assert.equal(view.authorities.length, 5);
    assert.equal(view.grants.length, 5);
    assert.equal(rows.length, 5);
    for (const [action, field] of Object.entries(actions)) {
      const { grantId, authorityId } = approvals[action];
      const source = view.authorities.find(row => row.id === authorityId);
      const issued = view.grants.find(row => row.id === grantId);
      const row = rows.find(entry => entry.grant_id === grantId);
      assert.deepEqual(source, { id: authorityId, action, resourceId: own[field],
        ownerMembershipId: f.wang.membershipId, scope: 'object', departmentId: null,
        validFrom: source.validFrom, expiresAt: source.expiresAt, historyFrom: null, version: source.version });
      assert.match(source.version, versionPattern);
      assert.match(issued.version, versionPattern);
      assert.ok(row.valid_from >= started && row.valid_from <= finished);
      assert.ok(Date.parse(source.validFrom) <= row.valid_from.getTime());
      assert.ok(Date.parse(source.expiresAt) >= row.expires_at.getTime());
      assert.deepEqual(issued, { id: grantId, authorityId, membershipId: f.li.membershipId,
        version: issued.version, validFrom: row.valid_from.toISOString(), historyFrom: null, expiresAt: f.grantExpiry });
      assert.deepEqual(row, { grant_id: grantId, action, resource_id: own[field], owner_id: f.wang.membershipId,
        scope: 'object', valid_from: row.valid_from, expires_at: new Date(f.grantExpiry),
        history_from: null, revision: row.revision });
      assert.notEqual(row.resource_id, sibling[field]);
      assert.ok(row.revision);
    }
    for (const p of [f.chen, f.zhou, f.wang]) assert.deepEqual(await visible(f, p), []);
    for (const table of ['employee_task_access', 'employee_customer_access', 'employee_project_access',
      'employee_project_collaboration']) {
      const rows = await scoped(f.ws, () => query(
        'SELECT membership_id FROM ' + table + ' WHERE workspace_id=$1', [f.ws]));
      assert.deepEqual(rows, [], table);
    }
  });

  test('two tenants with their own decisions cannot exchange objects, versions, employees or revocation handles', async () => {
    const a = await scenario('project.read'), b = await scenario('project.read');
    await assert.rejects(authority(a.f, 'project.read', b.r.projectId), badAuthority);
    await assert.rejects(authority(a.f, 'task.read', b.r.taskId), badAuthority);
    await assert.rejects(authority(a.f, 'customer.read', b.r.deliveryId), badAuthority);
    await assert.rejects(authority(a.f, 'followup.read', b.r.engagementId), badAuthority);
    await assert.rejects(approve(a.f, b.input), changed);
    await assert.rejects(approve(a.f, { ...a.input, membershipId: b.f.li.membershipId,
      memberVersion: b.input.memberVersion }), changed);
    await assert.rejects(approve(a.f, { ...a.input, memberVersion: b.input.memberVersion }), changed);
    const first = await approve(a.f, a.input), second = await approve(b.f, b.input);
    const foreign = (await catalog(b.f)).grants[0];
    await assert.rejects(revoke(a.f, second.id, command({ version: foreign.version })), changed);
    assert.deepEqual(await activeIds(a.f), [first.id]);
    assert.deepEqual(await activeIds(b.f), [second.id]);
    assert.deepEqual(await visible(a.f, b.f.li), []);
    assert.deepEqual(await visible(b.f, a.f.li), []);
    assert.deepEqual(await tenantWriter.query('SELECT * FROM app_employee_visible_shares($1)',
      [a.f.li.membershipId]).then(r => r.rows), []);
  });

  test('runtime logins have no direct ledger access, and the controlled issuer sees only its workspace', async () => {
    const adminConnection = await fx.connect('gain_saas_admin');
    const a = await scenario(), b = await scenario();
    for (const c of [a, b]) await approve(c.f, c.input);
    for (const table of tables) {
      const read = () => query('SELECT DISTINCT workspace_id FROM ' + table);
      assert.deepEqual(await read(), []);
      for (const { f } of [a, b]) {
        assert.deepEqual(await scoped(f.ws, read), [{ workspace_id: f.ws }]);
        assert.deepEqual(await read(), []);
      }
      for (const db of [tenantWriter, adminConnection]) {
        for (const sql of ['SELECT workspace_id FROM ' + table, 'INSERT INTO ' + table + ' DEFAULT VALUES',
          'UPDATE ' + table + ' SET workspace_id=workspace_id', 'DELETE FROM ' + table]) {
          await assert.rejects(scoped(a.f.ws, () => db.query(sql), db), noPrivilege);
        }
      }
    }
    await assert.rejects(scoped(a.f.ws, () => adminConnection.query(
      'SELECT * FROM app_employee_visible_shares($1)', [a.f.li.membershipId]), adminConnection), noPrivilege);
    await assert.rejects(scoped(a.f.ws, () => adminConnection.query(
      'SELECT * FROM app_employee_share_catalog($1,$2)', [a.f.chen.userId, a.f.leader.claims.jti]),
    adminConnection), noPrivilege);
  });

  test('only a current project authority and its scoped key can expose project evidence to the issuer', async () => {
    const f = await workplace(), a = await resources(f), b = await resources(f);
    const evidence = resourceId => scoped(f.ws, async () => {
      if (resourceId) await query("SELECT set_config('app.employee_sharing_project',$1,true)", [resourceId]);
      return query('SELECT id FROM purchase_project');
    });
    assert.deepEqual(await evidence(a.projectId), []);
    const source = await authority(f, 'project.read', a.projectId);
    assert.deepEqual(await evidence(), []);
    assert.deepEqual(await evidence(b.projectId), []);
    assert.deepEqual(await evidence(a.projectId), [{ id: a.projectId }]);
    await scoped(f.ws, async () => {
      await query("SELECT set_config('app.employee_sharing_project',$1,true)", [b.projectId]);
      assert.deepEqual(await query("SELECT owner_id FROM employee_sharing_resource('project.read',$1)",
        [a.projectId]), [{ owner_id: f.wang.membershipId }]);
      assert.deepEqual(await query("SELECT current_setting('app.employee_sharing_project') AS project"),
        [{ project: b.projectId }]);
      assert.deepEqual(await query('SELECT id FROM purchase_project'), []);
      await query("SELECT set_config('app.employee_sharing_project',$1,true)", [a.projectId]);
      assert.deepEqual(await query("UPDATE purchase_project SET title='Not permitted' WHERE id=$1 RETURNING id",
        [a.projectId]), []);
    });
    await retire(f, source);
    assert.deepEqual(await evidence(a.projectId), []);
  });

  test('missing tables, drifted policies, disabled retirement and direct grants close the sharing boundary', async () => {
    const { f, input } = await scenario('project.read');
    for (const [damage, repair] of [
      ['ALTER TABLE employee_share_grant NO FORCE ROW LEVEL SECURITY',
        'ALTER TABLE employee_share_grant FORCE ROW LEVEL SECURITY'],
      ['ALTER POLICY sharing_binding_owner ON employee_sharing_binding USING(false)',
        'ALTER POLICY sharing_binding_owner ON employee_sharing_binding USING(workspace_id=current_workspace_id())'],
      ['ALTER TABLE employee_sharing_binding RENAME TO missing_binding',
        'ALTER TABLE missing_binding RENAME TO employee_sharing_binding'],
      ['ALTER TABLE purchase_project DISABLE TRIGGER retire_sharing_project',
        'ALTER TABLE purchase_project ENABLE TRIGGER retire_sharing_project'],
      ['ALTER INDEX employee_share_grant_active RENAME TO missing_active_share',
        'ALTER INDEX missing_active_share RENAME TO employee_share_grant_active'],
      ['GRANT SELECT(issuer_id) ON employee_sharing_authority TO gain_saas_app',
        'REVOKE SELECT(issuer_id) ON employee_sharing_authority FROM gain_saas_app'],
    ]) {
      await query(damage);
      try {
        assert.equal(await employeeSharingSchemaReady(app), false, damage);
        await assert.rejects(catalog(f), unavailable);
        await assert.rejects(approve(f, input), unavailable);
        assert.equal(await employeeOrganizationSchemaReady(app), true);
      } finally { await query(repair); }
      assert.equal(await employeeSharingSchemaReady(app), true, repair);
    }
    for (const permission of ['SELECT(membership_id) ON employee_share_grant',
      'EXECUTE ON FUNCTION app_employee_visible_shares(uuid)',
      'EXECUTE ON FUNCTION app_employee_share_catalog(uuid,text)']) {
      await query('GRANT ' + permission + ' TO gain_saas_admin');
      try {
        await assert.rejects(admin.verify(), /Invalid admin database permissions/);
        assert.equal(await employeeSharingSchemaReady(app), false);
      } finally { await query('REVOKE ' + permission + ' FROM gain_saas_admin'); }
      await admin.verify();
      assert.equal(await employeeSharingSchemaReady(app), true);
    }
    assert.deepEqual(await counts(f), [1, 1, 0, 0]);
  });

  test('the controlled source rejects unknown actions, empty or wider scopes, wrong object types and bad dates', async () => {
    const f = await workplace(), r = await resources(f);
    for (const action of ['project.write', 'contact.read', 'delivery.read', 'run.stop',
      'project.export', 'quote.read', 'email.send', 'followup.write', 'unknown']) {
      await assert.rejects(authority(f, action, r.taskId), badAuthority);
    }
    for (const [action, resource] of [['customer.read', r.leadId], ['customer.read', r.qualifiedLeadId],
      ['followup.read', r.deliveryId], ['task.read', r.engagementId], ['project.read', r.taskId]]) {
      await assert.rejects(authority(f, action, resource), badAuthority);
    }
    for (const patch of [{ scope: 'enterprise' }, { scope: 'department' }, { departmentId: id() },
      { decisionRef: 'bad reference' }, { expiresAt: new Date(0) }, { historyFrom: new Date(oldDate) }]) {
      await assert.rejects(authority(f, 'task.read', r.taskId, patch), badAuthority);
    }
    assert.deepEqual(await counts(f), [0, 0, 0, 0]);
    assert.deepEqual(await catalog(f), inactive);
  });

  test('a controlled source cannot enter the employee approval log directly or replace an active approval', async () => {
    const { f, r, input, authorityId } = await scenario();
    await assert.rejects(scoped(f.ws, () => query(`INSERT INTO employee_share_grant
      (workspace_id,authority_id,membership_id,member_binding,request_id,valid_from,expires_at)
      VALUES($1,$2,$3,repeat('0',64),$4,clock_timestamp(),$5)`,
    [f.ws, authorityId, f.li.membershipId, id(), f.grantExpiry])), /EMPLOYEE_SHARING_APPROVAL_REQUIRED/);
    const prior = await approve(f, input);
    const second = await authority(f, 'task.read', r.taskId);
    await assert.rejects(grant(f, second), changed);
    assert.deepEqual(await activeIds(f), [prior.id]);
    await retire(f, authorityId);
    assert.deepEqual(await visible(f), []);
    const replacement = await grant(f, second);
    assert.deepEqual(await activeIds(f), [replacement]);
  });

  test('unassigned records do not establish authority, even when a creator still exists', async () => {
    const f = await workplace(), r = await resources(f);
    const task = await fx.addTask(f.chen);
    await app.withWorkspace(f.ws, async tx => {
      await tx.purchaseProject.update({ where: { id: r.projectId }, data: { ownerMembershipId: null } });
      await tx.followupEngagement.update({ where: { id: r.engagementId }, data: { ownerMembershipId: null } });
    });
    for (const [action, resource] of [['customer.read', r.deliveryId], ['followup.read', r.engagementId],
      ['task.read', task], ['run.read', task], ['project.read', r.projectId]]) {
      await assert.rejects(authority(f, action, resource), badAuthority);
    }
    assert.deepEqual(await counts(f), [0, 0, 0, 0]);
  });

  test('an object-level task approval excludes the issuer, responsible person, administrator and supervisor', async () => {
    const { f, input, authorityId } = await scenario();
    const east = await department(f);
    await assert.rejects(approve(f, { ...input, ...await issuerTarget(f) }), forbidden);
    for (const p of [f.wang, f.zhou]) await assert.rejects(grant(f, authorityId, p), forbidden);
    await move(f, f.li, 'supervisor', east);
    await assert.rejects(grant(f, authorityId), forbidden);
    await assert.rejects(approve(f, input, f.manager), forbidden);
    await assert.rejects(catalog(f, await f.login(f.li)), closed);
    assert.deepEqual(await visible(f), []);
  });

  test('an accountable salesperson still needs an explicit follow-up summary grant for their own work', async () => {
    const f = await workplace(), r = await resources(f);
    const followup = await authority(f, 'followup.read', r.engagementId);
    assert.deepEqual(await visible(f, f.wang), []);
    const own = await grant(f, followup, f.wang);
    assert.deepEqual(await activeIds(f, f.wang), [own]);
    const customer = await authority(f, 'customer.read', r.deliveryId);
    await assert.rejects(grant(f, customer, f.wang), forbidden);
    await revoke(f, own);
    assert.deepEqual(await visible(f, f.wang), []);
    const owner = await resources(f, f.chen);
    const self = await authority(f, 'followup.read', owner.engagementId);
    await assert.rejects(approve(f, await approval(f, self, f.li, await issuerTarget(f))), forbidden);
  });

  test('one source supports separate decisions without revoking the other recipient', async () => {
    const { f, authorityId, input } = await scenario('followup.read');
    const first = await grant(f, authorityId, f.wang);
    await assert.rejects(approve(f, input), changed);
    const second = await grant(f, authorityId);
    const view = await catalog(f);
    assert.equal(view.authorities.length, 1);
    assert.deepEqual(view.grants.map(row => row.id).sort(), [first, second].sort());
    await revoke(f, first);
    assert.deepEqual(await visible(f, f.wang), []);
    assert.deepEqual(await activeIds(f), [second]);
    await retire(f, authorityId);
    assert.deepEqual(await visible(f), []);
  });

  test('a supervisor needs an explicit decision per resource and both current appointments in the same department', async () => {
    const f = await workplace(), east = await department(f), west = await department(f, '华西');
    const r = await resources(f), options = { scope: 'department', departmentId: east };
    await assert.rejects(authority(f, 'project.read', r.projectId, options), badAuthority);
    await move(f, f.wang, 'sales', east);
    const source = await authority(f, 'project.read', r.projectId, options);
    await assert.rejects(grant(f, source), forbidden);
    await move(f, f.li, 'supervisor', null);
    await assert.rejects(grant(f, source), forbidden);
    await move(f, f.li, 'supervisor', west);
    await assert.rejects(grant(f, source), forbidden);
    await move(f, f.li, 'supervisor', east);
    assert.deepEqual(await visible(f), []);
    const approved = await grant(f, source);
    await resources(f);
    const rows = await visible(f);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].grant_id, approved);
    assert.equal(rows[0].scope, 'department');
    assert.equal(rows[0].resource_id, r.projectId);
    await move(f, f.li, 'supervisor', west);
    await move(f, f.li, 'supervisor', east);
    assert.deepEqual(await visible(f), []);
    const fresh = await grant(f, source);
    assert.notEqual(fresh, approved);
    await move(f, f.wang, 'sales', west);
    await move(f, f.wang, 'sales', east);
    assert.deepEqual(await catalog(f), inactive);
    assert.deepEqual(await visible(f), []);
  });

  test('expiry is bounded by the selected authority and by the actual database clock', async () => {
    const { f, input, authorityId } = await scenario();
    const [source] = (await catalog(f)).authorities;
    const later = new Date(Date.parse(source.expiresAt) + 1).toISOString();
    await assert.rejects(approve(f, { ...input, expiresAt: later }), forbidden);
    await assert.rejects(approve(f, { ...input, expiresAt: oldDate }), changed);
    await assert.rejects(approve(f, { ...input, historyFrom: oldDate }), forbidden);
    const short = new Date((await now()).getTime() + 1500);
    const result = await approve(f, { ...input, expiresAt: short.toISOString() });
    assert.deepEqual(await activeIds(f), [result.id]);
    // Wait just past the fixture's own database deadline. Changing the JS
    // clock alone cannot exercise expiration at the database projection.
    await query('SELECT pg_sleep(greatest(0, extract(epoch FROM $1::timestamptz-clock_timestamp())))', [short]);
    assert.deepEqual(await visible(f), []);
    assert.deepEqual((await catalog(f)).grants, []);
    await assert.rejects(approve(f, { ...input, expiresAt: short.toISOString() }), forbidden);
    const next = await grant(f, authorityId, f.li, { expiresAt: source.expiresAt });
    assert.notEqual(next, result.id);
    assert.deepEqual(await activeIds(f), [next]);
  });

  test('a lapsed source disappears before a previously prepared approval can be issued', async () => {
    const f = await workplace(), r = await resources(f);
    const until = new Date((await now()).getTime() + 2000);
    const source = await authority(f, 'project.read', r.projectId, { expiresAt: until });
    const body = await approval(f, source, f.li, { expiresAt: until.toISOString() });
    await query('SELECT pg_sleep(greatest(0, extract(epoch FROM $1::timestamptz-clock_timestamp())))', [until]);
    await assert.rejects(approve(f, body), changed);
    assert.deepEqual(await catalog(f), inactive);
    assert.deepEqual(await counts(f), [1, 1, 0, 0]);
  });

  test('run approval requires the exact live task grant, cannot outlast it, and never follows a replacement', async () => {
    const f = await workplace(), r = await resources(f), sibling = await resources(f);
    const run = await authority(f, 'run.read', r.taskId);
    await assert.rejects(grant(f, run), forbidden);
    const other = await grant(f, await authority(f, 'task.read', sibling.taskId));
    await assert.rejects(grant(f, run), forbidden);
    const task = await authority(f, 'task.read', r.taskId);
    const parent = await grant(f, task);
    const later = new Date(Date.parse(f.grantExpiry) + 1).toISOString();
    await assert.rejects(grant(f, run, f.li, { expiresAt: later }), forbidden);
    await assert.rejects(grant(f, run, f.li, { historyFrom: oldDate }), forbidden);
    const input = await approval(f, run), child = await approve(f, input);
    const rows = await visible(f);
    assert.deepEqual(rows.map(row => row.grant_id).sort(), [parent, child.id, other].sort());
    const approved = rows.find(row => row.grant_id === child.id);
    assert.equal(approved.history_from, null);
    assert.ok(approved.valid_from >= rows.find(row => row.grant_id === parent).valid_from);
    assert.deepEqual(await scoped(f.ws, () => query(
      'SELECT task_grant_id FROM employee_share_grant WHERE id=$1', [child.id])), [{ task_grant_id: parent }]);
    await revoke(f, parent);
    assert.deepEqual(await activeIds(f), [other]);
    const replacement = await grant(f, task);
    await assert.rejects(approve(f, input), forbidden);
    assert.deepEqual(await activeIds(f), [replacement, other].sort());
    const next = await grant(f, run);
    assert.notEqual(next, child.id);
    assert.deepEqual(await activeIds(f), [replacement, next, other].sort());
    await retire(f, task);
    assert.deepEqual(await activeIds(f), [other]);
  });

  test('a history ceiling on the source never opts the recipient into previous runs automatically', async () => {
    const f = await workplace(), r = await resources(f);
    const ceiling = new Date('2021-01-01T00:00:00.123Z');
    const selected = new Date('2021-01-02T00:00:00.456Z').toISOString();
    await assert.rejects(authority(f, 'run.read', r.taskId, { historyFrom: new Date(0) }), badAuthority);
    const source = await authority(f, 'run.read', r.taskId, { historyFrom: ceiling });
    const task = await authority(f, 'task.read', r.taskId);
    await grant(f, task);
    const item = (await catalog(f)).authorities.find(row => row.id === source);
    assert.equal(item.historyFrom, ceiling.toISOString());
    const first = await grant(f, source);
    const run = async () => (await visible(f)).find(row => row.action === 'run.read');
    assert.equal((await run()).history_from, null);
    await revoke(f, first);
    for (const historyFrom of [oldDate, new Date(ceiling.getTime() - 1).toISOString(), f.grantExpiry]) {
      await assert.rejects(grant(f, source, f.li, { historyFrom }), forbidden);
    }
    const next = await grant(f, source, f.li, { historyFrom: selected });
    assert.equal((await run()).history_from.toISOString(), selected);
    assert.equal((await catalog(f)).grants.find(row => row.id === next).historyFrom, selected);
  });

  test('the issuer cannot rewrite, delete or revive decisions or silently reuse another decision reference', async () => {
    const f = await workplace(), r = await resources(f), decisionRef = id();
    const options = { decisionRef, expiresAt: new Date(Date.now() + 7200000) };
    const source = await authority(f, 'task.read', r.taskId, options);
    assert.equal(await authority(f, 'task.read', r.taskId, options), undefined);
    assert.deepEqual(await counts(f), [1, 1, 0, 0]);
    await assert.rejects(authority(f, 'project.read', r.projectId, options),
      /EMPLOYEE_SHARING_DECISION_CONFLICT/);
    const issued = await grant(f, source);
    for (const table of tables) {
      await assert.rejects(scoped(f.ws, () => query('DELETE FROM ' + table)), immutable);
    }
    await assert.rejects(scoped(f.ws, () => query(
      "UPDATE employee_sharing_authority SET expires_at=expires_at+interval '1 day'")), immutable);
    await assert.rejects(scoped(f.ws, () => query(
      'UPDATE employee_sharing_binding SET responsibility_version=99')), immutable);
    await assert.rejects(scoped(f.ws, () => query(
      'UPDATE employee_share_grant SET membership_id=$1', [f.zhou.membershipId])), immutable);
    await assert.rejects(scoped(f.ws, () => query(
      "UPDATE employee_sharing_decision SET fingerprint=repeat('a',64)")), immutable);
    assert.deepEqual(await activeIds(f), [issued]);
    await revoke(f, issued);
    await retire(f, source);
    for (const table of ['employee_sharing_authority', 'employee_share_grant']) {
      await assert.rejects(scoped(f.ws, () => query('UPDATE ' + table + ' SET revoked_at=NULL')), immutable);
    }
    assert.deepEqual(await visible(f), []);
  });

  test('concurrent identical approvals and withdrawals commit one grant and one audit per operation', async () => {
    const { f, input, authorityId } = await scenario();
    const [first, second] = await Promise.all([approve(f, input), approve(f, input)]);
    assert.deepEqual([first.replayed, second.replayed].sort(), [false, true]);
    assert.equal(first.id, second.id);
    await assert.rejects(approve(f, { ...input, reason: '不同的审批' }), conflict);
    await assert.rejects(grant(f, authorityId), changed);
    assert.deepEqual(await counts(f), [1, 1, 1, 1]);
    const body = command({ version: (await catalog(f)).grants[0].version });
    await assert.rejects(revoke(f, first.id, { ...body, requestId: input.requestId }), conflict);
    const withdraw = () => revoke(f, first.id, body);
    const results = await Promise.all([withdraw(), withdraw()]);
    assert.deepEqual(results.map(row => row.replayed).sort(), [false, true]);
    for (const row of results) assert.equal(row.id, first.id);
    await assert.rejects(approve(f, input), forbidden);
    await assert.rejects(revoke(f, first.id, { ...body, reason: '不同的撤销' }), conflict);
    assert.deepEqual(await counts(f), [1, 1, 1, 2]);
    assert.deepEqual(await activeIds(f), []);
    const audits = await scoped(f.ws, () => query(`SELECT action,actor_id,detail->>'requestId' AS request
      FROM audit_log WHERE workspace_id=$1 AND action LIKE 'enterprise.sharing.%' ORDER BY action`, [f.ws]));
    assert.deepEqual(audits, [
      { action: 'enterprise.sharing.approve', actor_id: f.chen.userId, request: input.requestId },
      { action: 'enterprise.sharing.revoke', actor_id: f.chen.userId, request: body.requestId },
    ]);
    await retire(f, authorityId);
    await assert.rejects(withdraw(), forbidden);
  });

  test('two requests for the same active decision cannot create duplicate live grants', async () => {
    const { f, input } = await scenario();
    const results = await Promise.allSettled([approve(f, input), approve(f, { ...input, requestId: id() })]);
    const success = results.filter(row => row.status === 'fulfilled');
    assert.equal(success.length, 1);
    changed(results.find(row => row.status === 'rejected').reason);
    assert.deepEqual(await activeIds(f), [success[0].value.id]);
    assert.deepEqual(await counts(f), [1, 1, 1, 1]);
  });

  test('audit failure rolls back every effect of approval and of revocation', async () => {
    const { f, input } = await scenario();
    async function failAudit(operation, work) {
      await query(`ALTER TABLE audit_log ADD CONSTRAINT fail_share_audit
        CHECK(action<>'enterprise.sharing.${operation}') NOT VALID`);
      try { await assert.rejects(work(), unavailable); }
      finally { await query('ALTER TABLE audit_log DROP CONSTRAINT fail_share_audit'); }
    }
    await failAudit('approve', () => approve(f, input));
    assert.deepEqual(await counts(f), [1, 1, 0, 0]);
    assert.deepEqual(await visible(f), []);
    const saved = await approve(f, input);
    assert.equal(saved.replayed, false);
    const body = command({ version: (await catalog(f)).grants[0].version });
    const remove = () => revoke(f, saved.id, body);
    await failAudit('revoke', remove);
    assert.deepEqual(await activeIds(f), [saved.id]);
    assert.deepEqual(await counts(f), [1, 1, 1, 1]);
    assert.equal((await remove()).replayed, false);
    assert.deepEqual(await visible(f), []);
  });

  async function changeTaskOwner(f, taskId, person) {
    await scoped(f.ws, async () => {
      const ended = await query(`UPDATE employee_task_responsibility r SET ended_at=clock_timestamp(),
        end_decision_ref=$2,end_owner_status=m.status,end_owner_pause_request_id=m.pause_request_id,
        end_owner_authority_after=m.personal_authority_after FROM membership m
        WHERE r.workspace_id=m.workspace_id AND r.owner_membership_id=m.id AND r.task_id=$1
          AND r.ended_at IS NULL RETURNING r.version`, [taskId, id()]);
      assert.equal(ended.length, 1);
      await query(`INSERT INTO employee_task_responsibility
        (workspace_id,task_id,owner_membership_id,version,decision_ref,lookback_from)
        VALUES ($1,$2,$3,$4,$5,$6)`, [f.ws, taskId, person.membershipId, ended[0].version + 1, id(), oldDate]);
    });
  }

  test('ordinary project, task and engagement edits retain decisions while duty transfers selectively retire them', async () => {
    const f = await workplace(), r = await resources(f);
    const approvals = await allActions(f, r);
    const expect = async (...names) => assert.deepEqual(await activeIds(f),
      names.map(action => approvals[action].grantId).sort());
    await expect(...Object.keys(actions));
    await app.withWorkspace(f.ws, async tx => {
      await tx.purchaseProject.update({ where: { id: r.projectId }, data: {
        nextStep: 'Review revised', version: { increment: 1 },
      } });
      await tx.followupEngagement.update({ where: { id: r.engagementId }, data: { version: { increment: 1 } } });
      await tx.acquisitionTask.update({ where: { id: r.taskId }, data: { name: 'Updated label' } });
    });
    await expect(...Object.keys(actions));
    for (const p of [f.zhou, f.wang]) {
      await app.withWorkspace(f.ws, tx => tx.purchaseProject.update({ where: { id: r.projectId }, data: {
        ownerMembershipId: p.membershipId, version: { increment: 1 },
      } }));
      await expect('customer.read', 'followup.read', 'task.read', 'run.read');
    }
    for (const p of [f.zhou, f.wang]) {
      await app.withWorkspace(f.ws, tx => tx.followupEngagement.update({ where: { id: r.engagementId }, data: {
        ownerMembershipId: p.membershipId, version: { increment: 1 },
      } }));
      await expect('task.read', 'run.read');
    }
    for (const p of [f.zhou, f.wang]) {
      await changeTaskOwner(f, r.taskId, p);
      await expect();
    }
    assert.deepEqual(await catalog(f), inactive);
    const fresh = await authority(f, 'task.read', r.taskId);
    assert.deepEqual(await activeIds(f), []);
    const freshGrant = await grant(f, fresh);
    assert.notEqual(freshGrant, approvals['task.read'].grantId);
    assert.deepEqual(await activeIds(f), [freshGrant]);
  });

  test('pausing the issuer, responsible worker or recipient ends old business access permanently', async () => {
    for (const key of ['chen', 'wang', 'li']) {
      const { f, input } = await scenario('project.read');
      const original = await approve(f, input);
      assert.deepEqual(await activeIds(f), [original.id]);
      const status = value => scoped(f.ws, () => query(
        'UPDATE membership SET status=$2 WHERE id=$1', [f[key].membershipId, value]));
      await status('paused');
      assert.deepEqual(await visible(f), []);
      await status('active');
      assert.deepEqual(await visible(f), []);
      const ownerLogin = await f.login(f.chen);
      await assert.rejects(approve(f, input, ownerLogin), forbidden);
    }
  });

  test('moving either participant between positions or departments invalidates object access even after returning', async () => {
    for (const [key, position] of [['wang', 'supervisor'], ['li', 'sales']]) {
      const f = await workplace(), east = await department(f), west = await department(f, '华西');
      await move(f, f[key], 'sales', east);
      const r = await resources(f);
      const source = await authority(f, 'customer.read', r.deliveryId);
      const input = await approval(f, source), original = await approve(f, input);
      assert.deepEqual(await activeIds(f), [original.id]);
      await move(f, f[key], position, position === 'sales' ? west : east);
      assert.deepEqual(await visible(f), []);
      await move(f, f[key], 'sales', east);
      assert.deepEqual(await visible(f), []);
      await assert.rejects(approve(f, input), forbidden);
    }
  });

  test('changing the approval source or appointment defeats an already prepared approval', async () => {
    const { f, input, authorityId } = await scenario('followup.read');
    const req = await request(f, f.leader, sharingRoot + '/grants', 'POST', input);
    const east = await department(f);
    await move(f, f.li, 'sales', east);
    await move(f, f.li, 'sales', null);
    await assert.rejects(f.sharing.approve(req, input), changed);
    const fresh = await approval(f, authorityId);
    await retire(f, authorityId);
    await assert.rejects(f.sharing.approve(req, fresh), changed);
    assert.deepEqual(await visible(f), []);
    assert.deepEqual(await counts(f), [1, 1, 0, 0]);
  });

  test('revoking the upstream source is immediate and never delegates its replacement implicitly', async () => {
    const { f, r, input, authorityId } = await scenario('customer.read');
    const original = await approve(f, input);
    assert.deepEqual(await activeIds(f), [original.id]);
    await retire(f, authorityId);
    assert.deepEqual(await visible(f), []);
    assert.deepEqual(await catalog(f), inactive);
    await assert.rejects(approve(f, input), forbidden);
    const fresh = await authority(f, 'customer.read', r.deliveryId);
    assert.notEqual(fresh, authorityId);
    assert.deepEqual(await visible(f), []);
    const replacement = await grant(f, fresh);
    assert.notEqual(replacement, original.id);
    assert.deepEqual(await activeIds(f), [replacement]);
    await assert.rejects(approve(f, input), forbidden);
  });

  test('a competing responsibility transfer and approval cannot leave a new holder of the old decision', async () => {
    const { f, r, input } = await scenario('project.read');
    const [approval, transfer] = await Promise.allSettled([
      approve(f, input),
      app.withWorkspace(f.ws, tx => tx.purchaseProject.update({ where: { id: r.projectId },
        data: { ownerMembershipId: f.zhou.membershipId, version: { increment: 1 } } })),
    ]);
    if (transfer.status === 'rejected') throw transfer.reason;
    if (approval.status === 'rejected') changed(approval.reason);
    assert.deepEqual(await visible(f), []);
    assert.deepEqual(await catalog(f), inactive);
  });

  test('disabling an account or placing the company in dispute cannot restore authority on reversal', async () => {
    for (const cause of ['account', 'dispute']) {
      const { f, input } = await scenario('followup.read');
      await approve(f, input);
      const set = active => cause === 'account'
        ? query('UPDATE users SET status=$2 WHERE id=$1', [f.wang.userId, active ? 'active' : 'disabled'])
        : query('UPDATE admin_application_review SET stage=$2 WHERE reference=$1',
          [f.ref, active ? 'approved' : 'disputed']);
      await set(false);
      assert.deepEqual(await visible(f), []);
      await set(true);
      assert.deepEqual(await query('SELECT current_workspace_id() AS ws'), [{ ws: null }]);
      assert.deepEqual(await visible(f), []);
      assert.deepEqual(await catalog(f), inactive);
    }
  });
});
