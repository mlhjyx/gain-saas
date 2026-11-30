import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildReceipt, checkReceipt, checkAttempt } from './patrol.mjs';

const at = '2026-11-30T08:00:00.000Z';
const now = Date.parse(at) + 1000;
const sha = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const backend = 'c'.repeat(40);
const refs = { saas: { sha, tree }, backend: { sha: backend, tree } };
const identity = { repository: 'mlhjyx/gain-saas', ref: 'refs/heads/main',
  workflow: '.github/workflows/dual-main-patrol.yml', workflowSha: sha,
  runId: 42, attempt: 1, event: 'schedule' };
const stack = { run: '42', attempt: '1', scenario: 'baseline', outcome: 'success',
  cleanupFailed: false, failurePhase: null, checks: [
    ['prepare', 'pass'], ['build', 'pass'], ['migrate', 'pass'], ['run', 'pass'], ['scenarios', 'pass'],
    ['engine-aggregate', 'ready_in_2s'], ['customer-poll', 'ready_in_0s'],
    ['saas-db-engine', 'ready_in_1s'], ['web-static', 'ready_in_1s'],
    ['platform-poll', 'ready_in_0s'], ['site-grant', 'verified_and_wrong_binding_rejected'],
    ['relay-event', 'acked_once_and_applied'], ['network-control', 'isolated'],
    ...['saas-api', 'saas-worker', 'engine-api', 'engine-customer', 'engine-platform']
      .map(service => [service + '-egress', 'isolated_with_local_control']),
  ].map(([check, result]) => ({ check, result })) };
const engine = { revision: backend, digest: 'sha256:' + 'd'.repeat(64),
  source: 'built', digestKind: 'image_config' };
const files = ['checks.jsonl', 'engine-health.json', 'event-delivery.json', 'network-control.json',
  ...['saas-api', 'saas-worker', 'engine-api', 'engine-customer', 'engine-platform']
    .map(service => 'network-' + service + '.json')];
const make = (overrides = {}) => buildReceipt({
  identity, refs, finalRefs: refs, startedAt: at, endedAt: at,
  outcome: 'success', stack, engine, files, ...overrides,
});
const run = { id: 42, run_attempt: 1, event: 'schedule', head_branch: 'main',
  path: identity.workflow, head_sha: sha, status: 'completed', conclusion: 'success',
  repository: { full_name: identity.repository }, head_repository: { full_name: identity.repository },
  run_started_at: at, updated_at: '2026-11-30T08:00:01.000Z' };
const job = { id: 111, run_id: 42, run_attempt: 1, head_sha: sha, name: 'dual-main-patrol',
  status: 'completed', conclusion: 'success', runner_group_name: 'GitHub Actions',
  steps: [{ conclusion: 'success', name: 'Run isolated patrol' },
    { conclusion: 'success', name: 'Finalize and compare main heads' },
    { conclusion: 'success', name: 'Archive patrol evidence' }] };
const check = { id: 111, head_sha: sha, app: { id: 15368 }, name: job.name,
  status: 'completed', conclusion: 'success', details_url: 'https://github.com/mlhjyx/gain-saas/actions/runs/42/job/111' };
const artifact = { name: 'dual-main-patrol-42-1', expired: false, created_at: at,
  digest: 'sha256:' + 'e'.repeat(64), workflow_run: { id: 42, head_sha: sha } };

test('emits exact baseline independently of coverage for A01–A14', () => {
  const receipt = make();
  assert.equal(receipt.conclusion, 'passed');
  assert.equal(receipt.assertions.length, 14);
  assert.equal(receipt.assertions.filter(item => item.status === 'passed').length, 0);
  assert.doesNotThrow(() => checkReceipt(receipt, run, artifact, refs, now, []));
  assert.throws(() => checkReceipt(receipt, run, artifact, refs, now, ['A01']));
});

test('rejects expired, future, branch, wrong run, wrong tree and failed receipts', () => {
  const receipt = make();
  assert.doesNotThrow(() => checkReceipt(receipt, run, artifact, refs, Date.parse(at) + 26 * 3600000 - 1, []));
  assert.throws(() => checkReceipt(receipt, run, artifact, refs, Date.parse(at) + 26 * 3600000, []));
  assert.throws(() => checkReceipt(receipt, run, artifact, refs, Date.parse(at) - 1, []));
  assert.throws(() => checkReceipt({ ...receipt, runId: 7 }, run, artifact, refs, now, []));
  assert.throws(() => checkReceipt(receipt, { ...run, head_branch: 'example' }, artifact, refs, now, []));
  assert.throws(() => checkReceipt(receipt, run, artifact, { ...refs, backend: { sha: backend, tree: sha } }, now, []));
  assert.throws(() => checkReceipt(make({ outcome: 'cancelled' }), run, artifact, refs, now, []));
  assert.doesNotThrow(() => checkReceipt(make({ endedAt: '2026-11-30T08:00:00.999Z' }), run, artifact, refs, now, []));
});

test('supersedes either moving main, fails a missing probe and preserves cancelled receipts', () => {
  for (const repo of ['saas', 'backend']) {
    const moved = make({ finalRefs: { ...refs, [repo]: { sha: 'f'.repeat(40), tree } } });
    assert.equal(moved.superseded, true);
    assert.equal(moved.conclusion, 'superseded');
  }
  const failed = make({ stack: { ...stack, checks: [] } });
  assert.equal(failed.conclusion, 'failed');
  assert.equal(make({ refs: null, finalRefs: null, outcome: 'cancelled', stack: null, engine: null }).conclusion, 'failed');
});

test('rejects application spoof, skipped steps and prior unsuccessful attempts', () => {
  assert.doesNotThrow(() => checkAttempt(run, [job], [check], 1));
  assert.throws(() => checkAttempt(run, [job], [{ ...check, app: { id: 1 } }], 1));
  assert.throws(() => checkAttempt(run, [{ ...job, steps: [] }], [check], 1));
  assert.throws(() => checkAttempt({ ...run, run_attempt: 2 }, [job], [check], 2));
  assert.throws(() => checkAttempt({ ...run, conclusion: 'failure' }, [job], [check], 1));
});
