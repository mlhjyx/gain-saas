import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { OutreachMailboxController } from '../../apps/server/dist/outreach/outreach-mailbox.controller.js';
import { IdempotencyInterceptor } from '../../apps/server/dist/shared/idempotency.interceptor.js';
import {
  assignmentMember,
  mailboxOwnershipEnabled,
  requireMailboxActor,
  requireMailboxManager,
  requireMailboxRuntime,
} from '../../apps/server/dist/outreach/mailbox-ownership.js';
import { OutreachMailboxService } from '../../apps/server/dist/outreach/outreach-mailbox.service.js';

const workspaceId = '10000000-0000-4000-8000-000000000001';
const otherWorkspaceId = '10000000-0000-4000-8000-000000000002';
const mailboxId = '10000000-0000-4000-8000-000000000003';
const member = { id: '10000000-0000-4000-8000-000000000004', userId: '10000000-0000-4000-8000-000000000005' };
const admin = { id: '10000000-0000-4000-8000-000000000006', userId: '10000000-0000-4000-8000-000000000007' };
const sessionId = '10000000-0000-4000-8000-000000000008';
const enabled = { NODE_ENV: 'test', OUTREACH_MAILBOX_OWNERSHIP_ENABLED: true };
const errorResponse = (status, code) => (error) =>
  error?.getStatus?.() === status && error?.getResponse?.().error?.code === code;
const denied = errorResponse(403, 'OUTREACH_MAILBOX_ACCESS_DENIED');
const unavailable = errorResponse(404, 'OUTREACH_MAILBOX_NOT_FOUND');
const changed = errorResponse(409, 'OUTREACH_MAILBOX_CHANGED');

function fixture() {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const issuedAt = new Date(now - 1_000);
  const mailbox = {
    id: mailboxId,
    workspaceId,
    address: 'employee@example.invalid',
    kind: 'personal',
    membershipId: member.id,
    ownerUserId: member.userId,
    ownershipSince: new Date(now - 60_000),
    state: 'ACTIVE',
    managementPaused: false,
    ownershipVersion: 4,
    imapLeaseToken: 'synthetic-lease',
    imapLeaseUntil: new Date(now + 60_000),
  };
  const employee = { workspaceId, userId: member.userId, role: 'member', jti: sessionId, exp: now / 1000 + 300 };
  const administrator = { ...employee, userId: admin.userId, role: 'admin' };
  const memberships = [
    { ...member, workspaceId, status: 'active', role: 'member' },
    { ...admin, workspaceId, status: 'active', role: 'admin' },
  ];
  const whereMailbox = { workspaceId, id: mailboxId };
  const rawReads = [];
  const events = [];
  const matches = (row, where) => Object.entries(where).every(([field, value]) => row[field] === value);
  const pick = (row, select) =>
    row ? Object.fromEntries(Object.keys(select).map((field) => [field, row[field]])) : null;
  const tx = {
    async $queryRaw(_query, ...parameters) {
      const step = rawReads.shift();
      assert.ok(step, 'unexpected SQL operation');
      events.push(step.name);
      assert.deepEqual(parameters.slice(0, step.parameters.length), step.parameters);
      assert.equal(parameters.length, step.parameterCount);
      return step.reply();
    },
    membership: {
      async findUnique({ where, select }) {
        events.push('actor membership');
        assert.deepEqual(select, { id: true, userId: true, status: true, role: true });
        assert.deepEqual(Object.keys(where), ['userId_workspaceId']);
        return pick(
          memberships.find((row) => matches(row, where.userId_workspaceId)),
          select,
        );
      },
      async findFirst({ where, select }) {
        const { id, userId, ...scope } = where;
        assert.deepEqual(scope, { workspaceId, status: 'active' });
        assert.ok(id);
        if (userId === undefined) {
          events.push('assignment membership');
          assert.deepEqual(select, { id: true, userId: true });
        } else {
          events.push('exact membership');
          assert.deepEqual(select, { id: true });
        }
        return pick(
          memberships.find((row) => matches(row, where)),
          select,
        );
      },
    },
    outreachMailbox: {
      async findFirst({ where }) {
        events.push('mailbox read');
        assert.deepEqual(where, whereMailbox);
        return { ...mailbox };
      },
    },
  };

  function expectRaw(name, parameters, rows, onRead = () => {}, parameterCount = parameters.length) {
    rawReads.push({
      name,
      parameters,
      parameterCount,
      reply: () => {
        onRead();
        return rows;
      },
    });
  }

  function authority(userId, at, { isAdmin = false, valid = true, onRead } = {}) {
    expectRaw('employment authority', [isAdmin, at, at, at, at, at, workspaceId, userId], [{ valid }], onRead);
  }

  function actorSession(actor, { at = issuedAt, expiresAt = new Date(now + 600_000), found = true } = {}) {
    authority(actor.userId, at, { isAdmin: actor.role === 'admin' });
    expectRaw(
      'original session',
      [actor.jti, actor.userId, workspaceId, actor.initialExp ?? actor.exp],
      found ? [{ expiresAt }] : [],
    );
  }

  function managedLock(onRead, rows = [{ id: mailboxId }]) {
    expectRaw('management lock', [workspaceId, mailboxId], rows, onRead);
  }

  function runtimeLock(onRead, rows = [{ id: mailboxId }]) {
    expectRaw('runtime lock', [workspaceId, mailboxId, mailbox.ownershipVersion], rows, onRead, 4);
  }

  function manager(actor = employee, personal = true, expectedVersion = 4) {
    return requireMailboxManager(tx, actor, mailboxId, { personal, issuedAt, expectedVersion });
  }

  function assertEvents(...expected) {
    assert.deepEqual(events.splice(0), expected);
    assert.equal(rawReads.length, 0);
  }

  return {
    now,
    issuedAt,
    mailbox,
    employee,
    administrator,
    memberships,
    tx,
    authority,
    actorSession,
    managedLock,
    runtimeLock,
    manager,
    assertEvents,
  };
}

