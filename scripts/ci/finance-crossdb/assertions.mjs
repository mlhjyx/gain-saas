import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const FINANCE_ASSERTION_IDS = Object.freeze([
  'A05-01',
  'A05-02',
  'A05-03',
  'A05-04',
  'A05-05',
  'A05-06',
  'A06-01',
  'A06-02',
  'A06-03',
  'A06-04',
  'A06-05',
  'A06-06',
]);

function normalizeValue(value) {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, normalizeValue(value[key])]),
    );
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(normalizeValue(value));
}

export function canonicalSha256(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

export function redactSensitiveText(input, secrets = []) {
  let output = String(input ?? '');
  const uniqueSecrets = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 4))].sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of uniqueSecrets) {
    output = output.split(secret).join('[REDACTED]');
  }
  output = output.replace(/(postgresql:\/\/[^:/@\s]+:)([^@\s]+)(@)/gi, '$1[REDACTED]$3');
  output = output.replace(/(POSTGRES_PASSWORD=)([^\s'"]+)/g, '$1[REDACTED]');
  return output;
}

export function buildFailureReceipt(err, { operation = 'harness', secrets = [] } = {}) {
  const resolvedOp = typeof err?.operation === 'string' && err.operation ? err.operation : operation;
  const exitCode = typeof err?.status === 'number' ? err.status : 1;
  const rawMessage = String(err?.message || err || 'unknown error');
  return {
    schemaVersion: 'finance-crossdb-receipt/v1',
    outcome: 'failure',
    operation: resolvedOp,
    exitCode,
    error: redactSensitiveText(rawMessage, secrets),
  };
}

export function verifyReadOnlyConservation(before, after, label = 'read-only-conservation') {
  assert.ok(before && typeof before === 'object', `${label}: missing before snapshot`);
  assert.ok(after && typeof after === 'object', `${label}: missing after snapshot`);

  for (const key of ['walletAccounts', 'walletLedger', 'usageLedger', 'completionEvents']) {
    assert.ok(Array.isArray(before[key]), `${label}: before.${key} must be an array`);
    assert.ok(Array.isArray(after[key]), `${label}: after.${key} must be an array`);
    assert.ok(before[key].length > 0, `${label}: before.${key} must be non-empty`);
    assert.equal(
      after[key].length,
      before[key].length,
      `${label}: ${key} row count changed (${before[key].length} -> ${after[key].length})`,
    );
    const beforeDigest = canonicalSha256(before[key]);
    const afterDigest = canonicalSha256(after[key]);
    assert.equal(
      afterDigest,
      beforeDigest,
      `${label}: ${key} canonical SHA-256 mutated (${beforeDigest} -> ${afterDigest})`,
    );
  }

  return {
    walletAccountsSha256: canonicalSha256(after.walletAccounts),
    walletLedgerSha256: canonicalSha256(after.walletLedger),
    usageLedgerSha256: canonicalSha256(after.usageLedger),
    completionEventsSha256: canonicalSha256(after.completionEvents),
    counts: {
      walletAccounts: after.walletAccounts.length,
      walletLedger: after.walletLedger.length,
      usageLedger: after.usageLedger.length,
      completionEvents: after.completionEvents.length,
    },
  };
}

export function assertKnownFinanceRow(row, expected, context) {
  assert.ok(row, `${context}: workspace row missing`);
  assert.equal(row.paidRevenueMicros, expected.paidRevenueMicros, `${context}: paidRevenueMicros mismatch`);
  assert.equal(row.settledCredits, expected.settledCredits, `${context}: settledCredits mismatch`);
  assert.equal(row.engineCostMicros, expected.engineCostMicros, `${context}: engineCostMicros mismatch`);
  assert.equal(row.grossProfitMicros, expected.grossProfitMicros, `${context}: grossProfitMicros mismatch`);
  assert.equal(row.grossMarginPct, expected.grossMarginPct, `${context}: grossMarginPct mismatch`);
}

export function assertUnknownFinanceRow(row, expectedRevenue, context) {
  assert.ok(row, `${context}: workspace row missing`);
  assert.equal(row.paidRevenueMicros, expectedRevenue.paidRevenueMicros, `${context}: paidRevenueMicros mismatch`);
  assert.equal(row.settledCredits, expectedRevenue.settledCredits, `${context}: settledCredits mismatch`);
  assert.equal(row.engineCostMicros, null, `${context}: engineCostMicros must be null when unknown`);
  assert.equal(row.grossProfitMicros, null, `${context}: grossProfitMicros must be null when unknown`);
  assert.equal(row.grossMarginPct, null, `${context}: grossMarginPct must be null when unknown`);
}

export function assertBrowserProfitRow(domRow, expectedCells, context) {
  assert.ok(domRow, `${context}: browser table row missing`);
  assert.equal(domRow.settledCredits, expectedCells.settledCredits, `${context}: browser settledCredits`);
  assert.equal(domRow.paidRevenueCny, expectedCells.paidRevenueCny, `${context}: browser paidRevenueCny`);
  assert.equal(domRow.engineCostCny, expectedCells.engineCostCny, `${context}: browser engineCostCny`);
  assert.equal(domRow.grossProfitCny, expectedCells.grossProfitCny, `${context}: browser grossProfitCny`);
  assert.equal(domRow.grossMarginLabel, expectedCells.grossMarginLabel, `${context}: browser grossMarginLabel`);
}

export function assertAllWalletWorkspacesUnknown({ apiRows, domRows, expectedWorkspaces, context }) {
  assert.ok(Array.isArray(apiRows), `${context}: apiRows must be an array`);
  assert.ok(Array.isArray(domRows), `${context}: domRows must be an array`);
  assert.equal(
    apiRows.length,
    expectedWorkspaces.length,
    `${context}: expected ${expectedWorkspaces.length} API rows, got ${apiRows.length}`,
  );
  assert.equal(
    domRows.length,
    expectedWorkspaces.length,
    `${context}: expected ${expectedWorkspaces.length} Browser rows, got ${domRows.length}`,
  );

  const apiById = new Map(apiRows.map((row) => [row.workspaceId, row]));
  const domByName = new Map(domRows.map((row) => [row.workspaceName, row]));

  for (const expected of expectedWorkspaces) {
    assertUnknownFinanceRow(
      apiById.get(expected.id),
      {
        paidRevenueMicros: expected.paidRevenueMicros,
        settledCredits: expected.settledCredits,
      },
      `${context} API [${expected.name}]`,
    );
    assertBrowserProfitRow(
      domByName.get(expected.name),
      {
        settledCredits: expected.settledCredits,
        paidRevenueCny: expected.paidRevenueCny,
        engineCostCny: '待核对',
        grossProfitCny: '待核对',
        grossMarginLabel: '待核对',
      },
      `${context} Browser [${expected.name}]`,
    );
  }
}

export function verifyExpectedAssertions(results, expectedIds = FINANCE_ASSERTION_IDS) {
  assert.ok(Array.isArray(results) && results.length > 0, 'assertion results must be non-empty');
  const byId = new Map();
  for (const item of results) {
    assert.ok(item && typeof item.id === 'string' && item.id.length > 0, 'invalid assertion entry');
    assert.ok(!byId.has(item.id), `duplicate assertion id: ${item.id}`);
    assert.equal(item.passed, true, `assertion ${item.id} did not pass`);
    assert.ok(item.evidence && Object.keys(item.evidence).length > 0, `assertion ${item.id} has empty evidence`);
    byId.set(item.id, item);
  }
  for (const id of expectedIds) {
    assert.ok(byId.has(id), `missing required assertion: ${id}`);
  }
  assert.equal(byId.size, expectedIds.length, 'unexpected assertion count');
  return expectedIds.map((id) => byId.get(id));
}
