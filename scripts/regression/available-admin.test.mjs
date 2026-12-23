// Exercise controller decisions and side effects. Lock scheduling, SQL predicates
// and the login function also need the isolated PostgreSQL integration test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MembersController } from '../../apps/server/dist/tenant/members.controller.js';
import { WorkspacesController } from '../../apps/server/dist/tenant/workspaces.controller.js';

const id = n => 'abcd0000-0000-4000-8000-' + String(n).padStart(12, '0');
const workspaceId = id(1);
const userId = id(2);
const req = { tenant: { workspaceId: workspaceId.toUpperCase(), userId, role: 'admin', jti:'active-session' } };
const self = { id: id(3), userId, role: 'admin', workspaceStatus: 'ACTIVE' };
const other = { id: id(4), userId: id(5), role: 'admin' };
const businessError = (status, code) => e => e.getStatus?.() === status && e.getResponse().error.code === code;

function fixture({ actor = self, allowed = true, eligible = [self], count = 2, ownerId = null } = {}) {
  const effects = [];
  let locked = false;
  const tx = {
    async $executeRaw(sql, scope) {
      assert.match(sql.join(''), /pg_advisory_xact_lock\(hashtext\('workspace-membership'\)/);
      assert.equal(scope, workspaceId);
      locked = true;
    },
    async $queryRaw(sql, ...args) {
      assert.ok(locked);
      const query = sql.join('?');
      if (query.includes('FROM public.session')) {
        assert.match(query,/revoked_at IS NULL/);
        assert.match(query,/FOR SHARE/);
        return [{valid:true}];
      }
      if (query.includes('AS allowed')) {
        assert.match(query, /app_can_login_workspace/);
        assert.deepEqual(args.map(id => id.toLowerCase()), [userId, workspaceId]);
        return [{ allowed }];
      }
      assert.equal(args[0].toLowerCase(), workspaceId);
      if (query.includes('AS "workspaceStatus"')) {
        assert.equal(args[1], userId);
        assert.match(query, /FOR SHARE OF m, u, w/);
        return [actor];
      }
      assert.match(query, /m\.id <> \?::uuid/);
      assert.match(query, /m\.status = 'active' AND m\.role = 'admin'/);
      assert.match(query, /u\.status = 'active'/);
      assert.match(query, /app_can_login_workspace\(m\.user_id, m\.workspace_id\)/);
      assert.match(query, /FOR SHARE OF m, u/);
      return eligible.filter(row => row.id !== args[1]);
    },
    enterprise: {
      async findFirst({ where, select }) {
        assert.ok(locked);
        assert.equal(where.workspaceId.toLowerCase(), workspaceId);
        assert.deepEqual(select, { id: true });
        return ownerId ? { id: id(19) } : null;
      },
    },
    membership: {
      async findFirst({ where }) { return [self, other].find(row => row.id === where.id.toLowerCase()); },
      async count() { return count; },
      async update({ where, data }) { effects.push(data); return { id: where.id, ...data }; },
    },
    auditLog: { async create({ data }) { effects.push(data.action); } },
    session: { async updateManyAndReturn() { effects.push('revoke'); return []; } },
  };
  const db = {
    async withWorkspace(scope, fn) {
      assert.equal(scope.toLowerCase(), workspaceId);
      locked = false;
      return fn(tx);
    },
    async $queryRaw(sql, user, scope) {
      assert.match(sql.join('?'), /WHERE workspace_id = \?::uuid/);
      assert.equal(user, userId);
      assert.equal(scope.toLowerCase(), workspaceId);
      return [{ workspace_id: workspaceId, workspace_name: 'Example', role: 'admin' }];
    },
  };
  const realtime = {
    disconnectWorkspaceAccess() { effects.push('disconnect'); },
    disconnectSessions() { effects.push('disconnectSessions'); },
  };
  const audit = { async record({ action }) { effects.push(action); } };
  const members = new MembersController(db, realtime);
  const spaces = new WorkspacesController(db, audit, {}, realtime);
  const res = { clearCookie() { effects.push('clearCookie'); } };
  return {
    effects,
    demote: (target = self) => members.changeRole(target.id, { role: 'member' }, req),
    remove: target => members.remove(target.id, req),
    leave: (scope = workspaceId) => spaces.leave(req, res, scope),
    rename: scope => spaces.rename(req, scope, { name: 'Example' }),
    list: () => spaces.list(req),
  };
}

const retired=businessError(410,'ADMISSION_RETIRED');

test('only a second login-capable admin permits a legacy self-demotion', async () => {
  const f = fixture();
  await assert.rejects(f.demote(), businessError(409, 'LAST_ADMIN'));
  assert.deepEqual(f.effects, []);
  const legacy=fixture({eligible:[self,other]});
  assert.deepEqual(await legacy.demote(), { data: { id: self.id, role: 'member' } });
  assert.deepEqual(legacy.effects,[{role:'member'},'revoke','members.change_role','disconnect','disconnectSessions']);
});

test('old removal and exit never change employment or sessions, including with two available admins', async () => {
  for (const opts of [{count:1},{eligible:[self,other]},{ownerId:self.id},{actor:{...self,role:'member'}}]) {
    const f=fixture(opts);
    await assert.rejects(f.leave(),retired);
    await assert.rejects(f.remove(self),retired);
    await assert.rejects(f.remove(other),retired);
    assert.deepEqual(f.effects,[]);
  }
});

test('an unavailable legacy admin can be demoted, with session cleanup', async () => {
  const f=fixture();
  await f.demote(other);
  assert.deepEqual(f.effects,[{role:'member'},'revoke','members.change_role','disconnect','disconnectSessions']);
});

test('a stale guard result cannot authorize a role change after the membership lock', async () => {
  const f = fixture({ actor: { ...self, role: 'member' } });
  await assert.rejects(f.demote(other), businessError(403, 'ADMIN_REQUIRED'));
  assert.deepEqual(f.effects, []);
  await assert.rejects(fixture({ allowed: false }).demote(other), businessError(401, 'NOT_A_MEMBER'));
  await assert.rejects(fixture({ actor: { ...self, workspaceStatus: 'DISABLED' } }).demote(other), businessError(403, 'WORKSPACE_DISABLED'));
});

test('listing and rename are scoped to the current workspace, exit always retired', async () => {
  const f = fixture();
  assert.deepEqual(await f.list(), { data: [{ id: workspaceId, name: 'Example', role: 'admin', current: true }] });
  for (const scope of [id(6), 'invalid']) {
    await assert.rejects(f.rename(scope), businessError(404, 'WORKSPACE_NOT_FOUND'));
    await assert.rejects(f.leave(scope), retired);
  }
  assert.deepEqual(f.effects, []);
});

test('legacy role edits retire for every established enterprise, including its owner',async()=>{
  for(const ownerId of [self.id,other.id]){
    const f=fixture({eligible:[self,other],ownerId});
    await assert.rejects(f.demote(),retired);
    await assert.rejects(f.demote(other),retired);
    assert.deepEqual(f.effects,[]);
  }
});