test('mailbox ownership is opt-in and independent of the send switch', () => {
  assert.equal(mailboxOwnershipEnabled(undefined), false);
  for (const NODE_ENV of ['test', 'development', 'production']) {
    assert.equal(mailboxOwnershipEnabled({ NODE_ENV, OUTREACH_SEND_ENABLED: true }), false);
    assert.equal(mailboxOwnershipEnabled({ NODE_ENV, OUTREACH_MAILBOX_OWNERSHIP_ENABLED: false }), false);
    assert.equal(mailboxOwnershipEnabled({ ...enabled, NODE_ENV, OUTREACH_SEND_ENABLED: false }), true);
  }
});

test('stored mailbox responses are inaccessible when ownership is switched off', async () => {
  const api = createRequire(new URL('../../apps/server/package.json', import.meta.url));
  const { firstValueFrom } = api('rxjs');
  const { Reflector } = api('@nestjs/core');
  const f = fixture();
  const stored = {
    requestHash: 'same',
    responseStatus: 201,
    responseBody: { data: { id: mailboxId, ownershipVersion: 4 } },
  };
  const interceptor = new IdempotencyInterceptor(
    {
      requestHash: () => 'same',
      async claim({ scope }) {
        assert.ok(scope.endsWith('/' + member.userId));
        return { kind: 'existing', record: stored };
      },
    },
    new Reflector(),
    { withWorkspace: (_id, work) => work(f.tx) },
  );
  for (const action of [
    'createPersonal',
    'personalCredentials',
    'updatePersonal',
    'removePersonal',
    'assign',
    'hold',
  ]) {
    const req = {
      method: 'POST',
      headers: { 'idempotency-key': 'fixture-restart-key' },
      tenant: f.employee,
      route: { path: '/api/outreach/mailboxes/' + action },
    };
    const ctx = {
      getHandler: () => OutreachMailboxController.prototype[action],
      getClass: () => OutreachMailboxController,
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => ({ status: () => assert.fail('stale receipt') }),
      }),
    };
    await assert.rejects(
      firstValueFrom(interceptor.intercept(ctx, { handle: () => assert.fail('repeated write') })),
      denied,
    );
  }
  f.assertEvents();
});

test('an active enterprise administrator can manage a shared or assigned mailbox', async () => {
  for (const kind of ['shared', 'assigned']) {
    const f = fixture();
    f.mailbox.kind = kind;
    if (kind === 'shared') Object.assign(f.mailbox, { membershipId: null, ownerUserId: null });
    f.actorSession(f.administrator);
    f.managedLock();
    assert.deepEqual(await f.manager(f.administrator, false), f.mailbox);
    f.assertEvents(
      'employment authority',
      'original session',
      'actor membership',
      'management lock',
      'mailbox read',
    );
  }
});

test('restricted workspaces allow only the personal route, never general usage or enterprise management', async () => {
  const f = fixture();
  const service = new OutreachMailboxService({ withWorkspace: (_id, work) => work(f.tx) }, undefined, enabled);
  for (const tenant of [f.employee, f.administrator]) {
    const actor = { ...tenant, identityOnly: true };
    await assert.rejects(service.summary(actor), denied);
    await assert.rejects(service.listMailboxes(actor), denied);
    await assert.rejects(service.management(actor), denied);
  }
  f.assertEvents();
});

