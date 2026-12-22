import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { AuthService } from '../../apps/server/dist/tenant/auth.service.js';
import { SessionService } from '../../apps/server/dist/tenant/session.service.js';
import { lockFirstEmployment } from '../../apps/server/dist/tenant/employment.js';

const api = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const userId = randomUUID(), workspaceId = randomUUID();
const email = 'worker@example.invalid', password = randomUUID();
const passwordHash = await api('argon2').hash(password);
const membership = { resolution: 'single', id: randomUUID(), workspace_id: workspaceId, role: 'member', workspace_status: 'ACTIVE' };
const rejects = code => e => e.getResponse().error.code === code;

function fixture(memberships, allowed = true, hash = passwordHash, status = 'active') {
  let legacyLookups = 0;
  const effects = [];
  const db = {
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
  const auth = new AuthService({}, db,
    { applicantStatus: async () => { legacyLookups++; return null; } }, sessions, { record: async () => effects.push('audit') }, {}, {});
  return { legacyLookups: () => legacyLookups, login: () => auth.login({ email, password }), sessions, effects };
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

test('legacy admission locks the applicant before checking history and fails closed', async () => {
  for (const rows of [[], [{ allowed: false }], [{ allowed: true }]]) {
    const queries = [];
    const p = lockFirstEmployment({ async $queryRaw(sql) { queries.push(sql.join('?')); return rows; } }, userId);
    if (rows[0]?.allowed) await p;
    else await assert.rejects(p, rejects('EMPLOYMENT_CONFLICT'));
    assert.equal(queries.length, 2);
    assert.match(queries[0], /FOR UPDATE/);
    assert.match(queries[1], /app_legacy_first_employment/);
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
    assert.equal(f.legacyLookups(), 0);
    assert.deepEqual(f.effects, []);
  }
});

test('failed issuance does not write a successful login audit', async () => {
  const f = fixture([membership]);
  f.sessions.issue = async () => { throw new Error('issuance failed'); };
  await assert.rejects(f.login(), /issuance failed/);
  assert.deepEqual(f.effects, []);
});
