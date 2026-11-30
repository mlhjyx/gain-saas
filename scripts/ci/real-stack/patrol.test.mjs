import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BINDING_SCHEMA_VERSION,
  FINANCE_CASE_IDS,
  FINANCE_RECEIPT_SCHEMA_VERSION,
  OUTREACH_CASE_IDS,
  OUTREACH_RECEIPT_SCHEMA_VERSION,
  parseFinanceCrossdbEvidence,
  parseOutreachIdentityTap,
  sha256Digest,
} from './evidence.mjs';
import { buildReceipt, checkArchiveEvidence, checkAttempt, checkReceipt } from './patrol.mjs';

const hereDir = fileURLToPath(new URL('.', import.meta.url));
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

function makeBinding(source, files, overrides = {}) {
  return {
    schemaVersion: BINDING_SCHEMA_VERSION,
    source,
    runId: identity.runId,
    attempt: identity.attempt,
    startedAt: at,
    executedAt: at,
    saasSha: refs.saas.sha,
    saasTree: refs.saas.tree,
    backendSha: refs.backend.sha,
    backendTree: refs.backend.tree,
    ...(source === '6c' ? { backendMigrationBaselineSha: refs.backend.sha } : {}),
    files,
    ...overrides,
  };
}

function makeOutreachReceipt(tapText, overrides = {}, bindingOverrides = {}) {
  const parsed = parseOutreachIdentityTap(tapText);
  const allCasesOk = OUTREACH_CASE_IDS.every(id => parsed.cases.get(id) === 'pass');
  return JSON.stringify({
    schemaVersion: OUTREACH_RECEIPT_SCHEMA_VERSION,
    outcome: parsed.outerOk && parsed.countGatePassed && allCasesOk ? 'success' : 'failure',
    probePassed: true,
    exitCode: parsed.outerOk && parsed.countGatePassed && allCasesOk ? 0 : 1,
    countGatePassed: parsed.countGatePassed,
    businessPassedCount: parsed.businessPassedCount,
    tcpPassedCount: parsed.tcpPassedCount,
    outerOk: parsed.outerOk,
    outerIntegrity: parsed.outerIntegrity,
    caseIds: OUTREACH_CASE_IDS.filter(id => parsed.cases.get(id) === 'pass'),
    patrolBinding: makeBinding('6b', { 'outreach-identity.tap': sha256Digest(tapText) }, bindingOverrides),
    ...overrides,
  });
}

function makeFinanceAssertions(overrides = []) {
  const map = new Map(overrides.map(item => [item.id, item]));
  return JSON.stringify(
    FINANCE_CASE_IDS.map(id => map.get(id) ?? { id, passed: true, evidence: { verified: true } }),
  );
}

function makeFinanceReceipt(assertionsText, overrides = {}, bindingOverrides = {}) {
  return JSON.stringify({
    schemaVersion: FINANCE_RECEIPT_SCHEMA_VERSION,
    outcome: 'success',
    durationMs: 22000,
    migrationsApplied: { saas: 58, backend: 287 },
    assertionCount: FINANCE_CASE_IDS.length,
    assertionIds: [...FINANCE_CASE_IDS],
    patrolBinding: makeBinding('6c', { 'finance-crossdb-assertions.json': sha256Digest(assertionsText) }, bindingOverrides),
    ...overrides,
  });
}

