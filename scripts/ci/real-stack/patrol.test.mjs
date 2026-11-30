import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FINANCE_CASE_IDS, OUTREACH_CASE_IDS, parseFinanceCrossdbEvidence, parseOutreachIdentityTap } from './evidence.mjs';
import { buildReceipt, checkArchiveEvidence, checkAttempt, checkReceipt } from './patrol.mjs';

const at = '2026-12-01T08:00:00.000Z';
const now = Date.parse(at) + 1000;
const sha = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const backend = 'c'.repeat(40);
const refs = { saas: { sha, tree }, backend: { sha: backend, tree } };
const identity = {
  repository: 'mlhjyx/gain-saas',
  ref: 'refs/heads/main',
  workflow: '.github/workflows/dual-main-patrol.yml',
  workflowSha: sha,
  runId: 42,
  attempt: 1,
  event: 'schedule',
};

const runnableIds = ['A01', 'A02', 'A03', 'A04', 'A05', 'A06', 'A07', 'A14'];
const blockedIds = ['A08', 'A09', 'A10', 'A11', 'A12', 'A13'];

const outreachSubtestLines = [
  'A14-01 first registration and duplicate enterprise',
  'A14-02 accepted invite is single-use and membership controls enforce roles',
  'A07-01 wallet profit reconciliation checks active Ops, disabled Ops, tenant and anonymous',
  'A01-01 HTTP checks replies and revoked grants after preflight',
  'A01-02 Worker checks replies and revoked grants after preflight',
  'A01-03 HTTP updated draft, jurisdiction and public unsubscribe',
  'A01-04 Worker updated draft, jurisdiction and public unsubscribe',
  'A02-01 company name, corporate domain, workspace and vacation reply',
  'A02-02 a reply from another contact on a public domain preserves the follow-up',
  'A04-01 T0 form opens and records one touch with zero SMTP envelopes',
  'A03-01 A04-02 accepted DATA vs disconnect, then same-key replay and manual denial',
  'A03-02 explicit refusal needs one new same-space administrator approval',
];

function makeTap({ failPrefix = null, skipPrefix = null, omitPrefix = null, outerFailureType = null } = {}) {
  const lines = [
    'TAP version 13',
    '# Subtest: TCP-01 only fixture endpoints accept Node TCP, including secure SMTP',
    'ok 1 - TCP-01 only fixture endpoints accept Node TCP, including secure SMTP',
    '# Subtest: PR 6b outreach and identity entry points',
  ];
  let idx = 0;
  let anySubtestFailed = false;
  for (const title of outreachSubtestLines) {
    if (omitPrefix && title.startsWith(omitPrefix)) continue;
    idx += 1;
    if (failPrefix && title.startsWith(failPrefix)) {
      anySubtestFailed = true;
      lines.push(`    not ok ${idx} - ${title}`);
    } else if (skipPrefix && title.startsWith(skipPrefix)) {
      lines.push(`    ok ${idx} - ${title} # SKIP`);
    } else {
      lines.push(`    ok ${idx} - ${title}`);
    }
  }
  lines.push(`    1..${idx}`);
  if (outerFailureType || anySubtestFailed) {
    lines.push('not ok 2 - PR 6b outreach and identity entry points');
    lines.push('  ---');
    lines.push(`  failureType: '${outerFailureType ?? 'subtestsFailed'}'`);
    lines.push('  ...');
  } else {
    lines.push('ok 2 - PR 6b outreach and identity entry points');
  }
  lines.push('1..2');
  return lines.join('\n') + '\n';
}

function makeFinanceReceipt(overrides = {}) {
  return JSON.stringify({
    schemaVersion: 'finance-crossdb-receipt/v1',
    outcome: 'success',
    durationMs: 22000,
    assertionCount: FINANCE_CASE_IDS.length,
    assertionIds: [...FINANCE_CASE_IDS],
    ...overrides,
  });
}

function makeFinanceAssertions(overrides = []) {
  const map = new Map(overrides.map(item => [item.id, item]));
  return JSON.stringify(
    FINANCE_CASE_IDS.map(id => map.get(id) ?? { id, passed: true, evidence: { verified: true } }),
  );
}

const fullEvidenceFiles = {
  'outreach-identity.tap': makeTap(),
  'finance-crossdb-receipt.json': makeFinanceReceipt(),
  'finance-crossdb-assertions.json': makeFinanceAssertions(),
};

