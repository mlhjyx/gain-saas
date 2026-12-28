import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { OpsController } from '../../apps/server/dist/ops/ops.controller.js';
import { OpsService } from '../../apps/server/dist/ops/ops.service.js';
import { OpsTemporalService } from '../../apps/server/dist/ops/ops-temporal.service.js';
import { OpsCampaignMetricsService } from '../../apps/server/dist/ops/ops-campaign-metrics.service.js';
import { OpsChannelsService } from '../../apps/server/dist/ops/ops-channels.service.js';
import { OpsSessionService, OPS_SESSION_COOKIE } from '../../apps/server/dist/ops/ops-session.service.js';
import { OpsWorkspacePurgePolicy } from '../../apps/server/dist/ops/ops-workspace-purge-policy.service.js';
import { GlobalHttpExceptionFilter } from '../../apps/server/dist/shared/http-exception.filter.js';
import { PrismaService } from '../../apps/server/dist/shared/prisma.service.js';

const api = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const { NestFactory } = api('@nestjs/core');
const engineOrigin = 'http://engine.example.invalid';
const retiredTypes = [
  'externalIntentSweepWorkflow',
  'contactWeeklyReportWorkflow',
  'backlogSweepWorkflow',
  'domainResolutionWorkflow',
  'recallAuditWorkflow',
];
const activeType = 'rawRetentionSweepWorkflow';

const readinessCases = [
  {
    name: 'ready engine ignores retired storage and renderer',
    status: 'ready',
    httpStatus: 200,
    components: {
      database: { status: 'ok' },
      storage: { status: 'retired', code: 'RETIRED_COMPONENT' },
      renderer: { status: 'retired', code: 'RETIRED_COMPONENT' },
    },
    failedComponents: [],
  },
  {
    name: 'legacy retirement markers are ignored while active component failures remain visible',
    status: 'not_ready',
    httpStatus: 503,
    components: {
      database: { status: 'failed', code: 'DATABASE_UNAVAILABLE' },
      storage: { status: 'not_proven', code: 'RETIRED_COMPONENT' },
      auth: { status: 'not_proven', code: 'AUTH_UNAVAILABLE' },
      queue: { status: 'not_proven' },
    },
    failedComponents: [
      { name: 'database', status: 'failed' },
      { name: 'auth', status: 'not_proven' },
      { name: 'queue', status: 'not_proven' },
    ],
  },
];

for (const { name, status, httpStatus, components, failedComponents } of readinessCases) {
  test(name, async (t) => {
    t.mock.method(globalThis, 'fetch', async (url) => {
      assert.equal(url, `${engineOrigin}/api/v1/health/ready`);
      return Response.json({ status, components }, { status: httpStatus });
    });
    const database = {
      ready: async () => true,
      db: { health: async () => ({}), query: async () => [] },
    };
    const service = new OpsService({ ENGINE_ORIGIN: engineOrigin }, database, { health: async () => true });
    assert.deepEqual((await service.overview()).engine, {
      reachable: true, httpStatus, ready: status === 'ready', failedComponents,
    });
  });
}