test('activation checks the requester and connection before any other employee lock', async () => {
  const f = fixture();
  const options = { personal: true, issuedAt: f.issuedAt, activating: true };
  f.mailbox.ownerUserId = admin.userId;
  f.actorSession(f.employee);
  await assert.rejects(requireMailboxManager(f.tx, f.employee, mailboxId, options), unavailable);
  f.assertEvents('employment authority', 'original session', 'actor membership', 'mailbox read');
  f.mailbox.ownerUserId = member.userId;
  f.actorSession(f.employee);
  f.authority(member.userId, f.mailbox.ownershipSince);
  f.managedLock(() => {
    f.mailbox.ownershipVersion++;
  });
  await assert.rejects(requireMailboxManager(f.tx, f.employee, mailboxId, options), changed);
  f.assertEvents(
    'employment authority',
    'original session',
    'actor membership',
    'mailbox read',
    'employment authority',
    'exact membership',
    'management lock',
    'mailbox read',
  );
});

test('enterprise management requires a human administrator with enterprise access', async () => {
  const f = fixture();
  for (const actor of [
    f.employee,
    { ...f.administrator, identityOnly: true },
    { ...f.administrator, senderActor: {} },
  ]) {
    await assert.rejects(f.manager(actor, false), denied);
  }
  f.assertEvents();

  f.memberships[1].role = 'member';
  f.actorSession(f.administrator);
  await assert.rejects(f.manager(f.administrator, false), denied);
  f.assertEvents('employment authority', 'original session', 'actor membership');
});

test('a personal mailbox is manageable only by the matching user and membership', async (t) => {
  const f = fixture();
  const identityOnlyEmployee = { ...f.employee, identityOnly: true };
  f.actorSession(identityOnlyEmployee);
  f.managedLock();
  assert.deepEqual(await f.manager(identityOnlyEmployee), f.mailbox);
  f.assertEvents('employment authority', 'original session', 'actor membership', 'management lock', 'mailbox read');

  for (const [name, patch, actor, personal] of [
    ['another user', { ownerUserId: admin.userId }, 'employee', true],
    ['another membership', { membershipId: admin.id }, 'employee', true],
    ['administrator using the personal endpoint', {}, 'administrator', true],
    ['administrator using the enterprise endpoint', {}, 'administrator', false],
    ['pending ownership', { kind: null }, 'administrator', false],
  ]) {
    await t.test(name, async () => {
      const f = fixture();
      Object.assign(f.mailbox, patch);
      f.actorSession(f[actor]);
      f.managedLock();
      await assert.rejects(f.manager(f[actor], personal), unavailable);
      f.assertEvents(
        'employment authority',
        'original session',
        'actor membership',
        'management lock',
        'mailbox read',
      );
    });
  }
});

test('assigning a mailbox rechecks the active membership and its original user within the same enterprise', async (t) => {
  await t.test('matching membership', async () => {
    const f = fixture();
    f.authority(member.userId, f.issuedAt);
    assert.deepEqual(await assignmentMember(f.tx, workspaceId, member.id, f.issuedAt), member);
    f.assertEvents('assignment membership', 'employment authority', 'exact membership');
  });

  for (const [name, patch] of [
    ['different enterprise', { workspaceId: otherWorkspaceId }],
    ['inactive employee', { status: 'paused' }],
  ]) {
    await t.test(name, async () => {
      const f = fixture();
      Object.assign(f.memberships[0], patch);
      await assert.rejects(assignmentMember(f.tx, workspaceId, member.id, f.issuedAt), denied);
      f.assertEvents('assignment membership');
    });
  }

  await t.test('membership now belongs to another user', async () => {
    const f = fixture();
    f.authority(member.userId, f.issuedAt, {
      onRead: () => {
        f.memberships[0].userId = admin.userId;
      },
    });
    await assert.rejects(assignmentMember(f.tx, workspaceId, member.id, f.issuedAt), denied);
    f.assertEvents('assignment membership', 'employment authority', 'exact membership');
  });
});

