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
  inspectDockerInventory,
  parseFinanceCrossdbEvidence,
  parseOutreachIdentityTap,
  sha256Digest,
} from './evidence.mjs';
import {
  buildReceipt,
  checkArchiveEvidence,
  checkAttempt,
  checkReceipt,
  readExpectedMigrations,
  readExpectedMigrationsFromGit,
} from './patrol.mjs';

const hereDir = fileURLToPath(new URL('.', import.meta.url));
const at = '2026-12-01T08:00:00.000Z';
const now = Date.parse(at) + 1000;
const sha = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const backend = 'c'.repeat(40);
const refs = { saas: { sha, tree }, backend: { sha: backend, tree } };
const defaultExpectedMigrations = { saas: 58, backend: 287 };
const defaultInputs = {
  saas: sha,
  backend,
  saasTree: tree,
  backendTree: tree,
  launcher: sha,
  expectedMigrations: defaultExpectedMigrations,
};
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
    containerInventory: {
      preOk: true,
      postOk: true,
      preAttributionIds: [],
      postAttributionIds: [],
      unexpectedUnlabeledAttributionIds: [],
    },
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
    migrationsApplied: { ...defaultExpectedMigrations },
    assertionCount: FINANCE_CASE_IDS.length,
    assertionIds: [...FINANCE_CASE_IDS],
    patrolBinding: makeBinding('6c', { 'finance-crossdb-assertions.json': sha256Digest(assertionsText) }, bindingOverrides),
    ...overrides,
  });
}

function serializeChecksJsonl(checks) {
  return checks.map(entry => JSON.stringify(entry)).join('\n') + (checks.length ? '\n' : '');
}

function buildScenarioBundle({
  tapText = makeTap(),
  outreachReceiptText = null,
  financeAssertionsText = makeFinanceAssertions(),
  financeReceiptText = null,
  overrideChecks = null,
  stackOverrides = {},
  inputs = defaultInputs,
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
  ]).map(([checkName, result], idx) => ({ check: checkName, result, unix_seconds: 1796000000 + idx }));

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
  const checksJsonl = serializeChecksJsonl(stack.checks);
  const files = [
    'receipt.json', 'inputs.json', 'checks.jsonl', 'engine-health.json', 'event-delivery.json', 'network-control.json',
    ...['saas-api', 'saas-worker', 'engine-api', 'engine-customer', 'engine-platform']
      .map(service => 'network-' + service + '.json'),
    'outreach-identity.tap',
    'outreach-identity-receipt.json',
    'finance-crossdb-receipt.json',
    'finance-crossdb-assertions.json',
  ];
  const archiveContents = {
    'receipt.json': JSON.stringify(stack),
    'inputs.json': JSON.stringify(inputs),
    'checks.jsonl': checksJsonl,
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
  return { stack, inputs, checksJsonl, files, evidenceFiles, archiveContents };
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
  inputs: defaultBundle.inputs,
  expectedMigrations: defaultExpectedMigrations,
  checksJsonl: defaultBundle.checksJsonl,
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
  assert.doesNotThrow(() => checkArchiveEvidence(
    receipt,
    defaultBundle.files,
    name => defaultBundle.archiveContents[name],
    { expectedMigrations: defaultExpectedMigrations },
  ));
  assert.throws(() => checkReceipt(receipt, run, artifact, refs, now, ['A08']));
});