function buildScenarioBundle({
  tapText = makeTap(),
  outreachReceiptText = null,
  financeAssertionsText = makeFinanceAssertions(),
  financeReceiptText = null,
  overrideChecks = null,
  stackOverrides = {},
} = {}) {
  const resolvedOutreachReceipt = outreachReceiptText ?? makeOutreachReceipt(tapText);
  const resolvedFinanceReceipt = financeReceiptText ?? makeFinanceReceipt(financeAssertionsText);
  const evidenceFiles = {
    'outreach-identity.tap': tapText,
    'outreach-identity-receipt.json': resolvedOutreachReceipt,
    'finance-crossdb-receipt.json': resolvedFinanceReceipt,
    'finance-crossdb-assertions.json': financeAssertionsText,
  };
  const checks = (overrideChecks ?? [
    ['prepare', 'pass'], ['build', 'pass'], ['migrate', 'pass'], ['run', 'pass'],
    ['scenarios', 'pass'], ['business-scenarios', 'pass'],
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
    ['6b:digest:outreach-identity.tap', sha256Digest(tapText)],
    ['6b:digest:outreach-identity-receipt.json', sha256Digest(resolvedOutreachReceipt)],
    ['6b:TCP-01', 'pass'],
    ['6b:outer-integrity', 'pass'],
    ...OUTREACH_CASE_IDS.map(id => [`6b:${id}`, 'pass']),
    ['scenario-outreach-identity.sh', 'pass'],
    ['scenario-finance-crossdb.sh', 'started'],
    ['finance-crossdb-unit', 'pass'],
    ['finance-crossdb-harness', 'pass'],
    ['finance-crossdb-cleanup', 'clean'],
    ['6c:digest:finance-crossdb-receipt.json', sha256Digest(resolvedFinanceReceipt)],
    ['6c:digest:finance-crossdb-assertions.json', sha256Digest(financeAssertionsText)],
    ...FINANCE_CASE_IDS.map(id => [`6c:${id}`, 'pass']),
    ['scenario-finance-crossdb.sh', 'pass'],
  ]).map(([checkName, result]) => ({ check: checkName, result }));

  const stack = {
    run: '42',
    attempt: '1',
    scenario: 'baseline',
    outcome: 'success',
    cleanupFailed: false,
    failurePhase: null,
    checks,
    ...stackOverrides,
  };
  const files = [
    'receipt.json', 'checks.jsonl', 'engine-health.json', 'event-delivery.json', 'network-control.json',
    ...['saas-api', 'saas-worker', 'engine-api', 'engine-customer', 'engine-platform']
      .map(service => 'network-' + service + '.json'),
    'outreach-identity.tap',
    'outreach-identity-receipt.json',
    'finance-crossdb-receipt.json',
    'finance-crossdb-assertions.json',
  ];
  const archiveContents = {
    'receipt.json': JSON.stringify(stack),
    'checks.jsonl': '{"check":"prepare","result":"pass"}\n',
    'engine-health.json': '{"http":200,"ready":true}\n',
    'event-delivery.json': '{"backend":{"published":1},"saas":{"applied":1}}\n',
    'network-control.json': '{"isolated":true}\n',
    'network-saas-api.json': '{"isolated":true}\n',
    'network-saas-worker.json': '{"isolated":true}\n',
    'network-engine-api.json': '{"isolated":true}\n',
    'network-engine-customer.json': '{"isolated":true}\n',
    'network-engine-platform.json': '{"isolated":true}\n',
    ...evidenceFiles,
  };
  return { stack, files, evidenceFiles, archiveContents };
}

const defaultBundle = buildScenarioBundle();
const engine = {
  revision: backend,
  digest: 'sha256:' + 'd'.repeat(64),
  source: 'built',
  digestKind: 'image_config',
};

