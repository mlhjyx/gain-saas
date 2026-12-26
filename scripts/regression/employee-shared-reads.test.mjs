// Exercise the real readers, including inherited grants, not a second access evaluator.
import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { before, test } from 'node:test';
import { api, createSharingFixture } from './employee-sharing-fixture.mjs';

const { EmployeeTasksService } = api('./dist/tenant/employee-tasks.service.js');
const { EmployeeFollowupsController } = api('./dist/tenant/employee-followups.controller.js');
const { EmployeeProjectsController } = api('./dist/tenant/employee-projects.controller.js');
const { issueCustomerAccess, recheckCustomer } = api('./dist/tenant/employee-customer-access.js');
const { readEmployeeSummary } = api('./dist/tenant/employee-summary-scope.js');
const fx = createSharingFixture();
const denied = (status, ...codes) => err => err.getStatus?.() === status &&
  (!codes.length || codes.includes(err.getResponse().error.code));
const forbidden = denied(403);
const root = '/api/employees/';
const purpose = 'employee.customer';
let app;
before(async () => { ({ app } = await fx.prepare()); });

async function access(f, person = f.li, config = f.config) {
  const session = await f.login(person);
  const req = await fx.request(f, session, root + 'tasks');
  const who = req.tenant;
  const projects = new EmployeeProjectsController(app, config);
  const tasks = new EmployeeTasksService(app, config);
  const followups = new EmployeeFollowupsController(app, config);
  const request = path => fx.request(f, session, root + path);
  return {
    who,
    projects: async (filter = {}) => (await projects.list(await request('projects'), filter)).data,
    update: async body => projects.update(await fx.request(f, session, root + 'projects', 'POST', body), body),
    tasks: async (filters = {}) => (await tasks.list(who, { limit: 20, ...filters })).data,
    task: taskId => tasks.get(who, taskId),
    runs: async taskId => (await tasks.runs(who, taskId, { limit: 20 })).data,
    run: (taskId, attempt) => tasks.run(who, taskId, attempt),
    customer: (action, params) => issueCustomerAccess(app, config, who, { purpose, action, ...params }),
    followups: async (filter = {}) => (await followups.list(await request('followups'), filter)).data,
    followup: async ref => (await followups.detail(await request('followups/' + ref), ref)).data,
  };
}

const allow = async (f, action, ref, person = f.li, basis, update) => {
  const authority = await fx.authority(f, action, ref, basis);
  const grant = await fx.grant(f, authority, person, update);
  return { authority, grant };
};
const attempt = (f, taskId, createdAt, n) => app.withWorkspace(f.ws, tx =>
  tx.taskRun.create({ data: {
    workspaceId: f.ws, taskId, requestedBy: f.wang.userId, attempt: n, createdAt, budgetRef: 'not public',
  } }));
const url = (who, result) => {
  const { sessionRef, enterpriseId, membershipId, authorityRef } = result;
  const issuedAt = Math.floor(Date.now() / 1000);
  return { workspaceId: who.workspaceId, userId: who.userId, exp: issuedAt + 15,
    claim: { purpose, action: 'query', issuedAt, sessionRef, enterpriseId, membershipId, authorityRef } };
};

test('only the named project is visible and editable fields stay redacted', async () => {
  const f = await fx.workplace();
  const target = await fx.resources(f), hidden = await fx.resources(f), own = await fx.resources(f, f.li);
  const user = await access(f);
  await assert.rejects(user.projects(), forbidden);
  const { grant } = await allow(f, 'project.read', target.projectId);
  const rows = await user.projects();
  assert.equal(rows.total, 1);
  assert.deepEqual(rows.items.map(p => p.id), [target.projectId]);
  assert.equal(rows.items[0].title, '采购项目 ' + target.projectId.slice(-8));
  assert.equal(rows.items[0].nextStep, '');
  assert.equal(rows.items[0].canEdit, false);
  assert.equal((await user.projects({ projectId: hidden.projectId })).total, 0);
  assert.equal((await user.projects({ projectId: own.projectId })).total, 0);
  await assert.rejects(user.update({ projectId: target.projectId, commandId: id(), version: 1, nextStep: 'Other' }), forbidden);
  await assert.rejects(user.tasks(), forbidden);
  await assert.rejects(user.followups(), forbidden);
  await assert.rejects(user.customer('query'), forbidden);
  await assert.rejects(user.projects({ format: 'csv' }), forbidden);
  const switched = await access(f, f.li, { ...f.config, EMPLOYEE_SHARING_ENABLED: false });
  await assert.rejects(switched.projects(), forbidden);
  await fx.revoke(f, grant);
  await assert.rejects(user.projects(), forbidden);
});

