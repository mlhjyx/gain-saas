import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { EmployeeActivationDelivery, EmployeeActivationService, OwnerActivationDelivery, OwnerActivationService } from '../../apps/server/dist/tenant/owner-activation.service.js';
import { ScopedLoginThrottle } from '../../apps/server/dist/shared/auth-throttle.service.js';
import { RegistrationDelivery, RegistrationService } from '../../apps/server/dist/tenant/registration.service.js';
import { AuthService } from '../../apps/server/dist/tenant/auth.service.js';
import { SessionService } from '../../apps/server/dist/tenant/session.service.js';
import { MembersController } from '../../apps/server/dist/tenant/members.controller.js';
import { AuthController } from '../../apps/server/dist/tenant/auth.controller.js';

const api = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const userId = randomUUID(), workspaceId = randomUUID();
const email = 'worker@example.invalid', password = randomUUID();
const passwordHash = await api('argon2').hash(password);
const membership = { resolution: 'single', id: randomUUID(), workspace_id: workspaceId, role: 'member', workspace_status: 'ACTIVE' };
const rejects = code => e => e.getResponse().error.code === code;

function fixture(memberships, allowed = true, hash = passwordHash, status = 'active') {
  const effects = [];
  const db = {
    withWorkspace: async (scope,fn) => { assert.equal(scope,workspaceId); return fn(db); },
    async $executeRaw(q, scope) {
      assert.match(q.join(''), /pg_advisory_xact_lock_shared.*workspace-membership/);
      assert.equal(scope, workspaceId);
    },
    membership: { findFirst: async ({where}) => memberships.find(m=>m.role===where.role) },
    user: { findUnique: async () => ({ id: userId, status, passwordHash: hash }) },
    async $queryRaw(query) {
      if (query.join('').includes('app_find_login_employment')) return memberships;
      assert.match(query.join(''), /app_can_login_workspace/);
      return [{ allowed }];
    },
    session: {
      async create() { effects.push('create'); },
      async updateMany() { effects.push('renew'); return { count: 1 }; },
    },
  };
  const sessions = new SessionService({ SESSION_SECRET: randomUUID(), SESSION_TTL_MINUTES: 5 }, db, {});
  const auth = new AuthService(db, sessions, { record: async () => effects.push('audit') }, {});
  return { login: () => auth.login({ email, password }), sessions, effects };
}

test('zero or multiple affiliations never choose a workspace or issue a session', async () => {
  const other = { ...membership, workspace_id: randomUUID(), workspace_status: 'DISABLED' };
  for (const rows of [[], [membership, other], [other, membership]]) {
    const f = fixture(rows);
    await assert.rejects(f.login(), rejects('EMPLOYMENT_REVIEW_REQUIRED'));
    assert.deepEqual(f.effects, []);
  }
});

test('one active membership with another occupying state blocks login, issuance and renewal', async () => {
  const f = fixture([membership], false);
  const denied = rejects('EMPLOYMENT_REVIEW_REQUIRED');
  await assert.rejects(f.login(), denied);
  await assert.rejects(f.sessions.issue(userId, workspaceId, 'member'), denied);
  await assert.rejects(f.sessions.refresh({ userId, workspaceId, jti: randomUUID() }, 'member'), denied);
  assert.deepEqual(f.effects, []);
});

test('a passwordless account cannot sign in, a valid member can sign in and refresh', async () => {
  const pending = fixture([membership], true, null);
  await assert.rejects(pending.login(), rejects('AUTH_FAILED'));
  assert.deepEqual(pending.effects, []);
  const f = fixture([membership]);
  const { session } = await f.login();
  assert.equal(session.claims.workspaceId, workspaceId);
  assert.equal((await f.sessions.refresh(session.claims, 'member')).claims.userId, userId);
  assert.deepEqual(f.effects, ['create', 'audit', 'renew']);
});

test('retired invitation and application handlers return 410 without reading or mutating data', async () => {
  const auth = new AuthController();
  const members = new MembersController();
  await assert.rejects(auth.switchWorkspace(),e=>e.getStatus()===410 && rejects('ADMISSION_RETIRED')(e));
  for (const call of [() => auth.acceptInvite(), () => members.requests(), () => members.retiredWrite()]) {
    assert.throws(call, e => e.getStatus() === 410 && rejects('ADMISSION_RETIRED')(e));
  }
});

test('disabled users and unresolved employment never inspect legacy applications', async () => {
  for (const [rows, status, code] of [
    [[], 'disabled', 'AUTH_DISABLED'],
    [[{ resolution: 'review' }], 'active', 'EMPLOYMENT_REVIEW_REQUIRED'],
    [[{ ...membership, workspace_status: 'DISABLED' }], 'active', 'WORKSPACE_DISABLED'],
  ]) {
    const f = fixture(rows, true, passwordHash, status);
    await assert.rejects(f.login(), rejects(code));
    assert.deepEqual(f.effects, []);
  }
});

test('failed issuance does not write a successful login audit', async () => {
  const f = fixture([membership]);
  f.sessions.issue = async () => { throw new Error('issuance failed'); };
  await assert.rejects(f.login(), /issuance failed/);
  assert.deepEqual(f.effects, []);
});

// No account, workspace, membership or session models in this fixture.
// The PostgreSQL suite separately verifies transaction rollback, RLS and concurrency.
function intakeFixture() {
  const audits = [];
  const records = new Map();
  const tx = {
    async $executeRaw(sql, ...args) {
      if (sql.join('').includes('set_config')) return 1;
      assert.match(sql.join(''), /INSERT INTO public.enterprise_application/);
      const [reference, requestId, payload] = args;
      if (records.has(requestId)) return 0;
      records.set(requestId, { reference, payload });
      return 1;
    },
    enterpriseApplication: { findUniqueOrThrow: async ({where}) => records.get(where.requestId) },
    auditLog: { create: async ({data}) => audits.push(data) },
  };
  const service = new RegistrationService({ $transaction: fn => fn(tx) },
    { keyFor: () => 'test', consume: async () => {} },
    { encryptSecret: (_, text) => ({ ciphertext: text }), decryptSecret: (_, text) => text },
    new RegistrationDelivery(), {});
  return { service, audits, records };
}

test('enterprise intake returns only a stable receipt and audits the initial operation once', async () => {
  const { service, audits, records } = intakeFixture();
  const input = { requestId: randomUUID(), companyName: 'Example', email };
  const first = await service.submit(input, 'local');
  assert.deepEqual(first, { code: 'APPLICATION_RECEIVED', reference: records.get(input.requestId).reference });
  assert.notEqual(first.reference, input.requestId);
  assert.deepEqual(await service.submit({ ...input, email: email.toUpperCase() }, 'local'), first);
  await assert.rejects(service.submit({ ...input, companyName: 'Other' }, 'local'), rejects('IDEMPOTENCY_CONFLICT'));
  assert.equal(records.size, 1);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].target, first.reference);
  assert(!JSON.stringify(audits).includes(email));
});

test('legacy passwords and self-granted roles are rejected, verification is closed without a delivery provider', async () => {
  const { service, records } = intakeFixture();
  const input = { requestId: randomUUID(), companyName: 'Example', email };
  for (const patch of [{password}, {role:'admin'}, {workspaceId}, {status:'verified'}, {requestId:undefined}]) {
    await assert.rejects(service.submit({ ...input, ...patch }, 'local'), rejects('VALIDATION_ERROR'));
  }
  assert.equal(records.size, 0);
  assert.equal(service.policy().verificationAvailable, false);
  await assert.rejects(service.requestCode({}, 'local'), rejects('VERIFICATION_UNAVAILABLE'));
  await assert.rejects(service.verify({}, 'local', 'supplement'), rejects('VERIFICATION_UNAVAILABLE'));
});

