import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { after, before, test } from 'node:test';
import { api, createEmployeeFixture, eventCursorMigrations, migration } from './employee-postgres-fixture.mjs';

const { RealtimeEventsService } = api('./dist/tenant/realtime-events.service.js');
const { openTenantRealtimeStream } = api('./dist/tenant/realtime-stream.js');
const { EventConsumerService } = api('./dist/service/event-consumer.service.js');
const { NotificationsController } = api('./dist/tenant/notifications.controller.js');
const fixture = createEmployeeFixture();
let legacy;
let app;
before(async () => {
  const prepared = await fixture.prepareDatabase(eventCursorMigrations[0]);
  app = prepared.app;
  legacy = await setup();
  legacy.connection = await legacy.connect();
  legacy.row = receipt(new Date());
  // Use the actual old table and no new column, even implicitly in a RETURNING clause.
  await legacy.insert([legacy.row]);
  for (const name of eventCursorMigrations) await prepared.owner.query(migration(name));
});

function receipt(createdAt, projectionStatus = 'APPLIED') {
  const id = randomUUID();
  return { id, eventId: randomUUID(), aggregateId: id, type: 'DocumentParsed', payload: {},
    createdAt, occurredAt: createdAt, projectionStatus, projectionAttempts: 0, projectionGeneration: 0 };
}

after(() => legacy?.stream.onModuleDestroy());

async function setup(t) {
  const { ws, wang } = await fixture.company();
  const tenant = { workspaceId: ws, userId: wang.userId, jti: randomUUID() };
  const db = fn => app.withWorkspace(ws, fn);
  await db(tx => tx.session.create({ data: {
    jti: tenant.jti, realm: 'tenant', subjectType: 'user', subjectId: tenant.userId,
    workspaceId: ws, expiresAt: new Date(Date.now() + 60_000),
  }}));
  const stream = new RealtimeEventsService({ SSE_CROSS_PROCESS_SYNC_MS: 0, SSE_COALESCE_WINDOW_MS: 0 }, app);
  t?.after(() => stream.onModuleDestroy());
  async function connect(identity = tenant, onFrame = () => {}) {
    const frames = [];
    const res = Object.assign(new EventEmitter(), {
      status(code) { this.code = code; return this; }, setHeader() {}, json() {},
      destroy() { this.destroyed = true; this.emit('close'); },
      write(raw) {
        if (raw.startsWith('id:')) {
          const frame = JSON.parse(raw.split('data: ')[1]);
          frames.push(frame);
          onFrame(frame, this);
        }
        return true;
      },
    });
    await openTenantRealtimeStream(stream, { tenant: identity }, res);
    return { frames, res };
  }
  const insert = rows => db(tx => tx.eventInbox.createMany({ data: rows.map(row => ({ ...row, workspaceId: ws })) }));
  return { db, connect, insert, stream, tenant, ws, membershipId: wang.membershipId };
}

const documents = frames => frames.filter(f => f.type === 'document.status' && f.data.documentId)
  .map(f => f.data.documentId);

test('cutover keeps an existing APPLIED row readable without a backfill and builds both valid indexes', async () => {
  const { stream, db, connection, row } = legacy;
  const stored = await db(tx => tx.eventInbox.findUniqueOrThrow({ where: { id: row.id } }));
  assert.equal(connection.res.code, 200);
  assert.equal(stream.getConnectionStats().total, 1);
  assert.equal(stored.projectionAppliedAt, null);
  assert.equal(await stream.syncConnectedWorkspaces(), 1);
  assert.deepEqual(documents(connection.frames), [row.id]);
  assert.equal(await stream.syncConnectedWorkspaces(), 0);
  const indexes = await fixture.query(`SELECT indexrelid::regclass::text AS name FROM pg_index
    WHERE indrelid = 'event_inbox'::regclass AND indisvalid AND indisready
      AND indexrelid IN ('event_inbox_created_cursor_idx'::regclass, 'event_inbox_applied_cursor_idx'::regclass)`);
  assert.equal(indexes.length, 2);
});