test('the session navigation hint holds both advisory locks before its first authority row lock', async () => {
  const { AuthController } = api('./dist/tenant/auth.controller.js');
  const f = await fx.workplace();
  const who = (await fx.request(f, f.leader, '/api/auth/session')).tenant;
  const concurrent = await fx.connect('saas_owner');
  let checked = false;
  const wrapped = {
    withWorkspace: (ws, work) => app.withWorkspace(ws, tx => work(new Proxy(tx, {
      get(target, key) {
        if (key !== '$queryRaw') return target[key];
        return async (query, ...params) => {
          if (!checked && query.join('').includes('app_employee_authority')) {
            checked = true;
            const other = await concurrent.query(`
              SELECT pg_try_advisory_xact_lock(hashtext('enterprise-review-approval')) AS approval,
                pg_try_advisory_xact_lock(hashtext('workspace-membership'),hashtext($1)) AS membership`, [ws]);
            assert.deepEqual(other.rows, [{ approval: false, membership: false }]);
          }
          return target.$queryRaw(query, ...params);
        };
      },
    }))),
  };
  const controller = new AuthController(null, null, null, wrapped, null, null, null, f.config);
  assert.equal(await controller.canManage(who), true);
  assert(checked);
});

test('an employee paused after TenantGuard receives the summary denial for this request', async () => {
  const f = await fx.workplace();
  const { who } = await access(f);
  await fx.scoped(f.ws, () => fx.query("UPDATE membership SET status='paused' WHERE id=$1", [f.li.membershipId]));
  for (const action of ['project.read', 'followup.read']) {
    await assert.rejects(readEmployeeSummary(app, f.config, who, action,
      () => assert.fail('a suspended actor must not fetch a summary')), denied(403, 'EMPLOYEE_SHARING_DENIED'));
  }
});

test('a committed customer page that expires at cursor signing records a matching discard', async () => {
  const { EmployeeCustomersService } = api('./dist/tenant/employee-customers.service.js');
  const f = await fx.workplace();
  const { who } = await access(f);
  const issued = id();
  const discarded = [];
  const transport = {
    async readEmployeeCustomers() {
      return {
        data: { items: [{}], totalLeads: 2, totalBuyers: 2, byQueue: {}, nextAfterLeadId: id() },
        authorizationDeadline: Math.floor(Date.now() / 1000) * 1000 + 999,
        orderVersion: 'a'.repeat(64), sessionRef: id(), scopeVersion: 'b'.repeat(64), authorityRef: 'c'.repeat(64),
        discardPage: async () => discarded.push(issued),
      };
    },
  };
  const service = new EmployeeCustomersService(app, transport, null, f.config);
  await assert.rejects(service.list(who, { limit: 1 }), denied(409, 'CUSTOMER_VIEW_CHANGED'));
  assert.deepEqual(discarded, [issued]);
});

test('direct and shared projects form one deduplicated, filtered page without inheriting legacy collaborators', async () => {
  const f = await fx.workplace(), mine = await fx.resources(f, f.li);
  const shared = await fx.resources(f), old = await fx.resources(f);
  await fx.scoped(f.ws, async () => {
    await fx.query("INSERT INTO employee_project_access(workspace_id,membership_id,position,scope) VALUES($1,$2,'sales','self')",
      [f.ws, f.li.membershipId]);
    await fx.query(`INSERT INTO employee_project_collaboration
      (workspace_id,project_id,owner_membership_id,membership_id,expires_at)
      VALUES($1,$2,$3,$4,now()+interval '1 hour')`, [f.ws, old.projectId, f.wang.membershipId, f.li.membershipId]);
  });
  const access1 = await access(f);
  const expected = [mine.projectId, shared.projectId].sort();
  await allow(f, 'project.read', shared.projectId);
  const page1 = await access1.projects({ limit: '1' });
  assert.equal(page1.total, 2);
  const page2 = await access1.projects({ limit: '1', cursor: page1.nextCursor });
  assert.equal(page2.total, 2);
  assert.equal(page2.nextCursor, null);
  const items = [...page1.items, ...page2.items];
  assert.deepEqual(items.map(p => p.id), expected);
  assert.equal(items.find(p => p.id === mine.projectId).nextStep, 'Review');
  assert.equal(items.find(p => p.id === shared.projectId).nextStep, '');
  const rollback = await access(f, f.li, { ...f.config, EMPLOYEE_SHARING_ENABLED: false,
    EMPLOYEE_SHARING_WORKSPACES: [], EMPLOYEE_ORGANIZATION_WORKSPACES: [] });
  assert.deepEqual((await rollback.projects()).items.map(x => x.id), [mine.projectId]);
});

