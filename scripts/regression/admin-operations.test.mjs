import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import test from 'node:test';
import { AdminAccessService } from '../../apps/server/dist/admin/access.service.js';
import { AdminOperationsService } from '../../apps/server/dist/admin/operations.service.js';
import { AdminBridgeOperationsService } from '../../apps/server/dist/admin-bridge/admin-bridge-operations.service.js';
import {
  operationsRead,
  operationsExport,
  operationsWrite,
  operationsTarget,
} from '../../apps/server/dist/shared/admin-operations.js';
import { OpsService } from '../../apps/server/dist/ops/ops.service.js';
import { OpsExportThrottle } from '../../apps/server/dist/ops/ops-export-throttle.js';
import { OpsAlertsService } from '../../apps/server/dist/ops/ops-alerts.service.js';
import { AuditService } from '../../apps/server/dist/shared/audit.service.js';

const actorId = randomUUID(),
  workspaceId = randomUUID();
const status = (number) => (error) => error.getStatus?.() === number;
test('operations uses explicit platform grants and never upgrades a previously issued session', async () => {
  const expires = new Date(Date.now() + 120000);
  const identity = {
    operator_revision: randomUUID(),
    identity_revision: randomUUID(),
    expires_at: expires,
    email: 'example@example.invalid',
  };
  const platform = { ...identity, role: 'super_admin' };
  const tx = {
    async $executeRaw() {
      return 1;
    },
    async $queryRaw(sql) {
      const q = sql.join('?');
      if (q.includes('admin_session')) return [{ expires_at: expires }];
      if (q.includes('admin_locked_grants')) return [];
      if (q.includes('admin_intake_actor')) return [{ ...identity, role: 'handler' }];
      if (q.includes('admin_platform_actor')) return [platform];
      throw new Error('Unknown query');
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
        'platform.governance.read',
        'platform.governance.manage',
      ],
      expires,
    ],
    ['intake.initial.direct'],
  ];
  const stored = createHash('sha256')
    .update(JSON.stringify(['admin-roles-v2', before]))
    .digest('hex');
  const active = await access.current(tx, actorId);
  assert.equal(active.preOperationsIntakeVersion, stored);
  assert.notEqual(active.version, stored);
  const invoked = [];
  const api = new AdminOperationsService({ $transaction: (fn) => fn(tx) }, access, {
    async request(v) {
      invoked.push(v);
      return { data: [] };
    },
  });
  const actor = { opsUserId: actorId, authorizationVersion: stored, sessionId: randomUUID() };
  const search = { op: 'users', query: { q: 'demo@example.invalid' } };
  const download = { kind: 'leads', query: { workspaceId } };
  await assert.rejects(api.read(actor, search), status(401));
  await assert.rejects(api.download(actor, download), status(401));
  actor.authorizationVersion = active.version;
  await api.read(actor, search);
  await api.download(actor, download);
  assert.deepEqual(
    invoked.map((r) => [r.action, r.actorId, r.method, r.path, r.body]),
    [
      ['operations.read', actorId, 'POST', '/api/internal/admin-bridge/ops/operations/read', search],
      ['operations.export', actorId, 'POST', '/api/internal/admin-bridge/ops/operations/export', download],
    ],
  );
  const changes = [
    {
      op: 'account',
      userId: randomUUID(),
      input: { status: 'disabled', expectedStatus: 'active', expectedUpdatedAt: new Date().toISOString() },
    },
    {
      op: 'classify',
      workspaceId,
      input: { class: 'live', expectedClass: 'unclassified', expectedVersion: 0, reasonCode: 'verified_business' },
    },
    {
      op: 'replay',
      workspaceId,
      eventId: randomUUID(),
      input: {
        operationKey: randomUUID(),
        expectedGeneration: 0,
        reason: 'PARSER_RELEASED',
        ticketRef: 'CASE-08',
        repairVersion: 'passthrough-v1',
      },
    },
  ];
  for (const cmd of changes) {
    cmd.input.confirmation = { ...operationsTarget(cmd), confirmed: true };
    assert(operationsWrite.safeParse(cmd).success);
    assert(!operationsWrite.safeParse({ ...cmd, actorId }).success);
    assert(!operationsWrite.safeParse({ ...cmd, input: { ...cmd.input, actorId } }).success);
    await assert.rejects(api.manage({ ...actor, authorizationVersion: stored }, cmd), status(401));
    for (const field of ['targetId', 'targetLabel', 'consequence', 'confirmed']) {
      const wrong = structuredClone(cmd);
      wrong.input.confirmation[field] = field === 'confirmed' ? false : 'another target';
      await assert.rejects(api.manage(actor, wrong), status(400));
    }
    assert.equal(invoked.length, 2);
  }
  const mismatch = structuredClone(changes[2]);
  mismatch.workspaceId = randomUUID();
  await assert.rejects(api.manage(actor, mismatch), status(400));
  const otherGeneration = structuredClone(changes[2]);
  otherGeneration.input.expectedGeneration++;
  await assert.rejects(api.manage(actor, otherGeneration), status(400));
  const otherClass = structuredClone(changes[1]);
  otherClass.input.class = 'demo';
  await assert.rejects(api.manage(actor, otherClass), status(400));
  assert.equal(invoked.length, 2);
  platform.role = 'ops_support';
  const changed = await access.current(tx, actorId);
  assert.notEqual(changed.preOperationsIntakeVersion, stored);
  actor.authorizationVersion = changed.version;
  await assert.rejects(api.read(actor, search), status(403));
  await assert.rejects(api.download(actor, download), status(403));
  for (const cmd of changes) await assert.rejects(api.manage(actor, cmd), status(403));
  assert.equal(invoked.length, 2);
});