const baseChecks = [
  ['prepare', 'pass'], ['build', 'pass'], ['migrate', 'pass'], ['run', 'pass'], ['scenarios', 'pass'],
  ['engine-aggregate', 'ready_in_2s'], ['customer-poll', 'ready_in_0s'],
  ['saas-db-engine', 'ready_in_1s'], ['web-static', 'ready_in_1s'],
  ['platform-poll', 'ready_in_0s'], ['site-grant', 'verified_and_wrong_binding_rejected'],
  ['relay-event', 'acked_once_and_applied'], ['network-control', 'isolated'],
  ...['saas-api', 'saas-worker', 'engine-api', 'engine-customer', 'engine-platform']
    .map(service => [service + '-egress', 'isolated_with_local_control']),
  ['scenario-outreach-identity.sh', 'started'],
  ['outreach-probe', 'pass'],
  ['outreach-identity-count', '12/12_business_1/1_tcp'],
  ['outreach-identity-cleanup', 'clean'],
  ['6b:TCP-01', 'pass'],
  ['6b:outer-integrity', 'pass'],
  ...OUTREACH_CASE_IDS.map(id => [`6b:${id}`, 'pass']),
  ['scenario-outreach-identity.sh', 'pass'],
  ['scenario-finance-crossdb.sh', 'started'],
  ['finance-crossdb-unit', 'pass'],
  ['finance-crossdb-harness', 'pass'],
  ['finance-crossdb-cleanup', 'clean'],
  ...FINANCE_CASE_IDS.map(id => [`6c:${id}`, 'pass']),
  ['scenario-finance-crossdb.sh', 'pass'],
];

const stack = {
  run: '42',
  attempt: '1',
  scenario: 'baseline',
  outcome: 'success',
  cleanupFailed: false,
  failurePhase: null,
  checks: baseChecks.map(([check, result]) => ({ check, result })),
};
const engine = {
  revision: backend,
  digest: 'sha256:' + 'd'.repeat(64),
  source: 'built',
  digestKind: 'image_config',
};
const files = [
  'checks.jsonl', 'engine-health.json', 'event-delivery.json', 'network-control.json',
  ...['saas-api', 'saas-worker', 'engine-api', 'engine-customer', 'engine-platform']
    .map(service => 'network-' + service + '.json'),
  'outreach-identity.tap',
  'finance-crossdb-receipt.json',
  'finance-crossdb-assertions.json',
];
const archiveContents = {
  'checks.jsonl': '{"check":"prepare","result":"pass"}\n',
  'engine-health.json': '{"http":200,"ready":true}\n',
  'event-delivery.json': '{"backend":{"published":1},"saas":{"applied":1}}\n',
  'network-control.json': '{"isolated":true}\n',
  'network-saas-api.json': '{"isolated":true}\n',
  'network-saas-worker.json': '{"isolated":true}\n',
  'network-engine-api.json': '{"isolated":true}\n',
  'network-engine-customer.json': '{"isolated":true}\n',
  'network-engine-platform.json': '{"isolated":true}\n',
  ...fullEvidenceFiles,
};

const make = (overrides = {}) => buildReceipt({
  identity,
  refs,
  finalRefs: refs,
  startedAt: at,
  endedAt: at,
  outcome: 'success',
  stack,
  engine,
  files,
  evidenceFiles: fullEvidenceFiles,
  ...overrides,
});

const run = {
  id: 42,
  run_attempt: 1,
  event: 'schedule',
  head_branch: 'main',
  path: identity.workflow,
  head_sha: sha,
  status: 'completed',
  conclusion: 'success',
  repository: { full_name: identity.repository },
  head_repository: { full_name: identity.repository },
  run_started_at: at,
  updated_at: '2026-12-01T08:00:01.000Z',
};
const job = {
  id: 111,
  run_id: 42,
  run_attempt: 1,
  head_sha: sha,
  name: 'dual-main-patrol',
  status: 'completed',
  conclusion: 'success',
  runner_group_name: 'GitHub Actions',
  steps: [
    { conclusion: 'success', name: 'Run isolated patrol' },
    { conclusion: 'success', name: 'Finalize and compare main heads' },
    { conclusion: 'success', name: 'Archive patrol evidence' },
  ],
};
const check = {
  id: 111,
  head_sha: sha,
  app: { id: 15368 },
  name: job.name,
  status: 'completed',
  conclusion: 'success',
  details_url: 'https://github.com/mlhjyx/gain-saas/actions/runs/42/job/111',
};
const artifact = {
  name: 'dual-main-patrol-42-1',
  expired: false,
  created_at: at,
  digest: 'sha256:' + 'e'.repeat(64),
  workflow_run: { id: 42, head_sha: sha },
};