test('customer authorization binds a delivery before listing, without contact or delivery permission', async () => {
  const f = await fx.workplace(), target = await fx.resources(f), hidden = await fx.resources(f);
  const reader = await access(f);
  const { grant } = await allow(f, 'customer.read', target.deliveryId);
  const query = url(reader.who, await reader.customer('query'));
  const recheck = () => app.withWorkspace(f.ws, tx => recheckCustomer(tx, f.config, query));
  const result = await recheck();
  assert.deepEqual(result.rows.map(row => row.leadId), [target.leadId]);
  const { leadId, qualifiedLeadId } = target;
  const detail = await reader.customer('detail', { leadId });
  assert.equal(detail.rows.length, 1);
  assert.equal('deliveries' in detail.rows[0], false);
  assert.equal(JSON.stringify(detail.rows).includes(qualifiedLeadId), false);
  await assert.rejects(reader.customer('detail', { leadId: hidden.leadId }), denied(404));
  for (const action of ['delivery', 'candidates']) {
    await assert.rejects(reader.customer(action, { leadId, qualifiedLeadId }), forbidden);
  }
  await assert.rejects(reader.followups(), forbidden);
  await fx.revoke(f, grant);
  await assert.rejects(recheck(), forbidden);
  await assert.rejects(reader.customer('query'), forbidden);
});

test('a follow-up action grants only current status and has no implicit customer or contact access', async () => {
  const f = await fx.workplace(), a = await fx.resources(f), b = await fx.resources(f);
  const other = await fx.workplace(), foreign = await fx.resources(other);
  const reader = await access(f);
  const { authority } = await allow(f, 'followup.read', a.engagementId);
  const result = await reader.followups({ state: 'following_up', limit: '1' });
  assert.deepEqual(result, { total: 1, items: [{ id: a.engagementId, state: 'following_up' }], nextCursor: null });
  assert.deepEqual(await reader.followup(a.engagementId), result.items[0]);
  assert.equal((await reader.followups({ state: 'opportunity' })).total, 0);
  for (const hidden of [b.engagementId, foreign.engagementId, id()]) {
    await assert.rejects(reader.followup(hidden), denied(404, 'NOT_FOUND'));
  }
  await assert.rejects(reader.followups({ ownerId: f.wang.membershipId }), denied(400));
  await assert.rejects(reader.customer('detail', { leadId: a.leadId }), forbidden);
  await fx.retire(f, authority);
  await assert.rejects(reader.followups(), forbidden);
});

test('a shared task is not a blanket grant, and revoked off-page grants invalidate cursors', async () => {
  const f = await fx.workplace(), a = await fx.resources(f), b = await fx.resources(f);
  const hidden = await fx.resources(f), mine = await fx.resources(f, f.li);
  const reader = await access(f);
  const grants = new Map();
  for (const item of [a, b]) grants.set(item.taskId, await allow(f, 'task.read', item.taskId));
  const first = await reader.tasks({ limit: 1 });
  assert.equal(first.totalTasks, 2);
  assert.deepEqual(first.byTaskStatus, { active: 2 });
  assert.equal(first.items.length, 1);
  assert(first.nextCursor);
  const next = await reader.tasks({ limit: 1, cursor: first.nextCursor });
  const otherId = next.items[0].taskId;
  assert.notEqual(otherId, first.items[0].taskId);
  assert.deepEqual([otherId, first.items[0].taskId].sort(), [a.taskId, b.taskId].sort());
  for (const ref of [hidden, mine]) {
    await assert.rejects(reader.task(ref.taskId), denied(404));
    assert.equal((await reader.tasks({ q: ref.taskId })).totalTasks, 0);
  }
  await assert.rejects(reader.runs(a.taskId), forbidden);
  await fx.revoke(f, grants.get(otherId).grant);
  await assert.rejects(reader.tasks({ limit: 1, cursor: first.nextCursor }), denied(409, 'TASK_VIEW_CHANGED'));
  assert.equal((await reader.tasks()).totalTasks, 1);
  await fx.scoped(f.ws, () => fx.query(`INSERT INTO employee_task_access
    (workspace_id,membership_id,position,action,scope,decision_ref,expires_at)
    VALUES($1,$2,'sales','task.read','self',$3,now()+interval '1 hour')`, [f.ws, f.li.membershipId, id()]));
  const ids = (await reader.tasks()).items.map(t => t.taskId).sort();
  assert.deepEqual(ids, [mine.taskId, first.items[0].taskId].sort());
  await fx.retire(f, grants.get(first.items[0].taskId).authority);
  assert.deepEqual((await reader.tasks()).items.map(t => t.taskId), [mine.taskId]);
});