test('public registration errors have action-specific Chinese and English copy', async () => {
  const { writeHttpError } = await import('../../apps/server/dist/shared/http-error.js');
  const cases = [
    [403, 'COMPANY_ACCESS_PENDING', /企业业务尚未开通/, /company services are pending/i],
    [403, 'VERIFICATION_FAILED', /员工验证未通过/, /employee verification failed/i, '/api/auth/employee-activation/verify'],
    [503, 'VERIFICATION_UNAVAILABLE', /员工验证暂不可用/, /employee verification unavailable/i, '/api/auth/employee-activation/code'],
    [403, 'VERIFICATION_FAILED', /负责人验证未通过/, /owner verification failed/i, '/api/auth/owner-activation/verify'],
    [503, 'VERIFICATION_UNAVAILABLE', /负责人验证暂不可用/, /owner verification unavailable/i, '/api/auth/owner-activation/code'],
    [400, 'INVITE_CODE_INVALID', /内测资格码/, /beta access code/i],
    [403, 'VERIFICATION_FAILED', /申请验证未通过/, /verification failed/i],
    [503, 'VERIFICATION_UNAVAILABLE', /申请验证暂不可用/, /verification unavailable/i],
    [409, 'ENTERPRISE_OWNER_PROTECTED', /请先完成企业管理权移交/, /transfer company ownership first/i],
    [409, 'APPLICATION_CLOSED', /申请已结束/, /application closed/i],
    [410, 'ADMISSION_RETIRED', /邀请和加入申请已停用/, /join requests/i],
  ];
  for (const [status, code, zh, en, path] of cases) {
    for (const [locale, expected] of [['zh-CN', zh], ['en-US', en]]) {
      const req = { path, method: 'POST', get: key => key === 'accept-language' ? locale : undefined };
      const res = { getHeader: () => undefined, status: () => ({ json() {} }) };
      const { error } = writeHttpError(req, res, status, { error: { code } });
      assert.equal(error.code, code);
      assert.match(error.message, expected);
      assert.equal(error.message, error.userCopy.title);
      assert.ok(error.userCopy.why && error.userCopy.next);
    }
  }
});

test('a role read before an ownership change cannot be used to issue a stale session', async () => {
  const f = fixture([membership]);
  await assert.rejects(f.sessions.issue(userId,workspaceId,'admin'),rejects('EMPLOYMENT_REVIEW_REQUIRED'));
  assert.deepEqual(f.effects, []);
});

test('workbench delivery drops sessions revoked by a separate management process', async () => {
  const { RealtimeEventsService } = await import('../../apps/server/dist/tenant/realtime-events.service.js');
  const other = randomUUID();
  const streams = new RealtimeEventsService({ SSE_CROSS_PROCESS_SYNC_MS: 0 }, {
    withWorkspace: async (scope, fn) => {
      assert.equal(scope, workspaceId);
      return fn({
        $queryRaw: async () => [{ userId }, { userId: other }],
        session: { findMany: async ({where}) => {
          assert.equal(where.revokedAt, null);
          return [{ subjectId: other, jti: 'valid', expiresAt: new Date(Date.now() + 60000) }];
        } },
      });
    },
  });
  const deliveries = [], closed = [];
  try {
    for (const [id, jti] of [[userId, 'revoked'], [other, 'valid']]) {
      const result = streams.subscribe({workspaceId, userId:id, jti, res:{
        write() { deliveries.push(id); return true; }, destroy() { closed.push(id); },
      }});
      assert.equal(result.ok, true);
      result.handle.activate();
    }
    streams.publish(workspaceId, 'document.status', {}, {immediate:true});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(deliveries, [other]);
    assert.deepEqual(closed, [userId]);
  } finally { streams.onModuleDestroy(); }
});

test('refresh conflict distinguishes a revoked session from a concurrent successful renewal', async () => {
  const { TenantGuard } = await import('../../apps/server/dist/tenant/tenant.guard.js');
  for (const revoked of [true,false]) {
    const actor = {userId, workspaceId, role:'admin', exp:1, jti:randomUUID()};
    let checks = 0;
    const cookies = [];
    const req = {cookies:{saas_session:'test'}};
    const res = {clearCookie: key=>cookies.push(key)};
    const guard = new TenantGuard({
      verify: async () => (++checks === 1 || !revoked) ? actor : null,
      needsRefresh: () => true, refresh: async () => null, clearCookieOptions: () => ({}),
    },{
      withWorkspace: async (_,fn) => fn({membership:{findFirst:async()=>({
        role:'admin', workspace:{status:'ACTIVE',onboardingCompletedAt:new Date(),onboardingCompanyId:null},
      })}}),
      $queryRaw: async()=>[{allowed:true}],
    });
    const attempt = guard.canActivate({switchToHttp:()=>({getRequest:()=>req,getResponse:()=>res})});
    if (revoked) {
      await assert.rejects(attempt,rejects('AUTH_REQUIRED'));
      assert.equal(req.tenant,undefined);
      assert.deepEqual(cookies,['saas_session']);
    } else {
      assert.equal(await attempt,true);
      assert.equal(req.tenant.jti,actor.jti);
      assert.deepEqual(cookies,[]);
    }
    assert.equal(checks,2);
  }
});

test('workbench bursts share checks in order, revalidating queued frames and late subscribers', async () => {
  const { RealtimeEventsService } = await import('../../apps/server/dist/tenant/realtime-events.service.js');
  const streams = new RealtimeEventsService({SSE_CROSS_PROCESS_SYNC_MS:0},{});
  const checks = [];
  // Delay the real transport boundary without a timer or a database.
  streams.findValidClients = (_,clients) => new Promise(resolve=>checks.push({clients,resolve}));
  const tick = () => new Promise(resolve=>setImmediate(resolve));
  const subscribe = () => {
    const frames = [];
    const res = {destroyed:false, destroy(){this.destroyed=true;},write(raw){
      frames.push(JSON.parse(raw.split('data: ')[1]).data.sequence);return true;
    }};
    const sub = streams.subscribe({workspaceId,userId,jti:randomUUID(),res});
    sub.handle.activate();
    return {frames,res};
  };
  const send = sequence=>streams.publish(workspaceId,'document.status',{sequence},{immediate:true});
  try {
    const a = subscribe();
    for (let i=0;i<50;i++) send(i);
    const b = subscribe();
    send(50);
    assert.equal(checks.length,1);
    checks[0].resolve(new Set(checks[0].clients));
    await tick();
    assert.deepEqual(a.frames,[0]);
    assert.equal(checks.length,2);
    send(51);
    checks[1].resolve(new Set(checks[1].clients));
    await tick();
    assert.deepEqual(a.frames,Array.from({length:51},(_,n)=>n));
    assert.deepEqual(b.frames,[50]);
    assert.equal(checks.length,3);
    checks[2].resolve(new Set([checks[2].clients[1]]));
    await tick();
    assert(a.res.destroyed);
    assert.deepEqual(b.frames,[50,51]);
    send(52);
    checks[3].resolve(null);
    await tick();
    send(53);
    checks[4].resolve(new Set(checks[4].clients));
    await tick();
    assert.deepEqual(b.frames,[50,51,53]);
    for(let i=54;i<184;i++) send(i);
    assert.equal(checks.length,6);
    assert.equal(b.res.destroyed,true);
    checks[5].resolve(new Set(checks[5].clients));
    await tick();
    assert.deepEqual(b.frames,[50,51,53]);
  } finally {streams.onModuleDestroy();}
});