test('management uses the earlier of the original token and stored session deadlines', async () => {
  for (const expiresIn of [30, 90]) {
    const f = fixture();
    const actor = { ...f.employee, initialExp: f.now / 1000 + 60 };
    const expiresAt = new Date(f.now + expiresIn * 1000);
    f.actorSession(actor, { expiresAt });
    const result = await requireMailboxActor(f.tx, actor, f.issuedAt);
    assert.deepEqual(result, {
      member: { ...member, status: 'active', role: 'member' },
      deadline: f.now + Math.min(expiresIn, 60) * 1000,
    });
    f.assertEvents('employment authority', 'original session', 'actor membership');
  }

  const f = fixture();
  f.actorSession(f.employee, { found: false });
  await assert.rejects(f.manager(), denied);
  f.assertEvents('employment authority', 'original session');
});

test('management stops when the session expires while waiting for the mailbox lock', async (t) => {
  const f = fixture();
  const deadline = f.now + 60_000;
  f.actorSession(f.employee, { expiresAt: new Date(deadline) });
  f.managedLock(() => t.mock.method(Date, 'now', () => deadline));
  await assert.rejects(f.manager(), denied);
  f.assertEvents('employment authority', 'original session', 'actor membership', 'management lock');
});

test('management uses the row and version returned after the mailbox lock', async (t) => {
  for (const [name, patch, rejects] of [
    ['version advanced', { ownershipVersion: 5 }, changed],
    ['management hold applied', { managementPaused: true, state: 'PAUSED' }, denied],
    ['mailbox retired', { state: 'RETIRED' }, denied],
  ]) {
    await t.test(name, async () => {
      const f = fixture();
      f.actorSession(f.employee);
      f.managedLock(() => Object.assign(f.mailbox, patch));
      await assert.rejects(f.manager(), rejects);
      f.assertEvents(
        'employment authority',
        'original session',
        'actor membership',
        'management lock',
        'mailbox read',
      );
    });
  }
});

test('placing and releasing an administrator hold clears leases and leaves the personal mailbox paused', async (t) => {
  const f = fixture();
  t.mock.timers.enable({ apis: ['Date'], now: f.now });
  const audit = [];
  const service = new OutreachMailboxService(
    {
      withWorkspace(scope, work) {
        assert.equal(scope, workspaceId);
        return work(f.tx);
      },
    },
    undefined,
    enabled,
  );
  f.tx.auditLog = {
    async create({ data }) {
      audit.push(data);
    },
  };

  for (const paused of [true, false]) {
    const version = f.mailbox.ownershipVersion;
    const expected = {
      id: mailboxId,
      membershipId: member.id,
      state: 'PAUSED',
      managementPaused: paused,
      ownershipVersion: version + 1,
    };
    f.tx.outreachMailbox.update = async ({ where, data, select }) => {
      assert.deepEqual(where, { id: mailboxId, workspaceId });
      assert.deepEqual(data, {
        state: 'PAUSED',
        managementPaused: paused,
        imapLeaseToken: null,
        imapLeaseUntil: null,
      });
      assert.deepEqual(select, {
        id: true,
        membershipId: true,
        state: true,
        managementPaused: true,
        ownershipVersion: true,
      });
      // The migration trigger supplies the next ownership version in the returned row.
      Object.assign(f.mailbox, data, { ownershipVersion: expected.ownershipVersion });
      return expected;
    };
    f.actorSession(f.administrator, { at: new Date(f.now) });
    f.managedLock();
    const result = await service.holdPersonalConnection(f.administrator, mailboxId, {
      paused,
      expectedVersion: version,
    });
    assert.deepEqual(result, expected);
    f.assertEvents(
      'employment authority',
      'original session',
      'actor membership',
      'management lock',
      'mailbox read',
    );
    assert.deepEqual(audit.at(-1), {
      realm: 'tenant',
      actorId: admin.userId,
      workspaceId,
      action: 'outreach.mailbox.personal_hold',
      target: mailboxId,
      detail: { paused, version: expected.ownershipVersion },
    });
  }

  await assert.rejects(requireMailboxRuntime(f.tx, workspaceId, mailboxId, f.mailbox.ownershipVersion), changed);
  f.assertEvents('mailbox read');
  f.actorSession(f.employee);
  f.managedLock();
  assert.deepEqual(await f.manager(f.employee, true, f.mailbox.ownershipVersion), f.mailbox);
  f.assertEvents('employment authority', 'original session', 'actor membership', 'management lock', 'mailbox read');
});

test('runtime stops on interrupted ownership or a lost membership before locking', async (t) => {
  for (const kind of ['assigned', 'personal']) {
    await t.test(`${kind} with interrupted authority`, async () => {
      const f = fixture();
      f.mailbox.kind = kind;
      f.authority(member.userId, f.mailbox.ownershipSince, { valid: false });
      await assert.rejects(requireMailboxRuntime(f.tx, workspaceId, mailboxId, 4), changed);
      f.assertEvents('mailbox read', 'employment authority');
    });
  }
  const f = fixture();
  f.memberships[0].id = admin.id;
  f.authority(member.userId, f.mailbox.ownershipSince);
  await assert.rejects(requireMailboxRuntime(f.tx, workspaceId, mailboxId, 4), changed);
  f.assertEvents('mailbox read', 'employment authority', 'exact membership');
});