test('Ops Schedule routes block retired actions and preserve cleanup and active scheduling', async (t) => {
  const retiredSchedules = retiredTypes.map((type, index) => [`retired-${index}`, type]);
  const existingActive = ['existing-active', 'sanctionsRefreshWorkflow'];
  const stored = new Map([...retiredSchedules, existingActive]);
  const calls = [];
  const auditActions = [];
  const temporal = new OpsTemporalService({});
  t.mock.method(temporal, 'getClient', async () => ({
    schedule: {
      async create(input) {
        assert.equal(input.action.taskQueue, 'understanding');
        assert.deepEqual(input.spec.intervals, [{ every: 60_000 }]);
        calls.push(['create', input.scheduleId]);
        stored.set(input.scheduleId, input.action.workflowType);
      },
      async *list() {
        for (const scheduleId of stored.keys()) yield { scheduleId };
      },
      getHandle(id) {
        return {
          async describe() {
            calls.push(['describe', id]);
            assert.ok(stored.has(id));
            return { action: { workflowType: stored.get(id) }, spec: {}, state: { paused: true } };
          },
          async pause() { calls.push(['pause', id]); },
          async unpause() { calls.push(['unpause', id]); },
          async trigger() { calls.push(['trigger', id]); },
          async delete() { calls.push(['delete', id]); stored.delete(id); },
        };
      },
    },
  }));

  const operator = { id: 'ops-test', email: 'ops@example.invalid', status: 'active' };
  const prisma = { opsUser: { findUnique: async () => operator } };
  const sessions = { verify: async (cookie) => cookie === 'ops-fixture' ? { opsUserId: operator.id } : null };
  const audit = { record: async ({ action, target }) => auditActions.push([action, target]) };
  class TestModule {}
  const app = await NestFactory.create({
    module: TestModule,
    controllers: [OpsController],
    providers: [
      { provide: OpsService, useValue: new OpsService({}, {}, temporal, audit) },
      { provide: OpsChannelsService, useValue: {} },
      { provide: OpsCampaignMetricsService, useValue: {} },
      { provide: OpsWorkspacePurgePolicy, useValue: {} },
      { provide: OpsSessionService, useValue: sessions },
      { provide: PrismaService, useValue: prisma },
    ],
  }, { logger: false, abortOnError: false });
  t.after(() => app.close());
  app.use(api('cookie-parser')());
  app.useGlobalFilters(new GlobalHttpExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const base = `${await app.getUrl()}/api/ops/schedules`;
  const request = (path, method, body) => fetch(`${base}${path}`, {
    method,
    headers: { Cookie: `${OPS_SESSION_COOKIE}=ops-fixture`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const listing = await request('', 'GET');
  assert.equal(listing.status, 200);
  const { schedules, workflowWhitelist } = await listing.json();
  assert.deepEqual(schedules.map(({ id, workflowType }) => [id, workflowType]), [...stored]);
  assert.deepEqual(workflowWhitelist.map(({ type }) => type), [activeType]);
  calls.length = 0;

  const create = (workflowType) => request('', 'POST', { scheduleId: 'create-test', workflowType, intervalMinutes: 1 });
  for (const workflowType of retiredTypes) {
    const response = await create(workflowType);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'VALIDATION');
  }
  assert.deepEqual(calls, []);

  for (const [id, workflowType] of retiredSchedules) {
    for (const action of ['unpause', 'trigger']) {
      const response = await request(`/${id}/${action}`, 'POST', {});
      assert.equal(response.status, 409);
      const body = await response.json();
      assert.equal(body.error.code, 'SCHEDULE_WORKFLOW_RETIRED');
      assert.ok(body.meta.opsDetail.includes(workflowType));
    }
    assert.deepEqual(calls.splice(0), [['describe', id], ['describe', id]]);
    assert.equal((await request(`/${id}/pause`, 'POST', {})).status, 200);
    assert.equal((await request(`/${id}`, 'DELETE')).status, 200);
    assert.deepEqual(calls.splice(0), [['pause', id], ['delete', id]]);
    assert.deepEqual(auditActions.splice(0), [['schedule.pause', id], ['schedule.delete', id]]);
  }
  assert.deepEqual([...stored], [existingActive]);

  const [activeId] = existingActive;
  assert.equal((await request(`/${activeId}/unpause`, 'POST', {})).status, 200);
  assert.equal((await request(`/${activeId}/trigger`, 'POST', {})).status, 200);
  assert.deepEqual(calls.splice(0), [
    ['describe', activeId], ['unpause', activeId], ['describe', activeId], ['trigger', activeId],
  ]);
  assert.deepEqual(auditActions.splice(0), [['schedule.unpause', activeId], ['schedule.trigger', activeId]]);

  assert.equal((await create(activeType)).status, 201);
  assert.equal(stored.get('create-test'), activeType);
  assert.equal((await request('/create-test/unpause', 'POST', {})).status, 200);
  assert.equal((await request('/create-test/trigger', 'POST', {})).status, 200);
  assert.deepEqual(calls, [
    ['create', 'create-test'], ['describe', 'create-test'], ['unpause', 'create-test'],
    ['describe', 'create-test'], ['trigger', 'create-test'],
  ]);
  assert.deepEqual(auditActions, [
    ['schedule.create', 'create-test'], ['schedule.unpause', 'create-test'], ['schedule.trigger', 'create-test'],
  ]);
});