test('a backpressured subscriber disconnects without delaying other workbench clients', async () => {
  const { RealtimeEventsService } = await import('../../apps/server/dist/tenant/realtime-events.service.js');
  const streams = new RealtimeEventsService({SSE_CROSS_PROCESS_SYNC_MS:0},{});
  streams.findValidClients = async (_, clients) => new Set(clients);
  const writes = [], closed = [];
  try {
    for (const name of ['slow','healthy']) {
      const sub = streams.subscribe({workspaceId,userId,jti:randomUUID(),res:{
        write() { writes.push(name); return name === 'healthy'; },
        destroy() { closed.push(name); },
      }});
      sub.handle.activate();
    }
    for (const sequence of [1,2]) streams.publish(workspaceId,'document.status',{sequence},{immediate:true});
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(writes,['slow','healthy','healthy']);
    assert.deepEqual(closed,['slow']);
    assert.equal(streams.getWorkspaceConnectionCount(workspaceId),1);
  } finally { streams.onModuleDestroy(); }
});

test('owner activation is closed by default and never accepts an account, role or workspace from the caller', async () => {
  const queries = [];
  const db = { async $queryRaw(_query, ...args) { queries.push(args); return [{ ok: false }]; } };
  const throttle = new ScopedLoginThrottle(db, randomUUID(), 'app');
  const limits = [];
  throttle.consume = async key => { limits.push(key); };
  const closed = new OwnerActivationService(db, throttle, new OwnerActivationDelivery());
  assert.equal(closed.policy().verificationAvailable, false);
  const ip = '192.0.2.5';
  for (const method of ['requestCode', 'verify', 'complete']) {
    await assert.rejects(closed[method]({ email }, ip), rejects('VERIFICATION_UNAVAILABLE'));
  }
  const service = new OwnerActivationService(db, throttle, { isAvailable: () => true, send: assert.fail });
  for (const extra of [{ userId }, { workspaceId }, { role: 'admin' }, { password }]) {
    await assert.rejects(service.requestCode({ email, ...extra }, ip), rejects('VALIDATION_ERROR'));
  }
  assert.equal(queries.length, 0);
  assert.deepEqual(await service.requestCode({ email: email.toUpperCase() }, ip), { code: 'VERIFICATION_REQUESTED' });
  const ticket = 'A'.repeat(43);
  await assert.rejects(service.verify({ email, code: '12345678' }, ip), rejects('VERIFICATION_FAILED'));
  await assert.rejects(service.complete({ email, ticket, password: 'Ab9' + password }, ip), rejects('VERIFICATION_FAILED'));
  assert.deepEqual(queries.map(([address, op]) => [address, op]), [[email,'request'],[email,'verify'],[email,'check']]);
  assert.ok(!JSON.stringify(queries).includes(ticket) && !JSON.stringify(queries).includes(password));
  assert.ok(!JSON.stringify(limits).includes(ip) && !JSON.stringify(limits).includes(email));
});

test('ops cannot turn a pending owner into a login account with a status change', async () => {
  const { OpsService } = await import('../../apps/server/dist/ops/ops.service.js');
  for (const user of [{ status: 'pending_activation', hasPassword:true }, {status:'disabled',hasPassword:false}]) {
  const prisma = { $transaction: run => run({ $queryRaw: async sql => {
    assert.match(sql.join(''), /FOR UPDATE/);
    return [{id:userId,...user}];
  } }) };
  await assert.rejects(OpsService.prototype.setUserStatus.call({ prisma }, userId, 'active', randomUUID()),
    rejects('EMPLOYMENT_REVIEW_REQUIRED'));
  }
});

test('employee management requires current authority, while existing companies retain business access', async () => {
  const { TenantGuard } = await import('../../apps/server/dist/tenant/tenant.guard.js');
  const workspace = { status: 'ACTIVE', ownerActivation: { workspaceId } };
  const person = { workspace, role: 'admin', id: randomUUID() };
  const db = {
    withWorkspace: async (id, run) => { assert.equal(id, workspaceId); return run(db); },
    membership: { findFirst: async () => person },
    $queryRaw: async () => [{ allowed: true }],
  };
  const guard = new TenantGuard({ verify: async () => ({ userId, workspaceId }), needsRefresh: () => false }, db);
  async function access(method, path) {
    const req = { method, path, cookies: { saas_session: randomUUID() } };
    await guard.canActivate({ switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }) });
    return req.tenant;
  }
  for (const [method,path] of [['GET','auth/session'], ['POST','auth/logout'], ['POST','auth/password']]) {
    assert.equal((await access(method, '/api/' + path)).identityOnly, true);
  }
  for (const [method,path] of [['GET','leads'], ['GET','members'], ['POST','auth/session'], ['GET','auth/password'],
    ['GET','auth/session/extra'], ['POST','auth/switch-workspace'], ['GET','v1/events'], ['POST','tasks']]) {
    await assert.rejects(access(method, '/api/' + path), rejects('COMPANY_ACCESS_PENDING'));
  }
  await assert.rejects(access('GET','/api/employees'), rejects('COMPANY_ACCESS_PENDING'));
  workspace.employeePolicy = { workspaceId };
  workspace.enterprise = { verificationStatus: 'verified', ownerMembershipId: person.id };
  assert.equal((await access('GET','/api/employees')).position, 'owner');
  assert.equal((await access('POST','/api/employees')).canManageEmployees, true);
  for (const action of ['pause','resume']) {
    const route='/api/employees/'+randomUUID()+'/'+action;
    assert.equal((await access('POST',route)).canManageEmployees,true);
    await assert.rejects(access('GET',route),rejects('COMPANY_ACCESS_PENDING'));
  }
  await assert.rejects(access('POST','/api/employees/other-action'), rejects('COMPANY_ACCESS_PENDING'));
  workspace.enterprise.ownerMembershipId = randomUUID();
  person.position = 'admin';
  person.role = 'member';
  assert.equal((await access('GET','/api/auth/session')).position,'member');
  await assert.rejects(access('GET','/api/employees'), rejects('COMPANY_ACCESS_PENDING'));
  person.role = 'admin';
  person.position = 'supervisor';
  await assert.rejects(access('GET','/api/employees'), rejects('COMPANY_ACCESS_PENDING'));
  person.position = 'admin';
  assert.equal((await access('POST','/api/employees/'+randomUUID()+'/cancel')).position, 'admin');
  workspace.enterprise.verificationStatus = 'disputed';
  await assert.rejects(access('GET','/api/employees'), rejects('COMPANY_ACCESS_PENDING'));
  workspace.ownerActivation = null;
  await assert.rejects(access('GET','/api/leads'), rejects('COMPANY_ACCESS_PENDING'));
  workspace.employeePolicy = null;
  assert.equal((await access('GET','/api/leads')).identityOnly, undefined);
});

