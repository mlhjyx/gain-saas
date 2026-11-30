import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const OUTREACH_EXPECTED_BUSINESS_SUBTESTS = 12;
export const OUTREACH_EXPECTED_TCP_TESTS = 1;
export const OUTREACH_CASE_IDS = Object.freeze([
  'A01-01', 'A01-02', 'A01-03', 'A01-04',
  'A02-01', 'A02-02',
  'A03-01', 'A03-02',
  'A04-01', 'A04-02',
  'A07-01',
  'A14-01', 'A14-02',
]);
export const FINANCE_CASE_IDS = Object.freeze([
  'A05-01', 'A05-02', 'A05-03', 'A05-04', 'A05-05', 'A05-06',
  'A06-01', 'A06-02', 'A06-03', 'A06-04', 'A06-05', 'A06-06',
]);

const SKIP_OR_TODO = /# (SKIP|TODO)\b/;
const OUTER_NAME = 'PR 6b outreach and identity entry points';

export function parseOutreachIdentityTap(tapText) {
  const lines = typeof tapText === 'string' ? tapText.split(/\r?\n/) : [];
  let businessPassedCount = 0;
  let tcpPassedCount = 0;
  let tcpFailed = false;
  let outerOk = false;
  let outerSubtestsOnlyFailure = false;
  const cases = new Map();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    // Top-level TCP-01 check (same pattern as ci.yml count gate).
    if (/^ok [0-9]+ - TCP-01 /.test(line) && !SKIP_OR_TODO.test(line)) {
      tcpPassedCount += 1;
    } else if (/^not ok [0-9]+ - TCP-01 /.test(line)) {
      tcpFailed = true;
    }

    // Top-level parent suite for 6b business subtests.
    if (/^ok [0-9]+ - /.test(line) && !SKIP_OR_TODO.test(line)) {
      const title = line.replace(/^ok [0-9]+ - /, '').trim();
      if (title === OUTER_NAME) outerOk = true;
    } else if (/^not ok [0-9]+ - /.test(line)) {
      const title = line.replace(/^not ok [0-9]+ - /, '').trim();
      if (title === OUTER_NAME) {
        let sawSubtestsFailed = false;
        let sawOtherFailure = false;
        if (lines[i + 1]?.trim() === '---') {
          for (let j = i + 2; j < lines.length; j += 1) {
            const detail = lines[j];
            if (detail.trim() === '...') break;
            if (/^\s*failureType:\s*'?subtestsFailed'?\s*$/.test(detail)) {
              sawSubtestsFailed = true;
            } else if (/^\s*failureType:\s*/.test(detail)) {
              sawOtherFailure = true;
            }
          }
        }
        if (sawSubtestsFailed && !sawOtherFailure) {
          outerSubtestsOnlyFailure = true;
        }
      }
    }

    // Subtests indented by 4 spaces (exact same line shape as ci.yml count gate).
    if (/^    ok [0-9]+ - A[0-9]{2}-[0-9]{2} /.test(line) && !SKIP_OR_TODO.test(line)) {
      businessPassedCount += 1;
    }
    const subMatch = /^    (ok|not ok) [0-9]+ - ((?:A[0-9]{2}-[0-9]{2} )+)/.exec(line);
    if (subMatch) {
      const isOk = subMatch[1] === 'ok';
      const skipped = isOk && SKIP_OR_TODO.test(line);
      const status = !isOk ? 'fail' : skipped ? 'skipped' : 'pass';
      const ids = subMatch[2].trim().split(/\s+/);
      for (const id of ids) {
        const prev = cases.get(id);
        if (!prev || prev === 'pass' || status === 'fail') {
          cases.set(id, status);
        }
      }
    }
  }

  const tcpPassed = tcpPassedCount === OUTREACH_EXPECTED_TCP_TESTS && !tcpFailed;
  const outerIntegrity = outerOk || outerSubtestsOnlyFailure;
  const countGatePassed =
    businessPassedCount === OUTREACH_EXPECTED_BUSINESS_SUBTESTS &&
    tcpPassedCount === OUTREACH_EXPECTED_TCP_TESTS;

  return {
    businessPassedCount,
    tcpPassedCount,
    tcpPassed,
    outerOk,
    outerIntegrity,
    countGatePassed,
    cases,
  };
}

