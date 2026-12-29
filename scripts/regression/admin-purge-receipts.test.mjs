import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { OpsWorkspacePurgeService } from '../../apps/server/dist/ops/ops-workspace-purge.service.js';

function fixture(t) {
  const workspaceId = randomUUID(),
    requestedBy = randomUUID(),
    engineId = randomUUID();
  const idempotencyKey = 'purge-' + workspaceId;
  let reply,
    status = 202;
  const calls = [],
    writes = [];
  const row = {
    id: randomUUID(),
    workspaceId,
    requestedBy,
    idempotencyKey,
    enginePurgeReceiptId: engineId,
    enginePurgeStatus: 'PENDING',
    status: 'COMPLETED',
    updatedAt: new Date(),
    startedAt: new Date(),
    completedAt: new Date(),
    deletedCounts: {},
    revokedSessions: 1,
  };
  const original = { id: engineId, workspaceId, idempotencyKey, requestedBy, status: 'PENDING' };
  const persisted = {
    findFirst: async () => ({ ...row }),
    findUniqueOrThrow: async () => ({ ...row }),
    update: async ({ data }) => {
      writes.push(data);
      return Object.assign(row, data);
    },
    updateMany: async ({ data, where }) => {
      if (where.enginePurgeStatus !== row.enginePurgeStatus) return { count: 0 };
      writes.push(data);
      Object.assign(row, data);
      return { count: 1 };
    },
  };
  const db = {
    withWorkspace: async (id, fn) => {
      assert.equal(id, workspaceId);
      return fn({ workspacePurgeReceipt: persisted });
    },
  };
  const service = new OpsWorkspacePurgeService(
    {
      ENGINE_ORIGIN: 'http://127.0.0.1:1',
      WORKSPACE_PURGE_INTERNAL_SERVICE_TOKEN: 'local-fixture',
    },
    db,
    {},
    {},
  );
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, 'http://127.0.0.1:1/api/v1/internal/workspaces/' + workspaceId + '/purge');
    calls.push(opts.method);
    return Response.json(reply, { status });
  });
  return {
    row,
    original,
    calls,
    writes,
    async submit(body, code = 202) {
      reply = body;
      status = code;
      return service.invokeEnginePurge(workspaceId, 'local-fixture', {
        requestedBy,
        idempotencyKey,
        campaignPlanJobIds: [],
      });
    },
    async refresh(data) {
      status = 200;
      reply = { data };
      return service.getPurgeReceipt(workspaceId);
    },
  };
}

test('a purge needs a receipt for the actual workspace, original operator and original request', async (t) => {
  const f = fixture(t);
  const ok = await f.submit({ data: f.original });
  assert.equal(ok.ok, true);
  assert.equal(ok.receiptId, f.original.id);
  for (const fields of [
    { id: null },
    { workspaceId: randomUUID() },
    { requestedBy: randomUUID() },
    { idempotencyKey: randomUUID() },
    { status: 'OTHER' },
    { status: 'FAILED' },
  ]) {
    const result = await f.submit({ data: { ...f.original, ...fields } });
    assert.equal(result.ok, false, Object.keys(fields)[0]);
    assert.equal(result.errorCode, 'ENGINE_PURGE_RECEIPT_INVALID');
  }
  assert.equal((await f.submit({})).ok, false);
  assert.equal((await f.submit({ data: f.original }, 200)).ok, false);
  assert.equal(f.writes.length, 0);
});

test('a status lookup cannot finish the wrong purge or overwrite another concurrent observation', async (t) => {
  const f = fixture(t);
  const complete = { ...f.original, status: 'COMPLETED' };
  for (const fields of [
    { id: randomUUID() },
    { workspaceId: randomUUID() },
    { idempotencyKey: 'different' },
    { requestedBy: randomUUID() },
    { status: 'UNKNOWN' },
  ]) {
    const got = await f.refresh({ ...complete, ...fields });
    assert.notEqual(got.enginePurgeStatus, 'COMPLETED');
    assert.equal(got.errorCode, 'ENGINE_PURGE_RECEIPT_INVALID');
    assert.equal(f.row.enginePurgeStatus, 'PENDING');
    assert.equal(f.writes.length, 0);
  }
  const running = await f.refresh({ ...f.original, status: 'RUNNING' });
  assert.equal(running.enginePurgeStatus, 'RUNNING');
  const result = await f.refresh(complete);
  assert.equal(result.enginePurgeStatus, 'COMPLETED');
  assert.equal(f.row.enginePurgeStatus, 'COMPLETED');
  assert.equal(f.writes.length, 2);
  await f.refresh({ ...f.original, status: 'RUNNING' });
  assert.equal(f.writes.length, 2);
  assert.equal(f.row.enginePurgeStatus, 'COMPLETED');
});
