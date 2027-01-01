import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { api, createEmployeeFixture, dispatchMigrations, migration } from './employee-postgres-fixture.mjs';

const { engineDigest, frozenRequest } = api('./dist/bff/discovery-dispatch-state.js');
const { canonicalExecuteBody } = api('./dist/bff/routes.js');
const { parseDiscoveryDeliveryTarget, sourceDeliveryTarget } = api('./dist/bff/discovery-fee-more.js');
const db = createEmployeeFixture();
const targets = [3, 5, 10, 20, 50, 100, 200, 500, 'all'];

test('Step 2B query and write limits exclude historical targets', () => {
  for (const deliveryTarget of targets) {
    assert.equal(parseDiscoveryDeliveryTarget(String(deliveryTarget)), deliveryTarget);
    assert.deepEqual(canonicalExecuteBody({ deliveryTarget }), { deliveryTarget });
  }
  for (const deliveryTarget of [0, -1, 7, 999, 1000, '03', 'ALL', null, '']) {
    assert.throws(() => parseDiscoveryDeliveryTarget(deliveryTarget));
    assert.throws(() => canonicalExecuteBody({ deliveryTarget }));
  }
  assert.equal(sourceDeliveryTarget({ body: { deliveryTarget: 1000 } }, { deliveryTarget: 1000 }), 1000);
});

test('Step 2B frozen bytes match Backend v1 and canonical-v2 reference vectors', () => {
  const id = n => 'eeeeeeee-aaaa-4000-8000-' + String(n).padStart(12, '0');
  const base = { attemptId: id(8), taskRef: { taskId: id(9), taskRunId: id(10) },
    manufacturerNetworkRevision: 'manufacturer-network/v2' };
  const vectors = [
    [{}, 'aef8dfe35fd994855cde0d5d2351808de5978e03b43940e9bea6f72c2ae62262'],
    [{ deliveryTarget: 1000, resumeRunId: id(42) }, 'dd89455cc8b3e8de61b01570d306c5422ace04f9764649e8ac43c1ba5ef41ee0'],
    [{ deliveryTarget: 5, resumeRunId: id(42), deliveryMode: 'SMALL_BATCH_PILOT', mandateVersion: 1 },
      '48a43723ad1a4144b1ada1fd9dcea9f99c676a0d7d2a5b0adc01cae250c0bba8'],
    [{ deliveryMode: 'STANDARD' }, 'e5095329633794f2be1c997b268186d481d2475a97f413dfd72cd37e4a17ff08'],
    [{ mandateVersion: 1 }, '4d9b28a81acf48adf6fe166a712e524fe98aaaad1eeef849dc68366db668018e'],
  ];
  for (const [options, engineRequestSha256] of vectors) {
    const body = { ...base, ...options };
    const dispatchSnapshot = { workspaceId: id(1), requestedBy: id(2), planId: id(3), body };
    assert.equal(engineDigest(id(1), id(2), id(3), body), engineRequestSha256);
    assert.deepEqual(frozenRequest({ dispatchSnapshot, engineRequestSha256 }), dispatchSnapshot);
    for (const change of [{ mandateVersion: 2 }, { deliveryMode: 'MANDATE_BOUND' }, { deliveryTarget: 20 }, { resumeRunId: id(43) }]) {
      assert.throws(() => frozenRequest({ dispatchSnapshot: { ...dispatchSnapshot, body: { ...body, ...change } },
        engineRequestSha256 }), /DISPATCH_SNAPSHOT_INVALID/);
    }
  }
});

test('Step 2B migrate baseline including 1000, validate v4 before retiring v3 and enforce new writes', async () => {
  const { owner, app } = await db.prepareDatabase(dispatchMigrations[0]);
  const { wang: { workspaceId, userId: requestedBy }, wang } = await db.company();
  const taskId = await db.addTask(wang);
  let attempt = 0;
  function insert(options) {
    const id = randomUUID(), planId = randomUUID(), attemptKey = randomUUID();
    const body = { taskRef: { taskId, taskRunId: id }, attemptId: attemptKey, ...options };
    return app.withWorkspace(workspaceId, tx => tx.taskRun.create({ data: {
      id, planId, taskId, workspaceId, requestedBy, attemptKey, attempt: ++attempt,
      dispatchState: 'CONFIRMED', engineRunId: randomUUID(),
      dispatchSnapshot: { workspaceId, requestedBy, planId, body },
      engineRequestSha256: engineDigest(workspaceId, requestedBy, planId, body),
    } }));
  }
  const prior = await insert({ deliveryTarget: 1000 });
  const constraints = () => db.query("SELECT conname,convalidated FROM pg_constraint WHERE conrelid='task_run'::regclass AND conname IN ('task_run_dispatch_shape_v3','task_run_dispatch_shape_v4') ORDER BY conname");
  await owner.query(migration(dispatchMigrations[0]));
  assert.deepEqual(await constraints(), [{ conname: 'task_run_dispatch_shape_v3', convalidated: true },
    { conname: 'task_run_dispatch_shape_v4', convalidated: false }]);
  await assert.rejects(insert({ deliveryTarget: 3 }), /task_run_dispatch_shape_v3/);
  await owner.query(migration(dispatchMigrations[1]));
  assert.deepEqual(await constraints(), [{ conname: 'task_run_dispatch_shape_v4', convalidated: true }]);
  const retained = await app.withWorkspace(workspaceId, tx => tx.taskRun.findUniqueOrThrow({ where: { id: prior.id } }));
  assert.equal(frozenRequest(retained).body.deliveryTarget, 1000);
  for (const deliveryTarget of targets) {
    const saved = await insert({ deliveryTarget, deliveryMode: 'SMALL_BATCH_PILOT', mandateVersion: 1 });
    assert.equal(frozenRequest(saved).body.deliveryTarget, deliveryTarget);
  }
  for (const patch of [...[0, -1, 7, 999, '3', null].map(deliveryTarget => ({ deliveryTarget })),
    { deliveryMode: 'other' }, { deliveryMode: null }, { mandateVersion: '1' }, { mandateVersion: 0 },
    { mandateVersion: 2147483648 }, { mandateVersion: 1.2 }, { resumeRunId: 'bad' }, { attemptId: randomUUID() },
    { confirmationId: randomUUID() }, { replacementKind: 'CONTINUATION' }]) {
    await assert.rejects(insert(patch), /task_run_dispatch_shape_v4/);
  }
});