for (const count of [0, 1, 49, 50, 51, 100, 101, 1001]) {
  test(`same millisecond, reverse UUID order, ${count} receipts`, async t => {
    const { stream, connect, insert } = await setup(t);
    const { frames, res } = await connect();
    assert.equal(res.code, 200);
    const at = new Date();
    const rows = Array.from({ length: count }, (_, i) => ({
      ...receipt(at), projectionAppliedAt: i % 2 ? at : null,
    })).sort((a, b) => b.id.localeCompare(a.id));
    if (rows.length) await insert(rows);
    assert.equal(await stream.syncConnectedWorkspaces(), count);
    assert.equal(await stream.syncConnectedWorkspaces(), 0);
    assert.deepEqual(documents(frames), rows.map(row => row.id).sort());
    assert.equal(res.destroyed, undefined);
  });
}

test('a retry applied after the creation cursor passes it is delivered once', async t => {
  const { stream, connect, insert, ws, db } = await setup(t);
  const { frames } = await connect();
  const late = { ...receipt(new Date(Date.now() - 60_000), 'PENDING'), workspaceId: ws };
  const recent = receipt(new Date());
  await insert([late, recent]);
  assert.equal(await stream.syncConnectedWorkspaces(), 1);
  const consumer = new EventConsumerService({}, {}, app);
  const derive = t.mock.method(consumer, 'derive');
  derive.mock.mockImplementationOnce(() => { throw new Error('retryable'); });
  await consumer.projectEvent(late);
  const read = () => db(tx => tx.eventInbox.findUniqueOrThrow({ where: { id: late.id } }));
  const failure = await read();
  assert.equal(failure.projectionStatus, 'PENDING');
  assert.equal(failure.projectionAppliedAt, null);
  assert.equal(await stream.syncConnectedWorkspaces(), 0);
  await db(tx => tx.eventInbox.update({ where: { id: late.id }, data: { projectionNextAttemptAt: new Date(0) } }));
  await consumer.retryPendingProjections(ws);
  const applied = await read();
  assert.equal(applied.projectionStatus, 'APPLIED');
  assert.ok(applied.projectionAppliedAt >= recent.createdAt);
  assert.equal(await stream.syncConnectedWorkspaces(), 1);
  assert.equal(await stream.syncConnectedWorkspaces(), 0);
  assert.deepEqual(documents(frames), [recent.id, late.id]);
});

test('delayed UUID ties drain in applied order beyond the ID cache, independently of creation', async t => {
  const { stream, connect, insert } = await setup(t);
  const { frames } = await connect();
  const at = new Date();
  const rows = Array.from({ length: 1001 }, (_, i) => ({
    ...receipt(new Date(at.getTime() - i - 1000)), projectionAppliedAt: at,
  })).sort((a, b) => b.id.localeCompare(a.id));
  await insert(rows);
  assert.equal(await stream.syncConnectedWorkspaces(), rows.length);
  assert.deepEqual(documents(frames), rows.map(row => row.id).sort());
  assert.equal(await stream.syncConnectedWorkspaces(), 0);
});

test('same-process projection and both cursor paths share a single delivery', { timeout: 5000 }, async t => {
  const { stream, connect, insert, ws } = await setup(t);
  const delivered = Promise.withResolvers();
  const { frames } = await connect(undefined, frame => {
    if (frame.data.documentId) delivered.resolve();
  });
  const row = { ...receipt(new Date(), 'PENDING'), workspaceId: ws };
  await insert([row]);
  const consumer = new EventConsumerService({}, {}, app, stream);
  await consumer.projectEvent(row);
  await delivered.promise;
  assert.equal(await stream.syncConnectedWorkspaces(), 0);
  assert.deepEqual(documents(frames), [row.id]);
});

