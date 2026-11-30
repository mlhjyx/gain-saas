import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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

export const BINDING_SCHEMA_VERSION = 'patrol-evidence-binding/v1';
export const OUTREACH_RECEIPT_SCHEMA_VERSION = 'outreach-identity-receipt/v1';
export const FINANCE_RECEIPT_SCHEMA_VERSION = 'finance-crossdb-receipt/v1';

const SHA_RE = /^[0-9a-f]{40}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const DOCKER_ID_RE = /^[0-9a-f]{12,64}$/;
const DOCKER_NAMES_RE = /^\/?[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:,\/?[a-zA-Z0-9][a-zA-Z0-9_.-]*)*$/;
const DOCKER_STATE_RE = /^(created|restarting|running|removing|paused|exited|dead)$/;
const INVENTORY_KEYS = Object.freeze(['id', 'names', 'run6b', 'run6c', 'sentinel', 'state']);
export const MAX_INVENTORY_LINE_BYTES = 4096;
const SKIP_OR_TODO = /# (SKIP|TODO)\b/;
const OUTER_NAME = 'PR 6b outreach and identity entry points';

function parseStrictFlatStringObject(line) {
  let pos = 0;
  const len = line.length;
  const skipWs = () => {
    while (pos < len && (line[pos] === ' ' || line[pos] === '\t')) pos += 1;
  };
  const readJsonString = () => {
    const re = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
    re.lastIndex = pos;
    const match = re.exec(line);
    if (!match) return null;
    pos = re.lastIndex;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  };

  skipWs();
  if (pos >= len || line[pos] !== '{') return { ok: false, reason: 'malformed_json', record: null };
  pos += 1;
  const record = Object.create(null);
  skipWs();
  if (pos < len && line[pos] === '}') {
    pos += 1;
    skipWs();
    return pos === len
      ? { ok: true, reason: null, record }
      : { ok: false, reason: 'malformed_json', record: null };
  }

  while (pos < len) {
    skipWs();
    const key = readJsonString();
    if (key === null) return { ok: false, reason: 'malformed_json', record: null };
    if (Object.hasOwn(record, key)) return { ok: false, reason: 'duplicate_key', record: null };
    skipWs();
    if (pos >= len || line[pos] !== ':') return { ok: false, reason: 'malformed_json', record: null };
    pos += 1;
    skipWs();
    const value = readJsonString();
    if (value === null) return { ok: false, reason: 'invalid_field_type', record: null };
    record[key] = value;
    skipWs();
    if (pos < len && line[pos] === ',') {
      pos += 1;
      continue;
    }
    if (pos < len && line[pos] === '}') {
      pos += 1;
      skipWs();
      return pos === len
        ? { ok: true, reason: null, record }
        : { ok: false, reason: 'malformed_json', record: null };
    }
    return { ok: false, reason: 'malformed_json', record: null };
  }
  return { ok: false, reason: 'malformed_json', record: null };
}