test('employee requests cannot choose an enterprise or login credential, and notifications are offline by default', async () => {
  const { EmployeesController, EmployeeNotification } = await import('../../apps/server/dist/tenant/employees.controller.js');
  const { IdempotencyService } = await import('../../apps/server/dist/shared/idempotency.service.js');
  const notification = new EmployeeNotification();
  assert.equal(notification.isAvailable(), false);
  const controller = new EmployeesController({}, notification, new IdempotencyService({}));
  const open = { requestId: randomUUID(), name: 'Staff', email };
  for (const patch of [{workspaceId}, {userId}, {password}, {position:'owner'}, {name:' '}, {requestId:'bad'}]) {
    assert.throws(() => controller.open({}, {...open,...patch}), rejects('VALIDATION_ERROR'));
  }
  for (const method of ['cancel','resend']) {
    assert.throws(() => controller[method]({}, randomUUID(), open), rejects('VALIDATION_ERROR'));
  }
});

test('employee seat count includes paused and pending identities but excludes only terminal employment states', async () => {
  const { EmployeesController, EmployeeNotification } = await import('../../apps/server/dist/tenant/employees.controller.js');
  const actor = randomUUID();
  const tenant = { workspaceId, userId, jti: randomUUID(), identityOnly:true, canManageEmployees:true };
  const statuses = ['active','paused','pending_activation','left','departed','removed','cancelled'];
  const opening = {id:'pending_activation',issuer:randomUUID(),request:randomUUID(),name:'New hire',email,position:'sales'};
  const fingerprint = JSON.stringify([workspaceId,opening.issuer,'create',opening.request,opening.name,email,'sales']);
  let grants = [{...opening,fingerprint}], notice = 'pending';
  const db = {
    withWorkspace: async (scope,fn) => { assert.equal(scope,workspaceId); return fn(db); },
    $executeRaw: async () => 1,
    $queryRaw: async query => {
      const sql = query.join('');
      if (sql.includes('app_employee_can_resume')) return [];
      if (sql.includes('app_pending_employee_is_unique')) {
        assert.match(sql,/gu.status='active' AND btrim\(gu.password_hash\)<>''/);
        return grants;
      }
      if (sql.includes('app_can_login_workspace')) return [{ allowed:true }];
      if (sql.includes('employee_operation')) return [{ membership_id: opening.id, notification:notice }];
      if (sql.includes('app_employee_authority')) {
        assert.match(sql,/AT TIME ZONE 'UTC'/);
        return [{owner_id:actor,seat_limit:5}];
      }
      return [{id:actor,role:'admin',workspaceStatus:'ACTIVE'}];
    },
    auditLog: { groupBy: async () => [] },
    membership: { findMany: async ({where}) => statuses.filter(s=>!where.status.notIn.includes(s))
      .map((status,i)=>({status,id:i?status:actor,position:'sales',role:'member',user:{email,status}})) },
  };
  const notification = new EmployeeNotification();
  const controller = new EmployeesController(db, notification, {requestHash: JSON.stringify});
  const {data} = await controller.list({tenant});
  assert.deepEqual(data.seats, {limit:5,used:2,reserved:1,available:2});
  assert.equal(data.employees.length,3);
  assert.ok(!JSON.stringify(data).includes(email));
  assert.deepEqual(data.employees.map(e=>e.canCancel),[false,false,true]);
  notification.isAvailable = () => true;
  const pending = (await controller.list({tenant})).data.employees.at(-1);
  assert.equal(pending.notification,'pending');
  assert.equal(pending.canResend,false);
  assert.equal(pending.canCancel,true);
  notice = 'sent';
  assert.equal((await controller.list({tenant})).data.employees.at(-1).canResend,true);
  for (grants of [[], [{...opening,fingerprint,name:'Changed'}]]) {
    const target = (await controller.list({tenant})).data.employees.at(-1);
    assert.equal(target.canResend,false);
    assert.equal(target.canCancel,true);
  }
  await assert.rejects(controller.list({tenant:{...tenant,canManageEmployees:false}}),rejects('COMPANY_ACCESS_PENDING'));
});

test('last sign-in is written as an explicit instant regardless of the database timezone', async () => {
  const { AuditService } = await import('../../apps/server/dist/shared/audit.service.js');
  let login;
  const audit = new AuditService({ auditLog: { create: async ({data}) => { login = data; } } });
  const start = Date.now();
  await audit.record({ realm:'tenant', workspaceId, actorId:userId, action:'auth.login' });
  assert.ok(login.at instanceof Date && login.at.getTime() >= start && login.at.getTime() <= Date.now());
});

test('employee activation always targets the original employment and keeps owner proofs separate', async () => {
  const calls = [];
  const db = { async $queryRaw(query, ...args) { calls.push({ sql:query.join(''), args }); return [{ok:false}]; } };
  const throttle = new ScopedLoginThrottle(db,randomUUID(),'app');
  throttle.consume = async () => {};
  const off = new EmployeeActivationService(db,throttle,new EmployeeActivationDelivery());
  assert.equal(off.policy().verificationAvailable,false);
  const ip = '192.0.2.18';
  for (const operation of ['requestCode','verify','complete']) {
    await assert.rejects(off[operation]({email},ip),rejects('VERIFICATION_UNAVAILABLE'));
  }
  const adapter = { isAvailable: () => true, send: assert.fail };
  const employee = new EmployeeActivationService(db,throttle,adapter);
  const owner = new OwnerActivationService(db,throttle,adapter);
  const code = '01234567', ticket = 'Q'.repeat(43);
  for (const field of [{workspaceId},{userId},{role:'admin'},{position:'admin'},{kind:'owner'},{membershipId:randomUUID()}]) {
    await assert.rejects(employee.requestCode({email,...field},ip),rejects('VALIDATION_ERROR'));
    await assert.rejects(employee.verify({email,code,...field},ip),rejects('VALIDATION_ERROR'));
    await assert.rejects(employee.complete({email,ticket,password:'Aa1'+password,...field},ip),rejects('VALIDATION_ERROR'));
  }
  assert.equal(calls.length,0);
  for (const service of [employee,owner]) {
    assert.deepEqual(await service.requestCode({email},ip),{code:'VERIFICATION_REQUESTED'});
    await assert.rejects(service.verify({email,code},ip),rejects('VERIFICATION_FAILED'));
    await assert.rejects(service.complete({email,ticket,password:'Aa1'+password},ip),rejects('VERIFICATION_FAILED'));
  }
  assert.ok(calls.slice(0,3).every(c=>c.sql.includes('app_employee_activation_step')));
  assert.ok(calls.slice(3).every(c=>c.sql.includes('app_owner_activation_step')));
  for (const i of [1,2]) assert.notEqual(calls[i].args[2],calls[i+3].args[2]);
  assert.ok(!JSON.stringify(calls).includes(password) && !JSON.stringify(calls).includes(ticket));
});

test('status commands require a version and reason and never set roles or account state', async () => {
  const { EmployeesController } = await import('../../apps/server/dist/tenant/employees.controller.js');
  const controller = new EmployeesController({});
  const command = { requestId:randomUUID(), reason:'Absence', statusVersion:'c'.repeat(64) };
  for (const method of ['pause','resume']) {
    for (const patch of [{role:'admin'}, {workspaceId}, {status:'active'}, {reason:' '}, {reason:'a'.repeat(201)},
      {reason:'line\nbreak'}, {statusVersion:undefined}, {statusVersion:'old'}, {requestId:undefined}]) {
      assert.throws(()=>controller[method]({},randomUUID(),{...command,...patch}),rejects('VALIDATION_ERROR'));
    }
  }
});