test('all runnable business assertions (A01–A07, A14) pass with evidence while A08–A13 stay blocked', () => {
  const receipt = make();
  assert.equal(receipt.conclusion, 'passed');
  assert.equal(receipt.assertions.length, 14);
  for (const id of runnableIds) {
    const row = receipt.assertions.find(item => item.id === id);
    assert.equal(row.status, 'passed', `${id} should pass`);
    assert.ok(row.evidence.length > 0, `${id} should have evidence`);
    assert.ok(row.cases.length > 0, `${id} should record cases`);
    assert.ok(['6b', '6c'].includes(row.source), `${id} should record source`);
  }
  for (const id of blockedIds) {
    const row = receipt.assertions.find(item => item.id === id);
    assert.equal(row.status, 'blocked', `${id} should remain blocked`);
    assert.equal(row.reason, '缺少采用后的双仓 v3 真栈配对');
    assert.deepEqual(row.evidence, []);
  }
  assert.doesNotThrow(() => checkReceipt(receipt, run, artifact, refs, now, runnableIds));
  assert.doesNotThrow(() => checkArchiveEvidence(receipt, files, name => archiveContents[name]));
  assert.throws(() => checkReceipt(receipt, run, artifact, refs, now, ['A08']));
});

test('single assertion failure or skipped/missing sub-case fails that assertion and overall conclusion', () => {
  const failedChecks = baseChecks.map(([k, v]) => (k === '6b:A02-02' ? [k, 'fail'] : k === 'scenarios' ? [k, 'failed'] : [k, v]));
  const failedTap = makeTap({ failPrefix: 'A02-02' });
  const receipt = make({
    outcome: 'failure',
    stack: { ...stack, outcome: 'failure', failurePhase: 'scenarios', checks: failedChecks.map(([checkName, result]) => ({ check: checkName, result })) },
    evidenceFiles: { ...fullEvidenceFiles, 'outreach-identity.tap': failedTap },
  });
  assert.equal(receipt.conclusion, 'failed');
  assert.equal(receipt.assertions.find(item => item.id === 'A02').status, 'failed');
  for (const id of ['A01', 'A03', 'A04', 'A05', 'A06', 'A07', 'A14']) {
    assert.equal(receipt.assertions.find(item => item.id === id).status, 'passed', `${id} should still pass`);
  }
  assert.throws(() => checkReceipt(receipt, run, artifact, refs, now, []));

  // Skipped subtest in TAP fails the owning assertion even if checks were optimistic.
  const skippedTap = makeTap({ skipPrefix: 'A07-01' });
  const parsedSkip = parseOutreachIdentityTap(skippedTap);
  assert.equal(parsedSkip.cases.get('A07-01'), 'skipped');
  assert.equal(parsedSkip.countGatePassed, false);
  const receiptSkip = make({
    evidenceFiles: { ...fullEvidenceFiles, 'outreach-identity.tap': skippedTap },
  });
  assert.equal(receiptSkip.assertions.find(item => item.id === 'A07').status, 'failed');
  assert.equal(receiptSkip.conclusion, 'failed');

  // Omitted subtest (unexecuted) fails the owning assertion.
  const omittedTap = makeTap({ omitPrefix: 'A03-01' });
  const receiptOmit = make({
    evidenceFiles: { ...fullEvidenceFiles, 'outreach-identity.tap': omittedTap },
  });
  assert.equal(receiptOmit.assertions.find(item => item.id === 'A03').status, 'failed');
  assert.equal(receiptOmit.assertions.find(item => item.id === 'A04').status, 'failed');
  assert.equal(receiptOmit.conclusion, 'failed');
});

