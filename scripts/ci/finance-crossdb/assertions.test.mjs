import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  FINANCE_ASSERTION_IDS,
  assertAllWalletWorkspacesUnknown,
  assertBrowserProfitRow,
  assertKnownFinanceRow,
  assertUnknownFinanceRow,
  buildFailureReceipt,
  canonicalSha256,
  redactSensitiveText,
  verifyExpectedAssertions,
  verifyReadOnlyConservation,
} from './assertions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HARNESS_PATH = path.join(__dirname, 'harness.mjs');

function sampleSnapshot() {
  return {
    walletAccounts: [
      {
        workspaceId: '00000000-0000-4000-8000-000000000001',
        availableCredits: '100',
        heldCredits: '0',
        lifetimeSpent: '100',
        version: '3',
      },
    ],
    walletLedger: [
      {
        id: '00000000-0000-4000-8000-000000000011',
        entryType: 'SETTLE',
        revenueMicros: '1000000',
      },
    ],
    usageLedger: [
      {
        id: '00000000-0000-4000-8000-000000000021',
        workspaceId: '00000000-0000-4000-8000-000000000001',
        costUsd: 0,
      },
    ],
    completionEvents: [
      {
        eventId: '00000000-0000-4000-8000-000000000031',
        eventType: 'DiscoveryRunCompleted',
        payloadJson: '{"cost":0,"costBasis":"usage_ledger-runid/v1","status":"DONE"}',
      },
    ],
  };
}

test('canonicalSha256 is key-order independent and detects value drift', () => {
  const d1 = canonicalSha256({ b: 2n, a: { y: '1', x: '0' } });
  const d2 = canonicalSha256({ a: { x: '0', y: '1' }, b: '2' });
  const d3 = canonicalSha256({ a: { x: '0', y: '2' }, b: '2' });
  assert.equal(d1, d2);
  assert.notEqual(d1, d3);
});

test('verifyReadOnlyConservation accepts identical snapshots and rejects balance or event mutation', () => {
  const before = sampleSnapshot();
  const after = structuredClone(before);
  const summary = verifyReadOnlyConservation(before, after, 'unit');
  assert.equal(summary.counts.walletAccounts, 1);
  assert.equal(summary.counts.completionEvents, 1);

  const mutatedBalance = structuredClone(before);
  mutatedBalance.walletAccounts[0].availableCredits = '99';
  assert.throws(() => verifyReadOnlyConservation(before, mutatedBalance, 'balance-mutated'), /walletAccounts canonical SHA-256 mutated/);

  const mutatedEvent = structuredClone(before);
  mutatedEvent.completionEvents[0].payloadJson = '{"cost":0.01,"costBasis":"usage_ledger-runid/v1","status":"DONE"}';
  assert.throws(() => verifyReadOnlyConservation(before, mutatedEvent, 'event-mutated'), /completionEvents canonical SHA-256 mutated/);

  const emptyBefore = { ...sampleSnapshot(), walletLedger: [] };
  assert.throws(() => verifyReadOnlyConservation(emptyBefore, emptyBefore, 'empty-guard'), /must be non-empty/);
});

test('row and browser assertion helpers distinguish confirmed zero from unknown pending check', () => {
  assertKnownFinanceRow(
    {
      paidRevenueMicros: '1000000',
      settledCredits: '100',
      engineCostMicros: '0',
      grossProfitMicros: '1000000',
      grossMarginPct: 100,
    },
    {
      paidRevenueMicros: '1000000',
      settledCredits: '100',
      engineCostMicros: '0',
      grossProfitMicros: '1000000',
      grossMarginPct: 100,
    },
    'zero-known',
  );

  assert.throws(
    () =>
      assertUnknownFinanceRow(
        {
          paidRevenueMicros: '1000000',
          settledCredits: '100',
          engineCostMicros: '0',
          grossProfitMicros: '1000000',
          grossMarginPct: 100,
        },
        { paidRevenueMicros: '1000000', settledCredits: '100' },
        'false-zero-must-fail',
      ),
    /engineCostMicros must be null/,
  );

  assertBrowserProfitRow(
    {
      settledCredits: '80',
      paidRevenueCny: '¥5.76',
      engineCostCny: '待核对',
      grossProfitCny: '待核对',
      grossMarginLabel: '待核对',
    },
    {
      settledCredits: '80',
      paidRevenueCny: '¥5.76',
      engineCostCny: '待核对',
      grossProfitCny: '待核对',
      grossMarginLabel: '待核对',
    },
    'browser-pending',
  );

  const expectedWorkspaces = [
    { id: 'ws-1', name: 'Co 1', settledCredits: '100', paidRevenueMicros: '1000000', paidRevenueCny: '¥7.20' },
    { id: 'ws-2', name: 'Co 2', settledCredits: '50', paidRevenueMicros: '500000', paidRevenueCny: '¥3.60' },
  ];
  const validApiRows = expectedWorkspaces.map((w) => ({
    workspaceId: w.id,
    settledCredits: w.settledCredits,
    paidRevenueMicros: w.paidRevenueMicros,
    engineCostMicros: null,
    grossProfitMicros: null,
    grossMarginPct: null,
  }));
  const validDomRows = expectedWorkspaces.map((w) => ({
    workspaceName: w.name,
    settledCredits: w.settledCredits,
    paidRevenueCny: w.paidRevenueCny,
    engineCostCny: '待核对',
    grossProfitCny: '待核对',
    grossMarginLabel: '待核对',
  }));
  assertAllWalletWorkspacesUnknown({
    apiRows: validApiRows,
    domRows: validDomRows,
    expectedWorkspaces,
    context: 'all-unknown-ok',
  });

  const falseZeroApiRows = structuredClone(validApiRows);
  falseZeroApiRows[1].engineCostMicros = '0';
  falseZeroApiRows[1].grossProfitMicros = '500000';
  falseZeroApiRows[1].grossMarginPct = 100;
  assert.throws(
    () =>
      assertAllWalletWorkspacesUnknown({
        apiRows: falseZeroApiRows,
        domRows: validDomRows,
        expectedWorkspaces,
        context: 'missing-rel-false-zero',
      }),
    /engineCostMicros must be null/,
  );
});