test('employee pause retains seats and a replay cannot revoke a later session', async () => {
  const { applyStatus, statusOptions } = await import('../../apps/server/dist/tenant/employee-status.js');
  const { IdempotencyService } = await import('../../apps/server/dist/shared/idempotency.service.js');
  const hashes=new IdempotencyService({});
  const actorId=randomUUID(), id=randomUUID(), subjectId=randomUUID();
  const access={actorId,ownerId:actorId,positions:['sales','supervisor','admin'],limit:null};
  const person={id,userId:subjectId,revision:'original',role:'member',position:'sales',status:'active'};
  const writes=[];
  let prior;
  const tx={
    $queryRaw:async ()=>[person],
    membership:{
      update:async ({where,data})=>{
        assert.deepEqual(where,{workspaceId_id:{workspaceId,id}});
        writes.push(data);
      },
      findFirst:async ()=>person,
    },
    session:{updateManyAndReturn:async ({where})=>{
      assert.deepEqual(where,{realm:'tenant',subjectType:'user',subjectId:{equals:subjectId,mode:'insensitive'},revokedAt:null,OR:[{workspaceId},{workspaceId:null}]});
      writes.push('revoke');
      return [{jti:randomUUID()}];
    }},
    employeeOperation:{findUnique:async ()=>prior,create:async ({data})=>{prior=data;writes.push(data.action);}},
    auditLog:{create:async ({data})=>{assert.equal(data.detail.revokedSessions,1);writes.push(data.action);}},
  };
  const {statusVersion}= (await statusOptions(tx,workspaceId,access,hashes,3)).get(id);
  const requestId=randomUUID();
  const cmd={id,action:'pause',statusVersion,requestId,reason:'Leave'};
  let charges=0;
  const run=patch=>applyStatus(tx,workspaceId,userId,access,{...cmd,...patch},hashes,3,async()=>{charges++;});
  await assert.rejects(run({id:actorId}),rejects('COMPANY_ACCESS_PENDING'));
  await assert.rejects(run({statusVersion:'stale'}),rejects('EMPLOYEE_CHANGED'));
  assert.equal(writes.length,0);
  assert.equal((await run({})).userId,subjectId);
  person.revision='restored';
  assert.equal(await run({}),null);
  await assert.rejects(run({reason:'Other'}),rejects('REQUEST_CONFLICT'));
  assert.equal(charges,1);
  assert.deepEqual(writes,[{status:'paused',pauseRequestId:requestId},'revoke','pause','enterprise.employee.paused']);
});

test('restoration requires a verified pause, valid account, consistent role and enough confirmed seats', async () => {
  const { statusOptions } = await import('../../apps/server/dist/tenant/employee-status.js');
  const { IdempotencyService } = await import('../../apps/server/dist/shared/idempotency.service.js');
  const hashes=new IdempotencyService({});
  const actorId=randomUUID(),id=randomUUID(),opening=randomUUID(),issuer=randomUUID();
  const access={actorId,ownerId:actorId,positions:['sales','supervisor','admin'],limit:3};
  const base={id,userId:randomUUID(),status:'paused',role:'member',position:'sales',resumable:true,
    accountOk:true,sole:true,opening,issuer,name:'S',email,fingerprint:hashes.requestHash([workspaceId,issuer,'create',opening,'S',email,'sales'])};
  const options=async (changes={},limit=3)=>(await statusOptions({$queryRaw:async()=>[{...base,...changes}]},
    workspaceId,{...access,limit},hashes,3)).get(id);
  assert.equal((await options()).canResume,true);
  for (const change of [{accountOk:false},{resumable:false},{name:'X'},{email:'other@example.invalid'},{position:'supervisor'}]) {
    assert.equal((await options(change)).canResume,false);
  }
  assert.equal(await options({role:'admin'}),undefined);
  for (const limit of [null,2]) assert.equal((await options({},limit)).canResume,false);
});

test('password updates recheck current employment and the originating session before writing', async () => {
  const currentJti=randomUUID();
  for (const reason of ['employment','session']) {
    const checks=[];
    const tx={
      user:{update:assert.fail},
      $executeRaw:async sql=>assert.match(sql.join(''),/workspace-membership/),
      $queryRaw:async (sql,...args)=>{
        const query=sql.join('');
        if (query.includes('public.users')) {
          checks.push('user');
          assert.match(query,/FOR UPDATE/);
          return [{id:userId}];
        }
        if (query.includes('app_can_login_workspace')) {
          checks.push('employment');
          return [{allowed:reason!=='employment'}];
        }
        checks.push('session');
        assert.ok(args.includes(currentJti) && args.includes(userId) && args.includes(workspaceId));
        assert.match(query,/revoked_at IS NULL/);
        return [];
      },
    };
    const db={user:{findUnique:async()=>({passwordHash})},withWorkspace:async(w,run)=>{
      assert.equal(w,workspaceId);
      return run(tx);
    }};
    const service=new AuthService(db,{},{},{});
    await assert.rejects(service.changePassword(userId,currentJti,
      {currentPassword:password,newPassword:'Ab1'+randomUUID()},workspaceId),rejects('EMPLOYMENT_REVIEW_REQUIRED'));
    assert.deepEqual(checks,reason==='employment'?['user','employment']:['user','employment','session']);
  }
});

test('only the new owner confirms a former owner position, and a paused appointment needs explicit restoration', async () => {
  const { applyStatus, statusOptions } = await import('../../apps/server/dist/tenant/employee-status.js');
  const { IdempotencyService } = await import('../../apps/server/dist/shared/idempotency.service.js');
  const hashes=new IdempotencyService({});
  const actorId=randomUUID(), id=randomUUID(), handover=randomUUID();
  const access={actorId,ownerId:actorId,positions:['sales','supervisor','admin'],limit:5};
  for(const status of ['active','paused']){
    const person={id,userId:randomUUID(),status,position:'admin',role:'member',handover,assigned:null,
      accountOk:true,sole:true,revision:'old',email,name:'Example'};
    let receipt, changes, charges=0;
    const tx={
      $queryRaw:async sql=>sql.join('').includes('app_can_login_workspace')?[{ok:true}]:[person],
      membership:{update:async ({data})=>{changes=data;}},
      employeeOperation:{findUnique:async()=>null,create:async ({data})=>{receipt=data;}},
      session:{updateManyAndReturn:async()=>[]}, auditLog:{create:async()=>{}},
    };
    const options=async (actor=access)=>(await statusOptions(tx,workspaceId,actor,hashes,5)).get(id);
    const entry=await options();
    assert.ok(entry.needsAssignment && entry.canAssign && !entry.canResume);
    assert.equal(entry.canPause,status==='active');
    const observer=await options({...access,actorId:randomUUID()});
    assert.ok(observer.needsAssignment && !observer.canAssign && !observer.canPause && !observer.canResume);
    assert.equal(observer.statusVersion,'');
    const disputed=await options({...access,verified:false});
    assert.equal(disputed.canAssign,false);
    assert.equal(disputed.canPause,status==='active');
    const cmd={action:'assign',id,requestId:randomUUID(),name:'Example',position:'sales',
      statusVersion:entry.statusVersion,reason:'Confirmed by new owner'};
    await applyStatus(tx,workspaceId,userId,access,cmd,hashes,5,async()=>{charges++;});
    assert.equal(charges,1);
    assert.equal(changes.status,status);
    assert.equal(changes.role,'member');
    assert.equal(changes.position,'sales');
    assert.equal(receipt.handoverRef,handover);
    assert.match(receipt.subjectBinding,/^[0-9a-f]{64}$/);
    assert.equal(receipt.notification,'none');
    if(status==='paused'){
      assert.equal(changes.pauseRequestId,cmd.requestId);
      Object.assign(person,{position:'sales',assigned:cmd.requestId,assignmentBinding:receipt.subjectBinding,
        pausedBinding:receipt.subjectBinding,pauseAction:'assign'});
      assert.equal((await options()).canResume,true);
      person.email='renamed@example.invalid';
      assert.equal((await options()).canResume,false);
    }
  }
});

