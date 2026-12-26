// Synthetic prerequisites shared by approval and consumer tests. Authority is
// provisioned separately from tenant approval, which uses the actual session,
// guard, controller and service. Each suite owns its disposable PG18 process.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID as id } from 'node:crypto';
import { api, createEmployeeFixture, migration, oldDate } from './employee-postgres-fixture.mjs';

export { api };
export const sharingMigration = '20261227090600_employee_business_sharing';
export const sharingRoot = '/api/employees/sharing';
export const command = (fields = {}) => ({ requestId: id(), reason: '限时协作', ...fields });

const { IdempotencyService } = api('./dist/shared/idempotency.service.js');
const { lockFollowupProjection, projectFollowupDelivery } = api('./dist/followup/delivery-projection.js');
const { TenantGuard } = api('./dist/tenant/tenant.guard.js');
const { SESSION_COOKIE, SessionService } = api('./dist/tenant/session.service.js');
const { EmployeeOrganizationController } = api('./dist/tenant/employee-organization.controller.js');
const { EmployeeOrganizationService } = api('./dist/tenant/employee-organization.service.js');
const { EmployeeSharingController } = api('./dist/tenant/employee-sharing.controller.js');
const { EmployeeSharingService } = api('./dist/tenant/employee-sharing.service.js');
const key = () => randomBytes(32).toString('hex');
const organizationRoot = '/api/employees/organization';

