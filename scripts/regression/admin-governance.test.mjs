import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import test from 'node:test';
import { AdminAccessService } from '../../apps/server/dist/admin/access.service.js';
import { AdminGovernanceService } from '../../apps/server/dist/admin/governance.service.js';
import { AdminBridgeGovernanceService } from '../../apps/server/dist/admin-bridge/admin-bridge-governance.service.js';
import {
  expectedGovernanceTarget,
  governanceRead,
  governanceWrite,
} from '../../apps/server/dist/shared/admin-governance.js';

const actorId = randomUUID();
const status = (number, code) => (e) => {
  const response = e.getResponse?.();
  return e.getStatus?.() === number && (!code || (response?.code ?? response?.error?.code) === code);
};

function toggle() {
  const cmd = {
    op: 'agent.status',
    agentKey: 'discovery.source_scout',
    input: {
      expectedStatus: 'ACTIVE',
      expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
      status: 'DISABLED',
    },
  };
  cmd.input.confirmation = { ...expectedGovernanceTarget(cmd), confirmed: true };
  return cmd;
}

test('governance requires the current explicit platform grant and keeps stored pre-upgrade decisions separate', async () => {
  const expires = new Date(Date.now() + 120_000);
  const identity = {
    operator_revision: randomUUID(),
    identity_revision: randomUUID(),
    expires_at: expires,
    email: 'test@example.invalid',
  };
  const platform = { ...identity, role: 'super_admin' };
  const intake = { ...identity, role: 'handler' };
  const tx = {
    async $executeRaw() {
      return 1;
    },
    async $queryRaw(sql) {
      const q = sql.join('?');
      if (q.includes('admin_session')) return [{ expires_at: expires }];
      if (q.includes('admin_locked_grants')) return [];
      if (q.includes('admin_intake_actor')) return [intake];
      if (q.includes('admin_platform_actor')) return [platform];
      throw new Error('Unexpected context query');
    },
  };
  const access = new AdminAccessService({ internalBridge: {}, intakeKeys: {} });
  const before = [
    [identity.operator_revision, identity.identity_revision, 'handler', expires],
    [
      'platform',
      platform.operator_revision,
      platform.identity_revision,
      platform.role,
      [
        'platform.cooperation.read',
        'platform.cooperation.write',
        'platform.cooperation.erase',
        'platform.provider_health.read',
        'platform.provider_health.refresh',
        'platform.workspaces.manage',
        'platform.resources.read',
        'platform.resources.manage',
        'platform.channels.review',
      ],
      expires,
    ],
    ['intake.initial.direct'],
  ];
  const old = createHash('sha256')
    .update(JSON.stringify(['admin-roles-v2', before]))
    .digest('hex');
  const active = await access.current(tx, actorId);
  assert.equal(active.preGovernanceIntakeVersion, old);
  assert.notEqual(active.version, old);
  const sends = [];
  const api = new AdminGovernanceService({ $transaction: (fn) => fn(tx) }, access, {
    async request(value) {
      sends.push(value);
      return { data: { id: randomUUID() } };
    },
  });
  const actor = { opsUserId: actorId, authorizationVersion: old, sessionId: randomUUID() };
  await assert.rejects(api.manage(actor, toggle()), status(401));
  actor.authorizationVersion = active.version;
  for (const key of ['consequence', 'targetId', 'targetLabel']) {
    const wrong = toggle();
    wrong.input.confirmation[key] = 'wrong';
    await assert.rejects(api.manage(actor, wrong), status(400));
  }
  assert(!governanceWrite.safeParse({ ...toggle(), agentKey: 'other' }).success);
  assert(!governanceWrite.safeParse({ ...toggle(), actorId: randomUUID() }).success);
  await assert.rejects(api.read(actor, { op: 'audit', query: { before: new Date().toISOString() } }), status(400));
  assert.equal(sends.length, 0);
  await api.manage(actor, toggle());
  assert.equal(sends.length, 1);
  assert.equal(sends[0].action, 'governance.manage');
  assert.equal(sends[0].actorId, actorId);
  platform.role = 'ops_support';
  actor.authorizationVersion = (await access.current(tx, actorId)).version;
  await assert.rejects(api.manage(actor, toggle()), status(403));
  await assert.rejects(api.read(actor, { op: 'audit', query: {} }), status(403));
  assert.equal(sends.length, 1);
});

function fixture() {
  const cmd = toggle();
  const initial = {
    id: randomUUID(),
    name: 'agent',
    agentKey: cmd.agentKey,
    status: 'ACTIVE',
    updatedAt: cmd.input.expectedUpdatedAt,
    statusUpdatedAt: null,
    statusUpdatedBy: null,
    modelPolicy: { private: 'hidden' },
  };
  const entries = [];
  const db = {
    $queryRaw: async () => [{ at: new Date() }],
    $transaction: async (fn) => fn({ $queryRaw: async () => [{ ok: true }] }),
    auditLog: { create: async ({ data }) => entries.push(data) },
  };
  const platform = {
    row: initial,
    writes: 0,
    listOpsAgents: async () => [platform.row],
    async setOpsAgentStatus(who, key, { status }) {
      this.writes++;
      this.row = { ...initial, status, agentKey: key, updatedAt: new Date().toISOString(), statusUpdatedBy: who };
      return { agentKey: key, status };
    },
  };
  const service = new AdminBridgeGovernanceService(db, platform, {}, {});
  return { cmd, entries, platform, db, service, claims: { actorId, jti: randomUUID() } };
}