test('project visibility requires an explicit position-compatible scope; missing departments never widen it', async () => {
  const { allowsProjectScope } = await import('../../apps/server/dist/tenant/employee-projects.controller.js');
  for (const position of ['owner','admin','supervisor','sales','member','unknown']) {
    const elevated = ['owner','admin'].includes(position);
    assert.equal(allowsProjectScope(position,'enterprise',null),elevated);
    assert.equal(allowsProjectScope(position,'department',null),false);
    assert.equal(allowsProjectScope(position,'department',randomUUID()),elevated || position==='supervisor');
    assert.equal(allowsProjectScope(position,'self',null),elevated || position==='supervisor' || position==='sales');
    assert.equal(allowsProjectScope(position,'unknown',randomUUID()),false);
  }
});

test('the employee project endpoint accepts only a summary query or a versioned progress change', async () => {
  const { EmployeeProjectsController } = await import('../../apps/server/dist/tenant/employee-projects.controller.js');
  const route = new EmployeeProjectsController({withWorkspace:async (_,fn)=>fn({})});
  const req = {tenant:{workspaceId,userId,identityOnly:false,onboardingCompleted:true}};
  const payload = {projectId:randomUUID(),version:1,commandId:randomUUID(),nextStep:'review'};
  for (const patch of [{title:'replace'},{ownerMembershipId:userId},{scope:'enterprise'},{version:0},
    {workspaceId},{nextStep:' '},{nextStep:'a\nb'},{nextStep:'a'.repeat(501)}]) {
    await assert.rejects(route.update(req,{...payload,...patch}),rejects('PURCHASE_INVALID'));
  }
  for (const query of [{workspaceId},{scope:'enterprise'},{limit:'0'},{limit:'51'},{cursor:'bad'}]) {
    await assert.rejects(route.list(req,query),rejects('PURCHASE_INVALID'));
  }
  await assert.rejects(route.list(req,{format:'csv'}),rejects('PURCHASE_PERMISSION_REQUIRED'));
  await assert.rejects(route.list(req,{}),rejects('PURCHASE_PERMISSION_REQUIRED'));
  await assert.rejects(route.update(req,payload),rejects('PURCHASE_PERMISSION_REQUIRED'));
});

test('a restored membership cannot reuse an earlier personal execution or stop grant', async () => {
  const { personalAuthorityCurrent } = await import('../../apps/server/dist/tenant/personal-authority.js');
  const { discoveryExecutionCurrent, canStopTaskRun } = await import('../../apps/server/dist/bff/discovery-execution-authority.js');
  const start=new Date('2026-01-01T00:00:00Z'), after=new Date('2026-01-03T00:00:00Z');
  const confirmationId=randomUUID(), planId=randomUUID(), runId=randomUUID();
  const tx={
    $queryRaw:async (sql,...values) => {
      if(sql.join('').includes('AS unresolved')) return [{trigger:'manual',requestedBy:userId,createdAt:start,unresolved:false}];
      if(sql.join('').includes('FROM public.task_run')) return [{actor:userId,allocated:start}];
      assert.match(sql.join(''),/FOR SHARE OF m,u,w/);
      return [{valid:values.find(v=>v instanceof Date)===after}];
    },
  };
  assert.equal(await personalAuthorityCurrent(tx,workspaceId,userId,new Date(NaN)),false);
  const source={workspaceId,requestedBy:userId,planId,createdAt:after};
  assert.equal(await discoveryExecutionCurrent(tx,{...source,confirmationId}),false);
  assert.equal(await discoveryExecutionCurrent(tx,source),true);
  assert.equal(await canStopTaskRun(tx,workspaceId,userId,runId,true),false);
  assert.equal(await canStopTaskRun(tx,workspaceId,randomUUID(),runId,false),false);
});


test('a pending receipt or candidate blocks cancellation until the manual task binding is settled', async () => {
  const {canStopTaskRun} = await import('../../apps/server/dist/bff/discovery-execution-authority.js');
  const id = randomUUID();
  let row = {requestedBy:null, unresolved:false};
  const tx = {$queryRaw:async (sql, ...values)=>{
    if(sql.join('').includes('FOR SHARE OF m,u,w')) return [{valid:true}];
    assert.match(sql.join(''),/dispatch_candidate_run_id/);
    assert.ok(values.includes('discovery.dispatch.accepted_response'));
    assert.ok(values.includes(id));
    return [row];
  }};
  const stop = (actor=userId,strict=false) => canStopTaskRun(tx,workspaceId,actor,id.toUpperCase(),strict);
  assert.equal(await stop(),true);
  assert.equal(await stop(userId,true),false);
  row.unresolved=true;
  assert.equal(await stop(),false);
  row = {requestedBy:userId, trigger:'manual', createdAt:new Date(), unresolved:true};
  assert.equal(await stop(),false);
  row.unresolved=false;
  assert.equal(await stop(),true);
  assert.equal(await stop(randomUUID()),false);
  row.trigger='schedule';
  assert.equal(await stop(),false);
});

test('a missing discovery acknowledgement holds the same plan regardless of age or dispatch mode', async () => {
  const {requireIdlePlan}=await import('../../apps/server/dist/bff/discovery-dispatch.service.js');
  const id=randomUUID(), taskId=randomUUID(), planId=randomUUID();
  let pending={id,taskId,requestedBy:userId,dispatchState:null,engineRunId:null};
  let standalone;
  const tx={idempotencyRecord:{findFirst:async ({where})=>{
    assert.deepEqual(where,{workspaceId,scope:'discovery.generic:'+planId,responseStatus:409});
    return standalone;
  }},taskRun:{findFirst:async ({where})=>{
    assert.equal(where.workspaceId,workspaceId);
    assert.equal(where.planId,planId);
    assert.ok(where.OR.some(row=>row.dispatchState===null && row.status?.notIn && !row.startedAt));
    assert.ok(where.OR.some(row=>row.dispatchState===null && row.status==='FAILED' && row.dispatchError===null));
    assert.ok(where.OR.some(row=>row.dispatchState?.in?.includes('VERIFYING')));
    return pending;
  }}};
  const run=actor=>requireIdlePlan(tx,workspaceId,planId,actor);
  for(const actor of [userId,randomUUID()]){
    await assert.rejects(run(actor),e=>{
      const {code,details}=e.getResponse().error;
      assert.equal(code,'DISCOVERY_DISPATCH_PENDING');
      assert.deepEqual(details,actor===userId?{taskId,taskRunId:id}:undefined);
      return true;
    });
  }
  pending=null;
  await run(userId);
  standalone={id};
  await assert.rejects(run(userId),rejects('DISCOVERY_DISPATCH_PENDING'));
});