test('verifyExpectedAssertions rejects missing, duplicate, or empty-evidence assertions', () => {
  const full = FINANCE_ASSERTION_IDS.map((id) => ({
    id,
    passed: true,
    evidence: { check: id },
  }));
  assert.equal(verifyExpectedAssertions(full).length, 12);
  assert.throws(() => verifyExpectedAssertions(full.slice(0, 11)), /missing required assertion: A06-06/);
  assert.throws(
    () => verifyExpectedAssertions([{ id: 'A05-01', passed: true, evidence: {} }, ...full.slice(1)]),
    /empty evidence/,
  );
});

test('docker startup failure passes PG password via 0600 env-file and redacts logs and receipt', () => {
  const placeholder = 'PUBLIC_PLACEHOLDER_NOT_A_SECRET_6C';
  assert.equal(
    redactSensitiveText(
      `Command failed: POSTGRES_PASSWORD=${placeholder} postgresql://postgres:${placeholder}@127.0.0.1:5432/db`,
      [placeholder],
    ),
    'Command failed: POSTGRES_PASSWORD=[REDACTED] postgresql://postgres:[REDACTED]@127.0.0.1:5432/db',
  );
  const sampleReceipt = buildFailureReceipt(
    Object.assign(new Error(`daemon failed with ${placeholder}`), { operation: 'docker-run-pg', status: 125 }),
    { secrets: [placeholder] },
  );
  assert.equal(sampleReceipt.operation, 'docker-run-pg');
  assert.equal(sampleReceipt.exitCode, 125);
  assert.ok(!JSON.stringify(sampleReceipt).includes(placeholder));

  const tmpRoot = mkdtempSync(path.join(existsSync('/tmp') ? '/tmp' : os.tmpdir(), 'pr6c-docker-fail-test-'));
  try {
    const serverDist = path.join(tmpRoot, 'server-dist');
    const spaDist = path.join(tmpRoot, 'spa-dist');
    const engineCheckout = path.join(tmpRoot, 'backend');
    const evidenceDir = path.join(tmpRoot, 'evidence');
    const probeReportPath = path.join(tmpRoot, 'docker-probe.json');
    const fakeDockerPath = path.join(tmpRoot, 'fake-docker.mjs');

    mkdirSync(serverDist, { recursive: true });
    mkdirSync(spaDist, { recursive: true });
    mkdirSync(path.join(engineCheckout, 'packages/db/prisma'), { recursive: true });
    writeFileSync(path.join(serverDist, 'main.js'), '// stub\n');
    writeFileSync(path.join(spaDist, 'index.html'), '<!doctype html><title>stub</title>\n');
    writeFileSync(path.join(engineCheckout, 'packages/db/prisma/schema.prisma'), '// stub\n');

    writeFileSync(
      fakeDockerPath,
      `#!/usr/bin/env node
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'run') {
  const envIdx = args.indexOf('--env-file');
  const envFile = envIdx >= 0 ? args[envIdx + 1] : null;
  const mode = envFile && existsSync(envFile) ? (statSync(envFile).mode & 0o777) : null;
  const content = envFile && existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
  writeFileSync(${JSON.stringify(probeReportPath)}, JSON.stringify({
    argvJoined: args.join(' '),
    envFile,
    modeOctal: mode !== null ? mode.toString(8) : null,
    hasExpectedEntry: content.includes('POSTGRES_PASSWORD=${placeholder}'),
  }));
  process.stderr.write('simulated docker daemon failure: ' + content + '\\n');
  process.exit(125);
}
process.exit(0);
`,
    );
    chmodSync(fakeDockerPath, 0o755);

    const proc = spawnSync(process.execPath, [HARNESS_PATH], {
      env: {
        ...process.env,
        DOCKER_BIN: fakeDockerPath,
        SERVER_DIST_DIR: serverDist,
        SPA_DIST_DIR: spaDist,
        ENGINE_CHECKOUT: engineCheckout,
        EVIDENCE_DIR: evidenceDir,
        TEST_PUBLIC_PG_PLACEHOLDER: placeholder,
      },
      encoding: 'utf8',
      timeout: 30_000,
    });

    assert.equal(proc.status, 1, `expected harness exit 1, got ${proc.status}`);
    assert.ok(!proc.stdout.includes(placeholder), 'stdout must not contain placeholder');
    assert.ok(!proc.stderr.includes(placeholder), 'stderr must not contain placeholder');

    const probe = JSON.parse(readFileSync(probeReportPath, 'utf8'));
    assert.ok(!probe.argvJoined.includes(placeholder), 'docker CLI argv must not contain placeholder');
    assert.equal(probe.modeOctal, '600', 'temporary --env-file must have mode 0600');
    assert.equal(probe.hasExpectedEntry, true, 'temporary --env-file must carry POSTGRES_PASSWORD');
    assert.equal(existsSync(probe.envFile), false, 'temporary --env-file must be deleted immediately on failure');

    const receiptRaw = readFileSync(path.join(evidenceDir, 'receipt.json'), 'utf8');
    assert.ok(!receiptRaw.includes(placeholder), 'failure receipt.json must not contain placeholder');
    const receipt = JSON.parse(receiptRaw);
    assert.equal(receipt.outcome, 'failure');
    assert.equal(receipt.operation, 'docker-run-pg');
    assert.equal(receipt.exitCode, 125);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