test('attempts start at approval with millisecond precision, not at creation of the shared task', async () => {
  const f = await fx.workplace(), { taskId } = await fx.resources(f);
  const user = await access(f);
  const parent = await allow(f, 'task.read', taskId);
  const original = await attempt(f, taskId, new Date(Date.now() - 10000), 1);
  await allow(f, 'run.read', taskId);
  const [row] = await app.withWorkspace(f.ws, tx => tx.$queryRaw`
    SELECT ceil(extract(epoch FROM valid_from)*1000)::bigint AS ms
    FROM public.app_employee_visible_shares(${f.li.membershipId}::uuid) WHERE action='run.read'`);
  const t = Number(row.ms);
  await attempt(f, taskId, new Date(t - 1), 2);
  const first = await attempt(f, taskId, new Date(t), 3);
  const page = await user.runs(taskId);
  assert.equal(page.totalAttempts, 1);
  assert.deepEqual(page.items.map(x => x.taskRunId), [first.id]);
  assert(!JSON.stringify(page).includes('not public'));
  await assert.rejects(user.run(taskId, original.id), denied(404));
  await fx.revoke(f, parent.grant);
  await assert.rejects(user.runs(taskId), forbidden);
  await assert.rejects(user.run(taskId, first.id), forbidden);
});

test('an independently approved history floor is inclusive and excludes older attempts', async () => {
  const f = await fx.workplace(), { taskId } = await fx.resources(f);
  const user = await access(f);
  const floor = new Date(Date.now() - 35000);
  await attempt(f, taskId, new Date(floor.getTime() - 1), 1);
  const included = await attempt(f, taskId, floor, 2);
  await allow(f, 'task.read', taskId);
  await allow(f, 'run.read', taskId, f.li, { historyFrom: floor }, { historyFrom: floor.toISOString() });
  assert.deepEqual((await user.runs(taskId)).items.map(x => x.taskRunId), [included.id]);
});

test('a department grant is limited to the approved resource and never survives an old posting', async () => {
  const f = await fx.workplace(), east = await fx.department(f), west = await fx.department(f, '华西');
  await fx.move(f, f.wang, 'sales', east);
  await fx.move(f, f.li, 'supervisor', east);
  const a = await fx.resources(f), b = await fx.resources(f);
  const supervisor = await access(f);
  await assert.rejects(supervisor.tasks(), forbidden);
  const basis = { scope: 'department', departmentId: east };
  await allow(f, 'task.read', a.taskId, f.li, basis);
  await allow(f, 'project.read', a.projectId, f.li, basis);
  assert.deepEqual((await supervisor.tasks()).items.map(t => t.taskId), [a.taskId]);
  assert.equal((await supervisor.projects()).items[0].canEdit, false);
  assert.equal((await supervisor.projects({ projectId: b.projectId })).total, 0);
  await assert.rejects(supervisor.customer('query'), forbidden);
  await fx.move(f, f.wang, 'sales', west);
  await assert.rejects(supervisor.tasks(), forbidden);
  await assert.rejects(supervisor.projects(), forbidden);
  await fx.move(f, f.wang, 'sales', east);
  await assert.rejects(supervisor.tasks(), forbidden);
  await assert.rejects(supervisor.projects(), forbidden);
});

test('a second transaction retiring the basis between summary passes discards the original view', async () => {
  const f = await fx.workplace(), { projectId } = await fx.resources(f);
  const { authority } = await allow(f, 'project.read', projectId);
  const user = await access(f);
  let passes = 0;
  const wrapped = {
    async withWorkspace(...args) {
      const value = await app.withWorkspace(...args);
      if (++passes === 1) await fx.retire(f, authority);
      return value;
    },
  };
  const select = async ({ shared }) => shared ? [projectId] : [];
  await assert.rejects(readEmployeeSummary(wrapped, f.config, user.who, 'project.read', select), denied(409, 'SHARING_CHANGED'));
  await assert.rejects(user.projects(), forbidden);
});