test('a standalone dispatch must commit its claim and recheck the same session before execution', async () => {
  const {executeStandalone}=await import('../../apps/server/dist/bff/discovery-standalone.js');
  const tenant={workspaceId,userId,role:'admin',jti:randomUUID(),exp:Math.floor(Date.now()/1000)+3600};
  const plan=randomUUID(), attemptId=randomUUID(), runId=randomUUID();
  const receipts=new Map();
  let record, revoked=false, interrupt=true, posts=0, taskKey;
  const absent={count:async()=>0};
  const tx={
    $queryRaw:async sql=>{
      const query=sql.join('');
      if(query.includes('FOR SHARE OF m,u,w')) return [{valid:true}];
      if(query.includes('FROM public.session')) return revoked?[]:[{expiresAt:new Date(tenant.exp*1000)}];
      return [];
    },
    $executeRaw:async()=>0,
    taskRun:{findFirst:async({where})=>{
      if(!taskKey) return null;
      assert.equal(where.workspaceId,workspaceId);
      assert.equal(where.planId,plan);
      return where.OR.some(row=>row.id===taskKey || row.attemptKey===taskKey)?{id:taskKey}:null;
    }},
    workspacePurgeReceipt:absent,deletionMirror:absent,workspacePurgeApproval:absent,
    idempotencyRecord:{
      findFirst:async()=>record?.responseStatus===409?record:null,
      findUnique:async({where})=>receipts.get(where.workspaceId_scope_key.key)??null,
      create:async({data})=>{
        record={id:randomUUID(),...data};
        receipts.set(record.key,record);
        return record;
      },
      updateMany:async({data})=>{Object.assign(record,data);return {count:1};},
      deleteMany:async({where})=>{assert.equal(where.id,record.id);receipts.delete(record.key);record=null;return {count:1};},
    },
  };
  const db={withWorkspace:async(ws,action)=>{
    assert.equal(ws,workspaceId);
    const value=await action(tx);
    if(interrupt&&record) revoked=true;
    return value;
  }};
  const send=async()=>{
    assert.equal(record.responseStatus,409);
    posts++;
    return {status:202,body:{data:{runId,status:'QUICK'}}};
  };
  const call=(key=attemptId,post=send)=>executeStandalone(db,tenant,plan,{attemptId:key},post);
  await assert.rejects(call(),e=>e.getStatus()===403);
  assert.equal(posts,0);
  assert.equal(record,null);
  revoked=interrupt=false;
  assert.equal((await call()).status,202);
  assert.equal((await call()).body.data.runId,runId);
  assert.equal(posts,1);
  const {lockTaskPlan}=await import('../../apps/server/dist/bff/discovery-dispatch.service.js');
  await assert.rejects(lockTaskPlan(tx,workspaceId,plan,attemptId.toUpperCase()),rejects('TASK_ATTEMPT_REQUEST_CONFLICT'));
  taskKey=randomUUID();
  await assert.rejects(call(taskKey.toUpperCase()),rejects('TASK_ATTEMPT_REQUEST_CONFLICT'));
  taskKey=null;
  const other=randomUUID();
  await assert.rejects(call(other,async()=>{posts++;throw Error('no receipt');}),/no receipt/);
  assert.equal((await call()).body.data.runId,runId);
  await assert.rejects(call(other),rejects('DISCOVERY_DISPATCH_PENDING'));
  await assert.rejects(call(randomUUID()),rejects('DISCOVERY_DISPATCH_PENDING'));
  assert.equal(posts,2);
});

test('all supported nonterminal discovery phases fit the task run status constraint',async()=>{
  const {taskRunStatus}=await import('../../apps/server/dist/bff/discovery-dispatch-state.js');
  for(const phase of ['QUICK','DEEP','FINALIZING']) assert.equal(taskRunStatus(phase),'RUNNING');
  for(const phase of ['DONE','PARTIAL','CANCELLED','FAILED','QUEUED','RUNNING']) assert.equal(taskRunStatus(phase),phase);
});

test('legacy allocation requires the initiating session and keeps the time before its first plan lock', async()=>{
  const {DiscoveryDispatchService}=await import('../../apps/server/dist/bff/discovery-dispatch.service.js');
  const tenant={workspaceId,userId,role:'member',jti:randomUUID(),exp:Math.floor(Date.now()/1000)+3600};
  const started=new Date(Date.now()-5000);
  const row={workspaceId,id:randomUUID(),taskId:randomUUID(),createdAt:new Date(),task:{status:'active'}};
  let current=true,denials=0;
  const absent={count:async()=>0};
  const tx={
    $executeRaw:async()=>0,
    $queryRaw:async(sql,...args)=>{
      const query=sql.join('');
      if(query.includes('SELECT m.role'))return [{role:tenant.role}];
      if(query.includes('FOR SHARE OF m,u,w')){
        assert.ok(args.includes(started));
        return [{valid:true}];
      }
      if(query.includes('FROM public.session')){
        assert.ok(args.includes(tenant.jti)&&args.includes(tenant.exp));
        return current?[{expiresAt:new Date(tenant.exp*1000)}]:[];
      }
      return [];
    },
    workspacePurgeReceipt:absent,deletionMirror:absent,workspacePurgeApproval:absent,
    taskRun:{findFirst:async()=>row,update:async({data})=>assert.equal(data.dispatchError,'LEGACY_NOT_SENT')},
    auditLog:{create:async({data})=>{assert.equal(data.target,row.id);denials++;}},
  };
  const service=new DiscoveryDispatchService({withWorkspace:async(_,fn)=>fn(tx)},{},{});
  const authorize=()=>service.authorizeLegacySend(tenant,row,started);
  assert.deepEqual(await authorize(),{role:'member',sessionDeadline:tenant.exp*1000});
  current=false;
  await assert.rejects(authorize(),rejects('FORBIDDEN'));
  assert.equal(denials,1);
});

test('historical discovery replay recognizes both outbound formats without changing the binding',async()=>{
  const {assertLegacyReplay,legacyRequestHash}=await import('../../apps/server/dist/bff/discovery-dispatch.service.js');
  const {canonicalExecuteBody}=await import('../../apps/server/dist/bff/routes.js');
  const planId=randomUUID(),taskId=randomUUID(),attemptId=randomUUID(),resumeRunId=randomUUID();
  for(const writeAttemptId of [false,true]){
    for(const body of [{deliveryTarget:200},{deliveryTarget:500,resumeRunId},{manufacturerNetworkRevision:'manufacturer-network/v1'}]){
      const request={...body,attemptId};
      const canonical=canonicalExecuteBody(request,{manufacturerNetwork:true,writeAttemptId});
      const row={planId,taskId,requestedBy:userId,attemptKey:attemptId,dispatchState:null,
        executionRequestSha256:legacyRequestHash(planId,canonical)};
      const replay=(input=request,actor=userId,key=attemptId)=>assertLegacyReplay(row,taskId,planId,actor,key,input);
      replay();
      const mismatch=rejects('TASK_ATTEMPT_REQUEST_CONFLICT');
      assert.throws(()=>replay({...request,deliveryTarget:100}),mismatch);
      assert.throws(()=>replay({...request,resumeRunId:randomUUID()}),mismatch);
      assert.throws(()=>replay(request,randomUUID()),mismatch);
      assert.throws(()=>replay(request,userId,randomUUID()),mismatch);
      row.executionRequestSha256=null;
      assert.throws(()=>replay(),mismatch);
    }
  }
});