test('a receipt for another event, another generation, or a mismatched account cannot confirm a change', async () => {
  let row;
  const calls = [];
  const svc = new AdminOperationsService(
    { $transaction: (fn) => fn({}) },
    {
      requirePlatformHighRisk: async (_tx, _actor, action) => {
        calls.push(action);
      },
    },
    { request: async () => ({ data: row }) },
  );
  const actor = { opsUserId: actorId };
  const cmd = {
    op: 'replay',
    workspaceId,
    eventId: randomUUID(),
    input: {
      operationKey: randomUUID(),
      expectedGeneration: 3,
      reason: 'PARSER_RELEASED',
      ticketRef: 'CASE-08',
      repairVersion: 'passthrough-v1',
    },
  };
  cmd.input.confirmation = { ...operationsTarget(cmd), confirmed: true };
  const receipt = {
    id: randomUUID(),
    auditId: randomUUID(),
    eventId: cmd.eventId,
    status: 'QUEUED',
    fromGeneration: 3,
    toGeneration: 4,
  };
  for (const changed of [
    { id: null },
    { auditId: null },
    { eventId: randomUUID() },
    { fromGeneration: 2 },
    { toGeneration: 3 },
    { status: 'UNKNOWN' },
  ]) {
    row = { ...receipt, ...changed };
    await assert.rejects(svc.manage(actor, cmd), status(502));
  }
  row = receipt;
  assert.equal((await svc.manage(actor, cmd)).data.status, 'QUEUED');
  assert(calls.every((c) => c === 'platform.operations.replay'));
  const disable = {
    op: 'account',
    userId: randomUUID(),
    input: { status: 'disabled', expectedStatus: 'active', expectedUpdatedAt: new Date().toISOString() },
  };
  disable.input.confirmation = { ...operationsTarget(disable), confirmed: true };
  row = { id: randomUUID(), auditId: randomUUID(), status: 'disabled' };
  await assert.rejects(svc.manage(actor, disable), status(502));
  assert.equal(calls.at(-1), 'platform.operations.account');
});