test('runtime rejects pending ownership, inactive state, a hold, and stale caller versions before locking', async () => {
  for (const patch of [{ kind: null }, { state: 'PAUSED' }, { managementPaused: true }, { ownershipVersion: 5 }]) {
    const f = fixture();
    Object.assign(f.mailbox, patch);
    await assert.rejects(requireMailboxRuntime(f.tx, workspaceId, mailboxId, 4), changed);
    f.assertEvents('mailbox read');
  }
});

test('runtime checks the version at lock acquisition and reads the binding again while locked', async (t) => {
  await t.test('version no longer matches the lock predicate', async () => {
    const f = fixture();
    f.authority(member.userId, f.mailbox.ownershipSince);
    f.runtimeLock(() => {
      f.mailbox.ownershipVersion++;
    }, []);
    await assert.rejects(requireMailboxRuntime(f.tx, workspaceId, mailboxId, 4), changed);
    f.assertEvents('mailbox read', 'employment authority', 'exact membership', 'runtime lock');
  });

  for (const [name, patch] of [
    ['unchanged binding', {}],
    ['different address at the same version', { address: 'different@example.invalid' }],
    ['different user at the same version', { ownerUserId: admin.userId }],
    ['different membership at the same version', { membershipId: admin.id }],
  ]) {
    await t.test(name, async () => {
      const f = fixture();
      f.authority(member.userId, f.mailbox.ownershipSince);
      f.runtimeLock(() => Object.assign(f.mailbox, patch));
      const use = requireMailboxRuntime(f.tx, workspaceId, mailboxId, 4, true);
      if (Object.keys(patch).length) await assert.rejects(use, changed);
      else assert.deepEqual(await use, f.mailbox);
      f.assertEvents('mailbox read', 'employment authority', 'exact membership', 'runtime lock', 'mailbox read');
    });
  }
});

test('connection probe checks continuous ownership before opening either transport', async (t) => {
  for (const interrupted of [false, true]) {
    await t.test(interrupted ? 're-authenticated after suspension' : 'uninterrupted owner', async () => {
      const f = fixture();
      const mailbox = { ...f.mailbox, smtpHost: 'smtp.example.invalid', credentialsCiphertext: 'synthetic' };
      const calls = { decrypt: 0, smtp: 0, persist: 0 };
      const tx = {
        ...f.tx,
        auditLog: {
          async create({ data }) {
            assert.equal(data.action, 'outreach.mailbox.connection_tested');
            assert.equal(data.target, mailboxId);
            assert.equal(data.actorId, member.userId);
            assert.equal(data.detail.ready, true);
          },
        },
        async $queryRaw(_query, ...values) {
          if (typeof values[0] === 'boolean') {
            const original = +values[1] === +mailbox.ownershipSince;
            return [{ valid: !(interrupted && original) }];
          }
          if (values[0] === sessionId) return [{ expiresAt: new Date(f.now + 60_000) }];
          if (values[0] === workspaceId && values[1] === mailboxId) return [{ id: mailboxId }];
          assert.fail('Unexpected transaction request');
        },
        outreachMailbox: {
          findFirst: async () => mailbox,
          updateMany: async () => {
            calls.persist++;
            return { count: 1 };
          },
        },
      };
      const service = new OutreachMailboxService(
        {
          withWorkspace: async (id, fn, options) => {
            assert.equal(options.requireTopLevel, true);
            assert.equal(id, workspaceId);
            return fn(tx);
          },
        },
        { record: async () => {} },
        enabled,
        {
          decryptSecret() {
            calls.decrypt++;
            return JSON.stringify({ authMode: 'password', username: mailbox.address, password: 'synthetic' });
          },
        },
        {
          async testConnection() {
            calls.smtp++;
            return { latencyMs: 1 };
          },
        },
      );
      const request = service.testConnection(f.employee, mailboxId, true);
      if (interrupted) {
        await assert.rejects(request, changed);
        assert.deepEqual(calls, { decrypt: 0, smtp: 0, persist: 0 });
      } else {
        assert.equal((await request).ready, true);
        assert.deepEqual(calls, { decrypt: 1, smtp: 1, persist: 1 });
      }
    });
  }
});