test('an agent change requires durable intent, a matching engine result and readback; partial success is not retried', async () => {
  const { cmd, entries, platform, service, claims } = fixture();
  const before = await service.read(actorId, { op: 'agents' });
  assert(!JSON.stringify(before).includes('hidden'));
  await service.manage(claims, cmd);
  assert.equal(platform.writes, 1);
  assert.equal(entries[0].id, claims.jti);
  assert.deepEqual(entries[1].detail, {
    requestId: claims.jti,
    operation: 'agent.status',
    before: 'ACTIVE',
    status: 'DISABLED',
    outcome: 'applied',
    after: 'DISABLED',
  });
  await assert.rejects(service.manage({ ...claims, jti: randomUUID() }, cmd), status(409));
  assert.equal(platform.writes, 1);
  const skipped = fixture();
  skipped.db.auditLog.create = async () => {
    throw new Error('no intent');
  };
  await assert.rejects(skipped.service.manage(skipped.claims, cmd), status(503, 'RESOURCE_AUDIT_UNAVAILABLE'));
  assert.equal(skipped.platform.writes, 0);
  for (const outcome of ['lost', 'mismatch', 'incomplete', 'no-audit']) {
    const test = fixture();
    const submit = test.platform.setOpsAgentStatus.bind(test.platform);
    test.platform.setOpsAgentStatus = async (...args) => {
      const result = await submit(...args);
      if (outcome === 'lost') throw new Error('simulated response loss');
      if (outcome === 'mismatch') test.platform.row.statusUpdatedBy = randomUUID();
      if (outcome === 'incomplete') return {};
      if (outcome === 'no-audit')
        test.db.auditLog.create = async () => {
          throw new Error('lost completion record');
        };
      return result;
    };
    await assert.rejects(test.service.manage(test.claims, cmd), (error) => {
      assert(status(503, 'GOVERNANCE_OUTCOME_UNCONFIRMED')(error));
      assert.equal(error.getResponse().meta.requestId, test.claims.jti);
      return true;
    });
    assert.equal(test.platform.writes, 1);
    assert.equal(test.entries[0].id, test.claims.jti);
    if (outcome === 'no-audit') assert.equal(test.entries.length, 1);
    else assert.equal(test.entries[1].detail.outcome, 'unconfirmed');
  }
});

test('platform history projects only supported fields; missing before and after cannot be inferred from the requested value', async () => {
  const { service, db } = fixture();
  const row = {
    id: randomUUID(),
    realm: 'ops',
    at: new Date(),
    actorId,
    workspaceId: null,
    action: 'ops_agent.status',
    target: 'discovery.qualifier',
    detail: { status: 'DISABLED', reason: 'hidden', engineStatus: 200 },
  };
  db.auditLog.findMany = async () => [
    row,
    {
      ...row,
      id: randomUUID(),
      actorId: 'hidden@invalid.example',
      action: 'other.event',
      target: 'hidden',
      detail: { before: { status: 'ENABLED' }, private: 'hidden' },
    },
  ];
  const { items } = await service.read(actorId, { op: 'audit', query: {} });
  assert.equal(items[0].requested, 'DISABLED');
  assert.equal(items[0].outcome, 'accepted');
  assert(items.every((r) => r.before === null && r.after === null));
  assert(!JSON.stringify(items).includes('hidden'));
});

test('platform audit normalizes UUIDs only and keeps a stable database cutoff on every page', async () => {
  const { service, db, platform } = fixture();
  const reference = randomUUID();
  const q = governanceRead.parse({
    op: 'audit',
    query: { actorId: actorId.toUpperCase(), reference: reference.toUpperCase() },
  });
  assert.equal(q.query.actorId, actorId);
  assert.equal(q.query.reference, reference);
  assert.equal(governanceRead.parse({ op: 'audit', query: { reference: 'ID-Key' } }).query.reference, 'ID-Key');
  const clock = new Date('2026-05-04T08:00:00.000Z');
  db.$queryRaw = async () => [{ at: new Date(clock) }];
  const calls = [];
  db.auditLog.findMany = async (args) => {
    calls.push(args);
    return Array.from({ length: 51 }, () => ({
      id: randomUUID(),
      at: new Date(0),
      actorId,
      action: 'workspace.status',
      realm: 'ops',
      workspaceId: null,
      target: reference,
      detail: {},
    }));
  };
  const first = await service.read(actorId, q);
  assert.equal(first.next.asOf, clock.toISOString());
  clock.setTime(clock.getTime() + 8888);
  const second = await service.read(
    actorId,
    governanceRead.parse({ op: 'audit', query: { ...q.query, ...first.next } }),
  );
  assert.equal(second.next.asOf, first.next.asOf);
  for (const args of calls) assert.equal(args.where.AND[0].at.lt.toISOString(), first.next.asOf);
  platform.row.statusUpdatedBy = 'old maintenance note';
  const rows = await service.read(actorId, { op: 'agents' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].statusUpdatedBy, null);
  assert(!JSON.stringify(rows).includes('maintenance'));
});