const make = (overrides = {}) => buildReceipt({
  identity,
  refs,
  finalRefs: refs,
  startedAt: at,
  endedAt: at,
  outcome: 'success',
  stack: defaultBundle.stack,
  engine,
  files: defaultBundle.files,
  evidenceFiles: defaultBundle.evidenceFiles,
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
    { conclusion: 'success', name: 'Run business patrol scenarios' },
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

test('all runnable business assertions (A01–A07, A14) pass with bound evidence while A08–A13 stay blocked', () => {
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
  assert.doesNotThrow(() => checkArchiveEvidence(receipt, defaultBundle.files, name => defaultBundle.archiveContents[name]));
  assert.throws(() => checkReceipt(receipt, run, artifact, refs, now, ['A08']));
});

test('B1: swapping old 284-migration 6c evidence (single file or full pair) fails finalize and verify-patrol', () => {
  const validReceipt = make();
  const oldAssertions = makeFinanceAssertions([{ id: 'A06-01', passed: true, evidence: { historicalRun: '46384938111' } }]);
  // Historical 6c receipt from old 284-migration run without patrolBinding.
  const oldUnboundReceipt = JSON.stringify({
    schemaVersion: FINANCE_RECEIPT_SCHEMA_VERSION,
    outcome: 'success',
    durationMs: 22338,
    migrationsApplied: { saas: 58, backend: 284 },
    assertionCount: 12,
    assertionIds: [...FINANCE_CASE_IDS],
  });
  // Historical 6c receipt bound to a different run and older backend SHA (284 migrations).
  const oldBackendSha = 'e'.repeat(40);
  const oldBoundReceipt = makeFinanceReceipt(oldAssertions, { migrationsApplied: { saas: 58, backend: 284 } }, {
    runId: 99,
    backendSha: oldBackendSha,
    backendMigrationBaselineSha: oldBackendSha,
  });

  // Case 1: swap only finance-crossdb-receipt.json with old 284-migration receipt.
  for (const swappedReceipt of [oldUnboundReceipt, oldBoundReceipt]) {
    const res = make({
      evidenceFiles: { ...defaultBundle.evidenceFiles, 'finance-crossdb-receipt.json': swappedReceipt },
    });
    assert.equal(res.conclusion, 'failed');
    assert.equal(res.assertions.find(item => item.id === 'A05').status, 'failed');
    assert.equal(res.assertions.find(item => item.id === 'A06').status, 'failed');
    assert.throws(() => checkArchiveEvidence(
      validReceipt,
      defaultBundle.files,
      name => (name === 'finance-crossdb-receipt.json' ? swappedReceipt : defaultBundle.archiveContents[name]),
    ));
  }

  // Case 2: swap only finance-crossdb-assertions.json with historical assertions file.
  const resSwappedAssertions = make({
    evidenceFiles: { ...defaultBundle.evidenceFiles, 'finance-crossdb-assertions.json': oldAssertions },
  });
  assert.equal(resSwappedAssertions.conclusion, 'failed');
  assert.equal(resSwappedAssertions.assertions.find(item => item.id === 'A05').status, 'failed');
  assert.equal(resSwappedAssertions.assertions.find(item => item.id === 'A06').status, 'failed');
  assert.throws(() => checkArchiveEvidence(
    validReceipt,
    defaultBundle.files,
    name => (name === 'finance-crossdb-assertions.json' ? oldAssertions : defaultBundle.archiveContents[name]),
  ));

  // Case 3: swap BOTH 6c files together (even if checks.jsonl digests were also updated to match old files!).
  for (const swappedReceipt of [oldUnboundReceipt, oldBoundReceipt]) {
    const tamperedBundle = buildScenarioBundle({
      financeReceiptText: swappedReceipt,
      financeAssertionsText: oldAssertions,
    });
    const resBoth = buildReceipt({
      identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'success',
      stack: tamperedBundle.stack, engine, files: tamperedBundle.files, evidenceFiles: tamperedBundle.evidenceFiles,
    });
    assert.equal(resBoth.conclusion, 'failed');
    assert.equal(resBoth.assertions.find(item => item.id === 'A05').status, 'failed');
    assert.equal(resBoth.assertions.find(item => item.id === 'A06').status, 'failed');
    assert.throws(() => checkArchiveEvidence(
      validReceipt,
      tamperedBundle.files,
      name => tamperedBundle.archiveContents[name],
    ));
  }
});

test('B1: swapping old 6b TAP or receipt or mismatched binding fails finalize and verify-patrol', () => {
  const validReceipt = make();
  const otherTap = makeTap() + '# stale comment from prior run\n';
  const oldRun6bReceipt = makeOutreachReceipt(otherTap, {}, { runId: 7, saasSha: 'f'.repeat(40) });

  // Swap only TAP -> digest mismatch against outreach-identity-receipt.json and checks.jsonl.
  const resTapSwap = make({
    evidenceFiles: { ...defaultBundle.evidenceFiles, 'outreach-identity.tap': otherTap },
  });
  assert.equal(resTapSwap.conclusion, 'failed');
  assert.equal(resTapSwap.assertions.find(item => item.id === 'A01').status, 'failed');
  assert.throws(() => checkArchiveEvidence(
    validReceipt,
    defaultBundle.files,
    name => (name === 'outreach-identity.tap' ? otherTap : defaultBundle.archiveContents[name]),
  ));

  // Swap both 6b files with prior run's bound evidence -> rejected by runId/saasSha binding.
  const staleBundle = buildScenarioBundle({ tapText: otherTap, outreachReceiptText: oldRun6bReceipt });
  const resBoth6b = buildReceipt({
    identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'success',
    stack: staleBundle.stack, engine, files: staleBundle.files, evidenceFiles: staleBundle.evidenceFiles,
  });
  assert.equal(resBoth6b.conclusion, 'failed');
  for (const id of ['A01', 'A02', 'A03', 'A04', 'A07', 'A14']) {
    assert.equal(resBoth6b.assertions.find(item => item.id === id).status, 'failed');
  }
  assert.throws(() => checkArchiveEvidence(validReceipt, staleBundle.files, name => staleBundle.archiveContents[name]));

  // executedAt outside [startedAt, endedAt] -> rejected.
  const outOfWindow6b = makeOutreachReceipt(defaultBundle.evidenceFiles['outreach-identity.tap'], {}, {
    executedAt: '2026-12-01T07:59:59.000Z',
  });
  const outOfWindowBundle = buildScenarioBundle({ outreachReceiptText: outOfWindow6b });
  const resWindow = buildReceipt({
    identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'success',
    stack: outOfWindowBundle.stack, engine, files: outOfWindowBundle.files, evidenceFiles: outOfWindowBundle.evidenceFiles,
  });
  assert.equal(resWindow.conclusion, 'failed');
  assert.throws(() => checkArchiveEvidence(validReceipt, outOfWindowBundle.files, name => outOfWindowBundle.archiveContents[name]));
});

test('M1: docker ps exit 125 during cleanup inventory fails both 6b and 6c drivers instead of reporting clean', () => {
  const dir = mkdtempSync(join(tmpdir(), 'patrol-m1-cleanup-'));
  try {
    const fakeBin = join(dir, 'bin');
    const evidenceDir = join(dir, 'evidence');
    execFileSync('mkdir', ['-p', fakeBin, evidenceDir]);
    const fakeDocker = join(fakeBin, 'docker');
    writeFileSync(fakeDocker, '#!/usr/bin/env bash\nexit 125\n');
    chmodSync(fakeDocker, 0o755);

    const runCheck = (driverFile, fnName, expectedCheck) => {
      const checksFile = join(evidenceDir, `${expectedCheck}.jsonl`);
      writeFileSync(checksFile, '');
      const script = [
        'set -Eeuo pipefail',
        `export PATH="${fakeBin}:$PATH"`,
        `export GITHUB_RUN_ID=42`,
        `export GITHUB_RUN_ATTEMPT=1`,
        `evidence="${evidenceDir}"`,
        `record() { jq -cn --arg check "$1" --arg result "$2" '{check:$check,result:$result}' >> "${checksFile}"; }`,
        // Source only the cleanup function definition from the real driver without executing the full scenario.
        `eval "$(sed -n '/^${fnName}()/,/^}/p' "${join(hereDir, 'scenarios', driverFile)}")"`,
        `${fnName}`,
      ].join('\n');
      let exitCode = 0;
      try {
        execFileSync('bash', ['-c', script], { stdio: 'pipe' });
      } catch (err) {
        exitCode = err.status ?? 1;
      }
      assert.notEqual(exitCode, 0, `${driverFile} ${fnName} must exit non-zero on docker ps 125`);
      const entries = readFileSync(checksFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line));
      assert.deepEqual(entries, [{ check: expectedCheck, result: 'inventory_failed' }]);
    };

    runCheck('outreach-identity.sh', 'verify_outreach_cleanup', 'outreach-identity-cleanup');
    runCheck('finance-crossdb.sh', 'verify_finance_cleanup', 'finance-crossdb-cleanup');

    // Verify receipt generation also fails the assertions and overall conclusion on inventory_failed.
    const failedCleanupStack = {
      ...defaultBundle.stack,
      checks: defaultBundle.stack.checks.map(entry =>
        entry.check === 'outreach-identity-cleanup' || entry.check === 'finance-crossdb-cleanup'
          ? { check: entry.check, result: 'inventory_failed' }
          : entry.check === 'business-scenarios'
            ? { check: entry.check, result: 'failed' }
            : entry,
      ),
    };
    const receipt = make({ stack: failedCleanupStack, outcome: 'failure' });
    assert.equal(receipt.conclusion, 'failed');
    for (const id of runnableIds) {
      assert.equal(receipt.assertions.find(item => item.id === id).status, 'failed');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('single assertion failure or skipped/missing sub-case fails that assertion and overall conclusion', () => {
  const failedTap = makeTap({ failPrefix: 'A02-02' });
  const failedBundle = buildScenarioBundle({
    tapText: failedTap,
    stackOverrides: { outcome: 'failure', failurePhase: 'business-scenarios' },
  });
  failedBundle.stack.checks = failedBundle.stack.checks.map(entry =>
    entry.check === '6b:A02-02' ? { check: entry.check, result: 'fail' }
      : entry.check === 'business-scenarios' ? { check: entry.check, result: 'failed' }
        : entry,
  );
  const receipt = buildReceipt({
    identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'failure',
    stack: failedBundle.stack, engine, files: failedBundle.files, evidenceFiles: failedBundle.evidenceFiles,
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
  const skipBundle = buildScenarioBundle({ tapText: skippedTap });
  const receiptSkip = buildReceipt({
    identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'success',
    stack: skipBundle.stack, engine, files: skipBundle.files, evidenceFiles: skipBundle.evidenceFiles,
  });
  assert.equal(receiptSkip.assertions.find(item => item.id === 'A07').status, 'failed');
  assert.equal(receiptSkip.conclusion, 'failed');

  // Omitted subtest (unexecuted) fails the owning assertion.
  const omittedTap = makeTap({ omitPrefix: 'A03-01' });
  const omitBundle = buildScenarioBundle({ tapText: omittedTap });
  const receiptOmit = buildReceipt({
    identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'success',
    stack: omitBundle.stack, engine, files: omitBundle.files, evidenceFiles: omitBundle.evidenceFiles,
  });
  assert.equal(receiptOmit.assertions.find(item => item.id === 'A03').status, 'failed');
  assert.equal(receiptOmit.assertions.find(item => item.id === 'A04').status, 'failed');
  assert.equal(receiptOmit.conclusion, 'failed');
});

test('missing or forged evidence fails receipt generation and archive verification', () => {
  const noTapFiles = defaultBundle.files.filter(name => name !== 'outreach-identity.tap');
  const receiptNoTap = make({
    files: noTapFiles,
    evidenceFiles: {
      'outreach-identity-receipt.json': defaultBundle.evidenceFiles['outreach-identity-receipt.json'],
      'finance-crossdb-receipt.json': defaultBundle.evidenceFiles['finance-crossdb-receipt.json'],
      'finance-crossdb-assertions.json': defaultBundle.evidenceFiles['finance-crossdb-assertions.json'],
    },
  });
  assert.equal(receiptNoTap.conclusion, 'failed');
  for (const id of ['A01', 'A02', 'A03', 'A04', 'A07', 'A14']) {
    assert.equal(receiptNoTap.assertions.find(item => item.id === id).status, 'failed');
  }
  assert.equal(receiptNoTap.assertions.find(item => item.id === 'A05').status, 'passed');
  assert.equal(receiptNoTap.assertions.find(item => item.id === 'A06').status, 'passed');

  const validReceipt = make();
  const forgedEmptyEvidence = {
    ...validReceipt,
    assertions: validReceipt.assertions.map(row => (row.id === 'A01' ? { ...row, evidence: [] } : row)),
  };
  assert.throws(() => checkReceipt(forgedEmptyEvidence, run, artifact, refs, now, []));

  const forgedNotRun = {
    ...validReceipt,
    assertions: validReceipt.assertions.map(row => (row.id === 'A05' ? { ...row, status: 'not_run', evidence: [] } : row)),
  };
  assert.throws(() => checkReceipt(forgedNotRun, run, artifact, refs, now, []));

  assert.throws(() => checkArchiveEvidence(validReceipt, noTapFiles, name => defaultBundle.archiveContents[name]));
  assert.throws(() => checkArchiveEvidence(validReceipt, defaultBundle.files, name => (name === 'outreach-identity.tap' ? '' : defaultBundle.archiveContents[name])));
  assert.throws(() => checkArchiveEvidence(
    validReceipt,
    defaultBundle.files,
    name => (name === 'outreach-identity.tap' ? makeTap({ omitPrefix: 'A14-02' }) : defaultBundle.archiveContents[name]),
  ));
  assert.throws(() => checkArchiveEvidence(
    validReceipt,
    defaultBundle.files,
    name => (name === 'finance-crossdb-assertions.json' ? makeFinanceAssertions([{ id: 'A06-03', passed: false, evidence: { x: 1 } }]) : defaultBundle.archiveContents[name]),
  ));
});

test('6c harness failure marks A05 and A06 failed while keeping passing 6b assertions visible', () => {
  const failureReceipt6c = JSON.stringify({
    schemaVersion: FINANCE_RECEIPT_SCHEMA_VERSION,
    outcome: 'failure',
    operation: 'harness',
    exitCode: 1,
    error: 'AssertionError: A05-04 isolated single engine-only totals must be null',
    patrolBinding: makeBinding('6c', {}),
  });
  const parsed6c = parseFinanceCrossdbEvidence(failureReceipt6c, '');
  assert.equal(parsed6c.receiptValid, false);
  assert.equal(parsed6c.allPassed, false);

  const failedStack = {
    ...defaultBundle.stack,
    outcome: 'failure',
    failurePhase: 'business-scenarios',
    checks: defaultBundle.stack.checks.map(entry =>
      entry.check.startsWith('6c:') || entry.check === 'finance-crossdb-harness' ||
      entry.check === 'scenario-finance-crossdb.sh' || entry.check === 'business-scenarios'
        ? { check: entry.check, result: 'failed' }
        : entry,
    ),
  };
  const receipt = make({
    outcome: 'failure',
    stack: failedStack,
    files: defaultBundle.files.filter(name => name !== 'finance-crossdb-assertions.json'),
    evidenceFiles: {
      'outreach-identity.tap': defaultBundle.evidenceFiles['outreach-identity.tap'],
      'outreach-identity-receipt.json': defaultBundle.evidenceFiles['outreach-identity-receipt.json'],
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
  const outerBundle = buildScenarioBundle({ tapText: outerFailTap });
  const receipt = buildReceipt({
    identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'success',
    stack: outerBundle.stack, engine, files: outerBundle.files, evidenceFiles: outerBundle.evidenceFiles,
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
  const failed = make({ stack: { ...defaultBundle.stack, checks: [] } });
  assert.equal(failed.conclusion, 'failed');
  assert.equal(make({ refs: null, finalRefs: null, outcome: 'cancelled', stack: null, engine: null }).conclusion, 'failed');
});

test('rejects application spoof, skipped steps and prior unsuccessful attempts', () => {
  assert.doesNotThrow(() => checkAttempt(run, [job], [check], 1));
  assert.throws(() => checkAttempt(run, [job], [{ ...check, app: { id: 1 } }], 1));
  assert.throws(() => checkAttempt(run, [{ ...job, steps: [] }], [check], 1));
  assert.throws(() => checkAttempt(run, [{ ...job, steps: job.steps.filter(s => s.name !== 'Run business patrol scenarios') }], [check], 1));
  assert.throws(() => checkAttempt({ ...run, run_attempt: 2 }, [job], [check], 2));
  assert.throws(() => checkAttempt({ ...run, conclusion: 'failure' }, [job], [check], 1));
});