test('operation and export commands reject writes, ambiguous filters, missing scope, and actor overrides', () => {
  for (const cmd of [
    { op: 'event.replay', workspaceId, eventId: randomUUID() },
    { op: 'users', query: { q: 't', actorId } },
    { op: 'users', query: { q: 'test\nother' } },
    { op: 'followup-class', workspaceId, dataClass: 'live' },
    { op: 'overview', query: { workspaceId } },
    { op: 'fetches', query: { limit: '500' } },
    { op: 'traces', workspaceId, query: { status: ['ERROR', 'OK'] } },
    { op: 'campaign-metrics', query: { workspaceId: '' } },
    { op: 'campaign-plan-recoveries', workspaceId, query: { jobId: randomUUID(), after: randomUUID() } },
  ])
    assert(!operationsRead.safeParse(cmd).success);
  for (const cmd of [
    { kind: 'leads', query: {} },
    { kind: 'leads', query: { workspaceId, actorId } },
    { kind: 'entities', query: { search: 'x'.repeat(201) } },
    { kind: 'entities', query: { sourceId: '11111111-1111-9111-8111-111111111111' } },
    { kind: 'fetches', query: { status: 'not-a-status' } },
    { kind: 'sources', query: { workspaceId } },
    { kind: 'traces', query: { workspaceId } },
  ])
    assert(!operationsExport.safeParse(cmd).success);
  const parsed = operationsRead.parse({ op: 'changes', query: { type: 'ADDED', limit: '200' } });
  assert.equal(parsed.query.limit, 200);
  assert.deepEqual(operationsRead.parse(parsed), parsed);
});

function bridgeFixture(status = 'ACTIVE', statusNote = null) {
  const db = {
    withWorkspace: async (id, fn) => {
      assert.equal(id, workspaceId);
      return fn({ workspace: { findUnique: async () => (status ? { id, status, statusNote } : null) } });
    },
  };
  const ops = { exportLeads: async () => assert.fail('no export for an unavailable workspace') };
  const metrics = { campaignMetrics: async (args) => args };
  return new AdminBridgeOperationsService(db, ops, {}, metrics);
}
test('missing or purged workspaces do not reach a data query and campaign windows use the original bounds', async () => {
  const existing = bridgeFixture();
  for (const service of [bridgeFixture(null), bridgeFixture('ARCHIVED', 'PURGED')]) {
    await assert.rejects(service.read(actorId, { op: 'campaign-metrics', query: { workspaceId } }), status(404));
    await assert.rejects(service.download(actorId, { kind: 'leads', query: { workspaceId } }), status(404));
    await assert.rejects(
      service.manage(actorId, {
        op: 'classify',
        workspaceId,
        input: { class: 'live', expectedClass: 'unclassified', expectedVersion: 0, reasonCode: 'verified_business' },
      }),
      status(404),
    );
  }
  const read = (query) => existing.read(actorId, { op: 'campaign-metrics', query });
  const from = '2026-01-01T00:00:00Z',
    to = '2027-01-01T00:00:00Z';
  assert.equal((await read({ from, to, workspaceId })).workspaceId, workspaceId);
  const global = await read({ to });
  assert.equal(+global.to - +global.from, 28 * 86_400_000);
  assert(!('workspaceId' in global));
  for (const query of [
    { from, to: from },
    { from: to, to: from },
    { from, to: '2027-01-01T00:00:00.001Z' },
  ])
    await assert.rejects(read(query), status(400));
});

function exporter(query, record, limit = 20) {
  const audit = new AuditService({ auditLog: { create: async ({ data }) => record(data) } });
  return new OpsService(
    { OPS_EXPORT_HOURLY_LIMIT: limit },
    { db: { query } },
    null,
    audit,
    null,
    new OpsExportThrottle(limit),
  );
}
test('admin downloads retain the legacy selection and per-actor throttle but omit arbitrary text and settings', async () => {
  const logs = [];
  const records = [
    {
      source_key: 'one',
      label: ' =Line',
      cadence: { kind: 'fixed', everyMs: 76000, extra: 'private' },
      error: 'raw details',
    },
  ];
  const service = exporter(
    async (sql) => {
      assert.match(sql, /LIMIT 5000/);
      return records;
    },
    (x) => logs.push(x),
    3,
  );
  const old = await service.exportSources(actorId);
  assert(old.csv.includes('private'));
  assert(!('atRowLimit' in old));
  const res = await service.exportSources(actorId, 'PAUSED', true);
  assert(res.csv.startsWith('\uFEFF'));
  assert(res.csv.includes("' =Line"));
  assert(!res.csv.includes('private'));
  assert.equal(records[0].label, ' =Line');
  const fetches = await service.exportFetches(actorId, 'FAILED', true);
  assert(!fetches.csv.includes('raw details'));
  assert(fetches.csv.includes('抓取失败'));
  await assert.rejects(service.exportEntities(actorId, undefined, 'private', true), status(429));
  await service.exportEntities(randomUUID(), undefined, 'private', true);
  assert.equal(logs.length, 4);
  assert.equal(logs.at(-1).detail.filters.search, true);
  assert(!JSON.stringify(logs).includes('private'));
});
test('admin downloads fail closed if persistence of their mandatory audit fails, legacy compatibility is retained', async () => {
  const service = exporter(
    async () => [],
    () => {
      throw new Error('audit down');
    },
  );
  await assert.rejects(service.exportSources(actorId, 'ACTIVE', true), status(503));
  assert((await service.exportSources(actorId)).csv.startsWith('\uFEFF'));
});