test('mid-burst disconnect refreshes durable notifications only after reauthorization, without replaying effects', async t => {
  const { connect, stream, db, tenant, insert, ws } = await setup(t);
  const outbound = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected outbound operation'));
  let received = 0;
  let armed = false;
  const first = await connect(tenant, (frame, res) => {
    if (armed && frame.type === 'enrichment.ready' && ++received === 17) res.destroy();
  });
  const consumer = new EventConsumerService({}, {}, app);
  const derive = t.mock.method(consumer, 'derive');
  const claim = at => ({ ...receipt(at, 'PENDING'), type: 'ClaimRevoked', workspaceId: ws });
  const at = new Date();
  const burst = Array.from({ length: 101 }, () => claim(at));
  await insert(burst);
  for (const event of burst) await consumer.projectEvent(event);
  armed = true;
  const emitted = await stream.syncConnectedWorkspaces();
  assert.equal(received, 17);
  // Each ClaimRevoked emits two signals. The last client closes on signal one of row 17.
  assert.equal(emitted, 16 * 2 + 1);
  assert.equal(first.res.destroyed, true);
  assert.equal(stream.getConnectionStats().total, 0);

  const row = claim(new Date());
  await insert([row]);
  await consumer.projectEvent(row);
  await consumer.projectEvent(row); // duplicate worker attempt
  const controller = new NotificationsController(app);
  const other = await fixture.company();
  for (const identity of [{ ...tenant, workspaceId: other.ws }, { ...tenant, userId: other.wang.userId }]) {
    const invalid = await connect(identity);
    assert.equal(invalid.res.code, 401);
    assert.deepEqual(invalid.frames, []);
  }
  const reads = [];
  const second = await connect(tenant, frame => {
    if (frame.type === 'notification.created') reads.push(controller.list({ tenant }));
  });
  assert.equal(second.res.code, 200);
  assert.equal(reads.length, 1);
  const { data } = await reads[0];
  assert.equal(data.unreadCount, burst.length + 1);
  assert.ok(data.items.some(n => n.refId === row.aggregateId));
  assert.deepEqual(second.frames.filter(f => f.type !== 'heartbeat').map(f => f.data), [{}, {}, {}, {}]);
  await stream.syncConnectedWorkspaces();
  second.res.destroy();
  await db(tx => tx.session.update({ where: { jti: tenant.jti }, data: { revokedAt: new Date() } }));
  const revoked = await connect();
  assert.equal(revoked.res.code, 401);
  assert.deepEqual(revoked.frames, []);
  assert.equal(derive.mock.callCount(), burst.length + 1);
  const persisted = await db(tx => tx.notification.findMany({ where: { workspaceId: ws }, select: { refId: true } }));
  assert.deepEqual(persisted.map(n => n.refId).sort(), [...burst, row].map(event => event.aggregateId).sort());
  assert.equal(outbound.mock.callCount(), 0);
});

test('a paused employee cannot resume with an otherwise valid session', async t => {
  const { ws, membershipId, connect } = await setup(t);
  const first = await connect();
  assert.equal(first.res.code, 200);
  first.res.destroy();
  await fixture.scoped(ws, () => fixture.query("UPDATE membership SET status='paused' WHERE id=$1", [membershipId]));
  const next = await connect();
  assert.equal(next.res.code, 401);
  assert.deepEqual(next.frames, []);
});

test('a smaller UUID committed in a later transaction at the same clock tick cannot fall behind the watermark', async t => {
  const { stream, connect, ws, insert } = await setup(t);
  const { frames } = await connect();
  const clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const delayed = Array.from({ length: 2 }, () => ({
    ...receipt(new Date(clock - 1000), 'PENDING'), workspaceId: ws,
  })).sort((a, b) => b.id.localeCompare(a.id));
  const consumer = new EventConsumerService({}, {}, app);
  await insert(delayed);
  for (const row of delayed) {
    await consumer.projectEvent(row);
    assert.equal(await stream.syncConnectedWorkspaces(), 1);
  }
  assert.deepEqual(documents(frames), delayed.map(row => row.id));
  assert.equal(await stream.syncConnectedWorkspaces(), 0);
});

test('a bounded tick resumes the next page after a transient authorization outage', async t => {
  const { stream, connect, insert } = await setup(t);
  const { frames } = await connect();
  const at = new Date();
  const rows = Array.from({ length: 1601 }, () => ({ ...receipt(at), projectionAppliedAt: at }));
  await insert(rows);
  const check = t.mock.method(stream, 'findValidClients');
  check.mock.mockImplementationOnce(async () => null);
  assert.equal(await stream.syncConnectedWorkspaces(), 0);
  assert.deepEqual(documents(frames), []);
  const first = await stream.syncConnectedWorkspaces();
  assert.ok(first > 0 && first < rows.length);
  assert.equal(await stream.syncConnectedWorkspaces(), rows.length - first);
  assert.deepEqual(documents(frames), rows.map(row => row.id).sort());
  assert.equal(await stream.syncConnectedWorkspaces(), 0);
});