export function inspectDockerInventory(
  rawOutput,
  { sentinel, sentinelName = null, targetField, targetValue, preAttributionIds = [] },
) {
  const emptyResult = (reason) => ({
    ok: false,
    reason,
    matches: [],
    attributionIds: [],
    unexpectedUnlabeled: [],
  });
  if (typeof sentinel !== 'string' || sentinel.length === 0) {
    return emptyResult('invalid_sentinel');
  }
  const expectedSentinelName = sentinelName ?? `${sentinel}-pg`;
  if (typeof expectedSentinelName !== 'string' || expectedSentinelName.length === 0) {
    return emptyResult('invalid_sentinel');
  }
  if (!['run6b', 'run6c'].includes(targetField) || typeof targetValue !== 'string' || targetValue.length === 0) {
    return emptyResult('invalid_target');
  }
  if (!Array.isArray(preAttributionIds) || !preAttributionIds.every((id) => typeof id === 'string' && DOCKER_ID_RE.test(id))) {
    return emptyResult('invalid_pre_ids');
  }
  if (typeof rawOutput !== 'string' || rawOutput.length === 0) {
    return emptyResult('empty_output');
  }
  const normalized = rawOutput.replace(/\r\n/g, '\n');
  if (normalized.includes('\r')) {
    return emptyResult('malformed_line_ending');
  }
  // Strip at most ONE trailing LF emitted by `docker ps`; an extra trailing blank line remains as '' and fails closed.
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  if (trimmed.length === 0) {
    return emptyResult('empty_output');
  }
  const lines = trimmed.split('\n');

  const preExact = new Set(preAttributionIds);
  const prePrefixes = new Set(preAttributionIds.map((id) => id.slice(0, 12)));
  const seenIds = new Set();
  const seenPrefixes = new Set();
  let sentinelFound = false;
  const matches = [];
  const attributionIds = [];
  const unexpectedUnlabeled = [];

  for (const line of lines) {
    if (line.length === 0) {
      return emptyResult('blank_line');
    }
    if (Buffer.byteLength(line, 'utf8') > MAX_INVENTORY_LINE_BYTES) {
      return emptyResult('line_too_long');
    }
    const parsed = parseStrictFlatStringObject(line);
    if (!parsed.ok) {
      return emptyResult(parsed.reason);
    }
    const { record } = parsed;
    const keys = Object.keys(record).sort();
    if (keys.length !== INVENTORY_KEYS.length || !keys.every((k, idx) => k === INVENTORY_KEYS[idx])) {
      return emptyResult('invalid_schema');
    }
    if (!DOCKER_ID_RE.test(record.id)) {
      return emptyResult('invalid_container_id');
    }
    const prefix = record.id.slice(0, 12);
    if (seenIds.has(record.id) || seenPrefixes.has(prefix)) {
      return emptyResult('duplicate_container_id');
    }
    seenIds.add(record.id);
    seenPrefixes.add(prefix);

    if (!DOCKER_NAMES_RE.test(record.names)) {
      return emptyResult('invalid_container_name');
    }
    if (!DOCKER_STATE_RE.test(record.state)) {
      return emptyResult('invalid_container_state');
    }

    const nameList = record.names.split(',').map((name) => name.replace(/^\//, ''));
    if (
      record.sentinel === sentinel &&
      record.state === 'running' &&
      nameList.length === 1 &&
      nameList[0] === expectedSentinelName
    ) {
      sentinelFound = true;
    }
    if (record[targetField] === targetValue) {
      matches.push(record.id);
    }
    if (nameList.some((name) => name.startsWith('gain-attribution-'))) {
      attributionIds.push(record.id);
      if (
        targetField === 'run6b' &&
        record.run6b !== targetValue &&
        !preExact.has(record.id) &&
        !prePrefixes.has(prefix)
      ) {
        unexpectedUnlabeled.push(record.id);
      }
    }
  }

  if (!sentinelFound) {
    return emptyResult('missing_sentinel');
  }
  attributionIds.sort();
  unexpectedUnlabeled.sort();
  return { ok: true, reason: null, matches, attributionIds, unexpectedUnlabeled };
}

export function sha256Digest(content) {
  return `sha256:${createHash('sha256').update(content, typeof content === 'string' ? 'utf8' : undefined).digest('hex')}`;
}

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
    receipt?.schemaVersion === FINANCE_RECEIPT_SCHEMA_VERSION &&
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

  return { receipt, receiptValid, allPassed, cases };
}

export function verifyPatrolBinding(patrolBinding, expected, source, companionFiles) {
  if (!patrolBinding || typeof patrolBinding !== 'object') return false;
  if (!expected || typeof expected !== 'object') return false;
  if (patrolBinding.schemaVersion !== BINDING_SCHEMA_VERSION) return false;
  if (patrolBinding.source !== source) return false;
  if (!Number.isSafeInteger(expected.runId) || patrolBinding.runId !== expected.runId) return false;
  if (!Number.isSafeInteger(expected.attempt) || patrolBinding.attempt !== expected.attempt) return false;
  if (typeof expected.startedAt !== 'string' || patrolBinding.startedAt !== expected.startedAt) return false;

  const startMs = Date.parse(expected.startedAt);
  const execMs = Date.parse(patrolBinding.executedAt ?? '');
  const endMs = Date.parse(expected.endedAt ?? '');
  if (!Number.isFinite(startMs) || !Number.isFinite(execMs) || !Number.isFinite(endMs)) return false;
  if (execMs < startMs || execMs > endMs) return false;

  const saasSha = expected.refs?.saas?.sha;
  const saasTree = expected.refs?.saas?.tree;
  const backendSha = expected.refs?.backend?.sha;
  const backendTree = expected.refs?.backend?.tree;
  if (!SHA_RE.test(saasSha ?? '') || !SHA_RE.test(saasTree ?? '') ||
      !SHA_RE.test(backendSha ?? '') || !SHA_RE.test(backendTree ?? '')) {
    return false;
  }
  if (patrolBinding.saasSha !== saasSha || patrolBinding.saasTree !== saasTree ||
      patrolBinding.backendSha !== backendSha || patrolBinding.backendTree !== backendTree) {
    return false;
  }
  if (source === '6c' && patrolBinding.backendMigrationBaselineSha !== backendSha) {
    return false;
  }

  if (!patrolBinding.files || typeof patrolBinding.files !== 'object' || Array.isArray(patrolBinding.files)) {
    return false;
  }
  for (const [filename, content] of Object.entries(companionFiles)) {
    const expectedDigest = patrolBinding.files[filename];
    if (!DIGEST_RE.test(expectedDigest ?? '')) return false;
    if (typeof content !== 'string' || sha256Digest(content) !== expectedDigest) return false;
  }
  return true;
}

function verifyRecordedDigests(source, fileNames, evidenceFiles, checks) {
  if (!Array.isArray(checks)) return false;
  for (const fileName of fileNames) {
    const checkName = `${source}:digest:${fileName}`;
    const values = checks.filter((entry) => entry?.check === checkName).map((entry) => entry.result);
    const recorded = values.at(-1);
    if (!DIGEST_RE.test(recorded ?? '')) return false;
    if (sha256Digest(evidenceFiles[fileName]) !== recorded) return false;
  }
  return true;
}

export function verifyScenarioEvidence(definition, evidenceFiles, { binding = null, requireFullPass = false } = {}) {
  if (!definition || definition.state !== 'runnable') return false;
  if (!evidenceFiles || typeof evidenceFiles !== 'object') return false;
  if (!Array.isArray(definition.cases) || definition.cases.length === 0) return false;
  if (!Array.isArray(definition.evidence) || definition.evidence.length === 0) return false;

  for (const file of definition.evidence) {
    const content = evidenceFiles[file];
    if (typeof content !== 'string' || content.trim().length === 0) return false;
  }

  if (definition.source === '6b') {
    const tapText = evidenceFiles['outreach-identity.tap'];
    const receiptText = evidenceFiles['outreach-identity-receipt.json'];
    let receipt = null;
    try {
      receipt = JSON.parse(receiptText);
    } catch {
      return false;
    }
    if (receipt?.schemaVersion !== OUTREACH_RECEIPT_SCHEMA_VERSION) return false;
    if (binding) {
      if (!verifyPatrolBinding(receipt.patrolBinding, binding, '6b', { 'outreach-identity.tap': tapText })) {
        return false;
      }
      if (!verifyRecordedDigests('6b', definition.evidence, evidenceFiles, binding.checks)) {
        return false;
      }
    }
    const parsed = parseOutreachIdentityTap(tapText);
    if (!parsed.tcpPassed || !parsed.outerIntegrity) return false;
    if (receipt.probePassed !== true || receipt.outerIntegrity !== true) return false;
    if (receipt.businessPassedCount !== parsed.businessPassedCount || receipt.tcpPassedCount !== parsed.tcpPassedCount) {
      return false;
    }
    const inv = receipt.containerInventory;
    const validIdList = (arr) => Array.isArray(arr) && arr.every((id) => typeof id === 'string' && DOCKER_ID_RE.test(id));
    if (
      !inv || typeof inv !== 'object' || Array.isArray(inv) ||
      inv.preOk !== true || inv.postOk !== true ||
      !validIdList(inv.preAttributionIds) ||
      !validIdList(inv.postAttributionIds) ||
      !validIdList(inv.unexpectedUnlabeledAttributionIds) ||
      inv.unexpectedUnlabeledAttributionIds.length > 0
    ) {
      return false;
    }
    if (requireFullPass) {
      if (receipt.outcome !== 'success' || receipt.exitCode !== 0 || receipt.countGatePassed !== true || receipt.outerOk !== true) {
        return false;
      }
      if (!parsed.outerOk || !parsed.countGatePassed) return false;
    }
    return definition.cases.every((id) => parsed.cases.get(id) === 'pass');
  }

  if (definition.source === '6c') {
    const receiptText = evidenceFiles['finance-crossdb-receipt.json'];
    const assertionsText = evidenceFiles['finance-crossdb-assertions.json'];
    const parsed = parseFinanceCrossdbEvidence(receiptText, assertionsText);
    if (!parsed.receiptValid) return false;
    if (binding) {
      if (!verifyPatrolBinding(parsed.receipt.patrolBinding, binding, '6c', { 'finance-crossdb-assertions.json': assertionsText })) {
        return false;
      }
      if (!verifyRecordedDigests('6c', definition.evidence, evidenceFiles, binding.checks)) {
        return false;
      }
      const expectedMig = binding.expectedMigrations;
      const actualMig = parsed.receipt.migrationsApplied;
      if (!Number.isSafeInteger(expectedMig?.saas) || expectedMig.saas <= 0 ||
          !Number.isSafeInteger(expectedMig?.backend) || expectedMig.backend <= 0 ||
          actualMig?.saas !== expectedMig.saas || actualMig?.backend !== expectedMig.backend) {
        return false;
      }
    }
    if (requireFullPass && !parsed.allPassed) return false;
    return definition.cases.every((id) => parsed.cases.get(id) === 'pass');
  }

  return false;
}

function readJsonFile(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJsonAtomic(path, value) {
  writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

function loadRunBindingFromEnv(source, companionFiles) {
  const env = process.env;
  const stateDir = env.PATROL_STATE;
  if (!stateDir || !existsSync(`${stateDir}/start.json`) || !existsSync(`${stateDir}/refs.json`)) {
    throw new Error('missing PATROL_STATE start.json or refs.json');
  }
  const start = readJsonFile(`${stateDir}/start.json`);
  const refs = readJsonFile(`${stateDir}/refs.json`);
  const runId = Number(env.GITHUB_RUN_ID);
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  if (!Number.isSafeInteger(runId) || runId <= 0 || !Number.isSafeInteger(attempt) || attempt <= 0) {
    throw new Error('invalid GITHUB_RUN_ID or GITHUB_RUN_ATTEMPT');
  }
  if (typeof start?.startedAt !== 'string' || !Number.isFinite(Date.parse(start.startedAt))) {
    throw new Error('invalid patrol startedAt');
  }
  if (env.SAAS_SHA && env.SAAS_SHA !== refs?.saas?.sha) throw new Error('SAAS_SHA mismatch with refs.json');
  if (env.SAAS_TREE && env.SAAS_TREE !== refs?.saas?.tree) throw new Error('SAAS_TREE mismatch with refs.json');
  if (env.ENGINE_SHA && env.ENGINE_SHA !== refs?.backend?.sha) throw new Error('ENGINE_SHA mismatch with refs.json');
  if (env.ENGINE_TREE && env.ENGINE_TREE !== refs?.backend?.tree) throw new Error('ENGINE_TREE mismatch with refs.json');

  const files = {};
  for (const [name, filePath] of Object.entries(companionFiles)) {
    if (filePath && existsSync(filePath)) {
      files[name] = sha256Digest(readFileSync(filePath, 'utf8'));
    }
  }

  const binding = {
    schemaVersion: BINDING_SCHEMA_VERSION,
    source,
    runId,
    attempt,
    startedAt: start.startedAt,
    executedAt: new Date().toISOString(),
    saasSha: refs.saas.sha,
    saasTree: refs.saas.tree,
    backendSha: refs.backend.sha,
    backendTree: refs.backend.tree,
    ...(source === '6c' ? { backendMigrationBaselineSha: refs.backend.sha } : {}),
    files,
  };
  return binding;
}

function main() {
  const [command, ...args] = process.argv.slice(2);

  if (command === 'bind-6b') {
    const [tapPath, receiptOutPath, probeRcArg, testRcArg, countRcArg, preIdsPath, postIdsPath] = args;
    const tapText = tapPath && existsSync(tapPath) ? readFileSync(tapPath, 'utf8') : '';
    const parsed = parseOutreachIdentityTap(tapText);
    const probePassed = probeRcArg === '0';
    const exitCode = Number(testRcArg ?? 1);
    const countGatePassed = countRcArg === '0' && parsed.countGatePassed;
    const readSnap = (filePath) => {
      if (!filePath || !existsSync(filePath)) return null;
      try {
        return readJsonFile(filePath);
      } catch {
        return null;
      }
    };
    const preSnap = readSnap(preIdsPath);
    const postSnap = readSnap(postIdsPath);
    const sanitizeIds = (arr) => (Array.isArray(arr) ? arr.filter((id) => typeof id === 'string' && DOCKER_ID_RE.test(id)) : []);
    const containerInventory = {
      preOk: preSnap?.ok === true,
      postOk: postSnap?.ok === true,
      preAttributionIds: sanitizeIds(preSnap?.attributionIds),
      postAttributionIds: sanitizeIds(postSnap?.attributionIds),
      unexpectedUnlabeledAttributionIds: sanitizeIds(postSnap?.unexpectedUnlabeled),
    };
    const inventoryClean =
      containerInventory.preOk &&
      containerInventory.postOk &&
      containerInventory.unexpectedUnlabeledAttributionIds.length === 0;
    const outcome =
      probePassed && exitCode === 0 && countGatePassed && parsed.outerOk && inventoryClean &&
      OUTREACH_CASE_IDS.every((id) => parsed.cases.get(id) === 'pass')
        ? 'success'
        : 'failure';
    const patrolBinding = loadRunBindingFromEnv('6b', { 'outreach-identity.tap': tapPath });
    const receipt = {
      schemaVersion: OUTREACH_RECEIPT_SCHEMA_VERSION,
      outcome,
      probePassed,
      exitCode,
      countGatePassed,
      businessPassedCount: parsed.businessPassedCount,
      tcpPassedCount: parsed.tcpPassedCount,
      outerOk: parsed.outerOk,
      outerIntegrity: parsed.outerIntegrity,
      caseIds: OUTREACH_CASE_IDS.filter((id) => parsed.cases.get(id) === 'pass'),
      containerInventory,
      patrolBinding,
    };
    writeJsonAtomic(receiptOutPath, receipt);
    process.stdout.write(`6b:digest:outreach-identity.tap\t${sha256Digest(tapText)}\n`);
    process.stdout.write(`6b:digest:outreach-identity-receipt.json\t${sha256Digest(readFileSync(receiptOutPath, 'utf8'))}\n`);
    return;
  }

  if (command === 'bind-6c') {
    const [receiptPath, assertionsPath] = args;
    let receipt = {
      schemaVersion: FINANCE_RECEIPT_SCHEMA_VERSION,
      outcome: 'failure',
      operation: 'finance-crossdb-driver',
      exitCode: 1,
      error: 'missing harness receipt',
    };
    if (receiptPath && existsSync(receiptPath)) {
      try {
        receipt = readJsonFile(receiptPath);
      } catch {
        // fall back to failure receipt
      }
    }
    const patrolBinding = loadRunBindingFromEnv('6c', { 'finance-crossdb-assertions.json': assertionsPath });
    const boundReceipt = { ...receipt, patrolBinding };
    writeJsonAtomic(receiptPath, boundReceipt);
    process.stdout.write(`6c:digest:finance-crossdb-receipt.json\t${sha256Digest(readFileSync(receiptPath, 'utf8'))}\n`);
    if (assertionsPath && existsSync(assertionsPath)) {
      process.stdout.write(`6c:digest:finance-crossdb-assertions.json\t${sha256Digest(readFileSync(assertionsPath, 'utf8'))}\n`);
    }
    return;
  }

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

  if (command === 'inspect-inventory') {
    const [sentinel, targetField, targetValue, ...rest] = args;
    let preFile = null;
    let outFile = null;
    let snapshotOnly = false;
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--pre-file' && i + 1 < rest.length) {
        preFile = rest[i + 1];
        i += 1;
      } else if (rest[i] === '--out-file' && i + 1 < rest.length) {
        outFile = rest[i + 1];
        i += 1;
      } else if (rest[i] === '--snapshot-only') {
        snapshotOnly = true;
      } else {
        process.exitCode = 2;
        return;
      }
    }

    let preAttributionIds = [];
    if (preFile) {
      if (!existsSync(preFile)) {
        if (outFile) {
          writeJsonAtomic(outFile, { ok: false, reason: 'missing_pre_file', attributionIds: [], labeledMatches: [], unexpectedUnlabeled: [] });
        }
        process.exitCode = 2;
        return;
      }
      let preObj = null;
      try {
        preObj = readJsonFile(preFile);
      } catch {
        preObj = null;
      }
      if (
        !preObj || preObj.ok !== true || !Array.isArray(preObj.attributionIds) ||
        !preObj.attributionIds.every((id) => typeof id === 'string' && DOCKER_ID_RE.test(id))
      ) {
        if (outFile) {
          writeJsonAtomic(outFile, { ok: false, reason: 'invalid_pre_file', attributionIds: [], labeledMatches: [], unexpectedUnlabeled: [] });
        }
        process.exitCode = 2;
        return;
      }
      preAttributionIds = preObj.attributionIds;
    }

    const raw = readFileSync(0, 'utf8');
    const result = inspectDockerInventory(raw, { sentinel, targetField, targetValue, preAttributionIds });
    if (!result.ok) {
      if (outFile) {
        writeJsonAtomic(outFile, { ok: false, reason: result.reason, attributionIds: [], labeledMatches: [], unexpectedUnlabeled: [] });
      }
      process.exitCode = 2;
      return;
    }
    if (snapshotOnly) {
      if (outFile) {
        writeJsonAtomic(outFile, { ok: true, attributionIds: result.attributionIds });
      }
      return;
    }
    if (outFile) {
      writeJsonAtomic(outFile, {
        ok: true,
        attributionIds: result.attributionIds,
        labeledMatches: result.matches,
        unexpectedUnlabeled: result.unexpectedUnlabeled,
      });
    }
    if (result.matches.length > 0) {
      process.stdout.write(`${result.matches.join('\n')}\n`);
      process.exitCode = result.unexpectedUnlabeled.length > 0 ? 4 : 3;
      return;
    }
    if (result.unexpectedUnlabeled.length > 0) {
      process.exitCode = 5;
      return;
    }
    return;
  }

  console.error('usage: node evidence.mjs <bind-6b | bind-6c | emit-6b | emit-6c | inspect-inventory> ...');
  process.exitCode = 2;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