export function parseFinanceCrossdbEvidence(receiptText, assertionsText) {
  let receipt = null;
  let assertions = null;
  try {
    if (typeof receiptText === 'string' && receiptText.trim().length > 0) {
      receipt = JSON.parse(receiptText);
    }
  } catch {
    receipt = null;
  }
  try {
    if (typeof assertionsText === 'string' && assertionsText.trim().length > 0) {
      assertions = JSON.parse(assertionsText);
    }
  } catch {
    assertions = null;
  }

  const receiptIds = new Set(
    Array.isArray(receipt?.assertionIds)
      ? receipt.assertionIds.filter((id) => typeof id === 'string')
      : [],
  );
  const receiptValid =
    receipt?.schemaVersion === 'finance-crossdb-receipt/v1' &&
    receipt?.outcome === 'success' &&
    receipt?.assertionCount === FINANCE_CASE_IDS.length &&
    Array.isArray(receipt?.assertionIds) &&
    receipt.assertionIds.length === FINANCE_CASE_IDS.length &&
    receiptIds.size === FINANCE_CASE_IDS.length;

  const byId = new Map();
  let duplicateId = false;
  if (Array.isArray(assertions)) {
    for (const entry of assertions) {
      if (!entry || typeof entry.id !== 'string' || entry.id.length === 0) continue;
      if (byId.has(entry.id)) {
        duplicateId = true;
        continue;
      }
      byId.set(entry.id, entry);
    }
  }

  const cases = new Map();
  for (const id of FINANCE_CASE_IDS) {
    const entry = byId.get(id);
    const entryValid =
      Boolean(entry) &&
      entry.passed === true &&
      entry.evidence !== null &&
      typeof entry.evidence === 'object' &&
      !Array.isArray(entry.evidence) &&
      Object.keys(entry.evidence).length > 0;
    cases.set(id, receiptValid && !duplicateId && receiptIds.has(id) && entryValid ? 'pass' : 'fail');
  }

  const allPassed =
    receiptValid &&
    !duplicateId &&
    Array.isArray(assertions) &&
    assertions.length === FINANCE_CASE_IDS.length &&
    FINANCE_CASE_IDS.every((id) => cases.get(id) === 'pass');

  return { receiptValid, allPassed, cases };
}

export function verifyScenarioEvidence(definition, evidenceFiles, { requireFullPass = false } = {}) {
  if (!definition || definition.state !== 'runnable') return false;
  if (!evidenceFiles || typeof evidenceFiles !== 'object') return false;
  if (!Array.isArray(definition.cases) || definition.cases.length === 0) return false;
  if (!Array.isArray(definition.evidence) || definition.evidence.length === 0) return false;

  for (const file of definition.evidence) {
    const content = evidenceFiles[file];
    if (typeof content !== 'string' || content.trim().length === 0) return false;
  }

  if (definition.source === '6b') {
    const parsed = parseOutreachIdentityTap(evidenceFiles['outreach-identity.tap']);
    if (!parsed.tcpPassed || !parsed.outerIntegrity) return false;
    if (requireFullPass && (!parsed.outerOk || !parsed.countGatePassed)) return false;
    return definition.cases.every((id) => parsed.cases.get(id) === 'pass');
  }

  if (definition.source === '6c') {
    const parsed = parseFinanceCrossdbEvidence(
      evidenceFiles['finance-crossdb-receipt.json'],
      evidenceFiles['finance-crossdb-assertions.json'],
    );
    if (!parsed.receiptValid) return false;
    if (requireFullPass && !parsed.allPassed) return false;
    return definition.cases.every((id) => parsed.cases.get(id) === 'pass');
  }

  return false;
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'emit-6b') {
    const [tapPath] = args;
    const tapText = tapPath && existsSync(tapPath) ? readFileSync(tapPath, 'utf8') : '';
    const parsed = parseOutreachIdentityTap(tapText);
    const lines = [
      ['6b:TCP-01', parsed.tcpPassed ? 'pass' : 'fail'],
      ['6b:outer-integrity', parsed.outerIntegrity ? 'pass' : 'fail'],
      ...OUTREACH_CASE_IDS.map((id) => [`6b:${id}`, parsed.cases.get(id) ?? 'not_executed']),
    ];
    for (const [check, result] of lines) {
      process.stdout.write(`${check}\t${result}\n`);
    }
    if (!parsed.outerOk || !parsed.countGatePassed || !OUTREACH_CASE_IDS.every((id) => parsed.cases.get(id) === 'pass')) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'emit-6c') {
    const [receiptPath, assertionsPath] = args;
    const receiptText = receiptPath && existsSync(receiptPath) ? readFileSync(receiptPath, 'utf8') : '';
    const assertionsText = assertionsPath && existsSync(assertionsPath) ? readFileSync(assertionsPath, 'utf8') : '';
    const parsed = parseFinanceCrossdbEvidence(receiptText, assertionsText);
    for (const id of FINANCE_CASE_IDS) {
      process.stdout.write(`6c:${id}\t${parsed.cases.get(id)}\n`);
    }
    if (!parsed.allPassed) {
      process.exitCode = 1;
    }
    return;
  }

  console.error('usage: node evidence.mjs <emit-6b <tap> | emit-6c <receipt> <assertions>>');
  process.exitCode = 2;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