test('P1-1: generator and consumer independently count migrations and reject simultaneous inputs+6c tamper', () => {
  const validReceipt = make();

  // Case 1: 6c receipt reports 284 backend migrations while fixed input tree expects 287.
  const wrongMigReceipt = makeFinanceReceipt(defaultBundle.evidenceFiles['finance-crossdb-assertions.json'], {
    migrationsApplied: { saas: 58, backend: 284 },
  });
  const wrongMigBundle = buildScenarioBundle({ financeReceiptText: wrongMigReceipt });
  const resWrongMig = buildReceipt({
    identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'success',
    stack: wrongMigBundle.stack, engine, inputs: wrongMigBundle.inputs,
    expectedMigrations: defaultExpectedMigrations,
    checksJsonl: wrongMigBundle.checksJsonl, files: wrongMigBundle.files,
    evidenceFiles: wrongMigBundle.evidenceFiles,
  });
  assert.equal(resWrongMig.conclusion, 'failed');
  assert.equal(resWrongMig.assertions.find(item => item.id === 'A05').status, 'failed');
  assert.equal(resWrongMig.assertions.find(item => item.id === 'A06').status, 'failed');
  assert.throws(() => checkArchiveEvidence(
    validReceipt,
    wrongMigBundle.files,
    name => wrongMigBundle.archiveContents[name],
    { expectedMigrations: defaultExpectedMigrations },
  ));

  // Case 2: BOTH inputs.json AND 6c receipt are simultaneously forged to 284,
  // while independent tree count says 287 -> generator AND consumer must both fail.
  const forgedInputs = { ...defaultInputs, expectedMigrations: { saas: 58, backend: 284 } };
  const forgedBundle = buildScenarioBundle({ financeReceiptText: wrongMigReceipt, inputs: forgedInputs });
  const resSimultaneousTamper = buildReceipt({
    identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'success',
    stack: forgedBundle.stack, engine, inputs: forgedBundle.inputs,
    expectedMigrations: defaultExpectedMigrations,
    checksJsonl: forgedBundle.checksJsonl, files: forgedBundle.files,
    evidenceFiles: forgedBundle.evidenceFiles,
  });
  assert.equal(resSimultaneousTamper.conclusion, 'failed');
  assert.equal(resSimultaneousTamper.assertions.find(item => item.id === 'A05').status, 'failed');
  assert.equal(resSimultaneousTamper.assertions.find(item => item.id === 'A06').status, 'failed');
  assert.throws(() => checkArchiveEvidence(
    validReceipt,
    forgedBundle.files,
    name => forgedBundle.archiveContents[name],
    { expectedMigrations: defaultExpectedMigrations },
  ));

  // Missing independent expectedMigrations fails closed on both generator and consumer.
  const resNoIndependent = make({ expectedMigrations: null });
  assert.equal(resNoIndependent.conclusion, 'failed');
  assert.equal(resNoIndependent.assertions.find(item => item.id === 'A05').status, 'failed');
  assert.equal(resNoIndependent.assertions.find(item => item.id === 'A06').status, 'failed');
  assert.throws(() => checkArchiveEvidence(
    validReceipt,
    defaultBundle.files,
    name => defaultBundle.archiveContents[name],
    { expectedMigrations: null },
  ));

  // Case 3: readExpectedMigrations counts /migration.sql blobs and rejects truncated trees.
  const counted = readExpectedMigrations(refs, path => {
    if (path.includes('gain-saas')) {
      return {
        truncated: false,
        tree: [
          { type: 'blob', path: '20260101_init/migration.sql' },
          { type: 'blob', path: '20260102_wallet/migration.sql' },
          { type: 'blob', path: 'migration_lock.toml' },
        ],
      };
    }
    return {
      truncated: false,
      tree: [{ type: 'blob', path: '20260101_init/migration.sql' }],
    };
  });
  assert.deepEqual(counted, { saas: 2, backend: 1 });
  assert.throws(() => readExpectedMigrations(refs, () => ({ truncated: true, tree: [] })));

  // Case 4: readExpectedMigrationsFromGit + real patrol.mjs finalize CLI against real Git checkouts.
  const gitWorkDir = mkdtempSync(join(tmpdir(), 'patrol-p1-git-'));
  try {
    const initRepo = (name, migrationDirs) => {
      const repoDir = join(gitWorkDir, name);
      execFileSync('git', ['init', '-q', repoDir]);
      execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'ci@example.test']);
      execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'CI']);
      for (const relPath of migrationDirs) {
        execFileSync('mkdir', ['-p', join(repoDir, relPath)]);
        writeFileSync(join(repoDir, relPath, 'migration.sql'), '-- sql\n');
      }
      execFileSync('git', ['-C', repoDir, 'add', '.']);
      execFileSync('git', ['-C', repoDir, '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'init']);
      return {
        dir: repoDir,
        sha: execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        tree: execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim(),
      };
    };

    const saasRepo = initRepo('saas', [
      'apps/server/prisma/migrations/20260101_a',
      'apps/server/prisma/migrations/20260102_b',
    ]);
    const engineRepo = initRepo('engine', [
      'packages/db/prisma/migrations/20260101_x',
      'packages/db/prisma/migrations/20260102_y',
      'packages/db/prisma/migrations/20260103_z',
    ]);
    const gitRefs = {
      saas: { sha: saasRepo.sha, tree: saasRepo.tree },
      backend: { sha: engineRepo.sha, tree: engineRepo.tree },
    };

    // Untracked migration in working directory must not affect committed Git tree count.
    execFileSync('mkdir', ['-p', join(engineRepo.dir, 'packages/db/prisma/migrations/20990101_untracked')]);
    writeFileSync(join(engineRepo.dir, 'packages/db/prisma/migrations/20990101_untracked/migration.sql'), '-- dirty\n');

    assert.deepEqual(
      readExpectedMigrationsFromGit(gitRefs, { saasCheckout: saasRepo.dir, engineCheckout: engineRepo.dir }),
      { saas: 2, backend: 3 },
    );
    assert.throws(() => readExpectedMigrationsFromGit(
      { ...gitRefs, backend: { sha: engineRepo.sha, tree: '0'.repeat(40) } },
      { saasCheckout: saasRepo.dir, engineCheckout: engineRepo.dir },
    ));

    // End-to-end patrol.mjs finalize CLI check with simultaneously forged inputs.json + 6c receipt.
    const fakeBin = join(gitWorkDir, 'bin');
    const stateDir = join(gitWorkDir, 'state');
    const evidenceDir = join(gitWorkDir, 'evidence');
    execFileSync('mkdir', ['-p', fakeBin, stateDir, evidenceDir]);
    const fakeGh = join(fakeBin, 'gh');
    writeFileSync(fakeGh, [
      '#!/usr/bin/env bash',
      'if [[ "$2" == *"gain-saas"* ]]; then',
      `  printf '{"sha":"%s","commit":{"tree":{"sha":"%s"}}}\\n' '${saasRepo.sha}' '${saasRepo.tree}'`,
      'else',
      `  printf '{"sha":"%s","commit":{"tree":{"sha":"%s"}}}\\n' '${engineRepo.sha}' '${engineRepo.tree}'`,
      'fi',
    ].join('\n') + '\n');
    chmodSync(fakeGh, 0o755);

    const runCliFinalize = (claimedBackendCount) => {
      const cliStartedAt = new Date(Date.now() - 5000).toISOString();
      const cliTap = makeTap();
      const cliAssertions = makeFinanceAssertions();
      const cliBindingOverrides = {
        startedAt: cliStartedAt,
        executedAt: cliStartedAt,
        saasSha: saasRepo.sha,
        saasTree: saasRepo.tree,
        backendSha: engineRepo.sha,
        backendTree: engineRepo.tree,
      };
      const cliOutreachReceipt = makeOutreachReceipt(cliTap, {}, cliBindingOverrides);
      const cliFinanceReceipt = makeFinanceReceipt(cliAssertions, {
        migrationsApplied: { saas: 2, backend: claimedBackendCount },
      }, { ...cliBindingOverrides, backendMigrationBaselineSha: engineRepo.sha });
      const cliInputs = {
        saas: saasRepo.sha,
        backend: engineRepo.sha,
        saasTree: saasRepo.tree,
        backendTree: engineRepo.tree,
        launcher: saasRepo.sha,
        expectedMigrations: { saas: 2, backend: claimedBackendCount },
      };
      const cliBundle = buildScenarioBundle({
        tapText: cliTap,
        outreachReceiptText: cliOutreachReceipt,
        financeAssertionsText: cliAssertions,
        financeReceiptText: cliFinanceReceipt,
        inputs: cliInputs,
      });
      writeFileSync(join(stateDir, 'start.json'), JSON.stringify({ startedAt: cliStartedAt }));
      writeFileSync(join(stateDir, 'refs.json'), JSON.stringify(gitRefs));
      for (const [name, content] of Object.entries(cliBundle.archiveContents)) {
        writeFileSync(join(evidenceDir, name), content);
      }
      writeFileSync(join(evidenceDir, 'engine-image.json'), JSON.stringify({ ...engine, revision: engineRepo.sha }));
      const summaryFile = join(gitWorkDir, `summary-${claimedBackendCount}.md`);
      writeFileSync(summaryFile, '');
      let exitCode = 0;
      try {
        execFileSync('node', [join(hereDir, 'patrol.mjs'), 'finalize', stateDir, evidenceDir], {
          env: {
            ...process.env,
            PATH: `${fakeBin}:${process.env.PATH}`,
            GITHUB_REPOSITORY: identity.repository,
            GITHUB_REF: identity.ref,
            PATROL_WORKFLOW_SHA: saasRepo.sha,
            GITHUB_RUN_ID: String(identity.runId),
            GITHUB_RUN_ATTEMPT: String(identity.attempt),
            GITHUB_EVENT_NAME: identity.event,
            STACK_OUTCOME: 'success',
            SAAS_CHECKOUT: saasRepo.dir,
            ENGINE_CHECKOUT: engineRepo.dir,
            GITHUB_STEP_SUMMARY: summaryFile,
          },
          stdio: 'pipe',
        });
      } catch (err) {
        exitCode = err.status ?? 1;
      }
      return { exitCode, patrol: JSON.parse(readFileSync(join(evidenceDir, 'patrol.json'), 'utf8')) };
    };

    const forgedCli = runCliFinalize(1);
    assert.notEqual(forgedCli.exitCode, 0);
    assert.equal(forgedCli.patrol.conclusion, 'failed');
    assert.equal(forgedCli.patrol.assertions.find(item => item.id === 'A05').status, 'failed');
    assert.equal(forgedCli.patrol.assertions.find(item => item.id === 'A06').status, 'failed');

    const validCli = runCliFinalize(3);
    assert.equal(validCli.exitCode, 0);
    assert.equal(validCli.patrol.conclusion, 'passed');
    assert.equal(validCli.patrol.assertions.find(item => item.id === 'A05').status, 'passed');
    assert.equal(validCli.patrol.assertions.find(item => item.id === 'A06').status, 'passed');
  } finally {
    rmSync(gitWorkDir, { recursive: true, force: true });
  }
});

