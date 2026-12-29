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
const { NamespaceNotFoundError, ScheduleNotFoundError, ServiceError } = api('@temporalio/client');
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
  {
    name: 'malformed readiness components do not hide valid failures',
    status: 'not_ready',
    httpStatus: 503,
    components: {
      nullEntry: null,
      scalarEntry: 'failed',
      invalidStatus: { status: true },
      invalidCode: { status: 'not_proven', code: 123 },
      failedWithRetiredCode: { status: 'failed', code: 'RETIRED_COMPONENT' },
    },
    failedComponents: [
      { name: 'invalidCode', status: 'not_proven' },
      { name: 'failedWithRetiredCode', status: 'failed' },
    ],
  },
  {
    name: 'array-valued readiness components are ignored',
    status: 'not_ready',
    httpStatus: 503,
    components: [{ status: 'failed' }],
    failedComponents: [],
  },
  {
    name: 'scalar readiness components are ignored',
    status: 'not_ready',
    httpStatus: 503,
    components: 'failed',
    failedComponents: [],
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
  const reset = t.mock.method(temporal, 'reset');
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
        const record = (action) => {
          calls.push([action, id]);
          if (!stored.has(id)) throw new ScheduleNotFoundError('Schedule not found', id);
        };
        return {
          async describe() {
            record('describe');
            return { action: { workflowType: stored.get(id) }, spec: {}, state: { paused: true } };
          },
          async pause() { record('pause'); },
          async unpause() { record('unpause'); },
          async trigger() { record('trigger'); },
          async delete() { record('delete'); stored.delete(id); },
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
  const request = (path, method, body, language = 'zh-CN') => fetch(`${base}${path}`, {
    method,
    headers: {
      Cookie: `${OPS_SESSION_COOKIE}=ops-fixture`,
      'Content-Type': 'application/json',
      'Accept-Language': language,
    },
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
    for (const [action, language, userCopy] of [
      ['unpause', 'zh-CN', {
        title: '调度绑定的工作流已退役',
        why: '此调度无法恢复或触发。',
        next: '如需清理，请暂停或删除此调度。',
      }],
      ['trigger', 'en', {
        title: 'This schedule is bound to a retired workflow',
        why: 'This schedule cannot be resumed or triggered.',
        next: 'Pause or delete this schedule to clean it up.',
      }],
    ]) {
      const response = await request(`/${id}/${action}`, 'POST', {}, language);
      assert.equal(response.status, 409);
      const body = await response.json();
      assert.equal(body.error.code, 'SCHEDULE_WORKFLOW_RETIRED');
      assert.equal(body.error.message, userCopy.title);
      assert.deepEqual(body.error.userCopy, userCopy);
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
  calls.length = 0;
  auditActions.length = 0;

  await t.test('missing schedules return 404 without resetting or retrying', async () => {
    for (const [path, method, operation] of [
      ['/missing/unpause', 'POST', 'describe'],
      ['/missing/trigger', 'POST', 'describe'],
      ['/missing/pause', 'POST', 'pause'],
      ['/missing', 'DELETE', 'delete'],
    ]) {
      const response = await request(path, method, method === 'POST' ? {} : undefined);
      assert.equal(response.status, 404);
      assert.equal((await response.json()).error.code, 'NOT_FOUND');
      assert.deepEqual(calls.splice(0), [[operation, 'missing']]);
    }
    assert.equal(reset.mock.callCount(), 0);
    assert.deepEqual(auditActions, []);
  });

  await t.test('a schedule deleted after describe returns 404 without retrying trigger', async (t) => {
    const describe = t.mock.fn(async () => ({ action: { workflowType: activeType } }));
    const trigger = t.mock.fn(async () => { throw new ScheduleNotFoundError('Schedule not found', 'deleted'); });
    t.mock.method(temporal, 'handle', () => ({ describe, trigger }));
    const response = await request('/deleted/trigger', 'POST', {});
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, 'NOT_FOUND');
    assert.equal(reset.mock.callCount(), 0);
    assert.equal(describe.mock.callCount(), 1);
    assert.equal(trigger.mock.callCount(), 1);
    assert.deepEqual(auditActions, []);
  });

  await t.test('missing or invalid workflow types block resume and trigger', async () => {
    const actionCases = [
      ['unpause', 'zh-CN', {
        title: '无法确认调度绑定的工作流',
        why: '缺少有效的工作流类型，无法恢复或触发此调度。',
        next: '请核对 Temporal 中的调度配置。如需清理，请暂停或删除此调度。',
      }],
      ['trigger', 'en', {
        title: 'The schedule workflow could not be identified',
        why: 'A valid workflow type is required to resume or trigger this schedule.',
        next: 'Check the schedule configuration in Temporal. Pause or delete this schedule to clean it up.',
      }],
    ];
    for (const workflowType of [undefined, null, 123, '', '  ']) {
      stored.set('invalid-description', workflowType);
      for (const [action, language, userCopy] of actionCases) {
        const response = await request(`/invalid-description/${action}`, 'POST', {}, language);
        assert.equal(response.status, 409);
        const { error } = await response.json();
        assert.equal(error.code, 'SCHEDULE_WORKFLOW_TYPE_UNAVAILABLE');
        assert.equal(error.message, userCopy.title);
        assert.deepEqual(error.userCopy, userCopy);
        assert.deepEqual(calls.splice(0), [['describe', 'invalid-description']]);
      }
    }
    assert.equal(reset.mock.callCount(), 0);
    assert.deepEqual(auditActions, []);
  });

  await t.test('a missing Temporal namespace returns 503 without reconnecting', async (t) => {
    const describe = t.mock.fn(async () => { throw new NamespaceNotFoundError('ops-test-namespace'); });
    const unpause = t.mock.fn();
    t.mock.method(temporal, 'handle', () => ({ describe, unpause }));
    const response = await request('/unavailable/unpause', 'POST', {});
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, 'TEMPORAL_UNAVAILABLE');
    assert.equal(reset.mock.callCount(), 0);
    assert.equal(describe.mock.callCount(), 1);
    assert.equal(unpause.mock.callCount(), 0);
  });

  await t.test('a Temporal communication failure returns 503 after one retry', async (t) => {
    const describe = t.mock.fn(async () => { throw new ServiceError('Temporal connection lost'); });
    const trigger = t.mock.fn();
    t.mock.method(temporal, 'handle', () => ({ describe, trigger }));
    const response = await request('/unavailable/trigger', 'POST', {});
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, 'TEMPORAL_UNAVAILABLE');
    assert.equal(reset.mock.callCount(), 1);
    assert.equal(describe.mock.callCount(), 2);
    assert.equal(trigger.mock.callCount(), 0);
    assert.deepEqual(auditActions, []);
  });

  await t.test('a lost describe reply can be retried before sending a single trigger', async (t) => {
    const describe = t.mock.fn(async () => ({ action: { workflowType: activeType } }));
    describe.mock.mockImplementationOnce(async () => {
      throw new ServiceError('Temporal connection lost');
    });
    const trigger = t.mock.fn(async () => {});
    t.mock.method(temporal, 'handle', () => ({ describe, trigger }));
    const response = await request('/describe-retry/trigger', 'POST', {});
    assert.equal(response.status, 200);
    assert.equal(describe.mock.callCount(), 2);
    assert.equal(trigger.mock.callCount(), 1);
    assert.deepEqual(auditActions.splice(0), [['schedule.trigger', 'describe-retry']]);
  });

  await t.test('a trigger accepted by Temporal with a lost reply returns 503 without resending', async (t) => {
    const describe = t.mock.fn(async () => ({ action: { workflowType: activeType } }));
    let accepted = 0;
    const trigger = t.mock.fn(async () => {
      accepted += 1;
      if (accepted === 1) throw new ServiceError('Temporal reply lost after acceptance');
    });
    t.mock.method(temporal, 'handle', () => ({ describe, trigger }));
    const response = await request('/trigger-reply-lost/trigger', 'POST', {});
    assert.equal(accepted, 1);
    assert.equal(describe.mock.callCount(), 1);
    assert.equal(trigger.mock.callCount(), 1);
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.error.code, 'SCHEDULE_TRIGGER_UNCONFIRMED');
    assert.match(body.meta.opsDetail, /先查看执行记录/);
    assert.deepEqual(auditActions, []);
  });
});
