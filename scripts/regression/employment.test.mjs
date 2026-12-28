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

test('a restored membership cannot reuse an earlier personal execution, approval or stop grant', async () => {
  const { personalAuthorityCurrent } = await import('../../apps/server/dist/tenant/personal-authority.js');
  const { discoveryExecutionCurrent, canStopTaskRun } = await import('../../apps/server/dist/bff/discovery-execution-authority.js');
  const { mailAuthorityCurrent } = await import('../../apps/server/dist/outreach/outreach-mail-authority.js');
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
  const approve=at=>({purpose:'ORDINARY',decidedBy:userId,decidedAt:at,retryOfSendId:null});
  const draft=at=>({approvedBy:userId,approvedAt:at});
  assert.equal(await mailAuthorityCurrent(tx,workspaceId,approve(start),draft(start)),false);
  assert.equal(await mailAuthorityCurrent(tx,workspaceId,approve(after),draft(start)),false);
  assert.equal(await mailAuthorityCurrent(tx,workspaceId,approve(after),draft(after)),true);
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

test('only an active mail executor may act on an otherwise valid approval', async()=>{
  const {mailExecutorCurrent}=await import('../../apps/server/dist/outreach/outreach-mail-authority.js');
  const admin={workspaceId,userId,role:'admin',jti:randomUUID(),exp:Math.floor(Date.now()/1000)+3600};
  const invocation={startedAt:new Date()};
  let valid=true,live=true;
  const tx={$queryRaw:async(sql,...args)=>{
    if(sql.join('').includes('FROM public.session')){
      assert.ok(args.includes(admin.jti)&&args.includes(admin.userId)&&args.includes(workspaceId));
      return live?[{expiresAt:new Date(admin.exp*1000)}]:[];
    }
    assert.ok(args.includes(invocation.startedAt));
    return [{valid}];
  }};
  assert.equal(await mailExecutorCurrent(tx,admin,invocation),true);
  live=false;
  assert.equal(await mailExecutorCurrent(tx,admin,invocation),false);
  live=true;valid=false;
  assert.equal(await mailExecutorCurrent(tx,admin,invocation),false);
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
      ? engine.executeManagedDiscovery(actor,frozen,new Date(end),end+60000,
        async()=>({sessionDeadline:end+60000,reference:randomUUID()}))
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
    ? engine.executeManagedDiscovery(actor,frozen,new Date(lease),deadline,
      async()=>({sessionDeadline:deadline,reference:randomUUID()}))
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

test('manual reply workers keep their original service identity while waiting for the batch lock',async()=>{
  const {OutreachSendService}=await import('../../apps/server/dist/outreach/outreach-send.service.js');
  const {senderRevision}=await import('../../apps/server/dist/outreach/outreach-mail-authority.js');
  const service=Object.create(OutreachSendService.prototype);
  const actor={kind:'service',jobCode:'outreach_send',workspaceId,principalId:randomUUID(),attemptId:randomUUID()};
  const claim={id:randomUUID(),workspaceId,batchId:randomUUID(),purpose:'MANUAL_REPLY',
    draftId:randomUUID(),claimToken:randomUUID(),attempts:1};
  const lock={mode:'memory'},approvalId=randomUUID(),authorityVersion=randomUUID();
  let revision='71',released=0,checks=0,enabled=true,unavailable=false,ownsClaim=true;
  const tx={
    $queryRaw:async(sql,...params)=>{
      if(sql.join(' ').includes('FROM public.outreach_send_job'))return [{
        id:claim.id,approvalId,senderApprovalId:approvalId,senderPrincipalId:null,senderAuthorityVersion:null,
      }];
      assert.ok(params.includes(workspaceId)&&params.includes(actor.principalId));
      if(unavailable)throw new Error('temporary service read failure');
      return enabled?[{id:actor.principalId,revision,authorityVersion}]:[];
    },
    outreachSendJob:{updateMany:async({data})=>{
      assert.equal(data.senderAuthorityVersion,authorityVersion);
      return {count:1};
    }},
    $executeRaw:async()=>Number(ownsClaim),
    followupWorkspaceClass:{findUnique:async()=>({dataClass:'live',version:1})},
  };
  service.prisma={withWorkspace:async(ws,fn)=>{assert.equal(ws,workspaceId);return fn(tx);}};
  service.acquireBatchSendLock=async()=>{revision='73';return lock;};
  service.releaseBatchSendLock=async()=>{released++;};
  service.doSendManualReplyBatch=async(tenant,sender,batchId,job,held,original)=>{
    assert.equal(sender,actor);
    assert.equal(held,lock);
    assert.equal(original,'71');
    assert.equal(await senderRevision(tx,actor),'73');
    const state={attempt:{envelope:{messageId:'<fixture@example.invalid>'}}};
    const prepare=()=>service.prepareManualReplyDispatch(tenant,sender,{id:batchId}, {},{},state,{contactRef:randomUUID()}, {},{}, {},
      {...job},held,original,undefined,1,{}, {});
    const decision=await prepare();
    assert.deepEqual(decision,{status:'BLOCKED',code:'MANUAL_REPLY_BLOCKED'});
    enabled=false;
    assert.deepEqual(await prepare(),decision);
    ownsClaim=false;
    assert.deepEqual(await prepare(),{status:'DEFERRED',code:'OUTREACH_JOB_NOT_AVAILABLE'});
    unavailable=true;
    await assert.rejects(prepare(),/temporary service read failure/);
    checks++;
    return {status:'FAILED',error:decision.code};
  };
  const outcome=await service.sendManualReplyBatch(actor,claim.batchId,claim);
  assert.equal(outcome.error,'MANUAL_REPLY_BLOCKED');
  assert.equal(checks,1);
  assert.equal(released,1);
});

test('sender identity and revision come from the same successful authorization read',async()=>{
  const {senderRevision,mailExecutorCurrent}=await import('../../apps/server/dist/outreach/outreach-mail-authority.js');
  const actor={kind:'service',jobCode:'outreach_send',workspaceId,principalId:randomUUID(),attemptId:randomUUID()};
  const tenant={workspaceId,userId:actor.principalId,role:'member',senderActor:actor};
  for(const restored of [false,true]){
    let reads=0;
    const tx={$queryRaw:async(sql,...values)=>{
      reads++;
      const text=sql.join(' ');
      assert.ok(values.includes(workspaceId)&&values.includes(actor.principalId));
      // Simulate a commit immediately after the authorized snapshot.
      if(reads>1&&!restored)return [];
      const row={id:actor.principalId};
      if(text.includes('xmin'))row.revision=reads===1?'71':'73';
      return [row];
    }};
    const serviceRevision=await senderRevision(tx,actor);
    assert.equal(serviceRevision,'71');
    assert.equal(reads,1);
    const verify=()=>mailExecutorCurrent(tx,tenant,{serviceRevision,startedAt:new Date()});
    if(restored)assert.equal(await verify(),false);
    else await assert.rejects(verify(),rejects('FOLLOWUP_SERVICE_PRINCIPAL_REQUIRED'));
    assert.equal(reads,2);
  }
});

test('a denied reservation survives a failed batch event, sibling or manual cancellation',async t=>{
  const {OutreachSendService}=await import('../../apps/server/dist/outreach/outreach-send.service.js');
  const {OutreachSenderWorker}=await import('../../apps/server/dist/outreach/outreach-sender.worker.js');
  const actor={kind:'service',jobCode:'outreach_send',workspaceId,principalId:randomUUID(),attemptId:randomUUID()};
  const tenant={workspaceId,userId:actor.principalId,role:'member',senderActor:actor};
  for(const scenario of ['event','stale sibling','unprocessed sibling','manual cancellation','ordinary rollback','manual rollback','read error']){
    await t.test(scenario,async()=>{
      const manual=scenario.startsWith('manual'),batchId=randomUUID(),lock={mode:'memory'};
      const purpose=manual?'MANUAL_REPLY':'ORDINARY';
      const reason=manual?'MANUAL_REPLY_BLOCKED':'OUTREACH_REAPPROVAL_REQUIRED';
      const claims=Array.from({length:scenario.endsWith('sibling')?2:1},()=>({
        id:randomUUID(),workspaceId,batchId,draftId:randomUUID(),attempts:1,claimToken:randomUUID(),purpose,
      }));
      const stopped=new Set();
      let interrupted=false,retries=0;
      const tx={
        workspace:{findUnique:async()=>({status:'ACTIVE',followupClass:{version:1}})},
        followupWorkspaceClass:{findUnique:async()=>({dataClass:'live',version:1})},
        $queryRaw:async sql=>{
          if(!sql.join(' ').includes('FROM public.followup_service_principal'))return [];
          if(scenario==='read error')throw Error('unavailable');
          return scenario==='stale sibling'?[]:[{id:actor.principalId,revision:'73'}];
        },
        $executeRaw:async(sql,code,scope)=>{
          if(!sql[0]?.includes('UPDATE public.outreach_send_job'))return 0;
          assert.match(sql[0],/state = 'FAILED'/);
          assert.equal(code,reason);
          const job=claims.find(j=>scope.values.includes(j.id));
          assert.ok(job&&[workspaceId,batchId,job.draftId,job.claimToken,purpose].every(v=>scope.values.includes(v)));
          assert.match(scope.sql,/NOT EXISTS.*outreach_send s/s);
          if(!interrupted&&scenario.endsWith('rollback')){
            interrupted=true;
            throw Error('refusal write rolled back');
          }
          if(stopped.has(job.id))return 0;
          stopped.add(job.id);
          return 1;
        },
        outreachSend:{findFirst:async()=>null},
        outreachSendJob:{findFirst:async({where})=>{
          assert.equal(where.state,'FAILED');
          assert.equal(where.lastError,reason);
          assert.equal(where.attempts,1);
          return stopped.has(where.id)?{id:where.id}:null;
        },updateMany:async({where,data})=>{
          assert.equal(where.state,'FAILED');
          assert.equal(where.lastError,reason);
          assert.equal(data.state,'CANCELLED');
          assert.ok(stopped.has(where.id));
          interrupted=true;
          throw Error('cancel failed');
        }},
      };
      const db={withWorkspace:async(ws,fn)=>{assert.equal(ws,workspaceId);return fn(tx);}};
      const service=Object.create(OutreachSendService.prototype);
      service.prisma=db;
      service.resolveFooters=async()=>({});
      const execution={serviceRevision:'71',startedAt:new Date()};
      const dispatch=async()=>{
        const claim=claims[0],draft={id:claim.draftId,batchId,contactRef:randomUUID()};
        if(manual){
          const state={attempt:{envelope:{messageId:'<test@example.invalid>'}}};
          const decision=await service.prepareManualReplyDispatch(tenant,actor,{id:batchId},draft,{},state,
            {contactRef:draft.contactRef},{},{},{},claim,lock,'71',undefined,1,{},{});
          assert.deepEqual(decision,{status:'BLOCKED',code:reason});
          await service.settleManualReplyPreReserve(workspaceId,{id:batchId},draft,claim,decision.code);
        }else{
          const decision=await service.prepareDispatch(tenant,{batchId},{draft,claim},lock,'','',1,null,{},false,
            {execution});
          assert.deepEqual(decision,{status:'FAILED',code:reason});
          assert.ok(stopped.has(claim.id));
          if(scenario==='stale sibling'){
            await service.stopStaleEvidence(tenant,{draft:{...draft,id:claims[1].draftId},claim:claims[1]},lock,execution);
            assert.ok(stopped.has(claims[1].id));
          }
          interrupted=true;
          throw Error('BATCH_SEND_PARTIAL failed');
        }
      };
      const worker=new OutreachSenderWorker(db,{
        reschedule:async(ws,[job])=>{assert.ok(!job.denied);retries++;return 1;},
      },{sendBatch:dispatch,sendManualReplyBatch:dispatch},
      {withLock:async(id,fn)=>({acquired:true,result:await fn()})},
      {OUTREACH_SEND_JOB_RETRY_BACKOFF_SECONDS:'1',OUTREACH_SEND_JOB_MAX_ATTEMPTS:3},
      {resolve:async()=>actor});
      const summary={claimed:claims.length,failed:0,retried:0};
      await worker.processBatch(batchId,claims,new Date(),summary);
      const transient=scenario==='read error';
      assert.equal(interrupted,!transient);
      const expectedRetries=transient||scenario==='unprocessed sibling'?1:0;
      assert.equal(stopped.size,claims.length-expectedRetries);
      assert.equal(summary.failed,stopped.size);
      assert.equal(summary.retried,expectedRetries);
      assert.equal(retries,summary.retried);
    });
  }
});

test('reclaimed mail keeps the first authorized sender across rollback, recovery and a new process',async t=>{
  const {OutreachSendService}=await import('../../apps/server/dist/outreach/outreach-send.service.js');
  const {OutreachSenderWorker}=await import('../../apps/server/dist/outreach/outreach-sender.worker.js');
  const {inheritedSenderCurrent}=await import('../../apps/server/dist/outreach/outreach-send-jobs.service.js');
  for(const purpose of ['ORDINARY','MANUAL_REPLY'])await t.test(purpose,async()=>{
    const actor={kind:'service',jobCode:'outreach_send',workspaceId,principalId:randomUUID(),attemptId:randomUUID()};
    const approvalId=randomUUID(),batchId=randomUUID(),draftId=randomUUID(),id=randomUUID();
    const row={id,approvalId,senderApprovalId:approvalId,senderPrincipalId:null,senderAuthorityVersion:null};
    const claim=attempts=>({id,workspaceId,batchId,draftId,purpose,claimToken:randomUUID(),attempts});
    const initial=claim(1),original=randomUUID();
    let active=initial,authorityVersion=original,bindings=0,stops=0;
    const tx={
      $queryRaw:async(sql,...params)=>{
        const text=sql.join(' ');
        if(text.includes('FROM public.outreach_send_job')){
          assert.match(text,/FOR UPDATE OF j/);
          assert.ok(params[0].values.includes(active.claimToken));
          return [{...row}];
        }
        assert.match(text,/FROM public.followup_service_principal/);
        if(!text.includes('xmin'))return params.includes(authorityVersion)?[{id:actor.principalId}]:[];
        // Deliberately reuse xmin. The cross-invocation decision must use the durable version.
        return [{id:actor.principalId,revision:'71',authorityVersion}];
      },
      outreachSendJob:{
        updateMany:async({where,data})=>{
          assert.equal(where.workspaceId,workspaceId);
          assert.deepEqual(where.id.in,[id]);
          assert.equal(where.state,'CLAIMED');
          assert.equal(row.senderPrincipalId,null);
          Object.assign(row,data);bindings++;
          return {count:1};
        },
        findFirst:async({where})=>{
          assert.equal(where.approvalId,approvalId);
          assert.equal(where.attempts,1);
          assert.equal(where.state,'FAILED');
          return null;
        },
      },
      $executeRaw:async(sql,reason,scope)=>{
        assert.match(sql[0],/state = 'FAILED'/);
        assert.ok(scope.values.includes(row.approvalId));
        if(!scope.values.includes(active.claimToken))return 0;
        stops++;
        return 1;
      },
    };
    const db={withWorkspace:async(ws,fn,options)=>{
      assert.equal(ws,workspaceId);
      if(options)assert.equal(options.requireTopLevel,true);
      return fn(tx);
    }};
    const invoke=()=>{
      const service=Object.assign(Object.create(OutreachSendService.prototype),{prisma:db});
      const signal=AbortSignal.abort(Error('stopped after binding'));
      return purpose==='ORDINARY'?service.sendBatch(actor,batchId,[active],signal)
        :service.sendManualReplyBatch(actor,batchId,active,undefined,signal);
    };
    await assert.rejects(invoke(),/stopped after binding/);
    assert.equal(bindings,1);
    assert.equal(row.senderAuthorityVersion,original);
    active=claim(2);
    await assert.rejects(invoke(),/stopped after binding/);
    assert.equal(bindings,1);
    assert.equal(await inheritedSenderCurrent(tx,workspaceId,approvalId,row),true);
    authorityVersion=randomUUID();
    initial.denied=purpose==='ORDINARY'?'OUTREACH_REAPPROVAL_REQUIRED':'MANUAL_REPLY_BLOCKED';
    const worker=Object.assign(Object.create(OutreachSenderWorker.prototype),{prisma:db});
    const stats={failed:0};
    await worker.finishDenial(initial,stats);
    assert.equal(stats.failed,0);
    assert.equal(await inheritedSenderCurrent(tx,workspaceId,approvalId,row),false);
    const result=await invoke();
    assert.equal(purpose==='ORDINARY'?result.results[0].error:result.error,initial.denied);
    assert.equal(stops,1);
    assert.equal(row.senderAuthorityVersion,original);
    assert.equal(bindings,1);
    // A pre-upgrade job with no enrollment cannot inherit the current identity.
    Object.assign(row,{senderApprovalId:null,senderAuthorityVersion:null,senderPrincipalId:null});
    active=claim(3);
    await invoke();
    assert.equal(stops,2);
    assert.equal(bindings,1);
    // A distinct approval enrolls a new execution on the same job id.
    row.approvalId=row.senderApprovalId=randomUUID();
    active=claim(1);
    await assert.rejects(invoke(),/stopped after binding/);
    assert.equal(bindings,2);
    assert.equal(row.senderAuthorityVersion,authorityVersion);
  });
});

test('manual takeover requires the enrolled approval even when a pending job has no sender yet',async()=>{
  const {OutreachSendService}=await import('../../apps/server/dist/outreach/outreach-send.service.js');
  const batchId=randomUUID(),authorizationId=randomUUID(),approvalId=randomUUID();
  const approval={id:approvalId,contentHash:'frozen',expiresAt:new Date(Date.now()+60000)};
  const draft={id:randomUUID(),batchId,status:'APPROVED',contactRef:randomUUID(),recipientEmail:email,subject:'Test'};
  const pending={id:randomUUID(),state:'PENDING',approvalId,senderApprovalId:approvalId,
    senderPrincipalId:null,senderAuthorityVersion:null};
  const nextCheck=Error('reached consent check');
  let job;
  const tx={
    $queryRaw:async()=>[], $executeRaw:async()=>0,
    workspace:{findUnique:async()=>({status:'ACTIVE',followupClass:{version:1}})},
    outreachBatch:{findFirst:async()=>({status:'QUEUED',contentHash:'frozen',authorizationId,approvals:[approval]})},
    outreachDraft:{findFirst:async()=>draft},
    outreachSend:{findFirst:async()=>null},
    outreachSendJob:{findFirst:async()=>job},
    outreachConsent:{findFirst:async()=>{throw nextCheck;}},
  };
  const service=Object.assign(Object.create(OutreachSendService.prototype),{
    resolveFooters:async()=>({}),decryptDraftEmail:()=>email,prisma:{withWorkspace:async(ws,fn)=>fn(tx)},
  });
  const attempt=async current=>{
    job=current;
    return service.prepareDispatch({workspaceId,userId,role:'admin'},{batchId,authorizationId},{draft,approval},
      {mode:'memory'},'','',1,null,{},false,{execution:{startedAt:new Date()}});
  };
  for(const current of [null,pending])await assert.rejects(attempt(current),error=>error===nextCheck);
  for(const change of [{senderApprovalId:null},{senderApprovalId:randomUUID()},{approvalId:null},
    {senderPrincipalId:randomUUID(),senderAuthorityVersion:randomUUID()}]){
    assert.deepEqual(await attempt({...pending,...change}),{status:'FAILED',code:'OUTREACH_REAPPROVAL_REQUIRED'});
  }
  await assert.rejects(attempt({...pending,approvalId:randomUUID()}),rejects('OUTREACH_APPROVAL_CHANGED'));
});

test('ordinary mail rechecks the actual mailbox and original batch selection', async () => {
  const { OutreachSendService } = await import('../../apps/server/dist/outreach/outreach-send.service.js');
  const batchId = randomUUID(), mailboxId = randomUUID(), otherMailboxId = randomUUID();
  const address = 'sender@example.invalid';
  const service = Object.create(OutreachSendService.prototype);
  const active = { preferredMailboxId: mailboxId, address: ' Sender@Example.Invalid ', state: 'ACTIVE' };
  const cases = [
    { name: 'unchanged explicit mailbox', row: active, expected: true },
    { name: 'paused mailbox', row: { ...active, state: 'PAUSED' } },
    { name: 'retired mailbox', row: { ...active, state: 'RETIRED' } },
    { name: 'mailbox absent in the original workspace' },
    { name: 'mailbox address changed', row: { ...active, address: 'other@example.invalid' } },
    { name: 'batch selected a different mailbox', row: { ...active, preferredMailboxId: otherMailboxId } },
    { name: 'batch cleared the original selection', row: { ...active, preferredMailboxId: null } },
    { name: 'explicit selection differs from the actual mailbox', actualId: otherMailboxId, row: active },
    { name: 'unchanged default mailbox', preferredId: null, row: { ...active, preferredMailboxId: null }, expected: true },
    { name: 'paused default mailbox', preferredId: null, row: { ...active, preferredMailboxId: null, state: 'PAUSED' } },
    { name: 'batch switched from default to explicit selection', preferredId: null, row: active },
    { name: 'live attempt lacks an actual mailbox', preferredId: null, actualId: null },
  ];

  for (const { name, preferredId = mailboxId, actualId = mailboxId, row, expected = false } of cases) {
    const tx = {
      async $queryRaw(_query, workspace, batch, mailbox) {
        assert.deepEqual([workspace, batch, mailbox], [workspaceId, batchId, actualId], name);
        return row ? [row] : [];
      },
    };
    const allowed = await service.ordinaryMailboxCurrent(tx, workspaceId, batchId, preferredId, actualId, address);
    assert.equal(allowed, expected, name);
  }
});

test('mailbox deletion preserves open batches, unresolved delivery and manual reply records', async t => {
  const { createEmployeeFixture } = await import('./employee-postgres-fixture.mjs');
  const { OutreachMailboxService } = api('./dist/outreach/outreach-mailbox.service.js');
  const { OutreachMailboxController } = api('./dist/outreach/outreach-mailbox.controller.js');
  const { AuditService } = api('./dist/shared/audit.service.js');
  const fixture = createEmployeeFixture({ autoCleanup: false });
  t.after(fixture.close);
  const { app } = await fixture.prepareDatabase();
  const company = await fixture.company();
  const other = await fixture.company();
  const controller = new OutreachMailboxController(new OutreachMailboxService(app, new AuditService(app), {}));
  const tenant = ({ ws, chen }) => ({ workspaceId: ws, userId: chen.userId, role: 'admin' });
  const remove = (space, id) => controller.remove({ tenant: tenant(space) }, id);
  const withCompany = work => app.withWorkspace(company.ws, work);
  const domain = space => app.withWorkspace(space.ws, tx => tx.outreachDomain.create({
    data: { workspaceId: space.ws, domain: 'example.invalid' },
  }));
  const [ownDomain, otherDomain] = await Promise.all([domain(company), domain(other)]);
  const recipient = 'recipient@example.invalid';
  const inUse = error => {
    assert.equal(error.getStatus(), 409);
    assert.equal(error.getResponse().error.code, 'OUTREACH_MAILBOX_IN_USE');
    assert.match(error.getResponse().error.message, /邮箱未删除，如需停发请先暂停/u);
    return true;
  };
  const deleteAudits = (space, mailboxId) => fixture.scoped(space.ws, () => fixture.query(
    "SELECT target FROM audit_log WHERE workspace_id=$1 AND target=$2 AND action='outreach.mailbox.deleted'",
    [space.ws, mailboxId],
  ));
  const createMailbox = (tx, domain, address, state = 'ACTIVE') => tx.outreachMailbox.create({
    data: { workspaceId: domain.workspaceId, domainId: domain.id, address, displayName: 'Fixture', state },
  });
  const cases = [
    { name: 'draft', batchStatus: 'DRAFT', blocked: true },
    { name: 'pending approval', batchStatus: 'PENDING_APPROVAL', blocked: true },
    { name: 'approved', batchStatus: 'APPROVED', blocked: true },
    { name: 'queued', batchStatus: 'QUEUED', blocked: true },
    { name: 'queued with paused mailbox', batchStatus: 'QUEUED', state: 'PAUSED', blocked: true },
    { name: 'settled batch', batchStatus: 'COMPLETED', send: 'ACCEPTED' },
    { name: 'settled batch with known non-send', batchStatus: 'COMPLETED', send: 'NOT_SENT' },
    { name: 'settled batch with skipped send', batchStatus: 'COMPLETED', send: null, sendStatus: 'SKIPPED' },
    { name: 'legacy unresolved batch', batchStatus: 'CANCELLED', legacy: true, blocked: true },
    { name: 'unconfirmed send from a mailbox without a batch binding', batchStatus: 'CANCELLED', unbound: true,
      send: 'UNCONFIRMED', blocked: true },
    { name: 'legacy failed send without a delivery verdict', batchStatus: 'CANCELLED', unbound: true,
      send: null, blocked: true },
    { name: 'unconfirmed send linked through the original batch', batchStatus: 'CANCELLED',
      send: 'UNCONFIRMED', otherAddress: true, blocked: true },
    { name: 'unconfirmed send linked through the original message', batchStatus: 'CANCELLED', unbound: true,
      send: 'UNCONFIRMED', linked: true, blocked: true },
    { name: 'settled manual reply and its receipt', batchStatus: 'COMPLETED', send: 'ACCEPTED',
      manual: true, blocked: true },
    { name: 'unreferenced mailbox' },
  ];

  const seed = (address, entry) => withCompany(async tx => {
    const { ws: workspaceId } = company;
    const mailbox = await createMailbox(tx, ownDomain, address, entry.state);
    if (!entry.batchStatus) return { mailbox };
    const batch = await tx.outreachBatch.create({ data: {
      workspaceId, mailboxId: entry.unbound ? null : mailbox.id, name: 'Fixture batch',
      status: entry.batchStatus, createdBy: company.chen.userId, legacyHandoffUnconfirmed: entry.legacy ?? false,
    } });
    if (!Object.hasOwn(entry, 'send')) return { mailbox, batch };
    const contactRef = randomUUID();
    const draft = await tx.outreachDraft.create({ data: {
      workspaceId, batchId: batch.id, contactRef, recipientEmail: recipient,
      subject: 'Fixture subject', body: 'Fixture body', status: entry.send === 'ACCEPTED' ? 'SENT' : 'FAILED',
    } });
    const send = await tx.outreachSend.create({ data: {
      workspaceId, batchId: batch.id, draftId: draft.id, recipientEmail: recipient,
      mailboxAddress: entry.linked || entry.otherAddress ? 'old-address@example.invalid' : address,
      subjectHash: 'a'.repeat(64), bodyHash: 'b'.repeat(64),
      status: entry.sendStatus ?? (entry.send === 'ACCEPTED' ? 'SENT' : 'FAILED'), deliveryState: entry.send,
      messageId: `${draft.id}@example.invalid`,
    } });
    if (!entry.manual && !entry.linked) return { mailbox, batch, send };
    const mailboxScope = `mailbox:${mailbox.id}`;
    const thread = await tx.followupThread.create({ data: {
      workspaceId, mailboxId: mailbox.id, mailboxScope, claimState: 'legacy_matched',
    } });
    if (entry.linked) {
      const linked = await tx.followupMessage.create({ data: {
        workspaceId, mailboxId: mailbox.id, mailboxScope, threadId: thread.id,
        direction: 'outbound', messageKey: send.messageId, sendId: send.id,
      } });
      return { mailbox, batch, send, linked };
    }
    const reply = await tx.outreachReply.create({ data: { workspaceId, contactRef } });
    const message = await tx.followupMessage.create({ data: {
      workspaceId, mailboxId: mailbox.id, mailboxScope, threadId: thread.id,
      direction: 'inbound', messageKey: `${reply.id}@example.invalid`, replyId: reply.id,
    } });
    const manual = await tx.outreachManualReply.create({ data: {
      workspaceId, mailboxId: mailbox.id, messageId: message.id, threadId: thread.id, sourceSendId: send.id,
      replyId: reply.id, snapshot: 'enc:v2:fixture', version: 1,
      actions: { create: { requestId: randomUUID(), actorId: company.chen.userId, kind: 'send', receipt: 'enc:v2:fixture' } },
    }, include: { actions: true } });
    return { mailbox, batch, send, manual };
  });

  for (const [i, entry] of cases.entries()) await t.test(entry.name, async () => {
    const { ws: workspaceId } = company;
    const { mailbox, batch, send, linked, manual } = await seed(`sender-${i}@example.invalid`, entry);
    if (entry.blocked) {
      await assert.rejects(remove(company, mailbox.id), inUse);
      assert.deepEqual(await deleteAudits(company, mailbox.id), []);
    } else {
      assert.deepEqual(await remove(company, mailbox.id), { data: { deleted: true, id: mailbox.id } });
      assert.deepEqual(await deleteAudits(company, mailbox.id), [{ target: mailbox.id }]);
    }

    await withCompany(async tx => {
      assert.deepEqual(await tx.outreachMailbox.findUnique({ where: { id: mailbox.id } }), entry.blocked ? mailbox : null);
      if (batch) {
        const persisted = await tx.outreachBatch.findUniqueOrThrow({ where: { id: batch.id } });
        assert.deepEqual(persisted, { ...batch, mailboxId: entry.blocked ? batch.mailboxId : null });
      }
      if (send) assert.deepEqual(await tx.outreachSend.findUnique({ where: { id: send.id } }), send);
      if (linked) assert.deepEqual(await tx.followupMessage.findUnique({ where: { id: linked.id } }), linked);
      if (manual) assert.deepEqual(await tx.outreachManualReply.findUnique({
        where: { workspaceId_replyId: { workspaceId, replyId: manual.replyId } }, include: { actions: true },
      }), manual);
    });
  });

  await t.test('a same-address mailbox in another workspace does not inherit local references', async () => {
    const address = 'shared-address@example.invalid';
    const { mailbox, send } = await seed(address, { batchStatus: 'CANCELLED', unbound: true, send: 'UNCONFIRMED' });
    await assert.rejects(remove(company, mailbox.id), inUse);
    const foreign = await app.withWorkspace(other.ws, tx => createMailbox(tx, otherDomain, address));
    await assert.rejects(remove(company, foreign.id), error =>
      error.getStatus() === 404 && error.getResponse().error.code === 'OUTREACH_MAILBOX_NOT_FOUND');
    assert.deepEqual(await remove(other, foreign.id), { data: { deleted: true, id: foreign.id } });
    await withCompany(async tx => {
      assert.deepEqual(await tx.outreachMailbox.findUnique({ where: { id: mailbox.id } }), mailbox);
      assert.deepEqual(await tx.outreachSend.findUnique({ where: { id: send.id } }), send);
    });
    assert.deepEqual(await deleteAudits(company, foreign.id), []);
    assert.deepEqual(await deleteAudits(other, foreign.id), [{ target: foreign.id }]);
  });
});

test('ordinary mail rechecks its original followup selection before connecting and before sending the body', async t => {
  const { ConflictException } = api('@nestjs/common');
  const { OutreachSendService } = await import('../../apps/server/dist/outreach/outreach-send.service.js');
  const { SmtpOutreachTransport } = await import('../../apps/server/dist/outreach/outreach-smtp.transport.js');
  const { hashOutreachDrafts } = await import('../../apps/server/dist/outreach/outreach-content.js');
  const sender = 'sender@example.invalid';
  const noop = async () => {};
  const stale = 'FOLLOWUP_DELIVERY_NOT_VERIFIED';
  const cases = [
    { name: 'valid source' },
    { name: 'reassigned before connect', change: 'before connect', reason: 'reassigned', error: stale },
    { name: 'owner suspended before body', change: 'before body', reason: 'suspended', error: stale },
    { name: 'reassigned before body', change: 'before body', reason: 'reassigned', error: stale },
    { name: 'touch replaced before body', change: 'before body', reason: 'rebound', error: stale },
    { name: 'database unavailable before body', change: 'before body', reason: 'unavailable', error: 'OUTREACH_DISPATCH_UNAVAILABLE' },
  ];
  for (const { name, change, reason, error } of cases) await t.test(name, async () => {
    const batchId = randomUUID(), draftId = randomUUID(), mailboxId = randomUUID(), sendId = randomUUID();
    const decidedAt = new Date(), expiresAt = new Date(Date.now() + 60_000);
    const draft = {
      id: draftId, batchId, status: 'APPROVED', approvedBy: userId, approvedAt: decidedAt,
      contactRef: randomUUID(), recipientEmail: email, subject: 'Ordinary test mail', body: 'Test body', countryCode: 'US',
    };
    draft.contentHash = hashOutreachDrafts([draft]);
    const approval = {
      id: randomUUID(), decidedBy: userId, decidedAt, expiresAt, contentHash: draft.contentHash,
      retryOfSendId: null, purpose: 'ORDINARY',
    };
    const grant = { authorizationId: randomUUID(), campaignId: randomUUID(), action: {}, maxUses: 1, expiresAt };
    const batch = {
      status: 'QUEUED', contentHash: draft.contentHash, authorizationId: grant.authorizationId, mailboxId,
      drafts: [draft], approvals: [approval], sends: [],
    };
    const ownerMembershipId = randomUUID();
    const source = Object.freeze({ ownerMembershipId, sellerCompanyId: randomUUID() });
    const original = Object.freeze({ touchId: randomUUID(), source });
    const refreshed = { ...original };
    const proof = { companyId: source.sellerCompanyId, fingerprint: 'evidence', validUntil: +expiresAt };
    const rechecks = [], finishes = [], receipts = [];
    let phase = 'before connect', invalid = false, verifies = 0, evidenceReads = 0, connections = 0, bodies = 0;
    const tx = {
      async $queryRaw(sql, ...values) {
        const query = sql.join(' ');
        if (query.includes('app_global_unsubscribe_status')) return [{ pending_count: 0n, revision: '0' }];
        if (query.includes('AS context_ok')) return [{ context_ok: true, blocked: false, pending: false }];
        if (query.includes('FROM public.membership')) {
          if (!values.includes(ownerMembershipId)) return [{ valid: true }];
          return invalid && reason === 'suspended' ? [] : [{ id: ownerMembershipId }];
        }
        if (query.includes('FROM public.session')) return [{ expiresAt }];
        if (query.includes('FROM public.outreach_send s')) return [{ expiresAt, replyStopId: null }];
        if (query.includes('JOIN public.outreach_mailbox m')) {
          return [{ preferredMailboxId: mailboxId, address: sender, state: 'ACTIVE' }];
        }
        assert.fail('Unexpected mail transaction query');
      },
      $executeRaw: noop,
      outreachBatch: {
        findFirst: async ({ select }) => select ? { drafts: [], sends: [] } : batch,
        update: noop,
      },
      outreachBatchEvent: { create: noop },
      outreachConsent: { findFirst: async () => null },
      followupWorkspaceClass: { findUnique: async () => ({ dataClass: 'live', version: 1 }) },
      followupTouch: { findUnique: async ({ where }) => {
        assert.deepEqual(where.workspaceId_draftId, { workspaceId, draftId });
        return { id: invalid && reason === 'rebound' ? randomUUID() : original.touchId };
      } },
    };
    const transport = Object.assign(new SmtpOutreachTransport({}), {
      ensureConfigured() {},
      resolveEffectiveCredentials: () => ({ isByo: true, effective: { fromAddress: sender } }),
      async openAuthenticatedSession() {
        connections++;
        return { session: {
          send() {}, close() {},
          async expect(_codes, step) {
            if (step === 'DATA') {
              phase = 'before body';
              invalid = change === phase;
            }
          },
          sendRaw() { bodies++; },
        } };
      },
    });
    const service = Object.assign(Object.create(OutreachSendService.prototype), {
      config: { OUTREACH_SEND_BATCH_LIMIT: 1 },
      gate: { assertEnabled() {} },
      prisma: { withWorkspace: async (workspace, run) => {
        assert.equal(workspace, workspaceId);
        return run(tx);
      } },
      mailboxes: { findActiveByoMailbox: async () => ({ id: mailboxId, address: sender, state: 'ACTIVE' }) },
      controls: { mailboxAddress: () => sender, assertHealthy: noop },
      health: { assertBatchAllowed: async () => ({}) },
      dnc: { check: async () => new Map() },
      audit: { record: noop },
      transport,
      persistAuditPackage: noop,
      preflightDrafts: async () => new Map([[draftId, { footerLines: [] }]]),
      authorization: { authorizeBatch: async () => grant },
      evidence: { async verifyEmail() {
        if (++evidenceReads === 2 && change === phase) invalid = true;
        return proof;
      } },
      followupDraft: {
        verifySend: async () => ++verifies === 1 ? original : refreshed,
        async recheckDraft(transaction, workspace, selection, purpose = 'OUTREACH') {
          rechecks.push({ transaction, workspace, selection, purpose, phase });
          if (invalid && reason === 'reassigned') throw new ConflictException({ error: { code: stale } });
          if (invalid && reason === 'unavailable') throw new Error('synthetic storage failure');
        },
      },
      prepareDispatch: async (_tenant, _grant, _candidate, _lock, _sender, messageId) => ({
        status: 'PERMITTED', sendId, authorizationUse: 1, reservedAt: decidedAt,
        message: { to: email, subject: draft.subject, body: draft.body, messageId },
      }),
      async finishDispatch(_tenant, _draft, decision, receipt) {
        finishes.push({ sendId: decision.sendId, use: decision.authorizationUse, receipt });
      },
      async journalReceipt(...args) { receipts.push(args[5]); },
    });

    const tenant = { workspaceId, userId, role: 'admin', jti: randomUUID(), exp: Math.floor(+expiresAt / 1000) };
    const result = await service.doSendBatch(tenant, batchId, { mode: 'memory' }, {}, { startedAt: decidedAt });
    assert.equal(verifies, 2);
    assert.deepEqual(rechecks.map(check => check.phase),
      change === 'before connect' || reason === 'suspended' || reason === 'rebound'
        ? ['before connect'] : ['before connect', 'before body']);
    for (const check of rechecks) {
      assert.equal(check.transaction, tx);
      assert.equal(check.workspace, workspaceId);
      assert.equal(check.selection, original);
      assert.equal(check.purpose, 'OUTREACH');
    }
    assert.equal(connections, change === 'before connect' ? 0 : 1);
    assert.equal(bodies, error ? 0 : 1);
    assert.deepEqual(receipts, error ? [] : [250]);
    assert.equal(finishes.length, 1);
    assert.equal(finishes[0].sendId, sendId);
    assert.equal(finishes[0].use, 1);
    assert.equal(finishes[0].receipt.deliveryState, error ? 'NOT_SENT' : 'ACCEPTED');
    assert.equal(finishes[0].receipt.error, error);
    assert.equal(result.results[0].status, error ? 'FAILED' : 'SENT');
    assert.equal(result.results[0].error, error);
  });
});

test('binding a mixed batch leaves the ledger-backed claim untouched',async()=>{
  const {bindMailSender}=await import('../../apps/server/dist/outreach/outreach-send-jobs.service.js');
  const actor={kind:'service',jobCode:'outreach_send',workspaceId,principalId:randomUUID(),attemptId:randomUUID()};
  const approvalId=randomUUID(),authorityVersion=randomUUID(),batchId=randomUUID(),claimToken=randomUUID();
  const claims=Array.from({length:3},()=>({id:randomUUID(),workspaceId,batchId,draftId:randomUUID(),
    claimToken,attempts:1,purpose:'ORDINARY'}));
  const [reserved,stale,fresh]=claims;
  const tx={
    $queryRaw:async(sql,scope)=>{
      if(sql.join(' ').includes('FROM public.followup_service_principal')){
        return [{id:actor.principalId,revision:'71',authorityVersion}];
      }
      assert.match(scope.sql,/NOT EXISTS.*outreach_send s.*UNCONFIRMED/s);
      return [
        {id:stale.id,approvalId,senderApprovalId:approvalId,senderPrincipalId:actor.principalId,senderAuthorityVersion:randomUUID()},
        {id:fresh.id,approvalId,senderApprovalId:approvalId,senderPrincipalId:null,senderAuthorityVersion:null},
      ];
    },
    outreachSendJob:{updateMany:async({where})=>{assert.deepEqual(where.id.in,[fresh.id]);return {count:1};}},
    $executeRaw:async(sql,code,scope)=>{
      assert.ok(scope.values.includes(stale.id)&&!scope.values.includes(reserved.id));
      return 1;
    },
  };
  await bindMailSender(tx,actor,claims);
  assert.equal(reserved.denied,undefined);
  assert.equal(reserved.senderAuthorityVersion,undefined);
  assert.equal(stale.denied,'OUTREACH_REAPPROVAL_REQUIRED');
  assert.equal(fresh.senderAuthorityVersion,authorityVersion);
});

test('manual reply reconciliation keeps contradictory receipts pending across retries',async t=>{
  const {OutreachSendService}=await import('../../apps/server/dist/outreach/outreach-send.service.js');
  const {receiptEvent,receiptFingerprint}=await import('../../apps/server/dist/outreach/outreach-handoff.js');
  const {hashDraftField}=await import('../../apps/server/dist/outreach/outreach-content.js');
  const actor={kind:'service',jobCode:'outreach_send',workspaceId,principalId:randomUUID(),attemptId:randomUUID()};
  const tenant={workspaceId,userId:actor.principalId,role:'member',senderActor:actor};
  const accepted='ACCEPTED',notSent='NOT_SENT',pending='UNCONFIRMED';
  const cases=[
    ['250 then a concurrent rejection',pending,notSent,[250],pending],
    ['451 then a concurrent acceptance',pending,accepted,[451],pending],
    ['250 against an existing rejection',notSent,notSent,[250],pending],
    ['451 against an existing acceptance',accepted,accepted,[451],pending],
    ['conflicting receipts on an accepted attempt',accepted,accepted,[250,451],pending],
    ['conflicting receipts on a rejected attempt',notSent,notSent,[451,250],pending],
    ['a second opposite receipt arrives before settlement',pending,pending,[250,451],pending,'late'],
    ['a late acceptance follows a temporary rejection',pending,pending,[451,250],pending,'late'],
    ['batch reading a pending rejection keeps its original first response',pending,notSent,[451],notSent,'batch-first'],
    ['concurrent acceptance agrees',pending,accepted,[250],accepted],
    ['concurrent rejection agrees',pending,notSent,[451],notSent],
    ['no receipt on an open attempt',pending,pending,[],pending],
    ['acceptance without a protocol receipt',accepted,accepted,[],accepted],
    ['rejection without a protocol receipt',notSent,notSent,[],notSent],
    ['invalid receipt fingerprint',accepted,accepted,[451],accepted,'invalid'],
    ['receipt without the original permit',notSent,notSent,[250],notSent,'missing'],
  ];
  for(const [name,initial,settled,codes,expected,variant] of cases)await t.test(name,async()=>{
    const batchId=randomUUID(),draftId=randomUUID(),sendId=randomUUID(),approvalId=randomUUID();
    const claim={workspaceId,batchId,draftId,id:randomUUID(),purpose:'MANUAL_REPLY',attempts:1,claimToken:randomUUID()};
    const draft={id:draftId,batchId,contactRef:randomUUID(),recipientEmail:email};
    const batch={workspaceId,id:batchId,purpose:claim.purpose,manualReplyId:randomUUID(),manualRequestId:randomUUID(),
      manualSendId:sendId,manualApprovalId:approvalId,approvals:[{id:approvalId}],drafts:[draft]};
    const send={workspaceId,batchId,draftId,id:sendId,approvalId,authorizationId:randomUUID(),authorizationUse:1,
      attempt:1,unsubscribeTokenId:randomUUID(),createdAt:new Date(),mailboxAddress:'sender@example.invalid',
      messageId:sendId+'@example.invalid',recipientEmail:email,subjectHash:hashDraftField('title'),bodyHash:hashDraftField('body')};
    const event={workspaceId,batchId,actor:actor.principalId};
    const permit={...event,type:'SEND_PERMITTED',detail:{manualReply:true,sendId,draftId,approvalId,
      authorizationId:send.authorizationId,authorizationUse:1,attempt:1,jobId:claim.id}};
    const observedAt=send.createdAt.toISOString();
    const events=variant==='missing'?[]:[permit];
    for(const statusCode of codes)events.push({...event,type:receiptEvent,detail:{sendId,draftId,statusCode,observedAt,
      fingerprint:receiptFingerprint(send,variant==='invalid'?250:statusCode,observedAt)}});

    let state=initial, receiptReads=0;
    const current=()=>({...send,deliveryState:state,status:state===accepted?'SENT':'FAILED'});
    const effects=[];
    const unexpected=async()=>{effects.push('write, send or charge');assert.fail('an existing send must stay read-only');};
    const tx={
      $executeRaw:async sql=>/^\s*SELECT\b/i.test(sql.sql??sql.join(' '))?0:unexpected(),
      outreachBatch:{findFirst:async()=>({...batch,sends:[current()]})},
      outreachBatchEvent:{findMany:async()=>{
        // The other writer settles this same attempt after the initial snapshot.
        state=settled;
        if(variant==='late' && ++receiptReads===1)return structuredClone(events.slice(0,-1));
        return structuredClone(events);
      },create:unexpected},
      outreachSend:{findFirst:async()=>current(),update:unexpected,updateMany:unexpected,create:unexpected},
      outreachManualReply:{findUnique:async()=>null},
      outreachSendJob:{findFirst:async()=>({...claim,state:'FAILED'}),update:unexpected,updateMany:unexpected},
      campaignExecutionAuthorization:{update:unexpected,updateMany:unexpected},
    };
    const service=Object.assign(Object.create(OutreachSendService.prototype),{
      prisma:{withWorkspace:async(ws,fn)=>{assert.equal(ws,workspaceId);return fn(tx);}},
      transport:{send:unexpected},mailboxes:{recordSend:unexpected},authorization:{consumeForDraft:unexpected},
    });
    const check=()=>service.reconcileManualReplyReceipt(tenant,batchId);
    if(variant==='batch-first'){
      const first=await service.doSendManualReplyBatch(tenant,actor,batchId,claim,{mode:'memory'},'71');
      assert.deepEqual(first,{status:'FAILED',error:'OUTREACH_HANDOFF_UNCONFIRMED'});
    }
    assert.equal(await check(),expected);
    assert.equal(state,settled);
    assert.equal(await check(),expected);
    const outcome=await service.doSendManualReplyBatch(tenant,actor,batchId,claim,{mode:'memory'},'71');
    assert.deepEqual(outcome,expected===accepted?{status:'SENT'}:
      {status:'FAILED',error:expected===pending?'OUTREACH_HANDOFF_UNCONFIRMED':'NOT_SENT'});
    assert.deepEqual(effects,[]);
  });
});