test('discovery observes the earlier of the request and persisted session deadlines',async()=>{
  const {personalSessionDeadline}=await import('../../apps/server/dist/tenant/personal-authority.js');
  const {checkDispatchDeadline,DispatchSessionExpired}=await import('../../apps/server/dist/bff/engine-http.js');
  const actor={workspaceId,userId,role:'member',jti:randomUUID(),exp:Math.floor(Date.now()/1000)+90};
  const startedAt=new Date();
  for(const offset of [-1000,10000,120000]){
    const expiresAt=new Date(startedAt.getTime()+offset);
    const tx={$queryRaw:async sql=>sql.join('').includes('FROM public.session')?[{expiresAt}]:[{valid:true}]};
    const until=await personalSessionDeadline(tx,actor,startedAt);
    assert.equal(until,offset<0?null:Math.min(actor.exp*1000,expiresAt.getTime()));
    if(until)checkDispatchDeadline(until);
  }
  assert.throws(()=>checkDispatchDeadline(Date.now()-1),DispatchSessionExpired);
});

test('discovery respects its send lease at signing and transport, including legacy requests',async t=>{
  const {EngineHttp,DispatchSessionExpired,checkDispatchDeadline}=await import('../../apps/server/dist/bff/engine-http.js');
  const {DispatchLeaseExpired}=await import('../../apps/server/dist/service/engine-token.signer.js');
  const start=Date.UTC(2026,11,24), end=start+45000;
  let now=start, signs=0, posts=0;
  t.mock.method(Date,'now',()=>now);
  assert.throws(()=>checkDispatchDeadline(end,new Date(start+999)),DispatchLeaseExpired);
  assert.throws(()=>checkDispatchDeadline(start,new Date(end)),DispatchSessionExpired);
  const actor={workspaceId,userId,role:'member'},planId=randomUUID();
  const frozen={workspaceId,requestedBy:userId,planId,planIcpId:randomUUID(),body:{
    attemptId:randomUUID(),confirmationId:randomUUID(),taskRef:{taskId:randomUUID(),taskRunId:randomUUID()},
  }};
  let afterSign=start;
  const mint=async()=>{signs++;now=afterSign;return 'test';};
  const engine=new EngineHttp({ENGINE_ORIGIN:'https://engine.invalid'},{mint,mintDiscoveryExecution:mint});
  t.mock.method(globalThis,'fetch',async()=>{
    posts++;
    assert.ok(now<end);
    now=end+100;
    return Response.json({data:{runId:randomUUID(),status:'DONE'}},{status:202});
  });
  for(const managed of [false,true]){
    const invoke=()=>managed
      ? engine.executeManagedDiscovery(actor,frozen,new Date(end),end+60000)
      : engine.call(actor,'POST','/query-plans/'+planId+'/execute',{
        leaseUntil:new Date(end),sessionDeadline:end+60000,body:{taskRef:frozen.body.taskRef},
      });
    now=end;
    signs=posts=0;
    await assert.rejects(invoke(),DispatchLeaseExpired);
    assert.equal(signs,0);
    now=start;afterSign=end;
    await assert.rejects(invoke(),DispatchLeaseExpired);
    assert.equal(signs,1);
    assert.equal(posts,0);
    now=afterSign=start;
    assert.equal((await invoke()).status,202);
    assert.equal(posts,1);
  }
});

test('an expired sender can document a worker hold once without replacing newer evidence',async()=>{
  const {DiscoveryDispatchService}=await import('../../apps/server/dist/bff/discovery-dispatch.service.js');
  const {SEND_LEASE_EXPIRED}=await import('../../apps/server/dist/bff/discovery-dispatch-state.js');
  const original={workspaceId,requestedBy:userId,id:randomUUID(),taskId:randomUUID(),planId:randomUUID(),
    dispatchVersion:2,dispatchState:'DISPATCHING',attemptKey:randomUUID(),resumeKey:null};
  const row={...original,dispatchVersion:3,dispatchState:'REVIEW',dispatchError:SEND_LEASE_EXPIRED};
  const audits=[];
  const tx={$queryRaw:async()=>[],$executeRaw:async()=>0,taskRun:{findFirst:async()=>row},
    auditLog:{findFirst:async({where})=>audits.find(x=>x.detail.dispatchVersion===where.detail.equals),
      create:async({data})=>audits.push(data)}};
  const service=new DiscoveryDispatchService({withWorkspace:async(_,fn)=>fn(tx)},{},{});
  const refuse=()=>assert.rejects(service.rejectExpiredSend(original,SEND_LEASE_EXPIRED),rejects(SEND_LEASE_EXPIRED));
  await refuse();await refuse();
  assert.equal(audits.length,1);
  assert.equal(audits[0].detail.dispatchVersion,2);
  assert.equal(audits[0].detail.reason,SEND_LEASE_EXPIRED);
  audits.length=0;
  row.dispatchState='CONFIRMED';row.engineRunId=randomUUID();
  await refuse();
  assert.equal(audits.length,0);
});

test('session denial takes precedence over lease expiry throughout discovery signing',async t=>{
  const {EngineHttp,DispatchSessionExpired}=await import('../../apps/server/dist/bff/engine-http.js');
  const {DispatchLeaseExpired}=await import('../../apps/server/dist/service/engine-token.signer.js');
  const start=Date.UTC(2026,11,24), lease=start+45000, session=start+12000;
  let now=start, resumeAt, signerRefuses=false, posts=0;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async()=>{
    posts++;
    return Response.json({data:{runId:randomUUID(),status:'DONE'}},{status:202});
  });
  const actor={workspaceId,userId,role:'member'},planId=randomUUID();
  const frozen={workspaceId,requestedBy:userId,planId,planIcpId:randomUUID(),body:{
    attemptId:randomUUID(),confirmationId:randomUUID(),taskRef:{taskId:randomUUID(),taskRunId:randomUUID()},
  }};
  const mint=async()=>{
    now=resumeAt;
    if(signerRefuses)throw new DispatchLeaseExpired();
    return 'test';
  };
  const engine=new EngineHttp({ENGINE_ORIGIN:'https://engine.invalid'},{mint,mintDiscoveryExecution:mint});
  const run=(managed,deadline)=>managed
    ? engine.executeManagedDiscovery(actor,frozen,new Date(lease),deadline)
    : engine.call(actor,'POST','/query-plans/'+planId+'/execute',{
      leaseUntil:new Date(lease),sessionDeadline:deadline,body:{taskRef:frozen.body.taskRef},
    });
  for(const managed of [false,true]){
    for(resumeAt of [lease-1,lease,lease+1]){
      now=start;
      await assert.rejects(run(managed,session),DispatchSessionExpired);
      now=start;
      if(resumeAt>=lease)await assert.rejects(run(managed,lease+60000),DispatchLeaseExpired);
      else assert.equal((await run(managed,lease+60000)).status,202);
    }
  }
  signerRefuses=true;
  now=start;resumeAt=lease;
  await assert.rejects(run(true,session),DispatchSessionExpired);
  now=start;
  await assert.rejects(run(true,lease+60000),DispatchLeaseExpired);
  assert.equal(posts,2); // Only the two live sessions one millisecond before expiry.
});