test('P2-1: checks.jsonl diverging from receipt.json.checks fails buildReceipt and checkArchiveEvidence', () => {
  const validReceipt = make();
  const tamperedChecksJsonl = defaultBundle.checksJsonl.replace(
    `"result":"${sha256Digest(defaultBundle.evidenceFiles['finance-crossdb-receipt.json'])}"`,
    `"result":"sha256:${'0'.repeat(64)}"`,
  );
  assert.notEqual(tamperedChecksJsonl, defaultBundle.checksJsonl);

  const resTampered = make({ checksJsonl: tamperedChecksJsonl });
  assert.equal(resTampered.conclusion, 'failed');
  for (const id of runnableIds) {
    assert.equal(resTampered.assertions.find(item => item.id === id).status, 'failed');
  }

  assert.throws(() => checkArchiveEvidence(
    validReceipt,
    defaultBundle.files,
    name => (name === 'checks.jsonl' ? tamperedChecksJsonl : defaultBundle.archiveContents[name]),
    { expectedMigrations: defaultExpectedMigrations },
  ));

  // Truncated checks.jsonl (like a 1-line synthetic file) must also be rejected.
  const truncatedJsonl = '{"check":"prepare","result":"pass","unix_seconds":1796000000}\n';
  assert.equal(make({ checksJsonl: truncatedJsonl }).conclusion, 'failed');
  assert.throws(() => checkArchiveEvidence(
    validReceipt,
    defaultBundle.files,
    name => (name === 'checks.jsonl' ? truncatedJsonl : defaultBundle.archiveContents[name]),
    { expectedMigrations: defaultExpectedMigrations },
  ));
});

test('P1-2: consumer enforces A08–A13 as blocked and rejects forged passed, missing, or altered blocked entries', () => {
  const validReceipt = make();

  // Forged receipt marking A08 as passed with evidence must be rejected by checkReceipt and checkArchiveEvidence,
  // including when A08 is requested in required assertions.
  const forgedA08Passed = {
    ...validReceipt,
    assertions: validReceipt.assertions.map(row =>
      row.id === 'A08' ? { id: 'A08', status: 'passed', evidence: ['checks.jsonl'] } : row,
    ),
  };
  assert.throws(() => checkReceipt(forgedA08Passed, run, artifact, refs, now, []));
  assert.throws(() => checkReceipt(forgedA08Passed, run, artifact, refs, now, ['A08']));
  assert.throws(() => checkArchiveEvidence(
    forgedA08Passed,
    defaultBundle.files,
    name => defaultBundle.archiveContents[name],
    { expectedMigrations: defaultExpectedMigrations },
  ));

  // Forged receipt changing A09 to not_run or changing A10 reason or adding evidence must be rejected.
  const forgedA09NotRun = {
    ...validReceipt,
    assertions: validReceipt.assertions.map(row =>
      row.id === 'A09' ? { ...row, status: 'not_run' } : row,
    ),
  };
  assert.throws(() => checkReceipt(forgedA09NotRun, run, artifact, refs, now, []));

  const forgedA10Reason = {
    ...validReceipt,
    assertions: validReceipt.assertions.map(row =>
      row.id === 'A10' ? { ...row, reason: 'custom reason' } : row,
    ),
  };
  assert.throws(() => checkReceipt(forgedA10Reason, run, artifact, refs, now, []));

  const missingA11 = {
    ...validReceipt,
    assertions: validReceipt.assertions.filter(row => row.id !== 'A11'),
  };
  assert.throws(() => checkReceipt(missingA11, run, artifact, refs, now, []));
});

test('B1: swapping old 284-migration 6c evidence (single file or full pair) fails finalize and verify-patrol', () => {
  const validReceipt = make();
  const oldAssertions = makeFinanceAssertions([{ id: 'A06-01', passed: true, evidence: { historicalRun: '46384938111' } }]);
  const oldUnboundReceipt = JSON.stringify({
    schemaVersion: FINANCE_RECEIPT_SCHEMA_VERSION,
    outcome: 'success',
    durationMs: 22338,
    migrationsApplied: { saas: 58, backend: 284 },
    assertionCount: 12,
    assertionIds: [...FINANCE_CASE_IDS],
  });
  const oldBackendSha = 'e'.repeat(40);
  const oldBoundReceipt = makeFinanceReceipt(oldAssertions, { migrationsApplied: { saas: 58, backend: 284 } }, {
    runId: 99,
    backendSha: oldBackendSha,
    backendMigrationBaselineSha: oldBackendSha,
  });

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
      { expectedMigrations: defaultExpectedMigrations },
    ));
  }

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
    { expectedMigrations: defaultExpectedMigrations },
  ));

  for (const swappedReceipt of [oldUnboundReceipt, oldBoundReceipt]) {
    const tamperedBundle = buildScenarioBundle({
      financeReceiptText: swappedReceipt,
      financeAssertionsText: oldAssertions,
    });
    const resBoth = buildReceipt({
      identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'success',
      stack: tamperedBundle.stack, engine, inputs: tamperedBundle.inputs,
      expectedMigrations: defaultExpectedMigrations,
      checksJsonl: tamperedBundle.checksJsonl, files: tamperedBundle.files,
      evidenceFiles: tamperedBundle.evidenceFiles,
    });
    assert.equal(resBoth.conclusion, 'failed');
    assert.equal(resBoth.assertions.find(item => item.id === 'A05').status, 'failed');
    assert.equal(resBoth.assertions.find(item => item.id === 'A06').status, 'failed');
    assert.throws(() => checkArchiveEvidence(
      validReceipt,
      tamperedBundle.files,
      name => tamperedBundle.archiveContents[name],
      { expectedMigrations: defaultExpectedMigrations },
    ));
  }
});

test('B1: swapping old 6b TAP or receipt or mismatched binding fails finalize and verify-patrol', () => {
  const validReceipt = make();
  const otherTap = makeTap() + '# stale comment from prior run\n';
  const oldRun6bReceipt = makeOutreachReceipt(otherTap, {}, { runId: 7, saasSha: 'f'.repeat(40) });

  const resTapSwap = make({
    evidenceFiles: { ...defaultBundle.evidenceFiles, 'outreach-identity.tap': otherTap },
  });
  assert.equal(resTapSwap.conclusion, 'failed');
  assert.equal(resTapSwap.assertions.find(item => item.id === 'A01').status, 'failed');
  assert.throws(() => checkArchiveEvidence(
    validReceipt,
    defaultBundle.files,
    name => (name === 'outreach-identity.tap' ? otherTap : defaultBundle.archiveContents[name]),
    { expectedMigrations: defaultExpectedMigrations },
  ));

  const staleBundle = buildScenarioBundle({ tapText: otherTap, outreachReceiptText: oldRun6bReceipt });
  const resBoth6b = buildReceipt({
    identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'success',
    stack: staleBundle.stack, engine, inputs: staleBundle.inputs,
    expectedMigrations: defaultExpectedMigrations,
    checksJsonl: staleBundle.checksJsonl, files: staleBundle.files,
    evidenceFiles: staleBundle.evidenceFiles,
  });
  assert.equal(resBoth6b.conclusion, 'failed');
  for (const id of ['A01', 'A02', 'A03', 'A04', 'A07', 'A14']) {
    assert.equal(resBoth6b.assertions.find(item => item.id === id).status, 'failed');
  }
  assert.throws(() => checkArchiveEvidence(
    validReceipt,
    staleBundle.files,
    name => staleBundle.archiveContents[name],
    { expectedMigrations: defaultExpectedMigrations },
  ));

  const outOfWindow6b = makeOutreachReceipt(defaultBundle.evidenceFiles['outreach-identity.tap'], {}, {
    executedAt: '2026-12-01T07:59:59.000Z',
  });
  const outOfWindowBundle = buildScenarioBundle({ outreachReceiptText: outOfWindow6b });
  const resWindow = buildReceipt({
    identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'success',
    stack: outOfWindowBundle.stack, engine, inputs: outOfWindowBundle.inputs,
    expectedMigrations: defaultExpectedMigrations,
    checksJsonl: outOfWindowBundle.checksJsonl, files: outOfWindowBundle.files,
    evidenceFiles: outOfWindowBundle.evidenceFiles,
  });
  assert.equal(resWindow.conclusion, 'failed');
  assert.throws(() => checkArchiveEvidence(
    validReceipt,
    outOfWindowBundle.files,
    name => outOfWindowBundle.archiveContents[name],
    { expectedMigrations: defaultExpectedMigrations },
  ));
});

