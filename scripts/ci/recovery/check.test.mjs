import assert from 'node:assert/strict';
import test from 'node:test';
import { adoption, reconciliation } from './check.mjs';

const before = {
  artifacts: { hold: 'h', task: 't', grantAndHold: 'g' },
  events: [
    { source: 1, published: 1, delivery: 1, backendAck: 0, payload: 'a', inbox: 0, applied: 0, saasAck: 0, projectedPayload: null, notifications: 0 },
    { source: 1, published: 1, delivery: 1, backendAck: 0, payload: 'b', inbox: 0, applied: 0, saasAck: 0, projectedPayload: null, notifications: 0 },
  ],
  wallet: { accounts: 1, available: 80, held: 20, spent: 0, lotRemaining: 100, holdRows: 1, holdStatus: 'HELD',
    settled: 0, released: 0, ledgerRows: 2, deltaAvailable: 80, deltaHeld: 20, debits: 0, refunds: 0, billableUnits: 0, revenueMicros: 0 },
  task: { rows: 1, running: 1, done: 0 },
  outreach: { smtp: 0, sends: 0, authorizationUses: 0 },
};

const after = structuredClone(before);
after.events = after.events.map(event => ({
  ...event, backendAck: 1, inbox: 1, applied: 1, saasAck: 1, projectedPayload: event.payload, notifications: 1,
}));
Object.assign(after.wallet, { available: 94, held: 0, spent: 6, lotRemaining: 94, holdStatus: 'SETTLED',
  settled: 6, released: 14, ledgerRows: 4, deltaAvailable: 94, deltaHeld: 0, debits: 1, refunds: 1, billableUnits: 3 });
after.task = { rows: 1, running: 0, done: 1 };

test('adoption requires both measured roles and the expected image', () => {
  const ready = { webReady: true, workerReady: true, expectedDigest: 'sha256:' + '1'.repeat(64) };
  ready.webDigest = ready.workerDigest = ready.expectedDigest;
  assert.equal(adoption(ready).eligible, true);
  assert.deepEqual(adoption({ ...ready, workerReady: false }), { eligible: false, reasons: ['worker_not_ready'] });
  assert.equal(adoption({ ...ready, workerDigest: 'unknown' }).eligible, false);
});

test('reconciliation accepts the exact expected effects, including partial release', () => {
  assert.deepEqual(reconciliation(before, after), { passed: true, lostCommittedWork: 0, reasons: [] });
});

test('duplicate sends and an unbalanced ledger stop the drill independently', () => {
  const duplicates = structuredClone(after);
  duplicates.outreach.smtp = 2;
  const unbalanced = structuredClone(after);
  unbalanced.wallet.available += 1;
  assert.deepEqual(reconciliation(before, duplicates).reasons, ['outreach']);
  assert.deepEqual(reconciliation(before, unbalanced).reasons, ['wallet']);
});

test('lost identity, duplicated projections and non-identical payloads are rejected', () => {
  const bad = structuredClone(after);
  bad.artifacts.hold = 'replaced';
  bad.events[0].notifications = 2;
  bad.events[0].projectedPayload = 'changed';
  bad.events[1].source = 0;
  const result = reconciliation(before, bad);
  assert.equal(result.passed, false);
  assert.equal(result.lostCommittedWork, 2);
  assert.deepEqual(result.reasons, ['committed_work', 'events']);
});