test('missing or forged evidence fails receipt generation and archive verification', () => {
  // Missing 6b TAP file fails all 6b assertions and conclusion.
  const noTapFiles = files.filter(name => name !== 'outreach-identity.tap');
  const receiptNoTap = make({
    files: noTapFiles,
    evidenceFiles: {
      'finance-crossdb-receipt.json': fullEvidenceFiles['finance-crossdb-receipt.json'],
      'finance-crossdb-assertions.json': fullEvidenceFiles['finance-crossdb-assertions.json'],
    },
  });
  assert.equal(receiptNoTap.conclusion, 'failed');
  for (const id of ['A01', 'A02', 'A03', 'A04', 'A07', 'A14']) {
    assert.equal(receiptNoTap.assertions.find(item => item.id === id).status, 'failed');
  }
  assert.equal(receiptNoTap.assertions.find(item => item.id === 'A05').status, 'passed');
  assert.equal(receiptNoTap.assertions.find(item => item.id === 'A06').status, 'passed');

  // Forged receipt claiming passed without evidence is rejected by checkReceipt.
  const validReceipt = make();
  const forgedEmptyEvidence = {
    ...validReceipt,
    assertions: validReceipt.assertions.map(row => (row.id === 'A01' ? { ...row, evidence: [] } : row)),
  };
  assert.throws(() => checkReceipt(forgedEmptyEvidence, run, artifact, refs, now, []));

  // Forged receipt where a runnable assertion claims not_run is rejected by checkReceipt.
  const forgedNotRun = {
    ...validReceipt,
    assertions: validReceipt.assertions.map(row => (row.id === 'A05' ? { ...row, status: 'not_run', evidence: [] } : row)),
  };
  assert.throws(() => checkReceipt(forgedNotRun, run, artifact, refs, now, []));

  // Archive missing an evidence file or containing incomplete execution proof is rejected by checkArchiveEvidence.
  assert.throws(() => checkArchiveEvidence(validReceipt, noTapFiles, name => archiveContents[name]));
  assert.throws(() => checkArchiveEvidence(validReceipt, files, name => (name === 'outreach-identity.tap' ? '' : archiveContents[name])));
  assert.throws(() => checkArchiveEvidence(
    validReceipt,
    files,
    name => (name === 'outreach-identity.tap' ? makeTap({ omitPrefix: 'A14-02' }) : archiveContents[name]),
  ));
  assert.throws(() => checkArchiveEvidence(
    validReceipt,
    files,
    name => (name === 'finance-crossdb-assertions.json' ? makeFinanceAssertions([{ id: 'A06-03', passed: false, evidence: { x: 1 } }]) : archiveContents[name]),
  ));
});

test('6c harness failure marks A05 and A06 failed while keeping passing 6b assertions visible', () => {
  const failed6cChecks = baseChecks.map(([k, v]) => {
    if (k.startsWith('6c:') || k === 'finance-crossdb-harness' || k === 'scenario-finance-crossdb.sh' || k === 'scenarios') {
      return [k, 'failed'];
    }
    return [k, v];
  });
  const failureReceipt6c = JSON.stringify({
    schemaVersion: 'finance-crossdb-receipt/v1',
    outcome: 'failure',
    operation: 'harness',
    exitCode: 1,
    error: 'AssertionError: A05-04 isolated single engine-only totals must be null',
  });
  const parsed6c = parseFinanceCrossdbEvidence(failureReceipt6c, '');
  assert.equal(parsed6c.receiptValid, false);
  assert.equal(parsed6c.allPassed, false);

  const receipt = make({
    outcome: 'failure',
    stack: {
      ...stack,
      outcome: 'failure',
      failurePhase: 'scenarios',
      checks: failed6cChecks.map(([checkName, result]) => ({ check: checkName, result })),
    },
    files: files.filter(name => name !== 'finance-crossdb-assertions.json'),
    evidenceFiles: {
      'outreach-identity.tap': fullEvidenceFiles['outreach-identity.tap'],
      'finance-crossdb-receipt.json': failureReceipt6c,
    },
  });
  assert.equal(receipt.conclusion, 'failed');
  assert.equal(receipt.assertions.find(item => item.id === 'A05').status, 'failed');
  assert.equal(receipt.assertions.find(item => item.id === 'A06').status, 'failed');
  assert.deepEqual(receipt.assertions.find(item => item.id === 'A05').evidence, ['finance-crossdb-receipt.json']);
  for (const id of ['A01', 'A02', 'A03', 'A04', 'A07', 'A14']) {
    assert.equal(receipt.assertions.find(item => item.id === id).status, 'passed');
  }
  assert.throws(() => checkReceipt(receipt, run, artifact, refs, now, []));
});

test('6b outer integrity failure (external dial or cleanup error) fails all 6b assertions', () => {
  const outerFailTap = makeTap({ outerFailureType: 'testCodeFailure' });
  const parsed = parseOutreachIdentityTap(outerFailTap);
  assert.equal(parsed.outerIntegrity, false);
  const receipt = make({
    evidenceFiles: { ...fullEvidenceFiles, 'outreach-identity.tap': outerFailTap },
  });
  assert.equal(receipt.conclusion, 'failed');
  for (const id of ['A01', 'A02', 'A03', 'A04', 'A07', 'A14']) {
    assert.equal(receipt.assertions.find(item => item.id === id).status, 'failed');
  }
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
  assert.doesNotThrow(() => checkReceipt(make({ endedAt: '2026-12-01T08:00:00.999Z' }), run, artifact, refs, now, []));
});

test('supersedes either moving main, fails a missing probe and preserves cancelled receipts', () => {
  for (const repo of ['saas', 'backend']) {
    const moved = make({ finalRefs: { ...refs, [repo]: { sha: 'f'.repeat(40), tree } } });
    assert.equal(moved.superseded, true);
    assert.equal(moved.conclusion, 'superseded');
    assert.throws(() => checkReceipt(moved, run, artifact, refs, now, []));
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
