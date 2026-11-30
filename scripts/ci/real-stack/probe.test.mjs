import assert from 'node:assert/strict';
import test from 'node:test';
import { engineReady, pollerPresent } from './probe.mjs';

const components = Object.fromEntries([
  'database', 'migration', 'temporal_control_plane', 'worker', 'platform_worker',
  'outbox_relay', 'api_runtime', 'storage', 'generic_artifact_storage', 'redis',
  'model_gateway', 'renderer', 'browser', 'budget_grant_verification', 'auth_jwks',
  'admission',
].map(name => [name, { status: 'ok' }]));

test('requires HTTP readiness and the complete component set', () => {
  assert.equal(engineReady(200, { status: 'ready', components }), true);
  for (const body of [{ status: 'ready' }, { status: 'ready', components: {} },
    { status: 'ready', components: { ...components, outbox_relay: { status: 'failed' } } }]) {
    assert.equal(engineReady(200, body), false);
  }
  assert.equal(engineReady(503, { status: 'ready', components }), false);
});

test('requires a recent poll from the expected real worker identity', () => {
  const now = Date.now();
  const identity = 'customer-fixture:worker-1';
  const recent = { identity, lastAccessTime: new Date(now - 100).toISOString() };
  assert.equal(pollerPresent([recent], 'customer-fixture', now), true);
  assert.equal(pollerPresent([{ ...recent, identity: 'wrong:worker-1' }], 'customer-fixture', now), false);
  assert.equal(pollerPresent([{ ...recent, lastAccessTime: 0 }], 'customer-fixture', now), false);
  assert.equal(pollerPresent([], 'customer-fixture', now), false);
});