test('the independent console flags a report that reaches its row limit without counting embedded newlines', async () => {
  const calls = [];
  let count = 4999;
  const service = exporter(
    async () => Array.from({ length: count }, () => ({ source_key: 'sample', label: 'Two\nlines' })),
    (x) => calls.push(x),
  );
  assert.equal((await service.exportSources(actorId, undefined, true)).atRowLimit, false);
  count++;
  assert.equal((await service.exportSources(actorId, undefined, true)).atRowLimit, true);
  assert.deepEqual(
    calls.map((x) => x.detail.truncated),
    [false, true],
  );
});

test('healthy engine metrics cannot imply that every business queue was inspected', async () => {
  const db = {
    workspace: { findMany: async () => [{ id: workspaceId }] },
    withWorkspace: async () => {
      throw new Error('fixture');
    },
  };
  const pg = {
    db: {
      query: async (sql) =>
        sql.includes('runtime_process_lease')
          ? ['WORKER', 'API'].map((role) => ({ role, last_seen_at: new Date() }))
          : [],
      hasOwnerPool: true,
      ownerRead: async (stmt) => (stmt === 'outbox.dead_alerts' ? [{ n: 0 }] : []),
    },
  };
  const service = new OpsAlertsService({}, db, pg);
  service.probeEngineReady = async () => ({ ok: true });
  const bridge = new AdminBridgeOperationsService(db, {}, service);
  const result = await bridge.read(actorId, { op: 'alerts' });
  const state = result.alerts.find((item) => item.code === 'RUNTIME_ENGINE_AND_QUEUES');
  assert.equal(state.severity, 'OK');
  assert.match(state.summary, /无法判断外发积压/);
  pg.db.ownerRead = async (stmt) => (stmt === 'outbox.dead_alerts' ? [{ n: 2 }] : []);
  const incomplete = await bridge.read(actorId, { op: 'alerts' });
  const warning = incomplete.alerts.find((item) => item.code === 'RUNTIME_ENGINE_AND_QUEUES');
  assert.equal(warning.severity, 'WARN');
  assert.equal(incomplete.coverage.successful, 0);
  assert.match(warning.summary, /2 条 DEAD/);
  assert.match(warning.summary, /无法判断外发积压/);
  pg.db.hasOwnerPool = false;
  db.workspace.findMany = async () => [];
  assert.equal((await bridge.read(actorId, { op: 'alerts' })).coverage.unavailable, true);
});

test('partial alert sampling is explicit and unreachable engine details do not leave the operations service', async () => {
  const db = {
    workspace: { findMany: async () => [{ id: workspaceId }] },
    withWorkspace: async () => {
      throw new Error('private');
    },
  };
  const service = new OpsAlertsService({}, db, { db: { query: async () => [], hasOwnerPool: false } });
  service.probeEngineReady = async () => ({ ok: false, error: 'private' });
  const bridge = new AdminBridgeOperationsService(db, {}, service);
  const report = await bridge.read(actorId, { op: 'alerts' });
  assert.deepEqual(report.coverage, { successful: 0, unavailable: true, atLimit: false });
  assert(!JSON.stringify(report).includes('private'));
  assert(report.alerts.some((x) => x.summary.includes('没有可用的企业样本')));
  assert(report.alerts.some((x) => x.summary.includes('引擎未就绪')));
  const original = await service.evaluate();
  assert(!('coverage' in original));
  assert(original.alerts.some((x) => x.summary.includes('private')));
});