function dockerJsonLine({ id, names, state = 'running', sentinel = '', run6b = '', run6c = '' }) {
  return JSON.stringify({ id, names, state, sentinel, run6b, run6c });
}

function runCleanupHarness(dir, driverFile, fnName, expectedCheck, dockerBody, extraEnv = {}) {
  const fakeBin = join(dir, 'bin');
  const evidenceDir = join(dir, 'evidence');
  execFileSync('mkdir', ['-p', fakeBin, evidenceDir]);
  const fakeDocker = join(fakeBin, 'docker');
  const rmLog = join(evidenceDir, `rm-${Math.random().toString(16).slice(2)}.log`);
  const checksFile = join(evidenceDir, `${expectedCheck}-${Math.random().toString(16).slice(2)}.jsonl`);
  writeFileSync(rmLog, '');
  writeFileSync(checksFile, '');
  writeFileSync(fakeDocker, `#!/usr/bin/env bash\nexport RM_LOG="${rmLog}"\n${dockerBody}\n`);
  chmodSync(fakeDocker, 0o755);
  const sentinel = 'ci6a-42-1-baseline';
  const envExports = Object.entries(extraEnv).map(([k, v]) => `export ${k}=${JSON.stringify(v)}`);
  const script = [
    'set -Eeuo pipefail',
    `export PATH="${fakeBin}:$PATH"`,
    'export GITHUB_RUN_ID=42',
    'export GITHUB_RUN_ATTEMPT=1',
    `export EVIDENCE_MJS="${join(hereDir, 'evidence.mjs')}"`,
    ...envExports,
    `project="${sentinel}"`,
    `evidence="${evidenceDir}"`,
    `record() { jq -cn --arg check "$1" --arg result "$2" '{check:$check,result:$result}' >> "${checksFile}"; }`,
    `eval "$(sed -n '/^${fnName}()/,/^}/p' "${join(hereDir, 'scenarios', driverFile)}")"`,
    `${fnName}`,
  ].join('\n');
  let exitCode = 0;
  try {
    execFileSync('bash', ['-c', script], { stdio: 'pipe' });
  } catch (err) {
    exitCode = err.status ?? 1;
  }
  const entries = readFileSync(checksFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].check, expectedCheck);
  return {
    exitCode,
    result: entries[0].result,
    rmLog: readFileSync(rmLog, 'utf8').trim().split('\n').filter(Boolean),
  };
}