export function createSharingFixture() {
  const db = createEmployeeFixture();
  let app;
  async function prepare({ migrate = true } = {}) {
    const clients = await db.prepareDatabase(sharingMigration);
    app = clients.app;
    if (migrate) await clients.owner.query(migration(sharingMigration));
    return clients;
  }

  async function workplace() {
    const people = await db.company({ hashes: new IdempotencyService(app) });
    const { ws, chen, zhou } = people;
    const config = {
      NODE_ENV: 'test', SESSION_SECRET: key(), SESSION_TTL_MINUTES: 60,
      EMPLOYEE_ORGANIZATION_ENABLED: true, EMPLOYEE_ORGANIZATION_WORKSPACES: [ws],
      EMPLOYEE_SHARING_ENABLED: true, EMPLOYEE_SHARING_WORKSPACES: [ws],
      EMPLOYEE_TASK_READ_ENABLED: true, EMPLOYEE_TASK_WORKSPACES: [ws], EMPLOYEE_TASK_CURSOR_KEY: key(),
      EMPLOYEE_CUSTOMER_READ_ENABLED: true, EMPLOYEE_CUSTOMER_WORKSPACES: [ws], EMPLOYEE_CUSTOMER_CURSOR_KEY: key(),
      FOLLOWUP_ENGAGEMENTS_ENABLED: true,
    };
    const realtime = { disconnectSessions() {}, disconnectWorkspaceAccess() {} };
    const sessions = new SessionService(config, app, realtime);
    const login = person => sessions.issue(person.userId, ws, person.role);
    const organization = new EmployeeOrganizationController(new EmployeeOrganizationService(app, config, realtime));
    const sharing = new EmployeeSharingController(new EmployeeSharingService(app, config));
    return { ...people, config, sessions, login, organization, sharing, guard: new TenantGuard(sessions, app),
      leader: await login(chen), manager: await login(zhou), grantExpiry: new Date(Date.now() + 3600000).toISOString() };
  }

  async function request(f, who, originalUrl, method = 'GET', body) {
    const req = { originalUrl, method, body, headers: {}, cookies: { [SESSION_COOKIE]: who.token } };
    const res = { cookie() {}, clearCookie() {}, setHeader() {} };
    await f.guard.canActivate({ switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) });
    return req;
  }

  async function department(f, name = '华东') {
    const body = command({ name });
    const req = await request(f, f.leader, organizationRoot + '/departments', 'POST', body);
    return (await f.organization.createDepartment(req, body)).data.id;
  }

  async function memberVersion(f, person) {
    const req = await request(f, f.leader, organizationRoot);
    const { data } = await f.organization.list(req);
    const item = data.members.find(row => row.id === person.membershipId);
    assert.ok(item, 'the appointment must have a current organization version');
    return item.version;
  }

  async function move(f, person, position, departmentId) {
    const body = command({ position, departmentId, version: await memberVersion(f, person) });
    const path = organizationRoot + '/members/' + person.membershipId + '/change';
    const req = await request(f, f.leader, path, 'POST', body);
    return (await f.organization.change(req, person.membershipId, body)).data;
  }

  // A real, linked lead projection. The delivery and the engagement share an
  // accountable member, but are deliberately separate authorization objects.
  async function resources(f, responsible = f.wang) {
    const { ws } = f, taskId = await db.addTask(f.chen);
    const ownerMembershipId = responsible.membershipId;
    await db.scoped(ws, () => db.query(`INSERT INTO employee_task_responsibility
      (workspace_id,task_id,owner_membership_id,version,decision_ref,lookback_from)
      VALUES ($1,$2,$3,1,$4,$5)`, [ws, taskId, ownerMembershipId, id(), oldDate]));
    return app.withWorkspace(ws, async tx => {
      const { onboardingCompanyId: sellerCompanyId } = await tx.workspace.findUniqueOrThrow({
        where: { id: ws }, select: { onboardingCompanyId: true },
      });
      const base = { workspaceId: ws, sellerCompanyId };
      await tx.purchaseMode.createMany({ data: [{ ...base, mode: 'active' }], skipDuplicates: true });
      const { id: projectId } = await tx.purchaseProject.create({ data: { ...base, ownerMembershipId,
        title: 'Synthetic project', nextStep: 'Review', state: 'review' } });
      const icpId = id(), buyerCompanyId = id(), leadId = id(), eventId = id();
      await lockFollowupProjection(tx, ws);
      const { id: engagementId } = await tx.followupEngagement.create({ data: {
        ...base, buyerCompanyId, ownerMembershipId, productLineId: icpId, state: 'following_up', holdReason: null,
      } });
      const row = await tx.qualifiedLead.create({ data: { workspaceId: ws, icpId, leadId, eventId,
        snapshot: { workspace_id: ws, lead_id: leadId, icp_id: icpId, icp_version: 1, snapshot_version: 2,
          valid_until: new Date(Date.now() + 10800000).toISOString(), evidence_digest: key(),
          company_ref: { canonical_company_id: buyerCompanyId, name: 'Synthetic buyer', domain: 'buyer.example.invalid' },
          suppression_state: 'none', contact_refresh_revision: 1, contact_refs: [] },
      } });
      assert.equal(await projectFollowupDelivery(tx, row), 'created');
      const { id: deliveryId } = await tx.followupDelivery.findUniqueOrThrow({
        where: { workspaceId_qualifiedLeadId: { workspaceId: ws, qualifiedLeadId: row.id } },
      });
      return { sellerCompanyId, taskId, projectId, engagementId, deliveryId,
        qualifiedLeadId: row.id, leadId, buyerCompanyId, icpId, eventId };
    });
  }

  async function authority(f, action, resourceId, {
    scope = 'object', departmentId = null, issuer = f.chen, decisionRef = id(),
    expiresAt = new Date(Date.now() + 7200000), historyFrom = null,
  } = {}) {
    const [row] = await db.scoped(f.ws, () => db.query(`INSERT INTO employee_sharing_authority
      (workspace_id,issuer_id,action,resource_id,scope,department_id,decision_ref,expires_at,history_from)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [f.ws, issuer.membershipId, action, resourceId, scope, departmentId, decisionRef, expiresAt, historyFrom]));
    return row?.id;
  }

  async function retire(f, authorityId) {
    const rows = await db.scoped(f.ws, () => db.query(`UPDATE employee_sharing_authority
      SET revoked_at=clock_timestamp() WHERE id=$1 AND revoked_at IS NULL RETURNING id`, [authorityId]));
    assert.deepEqual(rows, [{ id: authorityId }]);
  }

  async function catalog(f, who = f.leader) {
    return (await f.sharing.list(await request(f, who, sharingRoot))).data;
  }

  async function approval(f, authorityId, person = f.li, patch = {}) {
    const row = (await catalog(f)).authorities.find(item => item.id === authorityId);
    assert.ok(row, 'current authority must be present in the issuer catalog');
    const version = row.version, member = await memberVersion(f, person);
    return command({ authorityId, membershipId: person.membershipId, version, memberVersion: member,
      expiresAt: f.grantExpiry, ...patch });
  }

  async function approve(f, body, who = f.leader) {
    const req = await request(f, who, sharingRoot + '/grants', 'POST', body);
    return (await f.sharing.approve(req, body)).data;
  }

  async function grant(f, authorityId, person = f.li, patch = {}) {
    const result = await approve(f, await approval(f, authorityId, person, patch));
    assert.equal(result.replayed, false);
    return result.id;
  }

  async function revoke(f, grantId, body, who = f.leader) {
    if (!body) {
      const grant = (await catalog(f)).grants.find(item => item.id === grantId);
      assert.ok(grant, 'grant must be current before revocation');
      body = command({ version: grant.version });
    }
    const req = await request(f, who, sharingRoot + '/grants/' + grantId + '/revoke', 'POST', body);
    return (await f.sharing.revoke(req, grantId, body)).data;
  }

  function visible(f, person = f.li) {
    return app.withWorkspace(f.ws, tx => tx.$queryRaw`SELECT * FROM public.app_employee_visible_shares(
      ${person.membershipId}::uuid) ORDER BY action, resource_id, grant_id`);
  }

  return { ...db, prepare, workplace, request, department, memberVersion, move, resources, authority,
    retire, catalog, approval, approve, grant, revoke, visible };
}