test('M1: cleanup inventory rejects exit 125, exit 0 empty stdout, and missing sentinel, accepting only sentinel-verified clean', () => {
  const dir = mkdtempSync(join(tmpdir(), 'patrol-m1-cleanup-'));
  try {
    const sentinel = 'ci6a-42-1-baseline';
    const sentinelJson = dockerJsonLine({ id: 'aaaaaaaaaaaa', names: `${sentinel}-pg`, sentinel });
    const otherJson = dockerJsonLine({ id: 'dddddddddddd', names: 'other-container', sentinel: 'other-stack' });
    const leftover6bJson = dockerJsonLine({ id: 'bbbbbbbbbbbb', names: 'gain-attribution-999-abcd', run6b: '42-1' });
    const leftover6cJson = dockerJsonLine({ id: 'cccccccccccc', names: 'finance-crossdb-pg-42-1', run6c: '42-1' });

    for (const [driverFile, fnName, expectedCheck, leftoverJson] of [
      ['outreach-identity.sh', 'verify_outreach_cleanup', 'outreach-identity-cleanup', leftover6bJson],
      ['finance-crossdb.sh', 'verify_finance_cleanup', 'finance-crossdb-cleanup', leftover6cJson],
    ]) {
      // 1. Exit 125 with empty stdout -> inventory_failed
      const r1 = runCleanupHarness(dir, driverFile, fnName, expectedCheck, 'exit 125');
      assert.notEqual(r1.exitCode, 0);
      assert.equal(r1.result, 'inventory_failed');

      // 2. Exit 0 with empty stdout (broken/no-op docker) -> inventory_failed (NOT clean!)
      const r2 = runCleanupHarness(dir, driverFile, fnName, expectedCheck, 'exit 0');
      assert.notEqual(r2.exitCode, 0);
      assert.equal(r2.result, 'inventory_failed');

      // 3. Exit 0 with unrelated container output (missing 6a sentinel) -> inventory_failed
      const r3 = runCleanupHarness(dir, driverFile, fnName, expectedCheck, `printf '%s\\n' '${otherJson}'\nexit 0`);
      assert.notEqual(r3.exitCode, 0);
      assert.equal(r3.result, 'inventory_failed');

      // 4. Exit 0 with live 6a sentinel present and 0 target containers -> clean
      const r4 = runCleanupHarness(dir, driverFile, fnName, expectedCheck, `printf '%s\\n' '${sentinelJson}'\nexit 0`);
      assert.equal(r4.exitCode, 0);
      assert.equal(r4.result, 'clean');

      // 5. Exit 0 with live 6a sentinel AND leftover target container -> attempts rm and fails with leftover_found
      const r5 = runCleanupHarness(
        dir, driverFile, fnName, expectedCheck,
        `if [[ "$1" == "rm" ]]; then printf '%s\\n' "$*" >> "$RM_LOG"; exit 0; fi\nprintf '%s\\n%s\\n' '${sentinelJson}' '${leftoverJson}'\nexit 0`,
      );
      assert.notEqual(r5.exitCode, 0);
      assert.match(r5.result, /^leftover_found=1,removeExit=0,remaining=1$/);
      assert.equal(r5.rmLog.length, 1);
    }

    const failedCleanupChecks = defaultBundle.stack.checks.map(entry =>
      entry.check === 'outreach-identity-cleanup' || entry.check === 'finance-crossdb-cleanup'
        ? { ...entry, result: 'inventory_failed' }
        : entry.check === 'business-scenarios'
          ? { ...entry, result: 'failed' }
          : entry,
    );
    const receipt = make({
      stack: { ...defaultBundle.stack, checks: failedCleanupChecks },
      checksJsonl: serializeChecksJsonl(failedCleanupChecks),
      outcome: 'failure',
    });
    assert.equal(receipt.conclusion, 'failed');
    for (const id of runnableIds) {
      assert.equal(receipt.assertions.find(item => item.id === id).status, 'failed');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-2: structured Docker inventory rejects duplicate keys, duplicate IDs, oversized lines, trailing blank lines, stderr warnings, spoofed/stopped sentinels, and pipe-containing labels', () => {
  const dir = mkdtempSync(join(tmpdir(), 'patrol-p22-inventory-'));
  try {
    const sentinel = 'ci6a-42-1-baseline';
    const sentinelJson = dockerJsonLine({ id: 'aaaaaaaaaaaa', names: `${sentinel}-pg`, state: 'running', sentinel });

    // 1. Duplicate keys in the same JSON line (literal and Unicode-escaped).
    const dupSentinelKey = `{"id":"aaaaaaaaaaaa","names":"${sentinel}-pg","state":"running","sentinel":"other","sentinel":"${sentinel}","run6b":"","run6c":""}`;
    const dupUnicodeKey = `{"id":"aaaaaaaaaaaa","names":"${sentinel}-pg","state":"running","\\u0073entinel":"other","sentinel":"${sentinel}","run6b":"","run6c":""}`;
    const dupRun6bKey = `{"id":"bbbbbbbbbbbb","names":"gain-attribution-1-abcd","state":"running","sentinel":"","run6b":"42-1","run6b":"","run6c":""}`;
    assert.equal(inspectDockerInventory(`${dupSentinelKey}\n`, { sentinel, targetField: 'run6b', targetValue: '42-1' }).reason, 'duplicate_key');
    assert.equal(inspectDockerInventory(`${dupUnicodeKey}\n`, { sentinel, targetField: 'run6b', targetValue: '42-1' }).reason, 'duplicate_key');
    assert.equal(inspectDockerInventory(`${sentinelJson}\n${dupRun6bKey}\n`, { sentinel, targetField: 'run6b', targetValue: '42-1' }).reason, 'duplicate_key');

    // 2. Duplicate container IDs (exact and 12-char vs 64-char prefix conflict).
    const conflictingSameId = dockerJsonLine({ id: 'aaaaaaaaaaaa', names: 'other-service', state: 'exited', sentinel: 'other' });
    const conflictingFullId = dockerJsonLine({ id: `aaaaaaaaaaaa${'0'.repeat(52)}`, names: 'other-service', state: 'running', sentinel: '' });
    assert.equal(inspectDockerInventory(`${sentinelJson}\n${conflictingSameId}\n`, { sentinel, targetField: 'run6c', targetValue: '42-1' }).reason, 'duplicate_container_id');
    assert.equal(inspectDockerInventory(`${sentinelJson}\n${conflictingFullId}\n`, { sentinel, targetField: 'run6c', targetValue: '42-1' }).reason, 'duplicate_container_id');

    // 3. Oversized lines: 256 KiB container name AND 256 KiB trailing spaces.
    const hugeNameLine = dockerJsonLine({ id: 'bbbbbbbbbbbb', names: 'a'.repeat(256 * 1024), state: 'running' });
    const hugeTrailingSpaceLine = `${sentinelJson}${' '.repeat(256 * 1024)}`;
    assert.equal(inspectDockerInventory(`${sentinelJson}\n${hugeNameLine}\n`, { sentinel, targetField: 'run6b', targetValue: '42-1' }).reason, 'line_too_long');
    assert.equal(inspectDockerInventory(`${hugeTrailingSpaceLine}\n`, { sentinel, targetField: 'run6b', targetValue: '42-1' }).reason, 'line_too_long');

    // 4. Extra trailing LF blank line (must NOT be silently stripped).
    assert.equal(inspectDockerInventory(`${sentinelJson}\n\n`, { sentinel, targetField: 'run6b', targetValue: '42-1' }).reason, 'blank_line');

    // 5. Spoofed sentinel name (<sentinel>-x) and stopped sentinel (state: exited).
    const spoofedSentinelName = dockerJsonLine({ id: 'aaaaaaaaaaaa', names: `${sentinel}-x`, state: 'running', sentinel });
    const stoppedSentinel = dockerJsonLine({ id: 'aaaaaaaaaaaa', names: `${sentinel}-pg`, state: 'exited', sentinel });
    assert.equal(inspectDockerInventory(`${spoofedSentinelName}\n`, { sentinel, targetField: 'run6b', targetValue: '42-1' }).reason, 'missing_sentinel');
    assert.equal(inspectDockerInventory(`${stoppedSentinel}\n`, { sentinel, targetField: 'run6c', targetValue: '42-1' }).reason, 'missing_sentinel');

    // 6. Malformed IDs, missing keys, unstructured lines, legacy pipe format, and pipe-containing labels.
    assert.equal(inspectDockerInventory(`${sentinelJson}\n${dockerJsonLine({ id: '', names: 'broken-empty-id' })}\n`, { sentinel, targetField: 'run6b', targetValue: '42-1' }).ok, false);
    assert.equal(inspectDockerInventory(`${sentinelJson}\n${dockerJsonLine({ id: 'not-hex-id!!', names: 'bad-id' })}\n`, { sentinel, targetField: 'run6c', targetValue: '42-1' }).ok, false);
    assert.equal(inspectDockerInventory(`${sentinelJson}\n{"id":"bbbbbbbbbbbb","names":"missing-keys"}\n`, { sentinel, targetField: 'run6b', targetValue: '42-1' }).ok, false);
    assert.equal(inspectDockerInventory(`${sentinelJson}\ngarbled unstructured line\n`, { sentinel, targetField: 'run6c', targetValue: '42-1' }).ok, false);
    assert.equal(inspectDockerInventory(`aaaaaaaaaaaa|${sentinel}-pg|${sentinel}\n`, { sentinel, targetField: 'run6b', targetValue: '42-1' }).ok, false);

    const pipeSpoof = dockerJsonLine({
      id: 'deadbeef1234',
      names: 'other-service',
      state: 'running',
      sentinel: `other|${sentinel}`,
      run6b: 'other|42-1',
      run6c: 'other|42-1',
    });
    assert.equal(inspectDockerInventory(`${pipeSpoof}\n`, { sentinel, targetField: 'run6c', targetValue: '42-1' }).ok, false);
    const pipeWithRealTarget = dockerJsonLine({
      id: 'deadbeef5678',
      names: 'finance-crossdb-pg-42-1',
      state: 'running',
      sentinel: 'unrelated|pipe|value',
      run6b: 'noise|pipe',
      run6c: '42-1',
    });
    const pipeTargetRes = inspectDockerInventory(
      `${sentinelJson}\n${pipeWithRealTarget}\n`,
      { sentinel, targetField: 'run6c', targetValue: '42-1' },
    );
    assert.equal(pipeTargetRes.ok, true);
    assert.deepEqual(pipeTargetRes.matches, ['deadbeef5678']);

    // End-to-end checks through BOTH real Bash cleanup functions (including raw stdout/stderr temp-file capture).
    const bashMalformedScripts = [
      // Duplicate keys
      `printf '%s\\n' '${dupSentinelKey}'\nexit 0`,
      `printf '%s\\n%s\\n' '${sentinelJson}' '${dupRun6bKey}'\nexit 0`,
      // Duplicate container IDs
      `printf '%s\\n%s\\n' '${sentinelJson}' '${conflictingSameId}'\nexit 0`,
      // 256 KiB container name & 256 KiB trailing spaces
      `node -e 'process.stdout.write(${JSON.stringify(`${sentinelJson}\n`)}); process.stdout.write(JSON.stringify({id:"bbbbbbbbbbbb",names:"a".repeat(256*1024),state:"running",sentinel:"",run6b:"",run6c:""}) + "\\n")'\nexit 0`,
      `node -e 'process.stdout.write(${JSON.stringify(sentinelJson)} + " ".repeat(256*1024) + "\\n")'\nexit 0`,
      // Extra trailing LF blank line (preserved because no command substitution is used)
      `printf '%s\\n\\n' '${sentinelJson}'\nexit 0`,
      // Docker exits 0 with valid stdout AND non-empty stderr warning
      `printf '%s\\n' '${sentinelJson}'\nprintf 'WARNING: incomplete list\\n' >&2\nexit 0`,
      // Spoofed sentinel name <sentinel>-x and stopped sentinel
      `printf '%s\\n' '${spoofedSentinelName}'\nexit 0`,
      `printf '%s\\n' '${stoppedSentinel}'\nexit 0`,
      // Missing/invalid ID, missing keys, unstructured line, legacy pipe format
      `printf '%s\\n%s\\n' '${sentinelJson}' '${dockerJsonLine({ id: '', names: 'missing-id-box' })}'\nexit 0`,
      `printf '%s\\nWARNING: truncated daemon line\\n' '${sentinelJson}'\nexit 0`,
      `printf '%s\\n' '${pipeSpoof}'\nexit 0`,
    ];

    for (const [driverFile, fnName, expectedCheck] of [
      ['outreach-identity.sh', 'verify_outreach_cleanup', 'outreach-identity-cleanup'],
      ['finance-crossdb.sh', 'verify_finance_cleanup', 'finance-crossdb-cleanup'],
    ]) {
      for (const dockerScript of bashMalformedScripts) {
        const res = runCleanupHarness(dir, driverFile, fnName, expectedCheck, dockerScript);
        assert.notEqual(res.exitCode, 0, `${driverFile} must fail on malformed/stderr/spoofed payload`);
        assert.equal(res.result, 'inventory_failed', `${driverFile} must record inventory_failed`);
      }
      // Valid running sentinel + unrelated container whose labels contain '|' stays clean without corruption.
      const cleanWithPipe = runCleanupHarness(
        dir, driverFile, fnName, expectedCheck,
        `printf '%s\\n%s\\n' '${sentinelJson}' '${pipeSpoof}'\nexit 0`,
      );
      assert.equal(cleanWithPipe.exitCode, 0);
      assert.equal(cleanWithPipe.result, 'clean');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-4: 6b cleanup scopes deletion to run-unique label, flags newly appeared unlabeled gain-attribution-* as inventory_failed without deleting, and records pre/post IDs in receipt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'patrol-p24-scope-'));
  try {
    const sentinel = 'ci6a-42-1-baseline';
    const sentinelJson = dockerJsonLine({ id: 'aaaaaaaaaaaa', names: `${sentinel}-pg`, state: 'running', sentinel });
    const preUnlabeledAttr = dockerJsonLine({ id: '111111111111', names: 'gain-attribution-100-aaaa' });
    const preOtherRunAttr = dockerJsonLine({ id: '222222222222', names: 'gain-attribution-200-bbbb', run6b: '99-1' });
    const newUnlabeledAttr = dockerJsonLine({ id: '555555555555', names: 'gain-attribution-555-abcd' });
    const thisRunAttr = dockerJsonLine({ id: '333333333333', names: 'gain-attribution-300-cccc', run6b: '42-1' });

    const preFile = join(dir, 'pre-ids.json');
    const postCleanFile = join(dir, 'post-clean-ids.json');
    const postLeakFile = join(dir, 'post-leak-ids.json');

    // Step 1: capture pre-run inventory containing two pre-existing third-party gain-attribution-* containers.
    const rPre = runCleanupHarness(
      dir, 'outreach-identity.sh', 'capture_outreach_pre_inventory', 'outreach-identity-pre-inventory',
      `printf '%s\\n%s\\n%s\\n' '${sentinelJson}' '${preUnlabeledAttr}' '${preOtherRunAttr}'\nexit 0`,
      { OUTREACH_PRE_IDS_FILE: preFile },
    );
    assert.equal(rPre.exitCode, 0);
    assert.equal(rPre.result, 'ok');
    assert.deepEqual(JSON.parse(readFileSync(preFile, 'utf8')), {
      ok: true,
      attributionIds: ['111111111111', '222222222222'],
    });

    // Case 1: post-run sees ONLY those pre-existing third-party gain-attribution-* containers -> clean, NEVER deleted.
    const rClean = runCleanupHarness(
      dir, 'outreach-identity.sh', 'verify_outreach_cleanup', 'outreach-identity-cleanup',
      [
        'if [[ "$1" == "rm" ]]; then printf "%s\\n" "$*" >> "$RM_LOG"; exit 0; fi',
        `printf '%s\\n%s\\n%s\\n' '${sentinelJson}' '${preUnlabeledAttr}' '${preOtherRunAttr}'`,
        'exit 0',
      ].join('\n'),
      { OUTREACH_PRE_IDS_FILE: preFile, OUTREACH_POST_IDS_FILE: postCleanFile },
    );
    assert.equal(rClean.exitCode, 0);
    assert.equal(rClean.result, 'clean');
    assert.deepEqual(rClean.rmLog, []);
    assert.deepEqual(JSON.parse(readFileSync(postCleanFile, 'utf8')), {
      ok: true,
      attributionIds: ['111111111111', '222222222222'],
      labeledMatches: [],
      unexpectedUnlabeled: [],
    });

    // Case 2: a NEW unlabeled gain-attribution-555-abcd appears after pre-run snapshot ->
    // MUST record inventory_failed and MUST NOT delete it (empty rmLog).
    const rNewUnlabeled = runCleanupHarness(
      dir, 'outreach-identity.sh', 'verify_outreach_cleanup', 'outreach-identity-cleanup',
      [
        'if [[ "$1" == "rm" ]]; then printf "%s\\n" "$*" >> "$RM_LOG"; exit 0; fi',
        `printf '%s\\n%s\\n%s\\n%s\\n' '${sentinelJson}' '${preUnlabeledAttr}' '${preOtherRunAttr}' '${newUnlabeledAttr}'`,
        'exit 0',
      ].join('\n'),
      { OUTREACH_PRE_IDS_FILE: preFile, OUTREACH_POST_IDS_FILE: postLeakFile },
    );
    assert.notEqual(rNewUnlabeled.exitCode, 0);
    assert.equal(rNewUnlabeled.result, 'inventory_failed');
    assert.deepEqual(rNewUnlabeled.rmLog, []);
    assert.deepEqual(JSON.parse(readFileSync(postLeakFile, 'utf8')), {
      ok: true,
      attributionIds: ['111111111111', '222222222222', '555555555555'],
      labeledMatches: [],
      unexpectedUnlabeled: ['555555555555'],
    });

    // Case 2b: standalone verify_outreach_cleanup (no preFile) receiving unlabeled gain-attribution-555-abcd
    // also fails closed with inventory_failed and empty rmLog.
    const rStandaloneUnlabeled = runCleanupHarness(
      dir, 'outreach-identity.sh', 'verify_outreach_cleanup', 'outreach-identity-cleanup',
      [
        'if [[ "$1" == "rm" ]]; then printf "%s\\n" "$*" >> "$RM_LOG"; exit 0; fi',
        `printf '%s\\n%s\\n' '${sentinelJson}' '${newUnlabeledAttr}'`,
        'exit 0',
      ].join('\n'),
    );
    assert.notEqual(rStandaloneUnlabeled.exitCode, 0);
    assert.equal(rStandaloneUnlabeled.result, 'inventory_failed');
    assert.deepEqual(rStandaloneUnlabeled.rmLog, []);

    // Case 3: when this run's labeled container IS leaked alongside pre-existing third-party gain-attribution-* containers,
    // ONLY this run's container ID (333333333333) is passed to docker rm -fv.
    const rScopedRm = runCleanupHarness(
      dir, 'outreach-identity.sh', 'verify_outreach_cleanup', 'outreach-identity-cleanup',
      [
        'if [[ "$1" == "rm" ]]; then printf "%s\\n" "$*" >> "$RM_LOG"; exit 0; fi',
        `printf '%s\\n%s\\n%s\\n%s\\n' '${sentinelJson}' '${preUnlabeledAttr}' '${preOtherRunAttr}' '${thisRunAttr}'`,
        'exit 0',
      ].join('\n'),
      { OUTREACH_PRE_IDS_FILE: preFile },
    );
    assert.notEqual(rScopedRm.exitCode, 0);
    assert.match(rScopedRm.result, /^leftover_found=1,removeExit=0,remaining=1$/);
    assert.deepEqual(rScopedRm.rmLog, ['rm -fv 333333333333']);

    // Case 4: bind-6b writes pre/post ID lists into outreach-identity-receipt.json and fails receipt when unexpectedUnlabeled is non-empty.
    const stateDir = join(dir, 'patrol-state');
    execFileSync('mkdir', ['-p', stateDir]);
    writeFileSync(join(stateDir, 'start.json'), JSON.stringify({ startedAt: at }));
    writeFileSync(join(stateDir, 'refs.json'), JSON.stringify(refs));
    const tapPath = join(dir, 'outreach.tap');
    writeFileSync(tapPath, makeTap());
    const cleanReceiptPath = join(dir, 'clean-receipt.json');
    const leakReceiptPath = join(dir, 'leak-receipt.json');
    const bindEnv = {
      ...process.env,
      PATROL_STATE: stateDir,
      GITHUB_RUN_ID: String(identity.runId),
      GITHUB_RUN_ATTEMPT: String(identity.attempt),
      SAAS_SHA: refs.saas.sha,
      SAAS_TREE: refs.saas.tree,
      ENGINE_SHA: refs.backend.sha,
      ENGINE_TREE: refs.backend.tree,
    };
    execFileSync('node', [join(hereDir, 'evidence.mjs'), 'bind-6b', tapPath, cleanReceiptPath, '0', '0', '0', preFile, postCleanFile], { env: bindEnv });
    execFileSync('node', [join(hereDir, 'evidence.mjs'), 'bind-6b', tapPath, leakReceiptPath, '0', '0', '0', preFile, postLeakFile], { env: bindEnv });
    const cleanReceipt = JSON.parse(readFileSync(cleanReceiptPath, 'utf8'));
    const leakReceipt = JSON.parse(readFileSync(leakReceiptPath, 'utf8'));
    assert.equal(cleanReceipt.outcome, 'success');
    assert.deepEqual(cleanReceipt.containerInventory, {
      preOk: true,
      postOk: true,
      preAttributionIds: ['111111111111', '222222222222'],
      postAttributionIds: ['111111111111', '222222222222'],
      unexpectedUnlabeledAttributionIds: [],
    });
    assert.equal(leakReceipt.outcome, 'failure');
    assert.deepEqual(leakReceipt.containerInventory, {
      preOk: true,
      postOk: true,
      preAttributionIds: ['111111111111', '222222222222'],
      postAttributionIds: ['111111111111', '222222222222', '555555555555'],
      unexpectedUnlabeledAttributionIds: ['555555555555'],
    });
    // Receipt with non-empty unexpectedUnlabeledAttributionIds must fail buildReceipt.
    const leakBundle = buildScenarioBundle({ outreachReceiptText: JSON.stringify(leakReceipt) });
    assert.equal(
      buildReceipt({
        identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'success',
        stack: leakBundle.stack, engine, inputs: leakBundle.inputs,
        expectedMigrations: defaultExpectedMigrations,
        checksJsonl: leakBundle.checksJsonl, files: leakBundle.files,
        evidenceFiles: leakBundle.evidenceFiles,
      }).conclusion,
      'failed',
    );

    // Case 5: install_outreach_docker_wrapper injects --label ci.gain.outreach-identity.run=<run>-<attempt>
    // on `docker run` and passes other subcommands verbatim.
    const wrapperDir = join(dir, 'wrapper');
    const mockRealDocker = join(dir, 'real-docker');
    const callLog = join(dir, 'wrapper-calls.log');
    writeFileSync(callLog, '');
    writeFileSync(mockRealDocker, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${callLog}"\n`);
    chmodSync(mockRealDocker, 0o755);
    const wrapScript = [
      'set -Eeuo pipefail',
      `eval "$(sed -n '/^install_outreach_docker_wrapper()/,/^}/p' "${join(hereDir, 'scenarios', 'outreach-identity.sh')}")"`,
      `install_outreach_docker_wrapper "${wrapperDir}" "${mockRealDocker}" "42-1"`,
      `"${wrapperDir}/docker" run -d --rm --name gain-attribution-1-abcd postgres:16-alpine`,
      `"${wrapperDir}/docker" rm -f gain-attribution-1-abcd`,
    ].join('\n');
    execFileSync('bash', ['-c', wrapScript], { stdio: 'pipe' });
    const calls = readFileSync(callLog, 'utf8').trim().split('\n');
    assert.deepEqual(calls, [
      'run --label ci.gain.outreach-identity.run=42-1 -d --rm --name gain-attribution-1-abcd postgres:16-alpine',
      'rm -f gain-attribution-1-abcd',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P3-1: non-ASCII migration directory names are counted identically by git ls-tree -z, launcher.sh, and GitHub Trees API', () => {
  const dir = mkdtempSync(join(tmpdir(), 'patrol-p31-unicode-'));
  try {
    const initRepo = (name, migrationDirs) => {
      const repoDir = join(dir, name);
      execFileSync('git', ['init', '-q', repoDir]);
      execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'ci@example.test']);
      execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'CI']);
      for (const relPath of migrationDirs) {
        execFileSync('mkdir', ['-p', join(repoDir, relPath)]);
        writeFileSync(join(repoDir, relPath, 'migration.sql'), '-- sql\n');
      }
      execFileSync('git', ['-C', repoDir, 'add', '.']);
      execFileSync('git', ['-C', repoDir, '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'init']);
      return {
        dir: repoDir,
        sha: execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        tree: execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim(),
      };
    };

    const saasRepo = initRepo('saas', [
      'apps/server/prisma/migrations/20260101_a',
      'apps/server/prisma/migrations/20260102_b',
      'apps/server/prisma/migrations/中文',
    ]);
    const engineRepo = initRepo('engine', [
      'packages/db/prisma/migrations/20260101_x',
      'packages/db/prisma/migrations/跨库迁移',
    ]);
    const unicodeRefs = {
      saas: { sha: saasRepo.sha, tree: saasRepo.tree },
      backend: { sha: engineRepo.sha, tree: engineRepo.tree },
    };

    const gitCounts = readExpectedMigrationsFromGit(unicodeRefs, {
      saasCheckout: saasRepo.dir,
      engineCheckout: engineRepo.dir,
    });
    const apiCounts = readExpectedMigrations(unicodeRefs, path => {
      if (path.includes('gain-saas')) {
        return {
          truncated: false,
          tree: [
            { type: 'blob', path: '20260101_a/migration.sql' },
            { type: 'blob', path: '20260102_b/migration.sql' },
            { type: 'blob', path: '中文/migration.sql' },
          ],
        };
      }
      return {
        truncated: false,
        tree: [
          { type: 'blob', path: '20260101_x/migration.sql' },
          { type: 'blob', path: '跨库迁移/migration.sql' },
        ],
      };
    });
    const launcherSaasCount = Number(
      execFileSync(
        'bash',
        ['-euo', 'pipefail', '-c', `git -C "${saasRepo.dir}" ls-tree -r -z --name-only "${saasRepo.sha}" -- apps/server/prisma/migrations | grep -zc '/migration\\.sql$'`],
        { encoding: 'utf8' },
      ).trim(),
    );
    const launcherBackendCount = Number(
      execFileSync(
        'bash',
        ['-euo', 'pipefail', '-c', `git -C "${engineRepo.dir}" ls-tree -r -z --name-only "${engineRepo.sha}" -- packages/db/prisma/migrations | grep -zc '/migration\\.sql$'`],
        { encoding: 'utf8' },
      ).trim(),
    );
    assert.deepEqual(gitCounts, { saas: 3, backend: 2 });
    assert.deepEqual(apiCounts, { saas: 3, backend: 2 });
    assert.equal(launcherSaasCount, 3);
    assert.equal(launcherBackendCount, 2);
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
    entry.check === '6b:A02-02' ? { ...entry, result: 'fail' }
      : entry.check === 'business-scenarios' ? { ...entry, result: 'failed' }
        : entry,
  );
  failedBundle.checksJsonl = serializeChecksJsonl(failedBundle.stack.checks);
  const receipt = buildReceipt({
    identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'failure',
    stack: failedBundle.stack, engine, inputs: failedBundle.inputs,
    expectedMigrations: defaultExpectedMigrations,
    checksJsonl: failedBundle.checksJsonl, files: failedBundle.files,
    evidenceFiles: failedBundle.evidenceFiles,
  });
  assert.equal(receipt.conclusion, 'failed');
  assert.equal(receipt.assertions.find(item => item.id === 'A02').status, 'failed');
  for (const id of ['A01', 'A03', 'A04', 'A05', 'A06', 'A07', 'A14']) {
    assert.equal(receipt.assertions.find(item => item.id === id).status, 'passed', `${id} should still pass`);
  }
  assert.throws(() => checkReceipt(receipt, run, artifact, refs, now, []));

  const skippedTap = makeTap({ skipPrefix: 'A07-01' });
  const parsedSkip = parseOutreachIdentityTap(skippedTap);
  assert.equal(parsedSkip.cases.get('A07-01'), 'skipped');
  assert.equal(parsedSkip.countGatePassed, false);
  const skipBundle = buildScenarioBundle({ tapText: skippedTap });
  const receiptSkip = buildReceipt({
    identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'success',
    stack: skipBundle.stack, engine, inputs: skipBundle.inputs,
    expectedMigrations: defaultExpectedMigrations,
    checksJsonl: skipBundle.checksJsonl, files: skipBundle.files,
    evidenceFiles: skipBundle.evidenceFiles,
  });
  assert.equal(receiptSkip.assertions.find(item => item.id === 'A07').status, 'failed');
  assert.equal(receiptSkip.conclusion, 'failed');

  const omittedTap = makeTap({ omitPrefix: 'A03-01' });
  const omitBundle = buildScenarioBundle({ tapText: omittedTap });
  const receiptOmit = buildReceipt({
    identity, refs, finalRefs: refs, startedAt: at, endedAt: at, outcome: 'success',
    stack: omitBundle.stack, engine, inputs: omitBundle.inputs,
    expectedMigrations: defaultExpectedMigrations,
    checksJsonl: omitBundle.checksJsonl, files: omitBundle.files,
    evidenceFiles: omitBundle.evidenceFiles,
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

  assert.throws(() => checkArchiveEvidence(
    validReceipt, noTapFiles, name => defaultBundle.archiveContents[name], { expectedMigrations: defaultExpectedMigrations },
  ));
  assert.throws(() => checkArchiveEvidence(
    validReceipt, defaultBundle.files,
    name => (name === 'outreach-identity.tap' ? '' : defaultBundle.archiveContents[name]),
    { expectedMigrations: defaultExpectedMigrations },
  ));
  assert.throws(() => checkArchiveEvidence(
    validReceipt, defaultBundle.files,
    name => (name === 'outreach-identity.tap' ? makeTap({ omitPrefix: 'A14-02' }) : defaultBundle.archiveContents[name]),
    { expectedMigrations: defaultExpectedMigrations },
  ));
  assert.throws(() => checkArchiveEvidence(
    validReceipt, defaultBundle.files,
    name => (name === 'finance-crossdb-assertions.json' ? makeFinanceAssertions([{ id: 'A06-03', passed: false, evidence: { x: 1 } }]) : defaultBundle.archiveContents[name]),
    { expectedMigrations: defaultExpectedMigrations },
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

  const failedChecks = defaultBundle.stack.checks.map(entry =>
    entry.check.startsWith('6c:') || entry.check === 'finance-crossdb-harness' ||
    entry.check === 'scenario-finance-crossdb.sh' || entry.check === 'business-scenarios'
      ? { ...entry, result: 'failed' }
      : entry,
  );
  const receipt = make({
    outcome: 'failure',
    stack: { ...defaultBundle.stack, outcome: 'failure', failurePhase: 'business-scenarios', checks: failedChecks },
    checksJsonl: serializeChecksJsonl(failedChecks),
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
    stack: outerBundle.stack, engine, inputs: outerBundle.inputs,
    expectedMigrations: defaultExpectedMigrations,
    checksJsonl: outerBundle.checksJsonl, files: outerBundle.files,
    evidenceFiles: outerBundle.evidenceFiles,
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
  const failed = make({ stack: { ...defaultBundle.stack, checks: [] }, checksJsonl: '' });
  assert.equal(failed.conclusion, 'failed');
  assert.equal(make({ refs: null, finalRefs: null, outcome: 'cancelled', stack: null, engine: null, inputs: null, checksJsonl: '' }).conclusion, 'failed');
});

test('rejects application spoof, skipped steps and prior unsuccessful attempts', () => {
  assert.doesNotThrow(() => checkAttempt(run, [job], [check], 1));
  assert.throws(() => checkAttempt(run, [job], [{ ...check, app: { id: 1 } }], 1));
  assert.throws(() => checkAttempt(run, [{ ...job, steps: [] }], [check], 1));
  assert.throws(() => checkAttempt(run, [{ ...job, steps: job.steps.filter(s => s.name !== 'Run business patrol scenarios') }], [check], 1));
  assert.throws(() => checkAttempt({ ...run, run_attempt: 2 }, [job], [check], 2));
  assert.throws(() => checkAttempt({ ...run, conclusion: 'failure' }, [job], [check], 1));
});
